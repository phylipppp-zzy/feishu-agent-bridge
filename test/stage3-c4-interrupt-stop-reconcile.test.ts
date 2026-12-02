import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PlatformPort } from '../src/unified/adapter.js';
import type { Event, Session, Turn } from '../src/unified/contracts.js';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { HostedPlatformPort, type HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { processStamp } from '../src/unified/session-host/launcher.js';
import { HostError, nonce, object, privateDirectory, runtimePaths, sessionKey, sha256,
  writePrivateAtomic, type HostMetadata } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, SessionHostServer } from '../src/unified/session-host/server.js';
import { StoreError, UnifiedStore } from '../src/unified/store.js';

const capabilities = { query: true, subscription_epoch: true, late_result: true };
const identity = { source: 'feishu', subject: 'owner' };
const id = 'mapped';
const turn: Turn = { turnId: 'turn-1', sessionId: id, status: 'running', inputId: null,
  startedAt: null, endedAt: null, model: null, outputIds: [] };
const receipt = (nativeReference: string) => ({ status: 'submitted', nativeReference });
async function until(check: () => boolean) {
  for (let retry = 0; retry < 200; retry++) {
    if (check()) return;
    await delay(5);
  }
  assert.ok(check(), 'host event did not reach Core');
}

async function fixture(t: TestContext, sockets = true) {
  const root = mkdtempSync(join(tmpdir(), 'c4-')), path = join(root, 'core.sqlite');
  const ref = { provider: 'agy' as const, hostId: 'local', serviceId: 'service', nativeSessionId: 'native' };
  const tuple = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const, key = sessionKey(tuple);
  const runtimeDir = privateDirectory(join(root, 'run'), true), paths = runtimePaths(runtimeDir, key);
  const secret = Buffer.from(nonce(), 'hex');
  const registry = new SessionHostRegistry(root), journal = new SessionHostJournal(root, key);
  registry.reserveKeyForRef(tuple);
  writePrivateAtomic(paths.secret, secret.toString('hex'));
  const session: Session = { sessionId: id, native: ref, project: '/project', title: 'C4', status: 'running', revision: 1,
    capabilities: { send: { status: 'available' }, interrupt: { status: 'available' },
      steer: { status: 'unsupported' } } as Session['capabilities'],
    control: { serviceId: ref.serviceId, owner: ref.serviceId, input: 'available', generation: 7, reason: null, operationId: null } };
  const live: HostedLiveSnapshot = { session, turns: [turn], messages: [], interactions: [], toolProgress: [],
    connectionGeneration: 7, controlGeneration: 7, subscriptionId: 'sub-1', activeTurnId: turn.turnId,
    hasResidual: false, residualUnknown: false };
  const runnerState = () => ({ ...idleRunnerState, activeTurn: live.activeTurnId !== null, data: live });
  let db = new UnifiedStore(path), epoch = 1, sends: string[] = [], prompts = 0;
  const context = (operationId: string) => ({ operationId, idempotencyKey: operationId, targetId: id, identity,
    expectedRevision: db.getSession(id).revision, controlGeneration: db.getSession(id).control.generation });
  db.attachSession({ ...contextSeed(), expectedRevision: 0, controlGeneration: 0 }, session, { mode: 'interactive' }, 7, live);
  function contextSeed() { return { operationId: 'seed', idempotencyKey: 'seed', targetId: id, identity }; }

  let server: SessionHostServer, port: PlatformPort, core: UnifiedCore;
  const clients: SessionHostClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    core?.close();
    await port?.close?.();
    await server?.close();
    journal.close(); registry.close(); db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const host = async (instanceId: string) => {
    const metadata: HostMetadata = { ...processStamp(process.pid)!, pid: process.pid, unit: null, protocolVersion: 1,
      provider: ref.provider, hostId: ref.hostId, serviceId: ref.serviceId, sessionId: ref.nativeSessionId, instanceId,
      releaseDir: root, startedAt: new Date().toISOString(), keyId: sha256(secret) };
    registry.upsertInstance(key, metadata, 'ready');
    writePrivateAtomic(paths.metadata, JSON.stringify(metadata));
    server = new SessionHostServer({ runtimeDir, key, ref: tuple, releaseDir: root, instanceId, secret, journal,
      capabilities, runner: { capabilities: { steer: 'unsupported', continuity: { nativeActive: true } },
        start(ctx) { ctx.setState(runnerState()); },
        execute(command) {
          if (command.kind === 'input') { prompts++; return receipt('queue-turn'); }
          assert.equal(command.kind, 'interrupt');
          const target = object(command.args).turnId;
          if (command.operationId === 'rejected' || target !== live.activeTurnId)
            return { providerRejection: { code: 'stale_revision' } };
          if (command.operationId !== 'legacy') assert.equal(db.getHostedCommand(command.operationId)?.state, 'submitted');
          sends.push(String(target));
          return receipt(String(target));
        } } });
    await server.listen();
  };
  const restore = () => core.restoreInteractiveWithOutcome(id, identity, async () => true);
  const bridge = async () => {
    port = createHostedBridgePort({ local: { provider: ref.provider, onObservation: () => () => {} } as unknown as PlatformPort,
      runtimeDir, stateDir: root, releaseDir: root, hostId: ref.hostId, serviceId: ref.serviceId, bridgeEpoch: epoch++, capabilities,
      allowDetachedFallback: true });
    core = new UnifiedCore(db, [port], () => true);
    assert.equal(await restore(), 'restored');
  };
  if (sockets) { await host('host-1'); await bridge(); }
  return { root, ref, key, live, journal, context, sends, get prompts() { return prompts; }, get db() { return db; },
    get core() { return core; }, get port() { return port; }, get server() { return server; }, restore,
    async reopen(replace = false) {
      core.close(); await port.close?.(); db.close(); db = new UnifiedStore(path);
      if (replace) {
        await server.close();
        registry.markInstanceState(key, 'closed', 'host-1');
        live.subscriptionId = 'sub-2';
        await host('host-2');
      }
      await bridge();
    },
    async client(selected: typeof capabilities | Record<string, never> = capabilities) {
      const rpc = await SessionHostClient.connect({ runtimeDir, key, clientId: 'replay', bridgeEpoch: epoch++, expectedRef: tuple, capabilities: selected });
      clients.push(rpc);
      await rpc.attach();
      return rpc;
    },
    stop: (op: string, turnId = turn.turnId) => core.interruptTurn({ context: context(op), payload: { turnId } }),
    queue: (op: string) => core.submitInput({ context: context(op), mode: 'queue', blocks: [{ type: 'text', text: op }] }),
    async observe(status: Turn['status'], turnId = turn.turnId, definiteFailure?: boolean) {
      if (definiteFailure !== undefined) {
        const event = { eventId: 'stream-failed', sessionId: id, objectId: turnId, objectRevision: 0, type: 'adapter.stream_failed',
          occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), operationId: null, data: { definiteFailure } } as Event;
        server.publish({ type: 'event', ref, event, connectionGeneration: live.connectionGeneration });
      }
      const next = { ...turn, status, turnId };
      live.turns = [...live.turns.filter(value => value.turnId !== turnId), next];
      live.activeTurnId = live.turns.find(value => value.status === 'running')?.turnId ?? null;
      const seq = server.publish({ type: 'turn', ref, turn: next, connectionGeneration: live.connectionGeneration },
        { terminal: status !== 'running', state: runnerState() });
      await until(() => (db.getHostedCursor(id)?.lastSeq ?? -1) >= seq);
    },
    state(op: string) {
      const operation = db.getOperation(op);
      return [operation.status, operation.error?.code ?? null, db.getOutbox(op).state, db.getHostedCommand(op)?.state];
    },
  };
}

