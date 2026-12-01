import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostedContinuityPort, PlatformObservation } from '../src/unified/adapter.js';
import type { Message, Provider, Session, Turn } from '../src/unified/contracts.js';
import { isExternallyWorkingState } from '../src/unified/feishu-channel.js';
import { RuntimeObservationShadow, scanVerifiedAgyHolders, type RuntimeObservationShadowOptions } from '../src/unified/runtime-observation-shadow.js';
import { UnifiedRuntime } from '../src/unified/runtime.js';
import type { HostedObservationHandler } from '../src/unified/session-host/hosted-port.js';
import { idleRunnerState } from '../src/unified/session-host/server.js';
import { UnifiedStore } from '../src/unified/store.js';

const now = 1_800_000_000_000;
const available = { status: 'available' } as const;
const identity = { source: 'feishu', subject: 'owner' };
const session = (project: string, provider: Provider = 'claude', id = 's'): Session => ({
  sessionId: id, native: { provider, hostId: 'h', serviceId: 'v', nativeSessionId: id }, project, title: id,
  status: 'idle', revision: 0, updatedAt: new Date(now).toISOString(),
  control: { serviceId: 'v', owner: 'owner', input: 'available', generation: 1, operationId: null, reason: null },
  capabilities: { view: available, send: available, queue: available, steer: { status: 'unsupported', reason: 'Claude and AGY do not support steer' }, answer: available,
    approve: available, interrupt: available, handoff: available, files: available, config: available },
});
const turn = (turnId: string, status: Turn['status'] = 'running', sessionId = 's'): Turn =>
  ({ sessionId, turnId, status, inputId: null, startedAt: null, endedAt: null, model: null, outputIds: [] });

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'observation-shadow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t: TestContext, provider: Provider = 'claude') {
  const dir = scratch(t), logPath = join(dir, 'shadow.jsonl'), procRoot = join(dir, 'proc'), conversationsDir = join(dir, 'conversations');
  mkdirSync(procRoot);
  const store = new UnifiedStore(':memory:');
  t.after(() => store.close());
  const s = { ...session(dir, provider), status: 'read_only' as const };
  store.insertSession(s);
  const shadow = new RuntimeObservationShadow({ logPath, procRoot, conversationsDir, onError: error => assert.fail(String(error)) });
  const base = { sessionId: s.sessionId, ref: s.native, instanceId: 'host', seq: 1 };
  const cursor = (seq: number, instanceId = base.instanceId) => store.setHostedCursor(s.sessionId, { instanceId, lastSeq: seq });
  const diff = () => {
    const value = shadow.getLatestDiffs().find(record => record.sessionId === s.sessionId);
    assert.ok(value);
    return value;
  };
  return { store, shadow, base, cursor, logPath, diff, procRoot, conversationsDir, s };
}

test('compares exact turn sets, tracks replay continuity, and logs changes and recovery only', t => {
  const { store, shadow, base, cursor, logPath, diff } = fixture(t);
  const sweep = (step: number) => shadow.sweep({ store }, now + step * 60_000);
  cursor(1);
  shadow.recordHostedAttach({ ...base, activeTurnId: 'new' });
  sweep(-1);
  assert.equal(diff().turnDiffKind, 'observed_only');
  store.putTurn(turn('zombie'));
  store.putTurn(turn('queued', 'queued'));
  sweep(0);
  assert.deepEqual([diff().turnDiffKind, diff().legacyQueuedTurnIds], ['both_active_different_turn', ['queued']]);
  store.putTurn(turn('new'));
  shadow.sweep({ store }, now + 59_999);
  assert.equal(shadow.getStats().sweeps, 2);
  sweep(1);
  assert.equal(diff().turnDiffKind, 'legacy_zombie_turn');
  assert.deepEqual(diff().legacyRunningTurnIds, ['new', 'zombie']);
  cursor(2);
  store.putTurn(turn('zombie', 'completed'));
  store.putTurn(turn('queued', 'completed'));
  shadow.recordHostedObservation({ ...base, seq: 2, turn: turn('zombie', 'completed') });
  sweep(2);
  assert.equal(diff().status, 'match');
  cursor(3);
  shadow.recordHostedObservation({ ...base, seq: 3, observedAt: now + 180_000 });
  sweep(3);
  assert.equal(shadow.getStats().written, 4);
  assert.deepEqual(readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).status),
    ['divergence', 'divergence', 'divergence', 'match']);

  cursor(1, 'replacement');
  shadow.recordHostedAttach({ ...base, instanceId: 'replacement', activeTurnId: null });
  sweep(7);
  assert.equal(diff().turnDiffKind, 'legacy_zombie_turn');
  cursor(3, 'replacement');
  shadow.recordHostedObservation({ ...base, instanceId: 'replacement', seq: 3, turn: turn('new') });
  sweep(8);
  assert.equal(diff().certainty, 'unknown');
});

