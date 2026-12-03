import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { detectFeedback, detectFriction, detectInsights, detectRuns } from './feeds.ts';
import { FakeFiregoat, feedback, friction, hit, insight, run } from './testing.ts';
import type { FiregoatEvent } from './types.ts';

const types = (result: { events: FiregoatEvent[] }) => result.events.map(event => `${event.type}:${event.id}`);
const ids = (result: { events: { id: string }[] }) => result.events.map(event => event.id);

describe('detectRuns', () => {
  it('records history silently on first observation', async () => {
    const api = new FakeFiregoat();
    api.runs = [run('a', api.at(-60)), run('b', api.at(-10))];

    const first = await detectRuns(api, undefined, { now: api.now });

    assert.deepEqual(first.events, []);
    assert.equal(first.cursor.since, api.at(-10));
    assert.deepEqual(Object.keys(first.cursor.seen).sort(), ['a', 'b']);
  });

  it('reports each newly finished run exactly once', async () => {
    const api = new FakeFiregoat();
    api.runs = [run('a', api.at(-10))];
    let { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(run('b', api.at(1)));
    let result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), ['b']);
    cursor = result.cursor;

    result = await detectRuns(api, cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), []);
  });

  it('keeps reporting after a run dated in the future', async () => {
    const api = new FakeFiregoat();
    let { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(run('future', api.at(60 * 24 * 365)));
    let result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), ['future']);
    cursor = result.cursor;

    api.runs.push(run('b', api.at(1)));
    result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), ['b']);
  });

  it('does not mutate the previous cursor', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });
    const snapshot = structuredClone(cursor);

    api.runs.push(run('b', api.at(1)));
    await detectRuns(api, cursor, { now: api.advance(2) });

    assert.deepEqual(cursor, snapshot);
  });

  it('reports a run whose completedAt lands before one already seen', async () => {
    const api = new FakeFiregoat();
    let { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(run('late', api.at(3)));
    let result = await detectRuns(api, cursor, { now: api.advance(4) });
    assert.deepEqual(ids(result), ['late']);

    // Commits out of order: an earlier completedAt becomes visible afterwards.
    api.runs.push(run('early', api.at(-2)));
    result = await detectRuns(api, result.cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), ['early']);
  });

  it('holds a finished run until it has an outcome', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    const unscored = run('a', api.at(1), { outcome: null, report: null, reportSlug: null });
    api.runs.push(unscored);
    let result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), []);

    unscored.outcome = 'goal_not_met';
    result = await detectRuns(api, result.cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), ['a']);
    assert.equal(result.events[0]!.type === 'run.finished' && result.events[0]!.run.outcome, 'goal_not_met');
  });

  it('reports a run that never gets an outcome once the settle time passes', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(run('a', api.at(1), { outcome: null, report: null }));
    let result = await detectRuns(api, cursor, { now: api.advance(2), runSettleMs: 5 * 60_000 });
    assert.deepEqual(ids(result), []);

    result = await detectRuns(api, result.cursor, { now: api.advance(5), runSettleMs: 5 * 60_000 });
    assert.deepEqual(ids(result), ['a']);

    result = await detectRuns(api, result.cursor, { now: api.advance(1), runSettleMs: 5 * 60_000 });
    assert.deepEqual(ids(result), []);
  });

  it('skips a failed run that was retried and reports the retry', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    const failed = run('a', api.at(1), { status: 'failed', outcome: null, report: null, failureReason: 'sandbox died' });
    api.runs.push(failed);
    let result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), [], 'a failed run is held in case it is retried');

    failed.retriedAs = 'b';
    api.runs.push(run('b', api.at(3)));
    result = await detectRuns(api, result.cursor, { now: api.advance(4) });
    assert.deepEqual(types(result), ['run.retried:a', 'run.finished:b']);

    result = await detectRuns(api, result.cursor, { now: api.advance(10) });
    assert.deepEqual(ids(result), []);
  });

  it('reports a run that failed without a report as failed to start, once it will not be retried', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(
      run('setup', api.at(1), { status: 'failed', outcome: null, report: null, reportSlug: null, failureReason: 'canary prepare exited 1' }),
      run('cancelled', api.at(1), { status: 'failed', outcome: null, report: null, reportSlug: null, failureReason: 'cancelled' }),
      run('crashed', api.at(1), { status: 'failed', outcome: null, failureReason: 'agent crashed' }),
    );
    let result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(types(result), ['run.finished:cancelled']);

    result = await detectRuns(api, result.cursor, { now: api.advance(5) });
    assert.deepEqual(types(result).sort(), ['run.failed_to_start:setup', 'run.finished:crashed', 'run.finished:setup']);
  });

  it('reads past a full page that holds a row without a completion time', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    for (let index = 0; index < 1500; index++) api.runs.push(run(`r${index}`, new Date(api.now.getTime() + index + 1).toISOString()));
    const list = api.listCompletedRuns.bind(api);
    api.listCompletedRuns = async params => {
      const rows = await list(params);
      if (rows[5]) rows[5].completedAt = null;
      return rows;
    };

    const result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.ok(result.events.length >= 1498, `${result.events.length} events`);
  });

  it('reports a cancelled run without waiting', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.runs.push(run('a', api.at(1), { status: 'failed', outcome: null, report: null, failureReason: 'cancelled' }));
    const result = await detectRuns(api, cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), ['a']);
  });

  it('pages through more finished runs than one page holds', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    // 2300 runs, 600 of which share one completedAt that straddles a page boundary.
    for (let i = 0; i < 700; i++) api.runs.push(run(`r${String(i).padStart(4, '0')}`, api.at(1 + i / 10_000)));
    for (let i = 700; i < 1300; i++) api.runs.push(run(`r${String(i).padStart(4, '0')}`, api.at(2)));
    for (let i = 1300; i < 2300; i++) api.runs.push(run(`r${i}`, api.at(2 + i / 10_000)));

    const result = await detectRuns(api, cursor, { now: api.advance(3) });
    assert.equal(result.events.length, 2300);
    assert.equal(new Set(ids(result)).size, 2300);
  });

  it('fails loudly when the feed cannot be paged', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    for (let i = 0; i < 1001; i++) api.runs.push(run(`r${i}`, api.at(1)));
    await assert.rejects(detectRuns(api, cursor, { now: api.advance(2) }), /more than 1000 rows at/);

    api.runs = api.runs.slice(0, 1000).map((r, i) => run(r.runId, api.at(-1 + i / 10_000)));
    api.listCompletedRuns = async () => [...api.runs].reverse();
    await assert.rejects(detectRuns(api, cursor, { now: api.now }), /not sorted oldest first/);
  });

  it('keeps the seen set bounded', async () => {
    const api = new FakeFiregoat();
    let { cursor } = await detectRuns(api, undefined, { now: api.now });

    for (let i = 0; i < 50; i++) {
      api.runs.push(run(`r${i}`, api.at(0.5)));
      cursor = (await detectRuns(api, cursor, { now: api.advance(10) })).cursor;
    }

    assert.ok(Object.keys(cursor.seen).length <= 3, `seen has ${Object.keys(cursor.seen).length} entries`);
  });

  it('starts over silently when the cursor is older than the API reaches back', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectRuns(api, undefined, { now: api.now });

    api.advance(8 * 24 * 60);
    api.runs.push(run('a', api.at(-60)));
    const result = await detectRuns(api, cursor, { now: api.now });

    assert.deepEqual(ids(result), []);
    assert.ok(result.cursor.seen.a);
  });
});

