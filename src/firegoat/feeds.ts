import type {
  FiregoatApi,
  FiregoatCardStatus,
  FiregoatEvent,
  FiregoatFeedback,
  FiregoatFriction,
  FiregoatRun,
} from './types.ts';

/**
 * Change detection for the Firegoat feeds.
 *
 * Each `detect*` function takes the previous cursor (undefined on first
 * observation) and returns the events that happened since, plus the next
 * cursor. They never mutate their input, so a caller can deliver the events
 * and only then store the returned cursor.
 *
 * First observation is a silent baseline: history is recorded, not replayed.
 * So is a cursor that is more than a week old, which is as far back as the
 * runs endpoint reaches.
 *
 * Cursors only hold server timestamps. The local clock is used for two things:
 * how long to wait for a run or insight to settle, and whether a cursor is stale.
 */

/** `id -> ISO timestamp` of items already handled. */
type Seen = Record<string, string>;

export type TimeCursor = {
  /** Highest server timestamp observed so far. */
  since: string;
  /** Items older than this are never events. */
  floor: string;
  seen: Seen;
  /**
   * Insights only, and only while status changes are tracked: the status of every
   * card that is open or accepted. A card that is not listed is dismissed or fixed.
   */
  statuses?: Record<string, 'open' | 'accepted'>;
};

export type FrictionCursor = {
  /**
   * `friction id -> its newest hit and run count` for every item on the last 7-day board.
   * An entry written before the board stopped listing hits is an array of report slugs.
   */
  items: Record<string, { lastSeen: string; runsHit: number } | string[]>;
  /** Status of every item on the last 7-day board, and whether Firegoat considered it likely fixed. */
  states?: Record<string, { status: FiregoatCardStatus; likelyFixed: boolean }>;
};

export type FeedbackCursor = {
  /** `createdAt` of the newest feedback seen, and never later than the time of the poll. */
  since: string;
  /** Ids of the feedback already seen that was created at or after `since`. */
  ids: string[];
};

export type FeedResult<TCursor> = {
  events: FiregoatEvent[];
  cursor: TCursor;
};

