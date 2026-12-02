import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { PlatformPort } from '../src/unified/adapter.js';
import type { NativeSessionRef, SessionSnapshot } from '../src/unified/contracts.js';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { AdapterSessionHostRunner } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { processStamp } from '../src/unified/session-host/launcher.js';
import { HostError, hostCapabilities, nonce, privateDirectory, runtimePaths, sessionKey, writePrivateAtomic } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, SessionHostServer, type RunnerContext, type RunnerState, type SessionHostRunner,
  type SessionHostServerOptions } from '../src/unified/session-host/server.js';

const ref = ['agy', 'bridge', 'service', 'native'] as const;
const key = sessionKey(ref);
const clean = { ...hostCapabilities, clean_retirement: true };
const digest = 'a'.repeat(64);

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'condition timed out');
    await sleep(10);
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'fsh-b1-'));
  const runtimeDir = privateDirectory(join(root, 'run'), true);
  const journal = new SessionHostJournal(root, key);
  const secret = nonce();
  writePrivateAtomic(runtimePaths(runtimeDir, key).secret, secret);
  const hosts: SessionHostServer[] = [], clients: SessionHostClient[] = [];
  let epoch = 0;
  t.after(async () => {
    for (const client of clients) client.close();
    for (const host of hosts) await host.close();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const boot = async (options: Partial<SessionHostServerOptions> & { legacy?: boolean } = {}, customRunner?: SessionHostRunner) => {
    const { legacy, ...settings } = options;
    let context!: RunnerContext;
    const states: string[] = [];
    const instanceId = 'instance-' + (hosts.length + 1);
    const server = new SessionHostServer({ runtimeDir, key, ref, releaseDir: root, instanceId,
      secret: Buffer.from(secret, 'hex'), journal, ...(legacy ? {} : { capabilities: clean }),
      heartbeatMs: 1000, onState: state => states.push(state),
      runner: customRunner ?? { capabilities: { steer: 'unsupported' }, execute: cmd => ({ kind: cmd.kind }),
        start: ctx => { context = ctx; } }, ...settings });
    hosts.push(server);
    await server.listen();
    const connect = async (capabilities = clean) => {
      const client = await SessionHostClient.connect({ runtimeDir, key, clientId: 'bridge', bridgeEpoch: ++epoch,
        expectedRef: ref, capabilities, requestTimeoutMs: 5000 });
      clients.push(client);
      await client.attach();
      await client.snapshot();
      return client;
    };
    return { server, context, connect, states, instanceId };
  };
  return { root, runtimeDir, journal, secret, boot };
}

const stateBlockers = [
  ['active turn', { activeTurn: true }], ['pending interaction', { pendingInteraction: {} }],
  ['pending wakeup', { pendingWakeup: true }], ['pending subagent', { pendingSubagent: true }],
  ['residual running', { residual: 'running' }], ['residual unknown', { residual: 'unknown' }],
] satisfies Array<[string, Partial<RunnerState>]>;

test('each retirement safety blocker independently returns busy over UDS', async t => {
  const { journal, boot } = fixture(t);
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  let context!: RunnerContext;
  const { connect, instanceId } = await boot({}, {
    capabilities: { steer: 'unsupported' },
    start: ctx => { context = ctx; },
    async execute() { entered(); await hold; return {}; },
  });
  const client = await connect();
  const running = client.command('running', 'work', {});
  await started;
  try {
    assert.deepEqual(await client.shutdown('retire'), { outcome: 'busy', reason: 'in-flight command' });
  } finally { finish(); await running; }
  for (const [reason, state] of stateBlockers) {
    context.setState({ ...idleRunnerState, ...state });
    assert.deepEqual(await client.shutdown('retire'), { outcome: 'busy', reason });
  }
  context.setState(idleRunnerState);
  journal.prepareLateOperation({ operationId: 'late', kind: 'input', instanceId, businessDigest: digest,
    wireDigest: digest, rpcDeadlineMs: Date.now() + 60_000 });
  journal.markLateOperationSubmitted('late');
  journal.markLateOperationWaiting('late');
  assert.equal(journal.getLateOperation('late')?.state, 'waiting_late_result');
  assert.deepEqual(await client.shutdown('retire'), { outcome: 'busy', reason: 'unknown operation outcome' });
  journal.reconcileLateOperation({ operationId: 'late', businessDigest: digest, instanceId, state: 'reconciled',
    evidence: {}, v1Receipt: {} });
  const seq = context.emit({ type: 'terminal' }, { terminal: true });
  await waitFor(() => client.cursor?.seq === seq);
  assert.deepEqual(await client.shutdown('retire'), { outcome: 'busy', reason: 'unacked terminal state' });
  assert.equal(journal.getLatestRetirement(), undefined);
  await client.ack(seq);
  assert.deepEqual(await client.shutdown('retire', { retireId: 'immediate' }),
    { outcome: 'closed', retireId: 'immediate', finalSeq: seq, subscriptionId: null });
});

test('periodic query and ping leave lastWork unchanged and the idle host closes cleanly', { timeout: 6000 }, async t => {
  const { journal, boot } = fixture(t);
  const { server, connect } = await boot({ idleTimeoutMs: 350, heartbeatMs: 40 });
  const client = await connect();
  const lastWork = server['lastWork'];
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await client.query('listModels', {}), { result: { kind: 'listModels' } });
    await client.ping();
    assert.equal(server['lastWork'], lastWork);
    await sleep(20);
  }
  await server.closed;
  assert.equal(journal.getLatestRetirement()?.state, 'cold');
});

