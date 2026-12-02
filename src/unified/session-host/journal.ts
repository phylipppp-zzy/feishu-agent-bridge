import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { payloadDigest } from '../contracts.js';
import { errorDefaults } from '../errors.js';
import { counter, errno, HostError, hex, json, object, openPrivateFile, optionalString, parseJson, privateDirectory, runtimePaths, string } from './protocol.js';
import { openHostDatabase, transaction } from './registry.js';

export type OperationState = 'prepared' | 'submitted' | 'terminal' | 'unknown';
export interface StoredOperation {
  state: OperationState;
  digest: string;
  receipt?: unknown;
  error?: unknown;
}
export type OperationReceipt = StoredOperation | { state: 'absent' };
export interface JournalEvent {
  seq: number;
  instanceId: string;
  observation: unknown;
  terminal: boolean;
}
export type HostRetirementState = 'draining' | 'barrier_ready' | 'cold' | 'confirmed';
export interface HostRetirementRecord {
  retireId: string;
  instanceId: string;
  subscriptionId: string | null;
  finalSeq: number;
  state: HostRetirementState;
  reason: string;
  createdAt: string;
  updatedAt: string;
}
type RetirementIntent = Pick<HostRetirementRecord, 'retireId' | 'instanceId' | 'finalSeq' | 'reason'>
  & Partial<Pick<HostRetirementRecord, 'subscriptionId'>>;

const now = () => new Date().toISOString();

export const DEFAULT_RECONCILE_GRACE_MS = 30_000;
export const settledLateStates = "'confirmed','rejected','reconciled'";
export const lateStateCheck = `CHECK(state IN ('prepared','submitted','waiting_late_result','unknown_escalated',${settledLateStates}))`;
export type SettledLateState = 'confirmed' | 'rejected' | 'reconciled';
export type LateCommandState = SettledLateState | 'prepared' | 'submitted' | 'waiting_late_result' | 'unknown_escalated';
interface LateAuditEntry { action: 'conflict' | 'audit'; previousState: LateCommandState; state: SettledLateState; evidence: unknown }
export interface LateCommandIntent {
  operationId: string;
  parentOperationId?: string | null;
  kind: string;
  businessDigest: string;
  wireDigest: string;
  targetTurnId?: string | null;
  rpcDeadlineMs: number;
  reconcileDeadlineMs?: number;
}
export interface LateCommandRecord extends Required<LateCommandIntent> {
  state: LateCommandState;
  evidence: unknown;
  conflictAudit: LateAuditEntry[] | null;
  createdAt: string;
  updatedAt: string;
}
export interface LateOperationIntent extends LateCommandIntent {
  instanceId: string;
  subscriptionId?: string | null;
}
export interface OperationLateRecord extends LateCommandRecord {
  instanceId: string;
  subscriptionId: string | null;
}
export type LateResolution = Pick<LateCommandRecord, 'operationId' | 'businessDigest' | 'evidence'> &
  { targetTurnId?: string | null; state: SettledLateState };
type OperationLateResolution = LateResolution & Pick<OperationLateRecord, 'instanceId'> &
  { subscriptionId?: string | null; v1Receipt?: unknown };

export function lateCommandDeadline(rpcDeadlineMs: number, reconcileDeadlineMs = rpcDeadlineMs + DEFAULT_RECONCILE_GRACE_MS): number {
  counter(rpcDeadlineMs, 'rpcDeadlineMs', 1);
  return counter(reconcileDeadlineMs, 'reconcileDeadlineMs', rpcDeadlineMs);
}
export function validateLateIntent(intent: LateCommandIntent): Required<LateCommandIntent> {
  object(intent);
  const rpcDeadlineMs = counter(intent.rpcDeadlineMs, 'rpcDeadlineMs', 1);
  return {
    operationId: string(intent.operationId, 'operationId'), kind: string(intent.kind, 'kind'),
    businessDigest: hex(intent.businessDigest, 'businessDigest'), wireDigest: hex(intent.wireDigest, 'wireDigest'),
    parentOperationId: optionalString(intent.parentOperationId, 'parentOperationId'),
    targetTurnId: optionalString(intent.targetTurnId, 'targetTurnId'),
    rpcDeadlineMs, reconcileDeadlineMs: lateCommandDeadline(rpcDeadlineMs, intent.reconcileDeadlineMs),
  };
}
export function sameLateIntent(record: LateCommandRecord, intent: Required<LateCommandIntent>): boolean {
  return record.businessDigest === intent.businessDigest && record.kind === intent.kind &&
    record.parentOperationId === intent.parentOperationId && record.targetTurnId === intent.targetTurnId;
}
function evidenceDigest(evidence: unknown): string {
  try { return payloadDigest(evidence); }
  catch (error) { throw new HostError('invalid_request', String(error)); }
}

