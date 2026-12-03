import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import type { SendNotificationSignalInput } from './mastra.ts';
import type { SignalProviderTarget } from 'mastracode/plugin';

import { FiregoatSignals, leaseHost } from './provider.ts';
import type { FiregoatSignalsOptions } from './provider.ts';
import { FileStateStore, MemoryStateStore } from './state.ts';
import { FakeFiregoat, feedback, friction, insight, run } from './testing.ts';
import { hostModule } from '../test-host.ts';

const { Agent } = await hostModule('@mastra/core/agent');
const { Mastra } = await hostModule('@mastra/core/mastra');
const { LibSQLStore } = await hostModule('@mastra/libsql');

type Sent = { threadId: string; notification: SendNotificationSignalInput };

/** The provider with delivery replaced by a recorder, so tests need no agent. */
class RecordingSignals extends FiregoatSignals {
  sent: Sent[] = [];
  failFor = new Set<string>();

  protected override async notify(notification: SendNotificationSignalInput, target: SignalProviderTarget) {
    if (this.failFor.has(target.threadId)) throw new Error(`thread ${target.threadId} is gone`);
    this.sent.push({ threadId: target.threadId, notification });
  }

  take(): Sent[] {
    return this.sent.splice(0);
  }
}

const A = { threadId: 'thread-a', resourceId: 'user-1' };
const B = { threadId: 'thread-b', resourceId: 'user-1' };

function setup(options: FiregoatSignalsOptions = {}) {
  const api = new FakeFiregoat();
  const store = options.store ?? new MemoryStateStore();
  const create = () => new RecordingSignals({ api, store, now: () => api.now, ...options });
  return { api, store, create, signals: create() };
}

const kinds = (sent: Sent[]) => sent.map(({ threadId, notification }) => `${threadId}:${notification.kind}`);