describe('detectInsights', () => {
  it('records history silently on first observation', async () => {
    const api = new FakeFiregoat();
    api.insights = [insight('a', api.at(-30))];

    const first = await detectInsights(api, undefined, { now: api.now });

    assert.deepEqual(first.events, []);
    assert.deepEqual(Object.keys(first.cursor.seen), ['a']);
  });

  it('reports a newly created insight exactly once', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    api.insights.push(insight('a', api.at(1)));
    let result = await detectInsights(api, cursor, { now: api.advance(3) });
    assert.deepEqual(ids(result), ['a']);

    result = await detectInsights(api, result.cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), []);
  });

  it('does not report an old insight that was only updated', async () => {
    const api = new FakeFiregoat();
    const old = insight('old', api.at(-3 * 24 * 60));
    api.insights = [old];
    const { cursor } = await detectInsights(api, undefined, { now: api.now });
    assert.deepEqual(cursor.seen, {}, 'outside the baseline window, so not in the seen set');

    old.status = 'fixed';
    old.updatedAt = api.at(1);
    const result = await detectInsights(api, cursor, { now: api.advance(3) });
    assert.deepEqual(ids(result), []);
  });

  it('does not report a baselined insight again when it is updated', async () => {
    const api = new FakeFiregoat();
    const known = insight('known', api.at(-30));
    api.insights = [known];
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    known.updatedAt = api.at(1);
    const result = await detectInsights(api, cursor, { now: api.advance(3) });
    assert.deepEqual(ids(result), []);
  });

  it('waits for a new insight to settle before reporting it', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    api.insights.push(insight('a', api.at(0.5)));
    let result = await detectInsights(api, cursor, { now: api.advance(1), insightSettleMs: 60_000 });
    assert.deepEqual(ids(result), []);

    result = await detectInsights(api, result.cursor, { now: api.advance(1), insightSettleMs: 60_000 });
    assert.deepEqual(ids(result), ['a']);
  });

  it('pages through more insights than one page holds', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    for (let i = 0; i < 5200; i++) api.insights.push(insight(`i${i}`, api.at(1 + (i % 100) / 1000)));
    const result = await detectInsights(api, cursor, { now: api.advance(3) });

    assert.equal(new Set(ids(result)).size, 5200);
    assert.equal(api.calls.filter(call => call.startsWith('insights:')).length, 3);
  });

  it('starts over silently from a cursor that is more than a week old', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    api.advance(8 * 24 * 60);
    api.insights.push(insight('a', api.at(-60)), insight('ancient', api.at(-5 * 24 * 60)));
    const result = await detectInsights(api, cursor, { now: api.now });

    assert.deepEqual(ids(result), []);
    assert.deepEqual(Object.keys(result.cursor.seen), ['a']);
  });

  it('keeps the seen set bounded and does not mutate the previous cursor', async () => {
    const api = new FakeFiregoat();
    let { cursor } = await detectInsights(api, undefined, { now: api.now });

    for (let day = 0; day < 6; day++) {
      api.insights.push(insight(`i${day}`, api.at(1)));
      const snapshot = structuredClone(cursor);
      const result = await detectInsights(api, cursor, { now: api.advance(24 * 60) });
      assert.deepEqual(ids(result), [`i${day}`]);
      assert.deepEqual(cursor, snapshot);
      cursor = result.cursor;
    }

    assert.ok(Object.keys(cursor.seen).length <= 2, `seen has ${Object.keys(cursor.seen).length} entries`);
  });

  it('carries duplicateOf so subscribers can skip repeats', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now });

    api.insights.push(insight('dup', api.at(1), { duplicateOf: { id: 'orig', title: 'Original', status: 'open' } }));
    const result = await detectInsights(api, cursor, { now: api.advance(3) });

    const event = result.events[0]!;
    assert.equal(event.type === 'insight.created' && event.insight.duplicateOf?.id, 'orig');
  });
});