export const lateCommandColumns = `operation_id AS operationId, parent_operation_id AS parentOperationId,
  kind, business_digest AS businessDigest, wire_digest AS wireDigest, target_turn_id AS targetTurnId,
  state, rpc_deadline_ms AS rpcDeadlineMs, reconcile_deadline_ms AS reconcileDeadlineMs,
  evidence_json, conflict_audit_json, created_at AS createdAt, updated_at AS updatedAt`;
export function decodeLateCommand<T extends LateCommandRecord>(row: Record<string, unknown>): T {
  const { evidence_json, conflict_audit_json, ...columns } = row;
  lateCommandDeadline(counter(columns.rpcDeadlineMs, 'rpcDeadlineMs', 1),
    counter(columns.reconcileDeadlineMs, 'reconcileDeadlineMs', 1));
  return { ...columns, evidence: parseJson(String(evidence_json)), conflictAudit: parseJson(String(conflict_audit_json)) } as T;
}

// Compare canonical evidence so retries with reordered JSON properties are idempotent.
export function lateResolutionAction(record: LateCommandRecord, resolution: LateResolution) {
  const { state, evidence } = resolution;
  if (state !== 'confirmed' && state !== 'rejected' && state !== 'reconciled') return 'invalid';
  const digest = evidenceDigest(evidence);
  if (record.state === 'confirmed' || record.state === 'rejected' || record.state === 'reconciled') {
    if (state === record.state && digest === evidenceDigest(record.evidence)) return 'repeat';
    return record.conflictAudit?.some(item => item.action === 'conflict' && item.state === state &&
      evidenceDigest(item.evidence) === digest) ? 'ignore' : 'conflict';
  }
  if (record.state === 'unknown_escalated') return state === 'reconciled' ? 'audit' : 'invalid';
  if (record.state === 'prepared' && state !== 'rejected') return 'invalid';
  return 'settle';
}

const lateOperationSelect = `SELECT ${lateCommandColumns}, instance_id AS instanceId,
  subscription_id AS subscriptionId FROM operation_late_states`;
const lateUnknown = json({ code: 'outcome_unknown', message: 'provider submission requires reconciliation' });

export const GC_QUERY_KINDS = Object.freeze([
  'read', 'getContextUsage', 'listModels', 'listArtifacts', 'readArtifact', 'inspectTurnResidual',
]);
export const OFFLINE_QUERY_RETIREMENT_SOURCE = 'offline_query_retirement';
export const queryKindParameters = GC_QUERY_KINDS.map(() => '?').join(', ');
export const terminalQueryFilter = `state = 'terminal' AND kind IN (${queryKindParameters}) AND updated_at <= ?
  AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at
  AND CASE WHEN json_valid(receipt_json) THEN json_extract(receipt_json, '$.source') IS NOT ? ELSE 0 END`;