test('UDS interrupt ACK waits for interrupted evidence and deduplicates across leases with v1 compatibility', async t => {
  const f = await fixture(t);
  await f.stop('stop');
  assert.equal((await f.core.dispatch('stop')).status, 'accepted');
  assert.deepEqual(f.state('stop'), ['accepted', null, 'in_flight', 'waiting_late_result']);
  await f.observe('interrupted');
  assert.deepEqual(f.state('stop'), ['completed', null, 'done', 'reconciled']);
  await f.observe('running', 'turn-2');
  await f.port.close?.();
  const rpc = await f.client();
  const args = { turnId: turn.turnId, expectedControlGeneration: 99 };
  assert.deepEqual((await rpc.command('stop', 'interrupt', args)).receipt, receipt(turn.turnId));
  await assert.rejects(rpc.command('stop', 'interrupt', { ...args, turnId: 'turn-2' }), { code: 'invalid_request' });
  const attached = rpc['attachment']!;
  attached.subscriptionId = 'wrong-subscription';
  await assert.rejects(rpc.command('stop', 'interrupt', args), { code: 'fenced' });
  assert.deepEqual(f.sends, [turn.turnId]);
  rpc.close();
  const v1 = await f.client({});
  assert.deepEqual((await v1.command('legacy', 'interrupt', { ...args, turnId: 'turn-2' })).receipt, receipt('turn-2'));
  assert.equal(f.journal.getLateOperation('legacy'), undefined);
  const raw = new DatabaseSync(f.journal.path, { readOnly: true });
  try { assert.equal(raw.prepare('PRAGMA table_info(operations)').all().length, 7); }
  finally { raw.close(); }
});