test('shutdown creates a final barrier, serves reads, and closes only after the final ACK', async t => {
  const { root, journal, boot } = fixture(t);
  const { context, connect, server, states } = await boot();
  context.setState({ ...idleRunnerState, data: { subscriptionId: 'subscription' } });
  context.emit({ type: 'first' });
  const finalSeq = context.emit({ type: 'last' });
  const client = await connect();
  assert.deepEqual(await client.shutdown('retire', { retireId: 'barrier' }),
    { outcome: 'draining', retireId: 'barrier', finalSeq, subscriptionId: 'subscription' });
  assert.equal(SessionHostJournal.readLatestRetirementReadOnly(root, key)?.state, 'barrier_ready');
  assert.equal(states.at(-1), 'attached');
  await assert.rejects(client.command('blocked', 'work', {}), { code: 'temporarily_unavailable', message: 'host is draining' });
  assert.deepEqual(await client.receipt('blocked'), { state: 'absent' });
  assert.deepEqual(await client.query('listModels', {}), { result: { kind: 'listModels' } });
  await client.ping();
  assert.equal(await client.ack(finalSeq - 1), finalSeq - 1);
  assert.equal(journal.getLatestRetirement()?.state, 'barrier_ready');
  assert.equal(await client.ack(finalSeq), finalSeq);
  await server.closed;
  assert.equal(SessionHostJournal.readLatestRetirementReadOnly(root, key)?.state, 'cold');
  assert.equal(journal.hasUnackedEvents(), false);
});

for (const change of ['publish', 'blocker', 'timeout', 'detach', 'takeover'] as const) {
  test(`barrier aborts after ${change} and new commands are accepted`, async t => {
    const { journal, boot } = fixture(t);
    const { context, connect, states } = await boot(change === 'timeout' ? { retirementBarrierTimeoutMs: 100 } : {});
    context.emit({ type: 'unacked' });
    let client = await connect();
    assert.equal((await client.shutdown('retire')).outcome, 'draining');
    if (change === 'publish') context.emit({ type: 'new event' }, { durable: false });
    if (change === 'blocker') context.setState({ ...idleRunnerState, pendingWakeup: true });
    if (change === 'detach' || change === 'takeover') {
      if (change === 'detach') {
        await client.detach();
        assert.equal(states.at(-1), 'detached');
      }
      client = await connect();
    }
    if (change === 'timeout') await waitFor(() => journal.getLatestRetirement() === undefined);
    assert.equal(journal.getLatestRetirement(), undefined);
    assert.equal(states.at(-1), 'attached');
    assert.equal((await client.command('accepted', 'work', {})).state, 'terminal');
  });
}

