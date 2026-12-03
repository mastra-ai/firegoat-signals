import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FIREGOAT_KINDS, matchesFilters, runResult, toNotification } from './notifications.ts';
import { feedback, friction, insight, PROMPT, run } from './testing.ts';
import type { FiregoatEvent } from './types.ts';

const AT = '2026-12-02T12:00:00.000Z';
const runEvent = (overrides = {}): FiregoatEvent => ({ type: 'run.finished', id: 'a', run: run('a', AT, overrides) });
const insightEvent = (overrides = {}): FiregoatEvent => ({ type: 'insight.created', id: 'i', insight: insight('i', AT, overrides) });
const frictionEvent = (overrides = {}, recurrence = false): FiregoatEvent => ({
  type: 'friction.logged',
  id: `f:${AT}`,
  friction: friction('f', [AT], overrides),
  recurrence,
  runSlugs: ['report-f-0'],
});

describe('runResult', () => {
  it('names how a run ended', () => {
    assert.equal(runResult(run('a', AT)), 'succeeded');
    assert.equal(runResult(run('a', AT, { outcome: 'goal_not_met' })), 'goal_not_met');
    assert.equal(runResult(run('a', AT, { status: 'failed', outcome: null })), 'failed');
    assert.equal(runResult(run('a', AT, { outcome: null })), 'unscored');
  });
});

describe('matchesFilters', () => {
  it('matches everything without filters', () => {
    assert.ok(matchesFilters(runEvent()));
    assert.ok(matchesFilters(insightEvent()));
    assert.ok(matchesFilters(frictionEvent()));
  });

  it('filters by prompt, including a run of a sub-prompt', () => {
    assert.ok(matchesFilters(runEvent(), { promptId: PROMPT.id }));
    assert.ok(!matchesFilters(runEvent(), { promptId: 'other' }));
    assert.ok(matchesFilters(runEvent({ prompt: { id: 'child', title: 'Lane', parentPromptId: 'parent' } }), { promptId: 'parent' }));
    assert.ok(!matchesFilters(insightEvent({ sourcePrompt: null }), { promptId: PROMPT.id }));
    assert.ok(matchesFilters(frictionEvent(), { promptId: PROMPT.id }));
  });

  it('filters runs by outcome', () => {
    assert.ok(!matchesFilters(runEvent(), { outcomes: ['goal_not_met', 'failed'] }));
    assert.ok(matchesFilters(runEvent({ outcome: 'goal_not_met' }), { outcomes: ['goal_not_met', 'failed'] }));
    assert.ok(matchesFilters(runEvent({ status: 'failed', outcome: null }), { outcomes: ['failed'] }));
    assert.ok(matchesFilters(insightEvent(), { outcomes: ['failed'] }), 'outcomes only applies to runs');
  });

  it('leaves out insights folded into an existing card unless asked', () => {
    const duplicate = insightEvent({ duplicateOf: { id: 'orig', title: 'Original', status: 'open' } });
    assert.ok(!matchesFilters(duplicate));
    assert.ok(matchesFilters(duplicate, { includeDuplicates: true }));
  });

  it('filters friction by severity and leaves recurrences out unless asked', () => {
    assert.ok(!matchesFilters(frictionEvent({ severity: 'minor' }), { minSeverity: 'major' }));
    assert.ok(matchesFilters(frictionEvent({ severity: 'critical' }), { minSeverity: 'major' }));
    assert.ok(!matchesFilters(frictionEvent({}, true)));
    assert.ok(matchesFilters(frictionEvent({}, true), { includeRecurrences: true }));
  });
});

