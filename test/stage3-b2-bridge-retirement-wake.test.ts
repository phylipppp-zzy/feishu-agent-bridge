import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import type { Session, WriteContext } from '../src/unified/contracts.js';
import { contractError } from '../src/unified/errors.js';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { UnifiedRuntime } from '../src/unified/runtime.js';
import { AdapterSessionHostRunner, type HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { acquireFileLock, isStampedProcessAlive, processStamp } from '../src/unified/session-host/launcher.js';
import { hostCapabilities, nonce, runtimePaths, sessionKey, sha256, writePrivateAtomic } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { SessionHostServer } from '../src/unified/session-host/server.js';
import { UnifiedStore } from '../src/unified/store.js';

const tuple = ['agy', 'b2', 'b2-service', 'native'] as const;
const [provider, hostId, serviceId, nativeSessionId] = tuple;
const ref = { provider, hostId, serviceId, nativeSessionId };
const key = sessionKey(tuple);
const identity = { source: 'feishu', subject: 'owner' };
const destination = 'chat';
const secondDestination = 'chat-2';
const capabilities = { ...hostCapabilities, clean_retirement: true };
const entry = fileURLToPath(import.meta.url);
const approvalPolicy = { enabled: false };

function adapter(root: string): PlatformPort {
  const available = { status: 'available' } as const;
  let generation = 0;
  const session = (): Session => ({ sessionId: nativeSessionId, native: ref, project: root, title: 'B2',
    revision: 0, status: generation ? 'idle' : 'read_only',
    control: { generation, serviceId, owner: generation ? serviceId : null, operationId: null,
      input: generation ? 'available' : 'unavailable', reason: null },
    capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
      steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
  });
  let emit: ((observation: PlatformObservation) => void) | undefined;
  const submitted = (nativeReference: string) => ({ status: 'submitted' as const, nativeReference });
  const unsupported = async (): Promise<never> => { throw new Error('unsupported fixture call'); };
  return { provider, async list() { return { items: [session()], nextCursor: null }; },
    async read() { return { session: session(), messages: [], interactions: [], ...(generation ? { connectionGeneration: generation } : {}) }; },
    onObservation(listener) { emit = listener; return () => { emit = undefined; }; },
    hasActiveNativeSession: () => generation > 0,
    async resume() {
      appendFileSync(join(root, 'native.log'), 'load\n');
      await sleep(40);
      generation++;
      emit?.({ type: 'connection', ref, connectionGeneration: generation });
      emit?.({ type: 'session', ref, session: session() });
      return { ...submitted(nativeSessionId), connectionGeneration: generation };
    },
    async input(_ref, mode, blocks, guard) {
      guard.assertCurrent();
      assert.equal(mode, 'new');
      assert.equal(blocks[0]?.type, 'text');
      appendFileSync(join(root, 'native.log'), `input:${blocks[0].text}\n`);
      return submitted(guard.operationId!);
    },
    async listModels() { return []; }, async listArtifacts() { return []; },
    create: unsupported, interrupt: unsupported, respond: unsupported, updateSettings: unsupported,
    control: unsupported, readArtifact: unsupported,
  };
}

async function runHost() {
  const args = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
  const root = args.get('--state-dir')!, runtimeDir = args.get('--runtime-dir')!, releaseDir = args.get('--release-dir')!;
  const paths = runtimePaths(runtimeDir, key);
  assert.ok(acquireFileLock(paths.lock, 3) !== null);
  const registry = new SessionHostRegistry(root), journal = new SessionHostJournal(root, key);
  const secret = nonce(), instanceId = randomUUID(), secretBytes = Buffer.from(secret, 'hex');
  const stamp = processStamp(process.pid);
  assert.ok(stamp);
  const metadata = { ...stamp, pid: process.pid, unit: null, releaseDir, protocolVersion: 1 as const, provider,
    sessionId: nativeSessionId, hostId, serviceId, instanceId, startedAt: new Date().toISOString(), keyId: sha256(secretBytes) };
  registry.upsertInstance(key, metadata, 'starting');
  const runner = new class extends AdapterSessionHostRunner { protected inspect() { return {}; } }(adapter(root), ref);
  const server = new SessionHostServer({ runtimeDir, key, ref: tuple, releaseDir, instanceId, secret: secretBytes, journal,
    runner, capabilities, heartbeatMs: 1000, isReleaseRetired: () => registry.getInstanceByKey(key)?.state === 'draining' });
  writePrivateAtomic(paths.secret, secret);
  await server.listen();
  writePrivateAtomic(paths.metadata, JSON.stringify(metadata));
  registry.markInstanceState(key, 'ready', instanceId);
  appendFileSync(join(root, 'native.log'), 'launch\n');
  await server.closed;
  // Hold the stamped process open after EOF until the test observes its classification.
  await until(() => existsSync(join(root, 'allow-exit')));
  unlinkSync(paths.metadata);
  unlinkSync(paths.secret);
  registry.finishInstance(key, instanceId, releaseDir);
  journal.close();
  registry.close();
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'condition timed out');
    await sleep(15);
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'b2-'));
  const coreDb = join(root, 'core.sqlite');
  const withRegistry = <T>(fn: (registry: SessionHostRegistry) => T): T => {
    const registry = new SessionHostRegistry(root);
    try { return fn(registry); } finally { registry.close(); }
  };
  const runtimes = new Set<UnifiedRuntime>();
  const makePort = () => createHostedBridgePort({ stateDir: root, releaseDir: root, runtimeDir: join(root, 'run'), hostId, serviceId,
    bridgeEpoch: withRegistry(registry => registry.allocateBridgeEpoch()), hostEntryScript: entry, local: adapter(root),
    detachedOnly: true, allowDetachedFallback: true, capabilities, requestTimeoutMs: 4000 });
  const start = (port = makePort()) => {
    let cards = 0;
    const runtime = new UnifiedRuntime({ coreDb, channelDb: join(root, 'channel.sqlite'), claudeStateDir: root,
      hostId, claudeServiceId: 'claude', codexServiceId: 'codex', codexEndpoint: 'codex-proxy://default',
      ownerOpenId: identity.subject, allowedDestinations: [destination, secondDestination], intervalMs: 100, sessionHost: { enabled: true },
      autoResumeOnRestart: true, autoTakeControlOnInput: true, approvalPolicy },
    { async send() { return String(++cards); }, async update() {}, async sendFile() {} }, [port],
    { runtimeObservationShadow: { logPath: join(root, 'shadow.ndjson'), minIntervalMs: 0, procRoot: root } });
    runtimes.add(runtime);
    return runtime;
  };
  const stop = async (runtime: UnifiedRuntime) => { await runtime.close(); runtimes.delete(runtime); };
  const instance = () => withRegistry(registry => registry.getInstanceByKey(key)!);
  const exited = () => !isStampedProcessAlive(instance());
  const lines = () => readFileSync(join(root, 'native.log'), 'utf8').trim().split('\n');
  const markRetired = () => withRegistry(registry => {
    const current = registry.getInstanceByKey(key);
    assert.ok(current);
    assert.ok(registry.markInstanceState(key, 'draining', current.instanceId));
  });
  const allowExit = () => appendFileSync(join(root, 'allow-exit'), '');
  const send = (runtime: UnifiedRuntime, eventId: string, action: Parameters<UnifiedRuntime['channel']['handle']>[1], topic = destination) =>
    runtime.channel.handle({ eventId, identity, destination: topic }, action);
  const seed = async (runtime: UnifiedRuntime, topic = destination) => {
    const eventId = `attach-${topic}`;
    const result = await send(runtime, eventId, { action: 'attach', mode: 'interactive', ...ref }, topic)
      .catch(error => {
        const path = join(root, 'host-error.log');
        if (existsSync(path)) throw new Error(readFileSync(path, 'utf8'), { cause: error });
        throw error;
      });
    const op = runtime.channel.operationForEvent(eventId);
    assert.ok(op, JSON.stringify(result));
    await runtime.channel.advanceOperation(op.operationId);
    assert.equal(runtime.channel.accessMode(topic), 'interactive');
    return runtime.store.listSessions()[0]!.sessionId;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close();
    const current = instance();
    if (current && isStampedProcessAlive(current)) {
      process.kill(current.pid, 'SIGKILL');
      await until(() => !isStampedProcessAlive(current));
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, coreDb, start, stop, seed, markRetired, allowExit, exited, instance, lines, send, makePort };
}

