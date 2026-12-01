import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import { answerDigest, type Answer, type Interaction, type NativeSessionRef, type Session } from '../src/unified/contracts.js';
import { contractError } from '../src/unified/errors.js';
import { createHostedBridgePort, createHostedV1Translator } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import { UnifiedStore } from '../src/unified/store.js';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { AdapterSessionHostRunner, HostedPlatformPort, type HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { nonce, object, privateDirectory, runtimePaths, sessionKey, sha256, writePrivateAtomic, type HostRef } from '../src/unified/session-host/protocol.js';
import { processStamp } from '../src/unified/session-host/launcher.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { SessionHostServer } from '../src/unified/session-host/server.js';

const ref: NativeSessionRef = { provider: 'agy', hostId: 'host', serviceId: 'service', nativeSessionId: 'session' };
const hostRef: HostRef = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId];
const key = sessionKey(hostRef);
const requested = { subscription_epoch: true };
const nativeGeneration = 7;
const turn = { turnId: 'turn', sessionId: 'session', status: 'completed' as const, inputId: null,
  startedAt: null, endedAt: null, model: null, outputIds: [] };
const pending: Interaction = { kind: 'question', interactionId: 'question', sessionId: 'session', turnId: 'turn',
  nativeRequestId: 'request', connectionGeneration: nativeGeneration, revision: 1, status: 'awaiting_answer',
  expiresAt: null, toolInputDigest: null, nativeResult: null, prompt: 'Continue?', choices: ['yes'], multiple: false, allowFreeText: false };
const answer: Answer = { kind: 'question', values: ['yes'] };
const session: Session = { sessionId: 'session', native: ref, project: '/project', title: 'test', status: 'idle', revision: 1,
  capabilities: Object.fromEntries('view send queue steer answer approve interrupt handoff files config'.split(' ')
    .map(name => [name, name === 'steer' ? { status: 'unsupported', reason: 'AGY' } : { status: 'available' }])) as Session['capabilities'],
  control: { serviceId: ref.serviceId, owner: ref.serviceId, input: 'available', generation: 4, operationId: null, reason: null } };