test('UDS natural completion wins over /stop ACK and old cancel cannot affect the next turn', async t => {
  const f = await fixture(t);
  for (const key of ['q1', 'q2']) await f.queue(key);
  const stop = await f.core.stopOrCancelQueued(f.context('stop'));
  assert.ok('operationId' in stop);
  assert.deepEqual(f.db.getOutbox('stop').payload, { turnId: turn.turnId });
  assert.deepEqual(['q1', 'q2'].map(key => f.db.getOutbox(key).state), ['cancelled', 'cancelled']);
  assert.equal((await f.core.dispatch('stop')).status, 'accepted');
  await f.observe('completed');
  assert.deepEqual(f.state('stop'), ['failed', 'busy', 'done', 'reconciled']);
  await f.queue('between');
  assert.deepEqual(await f.core.stopOrCancelQueued(f.context('between-stop')), { status: 'completed', cancelled: 1 });
  assert.equal(f.db.getOutbox('between-stop').kind, 'cancelQueuedInputs');
  await f.reopen();
  await f.observe('running', 'turn-2');
  await assert.rejects(f.stop('late'), err => err instanceof StoreError && err.detail.code === 'busy');
  await assert.rejects(f.port.interrupt(f.ref, turn.turnId, { expectedControlGeneration: 7,
    expectedConnectionGeneration: 7, assertCurrent() {} }), { code: 'stale_revision' });
  await f.observe('interrupted'); // delayed terminal for turn-1 cannot clear running turn-2
  assert.equal(f.db.getSession(id).status, 'running');
  assert.equal(f.db.listTurns(id).find(value => value.turnId === 'turn-2')?.status, 'running');
  await f.observe('completed', 'turn-2');
  await f.queue('next');
  assert.equal((await f.core.dispatch('next')).status, 'accepted');
  assert.equal(f.prompts, 1);
  assert.deepEqual(f.sends, [turn.turnId]);
  for (const key of ['q1', 'q2', 'between']) assert.equal(f.db.getOutbox(key).state, 'cancelled');
});

test('UDS vague stream failure stays unknown through deadline and a bad receipt read is isolated', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t);
  for (const key of ['bad', 'stop']) {
    await f.stop(key);
    assert.equal((await f.core.dispatch(key)).status, 'accepted');
  }
  await f.observe('failed', turn.turnId, false);
  assert.deepEqual(f.state('stop'), ['unknown', 'outcome_unknown', 'unknown', 'waiting_late_result']);
  const read = HostedPlatformPort.prototype.readHostedLateOperation;
  t.mock.method(HostedPlatformPort.prototype, 'readHostedLateOperation', function (this: HostedPlatformPort, ...args: Parameters<typeof read>) {
    if (args[2] === 'bad') throw new Error('unreadable receipt');
    return read.apply(this, args);
  });
  now = f.db.getHostedCommand('stop')!.reconcileDeadlineMs + 1;
  t.mock.timers.tick(1_000);
  assert.equal((await f.core.health())[0]?.status, 'degraded');
  for (const key of ['bad', 'stop'])
    assert.deepEqual(f.state(key), ['unknown', 'outcome_unknown', 'unknown', 'unknown_escalated']);
  t.mock.timers.tick(1_000);
  assert.equal((await f.core.health())[0]?.status, 'healthy');
});

test('UDS fenced reply stays unknown, reconnect uses evidence, prewrite rejection is final', async t => {
  const f = await fixture(t);
  await f.stop('rejected');
  await f.core.dispatch('rejected');
  assert.deepEqual(f.state('rejected'), ['failed', 'stale_revision', 'done', 'rejected']);
  const reply = f.server['reply'].bind(f.server);
  const fencedReply: typeof reply = (peer, rpcId, result) => {
    if ((result as { state?: string })?.state === 'terminal') f.server['sendError'](peer, rpcId, new HostError('fenced'));
    else reply(peer, rpcId, result);
  };
  f.server['reply'] = fencedReply;
  await f.stop('stop');
  await f.core.dispatch('stop');
  assert.deepEqual(f.state('stop'), ['unknown', 'outcome_unknown', 'unknown', 'waiting_late_result']);
  f.server['reply'] = reply;
  await f.reopen();
  assert.deepEqual(f.state('stop'), ['accepted', null, 'in_flight', 'waiting_late_result']);
  await f.observe('failed', turn.turnId, true);
  assert.deepEqual(f.state('stop'), ['failed', 'busy', 'done', 'reconciled']);
  assert.deepEqual(f.sends, [turn.turnId]);
});

test('UDS host replacement abandons old interrupt even with a same-ID terminal and allows fresh queue work', async t => {
  const f = await fixture(t);
  await f.stop('old');
  assert.equal((await f.core.dispatch('old')).status, 'accepted');
  f.live.turns = [{ ...turn, status: 'interrupted' }];
  f.live.activeTurnId = null;
  f.live.session = { ...f.live.session!, status: 'idle' };
  await f.reopen(true);
  assert.deepEqual(f.state('old'), ['unknown', 'outcome_unknown', 'unknown', 'unknown_escalated']);
  await f.queue('fresh');
  assert.equal((await f.core.dispatch('fresh')).status, 'accepted');
  assert.equal(f.prompts, 1);
  assert.equal((await f.core.health())[0]?.status, 'healthy');
});

