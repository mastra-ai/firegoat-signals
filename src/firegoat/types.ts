/**
 * The subset of the Firegoat v1 REST API (https://firegoat.ai/evals/api/openapi)
 * that the signal provider reads. Only fields the provider uses are typed.
 */

export type FiregoatPromptRef = {
  id: string;
  title: string;
  domain?: string | null;
};

export type FiregoatRunOutcome = 'succeeded' | 'goal_not_met' | 'no_creds' | 'excluded' | 'scoring_failed';

export type FiregoatRun = {
  runId: string;
  status: string;
  outcome: FiregoatRunOutcome | null;
  reportSlug: string | null;
  completedAt: string | null;
  failureReason: string | null;
  retriedAs: string | null;
  runUrl: string;
  harness: string | null;
  model: string | null;
  triggerType: string | null;
  prompt: (Partial<FiregoatPromptRef> & { parentPromptId?: string | null }) | null;
  report: {
    slug: string;
    url: string;
    status: string | null;
    nullNotice: string | null;
    reward: { count?: { passed: number; total: number } | null } | null;
    metrics: { time?: string | null; cost?: string | null; errors?: number | null } | null;
  } | null;
};

export type FiregoatInsight = {
  id: string;
  title: string;
  content: string;
  effort: 'low' | 'medium' | 'high' | 'ongoing' | null;
  estimatedImpact: string | null;
  status: 'open' | 'accepted' | 'dismissed' | 'fixed';
  sourceRunSlug: string | null;
  sourcePrompt: FiregoatPromptRef | null;
  createdAt: string;
  updatedAt: string;
  fixedAt?: string | null;
  duplicateOf: { id: string; title: string; status: string } | null;
  regressionOf: { id: string; fixedAt: string | null } | null;
  frictionIds: string[];
};

export type FiregoatCardStatus = FiregoatInsight['status'];

export type FiregoatFrictionSeverity = 'critical' | 'major' | 'minor';

export type FiregoatFriction = {
  id: string;
  title: string;
  severity: FiregoatFrictionSeverity;
  cause: 'provider' | 'agent' | 'environment' | null;
  status: 'open' | 'accepted' | 'dismissed' | 'fixed';
  /** Set on an open or accepted item once enough later runs passed without hitting it. */
  likelyFixed?: { cleanRuns: number; since: string } | null;
  prompts: FiregoatPromptRef[];
  firstSeen: string;
  lastSeen: string;
  /** Distinct runs that hit the item, inside the board's window. */
  runsHit: number;
};

/** One friction item as its own endpoint returns it: all-time dates and one hit per run. */
export type FiregoatFrictionDetail = {
  item: Omit<FiregoatFriction, 'runsHit'> & {
    hits: { slug: string; date: string; prompt: FiregoatPromptRef; model: string | null; harness: string | null }[];
  };
};

export type FiregoatFrictionBoard = {
  cards: FiregoatFriction[];
};

/** An issue an agent filed against the org while running an eval. */
export type FiregoatFeedback = {
  id: string;
  title: string;
  body: string;
  meta: { agent?: string; model?: string; feedbackType?: 'bug' | 'feature_request' | 'feedback' } | null;
  status: 'open' | 'acknowledged' | 'resolved' | 'spam';
  createdAt: string;
};

/** The read calls the provider needs. Implemented by `FiregoatClient`; faked in tests. */
export interface FiregoatApi {
  /** Finished runs with `completedAt >= completedSince`, oldest first. */
  listCompletedRuns(params: { completedSince: string; limit: number }): Promise<FiregoatRun[]>;
  /** Insight cards with `updatedAt >= updatedSince`, oldest change first. */
  listInsights(params: { updatedSince: string; limit: number }): Promise<FiregoatInsight[]>;
  /** The friction board for runs of the last 7 days, or of all time when `period` is omitted. */
  listFriction(params: { period?: '7d' }): Promise<FiregoatFrictionBoard>;
  /** Agent-filed feedback, newest first. */
  listFeedback(params: { limit: number; offset: number }): Promise<FiregoatFeedback[]>;
  /** One report with its metrics, checks, summary and recommendations. */
  getReport(slug: string): Promise<unknown>;
  /** One friction item with the judge's notes and quotes for every hit. */
  getFriction(frictionId: string): Promise<FiregoatFrictionDetail>;
}

