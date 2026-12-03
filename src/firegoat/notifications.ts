import type { NotificationPriority, SendNotificationSignalInput } from './mastra.ts';

import type {
  FiregoatCardStatus,
  FiregoatEvent,
  FiregoatFeedback,
  FiregoatEventType,
  FiregoatFriction,
  FiregoatFrictionSeverity,
  FiregoatInsight,
  FiregoatRun,
  FiregoatRunResult,
  FiregoatSubscriptionFilters,
} from './types.ts';

/** The notification `source` of everything this provider sends. */
export const FIREGOAT_SOURCE = 'firegoat';

/** Notification `kind` per event type. */
export const FIREGOAT_KINDS = {
  'run.finished': 'run-finished',
  'run.retried': 'run-retried',
  'run.failed_to_start': 'run-failed-to-start',
  'insight.created': 'insight-created',
  'insight.regressed': 'insight-regressed',
  'insight.status_changed': 'insight-status-changed',
  'friction.logged': 'friction-logged',
  'friction.status_changed': 'friction-status-changed',
  'friction.likely_fixed': 'friction-likely-fixed',
  'feedback.filed': 'feedback-filed',
} as const satisfies Record<FiregoatEventType, string>;

const SEVERITY_RANK: Record<FiregoatFrictionSeverity, number> = { minor: 0, major: 1, critical: 2 };
const SEVERITY_PRIORITY: Record<FiregoatFrictionSeverity, NotificationPriority> = {
  minor: 'low',
  major: 'medium',
  critical: 'high',
};

const BAD_RESULTS: FiregoatRunResult[] = ['failed', 'goal_not_met', 'scoring_failed'];

export function runResult(run: FiregoatRun): FiregoatRunResult {
  if (run.outcome) return run.outcome;
  if (run.status === 'failed') return 'failed';
  return 'unscored';
}

function eventPromptIds(event: FiregoatEvent): (string | null | undefined)[] {
  if ('run' in event) return [event.run.prompt?.id, event.run.prompt?.parentPromptId];
  if ('insight' in event) return [event.insight.sourcePrompt?.id];
  if ('friction' in event) return event.friction.prompts.map(prompt => prompt.id);
  return [];
}

/** Whether a subscription with these filters wants this event. */
export function matchesFilters(event: FiregoatEvent, filters: FiregoatSubscriptionFilters = {}): boolean {
  if (filters.promptId && !eventPromptIds(event).includes(filters.promptId)) return false;

  if ('run' in event) {
    if (filters.model && !event.run.model?.toLowerCase().includes(filters.model.toLowerCase())) return false;
    if (filters.harness && event.run.harness?.toLowerCase() !== filters.harness.toLowerCase()) return false;
    if (event.type === 'run.finished' && filters.outcomes?.length) return filters.outcomes.includes(runResult(event.run));
  }

  if (event.type === 'insight.created' && event.insight.duplicateOf && !filters.includeDuplicates) return false;
  if (event.type === 'insight.status_changed' && filters.statuses?.length) {
    return filters.statuses.includes(event.insight.status);
  }

  if ('friction' in event) {
    if (filters.minSeverity && SEVERITY_RANK[event.friction.severity] < SEVERITY_RANK[filters.minSeverity]) return false;
    if (event.type === 'friction.logged' && event.recurrence && !filters.includeRecurrences) return false;
    if (event.type === 'friction.status_changed' && filters.statuses?.length) {
      return filters.statuses.includes(event.friction.status);
    }
  }

  return true;
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function runNotification(run: FiregoatRun): SendNotificationSignalInput {
  const result = runResult(run);
  const title = run.prompt?.title ?? run.runId;
  const runner = [run.harness, run.model].filter(Boolean).join(' / ');
  const checks = run.report?.reward?.count;
  const details = [
    runner,
    checks ? `${checks.passed}/${checks.total} checks passed` : undefined,
    run.report?.metrics?.time ?? undefined,
    run.failureReason ? `reason: ${truncate(run.failureReason, 160)}` : undefined,
  ].filter(Boolean);

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['run.finished'],
    summary: `Firegoat run finished (${result}): "${truncate(title, 100)}"${details.length ? ` — ${details.join(', ')}` : ''}. ${run.report?.url ?? run.runUrl}`,
    priority: BAD_RESULTS.includes(result) ? 'high' : 'medium',
    sourceId: run.runId,
    dedupeKey: `firegoat:run:${run.runId}`,
    attributes: {
      runId: run.runId,
      result,
      promptId: run.prompt?.id,
      reportSlug: run.report?.slug ?? run.reportSlug,
    },
    payload: {
      runId: run.runId,
      status: run.status,
      outcome: run.outcome,
      failureReason: run.failureReason,
      completedAt: run.completedAt,
      prompt: run.prompt ? { id: run.prompt.id, title: run.prompt.title } : null,
      harness: run.harness,
      model: run.model,
      reportSlug: run.report?.slug ?? run.reportSlug,
      url: run.report?.url ?? run.runUrl,
      checks: checks ?? null,
      metrics: run.report?.metrics ?? null,
    },
  };
}

