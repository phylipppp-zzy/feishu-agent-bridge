import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Capabilities, Message, Operation, Session, SessionSnapshot } from '../src/unified/contracts.js';
import type { UnifiedService } from '../src/unified/adapter.js';
import { sessionCard, type ChannelCard } from '../src/unified/feishu-cards.js';
import { FeishuChannel, type FeishuPort } from '../src/unified/feishu-channel.js';
import { buildSessionPanel } from '../src/unified/feishu-session-panel.js';
import { UnifiedStore } from '../src/unified/store.js';
import { projectSessionPresentation, TOPIC_TITLE_SCHEMA, syncTopicRootTitle, topicRootCard } from '../src/unified/topic-title-sync.js';
import { createCachedAgyHolderReader, readAgyNativeStepActivity, scanAgySessionHolders } from '../src/unified/agy/process-guard.js';
import { readDelegatedSessionActivity } from '../src/unified/agy/delegated-status.js';
import { stage3HostCapabilities } from '../src/unified/session-host/protocol.js';
import { TurnCardDelivery } from '../src/unified/turn-card-delivery.js';
import { turnProcessCard } from '../src/unified/turn-progress-card.js';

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

test('topicRootCard shows controller, status and queued count', () => {
  const feishuIdle = topicRootCard(makeSession({ status: 'idle' }), null, { accessMode: 'interactive', externalHolder: null });
  assert.equal(feishuIdle.title, '🟢 实验状态展示优化');
  assert.match(feishuIdle.text, /^\*\*实验状态展示优化\*\*\nAntigravity · /);
  assert.match(feishuIdle.text, /控制方：📱 飞书控制$/);

  const feishuRunning = topicRootCard(makeSession({ status: 'running' }), null, { accessMode: 'interactive', externalHolder: null, queuedCount: 2 });
  assert.equal(feishuRunning.title, '🔵 实验状态展示优化');
  assert.equal(feishuRunning.template, 'blue');
  assert.match(feishuRunning.text, /控制方：📱 飞书控制 · 排队 2 条$/);

  const cliRunning = topicRootCard(makeReadOnlySession(), null, {
    accessMode: 'read_only', externalHolder: { pid: 4201, tty: '/dev/pts/9' }, externallyWorking: true,
  });
  assert.equal(cliRunning.title, '🔵 实验状态展示优化');
  assert.equal(cliRunning.template, 'blue');
  assert.match(cliRunning.text, /终端运行中\n控制方：💻 CLI 终端控制$/);

  const cliIdle = topicRootCard(makeReadOnlySession(), null, {
    accessMode: 'read_only', externalHolder: { pid: 4201 }, externallyWorking: false,
  });
  assert.equal(cliIdle.title, '⚪ 实验状态展示优化');
  assert.match(cliIdle.text, /终端空闲\n控制方：💻 CLI 终端控制$/);

  const unheld = topicRootCard(makeReadOnlySession(), null, { accessMode: 'read_only', externalHolder: null });
  assert.match(unheld.text, /只读镜像\n控制方：⚪ 未接管（发消息自动接入）$/);
});

test('background activity keeps the main conversation green or grey', () => {
  const idle = topicRootCard(makeSession(), null, { activeBackgroundCount: 2 });
  assert.match(idle.title, /^🟢 /u);
  assert.equal(idle.template, 'green');
  assert.match(idle.text, /空闲 · 后台 2 个任务运行中/);

  const readOnly = makeReadOnlySession();
  const unheld = topicRootCard(readOnly, null, { activeBackgroundCount: 2 });
  assert.match(unheld.title, /^⚪ /u);
  assert.equal(unheld.template, 'grey');
  assert.match(unheld.text, /只读镜像 · 后台 2 个任务运行中/);

  const externalHolder = { pid: 4201 };
  const cliIdle = topicRootCard(readOnly, null, { externalHolder, activeBackgroundCount: 2 });
  assert.match(cliIdle.title, /^⚪ /u);
  assert.equal(cliIdle.template, 'grey');
  assert.match(cliIdle.text, /终端空闲 · 后台 2 个任务运行中/);
  const cliRunning = topicRootCard(readOnly, null, { externalHolder, externallyWorking: true, activeBackgroundCount: 2 });
  assert.equal(cliRunning.template, 'blue');
  assert.doesNotMatch(cliRunning.text, /后台/);
});