test('external work requires a verified external CLI holder and independent recent activity', { skip: process.platform !== 'linux' }, t => {
  const { store, shadow, s, base, cursor, diff, procRoot, conversationsDir } = fixture(t, 'agy');
  const fd = join(procRoot, '999999', 'fd');
  mkdirSync(fd, { recursive: true });
  symlinkSync(join(conversationsDir, 's.db-wal'), join(fd, '3'));
  writeFileSync(join(fd, '..', 'stat'), '999999 (agy helper) S 1');
  const cmdline = join(fd, '..', 'cmdline');
  writeFileSync(cmdline, 'agy\0acp\0');
  cursor(1);
  shadow.recordHostedAttach({ ...base, activeTurnId: null });
  const message: Message = { messageId: 'm', sessionId: 's', turnId: 't', role: 'user',
    blocks: [], revision: 0, sequence: 1, final: true, source: 'fixture' };
  store.putMessage(message, null);
  shadow.sweep({ store }, now);
  assert.equal(diff().externalHolderStatus, 'verified');
  assert.equal(diff().externalCliHolderPresent, false);
  assert.equal(diff().externalDiffKind, 'legacy_only');
  writeFileSync(cmdline, 'agy\0');
  shadow.sweep({ store }, now + 60_000);
  assert.equal(diff().externalCliFresh, true);
  assert.equal(diff().status, 'match');
  store.putMessage({ ...message, messageId: 'tool', role: 'tool', sequence: 2 }, null);
  assert.equal(store.latestMessageRole('s'), null);
  assert.equal(isExternallyWorkingState(s, [turn('step-1')], 'tool', now + 119_999), true);
  assert.equal(isExternallyWorkingState(s, [turn('step-1')], 'tool', now + 120_000), false);
  shadow.sweep({ store }, now + 120_000);
  store.updateSession({ ...s, revision: 1, updatedAt: new Date(now + 180_000).toISOString() }, 0, 1);
  shadow.sweep({ store }, now + 180_000);
  assert.equal(diff().externalDiffKind, 'observed_only');
  rmSync(fd, { recursive: true });
  writeFileSync(fd, 'invalid fd directory');
  shadow.sweep({ store }, now + 240_000);
  assert.equal(diff().externalHolderStatus, 'unverified');
  assert.equal(diff().externalCliHolderPresent, null);
});

