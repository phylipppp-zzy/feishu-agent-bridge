import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { HostedContinuityPort, PlatformObservation } from '../src/unified/adapter.js';
import type { Interaction, Session, Turn } from '../src/unified/contracts.js';
import { createHostedV1Translator, type HostedGenerationOffset } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import type { HostEvent, HostedAttachment, HostedLiveSnapshot, HostedObservationHandler } from '../src/unified/session-host/hosted-port.js';
import { idleRunnerState } from '../src/unified/session-host/server.js';
import { StoreError, UnifiedStore } from '../src/unified/store.js';

const id = 'mapped';
const identity = { source: 'feishu', subject: 'owner' };
const ref = { provider: 'agy', hostId: 'local', serviceId: 'service', nativeSessionId: 'native' } as const;
const available = { status: 'available' } as const;
const session: Session = {
  sessionId: ref.nativeSessionId, native: ref, project: '/project', title: 'Fixture', status: 'idle', revision: 1,
  capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
    steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
  control: { serviceId: ref.serviceId, owner: ref.serviceId, input: 'available', generation: 7, reason: null, operationId: null },
};
const turn: Turn = { sessionId: ref.nativeSessionId, turnId: 'turn', status: 'running', inputId: null,
  startedAt: null, endedAt: null, model: null, outputIds: [] };
const question: Interaction = { kind: 'question', interactionId: 'question', sessionId: ref.nativeSessionId, turnId: turn.turnId,
  nativeRequestId: 'native-request', connectionGeneration: 7, revision: 1, status: 'awaiting_answer',
  expiresAt: null, toolInputDigest: null, nativeResult: null, prompt: 'Continue?', choices: ['yes'], multiple: false, allowFreeText: false };
const code = (expected: string) => (error: unknown) => error instanceof StoreError && error.detail.code === expected;

