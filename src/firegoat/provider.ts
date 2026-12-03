import { randomUUID } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import type { NotificationPriority, SendNotificationSignalInput } from './mastra.ts';
import { createTool, SignalProvider, z } from 'mastracode/plugin';
import type { SignalProviderTarget } from 'mastracode/plugin';

import { FiregoatClient } from './client.ts';
import { detectFeedback, detectFriction, detectInsights, detectRuns, FiregoatFeedOverflowError } from './feeds.ts';
import type { DetectOptions } from './feeds.ts';
import { FIREGOAT_KINDS, FIREGOAT_SOURCE, matchesFilters, toNotification } from './notifications.ts';
import { emptyState, FileStateStore, parseState, ThreadStateStore } from './state.ts';
import type { FiregoatState, FiregoatStateStore, StoredSubscription } from './state.ts';
import { feedOf, FIREGOAT_EVENTS, FIREGOAT_FEEDS } from './types.ts';
import type {
  FiregoatApi,
  FiregoatEvent,
  FiregoatEventType,
  FiregoatFeed,
  FiregoatSubscriptionFilters,
} from './types.ts';

export type FiregoatSignalsOptions = {
  /** Org API key. Defaults to `process.env.FIREGOAT_API_KEY`. */
  apiKey?: string;
  /** Replaces the REST client, for tests. */
  api?: FiregoatApi;
  /**
   * Where subscriptions and feed cursors are kept. Defaults to the storage of the Mastra
   * instance the agent is registered with (a `ThreadStateStore`), so a deployed server
   * keeps them in its database.
   */
  store?: FiregoatStateStore;
  /**
   * Keep the state in this JSON file instead of in Mastra storage, for local development.
   * `process.env.FIREGOAT_SIGNALS_STATE` does the same.
   */
  statePath?: string;
  /** Milliseconds between polls. Defaults to 60 seconds, and may be at most 2 minutes. */
  pollInterval?: number;
  /** A subscription that would get more notifications than this from one poll gets one digest instead. Defaults to 10. */
  maxNotificationsPerPoll?: number;
  /** Timing overrides for change detection. */
  detect?: Omit<DetectOptions, 'now'>;
  now?: () => Date;
};

/**
 * Whether the lease is held by a process on this machine that no longer exists. A process
 * that is closed rarely gets to give the lease back, and with this the next one need not
 * wait for it to run out.
 */
/**
 * Names the set of processes this one can see. A host name alone is not enough: containers can
 * share one and still not see each other's processes, so on Linux the machine id and the
 * process namespace are part of it.
 */
export function leaseHost(): string {
  const read = (from: () => string) => {
    try {
      return from().trim();
    } catch {
      return '';
    }
  };
  return [hostname(), read(() => readFileSync('/etc/machine-id', 'utf8')), read(() => readlinkSync('/proc/self/ns/pid'))]
    .filter(Boolean)
    .join('|');
}