test('FeishuChannel sync counts live background work and refreshes the root without new session events', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'topic-background-count-'));
  const session = makeSession();
  let statuses = ['running', 'CASCADE_RUN_STATUS_RUNNING', '', 'idle', 'completed', 'failed'];
  let snapshots = 0;
  const patches: ChannelCard[] = [];
  const service = {
    getSession: async () => session,
    getSnapshot: async () => {
      snapshots++;
      return { cursor: 'cursor', value: { session, turns: [], interactions: [], messages: [] } };
    },
    subscribeEvents: async () => ({ status: 'events', cursor: 'cursor', events: [] }),
  } as unknown as UnifiedService;
  const port: FeishuPort = {
    isTopicDestination: () => true,
    rootMessageId: () => 'root-1',
    send: async () => 'message-1',
    update: async (_destination, _id, card) => { patches.push(card); },
    sendFile: async () => {},
  };
  const channel = new FeishuChannel(service, port, async () => true, join(dir, 'channel.sqlite'), undefined, false, {
    readActiveSubagents: async current => {
      assert.equal(current.sessionId, session.sessionId);
      return statuses.map((status, index) => ({ conversationId: String(index), agentName: 'Worker', status }));
    },
  });
  t.after(() => { channel.close(); rmSync(dir, { recursive: true, force: true }); });
  const destination = 'topic:background-count';
  channel.importMigrationBinding(destination, {
    destination, sessionId: session.sessionId, bindingId: 'background-binding', owner: { source: 'feishu', subject: 'u1' },
  });

  await channel.sync(destination);
  assert.equal(snapshots, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0]!.template, 'green');
  assert.match(patches[0]!.text, /空闲 · 后台 2 个任务运行中/);

  statuses = ['', 'idle', 'completed', 'failed'];
  await channel.sync(destination);
  assert.equal(snapshots, 1);
  assert.equal(patches.length, 2);
  assert.doesNotMatch(patches[1]!.text, /后台/);
  await channel.sync(destination);
  assert.equal(patches.length, 2);

  statuses = ['busy', 'completed'];
  await channel.sync(destination);
  assert.equal(snapshots, 1);
  assert.equal(patches.length, 3);
  assert.match(patches[2]!.text, /空闲 · 后台 1 个任务运行中/);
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
  assert.match(patches[1]!.text, /CLI 终端控制$/);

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
  assert.match(cardCli.text, /终端运行中\n🎛️ 控制方：💻 CLI 终端控制\n/);

  const cardFeishu = sessionCard(makeSession({ status: 'idle' }), 'interactive');
  assert.equal(cardFeishu.template, 'green');
  assert.match(cardFeishu.text, /🎛️ 控制方：📱 飞书控制\n/);
});

test('root and panel distinguish dormant, disconnected and CLI-controlled interactive sessions', () => {
  const notice = { text: '通知：开启', actions: [{ label: '暂停通知', value: { action: 'notice_settings' } }] };
  const work = { runningTurns: [], queuedInputs: [], canArchive: false };
  const options = { accessMode: 'interactive' } as const;
  const readOnly = makeReadOnlySession();
  for (const status of ['read_only', 'idle'] as const) {
    const session = { ...readOnly, status, control: { ...readOnly.control, reason: 'session awaits on-demand attach after host restart' } };
    for (const card of [topicRootCard(session, null, options), buildSessionPanel(session, notice, work, options)]) {
      assert.match(card.text, /⚪ 休眠待唤醒（发消息自动接入）/);
      assert.doesNotMatch(card.text, /飞书待重连/);
    }
  }
  for (const [session, evidence] of [
    [makeSession({ status: 'unreachable' }), options],
    [makeSession(), { ...options, recoveryQuarantined: true }],
    [{ ...readOnly, control: { ...readOnly.control, reason: 'provider disconnected' } }, options],
  ] as const) {
    for (const card of [topicRootCard(session, null, evidence), buildSessionPanel(session, notice, work, evidence)]) {
      assert.match(card.text, /⚠️ 飞书待重连/);
      assert.doesNotMatch(card.text, /发消息自动接入/);
    }
  }
  for (const externallyWorking of [true, false]) {
    const evidence = { ...options, externalHolder: { pid: 77 }, externallyWorking };
    const root = topicRootCard(readOnly, null, evidence);
    const panel = buildSessionPanel(readOnly, notice, work, evidence);
    for (const card of [root, panel]) {
      assert.match(card.text, /💻 CLI 终端控制/);
      assert.ok(card.text.includes(externallyWorking ? '终端运行中' : '终端空闲'));
    }
    assert.deepEqual(panel.actions, [{ label: '一键接入并续聊', value: { action: 'upgrade' } }, ...notice.actions]);
  }
  const handoffReady = makeReadOnlySession({ capabilities: { ...readOnlyCaps, handoff: avail } });
  assert.deepEqual(buildSessionPanel(handoffReady, notice, work, options).actions,
    [{ label: '一键接入并续聊', value: { action: 'upgrade' } }, ...notice.actions]);
});

