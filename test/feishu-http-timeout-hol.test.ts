import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import * as Lark from '@larksuiteoapi/node-sdk';
import type { UnifiedService } from '../src/unified/adapter.js';
import type { Message, Session, Turn } from '../src/unified/contracts.js';
import type { FeishuChannel } from '../src/unified/feishu-channel.js';
import { createTimedFeishuHttpInstance, extractFeishuErrorCode, FeishuApiRejected, FeishuSdkPort } from '../src/unified/feishu-sdk-port.js';
import { runBackgroundWork } from '../src/unified/runtime-background.js';
import { RuntimeInteractive } from '../src/unified/runtime-interactive.js';
import type { UnifiedRuntime } from '../src/unified/runtime.js';
import { TurnCardDelivery } from '../src/unified/turn-card-delivery.js';

function unknownTransportError(error: unknown) {
  assert.equal(extractFeishuErrorCode(error), null);
  assert.ok(!(error instanceof FeishuApiRejected));
  assert.ok(error instanceof Error);
  const { code, name } = error as NodeJS.ErrnoException;
  assert.ok(code === 'ERR_CANCELED' || code === 'ECONNABORTED' || name === 'TimeoutError', String(error));
  return true;
}

test('SDK request and post release sockets on a real hung HTTP server', { timeout: 2500 }, async t => {
  const received: string[] = [];
  const server = createServer(req => { received.push(req.method!); });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  try {
    await listening;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('Sandbox forbids binding a loopback TCP socket');
    return;
  }
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/hung`;
  const http = createTimedFeishuHttpInstance({ requestTimeoutMs: 150 });
  await assert.rejects(http.request({ url, proxy: false }), unknownTransportError);
  await assert.rejects(http.post(url, { content: 'test' }, { proxy: false }), unknownTransportError);
  assert.deepEqual(received, ['GET', 'POST']);
  assert.equal(Lark.defaultHttpInstance.defaults.timeout, 0);
});

test('SDK HTTP deadline selection, caller cancellation and response unwrapping', { timeout: 2500 }, async t => {
  const seen: Array<number | undefined> = [];
  let signal: AbortSignal | undefined;
  const adapter = Lark.defaultHttpInstance.interceptors.request.use(config => {
    seen.push(config.timeout);
    signal = config.signal as AbortSignal | undefined;
    config.adapter = async current => {
      if (current.url?.endsWith('/hung')) {
        // An adapter that ignores Axios timeout exercises the independent AbortSignal deadline.
        await sleep(800, undefined, { signal: current.signal as AbortSignal });
        assert.fail('The request signal did not abort the hung adapter');
      }
      if (current.url?.endsWith('/im/v1/files') || current.responseType === 'stream') {
        await sleep(250, undefined, { signal: current.signal as AbortSignal });
      }
      return { config: current, status: 200, statusText: 'OK', data: { ok: true }, headers: { 'x-test': 'sdk' } };
    };
    return config;
  });
  t.after(() => Lark.defaultHttpInstance.interceptors.request.eject(adapter));
  const http = createTimedFeishuHttpInstance({ requestTimeoutMs: 150, fileTimeoutMs: 450 });
  const url = 'http://127.0.0.1';
  assert.deepEqual(await http(`${url}/ok`), { ok: true });
  const [headers] = await Promise.all([
    http.get<{ data: unknown; headers: Record<string, string> }>(
      `${url}/im/v1/files`, { timeout: 0, $return_headers: true }),
    http.request({ url: `${url}/ok`, responseType: 'stream' }),
  ]);
  assert.deepEqual(headers.data, { ok: true });
  assert.equal(headers.headers['x-test'], 'sdk');
  await http.patch(`${url}/ok`, {}, { timeout: 70 });
  const tighterStart = Date.now();
  await assert.rejects(http.post(`${url}/hung`, {}, { timeout: 50 }), unknownTransportError);
  assert.ok(Date.now() - tighterStart < 140);
  await assert.rejects(http.post(`${url}/hung`, {}), unknownTransportError);

  const caller = new AbortController();
  const rejected = assert.rejects(http.request({ url: `${url}/hung`, signal: caller.signal }), unknownTransportError);
  await nextTurn();
  caller.abort();
  await rejected;
  assert.equal(signal?.reason, caller.signal.reason);
  assert.deepEqual(seen, [150, 450, 450, 70, 50, 150, 150]);
  assert.equal(Lark.defaultHttpInstance.defaults.timeout, 0);
  for (const code of ['ERR_CANCELED', 'ECONNABORTED']) {
    assert.equal(extractFeishuErrorCode(Object.assign(new Error('timeout'), { code })), null);
  }
  assert.equal(extractFeishuErrorCode(new DOMException('deadline', 'TimeoutError')), null);
  assert.equal(extractFeishuErrorCode(new DOMException('canceled', 'AbortError')), null);
});

test('real SDK delivery supersedes an unknown live PATCH and never resends an unknown reply or topic', { timeout: 3500 }, async t => {
  const patchPaths: string[] = [];
  const replyPaths: string[] = [];
  let topicWrites = 0;
  let hangTopic = false;
  const adapter = Lark.defaultHttpInstance.interceptors.request.use(config => {
    config.adapter = async current => {
      const url = new URL(current.url!);
      let data: object;
      let hang = false;
      if (url.pathname.endsWith('/tenant_access_token/internal')) {
        data = { code: 0, tenant_access_token: 'test-token', expire: 7200 };
      } else if (current.method === 'patch') {
        patchPaths.push(url.pathname);
        hang = patchPaths.length === 1;
        data = { code: 0 };
      } else if (url.pathname.endsWith('/reply')) {
        replyPaths.push(url.pathname);
        hang = url.pathname.includes('/root-2/');
        data = { code: 0, data: { message_id: 'reply-1' } };
      } else {
        assert.equal(url.pathname, '/open-apis/im/v1/messages');
        topicWrites++;
        hang = hangTopic;
        data = { code: 0, data: { message_id: `root-${topicWrites}` } };
      }
      if (hang) {
        await sleep(800, undefined, { signal: current.signal as AbortSignal });
        assert.fail('The SDK transport did not cancel the write');
      }
      return { config: current, status: 200, statusText: 'OK', data, headers: {} };
    };
    return config;
  });
  t.after(() => Lark.defaultHttpInstance.interceptors.request.eject(adapter));

  const oldTimeout = process.env.FEISHU_HTTP_TIMEOUT_MS;
  process.env.FEISHU_HTTP_TIMEOUT_MS = '150';
  const port = new FeishuSdkPort({ appId: 'timeout-test', appSecret: 'test' }, ':memory:', new Set(['chat']), 'owner');
  if (oldTimeout === undefined) delete process.env.FEISHU_HTTP_TIMEOUT_MS;
  else process.env.FEISHU_HTTP_TIMEOUT_MS = oldTimeout;
  t.after(() => port.close());

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE channel_deliveries (delivery_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE channel_delivery_diagnostics (delivery_id TEXT PRIMARY KEY, kind TEXT NOT NULL, platform_code INTEGER);
    CREATE TABLE channel_history_baselines (destination TEXT, session_id TEXT, binding_scope TEXT);
  `);
  const delivery = new TurnCardDelivery(db, {} as UnifiedService, port, {
    async guard() {}, stamp: (_destination, card) => card, wake: () => undefined,
  });
  t.after(() => { delivery.close(); db.close(); });
  const card = { title: 'Process', text: 'Working', actions: [] };
  const ledger = (prefix: string) => db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id LIKE ? ORDER BY state')
    .all(`${prefix}:%`).map(row => row.state);

  for (const sessionId of ['session-1', 'session-2']) {
    const destination = await port.createTopic('chat', sessionId, card, `create:${sessionId}`);
    const session = { sessionId, native: { provider: 'agy' }, status: 'running' } as Session;
    const root = await port.rootMessageId(destination);
    assert.ok(root);
    const turn: Turn = { sessionId, turnId: 'turn', status: 'running', inputId: null, model: null,
      startedAt: new Date().toISOString(), endedAt: null, outputIds: [] };
    const message: Message = { sessionId, turnId: turn.turnId, messageId: 'msg', role: 'assistant', source: 'agy',
      sequence: 1, revision: 1, final: false, blocks: [{ type: 'text', text: 'Working' }] };
    const sync = (current: Turn, currentMessage: Message) => delivery.sync([destination, sessionId, 'interactive'],
      { session, turns: [current], messages: [currentMessage], interactions: [] }, [], [currentMessage], () => true);
    db.prepare(`INSERT INTO channel_stream_cards VALUES (?,?,?,?,?,1,?,0,'',0)`)
      .run(destination, sessionId, 'interactive', turn.turnId, root, Date.now() - 60_000);
    if (sessionId === 'session-1') {
      await assert.rejects(sync(turn, message), unknownTransportError);
      assert.deepEqual(ledger('turn-update'), ['unknown']);
    }
    const finish = () => sync({ ...turn, status: 'completed', endedAt: new Date().toISOString() },
      { ...message, revision: 2, final: true, blocks: [{ type: 'text', text: 'Finished' }] });
    if (sessionId === 'session-1') {
      await finish();
      assert.deepEqual(ledger('turn-update'), ['suppressed']);
      assert.deepEqual(ledger('turn-process-final'), ['sent']);
      assert.deepEqual(ledger('turn-reply'), ['sent']);
    } else {
      await assert.rejects(finish(), unknownTransportError);
      assert.deepEqual(ledger('turn-reply'), ['sent', 'unknown']);
      await finish();
      await finish();
      assert.deepEqual(ledger('turn-reply'), ['sent', 'unknown']);
    }
  }
  assert.deepEqual(patchPaths, ['/open-apis/im/v1/messages/root-1', '/open-apis/im/v1/messages/root-1',
    '/open-apis/im/v1/messages/root-2']);
  assert.deepEqual(replyPaths, ['/open-apis/im/v1/messages/root-1/reply', '/open-apis/im/v1/messages/root-2/reply']);
  hangTopic = true;
  await assert.rejects(port.createTopic('chat', 'lost', card, 'create:lost'), unknownTransportError);
  await assert.rejects(port.createTopic('chat', 'lost', card, 'create:lost'), /outcome unknown/);
  assert.equal(topicWrites, 3);
});

