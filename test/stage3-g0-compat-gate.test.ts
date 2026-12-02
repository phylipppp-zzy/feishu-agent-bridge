import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { SessionHostClient } from '../src/unified/session-host/client.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { processStamp } from '../src/unified/session-host/launcher.js';
import { PROTOCOL_VERSION } from '../src/unified/session-host/protocol.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { UnifiedStore } from '../src/unified/store.js';

const digest = 'a'.repeat(64), run = promisify(execFile);
const workspace = (t: TestContext) => { const root = mkdtempSync(join(tmpdir(), 'fsh-stage3-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };

test('v1 disk and wire formats retain their original states and column order', async t => {
  const journal = new SessionHostJournal(workspace(t), '0'.repeat(32));
  t.after(() => journal.close());
  using db = new DatabaseSync(journal.path);
  assert.equal(PROTOCOL_VERSION, 1);
  assert.deepEqual(db.prepare('PRAGMA table_info(operations)').all().map(row => row.name),
    ['operation_id', 'digest', 'kind', 'state', 'receipt_json', 'error_json', 'updated_at']);
  const decode = (value: object) => SessionHostClient.prototype.receipt.call({ attached: () => ({ lease: 'test' }), request: async () => value }, 'operation');
  const insert = db.prepare("INSERT INTO operations VALUES (?, ?, 'prompt', ?, ?, ?, '2026-01-01')");
  for (const state of ['prepared', 'submitted', 'terminal', 'unknown']) {
    const receipt = state === 'terminal' ? {} : null, error = state === 'unknown' ? {} : null;
    insert.run(state, digest, state, receipt && '{}', error && '{}');
    const expected = { state, digest, ...(receipt && { receipt }), ...(error && { error }) };
    assert.deepEqual(journal.getOperation(state), expected);
    assert.deepEqual(await decode(expected), expected);
  }
  assert.deepEqual(await decode({ state: 'absent' }), { state: 'absent' });
  insert.run('invalid', digest, 'waiting_late_result', null, null);
  assert.throws(() => journal.getOperation('invalid'), /invalid journal operation state/);
  await assert.rejects(decode({ state: 'waiting_late_result', digest }), /invalid receipt state/);
});

const legacyRelease = process.env.STAGE3_LEGACY_RELEASE;
test('sealed legacy and current journals exchange writes with Stage 3 side tables', { skip: !legacyRelease }, async t => {
  assert.ok(legacyRelease);
  const path = pathToFileURL(resolve(legacyRelease, 'dist/src/unified/session-host/journal.js')).href;
  const { SessionHostJournal: LegacyJournal } = await import(path) as typeof import('../src/unified/session-host/journal.js');
  assert.notEqual(LegacyJournal, SessionHostJournal);
  const root = workspace(t), key = '1'.repeat(32);
  const legacy = new LegacyJournal(root, key);
  t.after(() => legacy.close());
  using db = new DatabaseSync(legacy.path);
  db.exec(`CREATE TABLE operation_late_states (operation_id TEXT PRIMARY KEY REFERENCES operations, state TEXT);
    CREATE TABLE host_retirements (instance_id TEXT PRIMARY KEY, state TEXT);
    INSERT INTO host_retirements VALUES ('instance', 'draining');`);
  legacy.prepareOperation('legacy', digest, 'prompt');
  db.exec("INSERT INTO operation_late_states VALUES ('legacy', 'waiting_late_result')");
  const current = new SessionHostJournal(root, key);
  t.after(() => current.close());
  for (const [writer, reader, id] of [[current, legacy, 'current'], [legacy, current, 'legacy-unmanaged']] as const) {
    writer.prepareOperation(id, digest, 'prompt');
    reader.markOperationSubmitted(id);
    assert.deepEqual(writer.getOperation(id), { state: 'submitted', digest });
  }
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

function fixture(t: TestContext) {
  const root = workspace(t);
  const [core, legacy, capable, hosts] = ['core.sqlite', 'legacy', 'capable', 'session-host'].map(name => join(root, name)) as [string, string, string, string];
  for (const dir of [legacy, capable, hosts]) mkdirSync(dir, { mode: 0o700 });
  new UnifiedStore(core).close();
  writeFileSync(join(capable, 'generation.json'), JSON.stringify({ stage3Capabilities: ['subscription_epoch', 'late_command_reconcile', 'clean_retirement'] }));
  const gate = async (code: number, ...flags: string[]) => {
    const result = await run('python3', ['scripts/deploy-production.py', '--check-active-only', '--core-db', core,
      '--host-registry', join(hosts, 'registry.sqlite'), '--runtime-dir', root, ...flags], { timeout: 5000 })
      .catch((error: { code: unknown; stderr: string }) => error);
    assert.equal('code' in result ? result.code : 0, code, `${flags.join(' ')}: ${result.stderr}`);
    return result.stderr;
  };
  return { root, core, hosts, gate, rollback: ['--target-release', legacy], target: ['--target-release', capable], legacy, capable };
}

test('unsettled Stage 3 records block targets that lack the required capabilities', async t => {
  const { core, hosts, gate, rollback, target, legacy } = fixture(t);
  await gate(0, ...rollback);
  writeFileSync(join(legacy, 'generation.json'), '{}');
  await gate(0);
  await gate(0, ...rollback);
  using db = new DatabaseSync(core);
  db.exec(`INSERT INTO sessions(id,value,revision,control_generation) VALUES ('epoch-session','{}',0,0);
    INSERT INTO hosted_subscription_epochs VALUES ('epoch-session','instance','subscription',1,'active','2026-01-01');`);
  await gate(2, ...rollback);
  db.exec("UPDATE hosted_subscription_epochs SET state='closed'");
  await gate(0, ...rollback);
  // Use a permissive fixture to check the scanner on states the production schema rejects.
  db.exec('DROP TABLE hosted_subscription_epochs; DROP TABLE hosted_command_states; DROP TABLE hosted_retirements');
  const host = join(hosts, 'host');
  mkdirSync(host);
  using journal = new DatabaseSync(join(host, 'journal.sqlite'));
  for (const [database, table, active, settled] of [
    [db, 'hosted_subscription_epochs', ['open'], ['closed', 'retired', 'expired']],
    [db, 'hosted_command_states', ['waiting_late_result', 'unknown_escalated'], ['confirmed', 'rejected', 'reconciled']],
    [db, 'hosted_retirements', ['draining', 'retire_prepared'], ['confirmed', 'cold']],
    [journal, 'operation_late_states', ['waiting_late_result'], ['reconciled']],
    [journal, 'host_retirements', ['draining'], ['cold']],
  ] as const) {
    database.exec(`CREATE TABLE ${table} (state TEXT)`);
    const insert = database.prepare(`INSERT INTO ${table} VALUES (?)`);
    for (const state of [...active, null, '', 'future_state']) {
      insert.run(state);
      for (const flags of [[], ['--force'], ['--seamless']]) await gate(table === 'hosted_subscription_epochs' ? 0 : 2, ...flags);
      for (const flags of [rollback, ['--force', ...rollback]]) await gate(2, ...flags);
      if (table.endsWith('retirements')) await gate(2, ...target, '--seamless');
      database.exec(`DELETE FROM ${table}`);
    }
    for (const state of settled) insert.run(state);
  }
  await gate(0);
  await gate(0, ...rollback);
  db.exec('DROP TABLE hosted_subscription_epochs; CREATE TABLE hosted_subscription_epochs AS SELECT 1 AS epoch');
  await gate(2, ...rollback);
  await gate(0, ...target, '--force');
});

test('invalid filesystem evidence and target manifests fail the check', async t => {
  const { core, hosts, legacy, gate, rollback } = fixture(t);
  for (const flag of ['--target-release', '--session-host-dir']) await gate(1, flag, join(hosts, 'absent'));
  for (const manifest of ['{broken', '[]', '{"stage3Capabilities":null}', '{"stage3Capabilities":[1]}',
    '{"other":NaN}', '{"stage3Capabilities":["future"]}', '{"stage3Capabilities":["subscription_epoch","subscription_epoch"]}']) {
    writeFileSync(join(legacy, 'generation.json'), manifest);
    await gate(1, ...rollback, '--force');
  }
  mkdirSync(join(hosts, 'host'));
  symlinkSync('/dev/null', join(hosts, 'host/journal.sqlite'));
  assert.match(await gate(1, '--force'), /regular database file/);
  writeFileSync(core, 'not a SQLite database');
  assert.match(await gate(1, '--force'), /not a database/);
});

test('seamless verifies live instance, capability, ownership and state', { skip: process.platform !== 'linux' }, async t => {
  const { root, core, hosts, gate, target, capable } = fixture(t);
  const registry = new SessionHostRegistry(root);
  t.after(() => registry.close());
  const ref = ['claude', 'bridge', 'service', 'native'] as const;
  const key = registry.reserveKeyForRef(ref), stamp = processStamp(process.pid);
  assert.ok(stamp);
  const native = { provider: ref[0], hostId: ref[1], serviceId: ref[2], nativeSessionId: ref[3] };
  const metadata = { ...stamp, ...native, pid: process.pid, protocolVersion: 1 as const, unit: null, releaseDir: capable, sessionId: ref[3], instanceId: 'live', startedAt: new Date().toISOString(), keyId: digest };
  const check = (code: number) => gate(code, '--seamless', ...target, '--session-host-dir', hosts);
  using db = new DatabaseSync(core);
  db.prepare("INSERT INTO sessions(id,value,revision,control_generation) VALUES ('session',?,0,0)").run(JSON.stringify({ native }));
  db.prepare(`INSERT INTO hosted_command_states
    (operation_id,session_id,kind,business_digest,wire_digest,scope_json,host_key,instance_id,origin_epoch,state,
     rpc_deadline_ms,reconcile_deadline_ms,created_at,updated_at)
    VALUES ('op','session','input',?,?,'{}',?,'live',1,'waiting_late_result',1,2,'2026-01-01','2026-01-01')`).run(digest, digest, key);
  registry.upsertInstance(key, metadata, 'detached');
  registry.pinRelease('pin', key, capable, 'session-host');
  const publish = (capabilities?: object) => writeFileSync(join(root, key + '.json'), JSON.stringify({ ...metadata, capabilities }), { mode: 0o600 });
  for (const caps of [undefined, { late_command_reconcile: false }, { late_command_reconcile: 'true' }]) { publish(caps); assert.match(await check(2), /capabilities|late_command_reconcile/); }
  publish({ late_command_reconcile: true });
  await check(0);
  assert.match(await gate(2, '--force', ...target, '--session-host-dir', hosts), /needs reconciliation/);
  db.exec("UPDATE hosted_command_states SET instance_id='stale'");
  assert.match(await check(2), /no matching session host instance/);
  db.exec("UPDATE hosted_command_states SET instance_id='live', state='unknown_escalated'");
  assert.match(await check(2), /needs reconciliation/);
  db.exec("UPDATE hosted_command_states SET state='reconciled'");
  await check(0);
  db.exec(`ALTER TABLE hosted_command_states RENAME TO real_hosted_command_states;
    CREATE TABLE hosted_command_states AS SELECT host_key, instance_id, state, session_id FROM real_hosted_command_states`);
  db.exec("UPDATE hosted_command_states SET state='waiting_late_result', instance_id=NULL");
  assert.match(await check(2), /no matching session host instance/);
  db.exec("UPDATE hosted_command_states SET state='reconciled'");
  const host = join(hosts, key);
  mkdirSync(host);
  using journal = new DatabaseSync(join(host, 'journal.sqlite'));
  journal.exec("CREATE TABLE operation_late_states AS SELECT 'unsettled' AS state, 'live' AS instance_id");
  await check(0);
  journal.exec(`ALTER TABLE operation_late_states DROP COLUMN instance_id;
    CREATE TABLE host_state AS SELECT 'instanceId' AS key, '"live"' AS value_json;`);
  await check(0);
  assert.ok(registry.markInstanceState(key, 'draining', 'live'));
  assert.match(await check(2), /session host is draining/);
});