describe('toNotification', () => {
  it('describes a finished run', () => {
    const notification = toNotification(runEvent());

    assert.equal(notification.source, 'firegoat');
    assert.equal(notification.kind, FIREGOAT_KINDS['run.finished']);
    assert.equal(notification.priority, 'medium');
    assert.equal(notification.dedupeKey, 'firegoat:run:a');
    assert.match(notification.summary, /succeeded/);
    assert.match(notification.summary, /Getting Started/);
    assert.match(notification.summary, /8\/8 checks passed/);
    assert.match(notification.summary, /https:\/\/firegoat\.ai\/evals\/mastra\.ai\/report-a/);
    assert.equal(notification.attributes?.result, 'succeeded');
  });

  it('raises the priority of a run that did not succeed', () => {
    assert.equal(toNotification(runEvent({ outcome: 'goal_not_met' })).priority, 'high');
    const failed = toNotification(runEvent({ status: 'failed', outcome: null, report: null, failureReason: 'sandbox died' }));
    assert.equal(failed.priority, 'high');
    assert.equal(toNotification(runEvent({ outcome: 'excluded' })).priority, 'medium');
    assert.match(failed.summary, /failed/);
    assert.match(failed.summary, /sandbox died/);
    assert.match(failed.summary, /\/runs\/a/);
  });

  it('describes a new insight', () => {
    const notification = toNotification(insightEvent());

    assert.equal(notification.kind, 'insight-created');
    assert.equal(notification.dedupeKey, 'firegoat:insight:i');
    assert.match(notification.summary, /Insight i/);
    assert.match(notification.summary, /effort low/);
    assert.equal(toNotification(insightEvent({ regressionOf: { id: 'x', fixedAt: AT } })).priority, 'high');
  });

  it('describes friction, with a distinct dedupe key per hit', () => {
    const first = toNotification(frictionEvent({ severity: 'critical' }));
    assert.equal(first.kind, 'friction-logged');
    assert.equal(first.priority, 'high');
    assert.match(first.summary, /^New Firegoat friction \(critical, cause: provider\)/);
    assert.equal(first.dedupeKey, `firegoat:friction:f:${AT}`);
    assert.deepEqual((first.payload as { runSlugs: string[] }).runSlugs, ['report-f-0']);

    const again = toNotification(frictionEvent({}, true));
    assert.equal(again.priority, 'low');
    assert.match(again.summary, /^Firegoat friction hit again/);
  });

  it('keeps summaries on one line', () => {
    const notification = toNotification(insightEvent({ title: `line one\nline two ${'x'.repeat(400)}` }));
    assert.ok(!notification.summary.includes('\n'));
    assert.ok(notification.summary.length < 400);
  });

  it('filters run events by model and harness', () => {
    for (const type of ['run.finished', 'run.retried', 'run.failed_to_start'] as const) {
      const event: FiregoatEvent = { type, id: 'a', run: run('a', AT) };
      assert.ok(matchesFilters(event, { model: 'HAIKU', harness: 'Claude-Code' }));
      assert.ok(!matchesFilters(event, { model: 'opus' }));
      assert.ok(!matchesFilters(event, { harness: 'codex' }));
      assert.ok(!matchesFilters({ type, id: 'a', run: run('a', AT, { model: null }) }, { model: 'haiku' }));
    }
  });

  it('filters status changes by the new status, and friction state events by severity', () => {
    const status: FiregoatEvent = { type: 'insight.status_changed', id: 'i:x', insight: insight('i', AT, { status: 'fixed' }), from: 'open' };
    assert.ok(matchesFilters(status, { statuses: ['fixed'] }));
    assert.ok(!matchesFilters(status, { statuses: ['dismissed'] }));

    const changed: FiregoatEvent = { type: 'friction.status_changed', id: 'f:fixed', friction: friction('f', [AT], { status: 'fixed', severity: 'minor' }), from: 'open' };
    assert.ok(matchesFilters(changed, { statuses: ['fixed'] }));
    assert.ok(!matchesFilters(changed, { statuses: ['open'] }));
    assert.ok(!matchesFilters(changed, { minSeverity: 'major' }));
    assert.ok(!matchesFilters(changed, { promptId: 'other' }));
  });

  it('describes every event with its own kind and dedupe key', () => {
    const failed = run('a', AT, { status: 'failed', outcome: null, report: null, reportSlug: null, failureReason: 'canary prepare exited 1', retriedAs: 'b' });
    const card = friction('f', [AT], { likelyFixed: { cleanRuns: 3, since: AT } });
    const events: FiregoatEvent[] = [
      runEvent(),
      { type: 'run.retried', id: 'a', run: failed },
      { type: 'run.failed_to_start', id: 'a', run: failed },
      insightEvent(),
      { type: 'insight.regressed', id: 'i', insight: insight('i', AT, { regressionOf: { id: 'x', fixedAt: AT } }) },
      { type: 'insight.status_changed', id: `i:${AT}`, insight: insight('i', AT, { status: 'fixed' }), from: 'open' },
      frictionEvent(),
      { type: 'friction.status_changed', id: 'f:fixed', friction: { ...card, status: 'fixed' }, from: 'open' },
      { type: 'friction.likely_fixed', id: `f:${AT}`, friction: card },
      { type: 'feedback.filed', id: 'fb', feedback: feedback('fb', AT) },
    ];
    const notifications = events.map(toNotification);

    assert.deepEqual(notifications.map(n => n.kind), Object.values(FIREGOAT_KINDS));
    assert.equal(new Set(notifications.map(n => n.dedupeKey)).size, events.length);
    for (const n of notifications) assert.ok(!n.summary.includes('\n') && n.summary.length < 500, n.summary);

    assert.match(notifications[1]!.summary, /retried a run of "Getting Started".*after: canary prepare exited 1\. The new run is b\./);
    assert.match(notifications[2]!.summary, /failed without producing a report, in setup or before the agent started: canary prepare exited 1/);
    assert.equal(notifications[2]!.priority, 'high');
    assert.match(notifications[4]!.summary, /came back in "Getting Started" after it was marked fixed on 2026-12-02/);
    assert.match(notifications[5]!.summary, /changed from open to fixed/);
    assert.match(notifications[7]!.summary, /changed from open to fixed/);
    assert.match(notifications[8]!.summary, /likely fixed: 3 later runs/);
    assert.match(notifications[9]!.summary, /filed a bug on Firegoat \(claude-code \/ claude-haiku-4-5-20251001\): "Feedback fb"/);
    assert.match(toNotification({ type: 'insight.status_changed', id: 'i:y', insight: insight('i', AT) }).summary, /was reopened as open/);
  });
});
