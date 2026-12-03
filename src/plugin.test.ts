import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FakeFiregoat, run } from './firegoat/testing.ts';
import { hostModule, sdkModule } from './test-host.ts';

const { Agent } = await hostModule('@mastra/core/agent');
const { Mastra } = await hostModule('@mastra/core/mastra');
const { LibSQLStore } = await hostModule('@mastra/libsql');
const { loadPluginRecord } = await sdkModule('plugins/loader');
const { PluginSignalLane } = await sdkModule('plugins/signal-lane');

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, '.mastracode-plugin.json'), 'utf8')).plugins[0];
const THREAD = { threadId: 'thread-a', resourceId: 'user-a' };
const context = { agent: THREAD } as never;

/** A Firegoat API over HTTP, so that the plugin is tested through its real client. */
const api = new FakeFiregoat();
const keys: string[] = [];
const server = createServer((request, response) => {
  const url = new URL(request.url!, 'http://localhost');
  const query = url.searchParams;
  keys.push(request.headers.authorization ?? '');
  if (request.headers.authorization === 'Bearer wrong-key') {
    return void response.writeHead(401).end(JSON.stringify({ error: 'invalid API key' }));
  }
  api.now = new Date();
  const reply = (body: unknown) => response.setHeader('content-type', 'application/json').end(JSON.stringify(body));
  const routes: Record<string, () => Promise<unknown>> = {
    '/runs': () => api.listCompletedRuns({ completedSince: query.get('completedSince')!, limit: Number(query.get('limit')) }),
    '/insights': () => api.listInsights({ updatedSince: query.get('updatedSince')!, limit: Number(query.get('limit')) }),
    '/friction': () => api.listFriction(query.get('period') ? { period: '7d' } : {}),
    '/feedback': () => api.listFeedback({ limit: Number(query.get('limit')), offset: Number(query.get('offset')) }),
  };
  const route = routes[url.pathname];
  if (!route) return void response.writeHead(404).end('{}');
  route().then(reply, () => response.writeHead(500).end('{}'));
});

/** Loads the plugin the way Mastra Code does for an installed plugin. */
async function load(config?: Record<string, string>) {
  const home = await mkdtemp(join(tmpdir(), 'firegoat-plugin-'));
  return loadPluginRecord(
    { id: manifest.id, scope: 'project', enabled: true, source: 'local', specifier: root, path: root, entry: manifest.entry, config },
    { projectRoot: home, homeDir: home },
  );
}

/** What Mastra Code gives a plugin's signal providers: a Mastra instance with storage and an agent. */
function host() {
  const storage = new LibSQLStore({ id: 'test', url: ':memory:' });
  const agent = new Agent({
    id: 'code-agent',
    name: 'Code',
    instructions: 'test',
    model: 'openai/gpt-6-luna',
    // Store the record without waking the thread, so that no model is called.
    notifications: { deliveryPolicy: { default: 'persist' } },
  });
  const mastra = new Mastra({ agents: { agent }, storage, logger: false });
  const errors: string[] = [];
  const lane = new PluginSignalLane({ onError: (message: string, error: unknown) => errors.push(`${message} ${error}`) });
  lane.setMastra(mastra, agent);
  const notifications = async () =>
    (await (await storage.getStore('notifications'))!.listNotifications({ threadId: THREAD.threadId })) as {
      kind: string;
      sourceId: string;
    }[];
  return { lane, errors, notifications };
}

const contribution = (plugin: any, versionStamp = 'v1') =>
  plugin.signalProviders.map((value: unknown) => ({ pluginId: plugin.id, versionStamp, value }));
const call = (plugin: any, name: string, input: unknown = {}) => plugin.tools[name].execute(input, context);