function insightNotification(insight: FiregoatInsight): SendNotificationSignalInput {
  const origin = insight.sourcePrompt ? ` from "${truncate(insight.sourcePrompt.title, 80)}"` : '';
  const sizing = [
    insight.effort ? `effort ${insight.effort}` : undefined,
    insight.estimatedImpact ? `impact: ${truncate(insight.estimatedImpact, 120)}` : undefined,
  ].filter(Boolean);

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['insight.created'],
    summary: `New Firegoat insight${origin}: "${truncate(insight.title, 160)}"${sizing.length ? ` (${sizing.join('; ')})` : ''}`,
    priority: insight.regressionOf ? 'high' : 'medium',
    sourceId: insight.id,
    dedupeKey: `firegoat:insight:${insight.id}`,
    attributes: {
      insightId: insight.id,
      promptId: insight.sourcePrompt?.id,
      runSlug: insight.sourceRunSlug,
      regression: insight.regressionOf ? true : undefined,
    },
    payload: {
      insightId: insight.id,
      title: insight.title,
      content: truncate(insight.content, 2000),
      effort: insight.effort,
      estimatedImpact: insight.estimatedImpact,
      status: insight.status,
      sourceRunSlug: insight.sourceRunSlug,
      sourcePrompt: insight.sourcePrompt,
      regressionOf: insight.regressionOf?.id ?? null,
      frictionIds: insight.frictionIds,
      createdAt: insight.createdAt,
    },
  };
}

function frictionNotification(
  eventId: string,
  friction: FiregoatFriction,
  recurrence: boolean,
  runSlugs: string[],
): SendNotificationSignalInput {
  const prompts = friction.prompts.map(prompt => `"${truncate(prompt.title, 60)}"`).slice(0, 3);

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['friction.logged'],
    summary: `${recurrence ? 'Firegoat friction hit again' : 'New Firegoat friction'} (${friction.severity}${friction.cause ? `, cause: ${friction.cause}` : ''}): "${truncate(friction.title, 160)}"${prompts.length ? ` — in ${prompts.join(', ')}` : ''}`,
    priority: recurrence ? 'low' : SEVERITY_PRIORITY[friction.severity],
    sourceId: friction.id,
    dedupeKey: `firegoat:friction:${eventId}`,
    attributes: {
      frictionId: friction.id,
      severity: friction.severity,
      cause: friction.cause,
      recurrence,
      runSlug: runSlugs[0],
    },
    payload: {
      frictionId: friction.id,
      title: friction.title,
      severity: friction.severity,
      cause: friction.cause,
      status: friction.status,
      recurrence,
      prompts: friction.prompts,
      firstSeen: friction.firstSeen,
      lastSeen: friction.lastSeen,
      runCount: friction.runsHit,
      runSlugs,
    },
  };
}

const runLabel = (run: FiregoatRun) =>
  `"${truncate(run.prompt?.title ?? run.runId, 100)}"${run.harness || run.model ? ` (${[run.harness, run.model].filter(Boolean).join(' / ')})` : ''}`;

function runRetriedNotification(run: FiregoatRun): SendNotificationSignalInput {
  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['run.retried'],
    summary: `Firegoat retried a run of ${runLabel(run)}${run.failureReason ? ` after: ${truncate(run.failureReason, 160)}` : ''}. The new run is ${run.retriedAs}.`,
    priority: 'low',
    sourceId: run.runId,
    dedupeKey: `firegoat:run-retried:${run.runId}`,
    attributes: { runId: run.runId, retriedAs: run.retriedAs, promptId: run.prompt?.id },
    payload: {
      runId: run.runId,
      retriedAs: run.retriedAs,
      failureReason: run.failureReason,
      completedAt: run.completedAt,
      prompt: run.prompt ? { id: run.prompt.id, title: run.prompt.title } : null,
      harness: run.harness,
      model: run.model,
      url: run.runUrl,
    },
  };
}

function runFailedToStartNotification(run: FiregoatRun): SendNotificationSignalInput {
  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['run.failed_to_start'],
    summary: `Firegoat run of ${runLabel(run)} failed without producing a report, in setup or before the agent started${run.failureReason ? `: ${truncate(run.failureReason, 200)}` : ''}. ${run.runUrl}`,
    priority: 'high',
    sourceId: run.runId,
    dedupeKey: `firegoat:run-failed-to-start:${run.runId}`,
    attributes: { runId: run.runId, promptId: run.prompt?.id },
    payload: {
      runId: run.runId,
      failureReason: run.failureReason,
      completedAt: run.completedAt,
      prompt: run.prompt ? { id: run.prompt.id, title: run.prompt.title } : null,
      harness: run.harness,
      model: run.model,
      url: run.runUrl,
    },
  };
}

