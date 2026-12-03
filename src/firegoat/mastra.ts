/**
 * The parts of Mastra's types this plugin uses that `mastracode/plugin` does not export.
 * They are checked against the real ones wherever a value is handed to Mastra.
 */

export type NotificationPriority = 'low' | 'medium' | 'high' | 'urgent';

export type SendNotificationSignalInput = {
  source: string;
  kind: string;
  summary: string;
  priority?: NotificationPriority;
  payload?: unknown;
  sourceId?: string;
  dedupeKey?: string;
  coalesceKey?: string;
  attributes?: Record<string, string | number | boolean | null | undefined>;
  metadata?: Record<string, unknown>;
};

type StoredThread = {
  id: string;
  resourceId: string;
  title?: string;
  createdAt: Date;
  updatedAt: Date;
  metadata?: Record<string, unknown>;
};

/** The memory domain of Mastra storage, as far as the state store uses it. */
export type MemoryStorage = {
  getThreadById(args: { threadId: string }): Promise<StoredThread | null>;
  saveThread(args: { thread: StoredThread }): Promise<unknown>;
};