describe('the plugin, loaded by Mastra Code', () => {
  before(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.FIREGOAT_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    process.env.FIREGOAT_API_KEY = 'env-key';
    api.runs = [];
    keys.length = 0;
  });

  it('declares the same entry and id in its manifest, package.json and module', async () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.exports, `./${manifest.entry}`);
    assert.match(pkg.packageManager, /^pnpm@\d+\.\d+\.\d+/);
    assert.equal(pkg.dependencies?.mastracode ?? pkg.devDependencies?.mastracode, undefined, 'Mastra Code links its own');
    const plugin = await load();
    assert.equal(plugin.status, 'active', plugin.error);
    assert.equal(plugin.id, 'firegoat-signals');
    assert.equal(plugin.version, pkg.version);
  });

  it('contributes the tools, the instructions and one provider', async () => {
    const plugin = await load();
    assert.deepEqual([...plugin.toolNames].sort(), [
      'firegoat_get_friction',
      'firegoat_get_report',
      'firegoat_subscribe',
      'firegoat_subscriptions',
      'firegoat_unsubscribe',
    ]);
    assert.match(plugin.instructions, /firegoat_subscribe/);
    assert.deepEqual(plugin.signalProviders.map((provider: { id: string }) => provider.id), ['firegoat-signals']);
  });

  it('notifies a subscribed thread of a run, using the key from the environment', async () => {
    const plugin = await load();
    const { lane, errors, notifications } = host();
    lane.sync(contribution(plugin));
    try {
      assert.deepEqual(await call(plugin, 'firegoat_subscribe', { events: ['run.finished'] }), {
        subscriptions: [{ event: 'run.finished', filters: {} }],
      });
      api.runs.push(run('r1', new Date().toISOString()));
      await plugin.signalProviders[0].poll();

      assert.deepEqual((await notifications()).map(record => [record.kind, record.sourceId]), [['run-finished', 'r1']]);
      assert.deepEqual([...new Set(keys)], ['Bearer env-key']);
      assert.deepEqual(errors, []);
    } finally {
      lane.stopAll();
    }
  });

  it('prefers the key from the plugin settings', async () => {
    const plugin = await load({ apiKey: 'settings-key' });
    const { lane } = host();
    lane.sync(contribution(plugin));
    try {
      await call(plugin, 'firegoat_subscribe', { events: ['run.finished'] });
      assert.deepEqual([...new Set(keys)], ['Bearer settings-key']);
    } finally {
      lane.stopAll();
    }
  });

  it('keeps working across a reload that changed nothing', async () => {
    const first = await load();
    const { lane, notifications } = host();
    lane.sync(contribution(first));
    try {
      await call(first, 'firegoat_subscribe', { events: ['run.finished'] });

      const second = await load();
      assert.notEqual(second.signalProviders[0], first.signalProviders[0]);
      lane.sync(contribution(second));
      assert.equal((await call(second, 'firegoat_subscriptions')).subscriptions.length, 1);

      api.runs.push(run('r2', new Date().toISOString()));
      await first.signalProviders[0].poll();
      assert.deepEqual((await notifications()).map(record => record.sourceId), ['r2']);
    } finally {
      lane.stopAll();
    }
  });

  it('keeps the subscriptions when a reload replaces the provider', async () => {
    const first = await load();
    const { lane, notifications } = host();
    lane.sync(contribution(first));
    try {
      await call(first, 'firegoat_subscribe', { events: ['run.finished'] });

      const second = await load({ apiKey: 'rotated-key' });
      lane.sync(contribution(second, 'v2'));
      assert.deepEqual(await call(second, 'firegoat_subscriptions'), {
        subscriptions: [{ event: 'run.finished', filters: {} }],
      });

      keys.length = 0;
      api.runs.push(run('r3', new Date().toISOString()));
      // The replaced provider hands polling over as it stops, which takes a moment.
      for (let tries = 0; tries < 50 && (await notifications()).length === 0; tries++) {
        await second.signalProviders[0].poll();
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual((await notifications()).map(record => record.sourceId), ['r3']);
      assert.deepEqual([...new Set(keys)], ['Bearer rotated-key']);

      // The replaced provider is stopped, so it does not notify a second time.
      await first.signalProviders[0].poll();
      assert.equal((await notifications()).length, 1);
    } finally {
      lane.stopAll();
    }
  });

  it('says so when Firegoat refuses the key', async () => {
    const plugin = await load({ apiKey: 'wrong-key' });
    const { lane } = host();
    lane.sync(contribution(plugin));
    try {
      const result = await call(plugin, 'firegoat_subscribe', { events: ['run.finished'] });
      assert.equal(result.subscriptions.length, 1);
      assert.match(result.warning, /could not be read.*401.*invalid API key/);
      assert.doesNotMatch(JSON.stringify(result), /wrong-key/);
    } finally {
      lane.stopAll();
    }
  });

  it('finds the provider from a second copy of the plugin module', async () => {
    const plugin = await load();
    const { lane } = host();
    lane.sync(contribution(plugin));
    try {
      const copy = (await import(`./index.ts?copy=${Date.now()}`)).default;
      assert.notEqual(copy.tools, undefined);
      const subscriptions = await copy.tools.firegoat_subscriptions.tool.execute({}, context);
      assert.deepEqual(subscriptions, { subscriptions: [] });
    } finally {
      lane.stopAll();
    }
  });

  it('says what is missing when there is no key', async () => {
    delete process.env.FIREGOAT_API_KEY;
    const plugin = await load();
    assert.equal(plugin.status, 'active', plugin.error);
    assert.deepEqual(plugin.signalProviders, []);
    await assert.rejects(call(plugin, 'firegoat_subscribe', { events: ['run.finished'] }), /FIREGOAT_API_KEY/);
    assert.deepEqual(keys, []);
  });

  it('says so when the plugin was disabled while its tools are still held', async () => {
    const plugin = await load();
    const { lane } = host();
    lane.sync(contribution(plugin));
    await call(plugin, 'firegoat_subscriptions');
    lane.sync([]);
    await assert.rejects(call(plugin, 'firegoat_subscriptions'), /not running/);
  });
});