async function fixture(t: TestContext, oldHost: boolean, listen: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'a1-'));
  const runtimeDir = join(dir, 'run');
  const secret = nonce();
  privateDirectory(runtimeDir, true);
  writePrivateAtomic(runtimePaths(runtimeDir, key).secret, secret);
  const journal = new SessionHostJournal(dir, key);
  const snapshot = () => (journal.getState('snapshot') as { data: HostedLiveSnapshot }).data;
  let replaySubscription: string | undefined;
  const ack = { status: 'submitted' as const, nativeReference: ref.nativeSessionId, connectionGeneration: nativeGeneration };
  let active = false;
  let control = session.control.generation - 1;
  let question: Interaction | undefined;
  let emit!: (event: PlatformObservation) => void;
  const adapter: Pick<PlatformPort, 'provider' | 'onObservation' | 'hasActiveNativeSession' | 'resume' | 'read' | 'respond' | 'control'> = {
    provider: 'agy',
    onObservation(listener) { emit = listener; return () => {}; },
    hasActiveNativeSession: () => active,
    async resume() {
      active = true;
      control++;
      emit({ type: 'session', ref, session: { ...session, control: { ...session.control, generation: control } } }); // Codex can replay before returning the load acknowledgement.
      replaySubscription = snapshot().subscriptionId;
      emit({ type: 'connection', ref, connectionGeneration: nativeGeneration });
      return ack;
    },
    async read() { return { session: { ...session, control: { ...session.control, generation: control } }, connectionGeneration: nativeGeneration, interactions: question ? [question] : [], messages: [] }; },
    async respond(_ref, interaction, value, guard) {
      guard.assertCurrent();
      if (!active || question?.status !== 'awaiting_answer' || interaction.nativeRequestId !== question.nativeRequestId ||
          interaction.connectionGeneration !== nativeGeneration) throw contractError('control_conflict');
      assert.deepEqual(value, answer);
      question = { ...question, status: 'resolved', revision: question.revision + 1 };
      emit({ type: 'interaction', ref, interaction: question });
      return ack;
    },
    async control(_ref, action, guard) {
      assert.equal(action, 'release');
      guard.assertCurrent();
      assert.notEqual(question?.status, 'awaiting_answer');
      question = undefined;
      active = false;
      control++;
      return { ...ack, nativeReference: 'unsubscribed' };
    },
  };
  class Runner extends AdapterSessionHostRunner {
    protected inspect() { return { controlGeneration: control, connectionGeneration: active ? nativeGeneration : null }; }
    override getRunnerState() {
      const state = super.getRunnerState();
      if (oldHost && state.data) delete (state.data as HostedLiveSnapshot).subscriptionId;
      return state;
    }
  }
  const runner = new Runner(adapter as PlatformPort, ref);
  const metadata = { pid: process.pid, unit: null, releaseDir: dir, protocolVersion: 1 as const,
    provider: ref.provider, hostId: ref.hostId, serviceId: ref.serviceId, sessionId: ref.nativeSessionId,
    instanceId: 'instance', startedAt: new Date().toISOString(), ...processStamp(process.pid)!, keyId: sha256(Buffer.from(secret, 'hex')) };
  const registry = new SessionHostRegistry(dir);
  registry.reserveKeyForRef(hostRef);
  registry.upsertInstance(key, metadata, 'ready');
  registry.close();
  writePrivateAtomic(runtimePaths(runtimeDir, key).metadata, JSON.stringify(metadata));
  const server = new SessionHostServer({ runtimeDir, key, ref: hostRef, releaseDir: dir, instanceId: 'instance',
    secret: Buffer.from(secret, 'hex'), journal, runner });
  if (oldHost) {
    const hello = server['hello'].bind(server);
    server['hello'] = (peer, params) => ({ ...object(hello(peer, params)), capabilities: { ...runner.capabilities, query: true } });
  }
  const clients: SessionHostClient[] = [];
  const options = { local: adapter as PlatformPort, stateDir: dir, runtimeDir, releaseDir: dir,
    hostId: ref.hostId, serviceId: ref.serviceId, bridgeEpoch: 10, allowDetachedFallback: true };
  t.after(async () => {
    for (const client of clients) client.close();
    await server.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  if (listen) await server.listen();
  else runner.start(server['context']);
  return { options, journal, ack, snapshot, replayId: () => replaySubscription,
    execute: (kind: string, args = {}) => runner.execute({ kind, args, operationId: kind, attachment: null }, server['context']),
    disconnect: () => { active = false; },
    restart: () => new Runner(adapter as PlatformPort, ref).start(server['context']),
    async connect() {
      const bridgeEpoch = clients.length + 1;
      const client = await SessionHostClient.connect({ runtimeDir, key, expectedRef: hostRef, bridgeEpoch,
        clientId: `bridge-${bridgeEpoch}`, heartbeatMs: false });
      clients.push(client);
      return client;
    },
    ask() { emit({ type: 'interaction', ref, interaction: question = pending }); } };
}

const guard = { expectedConnectionGeneration: 7, expectedControlGeneration: 4, assertCurrent() {} };
const offset = { connection: 5, control: 3 };

test('restart and release clear identity; resume assigns it before replay', async t => {
  const f = await fixture(t, false, false);
  await f.execute('resume');
  const first = f.snapshot().subscriptionId;
  assert.ok(first);
  assert.equal(f.replayId(), first);
  await f.execute('control', { ...guard, action: 'release' });
  assert.equal(f.snapshot().subscriptionId, undefined);
  await f.execute('resume');
  const second = f.snapshot().subscriptionId;
  assert.ok(second && second !== first);
  assert.equal(f.replayId(), second);
  f.disconnect();
  f.restart();
  assert.equal(f.snapshot().subscriptionId, undefined);
});

for (const oldHost of [false, true]) {
  test(`real hosted attach, live translation and respond (${oldHost ? 'v1 fallback' : 'negotiated'})`, async t => {
    const f = await fixture(t, oldHost, true);
    const a = await f.connect(), initial = await a.attach();
    assert.deepEqual(initial.negotiatedCapabilities, {});
    await a.snapshot();
    await a.command('resume', 'resume', {});
    f.ask();
    const id = f.snapshot().subscriptionId;
    if (oldHost) assert.equal(id, undefined);
    else assert.ok(id);
    const b = await f.connect(), takeover = await b.attach(requested);
    assert.notEqual(takeover.lease, initial.lease);
    assert.equal(takeover.subscriptionId, id);
    await assert.rejects(a.command('revoked', 'snapshot', {}), { code: 'fenced' });
    const bridge = new HostedPlatformPort({ ...f.options, generationOffset: () => offset });
    t.after(() => bridge.close());
    const attachment = await bridge.attachHosted(ref, null);
    assert.deepEqual(attachment.negotiatedCapabilities, oldHost ? {} : requested);
    assert.equal(attachment.subscriptionId, id);
    assert.equal((attachment.snapshot!.state.data as HostedLiveSnapshot).subscriptionId, id);
    const live = new Promise<PlatformObservation>(resolve => bridge.onObservation(resolve));
    await bridge.commitAck(ref, attachment.barrierSeq);
    f.ask();
    const observed = await live;
    assert.equal(observed.type, 'interaction');
    assert.equal(observed.interaction.connectionGeneration, 12);
    const coreGuard = { ...guard, expectedConnectionGeneration: 12, expectedControlGeneration: 7 };
    assert.deepEqual(await bridge.respond(ref, observed.interaction, answer, coreGuard), { ...f.ack, connectionGeneration: 12 });
    await bridge.control(ref, 'release', coreGuard);
    assert.equal(f.snapshot().subscriptionId, undefined);
    await bridge.resume(ref);
    if (id) assert.ok(f.snapshot().subscriptionId && f.snapshot().subscriptionId !== id);
    f.disconnect();
    const disconnected = await bridge.attachHosted(ref, null);
    assert.equal(disconnected.subscriptionId, undefined);
    assert.equal((disconnected.snapshot!.state.data as HostedLiveSnapshot).subscriptionId, undefined);
  });
}

test('real UDS preserves the epoch across lease rotation and renews it after quarantine', async t => {
  const f = await fixture(t, false, true);
  await f.execute('resume');
  f.ask();
  const bridge = createHostedBridgePort(f.options);
  const store = new UnifiedStore(join(f.options.stateDir, 'core.sqlite'));
  const identity = { source: 'feishu', subject: 'owner' };
  const sessionId = session.sessionId;
  const core = new UnifiedCore(store, [bridge], () => true);
  t.after(async () => { core.close(); await bridge.close?.(); store.close(); });
  const context = { operationId: 'seed', idempotencyKey: 'seed', targetId: sessionId,
    identity, expectedRevision: 0, controlGeneration: 0 };
  store.attachSession(context, session, { mode: 'interactive' }, nativeGeneration);
  const restore = () => core.restoreInteractiveWithOutcome(sessionId, identity, async () => true);
  assert.equal(await restore(), 'restored');
  const epoch = store.getActiveHostedSubscriptionEpoch(sessionId);
  assert.equal(epoch?.subscriptionId, f.snapshot().subscriptionId);
  assert.equal(epoch?.epoch, nativeGeneration);
  await bridge.detachHosted!(ref);
  assert.equal(await restore(), 'restored');
  assert.deepEqual(store.getActiveHostedSubscriptionEpoch(sessionId), epoch);
  const interaction = store.getInteraction(pending.interactionId);
  await core.resolveInteraction({ context: { ...context, operationId: 'answer', idempotencyKey: 'answer',
    expectedRevision: interaction.revision, controlGeneration: store.getSession(sessionId).control.generation },
  interactionId: interaction.interactionId, expectedConnectionGeneration: nativeGeneration, toolInputDigest: null, answer });
  assert.equal((await core.dispatch('answer')).status, 'accepted');
  store.quarantineRecovery(sessionId, 'lost release');
  assert.equal(store.findHostedSubscriptionEpoch(sessionId, epoch!.hostInstanceId, epoch!.subscriptionId)?.state, 'expired');
  assert.equal(bridge.hasActiveNativeSession?.(ref), true);
  await bridge.detachHosted!(ref);
  assert.equal((await core.attachSession({ context: { ...context, operationId: 'recover', idempotencyKey: 'recover' },
    payload: { ...ref, mode: 'interactive' } })).status, 'completed');
  assert.equal(store.getActiveHostedSubscriptionEpoch(sessionId)?.epoch, nativeGeneration + 1);
  assert.notEqual(store.getActiveHostedSubscriptionEpoch(sessionId)?.subscriptionId, epoch!.subscriptionId);
  assert.equal(store.recoveryQuarantined(sessionId), false);
});

test('rejects malformed capability on the authenticated wire', async t => {
  const client = await (await fixture(t, false, true)).connect();
  await assert.rejects(client['request']('attach', { ...client['challenge'], clientMac: client['clientMac'],
    expectedRef: hostRef, lastSeq: null, capabilities: { subscription_epoch: 'true' } }), { code: 'invalid_request' });
});

test('bridge translates only submitted terminal receipts from the host journal', async t => {
  const { options, journal, ack } = await fixture(t, false, false);
  const bridge = createHostedBridgePort(options);
  bridge.setHostedGenerationOffset!(ref, offset);
  const rejection = { providerRejection: { code: 'control_conflict' } };
  for (const [id, receipt] of Object.entries({ ack, rejection, pending: null })) {
    journal.prepareOperation(id, 'a'.repeat(64), 'respond');
    journal.markOperationSubmitted(id);
    if (receipt) journal.markOperationTerminal(id, receipt);
    assert.deepEqual(bridge.readHostedReceipt!(ref, 'instance', id), id === 'ack'
      ? { ...journal.getOperation(id), receipt: { ...ack, connectionGeneration: 12 } } : journal.getOperation(id));
  }
});

test('v1 translation preserves native identity while round-tripping both generation domains', () => {
  const translate = createHostedV1Translator(offset);
  const snapshot = translate.liveSnapshot({ session, subscriptionId: 'native-id', controlGeneration: 4, connectionGeneration: 7,
    turns: [turn], messages: [], interactions: [pending], activeTurnId: null, hasResidual: false, residualUnknown: false,
    toolProgress: [{ callId: 'call', turnId: 'turn', phase: 'running', tool: 'read', summary: '', connectionGeneration: 7 }] });
  assert.deepEqual([snapshot.subscriptionId, snapshot.session?.control.generation, snapshot.controlGeneration,
    snapshot.connectionGeneration, snapshot.interactions[0]?.connectionGeneration, snapshot.toolProgress[0]?.connectionGeneration],
  ['native-id', 7, 7, 12, 12, 12]);
  const evidence = { operationId: 'answer', interactionId: pending.interactionId, nativeRequestId: pending.nativeRequestId,
    connectionGeneration: 7, answerDigest: answerDigest(answer) };
  const interaction = { type: 'interaction', ref, interaction: pending, responseEvidence: evidence } as const;
  assert.deepEqual(translate.observation(interaction), { ...interaction, interaction: snapshot.interactions[0],
    responseEvidence: { ...evidence, connectionGeneration: 12 } });
  for (const value of [{ type: 'connection', ref, connectionGeneration: 7 }, { type: 'turn', ref, turn, connectionGeneration: 7 },
    { type: 'event', ref, connectionGeneration: 7, event: { schemaVersion: 1, eventId: 'event', sessionId: 'session',
      objectId: 'turn', objectRevision: 1, sequence: 1, type: 'turn.updated', occurredAt: '', receivedAt: '',
      operationId: null, cursor: '', data: null } },
    { type: 'message', ref, connectionGeneration: 7, message: { messageId: 'm', sessionId: 'session', turnId: 'turn',
      role: 'assistant', blocks: [], sequence: 1, revision: 1, final: true, source: 'agy' } }] satisfies PlatformObservation[]) {
    assert.deepEqual(translate.observation(value), { ...value, connectionGeneration: 12 });
  }
  const guard = translate.guard({ expectedConnectionGeneration: snapshot.connectionGeneration,
    expectedControlGeneration: snapshot.controlGeneration, assertCurrent() {} });
  assert.equal(guard.expectedConnectionGeneration, 7);
  assert.equal(guard.expectedControlGeneration, 4);
  assert.equal(translate.guard({ ...guard, expectedConnectionGeneration: null }).expectedConnectionGeneration, null);
  assert.deepEqual(translate.respondInteraction(snapshot.interactions[0]!), pending);
  assert.deepEqual(translate.receipt({ status: 'submitted', nativeReference: 'session', connectionGeneration: 7, createdSession: session }),
    { status: 'submitted', nativeReference: 'session', connectionGeneration: 12, createdSession: snapshot.session });
  const history = { session, messages: [], interactions: [pending] };
  assert.equal(translate.sessionSnapshot(history).connectionGeneration, undefined);
  assert.equal(translate.sessionSnapshot({ ...history, connectionGeneration: 7 }).connectionGeneration, 12);
  assert.deepEqual(translate.observation({ type: 'session', ref, session }), { type: 'session', ref, session: snapshot.session });
  const bare = { type: 'interaction', ref, interaction: pending } as const;
  assert.deepEqual(translate.observation(bare), { ...bare, interaction: snapshot.interactions[0] });
  const receipt = { status: 'submitted', nativeReference: null } as const;
  assert.deepEqual(translate.receipt(receipt), receipt);
  const { toolProgress, ...legacy } = snapshot;
  const cold = translate.liveSnapshot({ ...legacy, session: null, connectionGeneration: null } as HostedLiveSnapshot);
  assert.deepEqual([cold.session, cold.connectionGeneration, cold.toolProgress], [null, null, []]);
  assert.throws(() => translate.guard({ ...guard, expectedControlGeneration: 2 }), { code: 'control_conflict' });
  assert.throws(() => translate.guard({ ...guard, expectedConnectionGeneration: 5 }), { code: 'control_conflict' });
  assert.throws(() => translate.respondInteraction({ ...pending, connectionGeneration: 4 }), { code: 'interaction_expired' });
  assert.throws(() => translate.receipt({ ...receipt, connectionGeneration: Infinity }), { code: 'control_conflict' });
  assert.throws(() => createHostedV1Translator({ ...offset, control: NaN }), { code: 'control_conflict' });
});