test('proc coverage tolerates unreadable foreign PIDs, zombies, and unrelated mounts', { skip: process.platform !== 'linux' }, t => {
  const { procRoot, conversationsDir, store } = fixture(t, 'agy');
  const foreign = join(procRoot, '999998'), zombie = join(procRoot, '999999');
  mkdirSync(foreign);
  writeFileSync(join(foreign, 'cmdline'), '');
  fs.chmodSync(foreign, 0);
  mkdirSync(zombie);
  writeFileSync(join(zombie, 'stat'), '999999 (zombie ) helper) Z 1');
  writeFileSync(join(zombie, 'cmdline'), '');
  mkdirSync(join(procRoot, 'self'));
  const mountinfo = join(procRoot, 'self/mountinfo');
  const mounts = '1 0 0:1 / /proc rw - proc proc rw,hidepid=off\n2 1 0:2 / /proc/other rw - proc proc rw,hidepid=2\n';
  writeFileSync(mountinfo, mounts);
  const original = fs.lstatSync; // Emulate a foreign owner without chown privileges.
  const owner = t.mock.method(fs, 'lstatSync', (path: fs.PathLike) => {
    const stat = original(path);
    if (path === foreign) stat.uid = process.getuid!() + 1;
    return stat;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(scanVerifiedAgyHolders(conversationsDir, procRoot).status, 'verified');
    writeFileSync(mountinfo, mounts.replace('hidepid=off', 'hidepid=2'));
    assert.equal(scanVerifiedAgyHolders(conversationsDir, procRoot).status, 'unverified');
  } finally {
    owner.mock.restore();
    syncBuiltinESMExports();
    fs.chmodSync(foreign, 0o700);
  }
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try {
    assert.equal(scanVerifiedAgyHolders(conversationsDir).status, 'verified');
    const shadow = new RuntimeObservationShadow({ logPath: join(procRoot, 'real-proc.jsonl'), conversationsDir });
    shadow.sweep({ store }, now);
    assert.equal(shadow.getStats().errors, 0);
    assert.equal(stderr.mock.callCount(), 0);
  } finally { stderr.mock.restore(); }
});

test('rotation keeps one private backup and rejects disk growth beyond twice 2 MiB', t => {
  const { store, shadow, base, cursor, logPath, diff } = fixture(t);
  const limit = 2 * 1024 * 1024;
  const fullLog = JSON.stringify('x'.repeat(limit - 3)) + '\n';
  cursor(1);
  shadow.recordHostedAttach({ ...base, activeTurnId: null });
  store.putTurn(turn('zombie', 'queued'));
  writeFileSync(logPath, fullLog, { mode: 0o644 });
  shadow.sweep({ store }, now);
  assert.equal(diff().turnDiffKind, 'legacy_zombie_turn');
  shadow.sweep({ store }, now + 60_000);
  assert.equal(shadow.getStats().written, 1);
  writeFileSync(logPath, fullLog);
  store.putTurn(turn('other-zombie'));
  shadow.sweep({ store }, now + 120_000);
  for (const path of [logPath, logPath + '.1']) {
    assert.ok(statSync(path).size <= limit);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  writeFileSync(logPath, fullLog + 'oversize');
  store.putTurn(turn('third-zombie'));
  shadow.sweep({ store }, now + 180_000);
  assert.ok(statSync(logPath).size < limit);
  assert.equal(statSync(logPath + '.1').size, limit);
  assert.deepEqual(readdirSync(join(logPath, '..')).sort(), ['proc', 'shadow.jsonl', 'shadow.jsonl.1']);
});

test('retries an unchanged transition after a symlink blocks writing and rejects oversized records', t => {
  const { store, shadow, base, cursor, logPath } = fixture(t);
  cursor(1);
  shadow.recordHostedAttach({ ...base, activeTurnId: null });
  store.putTurn(turn('zombie'));
  const target = logPath + '.target';
  writeFileSync(target, 'preserved');
  symlinkSync(target, logPath);
  shadow.sweep({ store }, now);
  assert.equal(shadow.getStats().errors, 1);
  assert.deepEqual(shadow.getLatestDiffs(), []);
  assert.equal(readFileSync(target, 'utf8'), 'preserved');
  unlinkSync(logPath);
  shadow.sweep({ store }, now + 60_000);
  assert.equal(shadow.getLatestDiffs()[0]?.status, 'divergence');
  store.putTurn(turn('x'.repeat(2 * 1024 * 1024)));
  shadow.sweep({ store }, now + 120_000);
  assert.equal(shadow.getStats().errors, 2);
  assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').length, 1);
});

test('real Core lifecycle and SQLite are identical with healthy, faulting, and disabled shadow', async t => {
  const root = scratch(t);
  t.mock.timers.enable({ apis: ['Date'], now });
  const logPath = join(root, 'runtime.jsonl');
  function tables(path: string, normalizeIds = false) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return ['sessions', 'turns', 'outbox', 'hosted_cursors', 'events'].map(table =>
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => table === 'events' && normalizeIds
          ? { ...row, event_id: row.seq, value: { ...JSON.parse(String(row.value)), eventId: row.seq } } : row));
    } finally { db.close(); }
  }
  async function run(dir: string, options: false | Partial<RuntimeObservationShadowOptions>) {
    mkdirSync(dir);
    const s = session(root), ref = s.native, instanceId = 'host';
    const tuple = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const;
    const calls: string[] = [], cards: string[] = [];
    let handler: HostedObservationHandler | undefined, disconnect: ((ref: Session['native']) => void) | undefined;
    let alive = true, replay = false;
    const frame = (seq: number, id: string, status: Turn['status']) => ({
      instanceId, seq, lease: 'lease', ref: tuple, connectionGeneration: 1,
      observation: { type: 'turn', ref, turn: turn(id, status), connectionGeneration: 1 } satisfies PlatformObservation,
    });
    const unsupported = async (): Promise<never> => { calls.push('unexpected'); return assert.fail('unexpected provider call'); };
    const runtime: UnifiedRuntime = new UnifiedRuntime({
      coreDb: join(dir, 'core'), channelDb: join(dir, 'channel'), ownerOpenId: 'owner', allowedDestinations: ['chat'],
      hostId: 'h', claudeServiceId: 'v', codexServiceId: 'x', claudeStateDir: dir, codexEndpoint: 'ws://localhost:1234',
      intervalMs: 100, approvalPolicy: { enabled: false },
    }, {
      async send(_d, card) { cards.push(card.title); return `m${cards.length}`; },
      async update(_d, _id, card) { cards.push(card.title); },
      async sendFile() { calls.push('sendFile'); },
    }, [{
      provider: 'claude', hostedContinuity: true, onObservation: () => () => {},
      list: unsupported, read: unsupported, resume: unsupported, create: unsupported, interrupt: unsupported,
      respond: unsupported, listArtifacts: unsupported, readArtifact: unsupported, listModels: unsupported,
      updateSettings: unsupported, control: unsupported,
      async probe() { calls.push('probe'); return { status: alive ? 'alive' : 'absent', instanceId }; },
      async attachHosted(_ref, cursor) {
        const barrier = { instanceId, releaseDir: root, connectionGeneration: 1, controlGeneration: 1 };
        calls.push('attach');
        if (replay) {
          assert.equal(cursor?.seq, 3);
          return { ...barrier, mode: 'replay', barrierSeq: 4, replayedEvents: [frame(4, 'dispatched', 'completed')] };
        }
        return { ...barrier, mode: 'snapshot', barrierSeq: 1, replayedEvents: [], snapshot: { snapshotId: 'snapshot', barrierSeq: 1, ref: tuple,
            events: [], state: { ...idleRunnerState, data: { session: s, turns: [], messages: [], interactions: [],
              activeTurnId: null, connectionGeneration: 1, controlGeneration: 1, toolProgress: [] } } } };
      },
      async commitAck(_ref, seq) {
        assert.equal(runtime.store.getHostedCursor('s')?.lastSeq, seq);
        calls.push(`ack:${seq}`);
      },
      hostedInstanceId() { calls.push('hostedInstanceId'); return instanceId; },
      hasActiveNativeSession() { calls.push('hasActiveNativeSession'); return true; },
      setHostedObservationHandler(value) { handler = value; },
      setHostedDisconnectHandler(value) { disconnect = value; },
      async input(_ref, mode, _blocks, guard) {
        guard.assertCurrent(); calls.push(mode); return { status: 'submitted', nativeReference: 'dispatched' };
      },
    } satisfies HostedContinuityPort as HostedContinuityPort], { runtimeObservationShadow: options });
    const context = (id: string, value: Session) => ({ operationId: id, idempotencyKey: id, targetId: 's',
      identity, expectedRevision: value.revision, controlGeneration: value.control.generation });
    try {
      runtime.store.attachSession({ ...context('seed', s), controlGeneration: 0 }, s, { mode: 'interactive' }, 1);
      runtime.store.insertSession({ ...session(root, 'agy', 'other'), status: 'read_only' });
      await runtime.core.restoreInteractive('s', identity, () => Promise.resolve(true));
      await runtime.handleTrusted({ eventId: 'binding', destination: 'chat', identity }, { action: 'bind', sessionId: 's', mode: 'interactive' });
      await runtime.tick();
      runtime.store.putTurn(turn('zombie'));
      await runtime.core.submitInput({ context: context('queued', runtime.store.getSession('s')), mode: 'queue',
        blocks: [{ type: 'text', text: 'queued input' }] });
      await runtime.tick();
      assert.equal(runtime.store.getOperation('queued').status, 'received');
      assert.ok(!calls.includes('new'));
      const emit = async (event: ReturnType<typeof frame>) => { assert.ok(handler); await handler(event.observation, event); };
      await emit(frame(2, 'zombie', 'completed'));
      await runtime.tick();
      assert.ok(calls.includes('new'));
      assert.deepEqual([runtime.health().status, (await runtime.core.health())[0]?.status], ['healthy', 'healthy']);
      const shadow = runtime.runtimeObservationShadow, healthy = options && options.logPath === logPath;
      const check = (status: string, certainty: string, activeTurnId: string | null, expectedInstance: string | null = instanceId) => {
        const before = tables(runtime.config.coreDb);
        runtime.compactEventHistory();
        assert.deepEqual(tables(runtime.config.coreDb), before);
        if (healthy) {
          const latest = shadow?.getLatestDiffs().find(record => record.sessionId === 's');
          assert.deepEqual([latest?.status, latest?.certainty, latest?.activeTurnId, latest?.instanceId],
            [status, certainty, activeTurnId, expectedInstance]);
        }
      };
      const before = tables(runtime.config.coreDb, true);
      await emit(frame(3, 'dispatched', 'running'));
      runtime.store.putTurn(turn('queued-drift', 'queued'));
      check('divergence', 'observed', 'dispatched');
      assert.ok(disconnect);
      disconnect(ref);
      check('unknown', 'unknown', null);
      replay = true;
      await runtime.core.restoreInteractive('s', identity, () => Promise.resolve(true));
      check('divergence', 'observed', null);
      runtime.store.putTurn(turn('queued-drift', 'completed'));
      check('match', 'observed', null);
      runtime.store.putTurn(turn('reset-drift', 'queued'));
      check('divergence', 'observed', null);
      runtime.store.putTurn(turn('reset-drift', 'completed'));
      alive = false;
      assert.equal(await runtime.core.restoreInteractiveWithOutcome('s', identity, () => Promise.resolve(true),
        { skipIdleColdRestore: true }), 'skipped');
      check('unknown', 'unknown', null, null);
      return { calls, cards, before, after: tables(runtime.config.coreDb, true), errors: shadow?.getStats().errors };
    } finally { await runtime.close(); }
  }
  const disabled = await run(join(root, 'disabled'), false);
  const enabled = await run(join(root, 'enabled'), {
    procRoot: join(root, 'missing-proc'), logPath: root, minIntervalMs: 0, onError: () => { throw Error('diagnostic sink failed'); },
  });
  const healthy = await run(join(root, 'healthy'), { logPath, procRoot: root, minIntervalMs: 0 });
  assert.ok((enabled.errors ?? 0) >= (process.platform === 'linux' ? 2 : 1));
  assert.equal(healthy.errors, 0);
  for (const result of [enabled, healthy]) assert.deepEqual({ ...result, errors: undefined }, disabled);
  const statuses = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).status);
  assert.deepEqual(statuses, ['divergence', 'match', 'divergence', 'unknown', 'divergence', 'match', 'divergence', 'unknown']);
});
