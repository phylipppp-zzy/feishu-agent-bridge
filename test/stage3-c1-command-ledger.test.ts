import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_RECONCILE_GRACE_MS, SessionHostJournal } from '../src/unified/session-host/journal.js';
import { businessCommandDigest, commandDigest, HostError } from '../src/unified/session-host/protocol.js';
import { StoreError, UnifiedStore } from '../src/unified/store.js';
const hostKey = 'a'.repeat(32), businessDigest = 'b'.repeat(64), wireDigest = 'c'.repeat(64);
const deadline = 1000 + DEFAULT_RECONCILE_GRACE_MS;
const intent = { operationId: 'child', kind: 'input', businessDigest, wireDigest, parentOperationId: 'parent', targetTurnId: 'turn', rpcDeadlineMs: 1000 };
const host = { ...intent, instanceId: 'instance', subscriptionId: 'subscription' };
const core = { ...intent, hostKey, sessionId: 'session', scope: { chatId: 'chat' }, originEpoch: 1,
  originInstanceId: host.instanceId, originSubscriptionId: host.subscriptionId };
const evidence = { status: 'submitted', nativeReference: 'turn' };
const proof = { ...host, ...core, evidence, state: 'reconciled' as const, v1Receipt: evidence };
const rejection = { providerRejection: { code: 'control_conflict' } };
const invalidStore = (error: unknown) => error instanceof StoreError && error.detail.code === 'invalid_request';
const conflictStore = (error: unknown) => error instanceof StoreError && error.detail.code === 'idempotency_conflict';
const invalidHost = (error: unknown) => error instanceof HostError && error.code === 'invalid_request';
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'stage3-c1-')), path = join(root, 'core.sqlite');
  const db = { journal: new SessionHostJournal(root, hostKey), store: new UnifiedStore(path) };
  t.after(() => { db.journal.close(); db.store.close(); rmSync(root, { recursive: true, force: true }); });
  using sql = new DatabaseSync(path);
  sql.exec("INSERT INTO sessions(id,value,revision,control_generation) VALUES ('session','{}',0,0)");
  return { root, path, db };
}
test('respond digest omits transport generations and keeps business identity', () => {
  const args = { operationId: 'original', expectedControlGeneration: 2, expectedConnectionGeneration: 1,
    interaction: { connectionGeneration: 1, interactionId: 'request', revision: 2, nativeRequestId: 'native', toolInputDigest: 'tool' }, answer: 'yes' };
  const retry = { ...args, operationId: 'retry', expectedControlGeneration: 4, expectedConnectionGeneration: 3,
    interaction: { ...args.interaction, connectionGeneration: 3 } };
  assert.equal(businessCommandDigest('respond', args), businessCommandDigest('respond', retry));
  assert.notEqual(commandDigest('respond', args), commandDigest('respond', retry));
  assert.notEqual(businessCommandDigest('respond', args), businessCommandDigest('respond', { ...retry, answer: 'no' }));
  assert.notEqual(businessCommandDigest('respond', args), businessCommandDigest('respond', args, Buffer.from('attachment')));
});
test('retries validate every field before preserving the immutable intent', t => {
  const { db: { journal, store } } = fixture(t);
  const firstHost = journal.prepareLateOperation(host), firstCore = store.registerHostedCommand(core);
  const retry = { wireDigest: 'd'.repeat(64), rpcDeadlineMs: 2000 };
  assert.deepEqual(journal.prepareLateOperation({ ...host, ...retry }), { ...firstHost, created: false });
  assert.deepEqual(store.registerHostedCommand({ ...core, ...retry }), { ...firstCore, created: false });
  for (const change of [{ businessDigest: wireDigest }, { kind: 'resume' }, { parentOperationId: 'other' }, { targetTurnId: 'other' }]) {
    assert.throws(() => journal.prepareLateOperation({ ...host, ...change }), invalidHost);
    assert.throws(() => store.registerHostedCommand({ ...core, ...change }), conflictStore);
  }
  for (const change of [{ sessionId: 'other' }, { hostKey: 'b'.repeat(32) }, { scope: { chatId: 'other' } }]) {
    assert.throws(() => store.registerHostedCommand({ ...core, ...change }), conflictStore);
  }
  for (const change of [{ parentOperationId: '' }, { targetTurnId: '  ' }, { wireDigest: '' }, { reconcileDeadlineMs: 999 },
    ...[0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER].map(rpcDeadlineMs => ({ rpcDeadlineMs }))]) {
    assert.throws(() => journal.prepareLateOperation({ ...host, ...change }), invalidHost);
    assert.throws(() => store.registerHostedCommand({ ...core, ...change }), invalidStore);
  }
  assert.throws(() => journal.prepareLateOperation({ ...host, subscriptionId: ' ' }), invalidHost);
  for (const change of [{ originSubscriptionId: ' ' }, { hostKey: 'A'.repeat(32) }, { scope: { bad: NaN } }, { originEpoch: Infinity }]) {
    assert.throws(() => store.registerHostedCommand({ ...core, ...change }), invalidStore);
  }
  journal.prepareOperation('legacy', wireDigest, 'input');
  assert.throws(() => journal.prepareLateOperation({ ...host, operationId: 'legacy' }), invalidHost);
});
test('late transitions enforce v1 atomicity, receipt validity and evidence ownership', t => {
  const { db: { journal, store } } = fixture(t);
  journal.prepareLateOperation(host);
  store.registerHostedCommand(core);
  const submitHost = journal.markLateOperationSubmitted.bind(journal), waitHost = journal.markLateOperationWaiting.bind(journal);
  const submitCore = store.markHostedCommandSubmitted.bind(store), waitCore = store.markHostedCommandWaitingLateResult.bind(store);
  for (const [submit, wait, invalid] of [[submitHost, waitHost, invalidHost], [submitCore, waitCore, invalidStore]] as const) {
    assert.throws(() => submit('absent'), invalid);
    assert.throws(() => wait('absent'), invalid);
    assert.throws(() => wait('child'), invalid);
  }
  for (const write of [() => journal.markOperationSubmitted('child'), () => journal.markOperationTerminal('child', evidence),
    () => journal.markOperationUnknown('child', {})]) assert.throws(write, /late-managed operation must use late state methods/);
  for (const state of ['confirmed', 'reconciled'] as const) {
    assert.throws(() => journal.reconcileLateOperation({ ...proof, state }), invalidHost);
  }
  const reject = { ...proof, state: 'rejected' as const };
  for (const v1Receipt of [undefined, {}, { providerRejection: { code: 'typo' } }]) {
    assert.throws(() => journal.reconcileLateOperation({ ...reject, v1Receipt }), invalidHost);
  }
  assert.equal(journal.getLateOperation('child')?.state, 'prepared');
  const settled = journal.reconcileLateOperation({ ...reject, v1Receipt: rejection });
  assert.deepEqual(journal.getOperation('child'), { state: 'terminal', digest: wireDigest, receipt: rejection });
  using v1 = new DatabaseSync(journal.path);
  v1.exec("UPDATE operations SET state='unknown', receipt_json=NULL, error_json='{}' WHERE operation_id='child'");
  assert.deepEqual(journal.reconcileLateOperation({ ...reject, v1Receipt: rejection }), settled);
  assert.equal(journal.getOperation('child')?.state, 'unknown');
  store.settleHostedCommand(reject);
  assert.throws(() => submitHost('child'), invalidHost);
  assert.throws(() => submitCore('child'), invalidStore);
  for (const change of [{ instanceId: 'other', originInstanceId: 'other' }, { subscriptionId: ' ', originSubscriptionId: ' ' },
    { targetTurnId: 'other' }, { businessDigest: wireDigest }, { evidence: { bad: Infinity } }]) {
    assert.throws(() => journal.reconcileLateOperation({ ...reject, ...change }), invalidHost);
    assert.throws(() => store.settleHostedCommand({ ...reject, ...change }), invalidStore);
  }
  journal.prepareLateOperation({ ...host, operationId: 'broken' });
  submitHost('broken');
  v1.exec("UPDATE operations SET state='terminal', receipt_json='{}' WHERE operation_id='broken'");
  assert.throws(() => waitHost('broken'), invalidHost);
  assert.equal(journal.getLateOperation('broken')?.state, 'submitted');
});
test('Core expiration CAS preserves reentrant settlement and commits rows before a bad receipt', t => {
  const { db: { store } } = fixture(t);
  for (const operationId of ['a', 'b', 'c']) {
    store.registerHostedCommand({ ...core, operationId });
    store.markHostedCommandSubmitted(operationId);
  }
  assert.throws(() => store.scanExpiredHostedCommands(NaN), invalidStore);
  assert.throws(() => store.scanExpiredHostedCommands(deadline, command => {
    if (command.operationId === 'b') store.settleHostedCommand({ ...proof, operationId: 'b' });
    return command.operationId === 'c' ? proof : undefined;
  }), invalidStore);
  assert.deepEqual(['a', 'b', 'c'].map(id => store.getHostedCommand(id)?.state), ['unknown_escalated', 'reconciled', 'submitted']);
});
test('restart preserves deadlines and v1 schema, and late proof remains auditable', t => {
  const { root, path, db } = fixture(t);
  for (const operationId of ['child', 'receipt']) {
    db.journal.prepareLateOperation({ ...host, operationId });
    db.store.registerHostedCommand({ ...core, operationId });
    db.journal.markLateOperationSubmitted(operationId);
    db.store.markHostedCommandSubmitted(operationId);
  }
  db.journal.reconcileLateOperation({ ...proof, operationId: 'receipt' });
  db.journal.close();
  db.store.close();
  db.journal = new SessionHostJournal(root, hostKey);
  db.store = new UnifiedStore(path);
  const { journal, store } = db;
  assert.equal(journal.getLateOperation('child')?.reconcileDeadlineMs, deadline);
  assert.equal(store.getHostedCommand('child')?.reconcileDeadlineMs, deadline);
  journal.beginInstance('replacement');
  assert.equal(journal.getOperation('child')?.state, 'unknown');
  const read = SessionHostJournal.readLateOperationReadOnly(root, hostKey, 'receipt');
  assert.deepEqual(store.scanExpiredHostedCommands(deadline, row => row.operationId === read?.operationId
    ? { ...proof, operationId: read.operationId, evidence: read.evidence } : undefined).map(row => row.state), ['unknown_escalated', 'reconciled']);
  for (const state of ['confirmed', 'rejected'] as const) {
    assert.throws(() => journal.reconcileLateOperation({ ...proof, state }), invalidHost);
    assert.throws(() => store.settleHostedCommand({ ...proof, state }), invalidStore);
  }
  for (const settle of [journal.reconcileLateOperation.bind(journal), store.settleHostedCommand.bind(store)]) {
    const settled = settle(proof);
    assert.equal(settled.conflictAudit?.[0]?.previousState, 'unknown_escalated');
    assert.deepEqual(settle({ ...proof, evidence: { nativeReference: 'turn', status: 'submitted' } }), settled);
    const conflict = settle({ ...proof, evidence: 'different' });
    assert.deepEqual(conflict.evidence, evidence);
    assert.equal(conflict.conflictAudit?.length, 2);
  }
  using v1 = new DatabaseSync(journal.path);
  v1.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?,?)').run('legacy', wireDigest, 'input', 'prepared', null, null, '2026-01-01');
  assert.equal(v1.prepare('PRAGMA table_info(operations)').all().length, 7);
  assert.deepEqual(v1.prepare("SELECT * FROM operations WHERE state NOT IN ('prepared','submitted','terminal','unknown')").all(), []);
  using sql = new DatabaseSync(path);
  assert.equal(sql.prepare('PRAGMA user_version').get()?.user_version, 2);
});