describe('detectFriction', () => {
  const only = (result: { events: FiregoatEvent[] }) => {
    assert.equal(result.events.length, 1);
    const event = result.events[0]!;
    assert.equal(event.type, 'friction.logged');
    return event as Extract<FiregoatEvent, { type: 'friction.logged' }>;
  };

  it('records the board silently on first observation', async () => {
    const api = new FakeFiregoat();
    api.friction = [friction('a', [api.at(-60)])];

    const first = await detectFriction(api, undefined);

    assert.deepEqual(first.events, []);
    assert.deepEqual(first.cursor.items, { a: { lastSeen: api.at(-60), runsHit: 1 } });
    assert.deepEqual(api.calls, ['friction:7d'], 'no item is read for a baseline');
  });

  it('reports a new friction item once', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFriction(api, undefined);

    api.friction.push(friction('a', [api.at(1)]));
    api.advance(2);
    let result = await detectFriction(api, cursor);
    const event = only(result);
    assert.equal(event.id, `a:${event.friction.lastSeen}:1`);
    assert.equal(event.recurrence, false);
    assert.deepEqual(event.runSlugs, ['report-a-0']);

    result = await detectFriction(api, result.cursor);
    assert.deepEqual(ids(result), []);
    assert.deepEqual(api.calls.filter(call => call !== 'friction:7d'), ['friction-item:a'], 'an item is only read when it changed');
  });

  it('reports an item first hit by several runs at once as new', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFriction(api, undefined);

    api.friction.push(friction('burst', [api.at(1), api.at(1.2), api.at(1.5)]));
    api.advance(2);
    const event = only(await detectFriction(api, cursor));

    assert.equal(event.recurrence, false);
    assert.equal(event.runSlugs.length, 3);
  });

  it('reports a known item hit by a new run as a recurrence', async () => {
    const api = new FakeFiregoat();
    const card = friction('a', [api.at(-60)]);
    api.friction = [card];
    const { cursor } = await detectFriction(api, undefined);

    hit(card, api.at(1));
    api.advance(2);
    const event = only(await detectFriction(api, cursor));

    assert.equal(event.recurrence, true);
    assert.deepEqual(event.runSlugs, ['report-a-1']);
  });

  it('reports a hit that is dated before the latest known hit', async () => {
    const api = new FakeFiregoat();
    const card = friction('a', [api.at(-60)]);
    api.friction = [card];
    const { cursor } = await detectFriction(api, undefined);

    // A run that finished earlier is ingested late.
    card.hits.push({ ...card.hits[0]!, slug: 'report-late', date: api.at(-90) });
    card.firstSeen = api.at(-90);
    const event = only(await detectFriction(api, cursor));

    assert.equal(event.recurrence, true);
    assert.deepEqual(event.runSlugs, [], 'the board does not say which run was added');
    assert.equal(event.friction.runsHit, 2);

    assert.deepEqual((await detectFriction(api, (await detectFriction(api, cursor)).cursor)).events, []);
  });

  it('treats an old item re-entering the 7-day board as a recurrence, with its full history', async () => {
    const api = new FakeFiregoat();
    const card = friction('old', [api.at(-20 * 24 * 60)]);
    api.friction = [card];
    const { cursor } = await detectFriction(api, undefined);
    assert.deepEqual(cursor.items, {}, 'outside the 7-day window');

    hit(card, api.at(1));
    api.advance(2);
    const event = only(await detectFriction(api, cursor));

    assert.equal(event.recurrence, true);
    assert.equal(event.friction.runsHit, 2);
    assert.equal(event.friction.firstSeen, card.firstSeen);
  });

  it('reads at most 10 items per poll and reports the rest from the board', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFriction(api, undefined);

    for (let index = 0; index < 12; index++) api.friction.push(friction(`f${index}`, [api.at(1)]));
    api.advance(2);
    const result = await detectFriction(api, cursor);

    assert.equal(result.events.length, 12);
    assert.equal(api.calls.filter(call => call.startsWith('friction-item:')).length, 10);
    const last = result.events[11] as Extract<FiregoatEvent, { type: 'friction.logged' }>;
    assert.deepEqual(last.runSlugs, []);
    assert.equal(last.recurrence, false);
  });

  it('still reports the other items when one of them cannot be read', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFriction(api, undefined);
    api.friction.push(friction('gone', [api.at(1)]), friction('there', [api.at(1)]));
    const getFriction = api.getFriction.bind(api);
    api.getFriction = async id => {
      if (id === 'gone') throw new Error('Firegoat GET /friction/gone failed with 404');
      return getFriction(id);
    };
    api.advance(2);

    const result = await detectFriction(api, cursor);
    const logged = result.events as Extract<FiregoatEvent, { type: 'friction.logged' }>[];

    assert.deepEqual(logged.map(event => [event.friction.id, event.runSlugs]), [['gone', []], ['there', ['report-there-0']]]);
    assert.deepEqual((await detectFriction(api, result.cursor)).events, [], 'the feed moved on');
  });

  it('reports a known item past the tenth as a recurrence', async () => {
    const api = new FakeFiregoat();
    const cards = Array.from({ length: 12 }, (_, index) => friction(`f${index}`, [api.at(-60)]));
    api.friction = cards;
    const { cursor } = await detectFriction(api, undefined);

    for (const card of cards) hit(card, api.at(1));
    api.advance(2);
    const logged = (await detectFriction(api, cursor)).events as Extract<FiregoatEvent, { type: 'friction.logged' }>[];

    assert.equal(logged.length, 12);
    assert.ok(logged.every(event => event.recurrence));
  });

  it('compares by the latest hit alone when the board has no run counts', async () => {
    const api = new FakeFiregoat();
    const card = friction('a', [api.at(-60)]);
    api.friction = [card];
    const listFriction = api.listFriction.bind(api);
    api.listFriction = async params => ({
      cards: (await listFriction(params)).cards.map(({ runsHit: _, ...rest }) => rest as never),
    });
    const { cursor } = await detectFriction(api, undefined);

    assert.deepEqual((await detectFriction(api, cursor)).events, []);
    hit(card, api.at(1));
    api.advance(2);
    assert.equal(only(await detectFriction(api, cursor)).recurrence, true);
  });

  it('reports from the board when an item comes back without its hits', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFriction(api, undefined);
    api.friction.push(friction('a', [api.at(1)]));
    api.getFriction = async () => ({ item: {} }) as never;
    api.advance(2);

    const event = only(await detectFriction(api, cursor));

    assert.deepEqual(event.runSlugs, []);
    assert.equal(event.friction.runsHit, 1);
  });

  it('takes over a cursor that still lists report slugs without reporting anything', async () => {
    const api = new FakeFiregoat();
    const card = friction('a', [api.at(-60)]);
    api.friction = [card];

    const first = await detectFriction(api, { items: { a: ['report-a-0'] } });
    assert.deepEqual(first.events, []);
    assert.deepEqual(first.cursor.items, { a: { lastSeen: api.at(-60), runsHit: 1 } });

    hit(card, api.at(1));
    api.advance(2);
    assert.deepEqual(only(await detectFriction(api, first.cursor)).runSlugs, ['report-a-1']);
  });

  it('does not report an item that only left the board', async () => {
    const api = new FakeFiregoat();
    api.friction = [friction('a', [api.at(-6 * 24 * 60)])];
    const { cursor } = await detectFriction(api, undefined);

    api.advance(2 * 24 * 60);
    const result = await detectFriction(api, cursor);

    assert.deepEqual(result.events, []);
    assert.deepEqual(result.cursor.items, {});
  });

  it('does not mutate the previous cursor', async () => {
    const api = new FakeFiregoat();
    api.friction = [friction('a', [api.at(-60)])];
    const { cursor } = await detectFriction(api, undefined);
    const snapshot = structuredClone(cursor);

    hit(api.friction[0]!, api.at(1));
    await detectFriction(api, cursor);

    assert.deepEqual(cursor, snapshot);
  });
});

