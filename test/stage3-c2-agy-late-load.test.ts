import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { AgyAdapter } from '../src/unified/agy/adapter.js';
import type { AgyRequestOptions } from '../src/unified/agy/transport-common.js';
import { AgyCatalog } from '../src/unified/agy-catalog.js';
import { AgyAcpTransport } from '../src/unified/agy-transport.js';
import { contractError } from '../src/unified/errors.js';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { createIntegratedRuntime } from '../src/unified/runtime.js';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { AdapterSessionHostRunner } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { processStamp, SessionHostLauncher } from '../src/unified/session-host/launcher.js';
import { commandDigest, HostError } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, type RunnerContext } from '../src/unified/session-host/server.js';
import { StoreError } from '../src/unified/store.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const tuple = ['agy', 'local', 'service', 'native'] as const;
const [provider, hostId, serviceId, nativeSessionId] = tuple;
const ref = { provider, hostId, serviceId, nativeSessionId };
const result = { sessionId: nativeSessionId, modes: {} }, identity = { source: 'feishu', subject: 'owner' };
function fixture(t: TestContext, project = '/project', deadline = 50) {
  const load = deferred<AgyRequestOptions>(), reply = deferred<unknown>(), mode = deferred<unknown>();
  const f = { hold: false, external: false, failClose: false, transportCloses: 0, connections: 0, closes: [] as string[] };
  const native = {
    connected: true, connectionGeneration: 7, defaultMode: 'auto', onDisconnect(_generation: number, _reason: string) {},
    async close() {
      f.transportCloses++;
      this.connected = false;
      this.onDisconnect(this.connectionGeneration, 'closed');
      if (f.hold) await mode.promise;
    },
    async request(method: string, params: { sessionId: string }, options?: AgyRequestOptions) {
      if (method === 'session/load') { load.resolve(options!); return reply.promise; }
      if (method === 'session/set_mode' && f.hold) return mode.promise;
      if (method === 'session/close') {
        f.closes.push(params.sessionId);
        if (f.failClose) throw Error('close rejected');
      }
      return method === 'session/list' ? { sessions: [] } : result;
    },
  };
  const metadata = { conversationId: nativeSessionId, project, title: 'Fixture' }, catalog = new AgyCatalog();
  t.mock.method(catalog, 'get', () => metadata);
  t.mock.method(catalog, 'refreshAsync', async () => [metadata]);
  t.mock.method(catalog, 'readTranscript', async () => ({ messages: [], steps: [], parseErrors: 0 }));
  const adapter = new AgyAdapter(native as unknown as AgyAcpTransport, catalog, hostId, serviceId, undefined, {
    disableIdleSweep: true, approvalPolicy: { enabled: false }, abandonedLoadCleanupMs: deadline,
    externalHolderDetector: () => f.external ? { pid: 1, tty: 'pts/1', cmdline: 'agy', kind: 'external_cli', exe: 'agy' } : null,
  });
  t.after(() => { mode.resolve({}); return adapter.close(); });
  adapter.onObservation(event => { if (event.type === 'connection') f.connections++; });
  return Object.assign(f, { adapter, metadata, native, reply, mode, async request() {
    const options = await load.promise;
    return { expire() { const error = contractError('outcome_unknown', 'ACP request timed out: session/load'); options.onSettled!({ ok: false, error }); reply.reject(error); },
      late(value: unknown = result) { options.onLateResponse!({ ok: true, result: value }); } };
  } });
}