function insightRegressedNotification(insight: FiregoatInsight): SendNotificationSignalInput {
  const created = insightNotification(insight);
  const fixedAt = insight.regressionOf?.fixedAt;
  return {
    ...created,
    kind: FIREGOAT_KINDS['insight.regressed'],
    summary: `Firegoat insight regressed: "${truncate(insight.title, 160)}" came back${insight.sourcePrompt ? ` in "${truncate(insight.sourcePrompt.title, 80)}"` : ''} after it was marked fixed${fixedAt ? ` on ${fixedAt.slice(0, 10)}` : ''}.`,
    priority: 'high',
    dedupeKey: `firegoat:insight-regressed:${insight.id}`,
  };
}

function insightStatusNotification(
  eventId: string,
  insight: FiregoatInsight,
  from: FiregoatCardStatus | undefined,
): SendNotificationSignalInput {
  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['insight.status_changed'],
    summary: `Firegoat insight "${truncate(insight.title, 160)}" ${from ? `changed from ${from} to ${insight.status}` : `was reopened as ${insight.status}`}.`,
    priority: 'low',
    sourceId: insight.id,
    dedupeKey: `firegoat:insight-status:${eventId}`,
    attributes: { insightId: insight.id, status: insight.status, from, promptId: insight.sourcePrompt?.id },
    payload: {
      insightId: insight.id,
      title: insight.title,
      status: insight.status,
      from: from ?? null,
      fixedAt: insight.fixedAt ?? null,
      sourcePrompt: insight.sourcePrompt,
      updatedAt: insight.updatedAt,
    },
  };
}

function frictionStateNotification(
  event: Extract<FiregoatEvent, { type: 'friction.status_changed' | 'friction.likely_fixed' }>,
): SendNotificationSignalInput {
  const { friction } = event;
  const title = `"${truncate(friction.title, 160)}" (${friction.severity})`;
  const summary =
    event.type === 'friction.status_changed'
      ? `Firegoat friction ${title} changed from ${event.from} to ${friction.status}.`
      : `Firegoat friction ${title} is likely fixed: ${friction.likelyFixed?.cleanRuns ?? 'several'} later runs passed without hitting it.`;

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS[event.type],
    summary,
    priority: event.type === 'friction.likely_fixed' ? 'medium' : 'low',
    sourceId: friction.id,
    dedupeKey: `firegoat:${FIREGOAT_KINDS[event.type]}:${event.id}`,
    attributes: {
      frictionId: friction.id,
      severity: friction.severity,
      status: friction.status,
      from: event.type === 'friction.status_changed' ? event.from : undefined,
    },
    payload: {
      frictionId: friction.id,
      title: friction.title,
      severity: friction.severity,
      cause: friction.cause,
      status: friction.status,
      from: event.type === 'friction.status_changed' ? event.from : null,
      likelyFixed: friction.likelyFixed ?? null,
      prompts: friction.prompts,
      lastSeen: friction.lastSeen,
    },
  };
}

function feedbackNotification(feedback: FiregoatFeedback): SendNotificationSignalInput {
  const type = feedback.meta?.feedbackType?.replace('_', ' ') ?? 'feedback';
  const filer = [feedback.meta?.agent, feedback.meta?.model].filter(Boolean).join(' / ');

  return {
    source: FIREGOAT_SOURCE,
    kind: FIREGOAT_KINDS['feedback.filed'],
    summary: `An agent filed a ${type} on Firegoat${filer ? ` (${filer})` : ''}: "${truncate(feedback.title, 160)}"`,
    priority: feedback.meta?.feedbackType === 'bug' ? 'medium' : 'low',
    sourceId: feedback.id,
    dedupeKey: `firegoat:feedback:${feedback.id}`,
    attributes: { feedbackId: feedback.id, feedbackType: feedback.meta?.feedbackType },
    payload: {
      feedbackId: feedback.id,
      title: feedback.title,
      body: truncate(feedback.body, 2000),
      meta: feedback.meta,
      status: feedback.status,
      createdAt: feedback.createdAt,
    },
  };
}

/** The notification a thread receives for an event. */
export function toNotification(event: FiregoatEvent): SendNotificationSignalInput {
  switch (event.type) {
    case 'run.finished':
      return runNotification(event.run);
    case 'run.retried':
      return runRetriedNotification(event.run);
    case 'run.failed_to_start':
      return runFailedToStartNotification(event.run);
    case 'insight.created':
      return insightNotification(event.insight);
    case 'insight.regressed':
      return insightRegressedNotification(event.insight);
    case 'insight.status_changed':
      return insightStatusNotification(event.id, event.insight, event.from);
    case 'friction.logged':
      return frictionNotification(event.id, event.friction, event.recurrence, event.runSlugs);
    case 'friction.status_changed':
    case 'friction.likely_fixed':
      return frictionStateNotification(event);
    case 'feedback.filed':
      return feedbackNotification(event.feedback);
  }
}
