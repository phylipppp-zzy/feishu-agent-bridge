import assert from 'node:assert/strict';
import cp, { spawnSync } from 'node:child_process';
import fs, {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createHostedBridgePort } from '../src/unified/hosted-restore.js';
import { HostedPlatformPort } from '../src/unified/session-host/hosted-port.js';
import {
  GC_QUERY_KINDS, OFFLINE_QUERY_RETIREMENT_SOURCE, queryPageSql, reconcileStaleUnknownQuery, SessionHostJournal,
} from '../src/unified/session-host/journal.js';
import { runJournalMaintenance } from '../src/unified/session-host/journal-maintenance.js';
import { acquireFileLock } from '../src/unified/session-host/launcher.js';
import { runtimePaths } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { idleRunnerState, queryKinds } from '../src/unified/session-host/server.js';
import { UnifiedStore } from '../src/unified/store.js';
import { isProviderRejection } from '../src/unified/errors.js';
import type { Session } from '../src/unified/contracts.js';
import type { PlatformPort } from '../src/unified/adapter.js';
const old = new Date(Date.now() - 7 * 3_600_000).toISOString();
const digest = 'a'.repeat(64);
const ref = { provider: 'agy', hostId: 'host', serviceId: 'service', nativeSessionId: 'native' } as const;
// Isolate the systemd probe. SQLite, flock and the CLI still run normally.
function absentUnit(_file: string, _args: string[], options: { env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string, stderr: string) => void) {
  if (options.env.XDG_RUNTIME_DIR !== '/run/user/' + process.getuid!()) throw new Error('wrong systemd runtime directory');
  queueMicrotask(() => callback(null, 'LoadState=not-found', ''));
}
function fixture(t: TestContext, provider: 'agy' | 'claude' = 'agy') {
  t.mock.method(cp, 'execFile', absentUnit); syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const stateDir = mkdtempSync(join(tmpdir(), 'jgc-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const runtimeDir = join(stateDir, 'r'), procRoot = join(stateDir, 'p'), coreDb = join(stateDir, 'core.sqlite');
  mkdirSync(runtimeDir, { mode: 0o700 });
  const addPid = (pid: number, state = 'S') => {
    const dir = join(procRoot, String(pid));
    mkdirSync(join(dir, 'fd'), { recursive: true });
    writeFileSync(join(dir, 'stat'), pid + ' (fixture) ' + state + ' 0');
    return dir;
  };
  addPid(process.pid);
  const registry = new SessionHostRegistry(stateDir), native = { ...ref, provider };
  const key = registry.reserveKeyForRef([provider, ref.hostId, ref.serviceId, ref.nativeSessionId]);
  registry.upsertInstance(key, { ...native, sessionId: ref.nativeSessionId, instanceId: 'instance', unit: null,
    pid: process.pid, bootId: 'stale', startTicks: '1', releaseDir: process.cwd(), protocolVersion: 1,
    keyId: digest, startedAt: old }, 'closed');
  registry.close();
  const journal = new SessionHostJournal(stateDir, key);
  journal.setStates({ snapshot: { ...idleRunnerState, data: 'x'.repeat(9_000) } });
  journal.close();
  const launchLock = join(stateDir, 'session-host', key, 'launch.lock'), paths = runtimePaths(runtimeDir, key);
  for (const lock of [launchLock, paths.lock]) writeFileSync(lock, '', { mode: 0o600 });
  new UnifiedStore(coreDb).close();
  const db = (path = journal.path) => new DatabaseSync(path);
  const insert = (id: string, kind = 'read', state = 'unknown', updatedAt = old, source = 'native') => {
    using conn = db();
    conn.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?,?)').run(id, digest, kind, state,
      state === 'terminal' ? JSON.stringify({ source }) : null, state === 'unknown' ? '{}' : null, updatedAt);
  };
  const read = (id: string) => SessionHostJournal.readOperationReadOnly(stateDir, key, id);
  const options = { stateDir, runtimeDir, key, coreDb, procRoot, apply: true, reconcileStaleUnknown: true, queryRetentionHours: 0 };
  const shim = "import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module'; cp.execFile=" +
    absentUnit.toString() + '; syncBuiltinESMExports();';
  const cli = (...flags: string[]) => {
    const output = join(stateDir, '..', stateDir.split('/').at(-1) + '.stdout'), fd = openSync(output, 'w+');
    try {
      const child = spawnSync(process.execPath, ['--no-warnings', '--import', 'data:text/javascript,' + encodeURIComponent(shim),
        'scripts/session-host-gc.mjs', '--state-dir', stateDir, '--runtime-dir', runtimeDir, '--key', key, ...flags],
      { stdio: ['ignore', fd, fd] });
      assert.ifError(child.error);
      return { status: child.status, stdout: readFileSync(output, 'utf8') };
    } finally { closeSync(fd); rmSync(output); }
  };
  return { options, db, read, insert, journal, launchLock, paths, cli, addPid, native };
}
test('bounded GC uses the primary key, preserves mutating, in-flight and audited operations', t => {
  const f = fixture(t);
  assert.deepEqual([...GC_QUERY_KINDS], [...queryKinds]);
  for (const kind of GC_QUERY_KINDS) f.insert(kind, kind, 'terminal');
  for (const kind of ['create', 'resume', 'input', 'respond', 'interrupt', 'control', 'archive', 'updateSettings', 'custom']) {
    f.insert(kind, kind, 'terminal');
  }
  for (const state of ['prepared', 'submitted', 'unknown']) f.insert(state, 'read', state);
  f.insert('fresh', 'read', 'terminal', new Date().toISOString());
  f.insert('source-only', 'read', 'terminal', old, OFFLINE_QUERY_RETIREMENT_SOURCE);
  f.insert('audited');
  const db = f.db();
  const candidate = { operationId: 'audited', digest, kind: 'read', updatedAt: old, errorJson: '{}',
    runId: 'test', minAgeMs: 3_600_000, evidence: {} };
  reconcileStaleUnknownQuery(db, candidate);
  db.prepare("UPDATE operations SET state='unknown', receipt_json=NULL, error_json='{}', updated_at=? WHERE operation_id='audited'").run(old);
  assert.throws(() => reconcileStaleUnknownQuery(db, candidate), /UNIQUE constraint failed/);
  assert.equal(db.prepare("SELECT state FROM operations WHERE operation_id='audited'").get()?.state, 'unknown');
  db.exec("UPDATE operations SET state='terminal', receipt_json='{}', error_json=NULL WHERE operation_id='audited'");
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + queryPageSql).all('', 500).map(row => row.detail).join(' ');
  assert.match(plan, /SEARCH operations USING COVERING INDEX sqlite_autoindex_operations_1/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  db.close();
  const j = new SessionHostJournal(f.options.stateDir, f.options.key);
  try {
    assert.equal(j.pruneTerminalQueryOperations({ minAgeMs: 3_600_000, batchSize: 1, maxBatches: 1 }), 0);
    assert.equal(j.pruneTerminalQueryOperations({ minAgeMs: 3_600_000, batchSize: 2, maxBatches: 50 }), 6);
  } finally { j.close(); }
  using check = f.db();
  assert.equal(check.prepare('SELECT count(*) AS n FROM operations').get()?.n, 15);
});
test('CLI dry run is zero-write for closed and orphan-WAL databases', t => {
  const f = fixture(t);
  const { stateDir } = f.options, { cli } = f;
  rmSync(f.launchLock); rmSync(f.paths.lock);
  f.insert('expired', 'read', 'terminal');
  const snapshot = () => readdirSync(stateDir, { recursive: true }).sort().map(name => {
    const path = join(stateDir, String(name));
    return [name, statSync(path).isFile() ? readFileSync(path).toString('base64') : null];
  });
  const closed = snapshot(), dry = cli('--dry-run', '--query-retention-hours', '0');
  assert.equal(dry.status, 0, dry.stdout);
  assert.deepEqual(JSON.parse(dry.stdout), { status: 'dry_run', eligible: 1 });
  assert.deepEqual(snapshot(), closed);
  assert.equal(SessionHostJournal.readOperationReadOnly(stateDir, '1'.repeat(32), 'expired'), undefined);
  const child = spawnSync(process.execPath, ['--no-warnings', '-e',
    "const db=new (require('node:sqlite').DatabaseSync)(process.argv[1]);db.exec('DELETE FROM operations');process.exit(0)",
    f.journal.path], { stdio: 'ignore' });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  assert.ok(statSync(f.journal.path + '-wal').size > 0);
  rmSync(f.journal.path + '-shm');
  const before = snapshot(), result = cli();
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'dry_run', eligible: 0 });
  assert.deepEqual(snapshot(), before);
  assert.equal(cli('--apply', '--min-unknown-age-hours', '0.99').status, 1);
  assert.equal(cli('--reconcile-stale-unknown').status, 1);
  assert.equal(cli('--apply', '--dry-run').status, 1);
});
test('both existing launcher locks fence offline maintenance before database mutation', async t => {
  const f = fixture(t);
  const original = readFileSync(f.journal.path);
  for (const path of [f.launchLock, f.paths.lock]) {
    const lock = acquireFileLock(path);
    assert.notEqual(lock, null);
    try { assert.equal((await runJournalMaintenance(f.options)).status, 'skipped_live_host'); }
    finally { closeSync(lock!); }
    assert.deepEqual(readFileSync(f.journal.path), original);
    assert.ok(!existsSync(f.journal.path + '-wal'));
  }
});
test('retires only eligible queries, with verified private backup, durable audit and real receipt consumers', async t => {
  const f = fixture(t, 'claude');
  f.insert('retire');
  for (const kind of ['resume', 'input', 'interrupt', 'create']) f.insert(kind, kind);
  f.insert('submitted', 'read', 'submitted');
  for (const [id, date] of [[
    'young', new Date(Date.now() - 30 * 60_000).toISOString(),
  ], ['below-policy', new Date(Date.now() - 7_200_000).toISOString()], ['invalid-date', '1999-bad'],
    ['future', '2099-01-01T00:00:00.000Z']] as const) f.insert(id, 'read', 'unknown', date);
  const previousError = JSON.stringify({ detail: 'e'.repeat(9000) });
  const journal = f.db();
  journal.prepare("UPDATE operations SET error_json=? WHERE operation_id='retire'").run(previousError); journal.close();
  const coreFile = f.db(f.options.coreDb), tables = ['outbox', 'steer_outbox_v1'];
  for (const table of tables) {
    f.insert(table);
    coreFile.prepare('INSERT INTO operations VALUES (?,?,?,?)').run(table, table, digest,
      JSON.stringify({ operationId: table, status: 'unknown', targetId: 'session', revision: 1, action: 'submitInput' }));
    coreFile.prepare(`INSERT INTO ${table} VALUES (?,'submitInput','{}','{"targetId":"session"}',0,'unknown')`).run(table);
  }
  coreFile.close();
  const auditJsonl = join(f.options.stateDir, 'audit.jsonl'), backupDir = join(f.options.stateDir, 'backups');
  const hash = () => createHash('sha256').update(readFileSync(f.options.coreDb)).digest('hex'), before = hash();
  const flags = ['--apply', '--reconcile-stale-unknown', '--query-retention-hours', '0', '--core-db', f.options.coreDb,
    '--backup-dir', backupDir, '--full-backup', '--audit-jsonl', auditJsonl];
  rmSync(f.options.runtimeDir, { recursive: true }); rmSync(f.launchLock);
  const run = f.cli(...flags), first = JSON.parse(run.stdout);
  assert.equal(run.status, 0, run.stdout);
  assert.deepEqual([first.status, first.retired, first.blockedByCore, first.deleted], ['applied', 1, 2, 0]);
  for (const [file, mode] of [[first.backup, 0o600], [join(first.backup, '..'), 0o700],
    [join(first.backup, '..', 'journal.sqlite'), 0o600]] as const) assert.equal(statSync(file).mode & 0o777, mode);
  const audit = readFileSync(auditJsonl, 'utf8'), repeat = f.cli(...flags), rerun = JSON.parse(repeat.stdout);
  assert.equal(repeat.status, 0, repeat.stdout);
  assert.deepEqual([rerun.retired, rerun.compaction, hash()], [0, 'checkpointed', before]);
  assert.equal(JSON.parse(audit).previous_error_json, previousError);
  assert.equal(readFileSync(auditJsonl, 'utf8'), audit);
  const receipt = f.read('retire')?.receipt;
  assert.deepEqual(receipt, { providerRejection: { code: 'outcome_unknown',
    message: 'Query result unavailable after offline maintenance' }, source: OFFLINE_QUERY_RETIREMENT_SOURCE });
  const ref = f.native, local = { provider: ref.provider } as PlatformPort;
  const portOptions = { ...f.options, local, ...ref, releaseDir: process.cwd(), bridgeEpoch: 1 };
  const port = createHostedBridgePort(portOptions), hosted = new HostedPlatformPort(portOptions);
  assert.deepEqual(port.readHostedReceipt!(ref, 'instance', 'retire')?.receipt, receipt);
  assert.throws(() => hosted['providerResult'](receipt), (error: { code: string }) =>
    error.code === 'outcome_unknown' && !isProviderRejection(error));
  const session: Session = { sessionId: 'session', native: ref, project: '/tmp', title: 'Session', status: 'idle', revision: 1,
    capabilities: {} as Session['capabilities'], control: { serviceId: ref.serviceId, owner: ref.serviceId,
      input: 'available', generation: 1, operationId: null, reason: null } };
  const store = new UnifiedStore(f.options.coreDb);
  store.attachSession({ operationId: 'attach', idempotencyKey: 'attach', targetId: session.sessionId, expectedRevision: 0,
    controlGeneration: 0, identity: { source: 'test', subject: 'owner' } }, session, { mode: 'interactive' });
  store.setHostedCursor(session.sessionId, { instanceId: 'instance', lastSeq: 0 });
  for (const [value, status] of [[receipt, 'unknown'], [{ providerRejection: { code: 'invalid_request' } }, 'failed']] as const) {
    assert.equal(store.commitHostedRestore({ sessionId: session.sessionId, expectedRevision: 1, controlGeneration: 1,
      instanceId: 'instance', barrierSeq: 0, releaseDir: process.cwd(), replayedEvents: [], applyObservation() {},
      receipts: tables.map(operationId => ({ operationId, receipt: value })) }).applied, true);
    for (const id of tables) {
      assert.equal(store.getOperation(id).status, status);
      assert.equal(store.getOutbox(id).state, status === 'failed' ? 'done' : 'unknown');
    }
  }
  store.close();
  rmSync(join(f.options.stateDir, 'session-host', 'registry.sqlite'));
  assert.equal(port.readHostedReceipt!(ref, 'instance', 'retire'), undefined);
  await hosted.close(); await port.close?.();
});
for (const blocker of ['residual', 'turn', 'event', 'cli', 'acp', 'proc', 'core', 'clear'] as const) {
  test('retirement evidence: ' + blocker, async t => {
    const f = fixture(t);
    f.insert('candidate');
    const j = new SessionHostJournal(f.options.stateDir, f.options.key);
    if (blocker === 'residual' || blocker === 'turn') j.setStates({ snapshot: { ...idleRunnerState,
      ...(blocker === 'residual' ? { residual: 'unknown' } : { activeTurn: true }) } });
    if (blocker === 'event') {
      j.beginInstance('event'); j.recordUnackedEvent({ instanceId: 'event', seq: 1, terminal: true, observation: {} });
    }
    j.close();
    if (blocker === 'core') {
      const run = f.cli('--apply', '--reconcile-stale-unknown');
      assert.equal(run.status, 1, run.stdout);
      assert.equal(JSON.parse(run.stdout).retirement, 'unverified');
      return;
    }
    const pid = f.addPid(999_999);
    writeFileSync(join(pid, 'cmdline'), blocker === 'acp' ? 'agy\0acp\0' : '');
    if (blocker === 'cli' || blocker === 'acp') symlinkSync('/conversations/native.db-wal', join(pid, 'fd', '3'));
    if (blocker === 'proc') rmSync(join(pid, 'fd'), { recursive: true });
    const foreign = join(f.options.procRoot, '999997');
    if (blocker === 'clear') {
      f.addPid(999_998, 'Z');
      mkdirSync(foreign, { mode: 0 });
      const stat = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (path: string, ...args: []) =>
        path === foreign ? { uid: process.getuid!() + 1 } : stat(path, ...args));
      syncBuiltinESMExports();
    }
    const result = await runJournalMaintenance(f.options).finally(() => {
      if (blocker === 'clear') chmodSync(foreign, 0o700);
    });
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(f.read('candidate')?.state, blocker === 'clear' ? 'terminal' : 'unknown', JSON.stringify(result));
  });
}
test('shutdown compaction defers above budget and shrinks a real journal below budget', t => {
  const f = fixture(t);
  const j = new SessionHostJournal(f.options.stateDir, f.options.key);
  const db = f.db();
  j.prepareOperation('before-frame', digest, 'read');
  assert.equal(f.read('before-frame')?.state, 'prepared');
  db.prepare("INSERT INTO operations VALUES ('large',?,'read','terminal',json_object('payload',hex(zeroblob(3000000))),NULL,?)").run(digest, old);
  db.close();
  try {
    assert.equal(f.read('large')?.state, 'terminal');
    assert.equal(j.pruneTerminalQueryOperations({ minAgeMs: 0, batchSize: 500, maxBatches: 20 }), 1);
    const above = { freelistThresholdBytes: 4 * 1024 * 1024, maxMainBytesForVacuum: 1 };
    assert.equal(j.compactOnShutdown(above), 'deferred_to_offline_gc');
    const before = statSync(j.path).size;
    assert.equal(j.compactOnShutdown({ ...above, maxMainBytesForVacuum: 64 * 1024 * 1024, checkpointOnly: true }), 'checkpointed');
    assert.ok(statSync(j.path).size >= before);
    assert.equal(j.compactOnShutdown({ ...above, maxMainBytesForVacuum: 64 * 1024 * 1024 }), 'compacted');
    assert.ok(statSync(j.path).size < before);
  } finally { j.close(); }
});