function backgroundFixture() {
  const completed: string[] = [];
  let releaseChannel!: () => void;
  let releaseTask!: () => void;
  const slowChannel = new Promise<void>(resolve => { releaseChannel = resolve; });
  const slowTask = new Promise<void>(resolve => { releaseTask = resolve; });
  const channel = {
    pendingInboxDestinations: () => [],
    boundDestinations: () => ['A', 'B', 'C', 'D'],
    bindingsForRestore: () => [],
    advanceCompleted: async () => {},
    sync: async (destination: string) => {
      if (destination === 'A') await slowChannel;
      completed.push(destination);
    },
  } as unknown as FeishuChannel;
  const runtime = {
    channel,
    core: { dispatchPending: async () => {} },
    taskChannel: {
      listActiveBindings: () => [{ taskId: 'slow-task' }, { taskId: 'fast-task' }],
      pendingInboxTasks: () => [],
      async syncTask(taskId: string) {
        if (taskId === 'slow-task') await slowTask;
        completed.push(taskId);
        return { failedTargets: [] };
      },
    },
    compactEventHistory: () => { completed.push('compact'); },
    syncUnknownDeliveryAlerts: () => { completed.push('alerts'); },
    scheduleUsageWake: () => { completed.push('usage'); },
  } as unknown as UnifiedRuntime;
  const interactive = new RuntimeInteractive(runtime.core, runtime.store, channel, runtime.taskChannel);
  const pass = (settleIntake: boolean) => runBackgroundWork(runtime, interactive, () => undefined, () => undefined, false, settleIntake);
  return { completed, interactive, pass, releaseChannel, releaseTask };
}