describe('FiregoatSignals', () => {
  it('reads a list once per poll for all the events taken from it, each thread getting its own', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished', { model: 'haiku' });
    await signals.watch(A, 'run.failed_to_start');
    await signals.watch(B, 'run.retried');
    await signals.watch(B, 'run.finished', { model: 'opus' });

    api.runs.push(
      run('ok', api.at(1)),
      run('gone', api.at(1), { status: 'failed', outcome: null, report: null, reportSlug: null, failureReason: 'sandbox died', retriedAs: 'ok' }),
      run('setup', api.at(-10), { status: 'failed', outcome: null, report: null, reportSlug: null, failureReason: 'setup exited 1' }),
    );
    api.advance(2);
    api.calls = [];
    await signals.poll();

    assert.equal(api.calls.filter(call => call.startsWith('runs:')).length, 1);
    assert.deepEqual(kinds(signals.take()).sort(), [
      'thread-a:run-failed-to-start',
      'thread-a:run-finished',
      'thread-a:run-finished',
      'thread-b:run-retried',
    ]);
  });

  it('notifies status changes, likely fixes and feedback from the moment of subscribing', async () => {
    const { api, store, signals } = setup({ detect: { insightSettleMs: 0 } });
    const card = insight('i', api.at(-60 * 24 * 30));
    const item = friction('f', [api.at(-60)]);
    api.insights = [card];
    api.friction = [item];
    api.feedback = [feedback('old', api.at(-5))];

    await signals.watch(A, 'insight.created');
    await signals.poll();
    await signals.watch(A, 'insight.status_changed', { statuses: ['fixed'] });
    await signals.watch(A, 'friction.status_changed');
    await signals.watch(A, 'friction.likely_fixed');
    await signals.watch(A, 'feedback.filed');
    await signals.poll();
    assert.deepEqual(signals.take(), []);

    card.status = 'accepted';
    card.updatedAt = api.at(1);
    item.status = 'accepted';
    item.likelyFixed = { cleanRuns: 3, since: api.at(1) };
    api.feedback.push(feedback('new', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()).sort(), [
      'thread-a:feedback-filed',
      'thread-a:friction-likely-fixed',
      'thread-a:friction-status-changed',
    ]);

    card.status = 'fixed';
    card.updatedAt = api.at(1);
    api.advance(2);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:insight-status-changed']);

    await signals.unwatch(A, 'insight.status_changed');
    await signals.poll();
    assert.equal((await store.load())!.feeds.insights!.statuses, undefined, 'statuses are only kept while someone wants them');
    assert.deepEqual(Object.keys((await store.load())!.feeds).sort(), ['feedback', 'friction', 'insights']);
  });

  it('does not poll for a subscription on an instance that is not the poller', async () => {
    const { api, create } = setup();
    const poller = create();
    const other = create();
    await poller.watch(A, 'run.finished');
    await poller.poll();

    api.runs.push(run('new', api.at(1)));
    api.advance(2);
    await other.watch(B, 'run.retried');
    assert.deepEqual(other.take(), [], 'the standby instance sends nothing');

    await poller.poll();
    assert.deepEqual(kinds(poller.take()), ['thread-a:run-finished']);
  });

  it('starts a feed over when its stored cursor cannot be used', async () => {
    const { api, store, create } = setup();
    api.runs = [run('old', api.at(-5))];
    await store.save({
      version: 1,
      subscriptions: [{ ...A, event: 'run.finished', filters: {} }],
      undelivered: [],
      feeds: { runs: { seen: {} } },
    } as never);

    const signals = create();
    await signals.poll();
    assert.deepEqual(signals.take(), []);
    assert.equal((await store.load())!.feeds.runs!.since, api.at(-5));
  });

  it('keeps using cursors stored under the old per-event names', async () => {
    const { api, store, create } = setup();
    api.runs = [run('old', api.at(-5))];
    await store.save({
      version: 1,
      subscriptions: [{ ...A, event: 'run.finished', filters: {} }],
      undelivered: [],
      feeds: { 'run.finished': { since: api.at(-1), floor: api.at(-60), seen: { old: api.at(-5) } } },
    } as never);

    const signals = create();
    api.runs.push(run('new', api.at(1)));
    api.advance(2);
    await signals.poll();

    assert.deepEqual(signals.take().map(({ notification }) => notification.sourceId), ['new']);
    assert.deepEqual(Object.keys((await store.load())!.feeds), ['runs']);
  });

  it('reads a report and a friction item on request', async () => {
    const { api, signals } = setup();
    api.runs = [run('a', api.at(-5))];
    api.friction = [friction('f', [api.at(-5)])];
    const tools = signals.getTools();

    const report = await tools.firegoat_get_report.execute!({ slug: 'report-a' }, {} as never);
    assert.equal((report as { slug: string }).slug, 'report-a');
    const item = await tools.firegoat_get_friction.execute!({ frictionId: 'f' }, {} as never);
    assert.equal((item as { item: { id: string } }).item.id, 'f');
  });

  it('notifies a subscribed thread about a run that finishes after it subscribed', async () => {
    const { api, signals } = setup();
    api.runs = [run('old', api.at(-5))];
    await signals.watch(A, 'run.finished');

    await signals.poll();
    assert.deepEqual(signals.take(), [], 'history is not replayed');

    api.runs.push(run('new', api.at(1)));
    api.advance(2);
    await signals.poll();

    const sent = signals.take();
    assert.deepEqual(kinds(sent), ['thread-a:run-finished']);
    assert.equal(sent[0]!.notification.sourceId, 'new');

    await signals.poll();
    assert.deepEqual(signals.take(), [], 'a run is notified once');
  });

  it('catches a run that finishes between subscribing and the first poll', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');

    api.runs.push(run('quick', api.at(0.2)));
    api.advance(1);
    await signals.poll();

    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
  });

  it('delivers every event type, each only to its subscribers', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(A, 'insight.created');
    await signals.watch(B, 'friction.logged');

    api.runs.push(run('r', api.at(1)));
    api.insights.push(insight('i', api.at(1)));
    api.friction.push(friction('f', [api.at(1)]));
    api.advance(3);
    await signals.poll();

    assert.deepEqual(kinds(signals.take()).sort(), [
      'thread-a:insight-created',
      'thread-a:run-finished',
      'thread-b:friction-logged',
    ]);
  });

  it('fetches a feed once per poll for all its subscribers, and not at all without any', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(B, 'run.finished');
    api.calls = [];

    api.runs.push(run('r', api.at(1)));
    api.advance(2);
    await signals.poll();

    assert.equal(api.calls.length, 1);
    assert.match(api.calls[0]!, /^runs:/);
    assert.deepEqual(kinds(signals.take()).sort(), ['thread-a:run-finished', 'thread-b:run-finished']);
  });

  it('applies each subscription its own filters', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished', { outcomes: ['goal_not_met', 'failed'] });
    await signals.watch(B, 'run.finished', { promptId: 'other-prompt' });

    api.runs.push(run('ok', api.at(1)), run('bad', api.at(1), { outcome: 'goal_not_met' }));
    api.runs.push(run('other', api.at(1), { prompt: { id: 'other-prompt', title: 'Other' } }));
    api.advance(2);
    await signals.poll();

    const sent = signals.take();
    assert.deepEqual(sent.map(({ threadId, notification }) => `${threadId}:${notification.sourceId}`).sort(), [
      'thread-a:bad',
      'thread-b:other',
    ]);
  });

  it('replaces the filters when a thread subscribes again', async () => {
    const { signals } = setup();
    await signals.watch(A, 'friction.logged', { minSeverity: 'critical' });
    await signals.watch(A, 'friction.logged', { includeRecurrences: true });

    assert.deepEqual(await signals.listWatches(A), [{ event: 'friction.logged', filters: { includeRecurrences: true } }]);
  });

  it('stops notifying after unsubscribing, and starts fresh when subscribed again', async () => {
    const { api, store, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(A, 'insight.created');

    assert.equal(await signals.unwatch(A, 'run.finished'), 1);
    assert.equal(await signals.unwatch(A, 'run.finished'), 0);
    assert.deepEqual(Object.keys((await store.load())!.feeds), ['insights'], 'an unwatched feed keeps no cursor');

    api.runs.push(run('missed', api.at(1)));
    api.advance(60);
    await signals.poll();
    assert.deepEqual(signals.take(), []);

    await signals.watch(A, 'run.finished');
    await signals.poll();
    assert.deepEqual(signals.take(), [], 'what happened while unsubscribed is not replayed');

    assert.equal(await signals.unwatch(A), 2);
    assert.deepEqual(await signals.listWatches(A), []);
  });

  it('keeps subscriptions and cursors across a restart', async () => {
    const { api, create, signals } = setup();
    await signals.watch(A, 'run.finished', { outcomes: ['succeeded'] });
    api.runs.push(run('before', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.equal(signals.take().length, 1);

    const restarted = create();
    await restarted.start();
    assert.deepEqual(await restarted.listWatches(A), [{ event: 'run.finished', filters: { outcomes: ['succeeded'] } }]);

    api.runs.push(run('during-downtime', api.at(1)));
    api.advance(30);
    await restarted.poll();

    const sent = restarted.take();
    assert.deepEqual(sent.map(({ notification }) => notification.sourceId), ['during-downtime']);
  });

  it('stores its state in a JSON file', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'firegoat-signals-')), 'nested', 'state.json');
    const { create, signals } = setup({ store: new FileStateStore(path) });
    await signals.watch(A, 'friction.logged', { minSeverity: 'major' });

    const stored = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(stored.subscriptions, [{ ...A, event: 'friction.logged', filters: { minSeverity: 'major' } }]);
    assert.deepEqual(stored.feeds, { friction: { items: {}, states: {} } });
    assert.equal((await create().listWatches(A)).length, 1);
  });

  it('starts without subscriptions when the state file is unreadable', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'firegoat-signals-')), 'state.json');
    await writeFile(path, '{ not json');
    const { signals } = setup({ store: new FileStateStore(path) });

    assert.deepEqual(await signals.listWatches(A), []);
    await signals.watch(A, 'run.finished');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).subscriptions.length, 1);

    const kept = (await readdir(dirname(path))).find(name => name.startsWith('state.json.unreadable-'));
    assert.equal(await readFile(join(dirname(path), kept!), 'utf8'), '{ not json', 'the unreadable file is kept');
  });

  it('keeps the other feeds going when one cannot be read, and catches up afterwards', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(A, 'insight.created');

    api.failing.add('runs');
    api.runs.push(run('r', api.at(1)));
    api.insights.push(insight('i', api.at(1)));
    api.advance(3);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:insight-created']);

    api.failing.clear();
    api.advance(1);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
  });

  it('subscribes even when the feed cannot be read yet', async () => {
    const { api, signals } = setup();
    api.failing.add('runs');
    await signals.watch(A, 'run.finished');
    assert.equal((await signals.listWatches(A)).length, 1);

    api.failing.clear();
    await signals.poll();
    api.runs.push(run('r', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
  });

  it('sends a notification late when the thread could not be reached', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    signals.failFor.add(A.threadId);
    await signals.poll();
    assert.deepEqual(signals.take(), []);

    signals.failFor.clear();
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
  });

  it('does not let one unreachable thread hold back another', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(B, 'run.finished');
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    signals.failFor.add(A.threadId);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-b:run-finished']);

    signals.failFor.clear();
    await signals.poll();
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished'], 'the missed notification is sent late');

    await signals.poll();
    assert.deepEqual(signals.take(), []);
  });

  it('does not send late what a thread has unsubscribed from since', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(A, 'insight.created');
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    signals.failFor.add(A.threadId);
    await signals.poll();
    signals.failFor.clear();

    await signals.unwatch(A, 'run.finished');
    await signals.poll();
    assert.deepEqual(signals.take(), []);
  });

  it('reads its subscriptions again after being stopped', async () => {
    const { api, store, signals } = setup();
    await signals.watch(A, 'run.finished');

    signals.stop();
    api.runs.push(run('r', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(signals.take(), [], 'a stopped provider does not poll');

    await signals.start();
    signals.stop();
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
    assert.equal((await store.load())!.subscriptions.length, 1);
  });

  it('keeps the stored subscriptions when stopped in the middle of a poll', async () => {
    const { api, store, signals } = setup();
    await signals.watch(A, 'run.finished');

    const list = api.listCompletedRuns.bind(api);
    api.listCompletedRuns = async query => {
      signals.stop();
      return list(query);
    };
    await signals.poll();

    const stored = (await store.load())!;
    assert.equal(stored.subscriptions.length, 1);
    assert.ok(stored.feeds.runs);
  });

  it('fails rather than starting empty when the store cannot be read, and recovers', async () => {
    const store = new MemoryStateStore();
    const { signals } = setup({ store });
    await signals.watch(A, 'run.finished');

    const load = store.load.bind(store);
    let broken = true;
    store.load = async () => {
      if (broken) throw new Error('EIO');
      return load();
    };
    const restarted = setup({ store }).signals;
    await assert.rejects(restarted.watch(B, 'run.finished'), /EIO/);
    assert.equal((await load())!.subscriptions.length, 1, 'nothing was overwritten');

    broken = false;
    assert.equal((await restarted.listWatches(A)).length, 1);
  });

  it('gives up on a thread that stays unreachable, and forgets what it owed an unsubscribed one', async () => {
    const { api, store, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.watch(B, 'run.finished');
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    signals.failFor.add(A.threadId).add(B.threadId);
    await signals.poll();
    assert.equal((await store.load())!.undelivered.length, 2);

    await signals.unwatch(B);
    for (let i = 0; i < 4; i++) await signals.poll();
    assert.deepEqual((await store.load())!.undelivered, []);

    signals.failFor.clear();
    await signals.poll();
    assert.deepEqual(signals.take(), []);
  });

  it('does not send a thread what happened before it joined a feed others already watch', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');

    api.runs.push(run('before-b', api.at(1)));
    api.advance(2);
    await signals.watch(B, 'run.finished');
    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);

    api.runs.push(run('after-b', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(kinds(signals.take()).sort(), ['thread-a:run-finished', 'thread-b:run-finished']);
  });

  it('skips a feed ahead when it has more rows than can be read', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');

    for (let i = 0; i < 1001; i++) api.runs.push(run(`r${i}`, api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(signals.take(), []);

    api.runs.push(run('next', api.at(1)));
    api.advance(2);
    await signals.poll();
    assert.deepEqual(signals.take().map(({ notification }) => notification.sourceId), ['next']);
  });

  it('refuses a poll interval that change detection cannot keep up with', () => {
    assert.throws(() => setup({ pollInterval: 10 * 60_000 }), /pollInterval must be between/);
    assert.throws(() => setup({ pollInterval: 0 }), /pollInterval must be between/);
  });

  it('sends one digest instead of a flood', async () => {
    const { api, signals } = setup({ maxNotificationsPerPoll: 3 });
    await signals.watch(A, 'run.finished');
    await signals.watch(B, 'run.finished', { outcomes: ['goal_not_met'] });

    for (let i = 0; i < 5; i++) api.runs.push(run(`r${i}`, api.at(1), i === 0 ? { outcome: 'goal_not_met' } : {}));
    api.advance(2);
    await signals.poll();

    const sent = signals.take();
    const digest = sent.find(({ threadId }) => threadId === A.threadId)!.notification;
    assert.equal(sent.length, 2);
    const lines = digest.summary.split('\n');
    assert.equal(lines[0], 'Firegoat: 5 runs finished since the last check.');
    assert.equal(lines.length, 6);
    assert.match(lines[1]!, /^1\. Firegoat run finished \(goal_not_met\)/, 'high priority is listed first');
    assert.equal(digest.priority, 'high');
    assert.equal(digest.sourceId, 'digest:r0');
    assert.equal((digest.payload as { items: unknown[] }).items.length, 5);
    assert.equal(sent.find(({ threadId }) => threadId === B.threadId)!.notification.sourceId, 'r0');
  });

  it('runs polls and subscription changes one at a time', async () => {
    const { api, signals } = setup();
    await signals.watch(A, 'run.finished');
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    await Promise.all([signals.poll(), signals.poll(), signals.watch(B, 'run.finished'), signals.poll()]);

    assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);
  });

  describe('tools', () => {
    const context = (thread: typeof A | undefined) => ({ agent: thread }) as never;

    it('subscribe, list and unsubscribe the calling thread', async () => {
      const { api, signals } = setup();
      const tools = signals.getTools();

      const subscribed = await tools.firegoat_subscribe.execute!(
        { events: ['run.finished', 'friction.logged'], minSeverity: 'major' },
        context(A),
      );
      assert.deepEqual(subscribed, {
        subscriptions: [
          { event: 'run.finished', filters: {} },
          { event: 'friction.logged', filters: { minSeverity: 'major' } },
        ],
      });
      assert.deepEqual(await tools.firegoat_subscriptions.execute!({}, context(B)), { subscriptions: [] });

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await signals.poll();
      assert.deepEqual(kinds(signals.take()), ['thread-a:run-finished']);

      const unsubscribed = await tools.firegoat_unsubscribe.execute!({ events: ['run.finished'] }, context(A));
      assert.deepEqual(unsubscribed, {
        removed: 1,
        subscriptions: [{ event: 'friction.logged', filters: { minSeverity: 'major' } }],
      });
      assert.deepEqual(await tools.firegoat_unsubscribe.execute!({}, context(A)), { removed: 1, subscriptions: [] });
    });

    it('refuse to run outside a thread', async () => {
      const { signals } = setup();
      await assert.rejects(
        async () => signals.getTools().firegoat_subscribe.execute!({ events: ['run.finished'] }, context(undefined)),
        /threadId and resourceId are required/,
      );
    });
  });

  describe('several server instances sharing one store', () => {
    function pair() {
      const first = setup();
      const second = new RecordingSignals({ api: first.api, store: first.store, now: () => first.api.now });
      return { api: first.api, store: first.store, first: first.signals, second };
    }

    it('notify once, from the instance that holds the poller lease', async () => {
      const { api, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await second.poll();
      await first.poll();
      await second.poll();

      assert.deepEqual(kinds(first.take()), ['thread-a:run-finished']);
      assert.deepEqual(second.take(), []);
    });

    it('see a subscription that another instance stored', async () => {
      const { api, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();
      await second.watch(B, 'run.finished');
      assert.deepEqual(await first.listWatches(B), [{ event: 'run.finished', filters: {} }]);

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await first.poll();

      assert.deepEqual(kinds(first.take()).sort(), ['thread-a:run-finished', 'thread-b:run-finished']);
      assert.equal((await second.listWatches(A)).length, 1, 'the poll kept both subscriptions');
    });

    it('keep a subscription stored by another instance while a poll was reading Firegoat', async () => {
      const { api, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      const list = api.listCompletedRuns.bind(api);
      let subscribed = false;
      api.listCompletedRuns = async query => {
        if (!subscribed) {
          subscribed = true;
          await second.watch(B, 'insight.created');
        }
        return list(query);
      };
      await first.poll();

      assert.deepEqual(kinds(first.take()), ['thread-a:run-finished']);
      assert.equal((await second.listWatches(B)).length, 1);
      assert.equal((await second.listWatches(A)).length, 1);
    });

    it('take over polling when the lease holder stops renewing', async () => {
      const { api, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await second.poll();
      assert.deepEqual(second.take(), [], 'the lease is still held');

      api.advance(5);
      await second.poll();
      assert.deepEqual(kinds(second.take()), ['thread-a:run-finished']);
    });

    it('take over polling at once when the lease holder is a process on this machine that has exited', async () => {
      const { api, store, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();

      const exited = spawnSync(process.execPath, ['-e', '']).pid;
      const state = (await store.load())!;
      await store.save({ ...state, poller: { ...state.poller!, id: 'closed-window', host: leaseHost(), pid: exited } });
      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await second.poll();
      assert.deepEqual(kinds(second.take()), ['thread-a:run-finished']);
    });

    it('wait for the lease of a process that is still running, or on another machine', async () => {
      const { api, store, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();
      api.runs.push(run('r', api.at(1)));
      api.advance(2);

      const state = (await store.load())!;
      const exited = spawnSync(process.execPath, ['-e', '']).pid;
      for (const holder of [
        { host: leaseHost(), pid: process.ppid },
        { host: 'another-machine', pid: exited },
        { host: `${leaseHost()}|pid:[4026532999]`, pid: exited },
      ]) {
        await store.save({ ...state, poller: { ...state.poller!, id: 'open-window', ...holder } });
        await second.poll();
        assert.deepEqual(second.take(), []);
      }
    });

    it('leaves the lease to the instance that claimed it in the same instant', async () => {
      const { api, store, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();
      api.runs.push(run('r', api.at(1)));
      api.advance(5);

      // A rival writes its claim right after this one's.
      const rival = { id: 'rival', until: api.at(60) };
      const save = store.save.bind(store);
      let claims = 0;
      store.save = async state => save(state.poller?.id !== 'rival' && claims++ === 0 ? { ...state, poller: rival } : state);
      // Subscribing claims the lease, loses it, and then stores the subscription.
      await second.watch(B, 'run.finished');
      assert.equal(claims, 1);
      assert.deepEqual(second.take(), [], 'the rival polls');
      assert.deepEqual((await store.load())!.poller, rival);
      second.stop();
      await second.listWatches(B);
      assert.deepEqual((await store.load())!.poller, rival);
    });

    it('take over polling at once when the lease holder is stopped', async () => {
      const { api, store, first, second } = pair();
      await first.watch(A, 'run.finished');
      await first.poll();

      first.stop();
      await first.listWatches(A);
      assert.equal((await store.load())!.poller, undefined);

      api.runs.push(run('r', api.at(1)));
      api.advance(2);
      await second.poll();
      assert.deepEqual(kinds(second.take()), ['thread-a:run-finished']);
      assert.equal((await store.load())!.subscriptions.length, 1);
    });
  });

  it('does not keep a subscription that could not be stored', async () => {
    const { store, signals } = setup();
    const save = store.save.bind(store);
    store.save = async () => {
      throw new Error('database unreachable');
    };
    await assert.rejects(signals.watch(A, 'run.finished'), /database unreachable/);

    store.save = save;
    assert.deepEqual(await signals.listWatches(A), []);
  });

  it('keeps trying to load at start, then polls', async () => {
    const { api, store, signals } = setup();
    await signals.watch(A, 'run.finished');
    await signals.poll();
    api.runs.push(run('r', api.at(1)));
    api.advance(2);

    const restarted = new RecordingSignals({ api, store, now: () => api.now });
    const load = store.load.bind(store);
    let failures = 1;
    store.load = async () => {
      if (failures-- > 0) throw new Error('database unreachable');
      return load();
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await restarted.start();
      assert.deepEqual(restarted.take(), []);
      await new Promise(resolve => setTimeout(resolve, 1_200));
    } finally {
      console.warn = warn;
      restarted.stop();
    }
    api.advance(5);
    assert.deepEqual(await restarted.listWatches(A), [{ event: 'run.finished', filters: {} }]);
  });

  it('keeps its state in the Mastra storage by default, across restarts', async () => {
    const api = new FakeFiregoat();
    const storage = new LibSQLStore({ id: 'test', url: ':memory:' });
    const boot = () => {
      const signals = new RecordingSignals({ api, now: () => api.now });
      const agent = new Agent({ id: 'agent', name: 'Agent', instructions: 'test', model: 'openai/gpt-6-luna', signals: [signals] });
      new Mastra({ agents: { agent }, storage, logger: false });
      return signals;
    };

    const first = boot();
    await first.watch(A, 'run.finished', { outcomes: ['goal_not_met'] });
    first.stop();

    api.runs.push(run('down', api.at(1), { outcome: 'goal_not_met' }));
    api.advance(10);
    const second = boot();
    await second.start();
    second.stop();

    assert.deepEqual(await second.listWatches(A), [{ event: 'run.finished', filters: { outcomes: ['goal_not_met'] } }]);
    assert.deepEqual(kinds(second.take()), ['thread-a:run-finished'], 'what happened while down is notified');
    const memory = (await storage.getStore('memory'))!;
    assert.ok((await memory.getThreadById({ threadId: 'firegoat-signals-state' }))?.metadata?.mastra);
  });

  it('creates a notification record through a real agent', async () => {
    const api = new FakeFiregoat();
    const signals = new FiregoatSignals({ api, store: new MemoryStateStore(), now: () => api.now });
    const storage = new LibSQLStore({ id: 'test', url: ':memory:' });
    const agent = new Agent({
      id: 'agent',
      name: 'Agent',
      instructions: 'test',
      model: 'openai/gpt-6-luna',
      signals: [signals],
      // Store the record without waking the thread, so that no model is called.
      notifications: { deliveryPolicy: { default: 'persist' } },
    });
    new Mastra({ agents: { agent }, storage, logger: false });

    assert.deepEqual(Object.keys(await agent.listTools()).filter(name => name.startsWith('firegoat_')).sort(), [
      'firegoat_get_friction',
      'firegoat_get_report',
      'firegoat_subscribe',
      'firegoat_subscriptions',
      'firegoat_unsubscribe',
    ]);

    await signals.watch(A, 'run.finished');
    api.runs.push(run('real', api.at(1), { outcome: 'goal_not_met' }));
    api.advance(2);
    await signals.poll();
    signals.stop();

    const notifications = (await storage.getStore('notifications'))!;
    const records = await notifications.listNotifications({ threadId: A.threadId });
    assert.equal(records.length, 1);
    assert.equal(records[0]!.source, 'firegoat');
    assert.equal(records[0]!.kind, 'run-finished');
    assert.equal(records[0]!.priority, 'high');
    assert.equal(records[0]!.resourceId, A.resourceId);
    assert.match(records[0]!.summary, /goal_not_met/);
    assert.deepEqual(await notifications.listNotifications({ threadId: B.threadId }), []);
  });
});