export const queryPageSql = 'SELECT operation_id FROM operations WHERE operation_id > ? ORDER BY operation_id LIMIT ?';
export function ensureReconciliationAuditTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS reconciliation_audit (
    audit_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, digest TEXT NOT NULL,
    previous_updated_at TEXT NOT NULL, previous_error_json TEXT NOT NULL, receipt_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL, run_id TEXT NOT NULL, policy_version TEXT NOT NULL, outcome TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
}
interface PruneOptions { minAgeMs: number; batchSize: number; maxBatches: number }
export function pruneTerminalQueryOperations(db: DatabaseSync, options: PruneOptions): number {
  const { minAgeMs, batchSize, maxBatches } = options;
  const cutoff = new Date(Date.now() - counter(minAgeMs, 'minAgeMs')).toISOString();
  counter(batchSize, 'batchSize', 1);
  counter(maxBatches, 'maxBatches', 1);
  ensureReconciliationAuditTable(db);
  const page = db.prepare(queryPageSql);
  const remove = db.prepare(`DELETE FROM operations WHERE operation_id > ? AND operation_id <= ?
    AND ${terminalQueryFilter}
    AND NOT EXISTS (SELECT 1 FROM reconciliation_audit a WHERE a.operation_id = operations.operation_id)`);
  let cursor = '', deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const count = transaction(db, () => {
      const rows = page.all(cursor, batchSize);
      const last = rows.at(-1);
      if (last) {
        const end = string(last.operation_id, 'operation ID');
        deleted += Number(remove.run(cursor, end, ...GC_QUERY_KINDS, cutoff, OFFLINE_QUERY_RETIREMENT_SOURCE).changes);
        cursor = end;
      }
      return rows.length;
    });
    if (count < batchSize) break;
  }
  return deleted;
}
interface Retirement {
  operationId: string; kind: string; digest: string; updatedAt: string; errorJson: string;
  evidence: unknown; runId: string; minAgeMs: number;
}
export function reconcileStaleUnknownQuery(db: DatabaseSync, params: Retirement): void {
  const { operationId, kind, digest, updatedAt, errorJson, evidence, runId, minAgeMs } = params;
  const timestamp = Date.parse(updatedAt);
  if (!GC_QUERY_KINDS.includes(kind) || !Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== updatedAt
      || Date.now() - timestamp < counter(minAgeMs, 'minAgeMs', 3_600_000)) {
    throw new Error('operation is not an eligible stale query');
  }
  parseJson(errorJson);
  const receipt = json({
    providerRejection: { code: 'outcome_unknown', message: 'Query result unavailable after offline maintenance' },
    source: OFFLINE_QUERY_RETIREMENT_SOURCE,
  });
  transaction(db, () => {
    ensureReconciliationAuditTable(db);
    const result = db.prepare(`UPDATE operations SET state='terminal', receipt_json=?, error_json=NULL, updated_at=?
      WHERE operation_id=? AND digest=? AND kind=? AND state='unknown' AND updated_at=?`)
      .run(receipt, now(), operationId, digest, kind, updatedAt);
    if (result.changes !== 1) throw new Error('stale query CAS failed');
    db.prepare('INSERT INTO reconciliation_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), operationId, kind, digest, updatedAt, errorJson, receipt, json(evidence), runId,
        'slice-1a-v1', 'outcome_unknown', now());
  });
}
const fileStat = (path: string) => statSync(path, { throwIfNoEntry: false, bigint: true });
const fileVersion = (s: ReturnType<typeof fileStat>) => s && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const spaceAvailable = (dir: string) => {
  const { bavail, bsize } = statfsSync(dir, { bigint: true });
  return bavail * bsize;
};
const spaceReserve = 64n * 1024n * 1024n;
export function inspectReadOnly<T>(path: string, read: (db: DatabaseSync) => T, live = false): T {
  const readAt = (source: string | URL) => {
    using db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    db.exec('PRAGMA query_only = ON');
    return read(db);
  };
  const walPath = path + '-wal', wal = fileStat(walPath), shm = fileStat(path + '-shm');
  const main = statSync(path, { bigint: true });
  if (live) {
    try { return readAt(path); }
    catch (error) {
      // SQLITE_READONLY_RECOVERY on a WAL left by a dead writer.
      if (!wal?.size || (error as { errcode?: number }).errcode !== 264) throw error;
    }
  }
  const mainVersion = fileVersion(main), walVersion = fileVersion(wal);
  const verify = () => {
    if (mainVersion !== fileVersion(fileStat(path)) || walVersion !== fileVersion(fileStat(walPath))) throw new Error('database changed during inspection');
  };
  if (!live && !wal?.size && !shm) {
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    const result = readAt(url);
    verify();
    if (!fileStat(path + '-shm')) return result;
    throw new Error('database became live during inspection');
  }
  if (spaceAvailable(tmpdir()) < main.size + (wal?.size ?? 0n) + spaceReserve) throw new Error('insufficient inspection space');
  const temp = mkdtempSync(join(tmpdir(), 'session-host-inspect-'));
  try {
    const copy = join(temp, 'inspection.sqlite');
    copyFileSync(path, copy);
    if (wal) copyFileSync(walPath, copy + '-wal');
    verify();
    return readAt(copy);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
interface CompactOptions { freelistThresholdBytes: number; maxMainBytesForVacuum: number; checkpointOnly?: boolean }
export function requireVacuumSpace(path: string, destination = dirname(path)): void {
  const required = 2n * statSync(path, { bigint: true }).size + (fileStat(path + '-wal')?.size ?? 0n) + spaceReserve;
  const temp = process.env.SQLITE_TMPDIR || process.env.TMPDIR || '/var/tmp';
  if ([dirname(path), destination, fileStat(temp)?.isDirectory() ? temp : tmpdir()].some(dir => spaceAvailable(dir) < required)) {
    throw new Error('insufficient space for journal VACUUM');
  }
}
export function compact(db: DatabaseSync, path: string, options: CompactOptions): string {
  const tooLarge = () => statSync(path, { bigint: true }).size > options.maxMainBytesForVacuum;
  if ((!options.checkpointOnly && tooLarge()) || (fileStat(path + '-wal')?.size ?? 0n) > options.maxMainBytesForVacuum) {
    return 'deferred_to_offline_gc';
  }
  const checkpoint = () => {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) throw new Error('journal checkpoint is busy');
  };
  checkpoint();
  if (options.checkpointOnly) return 'checkpointed';
  if (tooLarge()) return 'deferred_to_offline_gc';
  const pages = counter(db.prepare('PRAGMA freelist_count').get()?.freelist_count, 'freelist count');
  const pageSize = counter(db.prepare('PRAGMA page_size').get()?.page_size, 'page size', 1);
  if (pages * pageSize < options.freelistThresholdBytes) return 'checkpointed';
  requireVacuumSpace(path);
  db.exec('VACUUM');
  checkpoint();
  return 'compacted';
}
export class SessionHostJournal {
  readonly path: string;
  private readonly db: DatabaseSync;
  private previousInstanceCleanlyRetired = false;

  constructor(stateDir: string, key: string) {
    // Apply the same key validation even when opening a journal without the launcher.
    runtimePaths('/', key);
    this.path = join(stateDir, 'session-host', key, 'journal.sqlite');
    this.db = openHostDatabase(this.path);
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS operations (
          operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
          receipt_json TEXT, error_json TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS operation_late_states (
          operation_id TEXT PRIMARY KEY, parent_operation_id TEXT, kind TEXT NOT NULL,
          business_digest TEXT NOT NULL, wire_digest TEXT NOT NULL, instance_id TEXT NOT NULL,
          subscription_id TEXT, target_turn_id TEXT, state TEXT NOT NULL ${lateStateCheck},
          rpc_deadline_ms INTEGER NOT NULL, reconcile_deadline_ms INTEGER NOT NULL,
          evidence_json TEXT, conflict_audit_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS unacked_events (
          seq INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, payload_json TEXT NOT NULL,
          is_terminal INTEGER NOT NULL CHECK(is_terminal IN (0, 1)), created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS host_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS host_retirements (
          retire_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, subscription_id TEXT,
          final_seq INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('draining','barrier_ready','cold','confirmed')),
          reason TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  prepareLateOperation(intent: LateOperationIntent): { created: boolean; operation: OperationLateRecord } {
    return transaction(this.db, () => {
      const validated = validateLateIntent(intent);
      const { operationId, kind, businessDigest, wireDigest, rpcDeadlineMs, reconcileDeadlineMs, parentOperationId, targetTurnId } = validated;
      const instanceId = string(intent.instanceId, 'instanceId');
      const subscriptionId = optionalString(intent.subscriptionId, 'subscriptionId');
      const previous = this.getLateOperation(operationId);
      if (previous) {
        if (!sameLateIntent(previous, validated)) throw new HostError('invalid_request', 'operation ID business intent mismatch');
        return { created: false, operation: previous };
      }
      if (this.getOperation(operationId)) throw new HostError('invalid_request', 'operation ID already exists in v1 journal');
      const timestamp = now();
      this.insertPreparedOperation(operationId, wireDigest, kind, timestamp);
      this.db.prepare(`INSERT INTO operation_late_states VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, NULL, NULL, ?, ?)`)
        .run(operationId, parentOperationId, kind, businessDigest, wireDigest, instanceId, subscriptionId, targetTurnId,
          rpcDeadlineMs, reconcileDeadlineMs, timestamp, timestamp);
      return { created: true, operation: this.getLateOperation(operationId)! };
    });
  }

  markLateOperationSubmitted(operationId: string): void {
    this.advanceLateOperation(operationId, 'prepared', 'submitted',
      () => this.changeOperation(operationId, 'submitted', null, null, "'prepared'"));
  }
  markLateOperationWaiting(operationId: string): void {
    this.advanceLateOperation(operationId, 'submitted', 'waiting_late_result', () => this.projectLateUnknown(operationId));
  }
  private advanceLateOperation(operationId: string, from: LateCommandState, to: LateCommandState, project: () => void): void {
    transaction(this.db, () => {
      const state = this.getLateOperation(string(operationId, 'operationId'))?.state;
      if (state === to) return;
      if (state !== from) throw new HostError('invalid_request', 'invalid late operation state transition');
      project();
      this.db.prepare('UPDATE operation_late_states SET state=?, updated_at=? WHERE operation_id=?').run(to, now(), operationId);
    });
  }

  reconcileLateOperation(resolution: OperationLateResolution): OperationLateRecord {
    object(resolution);
    return transaction(this.db, () => {
      const { operationId, businessDigest, instanceId, subscriptionId, targetTurnId, state, evidence, v1Receipt } = resolution;
      const subscription = optionalString(subscriptionId, 'subscriptionId'), turn = optionalString(targetTurnId, 'targetTurnId');
      const record = this.getLateOperation(string(operationId, 'operationId'));
      if (!record || record.businessDigest !== hex(businessDigest, 'businessDigest') || record.instanceId !== string(instanceId, 'instanceId') ||
          record.subscriptionId !== subscription || record.targetTurnId !== turn) {
        throw new HostError('invalid_request', 'late operation evidence identity mismatch');
      }
      const action = lateResolutionAction(record, resolution);
      if (action === 'invalid') throw new HostError('invalid_request', 'invalid late operation settlement');
      if (action === 'repeat' || action === 'ignore') return record;
      if (action === 'conflict' || action === 'audit') {
        this.db.prepare(`UPDATE operation_late_states SET updated_at=?, conflict_audit_json=
          json_insert(coalesce(conflict_audit_json,'[]'),'$[#]',json(?)) WHERE operation_id=?`)
          .run(now(), json({ action, previousState: record.state, state, evidence }), operationId);
      }
      if (action === 'conflict') return this.getLateOperation(operationId)!;
      if (v1Receipt === undefined) throw new HostError('invalid_request', 'missing v1 receipt');
      if (state === 'rejected') {
        const rejection = object(object(v1Receipt).providerRejection);
        if (typeof rejection.code !== 'string' || !Object.hasOwn(errorDefaults, rejection.code) ||
            (rejection.message !== undefined && typeof rejection.message !== 'string')) {
          throw new HostError('invalid_request', 'invalid v1 provider rejection');
        }
      }
      const allowed = record.state === 'prepared' ? "'prepared'" : "'submitted', 'unknown'";
      this.changeOperation(operationId, 'terminal', json(v1Receipt), null, allowed);
      if (this.getOperation(operationId)?.state !== 'terminal') throw new Error('missing terminal v1 projection');
      this.db.prepare('UPDATE operation_late_states SET state=?, evidence_json=?, updated_at=? WHERE operation_id=?')
        .run(state, json(evidence), now(), operationId);
      return this.getLateOperation(operationId)!;
    });
  }

  private projectLateUnknown(operationId: string): void {
    const state = this.getOperation(operationId)?.state;
    if (state === 'unknown') return;
    if (state !== 'submitted') throw new HostError('invalid_request', 'invalid late operation v1 projection');
    this.changeOperation(operationId, 'unknown', null, lateUnknown, "'submitted'");
  }

  private expireLateOperations(nowMs: number): OperationLateRecord[] {
    const rows = this.db.prepare(`UPDATE operation_late_states SET state='unknown_escalated', updated_at=?
      WHERE state IN ('submitted','waiting_late_result') AND reconcile_deadline_ms<=? RETURNING operation_id`).all(now(), nowMs);
    return rows.map(row => {
      const id = string(row.operation_id, 'operationId');
      this.projectLateUnknown(id);
      return this.getLateOperation(id)!;
    });
  }

  escalateExpiredLateOperations(nowMs: number): OperationLateRecord[] {
    return transaction(this.db, () => this.expireLateOperations(counter(nowMs, 'nowMs')));
  }
  getLateOperation(operationId: string): OperationLateRecord | undefined {
    return SessionHostJournal.readLateOperation(this.db, operationId);
  }
  listActiveLateOperations(): OperationLateRecord[] {
    return this.db.prepare(`${lateOperationSelect} WHERE state NOT IN (${settledLateStates}) ORDER BY operation_id`)
      .all().map(decodeLateCommand<OperationLateRecord>);
  }
  private static readLateOperation(db: DatabaseSync, operationId: string): OperationLateRecord | undefined {
    const row = db.prepare(`${lateOperationSelect} WHERE operation_id=?`).get(operationId);
    return row && decodeLateCommand<OperationLateRecord>(row);
  }

  static readLateOperationReadOnly(stateDir: string, key: string, operationId: string): OperationLateRecord | undefined {
    return this.inspectJournal(stateDir, key, db =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operation_late_states'").get()
        ? this.readLateOperation(db, operationId) : undefined);
  }

  prepareOperation(operationId: string, digest: string, kind: string): { created: boolean; operation: StoredOperation } {
    return transaction(this.db, () => {
      const previous = this.getOperation(operationId);
      if (previous) {
        if (previous.digest !== digest) throw new HostError('invalid_request', 'operation ID digest mismatch');
        return { created: false, operation: previous };
      }
      this.insertPreparedOperation(operationId, digest, kind, now());
      return { created: true, operation: { state: 'prepared', digest } };
    });
  }

  private insertPreparedOperation(operationId: string, digest: string, kind: string, timestamp: string): void {
    this.db.prepare("INSERT INTO operations VALUES (?, ?, ?, 'prepared', NULL, NULL, ?)")
      .run(string(operationId, 'operationId'), hex(digest, 'digest'), string(kind, 'kind'), timestamp);
  }

  markOperationSubmitted(operationId: string): void {
    this.changeLegacyOperation(operationId, 'submitted', null, "'prepared'");
  }

  markOperationTerminal(operationId: string, receipt: unknown): void {
    this.changeLegacyOperation(operationId, 'terminal', receipt, "'submitted', 'unknown'");
  }

  markOperationUnknown(operationId: string, error: unknown): void {
    this.changeLegacyOperation(operationId, 'unknown', error, "'submitted'");
  }

  private changeLegacyOperation(operationId: string, state: OperationState, payload: unknown, allowed: string): void {
    transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM operation_late_states WHERE operation_id=?').get(operationId)) {
        throw new HostError('invalid_request', 'late-managed operation must use late state methods');
      }
      this.changeOperation(operationId, state, state === 'terminal' ? json(payload) : null,
        state === 'unknown' ? json(payload) : null, allowed);
    });
  }

  private changeOperation(operationId: string, state: OperationState, receipt: string | null, error: string | null, allowed: string): void {
    const update = this.db.prepare(`UPDATE operations SET state = ?, receipt_json = ?, error_json = ?, updated_at = ?
      WHERE operation_id = ? AND state IN (${allowed})`).run(state, receipt, error, now(), operationId);
    if (update.changes !== 1) throw new Error('invalid operation state transition');
  }

  getOperation(operationId: string): StoredOperation | undefined { return SessionHostJournal.readOperation(this.db, operationId); }

  private static readOperation(db: DatabaseSync, operationId: string): StoredOperation | undefined {
    const row = db.prepare('SELECT * FROM operations WHERE operation_id = ?').get(operationId);
    if (!row) return undefined;
    const state = string(row.state, 'operation state');
    if (state !== 'prepared' && state !== 'submitted' && state !== 'terminal' && state !== 'unknown') {
      throw new Error('invalid journal operation state');
    }
    if ((state === 'terminal') !== (row.receipt_json !== null) || (state === 'unknown') !== (row.error_json !== null)) {
      throw new Error('operation state is inconsistent with its receipt or error');
    }
    return {
      state, digest: hex(row.digest, 'operation digest'),
      ...(row.receipt_json === null ? {} : { receipt: parseJson(String(row.receipt_json)) }),
      ...(row.error_json === null ? {} : { error: parseJson(String(row.error_json)) }),
    };
  }

  static readOperationReadOnly(stateDir: string, key: string, operationId: string): StoredOperation | undefined {
    return this.inspectJournal(stateDir, key, db => this.readOperation(db, operationId));
  }

  private static inspectJournal<T>(stateDir: string, key: string, read: (db: DatabaseSync) => T): T | undefined {
    runtimePaths('/', key);
    const path = join(stateDir, 'session-host', key, 'journal.sqlite');
    try {
      privateDirectory(dirname(path));
      closeSync(openPrivateFile(path, constants.O_RDONLY));
      return inspectReadOnly(path, read, true);
    } catch (error) { if (errno(error, 'ENOENT') && !fileStat(path)) return undefined; throw error; }
  }

  pruneTerminalQueryOperations(options: PruneOptions): number {
    this.db.exec('PRAGMA busy_timeout = 0');
    try { return pruneTerminalQueryOperations(this.db, options); }
    finally { this.db.exec('PRAGMA busy_timeout = 5000'); }
  }
  reconcileStaleUnknownQuery(params: Retirement): void { reconcileStaleUnknownQuery(this.db, params); }
  compact(options: CompactOptions): string { return compact(this.db, this.path, options); }

  compactOnShutdown(options: CompactOptions): string {
    this.db.exec('PRAGMA busy_timeout = 0');
    try { return this.compact(options); }
    finally { this.db.exec('PRAGMA busy_timeout = 5000'); }
  }

  hasUnknownOperations(): boolean {
    return this.db.prepare("SELECT 1 FROM operations WHERE state IN ('unknown', 'submitted') LIMIT 1").get() !== undefined;
  }

  hasBlockingOperations(nowMs = Date.now(), staleUnknownQueryMs = 300_000): boolean {
    if (this.db.prepare("SELECT 1 FROM operations WHERE state = 'submitted' LIMIT 1").get() !== undefined) return true;
    if (this.db.prepare("SELECT 1 FROM operation_late_states WHERE state IN ('prepared', 'submitted', 'waiting_late_result') LIMIT 1").get() !== undefined) return true;
    const cutoff = new Date(counter(nowMs, 'nowMs') - counter(staleUnknownQueryMs, 'staleUnknownQueryMs')).toISOString();
    const staleSafeKinds = [...GC_QUERY_KINDS, 'resume'];
    const placeholders = staleSafeKinds.map(() => '?').join(', ');
    return this.db.prepare(`SELECT 1 FROM operations o
      LEFT JOIN operation_late_states l ON l.operation_id = o.operation_id
      WHERE o.state = 'unknown'
        AND COALESCE(l.state, '') <> 'unknown_escalated'
        AND NOT (o.kind IN (${placeholders}) AND o.updated_at <= ? AND strftime('%Y-%m-%dT%H:%M:%fZ', o.updated_at) = o.updated_at)
      LIMIT 1`).get(...staleSafeKinds, cutoff) !== undefined;
  }

  getAckedSeq(): number {
    return counter(this.getState('ackedSeq') ?? 0, 'ackedSeq');
  }

  getState(key: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM host_state WHERE key = ?').get(key);
    return row ? parseJson(String(row.value_json)) : undefined;
  }

  setStates(entries: Readonly<Record<string, unknown>>): void {
    transaction(this.db, () => {
      for (const [key, value] of Object.entries(entries)) this.setState(key, value);
    });
  }

  private setState(key: string, value: unknown): void {
    this.db.prepare(`INSERT INTO host_state VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json, updated_at = excluded.updated_at`).run(key, json(value), now());
  }

  beginRetirement(intent: RetirementIntent): void {
    const timestamp = now();
    if (this.db.prepare(`INSERT INTO host_retirements VALUES (?, ?, ?, ?, 'draining', ?, ?, ?)
      ON CONFLICT(retire_id) DO NOTHING`).run(string(intent.retireId, 'retireId'), string(intent.instanceId, 'instanceId'),
      optionalString(intent.subscriptionId, 'subscriptionId'), counter(intent.finalSeq, 'finalSeq'),
      string(intent.reason, 'reason'), timestamp, timestamp).changes !== 1) {
      throw new HostError('invalid_request', 'retirement ID already exists');
    }
  }

  markRetirementBarrierReady(retireId: string, instanceId: string, finalSeq: number): boolean {
    return this.db.prepare(`UPDATE host_retirements SET state='barrier_ready', updated_at=?
      WHERE retire_id=? AND instance_id=? AND final_seq=? AND state='draining'`)
      .run(now(), retireId, instanceId, finalSeq).changes === 1;
  }

  markRetirementCold(retireId: string, instanceId: string, finalSeq: number): boolean {
    return this.db.prepare(`UPDATE host_retirements SET state='cold', updated_at=?
      WHERE retire_id=? AND instance_id=? AND final_seq=? AND state IN ('draining','barrier_ready')`)
      .run(now(), retireId, instanceId, finalSeq).changes === 1;
  }

  abortRetirement(retireId: string, instanceId: string): void {
    this.db.prepare("DELETE FROM host_retirements WHERE retire_id=? AND instance_id=? AND state IN ('draining','barrier_ready')")
      .run(retireId, instanceId);
  }

  getLatestRetirement(): HostRetirementRecord | undefined {
    return SessionHostJournal.readLatestRetirement(this.db);
  }

  static readLatestRetirementReadOnly(stateDir: string, key: string): HostRetirementRecord | undefined {
    return this.inspectJournal(stateDir, key, db =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_retirements'").get()
        ? this.readLatestRetirement(db) : undefined);
  }

  private static readLatestRetirement(db: DatabaseSync): HostRetirementRecord | undefined {
    const row = db.prepare('SELECT * FROM host_retirements ORDER BY rowid DESC LIMIT 1').get();
    if (!row) return undefined;
    const state = row.state;
    if (state !== 'draining' && state !== 'barrier_ready' && state !== 'cold' && state !== 'confirmed') {
      throw new Error('invalid host retirement state');
    }
    return {
      retireId: string(row.retire_id, 'retireId'), instanceId: string(row.instance_id, 'instanceId'),
      subscriptionId: optionalString(row.subscription_id, 'subscriptionId'), finalSeq: counter(row.final_seq, 'finalSeq'),
      state, reason: string(row.reason, 'reason'), createdAt: string(row.created_at, 'createdAt'),
      updatedAt: string(row.updated_at, 'updatedAt'),
    };
  }

  wasPreviousInstanceCleanlyRetired(): boolean {
    return this.previousInstanceCleanlyRetired;
  }

  beginInstance(instanceId: string): number {
    const result = transaction(this.db, () => {
      const previous = this.getState('instanceId');
      if (previous === instanceId) throw new Error('host instance ID must never be reused');
      const latest = this.getLatestRetirement();
      const clean = latest !== undefined && latest.instanceId === previous && (latest.state === 'cold' || latest.state === 'confirmed');
      this.db.prepare("DELETE FROM host_retirements WHERE instance_id<>? AND state IN ('draining','barrier_ready')").run(instanceId);
      const events = this.listUnackedEvents();
      if (events.some(event => event.instanceId !== previous)) throw new Error('mixed journal instances');
      this.db.prepare('DELETE FROM unacked_events').run();
      let seq = 0;
      // Reissue durable, unacked observations in their original order under the new instance cursor.
      for (const event of events) this.insertEvent({ ...event, instanceId, seq: ++seq });
      const interrupted = this.db.prepare("UPDATE operation_late_states SET state='waiting_late_result', updated_at=? WHERE state='submitted' RETURNING operation_id").all(now());
      for (const row of interrupted) this.projectLateUnknown(string(row.operation_id, 'operationId'));
      this.db.prepare("UPDATE operations SET state = 'unknown', error_json = ?, updated_at = ? WHERE state = 'submitted'")
        .run(json({ code: 'outcome_unknown', message: 'host exited after submission' }), now());
      this.expireLateOperations(Date.now());
      this.setState('instanceId', instanceId);
      this.setState('ackedSeq', 0);
      return { seq, clean };
    });
    this.previousInstanceCleanlyRetired = result.clean;
    return result.seq;
  }

  recordUnackedEvent(event: JournalEvent, state?: unknown): void {
    transaction(this.db, () => {
      if (this.getState('instanceId') !== event.instanceId) throw new HostError('fenced', 'journal instance changed');
      this.insertEvent(event);
      if (state !== undefined) this.setState('snapshot', state);
    });
  }

  private insertEvent(event: JournalEvent): void {
    this.db.prepare('INSERT INTO unacked_events VALUES (?, ?, ?, ?, ?)').run(
      counter(event.seq, 'seq', 1), string(event.instanceId, 'instanceId'), json(event.observation),
      Number(event.terminal), now(),
    );
  }

  ackUpTo(instanceId: string, seq: number): number {
    return transaction(this.db, () => {
      counter(seq, 'seq');
      if (this.getState('instanceId') !== instanceId) throw new HostError('fenced', 'journal instance changed');
      const ackedSeq = Math.max(counter(this.getState('ackedSeq'), 'ackedSeq'), seq);
      this.db.prepare('DELETE FROM unacked_events WHERE instance_id = ? AND seq <= ?').run(instanceId, ackedSeq);
      this.setState('ackedSeq', ackedSeq);
      return ackedSeq;
    });
  }

  listUnackedEvents(instanceId?: string, barrierSeq = Number.MAX_SAFE_INTEGER): JournalEvent[] {
    return this.db.prepare(`SELECT * FROM unacked_events WHERE (? IS NULL OR instance_id = ?) AND seq <= ? ORDER BY seq`)
      .all(instanceId ?? null, instanceId ?? null, barrierSeq).map(row => ({
        seq: counter(row.seq, 'seq', 1), instanceId: string(row.instance_id, 'instanceId'),
        observation: parseJson(String(row.payload_json)), terminal: row.is_terminal === 1,
      }));
  }

  hasUnackedTerminal(): boolean {
    return this.db.prepare('SELECT 1 FROM unacked_events WHERE is_terminal = 1 LIMIT 1').get() !== undefined;
  }

  hasUnackedEvents(instanceId?: string): boolean {
    return this.db.prepare('SELECT 1 FROM unacked_events WHERE (? IS NULL OR instance_id = ?) LIMIT 1')
      .get(instanceId ?? null, instanceId ?? null) !== undefined;
  }
}
