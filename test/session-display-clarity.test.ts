import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Capabilities, Operation, Session, SessionSnapshot } from '../src/unified/contracts.js';
import type { UnifiedService } from '../src/unified/adapter.js';
import { sessionCard, type ChannelCard } from '../src/unified/feishu-cards.js';
import { FeishuChannel, type FeishuPort } from '../src/unified/feishu-channel.js';
import { buildSessionPanel } from '../src/unified/feishu-session-panel.js';
import { UnifiedStore } from '../src/unified/store.js';
import { TOPIC_TITLE_SCHEMA, syncTopicRootTitle, topicRootCard } from '../src/unified/topic-title-sync.js';
import { readAgyNativeStepActivity } from '../src/unified/agy/process-guard.js';

const avail = { status: 'available' as const };
const unsup = { status: 'unsupported' as const, reason: 'read only' };
const interactiveCaps: Capabilities = {
  view: avail, send: avail, queue: avail, steer: unsup, answer: avail,
  approve: avail, interrupt: avail, handoff: avail, files: avail, config: avail,
};
const readOnlyCaps: Capabilities = {
  view: avail, send: unsup, queue: unsup, steer: unsup, answer: unsup,
  approve: unsup, interrupt: unsup, handoff: unsup, files: avail, config: unsup,
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-clarity-1',
    native: { provider: 'agy', hostId: 'local', serviceId: 'agy-svc', nativeSessionId: '12345678-aaaa-bbbb-cccc-000000000001' },
    project: '/home/zhangzy/project',
    title: '实验状态展示优化',
    status: 'idle',
    updatedAt: '2026-12-02T02:30:00Z',
    revision: 1,
    control: { owner: 'agy-svc', serviceId: 'agy-svc', input: 'available', generation: 1, operationId: null, reason: null },
    capabilities: interactiveCaps,
    ...overrides,
  };
}

function makeReadOnlySession(overrides: Partial<Session> = {}): Session {
  return makeSession({
    status: 'read_only',
    control: { owner: null, serviceId: 'agy-svc', input: 'unavailable', generation: 0, operationId: null, reason: null },
    capabilities: readOnlyCaps,
    ...overrides,
  });
}

test('topicRootCard shows controller, real status, short ID, queued count, and Beijing time', () => {
  const feishuIdle = topicRootCard(makeSession({ status: 'idle' }), null, { accessMode: 'interactive', externalHolder: null });
  assert.equal(feishuIdle.title, '🟢 实验状态展示优化');
  assert.match(feishuIdle.text, /^\*\*实验状态展示优化\*\*\nAntigravity · /);
  assert.match(feishuIdle.text, /控制方：📱 飞书控制 · 会话 `12345678` · 最近活动 12-02 10:30/);

  const feishuRunning = topicRootCard(makeSession({ status: 'running' }), null, { accessMode: 'interactive', externalHolder: null, queuedCount: 2 });
  assert.equal(feishuRunning.title, '🔵 实验状态展示优化');
  assert.equal(feishuRunning.template, 'blue');
  assert.match(feishuRunning.text, /控制方：📱 飞书控制 · 会话 `12345678` · 排队 2 条/);

  const cliRunning = topicRootCard(makeReadOnlySession(), null, {
    accessMode: 'read_only', externalHolder: { pid: 4201, tty: '/dev/pts/9' }, externallyWorking: true,
  });
  assert.equal(cliRunning.title, '🔵 实验状态展示优化');
  assert.equal(cliRunning.template, 'blue');
  assert.match(cliRunning.text, /终端运行中\n控制方：💻 CLI 终端控制（\/dev\/pts\/9） · 会话 `12345678`/);

  const cliIdle = topicRootCard(makeReadOnlySession(), null, {
    accessMode: 'read_only', externalHolder: { pid: 4201 }, externallyWorking: false,
  });
  assert.equal(cliIdle.title, '⚪ 实验状态展示优化');
  assert.match(cliIdle.text, /终端空闲\n控制方：💻 CLI 终端控制（PID 4201）/);

  const unheld = topicRootCard(makeReadOnlySession(), null, { accessMode: 'read_only', externalHolder: null });
  assert.match(unheld.text, /只读\n控制方：⚪ 未接管（发消息自动接入） · 会话 `12345678`/);
});

