import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import type { Message, Session, Turn } from '../src/unified/contracts.js';
import { FeishuChannel, type FeishuPort } from '../src/unified/feishu-channel.js';
import { hostedProjection } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { sessionKey } from '../src/unified/session-host/protocol.js';
import { idleRunnerState, parseRunnerState } from '../src/unified/session-host/server.js';
import { encodeCursor, UnifiedStore } from '../src/unified/store.js';
import { TaskTopicChannel } from '../src/unified/task-topic/channel.js';

const id = 'session', identity = { source: 'feishu', subject: 'owner' };
const native = { provider: 'agy', hostId: 'host', serviceId: 'agy', nativeSessionId: 'native' } as const;
const ref = ['agy', 'host', 'agy', 'native'] as const;
const msg = (messageId: string, turnId: string, text = messageId, role: Message['role'] = 'assistant'): Message =>
  ({ messageId, turnId, sessionId: id, role, blocks: [{ type: 'text', text }], sequence: 1, revision: 1, final: true, source: 'agy' });
const finished = (turnId: string): Turn =>
  ({ turnId, sessionId: id, status: 'completed', inputId: null, startedAt: null, endedAt: null, model: null, outputIds: [] });
const observation = (message: Message): PlatformObservation =>
  ({ type: 'message', ref: native, message: { ...message, sessionId: native.nativeSessionId }, connectionGeneration: 0 });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'stage2-task-delivery-')), coreDb = join(dir, 'core'), channelDb = join(dir, 'channel');
  const session: Session = {
    sessionId: id, native, project: dir, title: 'Fixture', status: 'idle', revision: 0,
    capabilities: Object.fromEntries(['view', 'send', 'queue', 'steer', 'answer', 'approve', 'interrupt', 'handoff', 'files', 'config']
      .map(key => [key, { status: key === 'steer' ? 'unsupported' : 'available' }])) as Session['capabilities'],
    control: { serviceId: 'agy', owner: 'agy', generation: 0, input: 'available', operationId: null, reason: null },
  };
  let store = new UnifiedStore(coreDb);
  store.insertSession(session);
  const platform = { provider: 'agy', onObservation: () => () => {} } as unknown as PlatformPort;
  let core = new UnifiedCore(store, [platform], () => true);
  const output: { destination: string; id: string; text: string; update: boolean }[] = [];
  const port: FeishuPort = {
    send: async (destination, card, id) => { output.push({ destination, id, text: card.text, update: false }); return 'card-' + output.length; },
    update: async (destination, _cardId, card, id) => { output.push({ destination, id, text: card.text, update: true }); },
    sendFile: async () => {},
  };
  const open = () => ({
    regular: new FeishuChannel(core, port, async () => true, channelDb),
    task: new TaskTopicChannel(core, port, async () => true, channelDb),
  });
  let { regular, task } = open();
  const close = () => { task.close(); regular.close(); core.close(); store.close(); };
  const db = new DatabaseSync(channelDb);
  t.after(() => { close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, coreDb, channelDb, port, db, output, session, get core() { return core; }, get store() { return store; },
    get regular() { return regular; }, get task() { return task; },
    reopen() {
      close();
      store = new UnifiedStore(coreDb); core = new UnifiedCore(store, [platform], () => true);
      ({ regular, task } = open());
    },
    bind: (eventId = 'bind', destination = 'regular') =>
      regular.handle({ identity, destination, eventId }, { action: 'bind', sessionId: id, mode: 'read_only' }),
    async mount() {
      task.registerTask({ taskId: 'task', destination: 'task', rootGeneration: 1, owner: identity });
      await task.mountTarget({ taskId: 'task', targetId: 'agy', sessionId: id, native, accessMode: 'read_only', owner: identity });
    },
    async sync() { await regular.sync('regular'); assert.deepEqual((await task.syncTask('task')).failedTargets, []); },
    refresh: (messages: Message[]) => assert.ok(store.applyHistoryRefresh(store.getSession(id), 0, { session, messages, interactions: [] })),
    replies(destination: string, update = false) {
      return output.filter(row => row.destination === destination && row.update === update &&
        /^(turn-reply|task-stream)(?:-update)?:/.test(row.id)).map(row => row.text);
    },
  };
}

