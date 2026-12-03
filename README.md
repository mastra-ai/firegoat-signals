# Firegoat Signals

A [Mastra Code](https://mastra.ai) plugin that tells a conversation what happens on [Firegoat](https://firegoat.ai), the eval platform that runs coding agents against prompts: runs that finish, insights that appear, friction that is logged, feedback that agents file.

Ask the conversation to subscribe, for example "tell me when a Firegoat run fails", and from then on each event arrives in that conversation as a notification. The plugin only reads from Firegoat.

## Install

```
/plugins install https://github.com/mastra-ai/firegoat-signals
```

Needs Mastra Code 0.51 or later, on Node.js 22.19 or later.

Then give it your Firegoat API key, one of:

- set **Firegoat API key** in the plugin's settings in `/plugins`
- start Mastra Code with `FIREGOAT_API_KEY` in the environment

The key in the settings wins when both are set. Mastra Code stores plugin settings as plain text in `.mastracode/plugins/plugins.json`, in the project for a project install: use the environment variable in a repository you share, or keep that file out of git.

Installing the plugin again, to update it, clears its settings: set the key again afterwards, or use the environment variable, which is not affected.

Mastra Code loads plugins when it starts. After installing, updating, enabling or disabling the plugin, or changing the key, restart every open Mastra Code: one that is already running keeps the plugin as it was, and keeps polling when the plugin was disabled.

Without a key the plugin loads, and its tools answer that the key is missing. With a key Firegoat refuses, subscribing answers with a warning that says so.

## What it adds

**Tools**

| Tool | Does |
| --- | --- |
| `firegoat_subscribe` | subscribes this conversation to events, with filters |
| `firegoat_unsubscribe` | stops some or all of them |
| `firegoat_subscriptions` | lists what this conversation is subscribed to |
| `firegoat_get_report` | reads the report of a run |
| `firegoat_get_friction` | reads a friction item |

**Events**

| Event | Fires when | Filters |
| --- | --- | --- |
| `run.finished` | a run reaches a final result | `promptId`, `outcomes`, `model`, `harness` |
| `run.retried` | the platform gives up on a run and starts it again | `promptId`, `model`, `harness` |
| `run.failed_to_start` | a run fails in setup, before the agent does anything (also sent as `run.finished`) | `promptId`, `model`, `harness` |
| `insight.created` | a new insight card appears | `promptId`, `includeDuplicates` |
| `insight.regressed` | a new insight repeats one that was marked fixed (also sent as `insight.created`) | `promptId` |
| `insight.status_changed` | an insight is accepted, dismissed, fixed or reopened | `promptId`, `statuses` |
| `friction.logged` | a run hits a new friction item | `promptId`, `minSeverity`, `includeRecurrences` |
| `friction.status_changed` | a friction item hit in the last 7 days changes status | `promptId`, `minSeverity`, `statuses` |
| `friction.likely_fixed` | later runs stop hitting an open friction item | `promptId`, `minSeverity` |
| `feedback.filed` | an agent files a bug, feature request or feedback during a run | none |

## How it behaves

- Firegoat has no webhooks, so the plugin polls it once a minute, and only while a conversation is subscribed.
- A conversation is notified of what happens after it subscribes, not of history. When another window is the one polling, or Firegoat cannot be read at that moment, it can also get what happened in the minute before.
- Subscriptions belong to the conversation that made them and survive a restart. They stay until that conversation unsubscribes, also when the conversation is deleted: unsubscribe first.
- Subscriptions and feed positions are stored in Mastra Code's database, in the metadata of a thread of their own (`firegoat-signals-state`, under the resource `firegoat-signals`, so it is not in a project's thread list). Deleting that thread removes every subscription.
- Nothing is polled while no Mastra Code is running. The next one that starts catches up on runs, insights and feedback since the last poll, up to 7 days back. Friction is compared with the board as it is now, so a status change to an item that has left the 7-day board in the meantime is not notified.
- With several Mastra Code windows open, one of them polls and the others stand by, and its notifications reach the conversations of all of them. When the polling one is closed or killed, another on the same machine takes over on its next poll, and a Mastra Code started afterwards polls right away. Windows on different machines or in different containers that share a database wait up to 3 minutes for a killed one.
- Delivery is at least once: after a crash, or when two windows start polling in the same instant, a notification can arrive twice. One that cannot be sent is tried again on the next polls and given up on after 5 tries.
- The stored state has no atomic update. A subscription changed in one window in the same instant as another window writes can be undone: check with "what am I subscribed to" when in doubt.
- More than 10 events of one kind for one conversation in a single poll arrive as one digest.
- `friction.status_changed` and `friction.likely_fixed` only cover items a run hit in the last 7 days, which is what Firegoat's friction board lists.
- A `friction.logged` notification names the runs that hit the item, except for a run Firegoat adds after a later one, and when more than 10 items are hit between two polls. The items past the tenth come without run names, with the dates and run count of the last 7 days only, and one that was not on the board before is reported as new even if it is an old one coming back.
- `feedback.filed` is tested against a stand-in for Firegoat built from its API description. Against the real API only the empty list has been read, because the organization it was tested with had no feedback.
- The first subscription to `insight.status_changed` reads every insight card once (about 4 MB for 1,800 cards) to learn their statuses.
- A list with more unread rows than the plugin reads in one go (20,000 runs, 100,000 insights, 2,000 feedback items) skips ahead to now, and what was skipped is not notified.

## Environment

| Variable | Does |
| --- | --- |
| `FIREGOAT_API_KEY` | the API key, when none is set in the plugin's settings |
| `FIREGOAT_API_URL` | another Firegoat API than `https://firegoat.ai/evals/api/v1` |
| `FIREGOAT_SIGNALS_STATE` | a JSON file to keep subscriptions in, instead of Mastra Code's database |

## Development

```
pnpm install
pnpm link <path-to-local-mastracode>
pnpm check
pnpm test
```

`mastracode` is not a dependency, and must not become one: Mastra Code links its own copy into an installed plugin only when the plugin does not declare it, which is what makes the plugin's signal provider the same class as the host's. So `pnpm check` and `pnpm test` both need the `pnpm link` step. The tests load the plugin through that copy's plugin loader and signal lane, which are internal files of Mastra Code and can move between versions, against a local stand-in for the Firegoat API.

`FIREGOAT_API_KEY=... pnpm smoke` reads the real Firegoat API and prints the notifications the last hours would have produced.