describe('detectInsights status tracking', () => {
  const track = { trackInsightStatuses: true, insightSettleMs: 0 };

  it('does not report a card that is folded into another one, or its own again with the status it showed', async () => {
    const api = new FakeFiregoat();
    const parent = { id: 'parent', title: 'Insight parent', status: 'accepted' as const };
    api.insights = [insight('parent', api.at(-60 * 24 * 30), { status: 'accepted' }), insight('card', api.at(-60 * 24 * 30))];
    let result = await detectInsights(api, undefined, { now: api.now, ...track });
    const card = api.insights[1]!;
    const step = async (change: Partial<typeof card>) => {
      Object.assign(card, change, { updatedAt: api.at(1) });
      result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
      return result.events.map(event => event.type === 'insight.status_changed' && [event.from, event.insight.status]);
    };

    assert.deepEqual(await step({ duplicateOf: parent, status: 'accepted' }), [], 'folded');
    assert.deepEqual(result.cursor.statuses, { parent: 'accepted', card: 'accepted' });
    assert.deepEqual(await step({ duplicateOf: null, status: 'accepted' }), [], 'its own again, unchanged');
    assert.deepEqual(await step({ duplicateOf: parent, status: 'accepted' }), []);
    assert.deepEqual(await step({ duplicateOf: null, status: 'open' }), [['accepted', 'open']]);
  });

  it('learns every card silently, then reports status changes and reopenings', async () => {
    const api = new FakeFiregoat();
    api.insights = [
      insight('open', api.at(-60 * 24 * 30)),
      insight('fixed', api.at(-60 * 24 * 30), { status: 'fixed' }),
      insight('folded', api.at(-60 * 24 * 30), { duplicateOf: { id: 'open', title: 'Insight open', status: 'open' } }),
    ];
    let result = await detectInsights(api, undefined, { now: api.now, ...track });
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.cursor.statuses, { open: 'open', folded: 'open' });

    const change = (id: string, status: 'open' | 'accepted' | 'dismissed' | 'fixed') => {
      const card = api.insights.find(item => item.id === id)!;
      card.status = status;
      card.updatedAt = api.at(1);
    };
    change('open', 'accepted');
    change('fixed', 'open');
    change('folded', 'dismissed');
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(
      result.events.map(event => event.type === 'insight.status_changed' && [event.insight.id, event.from, event.insight.status]),
      [
        ['fixed', undefined, 'open'],
        ['open', 'open', 'accepted'],
      ],
    );

    change('open', 'fixed');
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(types(result), [`insight.status_changed:open:${api.insights[0]!.updatedAt}`]);
    assert.deepEqual(result.cursor.statuses, { fixed: 'open' });

    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(result.events, [], 'a change is reported once');
  });

  it('reports a recent card that is dismissed and opened again', async () => {
    const api = new FakeFiregoat();
    let result = await detectInsights(api, undefined, { now: api.now, ...track });

    const card = insight('recent', api.at(1));
    api.insights.push(card);
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(types(result), ['insight.created:recent']);

    card.status = 'dismissed';
    card.updatedAt = api.at(1);
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(result.events.map(event => event.type), ['insight.status_changed']);

    card.status = 'open';
    card.updatedAt = api.at(1);
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(result.events.map(event => event.type === 'insight.status_changed' && event.from), [undefined]);
  });

  it('starts tracking on an existing cursor without reporting, and stops when it is turned off', async () => {
    const api = new FakeFiregoat();
    api.insights = [insight('a', api.at(-60 * 24 * 30))];
    let result = await detectInsights(api, undefined, { now: api.now });
    assert.equal(result.cursor.statuses, undefined);

    api.insights[0]!.status = 'dismissed';
    api.insights[0]!.updatedAt = api.at(1);
    result = await detectInsights(api, result.cursor, { now: api.advance(2), ...track });
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.cursor.statuses, {});

    result = await detectInsights(api, result.cursor, { now: api.advance(2) });
    assert.equal(result.cursor.statuses, undefined);
  });

  it('reports a new insight that repeats a fixed one as created and regressed, not as a status change', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectInsights(api, undefined, { now: api.now, ...track });

    api.insights.push(insight('back', api.at(1), { regressionOf: { id: 'old', fixedAt: api.at(-600) } }), insight('new', api.at(1)));
    const result = await detectInsights(api, cursor, { now: api.advance(2), ...track });
    assert.deepEqual(types(result), ['insight.created:back', 'insight.regressed:back', 'insight.created:new']);
  });
});