test('channel delivers CLI prompts with the same status as the root and /panel', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-prompt-presentation-'));
  const channelDb = join(dir, 'channel.sqlite');
  const store = new UnifiedStore(join(dir, 'core.sqlite'));
  const session = makeReadOnlySession();
  store.insertSession(session);
  const messages: Message[] = [];
  const sent: ChannelCard[] = [];
  const roots: ChannelCard[] = [];
  const holder = { pid: 77, tty: '/dev/pts/7', cmdline: 'agy', kind: 'external_cli' } as const;
  let cliHeld = true;
  const service = {
    store,
    getSession: async () => session,
    getSnapshot: async () => ({ cursor: String(messages.length), value: { session, messages, interactions: [] } }),
    subscribeEvents: async () => ({ status: 'events', cursor: String(messages.length), events: [] }),
    getWorkState: async () => ({ runningTurns: [], queuedInputs: [], canArchive: false }),
  } as unknown as UnifiedService & { store: UnifiedStore };
  const port: FeishuPort = {
    isTopicDestination: () => true,
    rootMessageId: () => 'root',
    send: async (_destination, card) => { sent.push(card); return String(sent.length); },
    update: async (_destination, _id, card) => { roots.push(card); },
    sendFile: async () => {},
  };
  const channel = new FeishuChannel(service, port, async () => true, channelDb, undefined, false, {
    readAgySessionHolder: () => cliHeld ? holder : null,
  });
  t.after(() => { channel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const destination = 'topic:cli-prompt';
  const identity = { source: 'feishu', subject: 'u1' };
  const db = new DatabaseSync(channelDb);
  db.prepare("INSERT INTO channel_bindings VALUES (?,?,?,?,?,1,'interactive')")
    .run(destination, session.sessionId, 'binding', identity.source, identity.subject);
  db.close();

  await channel.sync(destination);
  messages.push({ messageId: 'cli-user', sessionId: session.sessionId, turnId: 'cli-turn', role: 'user',
    blocks: [{ type: 'text', text: 'CLI prompt' }], sequence: 1, revision: 1, final: true, source: 'agy' });
  await channel.sync(destination);
  await channel.handle({ destination, identity, eventId: 'panel' }, { action: 'panel' });
  const { statusLabel } = projectSessionPresentation(session, { accessMode: 'interactive', externalHolder: holder });
  assert.equal(statusLabel, '终端空闲');
  const cliCard = sent.find(card => card.title.startsWith('💻 CLI 指令'));
  assert.equal(cliCard?.title, `💻 CLI 指令 · Antigravity · ${statusLabel}`);
  assert.ok(cliCard.text.includes(`**会话状态**：${statusLabel}`));
  assert.ok(roots.at(-1)?.text.includes(statusLabel));
  const panel = sent.at(-1);
  assert.ok(panel);
  assert.ok(panel.text.includes(`状态：${statusLabel}`));
  assert.ok(panel.actions.some(action => action.label === '一键接入并续聊'));

  cliHeld = false;
  store.quarantineRecovery(session.sessionId, 'release outcome unknown');
  await channel.sync(destination);
  await channel.handle({ destination, identity, eventId: 'quarantined-panel' }, { action: 'panel' });
  assert.match(roots.at(-1)?.text ?? '', /⚠️ 飞书待重连/);
  assert.match(sent.at(-1)?.text ?? '', /⚠️ 飞书待重连/);
});

test('turn delivery advances elapsed time with content and skips elapsed-only patches', async t => {
  const start = Date.parse('2026-12-02T02:30:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE channel_deliveries (delivery_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE channel_delivery_diagnostics (delivery_id TEXT PRIMARY KEY, kind TEXT NOT NULL, platform_code INTEGER)`);
  const cards: ChannelCard[] = [];
  const delivery = new TurnCardDelivery(db, {} as UnifiedService, {
    async send(_destination, card) { cards.push(card); return 'card'; },
    async update(_destination, _id, card) { cards.push(card); },
    async sendFile() {},
  }, { async guard() {}, stamp: (_, card) => card, wake: () => {} });
  t.after(() => { delivery.close(); db.close(); });
  const input: Parameters<TurnCardDelivery['renderStreamMessage']>[0] = {
    provider: 'agy', key: ['chat', 's', 'scope', 't'], sessionConnected: true,
    turn: { turnId: 't', sessionId: 's', status: 'running', inputId: null, model: 'neon',
      startedAt: new Date(start).toISOString(), endedAt: null, outputIds: [] },
    tools: [{ turnId: 't', callId: 'lookup', tool: 'Read', phase: 'running', summary: 'Read' }],
  };
  await delivery.renderStreamMessage(input);
  assert.equal(cards[0]?.footer, '10:30 开始 · 已用时 0秒');
  t.mock.timers.tick(5000);
  await delivery.renderStreamMessage(input);
  assert.equal(cards.length, 1);
  input.tools = [{ ...input.tools[0]!, phase: 'succeeded' }];
  await delivery.renderStreamMessage(input);
  assert.equal(cards[1]?.footer, '10:30 开始 · 已用时 5秒');
});

test('native child steps determine delegated activity and the process card shows time and default effort', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-child-activity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conversationsDir = join(dir, 'conversations');
  mkdirSync(conversationsDir);
  const summariesDbPath = join(dir, 'conversation_summaries.db');
  const summaries = new DatabaseSync(summariesDbPath);
  const child = new DatabaseSync(join(conversationsDir, 'child.db'));
  t.after(() => { summaries.close(); child.close(); });
  summaries.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
    project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
    battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER,
    last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, group_id TEXT
  )`);
  const insertSummary = summaries.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const timestamp = new Date().toISOString();
  const workspace = JSON.stringify([pathToFileURL(dir).href]);
  insertSummary.run('parent', 'Parent', '', 1, timestamp, workspace, '', 'cli', '', '', '', 0, '', '', 0, 0, timestamp, 1, '', '');
  insertSummary.run('child', 'Child', '', 1, timestamp, workspace, '', 'cli', '', 'Reviewer', 'parent', 1, '', '', 0, 0, timestamp, 1, '', '');
  child.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER); INSERT INTO steps VALUES (1, 3)');

  const read = () => readDelegatedSessionActivity('parent', dir, { summariesDbPath, conversationsDir, dispatchScratchDir: join(dir, 'dispatch') });
  const idle = read();
  assert.deepEqual(idle.map(item => item.status), ['idle']);
  const card = turnProcessCard({
    provider: 'agy', status: 'running', schema: '2.0', message: undefined, tools: [], files: [],
    startedAtMs: Date.parse('2026-12-02T02:30:00Z'), duration: 7000,
    contextUsage: { model: 'gemini-4-neon', usedTokens: 100, maxTokens: 1000 },
    activeSubagents: [...idle, { conversationId: 'unknown', agentName: 'Unknown', status: '' }],
  });
  assert.match(card.title, /neon medium/);
  assert.equal(card.footer, '10:30 开始 · 已用时 7秒');
  assert.match(card.text, /Reviewer（空闲）/);
  assert.doesNotMatch(card.text, /活跃子代理|运行中/);

  child.exec('INSERT INTO steps VALUES (2, 8)');
  assert.deepEqual(read().map(item => item.status), ['running']);
});

test('AGY polling reuses unchanged SQLite reads and a 3-second holder snapshot', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-poll-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writer = new DatabaseSync(join(dir, 'child.db'));
  t.after(() => writer.close());
  writer.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER); INSERT INTO steps VALUES (1, 3)');
  const exec = t.mock.method(DatabaseSync.prototype, 'exec');
  const nativeReads = () => exec.mock.calls.filter(call => call.arguments[0] === 'PRAGMA query_only = ON').length;
  for (let i = 0; i < 10; i++) assert.equal(readAgyNativeStepActivity('child', dir)?.activeStepCount, 0);
  assert.equal(nativeReads(), 1);
  writer.exec('INSERT INTO steps VALUES (2, 8)');
  assert.equal(readAgyNativeStepActivity('child', dir)?.activeStepCount, 1);
  assert.equal(nativeReads(), 2);
  writer.exec('PRAGMA journal_mode = WAL; INSERT INTO steps VALUES (3, 9)');
  assert.equal(readAgyNativeStepActivity('child', dir)?.activeStepCount, 2);
  writer.exec('INSERT INTO steps VALUES (4, 4)');
  assert.equal(readAgyNativeStepActivity('child', dir)?.maxIdx, 4);
  assert.equal(nativeReads(), 4);

  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const proc = join(dir, 'proc');
  const pidDir = join(proc, String(process.pid + 1));
  mkdirSync(join(pidDir, 'fd'), { recursive: true });
  const getCachedAgyHolders = createCachedAgyHolderReader(() => scanAgySessionHolders(dir, proc));
  const first = getCachedAgyHolders();
  writeFileSync(join(pidDir, 'cmdline'), 'agy\0');
  symlinkSync(join(dir, 'child.db'), join(pidDir, 'fd', '3'));
  t.mock.timers.tick(2999);
  assert.equal(getCachedAgyHolders(), first);
  assert.equal(first.size, 0);
  t.mock.timers.tick(1);
  assert.equal(getCachedAgyHolders().get('child')?.[0]?.kind, 'external_cli');
});

test('deployment advertises the Stage 3 capabilities from the host protocol', () => {
  const deployScript = readFileSync('scripts/deploy-production.py', 'utf8');
  const declaration = deployScript.match(/^CURRENT_STAGE3_CAPABILITIES = \(([^)]*)\)$/m);
  assert.ok(declaration);
  assert.deepEqual(Array.from(declaration[1]!.matchAll(/'([^']+)'/g), match => match[1]),
    Object.keys(stage3HostCapabilities).filter(key => key !== 'query'));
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
