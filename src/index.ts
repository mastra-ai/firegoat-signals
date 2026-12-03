import { defineMastraCodePlugin } from 'mastracode/plugin';

import { firegoatTools, FiregoatClient, FiregoatSignals } from './firegoat/index.ts';

/**
 * The provider Mastra Code is running. Mastra Code asks for a new provider on every plugin
 * reload and keeps the one it already runs when nothing changed, so the tools cannot hold
 * on to an instance of their own: they use whichever one Mastra Code started last.
 */
const RUNNING = Symbol.for('firegoat-signals.running');
// Kept on the process rather than in this module: after an update Mastra Code loads this
// file a second time, and the tools of either copy must find the provider that runs.
const host = globalThis as { [RUNNING]?: FiregoatSignals };

class PluginFiregoatSignals extends FiregoatSignals {
  override __registerMastra(mastra: Parameters<FiregoatSignals['__registerMastra']>[0]): void {
    host[RUNNING] = this;
    super.__registerMastra(mastra);
  }

  override start(attempt?: number): Promise<void> {
    host[RUNNING] = this;
    return super.start(attempt);
  }

  override stop(): void {
    if (host[RUNNING] === this) host[RUNNING] = undefined;
    super.stop();
  }
}

const tools = firegoatTools(() => {
  const running = host[RUNNING];
  if (!running) {
    throw new Error(
      'Firegoat signals are not running. Set the Firegoat API key in /plugins, or start Mastra Code with FIREGOAT_API_KEY in its environment. If the plugin was just disabled, enable it again.',
    );
  }
  return running;
});

export default defineMastraCodePlugin({
  id: 'firegoat-signals',
  name: 'Firegoat Signals',
  version: '0.1.0',
  description:
    'Notifies a conversation of Firegoat events: finished, retried and failed runs, insights, friction and feedback.',
  config: {
    apiKey: {
      type: 'string',
      label: 'Firegoat API key',
      description: 'Used instead of the FIREGOAT_API_KEY environment variable.',
    },
  },
  instructions:
    'You can watch Firegoat, the eval platform that runs coding agents against prompts, with the firegoat_subscribe, firegoat_unsubscribe and firegoat_subscriptions tools. ' +
    'Once this conversation is subscribed, Firegoat events arrive as notifications from the source "firegoat": runs (run-finished, run-retried, run-failed-to-start), ' +
    'insights (insight-created, insight-regressed, insight-status-changed), friction (friction-logged, friction-status-changed, friction-likely-fixed) and feedback agents file (feedback-filed). ' +
    'When one arrives, tell the user what happened in a sentence or two, with the link if there is one, and do not act on it further unless asked. ' +
    'When the user asks for more about one, read it with firegoat_get_report (a run report slug) or firegoat_get_friction (a friction id).',
  // Mastra Code does not take tools from a signal provider, so they are contributed here.
  tools: Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { tool }])),
  signalProviders: ({ config }) => {
    const apiKey = (typeof config.apiKey === 'string' && config.apiKey.trim()) || process.env.FIREGOAT_API_KEY;
    // Without a key every poll would fail; the tools say what is missing instead.
    if (!apiKey) return [];
    // FIREGOAT_API_URL points the plugin at another Firegoat API, such as a staging one.
    return [new PluginFiregoatSignals({ api: new FiregoatClient({ apiKey, baseUrl: process.env.FIREGOAT_API_URL }) })];
  },
});
