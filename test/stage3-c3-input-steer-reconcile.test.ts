import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { PlatformPort } from '../src/unified/adapter.js';
import type { Session, SubmitInput } from '../src/unified/contracts.js';
import { contractError } from '../src/unified/errors.js';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { HostedPlatformPort, type HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { processStamp } from '../src/unified/session-host/launcher.js';
import { businessCommandDigest, commandDigest, nonce, object, privateDirectory, readMetadata, runtimePaths,
  sessionKey, sha256, writePrivateAtomic, type HostMetadata } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, SessionHostServer } from '../src/unified/session-host/server.js';
import { StoreError, UnifiedStore } from '../src/unified/store.js';
const capabilities = { query: true, subscription_epoch: true, late_result: true };
const identity = { source: 'feishu', subject: 'owner' };
const turn = { turnId: 'turn', sessionId: 'mapped', status: 'running' as const, inputId: null,
  startedAt: null, endedAt: null, model: null, outputIds: [] };
const blocks = [{ type: 'text', text: 'same text' }] as const;
const instanceId = 'original', subscriptionId = 'subscription', generation = 7;
function fixture(running = false) {
  const root = mkdtempSync(join(tmpdir(), 'c3-')), path = join(root, 'core.sqlite');
  const ref = { provider: 'codex' as const, hostId: 'local', serviceId: 'service', nativeSessionId: 'native' };
  const tuple = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const, key = sessionKey(tuple);
  const session: Session = { sessionId: turn.sessionId, native: ref, project: '/project', title: 'C3',
    status: running ? 'running' : 'idle', revision: 1, capabilities: { send: { status: 'available' }, steer: { status: 'available' } } as Session['capabilities'],
    control: { serviceId: ref.serviceId, owner: ref.serviceId, input: 'available', generation, reason: null, operationId: null } };
  const live: HostedLiveSnapshot = { session, turns: running ? [turn] : [], messages: [], interactions: [], toolProgress: [],
    connectionGeneration: generation, controlGeneration: generation, subscriptionId, activeTurnId: running ? turn.turnId : null,
    hasResidual: false, residualUnknown: false };
  let db = new UnifiedStore(path);
  const context = (operationId: string) => ({ operationId, idempotencyKey: operationId, targetId: session.sessionId, identity });
  db.attachSession({ ...context('seed'), expectedRevision: 0, controlGeneration: 0 }, session, { mode: 'interactive' }, generation, live);
  const runtimeDir = join(root, 'run'), secret = Buffer.from(nonce(), 'hex');
  const options = { local: { provider: ref.provider, onObservation: () => () => {} } as unknown as PlatformPort,
    runtimeDir, stateDir: root, releaseDir: root, hostId: ref.hostId, serviceId: ref.serviceId, bridgeEpoch: 1, capabilities, allowDetachedFallback: true };
  return { root, ref, tuple, key, live, options, secret, get db() { return db; },
    reopen() { db.close(); db = new UnifiedStore(path); return db; },
    metadata: (host: string): HostMetadata => ({ ...processStamp(process.pid)!, pid: process.pid, unit: null, protocolVersion: 1,
      provider: ref.provider, hostId: ref.hostId, serviceId: ref.serviceId, sessionId: ref.nativeSessionId, instanceId: host,
      releaseDir: root, startedAt: new Date().toISOString(), keyId: sha256(secret) }),
    close() { db.close(); rmSync(root, { force: true, recursive: true }); },
    request: (operationId: string, mode: SubmitInput['mode'], text: string = blocks[0].text): SubmitInput => ({
      context: { ...context(operationId), expectedRevision: db.getSession(turn.sessionId).revision,
        controlGeneration: db.getSession(turn.sessionId).control.generation }, mode, blocks: [{ type: 'text', text }],
      ...(mode === 'steer' ? { requiredTurnId: turn.turnId, expectedConnectionGeneration: generation } : {}) }) };
}
for (const mode of ['new', 'queue', 'steer'] as const) test(`UDS: ${mode} lost ACK, lease replay and Core restart`, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(mode === 'steer');
  const { runtimeDir } = f.options, paths = runtimePaths(privateDirectory(runtimeDir, true), f.key);
  const metadata = f.metadata(instanceId), registry = new SessionHostRegistry(f.root);
  registry.reserveKeyForRef(f.tuple);
  registry.upsertInstance(f.key, metadata, 'ready');
  registry.close();
  writePrivateAtomic(paths.secret, f.secret.toString('hex'));
  writePrivateAtomic(paths.metadata, JSON.stringify(metadata));
  const journal = new SessionHostJournal(f.root, f.key);
  let calls = 0;
  const seen: Record<string, unknown>[] = [];
  const server = new SessionHostServer({ runtimeDir, key: f.key, ref: f.tuple, releaseDir: f.root, instanceId,
    secret: f.secret, journal, capabilities, runner: { capabilities: { steer: 'available', continuity: { nativeActive: true } },
      start(ctx) { ctx.setState({ ...idleRunnerState, activeTurn: mode === 'steer', data: f.live }); },
      execute(command) {
        calls++;
        const args = object(command.args);
        seen.push(args);
        return { status: 'submitted', nativeReference: turn.turnId,
          ...(args.mergedOperationIds ? { mergedOperationIds: args.mergedOperationIds } : {}) };
      } } });
  const link = (bridgeEpoch: number) => createHostedBridgePort({ ...f.options, bridgeEpoch });
  let port = link(1), core = new UnifiedCore(f.db, [port], () => true);
  t.after(async () => { core.close(); await port.close?.(); await server.close(); journal.close(); f.close(); });
  assert.deepEqual(readMetadata(paths.metadata), metadata);
  await server.listen();
  const restore = () => core.restoreInteractiveWithOutcome(turn.sessionId, identity, async () => true);
  assert.equal(await restore(), 'restored');
  const ids = mode === 'queue' ? ['input', 'q2', 'q3'] : ['input'], id = 'input';
  for (const op of ids) await core.submitInput(f.request(op, mode, mode === 'queue' ? `msg-${op}` : blocks[0].text));
  const reply = server['reply'].bind(server);
  server['reply'] = (peer: Parameters<typeof reply>[0], rpcId: Parameters<typeof reply>[1], result: unknown) =>
    (result as { state?: string } | null)?.state === 'terminal' && calls === 1 ? peer.socket.destroy() : reply(peer, rpcId, result);
  assert.equal((await core.dispatch(id)).status, 'unknown');
  server['reply'] = reply;
  core.close();
  await port.close?.();
  f.reopen();
  port = link(2);
  core = new UnifiedCore(f.db, [port], () => true);
  assert.equal(await restore(), 'restored');
  for (const op of ids) {
    assert.equal(f.db.getHostedCommand(op)?.state, 'reconciled');
    assert.equal(f.db.getOperation(op).status, mode === 'steer' || op !== id ? 'completed' : 'accepted');
    if (mode !== 'steer') assert.deepEqual(f.db.operationTurn(op), { sessionId: turn.sessionId, turnId: turn.turnId });
  }
  if (mode === 'queue') assert.match(JSON.stringify(seen[0]?.blocks), /msg-input[\s\S]*msg-q2[\s\S]*msg-q3/);
  if (mode === 'steer') assert.equal(seen[0]?.turnId, turn.turnId);
  await core.dispatch(id);
  assert.equal(calls, 1);
  // Cross-lease wireDigest replay deduplicates by businessDigest; tampered blocks reject; v1 client stays 7-col legacy.
  await port.close?.();
  const rpc = await SessionHostClient.connect({ runtimeDir, key: f.key, clientId: 'replay', bridgeEpoch: 3, expectedRef: f.tuple, capabilities });
  const attached = await rpc.attach();
  const replayedArgs = { ...seen[0], expectedControlGeneration: attached.controlGeneration + 99 };
  assert.equal((await rpc.command(id, 'input', replayedArgs)).state, 'terminal');
  assert.equal(calls, 1);
  await assert.rejects(rpc.command(id, 'input', { ...replayedArgs, blocks: [{ type: 'text', text: 'tampered' }] }), { code: 'invalid_request' });
  rpc.close();
  const legacy = await SessionHostClient.connect({ runtimeDir, key: f.key, clientId: 'v1', bridgeEpoch: 4, expectedRef: f.tuple, capabilities: {} });
  await legacy.attach();
  assert.equal((await legacy.command('legacy-op', 'input', { mode: 'new', blocks: [...blocks] })).state, 'terminal');
  assert.equal(journal.getLateOperation('legacy-op'), undefined);
  const rawJournal = new DatabaseSync(journal.path, { readOnly: true });
  try {
    assert.equal(rawJournal.prepare('PRAGMA table_info(operations)').all().length, 7);
    assert.equal(rawJournal.prepare("SELECT state FROM operations WHERE operation_id='legacy-op'").get()?.state, 'terminal');
  } finally { rawJournal.close(); }
  legacy.close();
  const expired = { ...journal.getLateOperation(id)!, operationId: 'expired', rpcDeadlineMs: 1, reconcileDeadlineMs: 2 };
  journal.prepareLateOperation(expired);
  journal.markLateOperationSubmitted(expired.operationId);
  journal.markLateOperationWaiting(expired.operationId);
  t.mock.timers.tick(1_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(journal.getLateOperation('expired')?.state, 'unknown_escalated');
});
test('SQLite: replacement and deadline scans settle independent commands', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 10_000, host = instanceId;
  const f = fixture(), id = turn.sessionId, clock = t.mock.method(Date, 'now', () => now);
  const intent = { kind: 'input', instanceId, subscriptionId, businessDigest: businessCommandDigest('input', blocks),
    wireDigest: commandDigest('input', blocks), rpcDeadlineMs: now + 5_000 };
  const origin = { ...intent, hostKey: f.key, originInstanceId: instanceId, originSubscriptionId: subscriptionId };
  const registry = new SessionHostRegistry(f.root), journal = new SessionHostJournal(f.root, f.key);
  registry.reserveKeyForRef(f.tuple);
  registry.upsertInstance(f.key, f.metadata(host), 'ready');
  const reader = new HostedPlatformPort(f.options);
  const port = { provider: 'codex', hostedContinuity: true, onObservation: () => () => {},
    probe: async () => ({ status: 'alive', instanceId: host, releaseDir: f.root }), hostedInstanceId: () => host,
    attachHosted: async () => ({ mode: 'snapshot', instanceId: host, releaseDir: f.root, negotiatedCapabilities: capabilities,
      subscriptionId: f.live.subscriptionId, barrierSeq: 0, replayedEvents: [],
      snapshot: { barrierSeq: 0, events: [], ref: f.tuple, state: { ...idleRunnerState, data: f.live } } }),
    commitAck: async () => {},
    readHostedLateOperation(ref: typeof f.ref, instance: string, operationId: string) {
      if (operationId === 'bad' && now >= 45_000) throw new Error('unreadable receipt');
      return reader.readHostedLateOperation(ref, instance, operationId);
    },
    async input(...[, , , guard]: Parameters<PlatformPort['input']>) {
      guard.assertCurrent();
      if (guard.operationId === 'next') return { status: 'submitted', nativeReference: 'next-turn' };
      guard.recordHostedInput!({ ...origin, rpcDeadlineMs: now + 5_000, originInstanceId: guard.operationId === 'mismatch' ? 'wrong' : instanceId });
      throw contractError('outcome_unknown');
    },
  } as unknown as PlatformPort;
  const core = new UnifiedCore(f.db, [port], () => true);
  t.after(() => { core.close(); clock.mock.restore(); registry.close(); journal.close(); f.close(); });
  const restore = () => core.restoreInteractiveWithOutcome(id, identity, async () => true);
  const states = (...keys: string[]) => keys.map(key => f.db.getHostedCommand(key)?.state);
  const submit = async (key: string, mode: SubmitInput['mode'] = 'new') => {
    await core.submitInput(f.request(key, mode));
    return core.dispatch(key);
  };
  const record = (operationId: string, state: 'confirmed' | 'rejected', receipt: unknown) => {
    journal.prepareLateOperation({ ...intent, operationId });
    journal.markLateOperationSubmitted(operationId);
    journal.reconcileLateOperation({ ...intent, operationId, state, evidence: receipt, v1Receipt: receipt });
  };
  await restore();
  assert.equal((await submit('mismatch')).status, 'failed');
  for (const key of ['bad', 'deadline', 'timer']) assert.equal((await submit(key)).status, 'unknown');
  now += 100;
  for (const key of ['confirmed', 'missing', 'before-replace']) assert.equal((await submit(key)).status, 'unknown');
  // Observing a running turn + same text WITHOUT an origin receipt must NEVER settle input.
  f.live.turns = [turn];
  f.live.activeTurnId = turn.turnId;
  f.live.messages = [{ messageId: 'm1', sessionId: id, turnId: turn.turnId, role: 'user', blocks: [...blocks], sequence: 1, revision: 1, final: true, source: 'native' }];
  await restore();
  assert.equal(f.db.getOperation('missing').status, 'unknown');
  f.live.turns = []; f.live.activeTurnId = null; f.live.messages = [];
  // Spoofed/cross-identity receipts (wrong instance/subscription/turn/digest/host/epoch) must be ignored.
  const spoofBase = { operationId: 'missing', parentOperationId: null, kind: 'input', hostKey: f.key, businessDigest: intent.businessDigest, wireDigest: intent.wireDigest,
    instanceId, subscriptionId, targetTurnId: null, state: 'confirmed' as const, rpcDeadlineMs: intent.rpcDeadlineMs,
    reconcileDeadlineMs: intent.rpcDeadlineMs + 30_000, evidence: { status: 'submitted', nativeReference: 'spoof-turn' },
    conflictAudit: [], createdAt: '', updatedAt: '' };
  const origReadLate = port.readHostedLateOperation!;
  for (const mutate of [
    () => ({ ...spoofBase, hostKey: '0'.repeat(32) }),
    () => ({ ...spoofBase, instanceId: 'host-2' }),
    () => ({ ...spoofBase, subscriptionId: 'other-sub' }),
    () => ({ ...spoofBase, businessDigest: sha256('wrong') }),
    () => ({ ...spoofBase, targetTurnId: 'other-turn' }),
    () => ({ ...spoofBase, evidence: { status: 'submitted', nativeReference: '' } }),
  ]) {
    const fake = mutate();
    port.readHostedLateOperation = () => fake;
    port.readHostedReceipt = () => ({ state: 'terminal', digest: intent.wireDigest, receipt: fake.evidence });
    await restore();
    assert.equal(f.db.getOperation('missing').status, 'unknown');
  }
  port.readHostedLateOperation = origReadLate;
  delete port.readHostedReceipt;
  record('deadline', 'rejected', { providerRejection: { code: 'temporarily_unavailable' } });
  record('confirmed', 'confirmed', { status: 'submitted', nativeReference: turn.turnId });
  // Trigger B: deadline scan settles 'before-replace' to reconciled/in_flight (no turn row) BEFORE host replacement!
  record('before-replace', 'confirmed', { status: 'submitted', nativeReference: 'lost-turn' });
  f.db.registerHostedInputBatch({ ...origin, operationId: 'resume', kind: 'resume', sessionId: id, originEpoch: generation, scope: null }, ['resume']);
  f.db.putTurn({ ...turn, turnId: 'timer-turn', status: 'completed' });
  record('timer', 'confirmed', { status: 'submitted', nativeReference: 'timer-turn' });
  now = 45_001;
  t.mock.timers.tick(1_000);
  assert.deepEqual(states('bad', 'deadline', 'timer', 'resume'), ['unknown_escalated', 'rejected', 'reconciled', 'submitted']);
  assert.equal(f.db.getOperation('deadline').error?.code, 'temporarily_unavailable');
  assert.equal((await core.health())[0]?.status, 'degraded');
  t.mock.timers.tick(1_000);
  assert.equal((await core.health())[0]?.status, 'healthy');
  // Advance past 'before-replace' deadline BEFORE host replacement so real Core timer reconciles while epoch 7 is still active.
  now = 45_101;
  t.mock.timers.tick(1_000);
  assert.equal(f.db.getHostedCommand('before-replace')?.state, 'reconciled');
  assert.equal(f.db.getOutbox('before-replace').state, 'in_flight');
  registry.markInstanceState(f.key, 'closed', instanceId);
  host = 'replacement';
  f.live.subscriptionId = host;
  registry.upsertInstance(f.key, f.metadata(host), 'ready');
  assert.equal(await restore(), 'restored');
  assert.deepEqual(states('confirmed', 'missing', 'before-replace'), ['reconciled', 'unknown_escalated', 'reconciled']);
  assert.equal(f.db.getOutbox('confirmed').state, 'done');
  assert.equal(f.db.getOutbox('before-replace').state, 'done');
  assert.equal(f.db.listTurns(id).find(value => value.turnId === turn.turnId)?.status, 'failed');
  assert.equal(f.db.listTurns(id).find(value => value.turnId === 'lost-turn')?.status, 'failed');
  assert.equal(f.db.hasUnsettledInput(id, []), false);
  assert.equal((await submit('next', 'queue')).status, 'accepted');
  // Non-Codex providers (AGY / Claude) must still reject steer.
  for (const provider of ['agy', 'claude'] as const) {
    const s2: Session = { ...f.db.getSession(id), sessionId: `s-${provider}`, native: { ...f.ref, provider, nativeSessionId: provider },
      capabilities: { send: { status: 'available' }, steer: { status: 'unsupported', reason: 'no steer' } } as Session['capabilities'] };
    f.db.insertSession(s2);
    await assert.rejects(core.submitInput({ context: { operationId: `st-${provider}`, idempotencyKey: `st-${provider}`, targetId: s2.sessionId, expectedRevision: s2.revision, controlGeneration: s2.control.generation, identity }, mode: 'steer', blocks: [...blocks], requiredTurnId: turn.turnId, expectedConnectionGeneration: generation }), (e: unknown) => e instanceof StoreError && e.detail.code === 'unsupported');
  }
});