for (const scenario of ['old', 'echo', 'duplicate', 'divergent', 'user-only', 'offline'] as const) {
  test(`AGY task-target delivery oracle — ${scenario}`, async t => {
    const f = fixture(t);
    await f.bind(); await f.mount();
    const user = msg('live-user', 'live-turn', 'question', 'user');
    const reply = msg('live-reply', 'live-turn', 'answer');
    const old = msg('old-user', 'step-1', 'question', 'user');
    const other = msg('old-reply', 'line-2', 'divergent response');
    if (scenario === 'offline') {
      const control = f.session.control;
      const context = { operationId: 'attach', idempotencyKey: 'attach', targetId: id, expectedRevision: 0, controlGeneration: 0, identity };
      f.store.attachSession(context, { ...f.session, control: { ...control, generation: 1 } }, { mode: 'interactive' }, 0);
      const journal = new SessionHostJournal(f.dir, sessionKey(ref));
      journal.beginInstance('host');
      const data = { session: { ...f.session, sessionId: native.nativeSessionId, control: { ...control, generation: 1 } },
        messages: [old, other, reply].map(m => ({ ...m, sessionId: native.nativeSessionId })),
        turns: [{ ...finished('live-turn'), sessionId: native.nativeSessionId }], interactions: [], activeTurnId: null,
        connectionGeneration: 0, controlGeneration: 1, toolProgress: [], hasResidual: false, residualUnknown: false };
      journal.recordUnackedEvent({ instanceId: 'host', seq: 1, terminal: true, observation: observation(reply) }, { ...idleRunnerState, data });
      journal.close();
      f.reopen();
      const reader = new SessionHostJournal(f.dir, sessionKey(ref));
      t.after(() => reader.close());
      const current = f.store.getSession(id);
      const projection = hostedProjection(current, { mode: 'snapshot', instanceId: 'host', barrierSeq: 1,
        releaseDir: '/release', replayedEvents: [], connectionGeneration: 0, controlGeneration: 1,
        snapshot: { snapshotId: 'offline', ref, barrierSeq: 1, events: reader.listUnackedEvents('host', 1),
          state: parseRunnerState(reader.getState('snapshot')) } }, null);
      assert.ok(f.store.commitHostedRestore({ ...projection, sessionId: id, expectedRevision: current.revision,
        controlGeneration: 1, instanceId: 'host', barrierSeq: 1, releaseDir: '/release', applyObservation: () => assert.fail() }).applied);
    } else {
      if (scenario !== 'old') await f.core.observe(observation(user));
      if (['echo', 'duplicate', 'divergent'].includes(scenario)) await f.core.observe(observation(reply));
      if (scenario === 'echo') await f.sync();
      if (scenario === 'echo') f.refresh([old, msg('echo', 'line-2', 'answer enriched')]);
      else if (scenario === 'duplicate') f.refresh([old, other, { ...old, messageId: 'second-user', turnId: 'step-3' },
        msg('matching', 'line-4', 'answer enriched')]);
      else f.refresh([old, other]);
    }
    await f.sync(); await f.sync();
    const expected = ['old', 'user-only'].includes(scenario) ? 0 : 1;
    for (const destination of ['regular', 'task']) {
      const prefix = destination === 'task' ? '来源: Antigravity (agy)\n' : '';
      const firstBody = scenario === 'duplicate' ? 'answer enriched' : 'answer';
      assert.deepEqual(f.replies(destination), expected ? [`${prefix}${firstBody}`] : []);
      assert.deepEqual(f.replies(destination, true), scenario === 'echo' ? [`${prefix}answer enriched`] : []);
    }
    for (const table of ['channel_deliveries', 'task_deliveries_v1']) {
      assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table} WHERE state='unknown'`).get()?.n, 0);
    }
  });
}

test('task target fixed mount cut, slotless promotion, generation bump & access-mode continuity', async t => {
  const f = fixture(t);
  f.store.putMessage(msg('old', 'mixed'), null, 'history_only');
  await f.mount();
  const before = f.store.eventWatermark(id);
  assert.equal(f.db.prepare('SELECT start_event_seq FROM task_target_watermarks_v1').get()?.start_event_seq, before);
  // Reply completed AFTER mount and BEFORE first syncTask MUST deliver (not swallowed by lazy first-sync baseline)
  f.store.putMessage(msg('mount-gap', 'mixed'), null);
  f.store.putTurn(finished('mixed'));
  const later = msg('promoted', 'slotless');
  f.store.putMessage(later, null, 'history_only');
  const coreDb = new DatabaseSync(f.coreDb);
  coreDb.exec("UPDATE message_delivery_meta SET origin='snapshot_reconcile', basis='snapshot_only' WHERE message_id='promoted'");
  coreDb.close();
  f.store.compactEvents(id, f.store.snapshot(id).cursor);
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.replies('task').length, 1);
  assert.match(f.replies('task')[0]!, /mount-gap/);
  assert.doesNotMatch(f.replies('task')[0]!, /old/);
  assert.equal(f.db.prepare("SELECT 1 FROM task_known_messages_v1 WHERE message_id='promoted'").get(), undefined);
  // Same-revision in-place eligibility promotion wakes slotless turn
  f.store.putMessage(later, later.revision);
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.replies('task').length, 2);
  assert.match(f.replies('task')[1]!, /promoted/);
  // In-place access-mode upgrade carries forward prior cut (undelivered reply survives mode change)
  f.store.putMessage(msg('mode-gap', 'mode-turn'), null);
  f.task.updateTarget('task', 'agy', identity, { accessMode: 'interactive' });
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.replies('task').length, 3);
  assert.match(f.replies('task')[2]!, /mode-gap/);
  // Explicit bumpGeneration cuts at current watermark, isolating old messages and delivering only newer ones
  f.store.putMessage(msg('pre-bump', 'old-gen'), null);
  f.task.updateTarget('task', 'agy', identity, { bumpGeneration: true });
  f.store.putMessage(msg('post-bump', 'new-gen'), null);
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.replies('task').length, 4);
  assert.match(f.replies('task')[3]!, /post-bump/);
  assert.ok(f.replies('task').every(text => !text.includes('pre-bump')));
  // Non-final streaming message is NOT prematurely remembered and still finalizes after event compaction
  f.store.putTurn({ ...finished('stream-turn'), status: 'running' });
  f.store.putMessage({ ...msg('streaming-1', 'stream-turn', 'partial'), final: false }, null);
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.db.prepare("SELECT 1 FROM task_known_messages_v1 WHERE message_id='streaming-1'").get(), undefined);
  f.store.putTurn(finished('stream-turn'));
  f.store.compactEvents(id, f.store.snapshot(id).cursor);
  assert.deepEqual((await f.task.syncTask('task')).failedTargets, []);
  assert.equal(f.db.prepare("SELECT final FROM task_stream_cards_v1 WHERE turn_key='stream-turn'").get()?.final, 1);
});

test('corrupt or future task cursor fails closed both with and without watermark row', async t => {
  const f = fixture(t);
  for (const [label, cursor, dropCut] of [
    ['garbage-with-cut', 'garbage', false],
    ['future-with-cut', encodeCursor(id, 9999), false],
    ['garbage-no-cut', 'garbage', true],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `stage2-task-${label}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'c.sqlite');
    const ch = new TaskTopicChannel(f.core, f.port, async () => true, dbPath);
    t.after(() => ch.close());
    ch.registerTask({ taskId: label, destination: label, rootGeneration: 1, owner: identity });
    await ch.mountTarget({ taskId: label, targetId: 'agy', sessionId: id, native, accessMode: 'read_only', owner: identity });
    assert.deepEqual((await ch.syncTask(label)).failedTargets, []);
    const db = new DatabaseSync(dbPath);
    t.after(() => db.close());
    if (dropCut) db.exec('DELETE FROM task_target_watermarks_v1');
    db.prepare('UPDATE task_cursors_v1 SET cursor=?').run(cursor);
    f.store.putMessage(msg(`live-${label}`, `turn-${label}`, `live-${label}`), null);
    assert.deepEqual((await ch.syncTask(label)).failedTargets, []);
    assert.equal(db.prepare('SELECT cursor FROM task_cursors_v1').get()?.cursor, cursor);
    assert.equal(f.replies(label).length, 0);
    if (dropCut) assert.equal(db.prepare('SELECT count(*) n FROM task_target_watermarks_v1').get()?.n, 0);
  }
});