for (const race of ['deadline', 'control change', 'external', 'revoked', 'cwd', 'hook failure', 'wrong ID', 'wrong ID close fails', 'wrong ID active', 'legacy', 'successor', 'new generation']) {
  test(`AGY late load race: ${race}`, { timeout: 3000 }, async t => {
    const f = fixture(t), permission = deferred<void>();
    let authorized = true;
    if (race !== 'legacy') f.adapter.setLateLoadAdoption({
      authorize: async () => { if (race === 'successor' || race === 'new generation') await permission.promise; return authorized; },
      onAdopted: () => { if (race === 'hook failure') throw Error('adoption hook failure'); },
    });
    const aborted = assert.rejects(f.adapter.resume(ref, 'resume'), { code: 'outcome_unknown' });
    const load = await f.request();
    f.hold = ['deadline', 'external', 'revoked', 'cwd'].includes(race);
    f.failClose = race === 'wrong ID close fails';
    if (race === 'wrong ID active') f.adapter['active'].add('other');
    load.expire(); await aborted;
    if (race === 'control change') f.adapter['controlChanges'].add(nativeSessionId);
    else load.late(race.startsWith('wrong ID') ? { ...result, sessionId: 'other' } : result);
    await setImmediate();
    if (race === 'successor') await f.adapter.create(f.metadata.project, null);
    if (race === 'new generation') f.native.connectionGeneration++;
    permission.resolve();
    if (race === 'deadline') { await setTimeout(65); assert.equal(f.native.connected, true); assert.deepEqual(f.closes, []); }
    f.external = race === 'external';
    authorized = race !== 'revoked';
    if (race === 'cwd') f.metadata.project = '/moved';
    f.mode.resolve({});
    await setTimeout(65);
    const noClose = ['control change', 'successor', 'new generation', 'wrong ID active'].includes(race);
    assert.deepEqual(f.closes, noClose ? [] : [race.startsWith('wrong ID') ? 'other' : nativeSessionId]);
    assert.equal(f.transportCloses, ['wrong ID close fails', 'wrong ID active'].includes(race) ? 1 : 0);
    assert.equal(f.adapter.hasActiveNativeSession(ref), race === 'successor');
    assert.equal(f.connections, race === 'hook failure' ? 1 : 0);
  });
}
class Runner extends AdapterSessionHostRunner {
  protected inspect() { return (this.adapter as AgyAdapter).exportHostedState(ref); }
}
for (const scenario of ['timely', 'same tick', 'emit closing', 'runner stop', 'adapter close', 'ACK offset', 'ACK release fails', 'snapshot fails']) {
  test(`C2 full scoped port and Core barrier: ${scenario}`, { timeout: 5000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'c2-')), f = fixture(t, dir, 500);
    const registry = new SessionHostRegistry(dir), key = registry.reserveKeyForRef(tuple), instanceId = 'host';
    const metadata = { ...ref, sessionId: nativeSessionId, instanceId, pid: process.pid, ...processStamp(process.pid)!,
      unit: null, releaseDir: dir, protocolVersion: 1 as const, startedAt: new Date().toISOString(), keyId: '0'.repeat(64) };
    registry.upsertInstance(key, metadata, 'attached'); registry.close();
    const journal = new SessionHostJournal(dir, key), barrier = deferred<void>(), ack = deferred<void>();
    let state = idleRunnerState, seq = journal.beginInstance(instanceId), allowed = true;
    const context: RunnerContext = { getState: () => state, setState: value => { state = value; },
      emit(observation, options) {
        if (scenario === 'emit closing') throw new HostError('temporarily_unavailable', 'host is closing');
        state = options?.state ?? state;
        journal.recordUnackedEvent({ instanceId, seq: ++seq, observation, terminal: false }, state);
        return seq;
      }, bindNativeSession: () => tuple, reconcileOperation: () => assert.fail('unexpected v1 reconciliation') };
    const runner = new Runner(f.adapter, ref, { ledger: { journal, instanceId } });
    runner.start(context);
    t.mock.method(SessionHostLauncher.prototype, 'launch', async () => ({ key, metadata }));
    let releaseArgs: unknown;
    const ackFailure = scenario.startsWith('ACK');
    t.mock.method(SessionHostClient, 'connect', async () => ({
      hello: { instanceId, releaseDir: dir }, supportsQuery: true,
      async attach() {
        const live = runner.getRunnerState().data as { subscriptionId?: string };
        const subscriptionId = scenario === 'snapshot fails' && seq ? 'wrong' : live?.subscriptionId;
        if (ackFailure && seq) {
          const id = store.findSession(ref)!.sessionId;
          store.setConnectionGeneration(id, 7, 11); // Force the snapshot barrier to recompute its offset.
        }
        return { mode: 'snapshot', barrierSeq: seq, negotiatedCapabilities: ackFailure ? {} : { subscription_epoch: true }, subscriptionId };
      },
      async snapshot() { return { snapshotId: 'snapshot', barrierSeq: seq, ref: tuple, events: [], state }; },
      async ack() { barrier.resolve(); await ack.promise; },
      async command(operationId: string, kind: string, args: unknown, attachment: Uint8Array | null) {
        const digest = commandDigest(kind, args, attachment);
        if (kind === 'resume') {
          assert.equal(operationId, 'attach:resume');
          journal.prepareLateOperation({ operationId, kind, instanceId, businessDigest: digest, wireDigest: digest, rpcDeadlineMs: Date.now() + 1000 });
          journal.markLateOperationSubmitted(operationId);
        } else if (kind === 'control') releaseArgs = args;
        return { state: 'terminal', digest, receipt: await runner.execute({ operationId, kind, args, attachment }, context) };
      },
      async query(kind: string, args: unknown) { return { result: await runner.execute({ kind, args, operationId: 'query', attachment: null, readOnlyQuery: true }, context) }; },
      async detach() {}, close() {},
    }));
    const local = new AgyAdapter(new AgyAcpTransport(), f.adapter.catalog, hostId, serviceId, undefined, { idleReleaseMs: 0 });
    const hosted = createHostedBridgePort({ local, stateDir: dir, releaseDir: dir, runtimeDir: join(dir, 'run'), hostId, serviceId, bridgeEpoch: 1 });
    const runtime = await createIntegratedRuntime({ coreDb: join(dir, 'core'), channelDb: join(dir, 'channel'),
      artifactStatePath: join(dir, 'artifacts'), allowedProjectRoots: [dir], outputRoots: [dir], catalogSources: [],
      ownerOpenId: identity.subject, hostId, agy: { serviceId }, claudeServiceId: 'claude', codexServiceId: 'codex',
      claudeStateDir: dir, codexEndpoint: 'ws://localhost:1', allowedDestinations: ['fixture'], intervalMs: 1000 },
    { async send() { return 'message'; }, async update() {}, async sendFile() {} }, [hosted]);
    t.after(async () => { ack.resolve(); await runtime.close(); await runner.stop(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
    const { core, store } = runtime, scoped = runtime['providers'][0]!;
    const success = ['timely', 'same tick'].includes(scenario), uncertain = ['emit closing', 'runner stop', 'adapter close', 'ACK release fails'].includes(scenario);
    assert.throws(() => scoped.readHostedLateOperation!(ref, instanceId, 'attach:resume'), { code: 'unauthorized' });
    const pending = core.attachSession({ context: { operationId: 'attach', idempotencyKey: 'attach', targetId: 'attach',
      identity, expectedRevision: 0, controlGeneration: 0 }, payload: { ...ref, mode: 'interactive' } }, { stillAuthorized: async () => allowed });
    const settled = success ? pending : assert.rejects(pending, error => {
      const code = error instanceof StoreError ? error.detail.code : (error as { code: string }).code;
      return code === (uncertain ? 'outcome_unknown' : ackFailure ? 'unauthorized' : 'snapshot_required');
    });
    const load = await f.request();
    assert.equal(scoped.readHostedLateOperation!(ref, 'other', 'attach:resume'), undefined);
    if (scenario === 'timely') f.reply.resolve(result);
    else {
      load.expire();
      if (scenario === 'runner stop') await runner.stop();
      else if (scenario === 'adapter close') {
        f.hold = true; const closing = f.adapter.close();
        await setImmediate();
        assert.ok(f.adapter['abandonedLoads'].has(nativeSessionId));
        assert.equal(journal.getLateOperation('attach:resume')?.state, 'waiting_late_result');
        f.mode.resolve({}); await closing;
      }
      else load.late();
    }
    if (success || ackFailure) {
      await barrier.promise;
      const id = store.findSession(ref)!.sessionId;
      assert.ok(core.isPendingHostedVerification(id) && store.getHostedCursor(id));
      assert.equal(f.adapter.exportHostedState(ref).session?.capabilities.steer.status, 'unsupported');
      if (ackFailure) {
        assert.deepEqual(store.getHostedGenerationOffset(id), { connection: 5, control: 1 });
        allowed = false; f.failClose = scenario === 'ACK release fails';
      }
      ack.resolve();
    }
    await settled;
    assert.equal(scoped.readHostedLateOperation!(ref, instanceId, 'attach:resume')?.state, scenario === 'timely' ? 'submitted' : uncertain && !ackFailure ? 'waiting_late_result' : 'reconciled');
    assert.equal(f.adapter.hasActiveNativeSession(ref), success || scenario === 'ACK release fails');
    if (ackFailure || scenario === 'snapshot fails') assert.deepEqual(releaseArgs, {
      action: 'release', expectedControlGeneration: 1, expectedConnectionGeneration: 7,
    });
    if (scenario === 'ACK release fails') {
      const { sessionId, control } = store.findSession(ref)!;
      assert.equal(control.input, 'unavailable');
      assert.deepEqual(store.getRecoveryQuarantine(sessionId), { generation: 12, releaseConfirmed: false });
    }
  });
}