test('periodic background pass skips in-flight foreground topic and task, then runs housekeeping', async () => {
  const { completed, interactive, pass, releaseChannel, releaseTask } = backgroundFixture();
  const foreground = Promise.all([interactive.syncChannel('A'), interactive.syncTask('slow-task')]);
  const periodic = pass(false);
  try {
    await nextTurn();
    assert.deepEqual(completed, ['B', 'C', 'D', 'fast-task', 'compact', 'alerts', 'usage']);
  } finally {
    releaseChannel();
    releaseTask();
    await Promise.all([foreground, periodic]);
  }
});

test('manual pass runs topics and tasks concurrently, then awaits all before housekeeping', async () => {
  const { completed, interactive, pass, releaseChannel, releaseTask } = backgroundFixture();
  const foreground = interactive.syncTask('slow-task');
  const manual = pass(true);
  try {
    await nextTurn();
    assert.deepEqual(completed, ['B', 'C', 'D']);
    releaseChannel();
    await nextTurn();
    assert.deepEqual(completed, ['B', 'C', 'D', 'A', 'fast-task']);
  } finally {
    releaseChannel();
    releaseTask();
    await Promise.all([foreground, manual]);
  }
  assert.deepEqual(completed, ['B', 'C', 'D', 'A', 'fast-task', 'slow-task', 'compact', 'alerts', 'usage']);
});