if (process.argv.includes('--state-dir')) {
  try { await runHost(); }
  catch (error) {
    appendFileSync(join(process.argv[process.argv.indexOf('--state-dir') + 1]!, 'host-error.log'), String((error as Error).stack));
    throw error;
  }
}
else {
  test('Core retirement transaction rejects a mismatched final cursor and survives reopening SQLite', async t => {
    const root = mkdtempSync(join(tmpdir(), 'b2-db-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'core.sqlite'), session = (await adapter(root).read(ref)).session;
    const id = session.sessionId;
    const store = new UnifiedStore(path);
    const marker = { instanceId: 'host', retireId: 'retire', subscriptionId: null, finalSeq: 2, state: 'confirmed' } as const;
    try {
      store.attachSession({ identity, operationId: 'seed', idempotencyKey: 'seed', targetId: id,
        expectedRevision: 0, controlGeneration: 0 }, session, { mode: 'interactive' });
      store.setHostedCursor(id, { instanceId: 'host', lastSeq: 1 });
      assert.equal(store.recordHostedRetirement(id, marker), false);
      assert.equal(store.getHostedRetirement(id), null);
      store.setHostedCursor(id, { instanceId: 'host', lastSeq: 2 });
      assert.equal(store.recordHostedRetirement(id, marker), true);
      assert.equal(store.recordHostedRetirement(id, { ...marker, retireId: 'other' }), false);
      assert.deepEqual(store.pendingHostedRetirementExits(), [id]);
      assert.equal(store.recordHostedRetirement(id, { ...marker, state: 'cold' }), true);
      assert.deepEqual(store.pendingHostedRetirementExits(), []);
    } finally { store.close(); }
    const reopened = new UnifiedStore(path);
    try {
      assert.deepEqual({ ...reopened.getHostedRetirement(id) }, { ...marker, state: 'cold' });
      assert.equal(reopened.hasInteractiveIntent(id), true);
      assert.equal(reopened.recoveryQuarantined(id), false);
    } finally { reopened.close(); }
  });

  test('clean retirement survives bridge restart and read/poll stays cold with bounded journal work', async t => {
    const f = fixture(t);
    let runtime = f.start();
    const id = await f.seed(runtime);
    await f.stop(runtime);
    f.markRetired();
    f.allowExit();
    await until(f.exited);
    const port = f.makePort();
    const proofs = t.mock.fn(port.readHostedRetirement!);
    const probes = t.mock.fn(port.probe!);
    const attaches = t.mock.fn(port.attachHosted!);
    const observed = { readHostedRetirement: proofs, probe: probes, attachHosted: attaches };
    runtime = f.start(new Proxy(port, { get(target, method) {
      return Reflect.get(observed, method) ?? Reflect.get(target, method);
    } }));
    await runtime.restoreBindings();
    assert.equal(proofs.mock.callCount(), 1);
    const evidence = runtime.store.getHostedRetirement(id);
    assert.equal(evidence?.state, 'cold');
    assert.equal(evidence.instanceId, f.instance().instanceId);
    assert.equal(runtime.store.recoveryQuarantined(id), false);
    assert.equal((await runtime.core.getSession(id)).control.reason, 'session host retired cleanly');
    assert.equal(runtime.core.isPendingHostedVerification(id), false);
    const ticks = t.mock.method(runtime.core, 'reconcileHostedRetirements', runtime.core.reconcileHostedRetirements);
    const lookups = t.mock.method(runtime.store, 'getHostedRetirement', runtime.store.getHostedRetirement);
    runtime.startPolling();
    for (let i = 0; i < 8; i++) {
      await f.send(runtime, `panel-${i}`, { action: 'panel' });
      await runtime.core.getSnapshot(id);
      await runtime.core.refreshReadOnlySession(id);
      assert.equal(runtime.health().status, 'healthy');
    }
    await until(() => ticks.mock.callCount() >= 3);
    assert.equal(lookups.mock.callCount(), 0);
    assert.deepEqual(runtime.store.getHostedRetirement(id), evidence);
    assert.deepEqual([proofs.mock.callCount(), probes.mock.callCount(), attaches.mock.callCount()], [1, 0, 0]);
    assert.deepEqual(f.lines(), ['launch', 'load']);
    using db = new DatabaseSync(f.coreDb);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });

  test('clean EOF does not fence and concurrent Feishu writes perform one wake and preserve both operations', async t => {
    const f = fixture(t), runtime = f.start();
    const id = await f.seed(runtime), original = f.instance().instanceId;
    assert.equal(await f.seed(runtime, secondDestination), id);
    const shadow = runtime.runtimeObservationShadow!;
    const baseline = { sessionId: id, ref, instanceId: original, seq: runtime.store.getHostedCursor(id)!.lastSeq,
      activeTurnId: 'stale-active-turn' };
    shadow.recordHostedAttach(baseline);
    shadow.sweep({ store: runtime.store });
    assert.equal(shadow.getLatestDiffs().find(record => record.sessionId === id)?.turnDiffKind, 'observed_only');
    f.markRetired();
    await until(() => runtime.store.getHostedRetirement(id)?.state === 'confirmed');
    assert.equal(runtime.core.isPendingHostedVerification(id), false);
    assert.equal(runtime.store.recoveryQuarantined(id), false);
    shadow.recordHostedAttach(baseline);
    shadow.sweep({ store: runtime.store });
    const retired = shadow.getLatestDiffs().find(record => record.sessionId === id);
    assert.deepEqual([retired?.certainty, retired?.turnDiffKind, retired?.activeTurnId], ['unknown', 'unknown', null]);
    f.allowExit();
    await until(f.exited);
    runtime.core.reconcileHostedRetirements();
    const cold = runtime.store.getSession(id);
    const context = (operationId: string): WriteContext => ({ identity, operationId, idempotencyKey: operationId,
      targetId: id, expectedRevision: cold.revision, controlGeneration: cold.control.generation });
    await assert.rejects(runtime.core.resolveInteraction({ context: context('old-approval'), interactionId: 'old', toolInputDigest: 'old',
      expectedConnectionGeneration: runtime.store.connectionGeneration(id), answer: { kind: 'approval', decision: 'allow', scope: 'this_request' } }),
    { detail: contractError('interaction_expired', 'hosted subscription retired') });
    await assert.rejects(runtime.core.submitInput({ context: { ...context('unauthorized'), identity: { ...identity, subject: 'other' } },
      mode: 'new', blocks: [{ type: 'text', text: 'rejected' }] }), { detail: contractError('unauthorized') });
    assert.deepEqual(f.lines(), ['launch', 'load']);
    let inFlight = 0, peak = 0;
    const submit = runtime.core.submitInput.bind(runtime.core);
    t.mock.method(runtime.core, 'submitInput', async (request: Parameters<typeof submit>[0]) => {
      peak = Math.max(peak, ++inFlight);
      try { return await submit(request); } finally { inFlight--; }
    });
    const actions = ['one', 'two'].map(text => ({ action: 'input' as const, mode: 'new' as const, text }));
    await Promise.all(actions.map((action, index) => f.send(runtime, action.text, action, index ? secondDestination : destination)));
    assert.equal(peak, 2);
    await runtime.core.dispatchPending();
    for (const { text } of actions) {
      const operation = runtime.channel.operationForEvent(text);
      assert.ok(operation);
      assert.equal((await runtime.core.getOperation(operation.operationId)).status, 'accepted');
    }
    assert.notEqual(f.instance().instanceId, original);
    assert.equal(runtime.store.getHostedRetirement(id), null);
    assert.equal(runtime.store.recoveryQuarantined(id), false);
    assert.deepEqual(f.lines().slice(0, 4), ['launch', 'load', 'launch', 'load']);
    assert.deepEqual(f.lines().slice(4).sort(), ['input:one', 'input:two']);
  });

  test('SIGKILL without a final marker takes the existing verification and crash projection path', async t => {
    const f = fixture(t), runtime = f.start();
    const id = await f.seed(runtime);
    process.kill(f.instance().pid, 'SIGKILL');
    await until(() => runtime.core.isPendingHostedVerification(id));
    assert.equal(runtime.store.getHostedRetirement(id), null);
    assert.equal(SessionHostJournal.readLatestRetirementReadOnly(f.root, key), undefined);
    await until(f.exited);
    const replacement = f.makePort();
    try {
      const attached = await replacement.attachHosted!(ref, null);
      const snapshot = attached.snapshot?.state.data as HostedLiveSnapshot;
      assert.equal(snapshot.session?.control.reason, 'provider host exited');
    } finally { await replacement.close?.(); }
  });
}