function fixture(t: TestContext, pending = false, seed = true) {
  const dir = mkdtempSync(join(tmpdir(), 'a2-'));
  const path = join(dir, 'core.sqlite');
  const store = new UnifiedStore(path);
  const context = (operationId: string) => {
    const current = store.getSession(id);
    return { operationId, idempotencyKey: operationId, targetId: id, identity,
      expectedRevision: current.revision, controlGeneration: current.control.generation };
  };
  const live: HostedLiveSnapshot = {
    session: pending ? { ...session, status: 'waiting_question' } : session, turns: pending ? [turn] : [],
    interactions: pending ? [question] : [], activeTurnId: pending ? turn.turnId : null, messages: [], toolProgress: [],
    connectionGeneration: 7, controlGeneration: 7, subscriptionId: 'sub-1', hasResidual: false, residualUnknown: false,
  };
  if (seed) store.attachSession({ operationId: 'seed', idempotencyKey: 'seed', targetId: id, identity, expectedRevision: 0, controlGeneration: 0 },
    { ...live.session!, sessionId: id }, { mode: 'interactive' }, 7, live);
  const host = { instance: 'host-1', connected: false, negotiated: true, replay: false, barrier: 1,
    ack: async () => {}, resumeId: 'resumed', attachId: undefined as string | null | undefined, receiptReads: 0, writes: [] as number[] };
  const cursors: Array<number | null> = [], events: Array<HostEvent & { terminal: boolean }> = [];
  let handler: HostedObservationHandler | undefined, attachedBarrier = 0;
  const event = (observation: PlatformObservation, seq = host.barrier + 1) =>
    ({ instanceId: host.instance, seq, lease: 'fixture', terminal: true, ref: [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const, connectionGeneration: live.connectionGeneration!, observation });
  let offset: HostedGenerationOffset | null = null;
  const translator = () => createHostedV1Translator(offset ?? { connection: 0, control: 0 });
  const receipt = () => translator().receipt({ status: 'submitted', nativeReference: ref.nativeSessionId,
    connectionGeneration: live.connectionGeneration! });
  const activate = (subscriptionId: string, connection: number, control: number) => {
    Object.assign(live, { subscriptionId, connectionGeneration: connection, controlGeneration: control,
      session: { ...session, control: { ...session.control, generation: control } }, interactions: [], turns: [], activeTurnId: null });
    host.barrier++;
  };
  const port: Partial<HostedContinuityPort> = {
    provider: ref.provider, hostedContinuity: true, onObservation: () => () => {},
    setHostedObservationHandler(value) { handler = value; },
    async create() { return { ...receipt(), createdSession: session }; },
    async probe() { return { status: 'alive', instanceId: host.instance, releaseDir: dir }; },
    async attachHosted(_ref, cursor): Promise<HostedAttachment> {
      cursors.push(cursor?.seq ?? null);
      host.connected = true;
      attachedBarrier = host.barrier;
      const subscriptionId = host.attachId === null ? undefined : host.attachId ?? live.subscriptionId;
      assert.ok(live.connectionGeneration !== null);
      const common = { instanceId: host.instance, releaseDir: dir, barrierSeq: host.barrier, replayedEvents: [],
        connectionGeneration: live.connectionGeneration, controlGeneration: live.controlGeneration,
        ...(subscriptionId === undefined ? {} : { subscriptionId }),
        negotiatedCapabilities: host.negotiated ? { subscription_epoch: true as const } : {} };
      if (cursor && host.replay) return { ...common, mode: 'replay' };
      return { ...common, mode: 'snapshot', snapshot: { snapshotId: 'test', barrierSeq: host.barrier,
        ref: [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId], events, state: { ...idleRunnerState, data: live } } };
    },
    hostedInstanceId: () => host.connected ? host.instance : undefined,
    hasActiveNativeSession: () => host.connected && attachedBarrier === 0 && live.session?.control.input === 'available',
    async commitAck(_ref, seq) {
      assert.equal(store.getHostedCursor(store.findSession(ref)!.sessionId)?.lastSeq, seq);
      if (seq === attachedBarrier) assert.equal(core.isPendingHostedVerification(store.findSession(ref)!.sessionId), true);
      await host.ack();
      attachedBarrier = 0;
    },
    async detachHosted() { host.connected = false; },
    setHostedGenerationOffset(_ref, value) { offset = value; },
    readHostedReceipt() {
      host.receiptReads++;
      return { state: 'terminal' as const, digest: 'receipt', receipt: { ...receipt(), nativeReference: 'old-turn' } };
    },
    async read() { return translator().sessionSnapshot({ ...live, session: live.session!, connectionGeneration: live.connectionGeneration! }); },
    async resume() {
      if (live.session?.control.input === 'available') return receipt();
      activate(host.resumeId, live.connectionGeneration! + 1, live.controlGeneration + 1);
      return receipt();
    },
    async control(_ref, action, guard) {
      guard.assertCurrent();
      const native = translator().guard(guard);
      assert.equal(native.expectedConnectionGeneration, live.connectionGeneration);
      assert.equal(native.expectedControlGeneration, live.controlGeneration);
      if (action === 'acquire') {
        activate('reacquired', live.connectionGeneration!, live.controlGeneration + 1);
        return receipt();
      }
      live.controlGeneration++;
      live.session = { ...session, status: 'read_only', control: {
        ...session.control, input: 'unavailable', owner: null, generation: live.controlGeneration,
      } };
      delete live.subscriptionId;
      return { ...receipt(), nativeReference: 'unsubscribed' };
    },
    async respond(_ref, interaction, answer, guard) {
      guard.assertCurrent();
      assert.deepEqual(answer, { kind: 'question', values: ['yes'] });
      assert.equal(translator().respondInteraction(interaction).connectionGeneration, live.connectionGeneration);
      return receipt();
    },
    async input(_ref, _mode, _blocks, guard) {
      guard.assertCurrent();
      const nativeGuard = translator().guard(guard);
      assert.equal(nativeGuard.expectedConnectionGeneration, live.connectionGeneration);
      assert.equal(nativeGuard.expectedControlGeneration, live.controlGeneration);
      host.writes.push(guard.expectedConnectionGeneration!);
      return { ...receipt(), nativeReference: 'new-turn' };
    },
  };
  const core = new UnifiedCore(store, [port as HostedContinuityPort], () => true, () => true, () => true);
  t.after(() => { core.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const submit = (operationId: string) => core.submitInput({ context: context(operationId), mode: 'new', blocks: [{ type: 'text', text: 'next' }] });
  const attach = (operationId: string) => core.attachSession({ context: context(operationId), payload: { ...ref, mode: 'interactive' } },
    { allowQuarantineRecovery: true });
  return { store, core, host, context, path, live, activate, cursors, submit, attach, events, event,
    emit: (observation: PlatformObservation) => handler!(observation, event(observation, ++host.barrier)),
    restore: () => core.restoreInteractiveWithOutcome(id, identity, async () => true),
    epoch: (subscription = 'sub-1', instance = 'host-1') => store.findHostedSubscriptionEpoch(id, instance, subscription) };
}

test('lease rotation preserves the SQLite epoch and an answerable interaction', async t => {
  const f = fixture(t, true);
  assert.equal(await f.restore(), 'restored');
  const epoch = f.epoch();
  assert.equal(epoch?.epoch, 7);
  assert.equal(await f.restore(), 'restored'); // Same-subscription snapshot.
  f.host.replay = true;
  assert.equal(await f.restore(), 'restored');
  assert.deepEqual(f.cursors, [null, 1, 1]);
  assert.deepEqual(f.epoch(), epoch);
  await f.core.resolveInteraction({ context: { ...f.context('answer'), expectedRevision: question.revision },
    interactionId: question.interactionId, expectedConnectionGeneration: 7, toolInputDigest: null, answer: { kind: 'question', values: ['yes'] } });
  assert.equal((await f.core.dispatch('answer')).status, 'accepted');
});

test('replacement closes the prior epoch, translates native 1 to 8 and fences stale interactions', async t => {
  const f = fixture(t, true);
  await f.restore();
  f.host.instance = 'host-2';
  f.host.barrier = 0;
  f.activate('sub-2', 1, 1);
  assert.equal(await f.restore(), 'restored');
  assert.equal(f.epoch('sub-2', 'host-2')?.epoch, 8);
  assert.deepEqual(f.store.getHostedGenerationOffset(id), { connection: 7, control: 7 });
  assert.equal(f.store.getInteraction(question.interactionId).status, 'expired');
  await f.submit('replacement-write');
  assert.equal((await f.core.dispatch('replacement-write')).status, 'accepted');
  assert.deepEqual(f.host.writes, [8]);
});

for (const replay of [false, true]) test(`same-host reload crosses the subscription boundary (${replay ? 'stale cursor' : 'snapshot'})`, async t => {
  const f = fixture(t);
  await f.restore();
  await f.submit('unsettled');
  assert.equal(f.store.claimOutbox('unsettled'), true);
  f.store.markDeliveryUnknown('unsettled');
  f.host.replay = replay;
  f.activate('sub-2', 1, 1);
  f.events.push(f.event({ type: 'interaction', ref, responseEvidence: {
    operationId: 'stale', interactionId: question.interactionId, nativeRequestId: question.nativeRequestId,
    connectionGeneration: 1, answerDigest: 'old',
  }, interaction: { ...question, status: 'resolved', nativeResult: { status: 'accepted', source: 'fixture', answer: null } } }, 2));
  assert.equal(await f.restore(), 'restored');
  assert.deepEqual(f.cursors, replay ? [null, 1, null] : [null, 1]);
  assert.equal(f.epoch()?.state, 'closed');
  assert.equal(f.epoch('sub-2')?.epoch, 8);
  assert.equal(f.host.receiptReads, 0);
  f.activate('sub-1', 7, 7);
  await assert.rejects(f.restore(), code('control_conflict'));
  assert.equal(f.epoch()?.state, 'closed');
});

test('rejects missing or mismatched subscription identity on interactive snapshots', async t => {
  const f = fixture(t);
  f.host.attachId = null;
  await assert.rejects(f.restore(), code('snapshot_required'));
  delete f.live.subscriptionId;
  await assert.rejects(f.restore(), code('snapshot_required'));
  f.host.attachId = 'attach-sub';
  await assert.rejects(f.restore(), code('snapshot_required'));
});

for (const generation of [7, 9]) test(`upgrade with native connection ${generation} and higher control`, async t => {
  const f = fixture(t);
  f.store.registerOperation(f.context('old'), 'updateSessionSettings', {});
  f.store.claimOutbox('old');
  f.store.markDeliveryUnknown('old');
  f.activate('sub-1', generation, 9);
  assert.equal(await f.restore(), 'restored');
  assert.equal(f.epoch()?.epoch, generation);
  assert.equal(f.host.receiptReads, generation === 7 ? 1 : 0);
  if (generation === 7) assert.equal(f.store.getHostedGenerationOffset(id)?.control, -2);
  assert.equal(await f.restore(), 'restored');
});

test('create dispatch binds the initial subscription epoch', async t => {
  const f = fixture(t, false, false);
  await f.core.createSession({ context: { targetId: 'new:chat', operationId: 'create', idempotencyKey: 'create',
    expectedRevision: 0, controlGeneration: 0, identity }, payload: { provider: 'agy', project: session.project, model: null } });
  assert.equal((await f.core.dispatch('create')).status, 'completed');
  assert.equal(f.store.getActiveHostedSubscriptionEpoch(f.store.findSession(ref)!.sessionId)?.epoch, 7);
});

for (const observation of [
  { type: 'connection', ref, connectionGeneration: 8 },
  { type: 'interaction', ref, interaction: { ...question, connectionGeneration: 8 } },
] satisfies PlatformObservation[]) test(`live ${observation.type} advance fences the epoch`, async t => {
  const f = fixture(t);
  await f.restore();
  await assert.rejects(async () => f.emit(observation), code('snapshot_required'));
});

test('lost ACK keeps writes fenced until the same persisted epoch is verified', async t => {
  const f = fixture(t);
  await f.restore();
  await f.submit('queued');
  f.host.ack = async () => { throw new Error('lost barrier ACK'); };
  await assert.rejects(f.restore(), /lost barrier ACK/);
  assert.equal(f.core.isPendingHostedVerification(id), true);
  await assert.rejects(f.submit('blocked'), code('temporarily_unavailable'));
  assert.equal((await f.core.dispatch('queued')).status, 'received');
  f.host.ack = async () => {};
  assert.equal(await f.restore(), 'restored');
  assert.equal((await f.core.dispatch('queued')).status, 'accepted');
  assert.deepEqual(f.host.writes, [7]);
});

test('quarantine survives larger native counters and persists before and after a lost recovery ACK', async t => {
  const f = fixture(t);
  await f.restore();
  f.store.quarantineRecovery(id, 'release unknown');
  f.activate('larger', 20, 20);
  assert.equal(await f.restore(), 'skipped');
  const assertFreshCoreFenced = async () => {
    const fresh = new UnifiedStore(f.path);
    const core = new UnifiedCore(fresh, [], () => true);
    try {
      assert.equal(fresh.recoveryQuarantined(id), true);
      await assert.rejects(core.submitInput({ context: f.context('fresh-write'), mode: 'new', blocks: [{ type: 'text', text: 'blocked' }] }),
        code('control_conflict'));
    } finally { core.close(); fresh.close(); }
  };
  f.host.ack = async () => { await assertFreshCoreFenced(); throw new Error('lost recovery ACK'); };
  await assert.rejects(f.attach('failed-recovery'), /lost recovery ACK/);
  assert.equal(f.core.isPendingHostedVerification(id), true);
  assert.equal(f.epoch('resumed')?.state, 'expired');
  await assertFreshCoreFenced();
  f.host.resumeId = 'recovery-retry';
  f.host.ack = assertFreshCoreFenced;
  assert.equal((await f.attach('successful-recovery')).status, 'completed');
  await f.submit('verified-recovery-write');
  assert.equal((await f.core.dispatch('verified-recovery-write')).status, 'accepted');
});

for (const action of ['abandon', 'detach', 'release', 'legacy', 'observation'] as const) test(`epoch lifecycle closes on ${action}`, async t => {
  const f = fixture(t);
  await f.restore();
  if (action === 'abandon') f.store.abandonHostedSession(id);
  if (action === 'detach') await f.core.detachSession({ context: f.context('detach'), payload: {} });
  if (action === 'release') {
    await f.core.releaseControl({ context: f.context('release'), payload: { owner: ref.serviceId } });
    assert.equal((await f.core.dispatch('release')).status, 'completed');
  }
  if (action === 'observation') await f.emit({ type: 'session', ref, session: { ...session, status: 'read_only',
    control: { ...session.control, input: 'unavailable', owner: null } } });
  if (action === 'legacy') {
    f.host.negotiated = false;
    assert.equal(await f.restore(), 'restored');
  }
  assert.equal(f.epoch()?.state, 'closed');
  if (action === 'release') {
    await f.core.requestControl({ context: f.context('reacquire'), payload: { owner: ref.serviceId, strategy: 'wait' } });
    assert.equal((await f.core.dispatch('reacquire')).status, 'completed');
    assert.equal(f.epoch('reacquired')?.epoch, 8);
    await f.submit('after-acquire');
    assert.equal((await f.core.dispatch('after-acquire')).status, 'accepted');
    assert.deepEqual(f.host.writes, [8]);
  }
  if (action === 'legacy') {
    const db = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('an ACK from a replaced link leaves the persisted subscription write-fenced', async t => {
  const f = fixture(t);
  await f.restore();
  f.host.ack = async () => { f.host.instance = 'host-2'; };
  await assert.rejects(f.restore(), code('temporarily_unavailable'));
  assert.equal(f.epoch()?.state, 'active');
  assert.equal(f.core.isPendingHostedVerification(id), true);
  await assert.rejects(f.submit('after-replaced-link'), code('temporarily_unavailable'));
});