export type DetectOptions = {
  now?: Date;
  /** How far back the first observation looks to learn what already exists. */
  baselineLookbackMs?: number;
  /**
   * How long a finished run may stay without an outcome (or a failed run without
   * a retry) before it is reported anyway. Firegoat scores a run after it completes
   * and may retry a failed one, so a run is held until it settles or this passes.
   * A run is reported once: an outcome that lands later than this is not sent again.
   */
  runSettleMs?: number;
  /**
   * How long a new insight is held before it is reported, so that Firegoat has
   * folded it into an existing card (`duplicateOf`) if it is a repeat.
   */
  insightSettleMs?: number;
  /**
   * Also report insights whose status changed. The first poll with this on reads
   * every insight card once to learn their statuses.
   */
  trackInsightStatuses?: boolean;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEFAULT_BASELINE_LOOKBACK_MS = DAY;
const DEFAULT_RUN_SETTLE_MS = 5 * MINUTE;
const DEFAULT_INSIGHT_SETTLE_MS = MINUTE;
/** Firegoat's documented re-query overlap for `completedSince`: commits can land out of order. */
const OUT_OF_ORDER_MS = 2 * MINUTE;
/** `completedSince` reaches back at most 7 days. A cursor older than this starts over. */
const MAX_REACH_MS = 7 * DAY - 10 * MINUTE;
/** An insight shows up on the feed within minutes of its `createdAt`; older ones were only updated. */
const INSIGHT_NOVELTY_MS = DAY;

const RUNS_PAGE = 1000;
const INSIGHTS_PAGE = 5000;
const MAX_PAGES = 20;

/** A feed has more rows since its cursor than can be read. The cursor cannot catch up; the feed has to start over. */
export class FiregoatFeedOverflowError extends Error {
  override readonly name = 'FiregoatFeedOverflowError';
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (value: string) => Date.parse(value);
// Callers cap row timestamps at the current time first: one row dated in the future must not carry a cursor there.
const later = (a: string, b: string) => (ms(a) >= ms(b) ? a : b);

/**
 * Read every row at or after `since` from a cursor-paged list endpoint.
 * Both list endpoints return rows oldest first and repeat rows that share the
 * boundary timestamp, so paging re-queries from the last timestamp seen.
 */
async function readSince<T>(
  fetchPage: (since: string, limit: number) => Promise<T[]>,
  since: string,
  limit: number,
  key: (row: T) => { id: string; at: string },
  /** Rows to leave out. They still count towards a page being full. */
  keep: (row: T) => boolean = () => true,
): Promise<T[]> {
  const rows = new Map<string, T>();
  let from = since;

  for (let page = 0; page < MAX_PAGES; page++) {
    const fetched = await fetchPage(from, limit);
    const batch = fetched.filter(keep);
    for (const row of batch) rows.set(key(row).id, row);
    if (fetched.length < limit) return [...rows.values()];
    if (batch.length === 0) throw new FiregoatFeedOverflowError(`Firegoat feed has ${limit} unusable rows at ${from}`);

    const first = key(batch[0]!).at;
    const last = key(batch[batch.length - 1]!).at;
    if (ms(first) > ms(last)) throw new Error('Firegoat feed is not sorted oldest first');
    if (ms(last) <= ms(from)) throw new FiregoatFeedOverflowError(`Firegoat feed has more than ${limit} rows at ${from}`);
    from = last;
  }

  throw new FiregoatFeedOverflowError(`Firegoat feed has more than ${MAX_PAGES * limit} rows since ${since}`);
}

function pruneSeen(seen: Seen, keepFrom: number): Seen {
  return Object.fromEntries(Object.entries(seen).filter(([, at]) => ms(at) >= keepFrom));
}

type FinishedRun = FiregoatRun & { completedAt: string };

/** Whether a finished run can be reported yet. See `DetectOptions.runSettleMs`. */
function classifyRun(run: FinishedRun, now: number, settleMs: number): 'report' | 'hold' | 'superseded' {
  if (run.retriedAs) return 'superseded';
  if (run.status === 'completed' && run.outcome) return 'report';
  if (run.failureReason === 'cancelled') return 'report';
  return now - ms(run.completedAt) >= settleMs ? 'report' : 'hold';
}

export async function detectRuns(
  api: FiregoatApi,
  previous: TimeCursor | undefined,
  options: DetectOptions = {},
): Promise<FeedResult<TimeCursor>> {
  const now = (options.now ?? new Date()).getTime();
  const settleMs = options.runSettleMs ?? DEFAULT_RUN_SETTLE_MS;
  const overlapMs = settleMs + OUT_OF_ORDER_MS;
  const baselineFrom = iso(now - Math.min(options.baselineLookbackMs ?? DEFAULT_BASELINE_LOOKBACK_MS, MAX_REACH_MS));

  const cursor = previous && now - ms(previous.since) < MAX_REACH_MS ? previous : undefined;
  // Rows before the floor are never reported, so there is no need to read them.
  const queryFrom = cursor
    ? iso(Math.max(ms(cursor.since) - overlapMs, ms(cursor.floor), now - MAX_REACH_MS))
    : baselineFrom;

  const runs = (await readSince(
    (completedSince, limit) => api.listCompletedRuns({ completedSince, limit }),
    queryFrom,
    RUNS_PAGE,
    run => ({ id: run.runId, at: run.completedAt! }),
    run => typeof run.completedAt === 'string',
  )) as FinishedRun[];

  if (!cursor) {
    const seen: Seen = {};
    let since = baselineFrom;
    for (const run of runs) {
      seen[run.runId] = run.completedAt;
      since = later(since, iso(Math.min(ms(run.completedAt), now)));
    }
    return { events: [], cursor: { since, floor: baselineFrom, seen } };
  }

  const events: FiregoatEvent[] = [];
  const seen: Seen = { ...cursor.seen };
  let since = cursor.since;

  for (const run of runs) {
    since = later(since, iso(Math.min(ms(run.completedAt), now)));
    if (Object.hasOwn(seen, run.runId) || ms(run.completedAt) < ms(cursor.floor)) continue;

    const state = classifyRun(run, now, settleMs);
    if (state === 'hold') continue;
    seen[run.runId] = run.completedAt;
    if (state === 'superseded') {
      events.push({ type: 'run.retried', id: run.runId, run });
      continue;
    }
    events.push({ type: 'run.finished', id: run.runId, run });
    if (run.status === 'failed' && run.failureReason !== 'cancelled' && !run.report && !run.reportSlug) {
      events.push({ type: 'run.failed_to_start', id: run.runId, run });
    }
  }

  // Held runs are re-read on the next poll because the query overlaps by more than the hold time.
  // Anything older than the next query can reach is no longer needed in the seen set.
  const floor = later(cursor.floor, iso(ms(since) - 2 * overlapMs));
  return { events, cursor: { since, floor, seen: pruneSeen(seen, ms(floor)) } };
}

export async function detectInsights(
  api: FiregoatApi,
  previous: TimeCursor | undefined,
  options: DetectOptions = {},
): Promise<FeedResult<TimeCursor>> {
  const now = (options.now ?? new Date()).getTime();
  const settleMs = options.insightSettleMs ?? DEFAULT_INSIGHT_SETTLE_MS;
  const overlapMs = settleMs + OUT_OF_ORDER_MS;
  const baselineFrom = iso(now - Math.min(options.baselineLookbackMs ?? DEFAULT_BASELINE_LOOKBACK_MS, MAX_REACH_MS));

  const cursor = previous && now - ms(previous.since) < MAX_REACH_MS ? previous : undefined;
  const queryFrom = cursor ? iso(Math.max(ms(cursor.since) - overlapMs, ms(cursor.floor))) : baselineFrom;

  const insights = await readSince(
    (updatedSince, limit) => api.listInsights({ updatedSince, limit }),
    queryFrom,
    INSIGHTS_PAGE,
    insight => ({ id: insight.id, at: insight.updatedAt }),
  );

  // Statuses are learned from every card once, silently, and kept up to date from the feed after that.
  const knownStatuses = options.trackInsightStatuses ? cursor?.statuses : undefined;
  const statuses = options.trackInsightStatuses
    ? knownStatuses
      ? { ...knownStatuses }
      : await readInsightStatuses(api)
    : undefined;

  if (!cursor) {
    const seen: Seen = {};
    let since = baselineFrom;
    for (const insight of insights) {
      since = later(since, iso(Math.min(ms(insight.updatedAt), now)));
      if (ms(insight.createdAt) >= ms(baselineFrom)) seen[insight.id] = insight.createdAt;
    }
    return { events: [], cursor: { since, floor: baselineFrom, seen, ...(statuses && { statuses }) } };
  }

  const events: FiregoatEvent[] = [];
  const seen: Seen = { ...cursor.seen };
  let since = cursor.since;

  // The feed lists every card whose `updatedAt` moved, new or not. A card created at
  // or after the floor is new unless it is in the seen set; an older one was only
  // updated (status change, merge, a new run repeating it).
  for (const insight of insights) {
    since = later(since, iso(Math.min(ms(insight.updatedAt), now)));

    if (statuses) {
      const active = insight.status === 'open' || insight.status === 'accepted';
      const before = Object.hasOwn(statuses, insight.id) ? statuses[insight.id] : undefined;
      // Every open or accepted card is listed, so an unlisted one that is not new was dismissed or fixed.
      const known = Object.hasOwn(seen, insight.id) || ms(insight.createdAt) < ms(cursor.floor);
      const reopened = !before && active && known;
      // A card folded into another one shows that card's status: it is followed, so that the card
      // has a status to compare with when it is its own again, but folding is not a status change.
      if (knownStatuses && !insight.duplicateOf && ((before && before !== insight.status) || reopened)) {
        events.push({ type: 'insight.status_changed', id: `${insight.id}:${insight.updatedAt}`, insight, from: before });
      }
      if (insight.status === 'open' || insight.status === 'accepted') statuses[insight.id] = insight.status;
      else delete statuses[insight.id];
    }

    if (Object.hasOwn(seen, insight.id) || ms(insight.createdAt) < ms(cursor.floor)) continue;
    if (now - ms(insight.createdAt) < settleMs) continue;

    seen[insight.id] = insight.createdAt;
    events.push({ type: 'insight.created', id: insight.id, insight });
    if (insight.regressionOf) events.push({ type: 'insight.regressed', id: insight.id, insight });
  }

  const floor = later(cursor.floor, iso(ms(since) - INSIGHT_NOVELTY_MS));
  return { events, cursor: { since, floor, seen: pruneSeen(seen, ms(floor)), ...(statuses && { statuses }) } };
}

async function readInsightStatuses(api: FiregoatApi): Promise<Record<string, 'open' | 'accepted'>> {
  const insights = await readSince(
    (updatedSince, limit) => api.listInsights({ updatedSince, limit }),
    iso(0),
    INSIGHTS_PAGE,
    insight => ({ id: insight.id, at: insight.updatedAt }),
  );
  const statuses: Record<string, 'open' | 'accepted'> = {};
  for (const insight of insights) {
    if (insight.status === 'open' || insight.status === 'accepted') {
      statuses[insight.id] = insight.status;
    }
  }
  return statuses;
}

/** Reading one item per changed card is bounded; past this, events carry the board's own data. */
const FRICTION_DETAILS = 10;

export async function detectFriction(
  api: FiregoatApi,
  previous: FrictionCursor | undefined,
): Promise<FeedResult<FrictionCursor>> {
  const board = await api.listFriction({ period: '7d' });
  const items = Object.fromEntries(
    board.cards.map(card => [card.id, { lastSeen: card.lastSeen, runsHit: Number(card.runsHit) || 0 }]),
  );
  const states = Object.fromEntries(
    board.cards.map(card => [card.id, { status: card.status, likelyFixed: Boolean(card.likelyFixed) }]),
  );
  const cursor = { items, states };
  if (!previous) return { events: [], cursor };

  type Known = { lastSeen: string; runsHit: number };
  const changed = board.cards.flatMap((card): { card: FiregoatFriction; known: Known | undefined }[] => {
    const known = Object.hasOwn(previous.items, card.id) ? previous.items[card.id]! : undefined;
    if (known === undefined) return [{ card, known }];
    // An entry in the old format cannot be compared, so the item is taken as it is now.
    if (Array.isArray(known) || typeof known?.lastSeen !== 'string') return [];
    // A newer hit moves `lastSeen`; a run ingested late only raises the count.
    const hitAgain = ms(card.lastSeen) > ms(known.lastSeen) || items[card.id]!.runsHit > (Number(known.runsHit) || 0);
    return hitAgain ? [{ card, known }] : [];
  });

  // The 7-day board only counts hits inside its window, so an old item that is hit
  // again looks brand new there. The item itself has its real history and its runs.
  // An item that cannot be read is reported from the board, like the ones past the limit.
  const read = await Promise.all(
    changed.slice(0, FRICTION_DETAILS).map(({ card }) => api.getFriction(card.id).catch(() => undefined)),
  );
  const detailed = new Map<string, FiregoatFriction>();
  const events: FiregoatEvent[] = [];
  for (const [index, { card, known }] of changed.entries()) {
    const item = read[index]?.item;
    const hits = Array.isArray(item?.hits) ? item.hits : undefined;
    const friction =
      item && hits && !Number.isNaN(ms(item.firstSeen))
        ? { ...card, firstSeen: item.firstSeen, runsHit: new Set(hits.map(hit => hit.slug)).size }
        : card;
    detailed.set(card.id, friction);
    const fresh = (hits ?? []).filter(hit =>
      known ? ms(hit.date) > ms(known.lastSeen) : ms(hit.date) >= ms(card.firstSeen),
    );
    events.push({
      type: 'friction.logged',
      id: `${card.id}:${card.lastSeen}:${card.runsHit}`,
      friction,
      // New means: not on the previous board and no history from before this board's window.
      recurrence: known !== undefined || ms(friction.firstSeen) < ms(card.firstSeen),
      runSlugs: [...new Set(fresh.map(hit => hit.slug))].sort(),
    });
  }

  // An item that was not on the previous board has no earlier state to compare with.
  for (const card of board.cards) {
    const before = previous.states && Object.hasOwn(previous.states, card.id) ? previous.states[card.id] : undefined;
    if (!before) continue;
    const friction = detailed.get(card.id) ?? card;
    if (before.status !== card.status) {
      events.push({ type: 'friction.status_changed', id: `${card.id}:${card.status}`, friction, from: before.status });
    }
    if (!before.likelyFixed && card.likelyFixed) {
      events.push({ type: 'friction.likely_fixed', id: `${card.id}:${card.likelyFixed.since}`, friction });
    }
  }

  return { events, cursor };
}

const FEEDBACK_PAGE = 100;
const FEEDBACK_MAX_PAGES = 20;

/** Feedback is listed newest first with offset paging, so pages are read back to the cursor. */
export async function detectFeedback(
  api: FiregoatApi,
  previous: FeedbackCursor | undefined,
  options: Pick<DetectOptions, 'now'> = {},
): Promise<FeedResult<FeedbackCursor>> {
  const now = (options.now ?? new Date()).getTime();
  const read = new Map<string, FiregoatFeedback>();

  for (let page = 0; ; page++) {
    if (page === FEEDBACK_MAX_PAGES) {
      throw new FiregoatFeedOverflowError(`Firegoat has more than ${page * FEEDBACK_PAGE} feedback items since ${previous?.since}`);
    }
    const batch = await api.listFeedback({ limit: FEEDBACK_PAGE, offset: page * FEEDBACK_PAGE });
    for (const item of batch) read.set(item.id, item);
    // The first observation only needs the newest page to know where to start from.
    if (!previous || batch.length < FEEDBACK_PAGE) break;
    if (batch.some(item => ms(item.createdAt) < ms(previous.since))) break;
  }

  const items = [...read.values()];
  // One item dated in the future must not carry the cursor there.
  const past = items.map(item => ms(item.createdAt)).filter(at => at <= now);
  const newest = past.length > 0 ? Math.max(...past) : previous ? 0 : now;
  const since = iso(Math.max(newest, previous ? ms(previous.since) : 0));
  const ids = [
    ...new Set([
      ...(previous && previous.since === since ? previous.ids : []),
      ...items.filter(item => ms(item.createdAt) >= ms(since)).map(item => item.id),
    ]),
  ];
  if (!previous) return { events: [], cursor: { since, ids } };

  const events = items
    .filter(item => ms(item.createdAt) >= ms(previous.since) && !previous.ids.includes(item.id) && item.status !== 'spam')
    .sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
    .map((item): FiregoatEvent => ({ type: 'feedback.filed', id: item.id, feedback: item }));
  return { events, cursor: { since, ids } };
}