test('syncTopicRootTitle re-patches on controller switch but skips same-state upstream title churn', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE channel_bindings (destination TEXT PRIMARY KEY, session_id TEXT, binding_id TEXT, revision INTEGER, access_mode TEXT);
    CREATE TABLE channel_deliveries (delivery_id TEXT PRIMARY KEY, state TEXT);
    ${TOPIC_TITLE_SCHEMA}
  `);
  const binding = { session_id: 'sess-clarity-1', binding_id: 'b1', revision: 1, access_mode: 'interactive' };
  db.prepare('INSERT INTO channel_bindings VALUES (?,?,?,?,?)')
    .run('topic:1', binding.session_id, binding.binding_id, binding.revision, binding.access_mode);
  const scope = JSON.stringify(binding);
  const patches: ChannelCard[] = [];
  const port = {
    isTopicDestination: () => true,
    rootMessageId: () => 'root-1',
    update: async (_d: string, _id: string, card: ChannelCard) => { patches.push(card); },
  } as unknown as FeishuPort;

  const base = makeSession({ status: 'idle', title: '初始标题' });
  await syncTopicRootTitle(db, port, 'topic:1', scope, base, c => c, async () => {}, { accessMode: 'interactive', externalHolder: null });
  assert.equal(patches.length, 1);

  // Same controller & state with upstream title change -> must NOT re-patch
  await syncTopicRootTitle(db, port, 'topic:1', scope, { ...base, title: '上游自动改名' }, c => c, async () => {}, { accessMode: 'interactive', externalHolder: null });
  assert.equal(patches.length, 1);

  // Switch to CLI running -> re-patches
  await syncTopicRootTitle(db, port, 'topic:1', scope, makeReadOnlySession({ title: '初始标题' }), c => c, async () => {}, {
    accessMode: 'read_only', externalHolder: { pid: 9001, tty: '/dev/pts/4' }, externallyWorking: true,
  });
  assert.equal(patches.length, 2);
  assert.match(patches[1]!.text, /CLI 终端控制（\/dev\/pts\/4）/);

  // CLI turns idle -> re-patches
  await syncTopicRootTitle(db, port, 'topic:1', scope, makeReadOnlySession({ title: '初始标题' }), c => c, async () => {}, {
    accessMode: 'read_only', externalHolder: { pid: 9001, tty: '/dev/pts/4' }, externallyWorking: false,
  });
  assert.equal(patches.length, 3);
  assert.match(patches[2]!.text, /终端空闲/);

  // CLI exits (unheld read_only) -> re-patches
  await syncTopicRootTitle(db, port, 'topic:1', scope, makeReadOnlySession({ title: '初始标题' }), c => c, async () => {}, {
    accessMode: 'read_only', externalHolder: null, externallyWorking: false,
  });
  assert.equal(patches.length, 4);
  assert.match(patches[3]!.text, /未接管（发消息自动接入）/);

  // Back to Feishu control + queuedCount change -> re-patches
  await syncTopicRootTitle(db, port, 'topic:1', scope, base, c => c, async () => {}, { accessMode: 'interactive', externalHolder: null, queuedCount: 1 });
  assert.equal(patches.length, 5);
  assert.match(patches[4]!.text, /飞书控制.*排队 1 条/);
  db.close();
});

test('buildSessionPanel and sessionCard clearly show controller and real status in read_only and interactive modes', () => {
  const notice = { text: '通知：开启', actions: [] };
  const roCliWork = buildSessionPanel(makeReadOnlySession(), notice, null, { externalHolder: { pid: 77, tty: '/dev/pts/7' }, externallyWorking: true });
  assert.equal(roCliWork.title, '会话状态（CLI 控制）');
  assert.equal(roCliWork.template, 'blue');
  assert.match(roCliWork.text, /🤖 Agent：Antigravity[\s\S]*📂 路径：[\s\S]*🔑 会话：`12345678`[\s\S]*🎛️ 控制方：💻 CLI 终端控制（\/dev\/pts\/7）[\s\S]*🕒 最近活动：12-02 10:30[\s\S]*状态：终端运行中/);

  const roCliIdle = buildSessionPanel(makeReadOnlySession(), notice, null, { externalHolder: { pid: 77 }, externallyWorking: false });
  assert.equal(roCliIdle.template, 'green');
  assert.match(roCliIdle.text, /PID 77[\s\S]*状态：终端空闲/);

  const roUnheld = buildSessionPanel(makeReadOnlySession(), notice, null);
  assert.equal(roUnheld.title, '只读会话');
  assert.equal(roUnheld.template, 'grey');
  assert.match(roUnheld.text, /未接管（发消息自动接入）[\s\S]*状态：只读/);

  const inter = buildSessionPanel(makeSession({ status: 'idle' }), notice, { runningTurns: [], queuedInputs: [], canArchive: false });
  assert.equal(inter.title, '会话控制');
  assert.match(inter.text, /🎛️ 控制方：📱 飞书控制[\s\S]*状态：空闲/);

  const cardCli = sessionCard(makeReadOnlySession(), 'read_only', undefined, { externalHolder: { pid: 77, tty: '/dev/pts/7' }, externallyWorking: true });
  assert.equal(cardCli.template, 'blue');
  assert.match(cardCli.text, /终端运行中\n🎛️ 控制方：💻 CLI 终端控制（\/dev\/pts\/7） · 会话 `12345678` · 最近活动 12-02 10:30/);

  const cardFeishu = sessionCard(makeSession({ status: 'idle' }), 'interactive');
  assert.equal(cardFeishu.template, 'green');
  assert.match(cardFeishu.text, /🎛️ 控制方：📱 飞书控制 · 会话 `12345678`/);
});

test('stale running AGY session reconciles before Feishu input and dispatches immediately as mode=new', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clarity-reconcile-'));
  try {
    const convDir = join(dir, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const nativeId = '12345678-aaaa-bbbb-cccc-000000000001';
    const writeNativeSteps = (statuses: number[]) => {
      const ndb = new DatabaseSync(join(convDir, `${nativeId}.db`));
      ndb.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, status INTEGER); DELETE FROM steps;');
      statuses.forEach((st, idx) => ndb.prepare('INSERT INTO steps VALUES (?, ?)').run(idx, st));
      ndb.close();
    };

    const store = new UnifiedStore(join(dir, 'core.sqlite'));
    const session = makeSession({ status: 'running', revision: 1 });
    store.insertSession(session);
    store.registerOperation({
      operationId: 'op-stale', idempotencyKey: 'op-stale', targetId: session.sessionId,
      expectedRevision: 1, controlGeneration: 1, identity: { source: 'feishu', subject: 'u1' },
    }, 'submitInput', { mode: 'new', blocks: [{ type: 'text', text: 'old' }] });
    store.claimOutbox('op-stale');
    store.acceptSubmission('op-stale', 'turn-stale');
    store.putTurn({ turnId: 'turn-stale', sessionId: session.sessionId, inputId: 'op-stale', status: 'running', startedAt: '2026-12-02T01:00:00Z', endedAt: null, model: 'gpt-5', outputIds: [] });

    const submittedModes: string[] = [];
    const ops = new Map<string, Operation>();
    const service = {
      getSession: async (id: string) => store.getSession(id),
      getSnapshot: async (id: string): Promise<{ value: SessionSnapshot; cursor: string }> => ({
        value: { session: store.getSession(id), messages: [], turns: store.listTurns(id), interactions: [] },
        cursor: 'c1',
      }),
      subscribeEvents: async () => ({ status: 'events' as const, events: [], cursor: 'c1' }),
      getWorkState: async () => ({ runningTurns: [], queuedInputs: [], canArchive: false }),
      getOperation: async (id: string) => ops.get(id),
      attachSession: async ({ context }: { context: { operationId: string; targetId: string } }): Promise<Operation> => {
        const op: Operation = {
          operationId: context.operationId, idempotencyKey: context.operationId,
          action: 'attachSession', targetId: context.targetId, payloadDigest: 'd0',
          status: 'completed', revision: 1, result: { kind: 'session', sessionId: session.sessionId }, error: null,
        };
        ops.set(op.operationId, op);
        return op;
      },
      submitInput: async (req: { context: { operationId: string }; mode: string }): Promise<Operation> => {
        submittedModes.push(req.mode);
        return {
          operationId: req.context.operationId, idempotencyKey: req.context.operationId,
          action: 'submitInput', targetId: session.sessionId, payloadDigest: 'd',
          status: req.mode === 'queue' ? 'queued' : 'completed', revision: 1, error: null,
        };
      },
    } as unknown as UnifiedService;
    const port: FeishuPort = { isTopicDestination: () => true, send: async () => 'm1', update: async () => {}, sendFile: async () => {} };

    const channel = new FeishuChannel(service, port, async () => true, join(dir, 'channel.sqlite'), undefined, false, {
      reconcileStaleRunningBeforeInput: async (s) => {
        const steps = readAgyNativeStepActivity(s.native.nativeSessionId, convDir);
        if (steps === null || steps.activeStepCount > 0) return false;
        return store.reconcileStaleRunningTurns(s.sessionId);
      },
    });
    try {
      const env = (eventId: string) => ({ eventId, destination: 'topic:1', identity: { source: 'feishu', subject: 'u1' } });
      await channel.handle(env('ev-bind'), { action: 'bind', sessionId: session.sessionId, mode: 'read_only' });
      const up = await channel.handle(env('ev-up'), { action: 'upgrade' }) as { operationId: string };
      await channel.handle(env('ev-fin'), { action: 'finish', operationId: up.operationId });
      assert.equal(channel.accessMode('topic:1'), 'interactive');

      // 1. Active native step (status=2, non-terminal) -> must NOT reconcile, queues input
      writeNativeSteps([3, 2]);
      await channel.handle(env('ev-active'), { action: 'input', text: '排队测试', mode: 'new' });
      assert.deepEqual(submittedModes, ['queue']);
      assert.equal(store.getSession(session.sessionId).status, 'running');

      // 2. Native steps all terminal (status=3) -> reconciles stale running turn and dispatches immediately as mode='new'
      writeNativeSteps([3, 3]);
      await channel.handle(env('ev-stale'), { action: 'input', text: '立即执行', mode: 'new' });
      assert.deepEqual(submittedModes, ['queue', 'new']);
      assert.equal(store.getSession(session.sessionId).status, 'idle');
      const closedTurn = store.listTurns(session.sessionId).find(t => t.turnId === 'turn-stale');
      assert.equal(closedTurn?.status, 'failed');
      assert.equal(closedTurn?.model, 'gpt-5');
      assert.equal(store.getOutbox('op-stale').state, 'done');
      assert.equal(store.hasUnsettledInput(session.sessionId, ''), false);
    } finally {
      channel.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
