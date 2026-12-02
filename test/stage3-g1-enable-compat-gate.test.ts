import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import type { Session } from '../src/unified/contracts.js';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { UnifiedRuntime } from '../src/unified/runtime.js';
import { SessionHostClient, type HostEvent } from '../src/unified/session-host/client.js';
import { runSessionHost } from '../src/unified/session-host/host-main.js';
import { AdapterSessionHostRunner } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { runtimePaths, sessionKey, stage3HostCapabilities } from '../src/unified/session-host/protocol.js';
import { hostPinId, SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, type SessionHostRunner } from '../src/unified/session-host/server.js';
import { UnifiedStore } from '../src/unified/store.js';

const legacyRelease = process.env.STAGE3_LEGACY_RELEASE;
const current = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const tuple = ['agy', 'g1', 'g1-service', 'native'] as const;
const [provider, hostId, serviceId, nativeSessionId] = tuple;
const ref = { provider, hostId, serviceId, nativeSessionId };
const key = sessionKey(tuple);
const identity = { source: 'feishu', subject: 'owner' };
const run = promisify(execFile);

function versionedModule(release: string, module: string) {
  return pathToFileURL(join(release, 'dist/src/unified', module + '.js')).href;
}

async function until(predicate: () => boolean, description: string) {
  const deadline = performance.now() + 6000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, description);
    await sleep(20);
  }
}