describe('detectFriction state changes', () => {
  it('reports status changes and likely-fixed once, only for items it already knew', async () => {
    const api = new FakeFiregoat();
    const known = friction('known', [api.at(-60)]);
    api.friction = [known];
    let result = await detectFriction(api, undefined);

    known.status = 'accepted';
    api.friction.push(friction('fresh', [api.at(1)], { status: 'fixed', likelyFixed: { cleanRuns: 3, since: api.at(1) } }));
    result = await detectFriction(api, result.cursor);
    assert.deepEqual(types(result), ['friction.logged:fresh:2026-12-02T12:01:00.000Z:1', 'friction.status_changed:known:accepted']);
    assert.equal(result.events[1]!.type === 'friction.status_changed' && result.events[1]!.from, 'open');

    known.likelyFixed = { cleanRuns: 3, since: api.at(5) };
    result = await detectFriction(api, result.cursor);
    assert.deepEqual(types(result), [`friction.likely_fixed:known:${api.at(5)}`]);

    result = await detectFriction(api, result.cursor);
    assert.deepEqual(result.events, []);
  });

  it('reports nothing for a cursor stored before states were tracked', async () => {
    const api = new FakeFiregoat();
    api.friction = [friction('known', [api.at(-60)], { status: 'fixed' })];
    const result = await detectFriction(api, { items: { known: ['report-known-0'] } });
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.cursor.states, { known: { status: 'fixed', likelyFixed: false } });
  });
});