/** The Firegoat lists the provider polls. Each is read once per poll, whatever the number of events taken from it. */
export const FIREGOAT_FEEDS = ['runs', 'insights', 'friction', 'feedback'] as const;
export type FiregoatFeed = (typeof FIREGOAT_FEEDS)[number];

/** The events a thread can subscribe to. */
export const FIREGOAT_EVENTS = [
  'run.finished',
  'run.retried',
  'run.failed_to_start',
  'insight.created',
  'insight.regressed',
  'insight.status_changed',
  'friction.logged',
  'friction.status_changed',
  'friction.likely_fixed',
  'feedback.filed',
] as const;
export type FiregoatEventType = (typeof FIREGOAT_EVENTS)[number];

export const feedOf = (event: FiregoatEventType): FiregoatFeed =>
  event.startsWith('run.')
    ? 'runs'
    : event.startsWith('insight.')
      ? 'insights'
      : event.startsWith('friction.')
        ? 'friction'
        : 'feedback';

export type FiregoatEvent =
  | { type: 'run.finished'; id: string; run: FiregoatRun }
  /** The platform gave up on this attempt and started the run again as `run.retriedAs`. */
  | { type: 'run.retried'; id: string; run: FiregoatRun }
  /** The run failed before the agent did anything (setup or sandbox failure), so it has no report. */
  | { type: 'run.failed_to_start'; id: string; run: FiregoatRun }
  | { type: 'insight.created'; id: string; insight: FiregoatInsight }
  /** A new insight that repeats one marked fixed. Also sent as `insight.created`. */
  | { type: 'insight.regressed'; id: string; insight: FiregoatInsight }
  /** `from` is unknown when a card that was dismissed or fixed is opened again. */
  | { type: 'insight.status_changed'; id: string; insight: FiregoatInsight; from?: FiregoatCardStatus }
  | {
      type: 'friction.logged';
      id: string;
      /** The item with its all-time history. */
      friction: FiregoatFriction;
      /** False when this is the first time the item was ever hit. */
      recurrence: boolean;
      /** Report slugs of the runs that newly hit the item. */
      runSlugs: string[];
    }
  | { type: 'friction.status_changed'; id: string; friction: FiregoatFriction; from: FiregoatCardStatus }
  /** Enough later runs passed without hitting an open item that Firegoat considers it likely fixed. */
  | { type: 'friction.likely_fixed'; id: string; friction: FiregoatFriction }
  | { type: 'feedback.filed'; id: string; feedback: FiregoatFeedback };

/** How a finished run ended: its outcome, `failed` when the run itself failed, `unscored` when it has neither. */
export type FiregoatRunResult = FiregoatRunOutcome | 'failed' | 'unscored';

/** Per-subscription filters. An omitted filter matches everything. */
export type FiregoatSubscriptionFilters = {
  /**
   * Only events from this prompt (not for `feedback.filed`). A run also matches its parent prompt, so a parent
   * prompt's id covers the runs of its scenarios and competitor lanes. Insights and
   * friction only name the prompt that ran, so they match that id alone.
   */
  promptId?: string;
  /** `run.finished` only: only runs that ended this way. */
  outcomes?: FiregoatRunResult[];
  /** Run events only: only runs on a model whose name contains this, ignoring case, e.g. `haiku`. */
  model?: string;
  /** Run events only: only runs on this harness, e.g. `claude-code`. */
  harness?: string;
  /** `insight.status_changed` and `friction.status_changed` only: only changes to one of these statuses. */
  statuses?: FiregoatCardStatus[];
  /** `insight.created` only: also notify for an insight Firegoat folded into an existing card as a repeat. */
  includeDuplicates?: boolean;
  /** Friction events only: only items at least this severe. */
  minSeverity?: FiregoatFrictionSeverity;
  /** `friction.logged` only: also notify when a known item is hit again by a new run. */
  includeRecurrences?: boolean;
};
