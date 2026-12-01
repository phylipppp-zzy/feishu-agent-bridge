import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  compact, GC_QUERY_KINDS, inspectReadOnly, OFFLINE_QUERY_RETIREMENT_SOURCE, pruneTerminalQueryOperations,
  queryKindParameters, reconcileStaleUnknownQuery, requireVacuumSpace, terminalQueryFilter,
} from './journal.js';
import { acquireFileLock, isStampedProcessAlive, processStamp, sessionHostUnit } from './launcher.js';
import {
  checkPrivateSocket, counter, currentUid, errno, openPrivateFile, parseJson, privateDirectory, readMetadata, runtimePaths, string,
} from './protocol.js';
import { parseRunnerState } from './server.js';

interface MaintenanceOptions {
  stateDir: string; runtimeDir: string; key: string; apply?: boolean;
  queryRetentionHours?: number; reconcileStaleUnknown?: boolean; minUnknownAgeHours?: number;
  coreDb?: string; procRoot?: string; backupDir?: string; fullBackup?: boolean; auditJsonl?: string;
}
const hour = 3_600_000;
const hasTable = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function integrity(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') throw new Error('SQLite integrity_check failed');
}
function socketIsLive(path: string): Promise<boolean> {
  try { checkPrivateSocket(path); }
  catch (error) { if (errno(error, 'ENOENT')) return Promise.resolve(false); throw error; }
  return new Promise((done, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(500, () => { socket.destroy(); reject(new Error('socket visibility timed out')); });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', error => {
      if (errno(error, 'ECONNREFUSED') || errno(error, 'ENOENT')) done(false);
      else reject(error);
    });
  });
}
async function unitIsLive(unit: string, registered: boolean): Promise<boolean> {
  const runtime = '/run/user/' + currentUid();
  let stdout: string;
  try {
    stdout = await new Promise((done, reject) => execFile('/usr/bin/systemctl',
      ['--user', 'show', '-p', 'LoadState', '-p', 'ActiveState', unit],
      { timeout: 1500, env: { ...process.env, XDG_RUNTIME_DIR: runtime } }, (error, output, stderr) =>
        error ? reject(Object.assign(error, { stdout: output, stderr })) : done(output)));
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string };
    const busError = /failed to (?:connect to|open) .*bus/i.test(result.stderr ?? '');
    if (busError && (registered || lstatSync(join(runtime, 'bus'), { throwIfNoEntry: false }))) throw error;
    if (busError || /^LoadState=not-found$/m.test(result.stdout ?? '')) return false;
    throw error;
  }
  if (/^(?:LoadState=not-found|ActiveState=(?:inactive|failed))$/m.test(stdout)) return false;
  if (/^ActiveState=(?:active|activating|deactivating|reloading|refreshing|maintenance)$/m.test(stdout)) return true;
  throw new Error('systemd unit state unverified');
}
const exited = (error: unknown) => errno(error, 'ENOENT') || errno(error, 'ESRCH');
function capPermitted(statusPath: string): bigint | null {
  try {
    const match = /^CapPrm:\s*([0-9a-fA-F]+)\s*$/m.exec(readFileSync(statusPath, 'utf8'));
    return match ? BigInt('0x' + match[1]) : null;
  } catch { return null; }
}
function procCoverage(root: string, nativeId: string): number {
  if (process.platform !== 'linux' || nativeId !== basename(nativeId)) throw new Error('AGY procfs coverage unverified');
  if (root === '/proc' && (readlinkSync('/proc/self') !== String(process.pid)
      || !readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line =>
        line.split(' ')[4] === '/proc' && line.includes(' - proc ')))) throw new Error('procfs mount unverified');
  const pids = readdirSync(root).filter(name => /^\d+$/.test(name));
  const self = String(process.pid), uid = currentUid(), selfCap = capPermitted(join(root, 'self/status')) ?? 0n;
  const targets = new Set(['.db', '.db-wal', '.db-shm'].map(suffix => nativeId + suffix));
  let readable = 0, sawSelf = false;
  for (const pid of pids) {
    const dir = join(root, pid), fds = join(dir, 'fd');
    try {
      if ((pid === '1' && pid !== self) || lstatSync(dir).uid !== uid) continue;
      const stat = readFileSync(join(dir, 'stat'), 'utf8'), end = stat.lastIndexOf(')');
      if (end < 0 || !/^ [A-Za-z] /.test(stat.slice(end + 1))) throw new Error('invalid proc stat');
      if (/[ZX]/.test(stat[end + 2]!)) continue;
      try {
        for (const fd of readdirSync(fds)) {
          try {
            if (targets.has(basename(readlinkSync(join(fds, fd))).replace(/ \(deleted\)$/, ''))) throw new Error('AGY database has a live holder');
          } catch (error) { if (!exited(error)) throw error; }
        }
      } catch (error) {
        const cap = capPermitted(join(dir, 'status'));
        const priv = lstatSync(fds).uid !== uid || (cap !== null && (cap & ~selfCap) !== 0n);
        const comm = errno(error, 'EACCES') && priv ? readFileSync(join(dir, 'comm'), 'utf8').trim() : '';
        if (comm && !/agy|antigravity/i.test(comm)) continue;
        throw error;
      }
      readable++;
      if (pid === self) sawSelf = true;
    } catch (error) { if (!exited(error) || lstatSync(dir, { throwIfNoEntry: false })) throw error; }
  }
  if (!sawSelf) throw new Error('self PID missing or unreadable in procfs');
  return readable;
}
function jsonText(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.includes('\0')) throw new Error('invalid journal JSON field');
  return value;
}
function safetyBackup(db: DatabaseSync, root: string, path: string, full: boolean): string {
  const dir = mkdtempSync(join(root, 'journal-gc-'));
  chmodSync(dir, 0o700);
  const file = join(dir, 'safety.json');
  const fd = openSync(file, 'wx+', 0o600);
  try {
    const hash = createHash('sha256');
    const write = (value: string) => { writeFileSync(fd, value); hash.update(value); };
    write('{');
    for (const [index, table] of ['operations', 'host_state', 'unacked_events', 'reconciliation_audit'].entries()) {
      write((index ? ',' : '') + JSON.stringify(table) + ':[');
      let separator = '';
      if (table !== 'reconciliation_audit' || hasTable(db, table)) {
        const rows = table === 'operations' ? db.prepare(`SELECT * FROM operations WHERE kind NOT IN (${queryKindParameters})
          OR state <> 'terminal' OR CASE WHEN json_valid(receipt_json) THEN json_extract(receipt_json, '$.source') = ? ELSE 0 END`)
          .iterate(...GC_QUERY_KINDS, OFFLINE_QUERY_RETIREMENT_SOURCE) : db.prepare('SELECT * FROM ' + table).iterate();
        for (const row of rows) { write(separator + JSON.stringify(row)); separator = ','; }
      }
      write(']');
    }
    write('}\n');
    fsyncSync(fd);
    const readBack = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    for (let offset = 0, bytes; (bytes = readSync(fd, buffer, 0, buffer.length, offset)) > 0; offset += bytes) {
      readBack.update(buffer.subarray(0, bytes));
    }
    if (readBack.digest('hex') !== hash.digest('hex')) throw new Error('journal safety backup verification failed');
  } finally { closeSync(fd); }
  if (full) {
    requireVacuumSpace(path, dir);
    const destination = join(dir, 'journal.sqlite');
    closeSync(openSync(destination, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(destination);
    inspectReadOnly(destination, integrity);
  }
  for (const target of [...(full ? [join(dir, 'journal.sqlite')] : []), dir, root]) {
    const handle = openSync(target, 'r');
    try { fsyncSync(handle); } finally { closeSync(handle); }
  }
  return file;
}
function retire(db: DatabaseSync, options: MaintenanceOptions, provider: string, nativeId: string | null, age: number) {
  const candidates = db.prepare(`SELECT * FROM operations WHERE state='unknown' AND kind IN (${queryKindParameters})`)
    .all(...GC_QUERY_KINDS).filter(row => {
      const time = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
      return Number.isFinite(time) && new Date(time).toISOString() === row.updated_at && Date.now() - time >= age;
    });
  if (!candidates.length) return { retired: 0 };
  let evidence: object, referenced: Set<string>;
  try {
    const snapshot = parseRunnerState(parseJson(jsonText(db.prepare("SELECT value_json FROM host_state WHERE key='snapshot'")
      .get()?.value_json)));
    if (snapshot.activeTurn || snapshot.pendingInteraction !== null || snapshot.pendingWakeup || snapshot.pendingSubagent
        || snapshot.residual !== 'none' || db.prepare('SELECT 1 FROM unacked_events WHERE is_terminal=1').get()) {
      throw new Error('snapshot or terminal events block retirement');
    }
    if (!options.coreDb) throw new Error('Core outbox is unverified');
    referenced = inspectReadOnly(options.coreDb, core => {
      const check = core.prepare('SELECT 1 FROM outbox WHERE operation_id=?1' +
        (hasTable(core, 'steer_outbox_v1') ? ' UNION ALL SELECT 1 FROM steer_outbox_v1 WHERE operation_id=?1' : ''));
      return new Set(candidates.map(row => string(row.operation_id, 'operation ID')).filter(id => check.get(id)));
    }, true);
    const procProcesses = provider === 'agy' ? procCoverage(options.procRoot ?? '/proc', string(nativeId, 'native session ID')) : null;
    evidence = { snapshot: 'idle', unackedTerminal: 0, coreOutboxMatch: false, procProcesses, holders: 0 };
  } catch (error) { return { retired: 0, retirement: 'unverified', retirementReason: message(error) }; }
  const runId = randomUUID();
  let retired = 0;
  for (const row of candidates) {
    const operationId = string(row.operation_id, 'operation ID');
    if (referenced.has(operationId)) continue;
    reconcileStaleUnknownQuery(db, {
      operationId, kind: string(row.kind, 'kind'), digest: string(row.digest, 'digest'),
      updatedAt: string(row.updated_at, 'updated_at'), errorJson: jsonText(row.error_json),
      evidence, runId, minAgeMs: age,
    });
    retired++;
  }
  return { retired, blockedByCore: referenced.size };
}
function exportAudit(db: DatabaseSync, path: string): void {
  if (!hasTable(db, 'reconciliation_audit')) return;
  const fd = acquireFileLock(path);
  if (fd === null) throw new Error('audit export is locked');
  try {
    const existing = readFileSync(fd, 'utf8');
    if (existing && !existing.endsWith('\n')) throw new Error('audit JSONL has a partial record');
    const ids = new Set(existing.split('\n').filter(Boolean).map(line => string(JSON.parse(line).audit_id, 'audit ID')));
    for (const row of db.prepare('SELECT * FROM reconciliation_audit ORDER BY created_at, audit_id').iterate()) {
      if (!ids.has(string(row.audit_id, 'audit ID'))) writeFileSync(fd, JSON.stringify(row) + '\n');
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
export async function runJournalMaintenance(options: MaintenanceOptions) {
  const hours = options.queryRetentionHours ?? 24, unknownHours = options.minUnknownAgeHours ?? 6;
  if (!Number.isFinite(hours) || hours < 0 || !Number.isFinite(unknownHours) || unknownHours < 1
      || (!options.apply && (options.reconcileStaleUnknown || options.fullBackup || options.auditJsonl))
      || (options.fullBackup && !options.backupDir)) throw new Error('invalid journal maintenance options');
  const cutoff = new Date(Date.now() - Math.floor(hours * hour)).toISOString();
  const age = counter(Math.floor(unknownHours * hour), 'minimum unknown age', hour);
  const paths = runtimePaths(options.runtimeDir, options.key);
  const state = join(resolve(options.stateDir), 'session-host');
  const host = join(state, options.key), path = join(host, 'journal.sqlite');
  if (!options.apply) {
    try {
      return inspectReadOnly(path, db => {
        const auditFilter = hasTable(db, 'reconciliation_audit')
          ? 'AND NOT EXISTS (SELECT 1 FROM reconciliation_audit a WHERE a.operation_id=operations.operation_id)' : '';
        const eligible = db.prepare(`SELECT count(*) AS count FROM operations WHERE ${terminalQueryFilter} ${auditFilter}`)
          .get(...GC_QUERY_KINDS, cutoff, OFFLINE_QUERY_RETIREMENT_SOURCE)?.count;
        return { status: 'dry_run' as const, eligible };
      });
    } catch (error) { return { status: 'unreadable' as const, reason: message(error) }; }
  }
  const locks: number[] = [];
  try {
    let identity: { provider: string; nativeId: string | null };
    try {
      privateDirectory(host);
      closeSync(openPrivateFile(path, constants.O_RDONLY));
      privateDirectory(paths.dir, true);
      for (const lock of [join(host, 'launch.lock'), paths.lock]) {
        const fd = acquireFileLock(lock);
        if (fd === null) return { status: 'skipped_live_host' as const };
        locks.push(fd);
      }
      if (!processStamp(process.pid)) throw new Error('host process visibility unverified');
      const registry = inspectReadOnly(join(state, 'registry.sqlite'), db => ({
        key: db.prepare('SELECT provider, native_session_id FROM session_keys WHERE host_key=?').get(options.key),
        instance: db.prepare('SELECT * FROM host_instances WHERE host_key=?').get(options.key),
      }), true);
      let metadata;
      try { metadata = readMetadata(paths.metadata); }
      catch (error) { if (!errno(error, 'ENOENT')) throw error; }
      const key = registry.key, instance = registry.instance;
      const provider = string(key?.provider, 'registered provider');
      const nativeId = key?.native_session_id === null ? null : string(key?.native_session_id, 'registered native ID');
      identity = { provider, nativeId };
      const unit = sessionHostUnit(options.key) + '.service';
      const registered = instance && { pid: counter(instance.pid, 'pid', 1), bootId: string(instance.boot_id, 'boot ID'),
        startTicks: string(instance.start_ticks, 'start ticks'), unit: instance.unit_name };
      if ([metadata, registered].some(record => record && record.unit !== null && record.unit !== unit)) {
        throw new Error('host unit differs from registry key');
      }
      if (metadata && (metadata.provider !== provider || metadata.sessionId !== nativeId)) throw new Error('host metadata identity mismatch');
      if ([metadata, registered].some(record => record && isStampedProcessAlive(record))
          || await socketIsLive(paths.socket) || await unitIsLive(unit, !!(registered?.unit || metadata?.unit))) return { status: 'skipped_live_host' as const };
    } catch (error) { return { status: 'skipped_unverified' as const, reason: message(error) }; }
    using db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 5000');
    if (!['operations', 'host_state', 'unacked_events'].every(table => hasTable(db, table))) throw new Error('missing journal schema');
    integrity(db);
    const backupRoot = privateDirectory(options.backupDir ?? join(host, 'maintenance'), true);
    const backup = safetyBackup(db, backupRoot, path, options.fullBackup === true);
    const retirement = options.reconcileStaleUnknown ? retire(db, options, identity.provider, identity.nativeId, age) : { retired: 0 };
    const deleted = pruneTerminalQueryOperations(db, {
      minAgeMs: Math.floor(hours * hour), batchSize: 500, maxBatches: Number.MAX_SAFE_INTEGER,
    });
    const compaction = compact(db, path, { freelistThresholdBytes: 1, maxMainBytesForVacuum: Number.MAX_SAFE_INTEGER });
    integrity(db);
    if (options.auditJsonl) exportAudit(db, options.auditJsonl);
    return { status: 'applied' as const, backup, deleted, compaction, ...retirement };
  } catch (error) { return { status: 'error' as const, reason: message(error) }; }
  finally { for (const fd of locks.reverse()) closeSync(fd); }
}
