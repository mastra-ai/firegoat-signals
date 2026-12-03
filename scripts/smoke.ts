/**
 * Read-only smoke test against the real Firegoat API.
 *
 *   FIREGOAT_API_KEY=... pnpm smoke [hours]
 *
 * Takes a baseline of each feed, then replays the last few hours by handing the
 * detectors a backdated cursor, and prints the notifications that would be sent.
 */
import { FiregoatClient } from '../src/firegoat/client.ts';
import { detectFeedback, detectFriction, detectInsights, detectRuns } from '../src/firegoat/feeds.ts';
import { toNotification } from '../src/firegoat/notifications.ts';

const HOURS = Number(process.argv[2] ?? 30);
const api = new FiregoatClient();
const from = new Date(Date.now() - HOURS * 60 * 60_000).toISOString();

const runs = await detectRuns(api, undefined);
const insights = await detectInsights(api, undefined);
const friction = await detectFriction(api, undefined);
const feedback = await detectFeedback(api, undefined);
console.log(
  `baseline: ${Object.keys(runs.cursor.seen).length} runs, ${Object.keys(insights.cursor.seen).length} insights, ${Object.keys(friction.cursor.items).length} friction items, feedback since ${feedback.cursor.since} — 0 events`,
);

const replayed = [
  ...(await detectRuns(api, { since: from, floor: from, seen: {} })).events,
  ...(await detectInsights(api, { since: from, floor: from, seen: {} })).events,
  ...(
    await detectFriction(api, {
      items: {},
    })
  ).events,
  ...(await detectFeedback(api, { since: from, ids: [] })).events,
];

// Status changes need a known earlier state, so replay them against the real one with one card of each kind altered.
const tracked = await detectInsights(api, undefined, { trackInsightStatuses: true });
// The card has to be among the rows read again, so take the tracked card that changed last.
const latest = (await api.listInsights({ updatedSince: new Date(Date.now() - 6 * 24 * 60 * 60_000).toISOString(), limit: 5000 }))
  .filter(item => Object.hasOwn(tracked.cursor.statuses ?? {}, item.id))
  .at(-1);
const someInsight = latest?.id;
const [someFriction] = Object.entries(friction.cursor.states ?? {}).find(([, state]) => state.likelyFixed) ?? [];
if (someInsight) {
  tracked.cursor.statuses![someInsight] = tracked.cursor.statuses![someInsight] === 'open' ? 'accepted' : 'open';
  tracked.cursor.since = tracked.cursor.floor = latest!.updatedAt;
  replayed.push(
    ...(await detectInsights(api, tracked.cursor, { trackInsightStatuses: true })).events.filter(
      event => event.type === 'insight.status_changed',
    ),
  );
}
if (someFriction) {
  friction.cursor.states![someFriction] = { status: 'dismissed', likelyFixed: false };
  replayed.push(...(await detectFriction(api, friction.cursor)).events);
}
console.log(`insight statuses tracked: ${Object.keys(tracked.cursor.statuses ?? {}).length} open or accepted cards`);

console.log(`\nreplay of the last ${HOURS}h: ${replayed.length} events`);
for (const event of replayed) {
  const notification = toNotification(event);
  console.log(`- [${notification.kind}/${notification.priority}] ${notification.summary}`);
}