test('both DBs round-trip through ec57310 with mounted task targets', async t => {
  const release = process.env.STAGE2_LEGACY_RELEASE;
  if (!release) return t.skip('set STAGE2_LEGACY_RELEASE to the built ec57310 release');
  const f = fixture(t);
  f.store.putMessage(msg('old', 'step-1'), null, 'history_only');
  await f.bind(); await f.mount(); await f.sync();
  assert.equal(f.db.prepare("SELECT count(*) n FROM task_targets_v1 WHERE state='active'").get()?.n, 1);
  const { UnifiedStore: OldStore } = await import(`${release}/dist/src/unified/store.js`);
  const { UnifiedCore: OldCore } = await import(`${release}/dist/src/unified/service.js`);
  const { FeishuChannel: OldChannel } = await import(`${release}/dist/src/unified/feishu-channel.js`);
  const { TaskTopicChannel: OldTask } = await import(`${release}/dist/src/unified/task-topic/channel.js`);
  const old = new OldStore(f.coreDb), core = new OldCore(old, [], () => true);
  const regular = new OldChannel(core, f.port, async () => true, f.channelDb), task = new OldTask(core, f.port, async () => true, f.channelDb);
  try {
    await regular.sync('regular');
    assert.deepEqual(await task.syncTask('task'), { syncedTargets: ['agy'], failedTargets: [] });
    old.putMessage(msg('rollback-live', 'new-turn'), null);
  } finally { task.close(); regular.close(); core.close(); old.close(); }
  f.reopen(); await f.sync();
  for (const d of ['regular', 'task']) assert.deepEqual(f.replies(d).map(text => text.includes('rollback-live')), [true]);
  const coreDb = new DatabaseSync(f.coreDb);
  try {
    for (const db of [f.db, coreDb]) {
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
  } finally { coreDb.close(); }
});