function sandbox(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'g1-'));
  const runtimeDir = join(stateDir, 'run'), core = join(stateDir, 'core.sqlite');
  const registry = new SessionHostRegistry(stateDir);
  const journalPath = join(stateDir, 'session-host', key, 'journal.sqlite');
  assert.equal(registry.reserveKeyForRef(tuple), key);
  new UnifiedStore(core).close();
  const gate = async (status: number, ...args: string[]) => {
    const { stderr, code } = await run('python3', ['scripts/deploy-production.py', '--check-active-only',
      '--core-db', core, '--host-registry', registry.path, '--runtime-dir', runtimeDir, ...args],
    { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, timeout: 5000 })
      .then(result => ({ ...result, code: 0 }), (error: { code: number; stderr: string }) => error);
    assert.equal(code, status, stderr);
    return stderr;
  };
  const children: ReturnType<typeof spawn>[] = [];
  const start = async (releaseDir: string, cold = false, sealedDir = releaseDir) => {
    registry.pinRelease(hostPinId(key, sealedDir), key, sealedDir, 'session-host');
    const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), '--g1-host',
      releaseDir, stateDir, runtimeDir, sealedDir, String(cold)], {
      detached: true, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'test' },
    });
    children.push(child);
    const exit = once(child, 'exit');
    await until(() => {
      assert.equal(child.exitCode, null, 'session host exited before readiness');
      return existsSync(runtimePaths(runtimeDir, key).metadata);
    }, 'session host did not publish readiness');
    return { pid: child.pid!, exit };
  };
  t.after(async () => {
    try {
      for (const child of children) {
        if (!child.pid || !processGroup(child.pid).length) continue;
        const exit = child.exitCode === null && child.signalCode === null ? once(child, 'exit') : undefined;
        process.kill(-child.pid, 'SIGKILL');
        await exit;
      }
    } finally {
      registry.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  return { stateDir, runtimeDir, core, registry, journalPath, gate, start };
}

function adapter(project: string, onLoad?: () => void, close?: () => Promise<void>): PlatformPort {
  const available = { status: 'available' } as const;
  let generation = 0;
  let emit: ((observation: PlatformObservation) => void) | undefined;
  const session = (): Session => ({
    sessionId: nativeSessionId, native: ref, project, title: 'G1', revision: 0, status: generation ? 'idle' : 'read_only',
    control: { generation, serviceId, owner: generation ? serviceId : null, operationId: null,
      input: generation ? 'available' : 'unavailable', reason: null },
    capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
      steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
  });
  const unsupported = async (): Promise<never> => { throw new Error('unsupported fixture call'); };
  return {
    provider, async list() { return { items: [session()], nextCursor: null }; },
    async read() { return { session: session(), messages: [], interactions: [], ...(generation ? { connectionGeneration: generation } : {}) }; },
    onObservation(listener) { emit = listener; return () => { emit = undefined; }; },
    hasActiveNativeSession: () => generation > 0,
    async resume() {
      onLoad?.();
      generation++;
      emit?.({ type: 'connection', ref, connectionGeneration: generation });
      emit?.({ type: 'session', ref, session: session() });
      return { status: 'submitted', nativeReference: nativeSessionId, connectionGeneration: generation };
    },
    ...(close ? { close } : {}),
    input: unsupported, create: unsupported, interrupt: unsupported, respond: unsupported,
    updateSettings: unsupported, control: unsupported, readArtifact: unsupported,
    async listModels() { return []; }, async listArtifacts() { return []; },
  };
}

function runner(cold: boolean, stateDir: string): SessionHostRunner {
  if (!cold) {
    return {
      capabilities: { steer: 'unsupported' },
      start(ctx) { ctx.setState({ ...idleRunnerState, data: { subscriptionId: 'subscription' } }); },
      execute(command, ctx) {
        if (command.operationId === 'dirty') throw new Error('simulated lost provider reply');
        if (command.kind === 'read') return ctx.getState().data;
        ctx.emit({ id: command.operationId, args: command.args });
        return { value: command.args };
      },
    };
  }
  const launchLog = join(stateDir, 'launch.log');
  appendFileSync(launchLog, 'host\n');
  let peer: ReturnType<typeof spawn> | undefined, exited: Promise<unknown[]> | undefined;
  const local = adapter(stateDir, () => {
    assert.equal(peer, undefined);
    appendFileSync(launchLog, 'provider\n');
    peer = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const mcp = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'inherit', 'inherit'] });
      process.stdin.resume();
      process.stdin.on('end', () => mcp.stdin.end());
    `], { stdio: ['pipe', 'ignore', 'inherit'] });
    exited = once(peer, 'exit');
  }, async () => {
    peer?.stdin!.end();
    if (exited) assert.deepEqual(await exited, [0, null]);
  });
  return new class extends AdapterSessionHostRunner { protected inspect() { return {}; } }(local, ref);
}

function processGroup(pgid: number) {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
    let stat: string;
    try { stat = readFileSync(join('/proc', pid, 'stat'), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(group) === pgid && state !== 'Z' ? [Number(pid)] : [];
  });
}

if (process.argv[2] === '--g1-host') {
  const [release, stateDir, runtimeDir, releaseDir, cold] = process.argv.slice(3) as [string, string, string, string, string];
  const host = release === current ? runSessionHost : (await import(versionedModule(release, 'session-host/host-main'))).runSessionHost as typeof runSessionHost;
  await host({ provider, key, stateDir, runtimeDir, releaseDir }, () => runner(cold === 'true', stateDir));
} else {
  for (const oldHost of [true, false]) {
    test(`real v1 UDS handoff on ${oldHost ? 'sealed legacy' : 'current'} host`, { skip: !legacyRelease, timeout: 15000 }, async t => {
      assert.ok(legacyRelease);
      const { SessionHostClient: LegacyClient } = await import(versionedModule(legacyRelease, 'session-host/client')) as
        typeof import('../src/unified/session-host/client.js');
      const f = sandbox(t);
      await f.start(oldHost ? legacyRelease : current);
      let cursor: { instanceId: string; seq: number } | null = null;
      const clients = oldHost ? [LegacyClient, SessionHostClient, LegacyClient] : [SessionHostClient, LegacyClient, SessionHostClient];
      for (const [n, Client] of clients.entries()) {
        const oldClient = Client === LegacyClient;
        const events: HostEvent[] = [];
        const client: SessionHostClient = await Client.connect({ runtimeDir: f.runtimeDir, key, clientId: 'bridge',
          bridgeEpoch: f.registry.allocateBridgeEpoch(), expectedRef: tuple, cursor, onEvent: event => events.push(event) });
        try {
          assert.equal(client.hello.version, 1);
          const attached = await (oldClient ? client.attach() : client.attach(stage3HostCapabilities));
          assert.equal(attached.mode, n === 0 ? 'snapshot' : 'replay');
          if (!oldClient) {
            assert.deepEqual(attached.negotiatedCapabilities, oldHost ? { query: true } : stage3HostCapabilities);
            assert.equal(attached.subscriptionId, oldHost ? undefined : 'subscription');
          } else assert.equal(attached.subscriptionId, undefined);
          if (!n) assert.deepEqual((await client.snapshot()).state.data, { subscriptionId: 'subscription' });
          else await until(() => events.length === 1, 'unacknowledged event did not replay');
          assert.equal(await client.ack(attached.barrierSeq), attached.barrierSeq);
          const kind = 'input', id = `write-${n}`, args = { value: n };
          assert.equal((await client.command(id, kind, args)).state, 'terminal');
          const receipt = await client.receipt(id);
          assert.equal(receipt.state, 'terminal');
          assert.deepEqual(receipt.receipt, { value: args });
          await until(() => events.length === (n ? 2 : 1), 'missing live event');
          assert.deepEqual(events.at(-1)?.observation, { id, args });
          if (n) assert.equal((await client.receipt(`write-${n - 1}`)).state, 'terminal');
          assert.deepEqual(await client.query('read', {}), { result: { subscriptionId: 'subscription' } });
          cursor = { instanceId: client.hello.instanceId, seq: attached.barrierSeq };
          const late = SessionHostJournal.readLateOperationReadOnly(f.stateDir, key, id);
          assert.equal(late?.state, !oldHost && !oldClient ? 'confirmed' : undefined);
          await client.detach();
        } finally { client.close(); }
      }
      t.diagnostic(oldHost ? 'old x old → new x old → old x old' : 'new x new → old x new → new x new');
    });
  }

  test('sealed and current disk readers preserve an interrupted submission across restart', { skip: !legacyRelease }, async t => {
    assert.ok(legacyRelease);
    const f = sandbox(t);
    const legacy = await import(versionedModule(legacyRelease, 'session-host/journal')) as typeof import('../src/unified/session-host/journal.js');
    const old = new legacy.SessionHostJournal(f.stateDir, key);
    const journal = new SessionHostJournal(f.stateDir, key);
    try {
      old.beginInstance('legacy');
      const digest = 'a'.repeat(64);
      old.prepareOperation('unfinished', digest, 'input');
      old.markOperationSubmitted('unfinished');
      journal.beginInstance('current');
      assert.equal(old.getOperation('unfinished')?.state, 'unknown');
      journal.prepareLateOperation({ operationId: 'late', kind: 'input', instanceId: 'current',
        businessDigest: digest, wireDigest: digest, rpcDeadlineMs: Date.now() + 60000 });
      journal.markLateOperationSubmitted('late');
      journal.beginInstance('replacement');
      const late = journal.getLateOperation('late');
      assert.equal(late?.state, 'waiting_late_result');
      assert.equal(old.getOperation('late')?.state, 'unknown');
      const rollback = ['--target-release', legacyRelease];
      assert.match(await f.gate(2, '--force', ...rollback), /target release lacks late_result/);
      assert.ok(late);
      journal.reconcileLateOperation({ ...late, state: 'reconciled', v1Receipt: { done: true }, evidence: { done: true } });
      assert.deepEqual(old.getOperation('late')?.receipt, { done: true });
      await f.gate(0, ...rollback);
      using core = new DatabaseSync(f.core), db = new DatabaseSync(f.journalPath);
      assert.equal(core.prepare('PRAGMA user_version').get()?.user_version, 2);
      assert.equal(db.prepare('PRAGMA table_info(operations)').all().length, 7);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { old.close(); journal.close(); }
  });

  test('dirty WAL and unfinished retirement block rollback to the sealed release', { skip: !legacyRelease, timeout: 15000 }, async t => {
    assert.ok(legacyRelease);
    const f = sandbox(t);
    const manifest = { stage3Capabilities: Object.keys(stage3HostCapabilities).filter(cap => cap !== 'query') };
    const manifestPath = join(f.stateDir, 'generation.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const { session } = await adapter(f.stateDir).read(ref);
    using core = new DatabaseSync(f.core);
    core.prepare('INSERT INTO sessions(id,value,revision,control_generation) VALUES (?,?,0,0)')
      .run(session.sessionId, JSON.stringify(session));
    const host = await f.start(current, false, f.stateDir);
    const client = await SessionHostClient.connect({ runtimeDir: f.runtimeDir, key, clientId: 'bridge',
      bridgeEpoch: f.registry.allocateBridgeEpoch(), expectedRef: tuple });
    t.after(() => client.close());
    await client.attach(stage3HostCapabilities);
    await client.snapshot();
    const rollback = ['--target-release', legacyRelease];
    await assert.rejects(client.command('dirty', 'input', {}), { code: 'outcome_unknown' });
    assert.equal((await client.receipt('dirty')).state, 'unknown');
    assert.match(await f.gate(2), /needs reconciliation/);
    assert.match(await f.gate(2, '--force', ...rollback), /target release lacks late_result/);
    writeFileSync(manifestPath, '{}');
    assert.match(await f.gate(2, '--seamless'), /live session host lacks late_result/);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await f.gate(0, '--seamless');
    assert.ok(existsSync(f.journalPath + '-wal'));
    const legacy = await import(versionedModule(legacyRelease, 'session-host/journal')) as typeof import('../src/unified/session-host/journal.js');
    const journal = new SessionHostJournal(f.stateDir, key);
    const old = new legacy.SessionHostJournal(f.stateDir, key);
    try {
      const pending = journal.getLateOperation('dirty');
      assert.equal(pending?.state, 'waiting_late_result');
      assert.deepEqual(old.getOperation('dirty'), journal.getOperation('dirty'));
      old.prepareOperation('legacy-write', 'a'.repeat(64), 'input');
      assert.equal(journal.getOperation('legacy-write')?.state, 'prepared');
      old.markOperationSubmitted('legacy-write');
      old.markOperationTerminal('legacy-write', { preserved: true });
      assert.ok(pending);
      journal.reconcileLateOperation({ ...pending, state: 'reconciled', v1Receipt: { done: true }, evidence: { done: true } });
      assert.equal(old.getOperation('dirty')?.state, 'terminal');
      await client.command('last', 'echo', {});
      await until(() => client.cursor!.seq > 0, 'missing final cursor');
      assert.equal((await client.shutdown('retire')).outcome, 'draining');
      assert.equal(journal.getLatestRetirement()?.state, 'barrier_ready');
      assert.match(await f.gate(2, '--seamless'), /retirement must be closed/);
      assert.match(await f.gate(2, '--force', ...rollback), /target release lacks clean_retirement/);
      await client.ack(client.cursor!.seq);
      assert.deepEqual(await host.exit, [0, null]);
      await f.gate(0, ...rollback);
      assert.equal(journal.getLatestRetirement()?.state, 'cold');
      assert.deepEqual(old.getOperation('legacy-write')?.receipt, { preserved: true });
    } finally { old.close(); journal.close(); }
    const { UnifiedStore: LegacyStore } = await import(versionedModule(legacyRelease, 'store')) as typeof import('../src/unified/store.js');
    const legacyCore = new LegacyStore(f.core);
    try { assert.deepEqual(legacyCore.getSession(session.sessionId).native, ref); } finally { legacyCore.close(); }
    await f.start(legacyRelease);
    const { SessionHostClient: LegacyClient } = await import(versionedModule(legacyRelease, 'session-host/client')) as
      typeof import('../src/unified/session-host/client.js');
    const rolledBack = await LegacyClient.connect({ runtimeDir: f.runtimeDir, key, clientId: 'rollback',
      bridgeEpoch: f.registry.allocateBridgeEpoch(), expectedRef: tuple });
    try {
      await rolledBack.attach();
      const snapshot = await rolledBack.snapshot();
      await rolledBack.ack(snapshot.barrierSeq);
      assert.equal((await rolledBack.receipt('dirty')).state, 'terminal');
      assert.equal((await rolledBack.command('rollback-write', 'input', {})).state, 'terminal');
      await rolledBack.detach();
    } finally { rolledBack.close(); }
    using journalDb = new DatabaseSync(f.journalPath);
    assert.equal(core.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.equal(journalDb.prepare('PRAGMA table_info(operations)').all().length, 7);
    for (const db of [core, journalDb]) {
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
    t.diagnostic('dirty late result and retirement each block rollback; old journal and Core reopen after settlement');
  });

  test('one cleanly retired session has zero processes throughout reads and polling', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
    const f = sandbox(t);
    const host = await f.start(current, true);
    const port = createHostedBridgePort({ stateDir: f.stateDir, releaseDir: current, runtimeDir: f.runtimeDir, hostId, serviceId,
      bridgeEpoch: f.registry.allocateBridgeEpoch(), local: adapter(f.stateDir), detachedOnly: true, allowDetachedFallback: true });
    let cards = 0;
    const runtime = new UnifiedRuntime({ coreDb: f.core, channelDb: join(f.stateDir, 'channel.sqlite'), claudeStateDir: f.stateDir,
      hostId, claudeServiceId: 'claude', codexServiceId: 'codex', codexEndpoint: 'codex-proxy://default',
      ownerOpenId: identity.subject, allowedDestinations: ['chat'], intervalMs: 100, sessionHost: { enabled: true },
      autoResumeOnRestart: true, autoTakeControlOnInput: true, approvalPolicy: { enabled: false },
    }, { async send() { return String(++cards); }, async update() {}, async sendFile() {} }, [port]);
    try {
      await runtime.channel.handle({ eventId: 'attach', identity, destination: 'chat' }, { action: 'attach', mode: 'interactive', ...ref });
      const operation = runtime.channel.operationForEvent('attach');
      assert.ok(operation);
      await runtime.channel.advanceOperation(operation.operationId);
      assert.equal(runtime.channel.accessMode('chat'), 'interactive');
      const id = runtime.store.listSessions()[0]!.sessionId;
      assert.ok(runtime.store.getActiveHostedSubscriptionEpoch(id));
      await until(() => processGroup(host.pid).length === 3, 'host and both provider fixture processes must be live');
      const before = f.registry.getInstanceByKey(key)!;
      assert.ok(f.registry.markInstanceState(key, 'draining', before.instanceId));
      assert.deepEqual(await host.exit, [0, null]);
      const ticks = t.mock.method(runtime.core, 'reconcileHostedRetirements', runtime.core.reconcileHostedRetirements);
      runtime.startPolling();
      await until(() => runtime.store.getHostedRetirement(id)?.state === 'cold', 'Core did not verify the retirement');
      for (let i = 0; i < 8; i++) {
        assert.deepEqual(processGroup(host.pid), []);
        assert.equal((await runtime.core.getSession(id)).control.reason, 'session host retired cleanly');
        await runtime.core.getSnapshot(id);
        await runtime.core.refreshReadOnlySession(id);
        await sleep(55);
      }
      await until(() => ticks.mock.callCount() >= 3, 'retirement polling did not run three times');
      assert.deepEqual(processGroup(host.pid), []);
      assert.equal(f.registry.getInstanceByKey(key)?.instanceId, before.instanceId);
      assert.deepEqual(f.registry.listActiveInstances(), []);
      assert.equal(readFileSync(join(f.stateDir, 'launch.log'), 'utf8'), 'host\nprovider\n');
      t.diagnostic(`eligible sessions=1; live process-group members=3; cold members=0; reads=8; poll ticks=${ticks.mock.callCount()}`);
    } finally { await runtime.close(); }
  });
}