test('aborted clean retirement keeps the registered host attached and serving commands', { timeout: 6000 }, async t => {
  const { root, journal, boot } = fixture(t);
  const registry = new SessionHostRegistry(root);
  t.after(() => registry.close());
  const hostKey = registry.reserveKeyForRef(ref);
  const instanceId = 'registry-barrier';
  const stamp = processStamp(process.pid);
  assert.ok(stamp);
  registry.upsertInstance(hostKey, { ...stamp, provider: ref[0], hostId: ref[1], serviceId: ref[2],
    sessionId: ref[3], instanceId, pid: process.pid, protocolVersion: 1, unit: null,
    releaseDir: root, startedAt: new Date().toISOString(), keyId: digest }, 'ready');
  const isReleaseRetired = () => registry.getInstanceByKey(hostKey)?.state === 'draining';
  const { context, connect } = await boot({
    instanceId, heartbeatMs: 50, idleTimeoutMs: 10_000, isReleaseRetired,
    onState: state => { registry.markInstanceState(hostKey, state, instanceId); },
  });
  context.emit({ type: 'unacked' });
  const client = await connect();
  assert.equal((await client.shutdown('retire')).outcome, 'draining');
  assert.equal(journal.getLatestRetirement()?.state, 'barrier_ready');
  const seq = context.emit({ type: 'abort barrier' });
  await waitFor(() => client.cursor?.seq === seq);
  await client.ack(seq);
  const deadline = performance.now() + 1600;
  while (performance.now() < deadline) {
    await client.ping();
    await sleep(25);
  }
  assert.equal(registry.getInstanceByKey(hostKey)?.state, 'attached');
  assert.equal(isReleaseRetired(), false);
  assert.equal(journal.getLatestRetirement(), undefined);
  assert.equal((await client.command('after-abort', 'work', {})).state, 'terminal');
});

test('automatic release retirement waits for snapshot delivery and ACK', { timeout: 6000 }, async t => {
  const { journal, boot } = fixture(t);
  const { context, server, connect, states } = await boot();
  const seq = context.emit({ type: 'unacked' });
  server.markReleaseRetired();
  await server['serial'];
  assert.equal(journal.getLatestRetirement(), undefined);
  const client = await connect();
  server.markReleaseRetired();
  await waitFor(() => journal.getLatestRetirement()?.state === 'barrier_ready');
  assert.equal(states.at(-1), 'attached');
  assert.equal(await client.ack(seq), seq);
  await server.closed;
  assert.equal(journal.getLatestRetirement()?.state, 'cold');
});

class RestartRunner extends AdapterSessionHostRunner {
  protected inspect() { return {}; }
}