function hasExited(holder: NonNullable<FiregoatState['poller']>): boolean {
  // The same process is another provider in it, which gives the lease back when it stops.
  if (holder.host !== leaseHost() || typeof holder.pid !== 'number' || holder.pid === process.pid) return false;
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export type FiregoatWatch = {
  event: FiregoatEventType;
  filters: FiregoatSubscriptionFilters;
};

type ThreadTarget = Pick<SignalProviderTarget, 'threadId' | 'resourceId'>;

const PRIORITY_RANK: Record<NotificationPriority, number> = { low: 0, medium: 1, high: 2, urgent: 3 };
const EVENT_LABELS: Record<FiregoatEventType, string> = {
  'run.finished': 'runs finished',
  'run.retried': 'runs retried',
  'run.failed_to_start': 'runs failed to start',
  'insight.created': 'new insights',
  'insight.regressed': 'insights regressed',
  'insight.status_changed': 'insight status changes',
  'friction.logged': 'friction items logged',
  'friction.status_changed': 'friction status changes',
  'friction.likely_fixed': 'friction items likely fixed',
  'feedback.filed': 'feedback items filed',
};

/** A notification that still fails after this many tries is given up on. */
const MAX_DELIVERY_ATTEMPTS = 5;
/**
 * Change detection re-reads a 2 minute overlap to pick up items it held back or
 * that Firegoat committed late, which only works when polls are closer together than that.
 */
const MAX_POLL_INTERVAL_MS = 120_000;

/** How many of a digest's notifications are spelled out in its summary. */
const DIGEST_LISTED = 10;

const externalResourceId = (event: FiregoatEventType) => `firegoat:${event}`;

const EVENT_FILTERS: Record<FiregoatEventType, (keyof FiregoatSubscriptionFilters)[]> = {
  'run.finished': ['promptId', 'outcomes', 'model', 'harness'],
  'run.retried': ['promptId', 'model', 'harness'],
  'run.failed_to_start': ['promptId', 'model', 'harness'],
  'insight.created': ['promptId', 'includeDuplicates'],
  'insight.regressed': ['promptId'],
  'insight.status_changed': ['promptId', 'statuses'],
  'friction.logged': ['promptId', 'minSeverity', 'includeRecurrences'],
  'friction.status_changed': ['promptId', 'minSeverity', 'statuses'],
  'friction.likely_fixed': ['promptId', 'minSeverity'],
  'feedback.filed': [],
};

const EVENT_HELP =
  '"run.finished" (an eval run finished), "run.retried" (the platform gave up on a run and started it again), ' +
  '"run.failed_to_start" (a run failed in setup, before the agent did anything), ' +
  '"insight.created" (a new insight card), "insight.regressed" (a new insight repeats one that was marked fixed), ' +
  '"insight.status_changed" (an insight was accepted, dismissed, fixed or reopened), ' +
  '"friction.logged" (a new friction item), "friction.status_changed" (a friction item of the last 7 days changed status), ' +
  '"friction.likely_fixed" (later runs stopped hitting an open friction item), ' +
  '"feedback.filed" (an agent filed a bug, feature request or feedback during a run).';

/** The filters that mean something for this event, without unset ones. */
function filtersFor(event: FiregoatEventType, filters: FiregoatSubscriptionFilters): FiregoatSubscriptionFilters {
  return Object.fromEntries(
    EVENT_FILTERS[event].filter(key => filters[key] !== undefined).map(key => [key, filters[key]]),
  );
}

const filtersSchema = z.object({
  promptId: z
    .string()
    .optional()
    .describe('Only events from this Firegoat prompt id. For runs, a parent prompt id also covers its sub-prompts.'),
  outcomes: z
    .array(z.enum(['succeeded', 'goal_not_met', 'failed', 'no_creds', 'excluded', 'scoring_failed', 'unscored']))
    .optional()
    .describe('run.finished only: only runs that ended this way, e.g. ["goal_not_met", "failed"].'),
  includeDuplicates: z
    .boolean()
    .optional()
    .describe('insight.created only: also notify for insights Firegoat folded into an existing card as a repeat.'),
  model: z.string().optional().describe('Run events only: only runs on a model whose name contains this, e.g. "haiku".'),
  harness: z.string().optional().describe('Run events only: only runs on this harness, e.g. "claude-code".'),
  statuses: z
    .array(z.enum(['open', 'accepted', 'dismissed', 'fixed']))
    .optional()
    .describe('insight.status_changed and friction.status_changed only: only changes to one of these statuses.'),
  minSeverity: z.enum(['minor', 'major', 'critical']).optional().describe('Friction events only: minimum severity.'),
  includeRecurrences: z
    .boolean()
    .optional()
    .describe('friction.logged only: also notify when an already known friction item is hit again by a new run.'),
});

/**
 * Notifies agent threads about Firegoat events: runs finishing, being retried or failing
 * to start, insights and friction items appearing and changing status, and feedback
 * that agents file (see `FIREGOAT_EVENTS`).
 *
 * Firegoat has no webhooks, so the provider polls its REST API. Each of the four lists
 * (runs, insights, friction, feedback) is fetched once per poll, no matter how many
 * events or threads take from it, and only while at least one thread does.
 *
 * Subscriptions and feed cursors are stored, by default in the agent's Mastra storage,
 * so subscriptions survive a restart or redeploy and events that happened while the
 * process was down or asleep are notified afterwards. Delivery is at least once: a
 * feed's cursor is stored after its notifications were sent, so a crash in between
 * sends them again.
 *
 * The stored state is read again before every poll and subscription change, and one
 * server instance at a time holds the poller lease, so several instances can share it.
 * Neither the lease nor the state has an atomic update: two instances that claim the
 * lease in the same moment can both send one poll's notifications or both stand by for
 * up to 3 poll intervals, and a write stored in the same instant as another instance's
 * (a subscription change, an advanced cursor, a kept undelivered notification) can be undone by it.
 */
export class FiregoatSignals extends SignalProvider<'firegoat-signals'> {
  readonly id = 'firegoat-signals';
  readonly name = 'Firegoat';
  readonly pollInterval: number;

  readonly #api: FiregoatApi;
  readonly #configuredStore: FiregoatStateStore | undefined;
  #store: FiregoatStateStore | undefined;
  readonly #instance = randomUUID();
  readonly #maxPerPoll: number;
  readonly #detect: Omit<DetectOptions, 'now'>;
  readonly #now: () => Date;

  #state: FiregoatState = emptyState();
  /** Set while the state in memory is ahead of the store, because a save failed. */
  #unsaved = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: FiregoatSignalsOptions = {}) {
    super();
    this.pollInterval = options.pollInterval ?? 60_000;
    if (!(this.pollInterval > 0 && this.pollInterval <= MAX_POLL_INTERVAL_MS)) {
      throw new Error(`pollInterval must be between 1 and ${MAX_POLL_INTERVAL_MS} ms`);
    }
    this.#api = options.api ?? new FiregoatClient({ apiKey: options.apiKey });
    const statePath = options.statePath ?? process.env.FIREGOAT_SIGNALS_STATE;
    this.#configuredStore = options.store ?? (statePath ? new FileStateStore(statePath) : undefined);
    this.#maxPerPoll = Math.max(1, options.maxNotificationsPerPoll ?? 10);
    this.#detect = options.detect ?? {};
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Restores stored subscriptions and catches up on what happened while the process was
   * not running. Called by the agent; calling it after `stop()` starts the provider again.
   */
  async start(attempt = 0): Promise<void> {
    clearTimeout(this.#retry);
    this.#stopped = false;
    // Without a store of its own the provider waits for the Mastra instance, see __registerMastra.
    if (!this.#configuredStore && !this.mastra) return;
    // The agent does not wait for this, so a failure must not escape.
    try {
      await this.#exclusive(() => this.#refresh());
      // Stopped while the subscriptions were being read.
      if (this.#stopped) return;
      this.startPolling();
      if (this.#state.subscriptions.length > 0) await this.poll();
    } catch (error) {
      // The polling timer stays idle until subscriptions are loaded, so keep trying.
      const delay = Math.min(60_000, 1_000 * 2 ** attempt);
      console.warn(`[${this.id}] could not load stored subscriptions, trying again in ${delay / 1000}s:`, error);
      this.#retry = setTimeout(() => void this.start(attempt + 1), delay);
      this.#retry.unref?.();
    }
  }

  /**
   * The agent starts the provider before it is registered with a Mastra instance,
   * which is where the default store lives: start again once it is known.
   * @internal
   */
  override __registerMastra(mastra: Parameters<SignalProvider['__registerMastra']>[0]): void {
    super.__registerMastra(mastra);
    if (!this.#configuredStore) void this.start();
  }

  /**
   * Subscribe a thread to a Firegoat event. Subscribing again replaces the filters,
   * and filters that do not apply to the event are left out.
   * The thread is notified of what Firegoat reports from this call on, not of history.
   * Returns the error when Firegoat could not be read: the subscription is stored all the same.
   */
  async watch(
    target: ThreadTarget,
    event: FiregoatEventType,
    filters: FiregoatSubscriptionFilters = {},
  ): Promise<Error | undefined> {
    return this.#exclusive(async () => {
      let unreadable: Error | undefined;
      await this.#refresh();

      // Bring the feed up to date for the threads already subscribed before this one joins,
      // so that it gets neither what they were still owed nor, on a feed nobody watched, history.
      // Only the instance that polls may do that. On another one, or when the feed cannot be
      // read, the thread can also get what happened in the minute or so before it subscribed.
      try {
        if (await this.#holdLease()) await this.#pollFeed(feedOf(event), event);
      } catch (error) {
        console.warn(`[${this.id}] could not read ${event} yet, the next poll retries:`, error);
        unreadable = error instanceof Error ? error : new Error(String(error));
      }

      await this.#changeSubscriptions(subscriptions => [
        ...subscriptions.filter(subscription => !isFor(subscription, target, event)),
        { threadId: target.threadId, resourceId: target.resourceId, event, filters: filtersFor(event, filters) },
      ]);
      return unreadable;
    });
  }

  /** Unsubscribe a thread from one event, or from all of them. Returns how many subscriptions were removed. */
  async unwatch(target: ThreadTarget, event?: FiregoatEventType): Promise<number> {
    return this.#exclusive(async () => {
      await this.#refresh();
      const mine = (subscription: StoredSubscription) =>
        FIREGOAT_EVENTS.some(type => (!event || type === event) && isFor(subscription, target, type));
      const removed = this.#state.subscriptions.filter(mine).length;
      // Applied to the subscriptions as stored right now, which another instance may have added to.
      if (removed > 0) await this.#changeSubscriptions(subscriptions => subscriptions.filter(s => !mine(s)));
      return removed;
    });
  }

  /** What a thread is subscribed to. */
  async listWatches(target: ThreadTarget): Promise<FiregoatWatch[]> {
    return this.#exclusive(async () => {
      await this.#refresh();
      return this.#state.subscriptions
        .filter(subscription => FIREGOAT_EVENTS.some(event => isFor(subscription, target, event)))
        .map(({ event, filters }) => ({ event, filters }));
    });
  }

  async poll(): Promise<void> {
    await this.#exclusive(async () => {
      // A poll that was already waiting when the provider was stopped.
      if (this.#stopped) return;
      await this.#refresh();
      if (!(await this.#holdLease())) return;

      await this.#redeliver();

      for (const feed of FIREGOAT_FEEDS) {
        if (this.#feedSubscribers(feed).length === 0) continue;

        // A feed that cannot be read is retried on the next poll; the others carry on.
        try {
          await this.#pollFeed(feed);
        } catch (error) {
          console.warn(`[${this.id}] ${feed} poll failed:`, error);
          if (error instanceof FiregoatFeedOverflowError && feed !== 'friction') {
            // The cursor can never catch up, and a baseline would have to read the same rows.
            // Skip ahead instead: nothing before the new floor is read again.
            console.warn(`[${this.id}] ${feed} skips ahead to now; events since its last poll are not notified`);
            const now = this.#now().toISOString();
            if (feed === 'feedback') this.#state.feeds.feedback = { since: now, ids: [] };
            else this.#state.feeds[feed] = { since: now, floor: now, seen: {} };
          }
        }
      }

      await this.#adoptStoredSubscriptions();
      await this.#save();
    });
  }

  getTools() {
    return firegoatTools(() => this);
  }

  /** A run report, by its slug. */
  getReport(slug: string) {
    return this.#api.getReport(slug);
  }

  /** A friction item, by its id. */
  getFriction(frictionId: string) {
    return this.#api.getFriction(frictionId);
  }

  /**
   * Detect what happened on one feed, notify its subscribers, then advance the feed's cursor.
   * `joining` is an event a thread is about to subscribe to: the feed learns what that event
   * needs to know, so that the thread is not notified of what was already there.
   */
  async #pollFeed(feed: FiregoatFeed, joining?: FiregoatEventType): Promise<void> {
    const subscribers = this.#feedSubscribers(feed);
    const options = {
      ...this.#detect,
      now: this.#now(),
      trackInsightStatuses:
        joining === 'insight.status_changed' || subscribers.some(({ event }) => event === 'insight.status_changed'),
    };
    const feeds = this.#state.feeds;

    if (feed === 'runs') {
      const result = await detectRuns(this.#api, feeds.runs, options);
      await this.#deliver(result.events, subscribers);
      feeds.runs = result.cursor;
    } else if (feed === 'insights') {
      const result = await detectInsights(this.#api, feeds.insights, options);
      await this.#deliver(result.events, subscribers);
      feeds.insights = result.cursor;
    } else if (feed === 'friction') {
      const result = await detectFriction(this.#api, feeds.friction);
      await this.#deliver(result.events, subscribers);
      feeds.friction = result.cursor;
    } else {
      const result = await detectFeedback(this.#api, feeds.feedback, options);
      await this.#deliver(result.events, subscribers);
      feeds.feedback = result.cursor;
    }
  }

  /**
   * Send each subscriber the events its filters match. A notification that cannot be
   * sent is kept and tried again on the next polls, so it holds back neither the
   * feed's cursor nor the other threads.
   */
  async #deliver(events: FiregoatEvent[], subscribers: StoredSubscription[]): Promise<void> {
    for (const { threadId, resourceId, event, filters } of subscribers) {
      const matching = events
        .filter(candidate => candidate.type === event && matchesFilters(candidate, filters))
        .map(toNotification);
      const notifications = matching.length > this.#maxPerPoll ? [digest(event, matching)] : matching;

      for (const notification of notifications) {
        if (!(await this.#send(notification, { threadId, resourceId }))) {
          this.#state.undelivered.push({ threadId, resourceId, event, notification, attempts: 1 });
        }
      }
    }
  }

  /** Try the notifications that could not be sent before, for threads that are still subscribed. */
  async #redeliver(): Promise<void> {
    const undelivered = this.#state.undelivered.splice(0);

    for (const entry of undelivered) {
      if (!this.#subscribers(entry.event).some(subscription => isFor(subscription, entry, entry.event))) continue;
      if (await this.#send(entry.notification, entry)) continue;

      if (entry.attempts + 1 < MAX_DELIVERY_ATTEMPTS) {
        this.#state.undelivered.push({ ...entry, attempts: entry.attempts + 1 });
      } else {
        console.warn(`[${this.id}] gave up notifying thread ${entry.threadId}: ${entry.notification.summary}`);
      }
    }
  }

  async #send(notification: SendNotificationSignalInput, target: ThreadTarget): Promise<boolean> {
    try {
      await this.notify(notification, { threadId: target.threadId, resourceId: target.resourceId });
      return true;
    } catch (error) {
      console.warn(`[${this.id}] could not notify thread ${target.threadId}:`, error);
      return false;
    }
  }

  #subscribers(event: FiregoatEventType): StoredSubscription[] {
    return this.#state.subscriptions.filter(subscription => subscription.event === event);
  }

  #feedSubscribers(feed: FiregoatFeed): StoredSubscription[] {
    return this.#state.subscriptions.filter(subscription => feedOf(subscription.event) === feed);
  }

  #valid(subscriptions: StoredSubscription[]): StoredSubscription[] {
    return subscriptions
      .filter(({ threadId, resourceId, event }) => threadId && resourceId && FIREGOAT_EVENTS.includes(event))
      .map(subscription => ({ ...subscription, filters: filtersFor(subscription.event, subscription.filters ?? {}) }));
  }

  #resolveStore(): FiregoatStateStore {
    if (this.#configuredStore) return this.#configuredStore;
    if (this.#store) return this.#store;

    const storage = this.mastra?.getStorage();
    if (!storage) {
      throw new Error(
        'Firegoat signals keep their state in Mastra storage: register the agent with a Mastra instance that has storage, or set statePath.',
      );
    }
    this.#store = new ThreadStateStore(() => storage.getStore('memory'));
    return this.#store;
  }

  /**
   * Read the stored state, which another server instance may have changed. A store that
   * cannot be read fails the call rather than starting empty, which the next save would make permanent.
   */
  async #refresh(): Promise<void> {
    if (this.#unsaved) {
      // What is in memory was never stored. Store it first, so that it is not read back as undone.
      await this.#save();
      return;
    }

    let state: FiregoatState | undefined;
    const raw = (await this.#resolveStore().load()) as { version?: unknown } | undefined;
    if (typeof raw?.version === 'number' && raw.version > 1) {
      // Written by a newer version of this provider, during a rolling deploy: leave it alone.
      throw new Error(`stored Firegoat signals state has version ${raw.version}, which this version cannot use`);
    }
    try {
      state = parseState(raw);
    } catch (error) {
      console.warn(`[${this.id}] the stored state is not usable and is replaced:`, error);
    }
    this.#state = state ?? emptyState();
    this.#state.subscriptions = this.#valid(this.#state.subscriptions);
    this.#syncRegistry();
  }

  /** The base class only runs its polling timer while its own registry has subscriptions. */
  #syncRegistry(): void {
    for (const subscription of this.getSubscriptions()) {
      this.unsubscribe(subscription, subscription.externalResourceId);
    }
    for (const { threadId, resourceId, event, filters } of this.#state.subscriptions) {
      this.subscribe({ threadId, resourceId }, externalResourceId(event), { event, filters });
    }
  }

  /**
   * Another instance may have changed the subscriptions since this one read the state.
   * The state is stored as a whole, so take theirs right before writing: that leaves
   * only the moment between this read and the save for one write to undo another.
   */
  async #adoptStoredSubscriptions(): Promise<void> {
    // A store that cannot be read fails the write: saving anyway could undo another instance's change.
    const stored = parseState(await this.#resolveStore().load());
    if (stored) this.#state.subscriptions = this.#valid(stored.subscriptions);
  }

  async #changeSubscriptions(change: (subscriptions: StoredSubscription[]) => StoredSubscription[]): Promise<void> {
    await this.#adoptStoredSubscriptions();
    const before = { subscriptions: this.#state.subscriptions, feeds: { ...this.#state.feeds } };
    this.#state.subscriptions = change(before.subscriptions);
    try {
      await this.#save();
    } catch (error) {
      // The caller is told it failed, so it must not take effect from memory either.
      Object.assign(this.#state, before);
      throw error;
    } finally {
      this.#syncRegistry();
    }
  }

  /**
   * Whether this instance is the one that polls. The lease is taken when nobody holds it
   * or its holder stopped renewing it, and renewed by every poll's save.
   */
  async #holdLease(): Promise<boolean> {
    const now = this.#now();
    const until = new Date(now.getTime() + 3 * this.pollInterval).toISOString();
    const holder = this.#state.poller;

    if (holder?.id === this.#instance) {
      holder.until = until;
      return true;
    }
    if (holder && Date.parse(holder.until) > now.getTime() && !hasExited(holder)) return false;

    this.#state.poller = { id: this.#instance, until, host: leaseHost(), pid: process.pid };
    await this.#save();
    // Whoever wrote last holds the lease.
    const stored = parseState(await this.#resolveStore().load());
    if (stored?.poller?.id === this.#instance) return true;
    // Keep the winner's claim, so that a later save or stop of this instance does not undo it.
    this.#state.poller = stored?.poller;
    return false;
  }

  /** Stopping ends polling; the stored subscriptions are read again by `start()`. */
  override stop(): void {
    clearTimeout(this.#retry);
    super.stop();
    if (this.#stopped) return;
    this.#stopped = true;

    // Give the lease back, so that the instance that takes over does not wait for it to run out.
    void this.#exclusive(async () => {
      if (!this.#stopped) return;
      await this.#refresh();
      if (this.#state.poller?.id !== this.#instance) return;
      delete this.#state.poller;
      await this.#save();
    }).catch(() => undefined);
  }

  /** Store the state, without the cursors of feeds that no longer have a subscriber. */
  async #save(): Promise<void> {
    // A feed nobody subscribes to is not polled, so its cursor would go stale: drop it,
    // and the next subscriber starts from a fresh baseline.
    for (const feed of FIREGOAT_FEEDS) {
      if (this.#feedSubscribers(feed).length === 0) delete this.#state.feeds[feed];
    }

    this.#unsaved = true;
    await this.#resolveStore().save(this.#state);
    this.#unsaved = false;
  }

  /** Polls and subscription changes both read and write the state, so they run one at a time. */
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

/** One notification standing in for many, when a poll finds more than a thread should be sent one by one. */
/**
 * The tools an agent manages its subscriptions with. `provider` is asked on every call,
 * so a host that replaces the running provider can keep the same tools.
 */
export function firegoatTools(provider: () => FiregoatSignals) {
  const target = (agent: { threadId?: string; resourceId?: string } | undefined): ThreadTarget => {
    if (!agent?.threadId || !agent.resourceId) {
      throw new Error('A threadId and resourceId are required to manage Firegoat subscriptions.');
    }
    return { threadId: agent.threadId, resourceId: agent.resourceId };
  };

  return {
    firegoat_subscribe: createTool({
      id: 'firegoat_subscribe',
      description:
        'Subscribe this conversation to Firegoat events. From then on a notification arrives here whenever one happens: ' +
        EVENT_HELP +
        ' Subscribing to an event again replaces its filters.',
      inputSchema: filtersSchema.extend({
        events: z.array(z.enum(FIREGOAT_EVENTS)).min(1).describe('The events to subscribe to.'),
      }),
      execute: async ({ events, ...filters }, { agent }) => {
        const thread = target(agent);
        let unreadable: Error | undefined;
        for (const event of new Set(events)) unreadable = (await provider().watch(thread, event, filters)) ?? unreadable;
        const subscriptions = await provider().listWatches(thread);
        if (!unreadable) return { subscriptions };
        return {
          subscriptions,
          warning: `The subscriptions are stored, but Firegoat could not be read just now, and nothing arrives until it can be: ${unreadable.message}`,
        };
      },
    }),
    firegoat_unsubscribe: createTool({
      id: 'firegoat_unsubscribe',
      description: 'Stop Firegoat notifications for this conversation, for the given events or for all of them.',
      inputSchema: z.object({
        events: z.array(z.enum(FIREGOAT_EVENTS)).optional().describe('The events to stop. Omit to stop all.'),
      }),
      execute: async ({ events }, { agent }) => {
        const thread = target(agent);
        let removed = 0;
        for (const event of new Set(events ?? FIREGOAT_EVENTS)) removed += await provider().unwatch(thread, event);
        return { removed, subscriptions: await provider().listWatches(thread) };
      },
    }),
    firegoat_subscriptions: createTool({
      id: 'firegoat_subscriptions',
      description: 'List the Firegoat events this conversation is subscribed to, with their filters.',
      inputSchema: z.object({}),
      execute: async (_input, { agent }) => ({ subscriptions: await provider().listWatches(target(agent)) }),
    }),
    firegoat_get_report: createTool({
      id: 'firegoat_get_report',
      description:
        'Read a Firegoat run report by its slug (the reportSlug of a run notification, or a slug in a friction or insight notification): ' +
        'outcome, metrics, the verifier checks that passed and failed, summary and recommendations.',
      inputSchema: z.object({ slug: z.string().min(1).describe('The report slug.') }),
      execute: async ({ slug }) => provider().getReport(slug),
    }),
    firegoat_get_friction: createTool({
      id: 'firegoat_get_friction',
      description:
        "Read a Firegoat friction item by its id (the frictionId of a friction notification): its status and comments, how many runs hit it, and the judge's notes and quotes for the 20 latest of them.",
      inputSchema: z.object({ frictionId: z.string().min(1).describe('The friction item id.') }),
      execute: async ({ frictionId }) => {
        const detail = await provider().getFriction(frictionId);
        const hits = detail?.item?.hits;
        if (!Array.isArray(hits)) return detail;
        // A much-hit item has hundreds of quotes; the latest runs say what it looks like now.
        const latest = [...hits].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 20);
        return { ...detail, item: { ...detail.item, hitCount: hits.length, hits: latest } };
      },
    }),
  };
}

function digest(event: FiregoatEventType, notifications: SendNotificationSignalInput[]): SendNotificationSignalInput {
  const priority = notifications.reduce<NotificationPriority>(
    (highest, { priority = 'medium' }) => (PRIORITY_RANK[priority] > PRIORITY_RANK[highest] ? priority : highest),
    'low',
  );
  // High priority first, so that what matters most is in the part of the list that is spelled out.
  const ordered = [...notifications].sort(
    (a, b) => PRIORITY_RANK[b.priority ?? 'medium'] - PRIORITY_RANK[a.priority ?? 'medium'],
  );
  const listed = ordered.slice(0, DIGEST_LISTED);
  const rest = notifications.length - listed.length;
  const sourceIds = notifications.map(notification => notification.sourceId).sort();

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS[event],
    summary: [
      `Firegoat: ${notifications.length} ${EVENT_LABELS[event]} since the last check.`,
      ...listed.map((notification, index) => `${index + 1}. ${notification.summary}`),
      ...(rest > 0 ? [`…and ${rest} more.`] : []),
    ].join('\n'),
    priority,
    sourceId: `digest:${sourceIds[0]}`,
    dedupeKey: `firegoat:digest:${event}:${sourceIds[0]}:${sourceIds[sourceIds.length - 1]}:${sourceIds.length}`,
    attributes: { digest: true, count: notifications.length },
    payload: {
      items: notifications.map(({ summary, priority: itemPriority, sourceId }) => ({ summary, priority: itemPriority, sourceId })),
    },
  };
}

function isFor(subscription: StoredSubscription, target: ThreadTarget, event: FiregoatEventType): boolean {
  return (
    subscription.event === event && subscription.threadId === target.threadId && subscription.resourceId === target.resourceId
  );
}