describe('detectFeedback', () => {
  it('starts from the newest item and reports later ones oldest first, without spam', async () => {
    const api = new FakeFiregoat();
    api.feedback = [feedback('old', api.at(-60))];
    let result = await detectFeedback(api, undefined, { now: api.now });
    assert.deepEqual(result.events, []);

    api.feedback.push(feedback('tie', api.at(-60)), feedback('b', api.at(2)), feedback('a', api.at(1)), feedback('spam', api.at(3), { status: 'spam' }));
    result = await detectFeedback(api, result.cursor, { now: api.advance(4) });
    assert.deepEqual(ids(result), ['tie', 'a', 'b']);

    result = await detectFeedback(api, result.cursor, { now: api.advance(1) });
    assert.deepEqual(result.events, []);
  });

  it('starts from now when there is no feedback yet', async () => {
    const api = new FakeFiregoat();
    let result = await detectFeedback(api, undefined, { now: api.now });
    assert.deepEqual(result.cursor, { since: api.at(0), ids: [] });

    api.feedback.push(feedback('first', api.at(1)));
    result = await detectFeedback(api, result.cursor, { now: api.advance(2) });
    assert.deepEqual(ids(result), ['first']);
  });

  it('reports an item dated in the future once and keeps reporting after it', async () => {
    const api = new FakeFiregoat();
    let { cursor } = await detectFeedback(api, undefined, { now: api.now });

    api.feedback.push(feedback('future', api.at(60 * 24)));
    let result = await detectFeedback(api, cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), ['future']);
    cursor = result.cursor;

    api.feedback.push(feedback('next', api.at(0)));
    result = await detectFeedback(api, cursor, { now: api.advance(1) });
    assert.deepEqual(ids(result), ['next']);

    result = await detectFeedback(api, result.cursor, { now: api.advance(1) });
    assert.deepEqual(result.events, []);
  });

  it('fails rather than skip silently when there is more than it can read', async () => {
    const api = new FakeFiregoat();
    const { cursor } = await detectFeedback(api, undefined, { now: api.now });
    for (let index = 0; index < 2001; index++) api.feedback.push(feedback(`f${index}`, new Date(api.now.getTime() + index + 1).toISOString()));

    await assert.rejects(detectFeedback(api, cursor, { now: api.advance(1) }), /more than 2000 feedback items/);
  });

  it('pages back to what it has seen', async () => {
    const api = new FakeFiregoat();
    api.feedback = [feedback('old', api.at(-60))];
    const { cursor } = await detectFeedback(api, undefined, { now: api.now });

    for (let index = 0; index < 250; index++) api.feedback.push(feedback(`f${index}`, new Date(api.now.getTime() + index + 1).toISOString()));
    const result = await detectFeedback(api, cursor, { now: api.advance(1) });
    assert.equal(result.events.length, 250);
    assert.equal(result.events[0]!.id, 'f0');
  });
});