test('SQLite interrupt receipt needs the exact target and rechecks a terminal already persisted', async t => {
  const f = await fixture(t, false), op = 'db-stop';
  const claim = (operationId: string, turnId: string) => {
    f.db.registerOperation(f.context(operationId), 'interruptTurn', { turnId });
    assert.equal(f.db.claimOutbox(operationId), true);
    f.db.registerHostedInputBatch({ operationId, kind: 'interrupt', sessionId: id, scope: null, hostKey: f.key,
      originInstanceId: 'host-1', originSubscriptionId: null, originEpoch: 7, targetTurnId: turnId,
      businessDigest: sha256('intent'), wireDigest: sha256('wire'), rpcDeadlineMs: Date.now() + 1_000 }, [operationId]);
  };
  claim(op, turn.turnId);
  f.db.reconcileHostedReceipt(id, op, receipt('turn-2'), undefined, true);
  assert.deepEqual(f.state(op), ['received', null, 'in_flight', 'submitted']);
  // Emulate a terminal already on disk before receipt reconciliation has run.
  const raw = new DatabaseSync(join(f.root, 'core.sqlite'));
  try {
    raw.prepare('UPDATE turns SET value=? WHERE session_id=? AND id=?')
      .run(JSON.stringify({ ...turn, status: 'interrupted' }), id, turn.turnId);
  } finally { raw.close(); }
  f.db.reconcileHostedReceipt(id, op, receipt(turn.turnId), undefined, true);
  assert.deepEqual(f.state(op), ['completed', null, 'done', 'reconciled']);
  f.db.putTurn({ ...turn, turnId: 'turn-2' });
  claim('old-epoch', 'turn-2');
  f.db.reconcileHostedReceipt(id, 'old-epoch', receipt('turn-2'), undefined, true);
  assert.deepEqual(f.state('old-epoch'), ['accepted', null, 'in_flight', 'waiting_late_result']);
  // Switching cursor to host-2 without subscription_epoch must NOT let host-2's terminal settle host-1's interrupt.
  f.db.setHostedCursor(id, { instanceId: 'host-2', lastSeq: 1, releaseDir: f.root });
  f.db.putTurn({ ...turn, turnId: 'turn-2', status: 'interrupted' });
  assert.deepEqual(f.state('old-epoch'), ['accepted', null, 'in_flight', 'waiting_late_result']);
  f.db.scanExpiredHostedCommands(Date.now(), undefined, undefined, ['interrupt']);
  assert.deepEqual(f.state('old-epoch'), ['unknown', 'outcome_unknown', 'unknown', 'unknown_escalated']);
  // Final-only deadline check on an unknown interrupt with still-running turn must NOT bounce unknown -> accepted -> unknown.
  f.db.setHostedCursor(id, { instanceId: 'host-1', lastSeq: 2, releaseDir: f.root });
  f.db.putTurn({ ...turn, turnId: 'turn-3' });
  claim('no-bounce', 'turn-3');
  f.db.markDeliveryUnknown('no-bounce');
  f.db.markHostedCommandWaitingLateResult('no-bounce');
  const beforeRev = f.db.getOperation('no-bounce').revision;
  f.db.reconcileHostedReceipt(id, 'no-bounce', receipt('turn-3'), undefined, true, true);
  assert.equal(f.db.getOperation('no-bounce').revision, beforeRev);
  assert.deepEqual(f.state('no-bounce'), ['unknown', 'outcome_unknown', 'unknown', 'waiting_late_result']);
  // Replay mode must apply persisted providerRejection BEFORE replaying an interrupted turn event.
  claim('replay-rej', 'turn-3');
  f.db.markDeliveryUnknown('replay-rej');
  f.db.markHostedCommandWaitingLateResult('replay-rej');
  const current = f.db.getSession(id);
  f.db.commitHostedRestore({ sessionId: id, expectedRevision: current.revision, controlGeneration: current.control.generation,
    instanceId: 'host-1', barrierSeq: 3, releaseDir: f.root,
    replayedEvents: [{ type: 'turn', ref: current.native, turn: { ...turn, turnId: 'turn-3', status: 'interrupted' } }],
    receipts: [{ operationId: 'replay-rej', receipt: { providerRejection: { code: 'stale_revision', message: 'gone' } }, verifiedInput: true }],
    applyObservation: obs => { if (obs.type === 'turn') f.db.putTurn(obs.turn); } });
  assert.deepEqual(f.state('replay-rej'), ['failed', 'stale_revision', 'done', 'rejected']);
});
