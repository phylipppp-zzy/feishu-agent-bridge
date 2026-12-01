import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { counter, errno, HostError, hex, json, openPrivateFile, parseJson, privateDirectory, runtimePaths, string } from './protocol.js';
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

const now = () => new Date().toISOString();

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
        CREATE TABLE IF NOT EXISTS unacked_events (
          seq INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, payload_json TEXT NOT NULL,
          is_terminal INTEGER NOT NULL CHECK(is_terminal IN (0, 1)), created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS host_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  prepareOperation(operationId: string, digest: string, kind: string): { created: boolean; operation: StoredOperation } {
    return transaction(this.db, () => {
      const previous = this.getOperation(operationId);
      if (previous) {
        if (previous.digest !== digest) throw new HostError('invalid_request', 'operation ID digest mismatch');
        return { created: false, operation: previous };
      }
      this.db.prepare("INSERT INTO operations VALUES (?, ?, ?, 'prepared', NULL, NULL, ?)")
        .run(string(operationId, 'operationId'), hex(digest, 'digest'), string(kind, 'kind'), now());
      return { created: true, operation: { state: 'prepared', digest } };
    });
  }

  markOperationSubmitted(operationId: string): void {
    this.changeOperation(operationId, 'submitted', null, null, "'prepared'");
  }

  markOperationTerminal(operationId: string, receipt: unknown): void {
    const encoded = json(receipt);
    this.changeOperation(operationId, 'terminal', encoded, null, "'submitted', 'unknown'");
  }

  markOperationUnknown(operationId: string, error: unknown): void {
    this.changeOperation(operationId, 'unknown', null, json(error), "'submitted'");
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
    runtimePaths('/', key);
    const path = join(stateDir, 'session-host', key, 'journal.sqlite');
    try {
      privateDirectory(dirname(path));
      closeSync(openPrivateFile(path, constants.O_RDONLY));
      return inspectReadOnly(path, db => SessionHostJournal.readOperation(db, operationId), true);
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

  beginInstance(instanceId: string): number {
    return transaction(this.db, () => {
      const previous = this.getState('instanceId');
      if (previous === instanceId) throw new Error('host instance ID must never be reused');
      const events = this.listUnackedEvents();
      if (events.some(event => event.instanceId !== previous)) throw new Error('mixed journal instances');
      this.db.prepare('DELETE FROM unacked_events').run();
      let seq = 0;
      // Reissue durable, unacked observations in their original order under the new instance cursor.
      for (const event of events) this.insertEvent({ ...event, instanceId, seq: ++seq });
      this.db.prepare("UPDATE operations SET state = 'unknown', error_json = ?, updated_at = ? WHERE state = 'submitted'")
        .run(json({ code: 'outcome_unknown', message: 'host exited after submission' }), now());
      this.setState('instanceId', instanceId);
      this.setState('ackedSeq', 0);
      return seq;
    });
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
}