for (const cleanExit of [true, false]) {
  test(`restart after ${cleanExit ? 'clean retirement' : 'SIGKILL'} restores history with the correct status`, async t => {
    const { root, runtimeDir, journal, secret, boot } = fixture(t);
    const native: NativeSessionRef = { provider: ref[0], hostId: ref[1], serviceId: ref[2], nativeSessionId: ref[3] };
    const data = {
      session: { native, sessionId: 'native', project: '/work', title: 'History', status: 'idle', revision: 1,
        capabilities: { steer: { status: 'unsupported', reason: 'provider' } } as SessionSnapshot['session']['capabilities'],
        control: { serviceId: 'service', owner: 'bridge', input: 'available', generation: 1, operationId: null, reason: null } },
      turns: [{ turnId: 'turn', sessionId: 'native', status: 'queued', inputId: null, startedAt: null,
        endedAt: null, model: null, outputIds: ['message'] }],
      messages: [{ messageId: 'message', sessionId: 'native', turnId: 'turn', role: 'assistant', blocks: [],
        sequence: 1, revision: 1, final: true, source: 'provider' }],
      interactions: [{ interactionId: 'question', sessionId: 'native', turnId: 'turn', nativeRequestId: 'request',
        connectionGeneration: 1, revision: 1, status: 'resolved', expiresAt: null, toolInputDigest: null, nativeResult: null,
        kind: 'question', prompt: 'Continue?', choices: [], multiple: false, allowFreeText: true }],
    } satisfies SessionSnapshot;
    const snapshot = { ...idleRunnerState, data: { ...data, connectionGeneration: 1, controlGeneration: 1 } };
    if (cleanExit) {
      const host = await boot();
      host.context.setState(snapshot);
      const seq = host.context.emit({ type: 'unacked' });
      const client = await host.connect();
      assert.equal((await client.shutdown('retire')).outcome, 'draining');
      await client.ack(seq);
      await host.server.closed;
    } else {
      const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
        import { SessionHostJournal } from './dist/src/unified/session-host/journal.js';
        import { SessionHostServer } from './dist/src/unified/session-host/server.js';
        const [root, runtimeDir, key, ref, secret, snapshot] = JSON.parse(process.argv[1]);
        const journal = new SessionHostJournal(root, key);
        const server = new SessionHostServer({ runtimeDir, key, ref, instanceId: 'crashed', releaseDir: root,
          secret: Buffer.from(secret, 'hex'), journal, runner: { capabilities: { steer: 'unsupported' },
            start: ctx => ctx.setState(snapshot), execute: () => ({}) } });
        await server.listen();
        process.send('listening');
        await server.closed;
      `, JSON.stringify([root, runtimeDir, key, ref, secret, { ...snapshot, activeTurn: true }])],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const exited = once(child, 'exit');
      try {
        assert.deepEqual(await Promise.race([once(child, 'message'), exited]), ['listening', undefined]);
      } finally { child.kill('SIGKILL'); }
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      unlinkSync(runtimePaths(runtimeDir, key).socket);
    }
    const adapter = { provider: 'agy', onObservation: () => () => {}, close: async () => {} } as unknown as PlatformPort;
    const runner = new RestartRunner(adapter, native);
    await boot({}, runner);
    assert.equal(journal.wasPreviousInstanceCleanlyRetired(), cleanExit);
    assert.equal(journal.getLatestRetirement()?.state, cleanExit ? 'cold' : undefined);
    const projected = journal.getState('snapshot') as RunnerState;
    const history = projected.data as Required<SessionSnapshot>;
    assert.deepEqual(history.session.control, { ...data.session.control, owner: null, input: 'unavailable',
      reason: cleanExit ? 'session host retired cleanly' : 'provider host exited' });
    assert.equal(history.session.status, 'read_only');
    assert.deepEqual(history.turns, cleanExit ? data.turns :
      [{ ...data.turns[0], status: 'failed', endedAt: history.turns[0]?.endedAt }]);
    assert.deepEqual(history.messages, data.messages);
    assert.deepEqual(history.interactions, data.interactions);
    assert.equal(projected.residual, cleanExit ? 'none' : 'unknown');
    assert.equal(runner['lostWork'], !cleanExit);
  });
}

test('G0 scans the new side table and accepts settled or deleted records', async t => {
  const { root, journal } = fixture(t);
  const instanceId = 'first-instance';
  journal.beginInstance(instanceId);
  const scan = async () => JSON.parse((await promisify(execFile)('python3', ['-c', [
    'from pathlib import Path',
    'import json, runpy, sys',
    "scan = runpy.run_path('scripts/deploy-production.py')['scan_stage3_records']",
    "print(json.dumps([row[-1]['state'] for row in scan(Path(sys.argv[1]) / 'core.sqlite')]))",
  ].join('\n'), root], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).stdout);
  journal.beginRetirement({ retireId: 'first', instanceId, finalSeq: 0, reason: 'idle' });
  assert.deepEqual(await scan(), ['draining']);
  assert.equal(journal.markRetirementBarrierReady('first', instanceId, 0), true);
  assert.deepEqual(await scan(), ['barrier_ready']);
  assert.equal(journal.markRetirementCold('first', instanceId, 1), false);
  assert.equal(journal.markRetirementCold('first', 'other', 0), false);
  assert.equal(journal.markRetirementCold('first', instanceId, 0), true);
  journal.abortRetirement('first', instanceId);
  assert.deepEqual(await scan(), []);
  journal.beginRetirement({ retireId: 'abort', instanceId, finalSeq: 1, reason: 'idle' });
  journal.abortRetirement('abort', instanceId);
  assert.equal(journal.getLatestRetirement()?.retireId, 'first');
  assert.deepEqual(await scan(), []);
  using db = new DatabaseSync(journal.path);
  assert.deepEqual(hostCapabilities, { query: true, subscription_epoch: true });
  assert.equal(db.prepare('PRAGMA table_info(operations)').all().length, 7);
  assert.throws(() => db.exec("UPDATE host_retirements SET state='aborted'"), /CHECK constraint failed/);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  journal.beginRetirement({ retireId: 'interrupted', instanceId, finalSeq: 1, reason: 'idle' });
  assert.equal(journal.markRetirementBarrierReady('interrupted', instanceId, 1), true);
  journal.beginInstance('replacement');
  assert.equal(journal.wasPreviousInstanceCleanlyRetired(), false);
  assert.equal(journal.getLatestRetirement()?.retireId, 'first');
  assert.deepEqual(await scan(), []);
});

for (const capableServer of [true, false]) {
  test(`v1 shutdown when only the ${capableServer ? 'host' : 'client'} opts in`, async t => {
    const { boot, journal } = fixture(t);
    const { context, connect, server } = await boot({ legacy: !capableServer });
    context.emit({ type: 'unacked' });
    const client = await connect(capableServer ? { ...hostCapabilities, clean_retirement: false } : clean);
    assert.deepEqual(await client.shutdown('retire', { retireId: 'ignored' }), { outcome: 'closed' });
    await server.closed;
    assert.equal(journal.getLatestRetirement(), undefined);
    assert.equal(journal.hasUnackedEvents(), true);
  });
}
