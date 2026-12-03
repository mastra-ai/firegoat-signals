import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { SendNotificationSignalInput } from './mastra.ts';
import type { MemoryStorage } from './mastra.ts';
import { dirname, resolve } from 'node:path';

import type { FeedbackCursor, FrictionCursor, TimeCursor } from './feeds.ts';
import type { FiregoatEventType, FiregoatSubscriptionFilters } from './types.ts';

export type StoredSubscription = {
  threadId: string;
  resourceId: string;
  event: FiregoatEventType;
  filters: FiregoatSubscriptionFilters;
};

export type UndeliveredNotification = {
  threadId: string;
  resourceId: string;
  event: FiregoatEventType;
  notification: SendNotificationSignalInput;
  attempts: number;
};

/** Everything the provider needs to survive a restart. */
export type FiregoatState = {
  version: 1;
  subscriptions: StoredSubscription[];
  /** Notifications that could not be sent yet. Each is tried again on the next polls, a limited number of times. */
  undelivered: UndeliveredNotification[];
  /** One cursor per feed that has at least one subscriber. */
  feeds: {
    runs?: TimeCursor;
    insights?: TimeCursor;
    friction?: FrictionCursor;
    feedback?: FeedbackCursor;
  };
  /**
   * The server instance that polls Firegoat, when several share this state.
   * Another instance takes over once `until` (ISO time) has passed, or at once when it
   * runs on the same machine and sees that the process `pid` on `host` no longer exists.
   */
  poller?: { id: string; until: string; host?: string; pid?: number };
};

export const emptyState = (): FiregoatState => ({ version: 1, subscriptions: [], undelivered: [], feeds: {} });

export interface FiregoatStateStore {
  /** The stored state, or undefined when nothing was stored yet. */
  load(): Promise<FiregoatState | undefined>;
  save(state: FiregoatState): Promise<void>;
}

export class MemoryStateStore implements FiregoatStateStore {
  #state: FiregoatState | undefined;

  async load(): Promise<FiregoatState | undefined> {
    return this.#state && structuredClone(this.#state);
  }

  async save(state: FiregoatState): Promise<void> {
    this.#state = structuredClone(state);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Checks what a store returned. Throws when it is not a state this version can use. */
export function parseState(value: unknown): FiregoatState | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    !isObject(value) ||
    value.version !== 1 ||
    !Array.isArray(value.subscriptions) ||
    !value.subscriptions.every(isObject) ||
    !isObject(value.feeds)
  ) {
    throw new Error('not a version 1 Firegoat signals state');
  }
  const state = value as unknown as FiregoatState;
  // Cursors used to be stored under the one event each feed had.
  const { 'run.finished': runs, 'insight.created': insights, 'friction.logged': friction, ...feeds } = value.feeds;
  const cursors: Record<string, unknown> = {
    ...(runs !== undefined && { runs }),
    ...(insights !== undefined && { insights }),
    ...(friction !== undefined && { friction }),
    ...feeds,
  };
  const isTime = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
  const isTimeCursor = (cursor: unknown) =>
    isObject(cursor) && isTime(cursor.since) && isTime(cursor.floor) && isObject(cursor.seen);
  return {
    ...state,
    // A cursor that cannot be used is dropped, and its feed starts over from a fresh baseline.
    feeds: {
      ...(isTimeCursor(cursors.runs) && { runs: cursors.runs }),
      ...(isTimeCursor(cursors.insights) && { insights: cursors.insights }),
      ...(isObject(cursors.friction) && isObject(cursors.friction.items) && { friction: cursors.friction }),
      ...(isObject(cursors.feedback) &&
        isTime(cursors.feedback.since) &&
        Array.isArray(cursors.feedback.ids) && { feedback: cursors.feedback }),
    } as FiregoatState['feeds'],
    undelivered: Array.isArray(state.undelivered)
      ? state.undelivered.filter(entry => isObject(entry) && isObject(entry.notification))
      : [],
    poller:
      isObject(state.poller) && typeof state.poller.until === 'string' && !Number.isNaN(Date.parse(state.poller.until))
        ? state.poller
        : undefined,
  };
}

/**
 * Keeps the state in one JSON file, replaced atomically on every save. For local
 * development only: a deployed server usually has no disk that outlives a restart.
 */
export class FileStateStore implements FiregoatStateStore {
  readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async load(): Promise<FiregoatState | undefined> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }

    try {
      return parseState(JSON.parse(text));
    } catch (error) {
      // Keep the file for inspection instead of letting the next save replace it, and start empty.
      const kept = `${this.path}.unreadable-${Date.now()}`;
      await rename(this.path, kept);
      console.warn(`${this.path} is not usable and was moved to ${kept}:`, error);
      return undefined;
    }
  }

  async save(state: FiregoatState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2));
    await rename(temporary, this.path);
  }
}

export const STATE_THREAD_ID = 'firegoat-signals-state';
export const STATE_RESOURCE_ID = 'firegoat-signals';

/**
 * Keeps the state in the Mastra storage the agent already uses, as the metadata of
 * one reserved thread. It works with every storage adapter and survives restarts
 * and redeploys whenever that storage does, which is what a deployed server needs.
 */
export class ThreadStateStore implements FiregoatStateStore {
  readonly #memory: () => Promise<MemoryStorage | undefined>;

  constructor(memory: () => Promise<MemoryStorage | undefined>) {
    this.#memory = memory;
  }

  async load(): Promise<FiregoatState | undefined> {
    const thread = await (await this.#store()).getThreadById({ threadId: STATE_THREAD_ID });
    const mastra = thread?.metadata?.mastra;
    return isObject(mastra) ? (mastra.firegoatSignals as FiregoatState | undefined) : undefined;
  }

  async save(state: FiregoatState): Promise<void> {
    const store = await this.#store();
    const existing = await store.getThreadById({ threadId: STATE_THREAD_ID });
    const now = new Date();
    await store.saveThread({
      thread: {
        id: STATE_THREAD_ID,
        resourceId: STATE_RESOURCE_ID,
        title: 'Firegoat signals state',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        metadata: { mastra: { firegoatSignals: state } },
      },
    });
  }

  async #store(): Promise<MemoryStorage> {
    const store = await this.#memory();
    if (!store) throw new Error('Firegoat signals need Mastra storage with the memory domain to keep their state');
    return store;
  }
}
