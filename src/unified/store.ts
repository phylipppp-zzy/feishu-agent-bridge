import { timestampMs, TurnProgressStore, turnProgressSchema } from './turn-progress-store.js';
import { isTerminalTurn, readToolProgress } from './tool-progress.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { answerDigest, questionDeclineAction, canTransitionOperation, messageEvidenceDigest, payloadDigest, SCHEMA_VERSION, validateResolution, validateWriteContext, type Event, type EventSubscription, type Artifact, type Turn, type Interaction, type HistoryRefreshPurpose, type Message, type MessageDeliveryMeta, type MessageEligibilityBasis, type MessageOrigin, type NativeResult, type Operation, type OperationStatus, type ResolveInteraction, type ResponseEvidence, type Session, type SessionSnapshot, type Snapshot, type WriteContext } from './contracts.js';
import { contractError, errorDefaults, type ContractError, type ErrorCode } from './errors.js';
import type { PendingInteractionCandidate, PlatformAcknowledgement, PlatformObservation, QueuedInterruptTarget, StopResult } from './adapter.js';
import type { ChannelInputScope, SubmitInput } from './contracts.js';
import type { HostedLiveSnapshot } from './session-host/hosted-port.js';
import type { HostedGenerationOffset, VerifiedHostedLiveEvidence } from './hosted-restore.js';
import { reconcilePersistedAgyHistory } from './agy/transcript-reconciliation.js';
import type { VerifiedHostedRetirement } from './session-host/hosted-port.js';
import { counter, hex, object, optionalString, string } from './session-host/protocol.js';
import {
  decodeLateCommand, lateCommandColumns, lateResolutionAction, lateStateCheck, sameLateIntent, settledLateStates, validateLateIntent,
  type LateCommandIntent, type LateCommandRecord, type LateResolution,
} from './session-host/journal.js';

const isAgyTranscriptMessage = (message: Message): boolean => message.source === 'agy' && /^(?:step|line)-\d+$/.test(message.turnId);

export class StoreError extends Error {
  constructor(readonly detail: ContractError) { super(detail.message ?? detail.code); }
}
const fail = (code: ErrorCode, message?: string): never => { throw new StoreError(contractError(code, message)); };
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export const recoveryReleaseConfirmed = 'recovery verification failed; subscription released; reconciliation required';
export const recoveryReleaseUnknown = 'recovery verification failed; subscription release outcome unknown';
const STOPPED_QUEUE = 'queued input cancelled by stop';
/** Responses have their own lease so the native input waiting for an answer cannot block it. */
export const responseLeaseKey = (interactionId: string): string => `interaction:${interactionId}`;
export const encodeCursor = (sessionId: string, sequence: number): string => Buffer.from(JSON.stringify([sessionId, sequence])).toString('base64url');
export function decodeCursor(value: string, sessionId: string): number {
  try { const c: unknown = JSON.parse(Buffer.from(value, 'base64url').toString()); if (Array.isArray(c) && c.length === 2 && c[0] === sessionId && Number.isSafeInteger(c[1]) && c[1] >= 0 && encodeCursor(sessionId, c[1]) === value) return c[1]; } catch { /* invalid cursor */ }
  return fail('invalid_request', 'invalid cursor');
}

export interface HostedSubscriptionEpoch {
  sessionId: string;
  hostInstanceId: string;
  subscriptionId: string;
  epoch: number;
  state: 'active' | 'closed' | 'retired' | 'expired';
  updatedAt: string;
}

export interface HostedCommandIntent extends LateCommandIntent {
  sessionId: string;
  hostKey: string;
  scope: unknown;
  originInstanceId: string;
  originSubscriptionId?: string | null;
  originEpoch: number;
}
export interface HostedCommandRecord extends LateCommandRecord {
  sessionId: string;
  hostKey: string;
  scope: unknown;
  originInstanceId: string;
  originSubscriptionId: string | null;
  originEpoch: number;
}
export type HostedCommandResolution = LateResolution & Pick<HostedCommandRecord, 'originInstanceId'> & { originSubscriptionId?: string | null };
const hostedCommandSelect = `SELECT ${lateCommandColumns}, session_id AS sessionId, host_key AS hostKey, scope_json,
  instance_id AS originInstanceId, origin_subscription_id AS originSubscriptionId,
  origin_epoch AS originEpoch FROM hosted_command_states`;
function decodeHostedCommand({ scope_json, ...row }: Record<string, unknown>): HostedCommandRecord {
  return { ...decodeLateCommand<HostedCommandRecord>(row), scope: parse(scope_json) };
}
function validateHostedCommand<T>(validate: () => T): T {
  try { return validate(); }
  catch (error) { return fail('invalid_request', error instanceof Error ? error.message : String(error)); }
}
const expirableHostedStates = "('submitted','waiting_late_result')";

function validateHostedEpochKeys(...keys: string[]): void {
  if (keys.some(key => typeof key !== 'string' || !key.trim())) return fail('invalid_request', 'invalid hosted subscription identity');
}

export interface HistoryRefreshOptions {
  purpose?: HistoryRefreshPurpose;
  continuousBoundaryProven?: boolean;
  previousKnownMessageIds?: ReadonlySet<string>;
  trackNativeBoundary?: boolean;
}

type IngestionSnapshot = Pick<SessionSnapshot, 'messages' | 'turns'> & { session?: Session | null };
type AttachSnapshot = IngestionSnapshot & Pick<SessionSnapshot, 'interactions'>;

type EventInput = Omit<Event, 'schemaVersion' | 'sequence' | 'cursor'>;
type EventKey = { _k: 1; s: string; q: number; v?: Event['schemaVersion']; d: string } &
  ({ i?: 1 } | { t: 'adapter.stream_failed'; o: string; u: 0 | 1 });

function compactEventKey(input: EventInput, sequence: number, version: Event['schemaVersion'], internal: boolean): EventKey {
  const key = { _k: 1 as const, s: input.sessionId, q: sequence, v: version, d: payloadDigest(input) };
  if (input.type === 'adapter.stream_failed') {
    const data = input.data as { definiteFailure?: boolean } | null;
    return { ...key, t: input.type, o: input.objectId, u: data?.definiteFailure === true ? 0 : 1 };
  }
  return internal ? { ...key, i: 1 } : key;
}

function isCompactEventKey(value: Event | EventKey): value is EventKey {
  return '_k' in value && value._k === 1;
}


/** Isolated store; callers authenticate identities and mediate all native effects. */
export class UnifiedStore {
  private db: DatabaseSync;
  private readonly turnProgress: TurnProgressStore;
  private readonly streamingEventIds = new Map<string, string>();
  private migrationLocked=false;
  private transactionDepth = 0;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // Per-connection timeout permits concurrent open without changing database contents.
    this.db.exec('PRAGMA busy_timeout=5000');
    // Refuse other databases before changing persistent pragmas or schema.
    const appId = Number((this.db.prepare('PRAGMA application_id').get() as Record<string, unknown>).application_id);
    const version = Number((this.db.prepare('PRAGMA user_version').get() as Record<string, unknown>).user_version);
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (!((appId === 0 && version === 0 && tables.length === 0) || (appId === 0x554e4946 && version === 2))) { this.db.close(); throw new Error('refusing non-unified or unsupported database'); }
    try {
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS interactive_intent(session_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS recovery_quarantine(session_id TEXT PRIMARY KEY, reason TEXT NOT NULL, connection_generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL, control_generation INTEGER NOT NULL, event_seq INTEGER NOT NULL DEFAULT 0, event_floor INTEGER NOT NULL DEFAULT 0, connection_generation INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS sessions_native_unique ON sessions(json_extract(value,'$.native.provider'),json_extract(value,'$.native.hostId'),json_extract(value,'$.native.serviceId'),json_extract(value,'$.native.nativeSessionId'));
      CREATE TABLE IF NOT EXISTS hosted_cursors (session_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, last_seq INTEGER NOT NULL, release_dir TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hosted_retirements (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        retire_id TEXT NOT NULL, instance_id TEXT NOT NULL, subscription_id TEXT,
        final_seq INTEGER NOT NULL CHECK(final_seq>=0),
        state TEXT NOT NULL CHECK(state IN ('confirmed','cold'))
      );
      CREATE INDEX IF NOT EXISTS idx_hosted_retirements_confirmed ON hosted_retirements(session_id) WHERE state='confirmed';
      CREATE TABLE IF NOT EXISTS hosted_generation_offsets (session_id TEXT PRIMARY KEY, connection_offset INTEGER NOT NULL, control_offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hosted_subscription_epochs (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        host_instance_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('active','closed','retired','expired')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, host_instance_id, subscription_id),
        UNIQUE(session_id, epoch)
      );
      CREATE INDEX IF NOT EXISTS idx_hosted_subscription_epochs_active
        ON hosted_subscription_epochs(session_id, state, epoch);
      CREATE TABLE IF NOT EXISTS hosted_command_states (
        operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        parent_operation_id TEXT, kind TEXT NOT NULL, business_digest TEXT NOT NULL, wire_digest TEXT NOT NULL,
        scope_json TEXT NOT NULL, host_key TEXT NOT NULL, instance_id TEXT NOT NULL, origin_subscription_id TEXT, origin_epoch INTEGER NOT NULL,
        target_turn_id TEXT, state TEXT NOT NULL ${lateStateCheck},
        rpc_deadline_ms INTEGER NOT NULL, reconcile_deadline_ms INTEGER NOT NULL,
        evidence_json TEXT, conflict_audit_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hosted_command_states_session_state ON hosted_command_states(session_id, state);
      CREATE INDEX IF NOT EXISTS idx_hosted_command_states_deadline ON hosted_command_states(state, reconcile_deadline_ms);
      CREATE TABLE IF NOT EXISTS session_settings(session_id TEXT PRIMARY KEY REFERENCES sessions(id), value TEXT NOT NULL, revision INTEGER NOT NULL, operation_id TEXT NOT NULL REFERENCES operations(id));
      CREATE TABLE IF NOT EXISTS migration_receipts(migration_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_turns(operation_id TEXT PRIMARY KEY REFERENCES operations(id), session_id TEXT NOT NULL REFERENCES sessions(id), turn_id TEXT NOT NULL, UNIQUE(session_id,turn_id));
      CREATE TABLE IF NOT EXISTS tracking_state(session_id TEXT PRIMARY KEY REFERENCES sessions(id), detached INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS staged_artifacts(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL, content BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS dispatch_leases(session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turns(id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL, PRIMARY KEY(session_id, id));
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session_id);
      CREATE TABLE IF NOT EXISTS history_baseline_messages(
        session_id TEXT NOT NULL REFERENCES sessions(id), message_id TEXT NOT NULL REFERENCES messages(id),
        PRIMARY KEY(session_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS message_delivery_meta(
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL, origin TEXT NOT NULL, delivery_eligible INTEGER, eligible_event_seq INTEGER,
        basis TEXT NOT NULL, evidence_digest TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_message_delivery_meta_session_seq ON message_delivery_meta(session_id, eligible_event_seq);
      CREATE TABLE IF NOT EXISTS interactions(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS interactions_by_session ON interactions(session_id);
      CREATE TABLE IF NOT EXISTS native_interactions(id TEXT PRIMARY KEY REFERENCES interactions(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, idem TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(operation_id TEXT PRIMARY KEY REFERENCES operations(id), kind TEXT NOT NULL, payload TEXT NOT NULL, context TEXT NOT NULL, connection_generation INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','in_flight','unknown','done','cancelled')));
      CREATE TABLE IF NOT EXISTS first_prompt_suspensions(operation_id TEXT PRIMARY KEY REFERENCES outbox(operation_id));
      CREATE TABLE IF NOT EXISTS steer_outbox_v1(operation_id TEXT PRIMARY KEY REFERENCES operations(id), kind TEXT NOT NULL, payload TEXT NOT NULL, context TEXT NOT NULL, connection_generation INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','in_flight','unknown','done','cancelled')));
      CREATE INDEX IF NOT EXISTS outbox_by_target ON outbox(json_extract(context,'$.targetId'),state,kind);
      CREATE INDEX IF NOT EXISTS steer_outbox_by_target ON steer_outbox_v1(json_extract(context,'$.targetId'),state,kind);
      CREATE INDEX IF NOT EXISTS outbox_by_interaction ON outbox(json_extract(payload,'$.interactionId')) WHERE kind='resolveInteraction';
      CREATE TABLE IF NOT EXISTS notification_preferences(session_id TEXT PRIMARY KEY REFERENCES sessions(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_keys(event_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL, value TEXT NOT NULL, UNIQUE(session_id, seq));
      ${turnProgressSchema}`);
    const columns = this.db.prepare('PRAGMA table_info(turns)').all();
    if (columns.some(column => column.name === 'session_id' && column.pk === 0)) {
      this.db.exec(`CREATE TABLE turns_v2(id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL, PRIMARY KEY(session_id, id));
        INSERT INTO turns_v2(id,session_id,value) SELECT id,session_id,value FROM turns ORDER BY rowid;
        DROP TABLE turns;
        ALTER TABLE turns_v2 RENAME TO turns;`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS turns_by_session ON turns(session_id);
      PRAGMA application_id=1431193926; PRAGMA user_version=2; COMMIT;`);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.turnProgress = new TurnProgressStore(this.db);
  }
  close(): void { this.db.close(); }
  private transaction<T>(f: () => T): T {
    const nested = this.migrationLocked || this.transactionDepth > 0;
    const savepoint = `store_op_${this.transactionDepth}`;
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const value = f();
      this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return value;
    } catch (error) {
      this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      this.streamingEventIds.clear();
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }
  private readTransaction<T>(f: () => T): T {
    if (this.transactionDepth > 0) return f();
    const nested = this.migrationLocked;
    this.db.exec(nested ? 'SAVEPOINT migration_read' : 'BEGIN DEFERRED');
    try {
      const value = f();
      this.db.exec(nested ? 'RELEASE migration_read' : 'COMMIT');
      return value;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO migration_read; RELEASE migration_read' : 'ROLLBACK');
      throw error;
    }
  }
  beginMigrationRollback():void { if(this.migrationLocked) throw new Error('migration lock already held'); this.db.exec('BEGIN IMMEDIATE'); this.migrationLocked=true; }
  endMigrationRollback(commit:boolean):void { if(!this.migrationLocked) throw new Error('migration lock not held'); try {this.db.exec(commit?'COMMIT':'ROLLBACK');} catch(e) {if(commit) {try {this.db.exec('ROLLBACK');} catch {}} throw e;} finally {this.migrationLocked=false;} }
  inspectMigrationSession(id:string,sessionId:string):'removable'|'retained'|'absent' { if(!this.migrationLocked) throw new Error('migration lock required'); this.db.exec('SAVEPOINT migration_inspect'); try {const result=this.rollbackMigrationSession(id); if(result==='retained' && !this.row('SELECT 1 AS present FROM sessions WHERE id=?',sessionId)) throw new Error('migration session missing despite receipt; manual review'); this.db.exec('ROLLBACK TO migration_inspect; RELEASE migration_inspect'); return result==='removed'?'removable':result==='absent' && this.row('SELECT 1 AS present FROM sessions WHERE id=?',sessionId)?'retained':result;} catch(e) {this.db.exec('ROLLBACK TO migration_inspect; RELEASE migration_inspect');throw e;} }

  private row(sql: string, ...args: (string | number)[]): Record<string, unknown> | undefined { return this.db.prepare(sql).get(...args) as Record<string, unknown> | undefined; }
  private run(sql: string, ...args: (string | number | null)[]): void { this.db.prepare(sql).run(...args); }

  registerHostedCommand(intent: HostedCommandIntent): { created: boolean; command: HostedCommandRecord } {
    const validated = validateHostedCommand(() => ({
      ...validateLateIntent(intent), sessionId: string(intent.sessionId, 'sessionId'), hostKey: string(intent.hostKey, 'hostKey'),
      scopeDigest: payloadDigest(intent.scope), scopeJson: JSON.stringify(intent.scope),
      originInstanceId: string(intent.originInstanceId, 'originInstanceId'),
      subscription: optionalString(intent.originSubscriptionId, 'originSubscriptionId'),
      originEpoch: counter(intent.originEpoch, 'originEpoch', 1),
    }));
    const { operationId, sessionId, hostKey, kind, businessDigest, wireDigest, parentOperationId, targetTurnId,
      scopeDigest, scopeJson, originInstanceId, subscription, originEpoch, rpcDeadlineMs, reconcileDeadlineMs } = validated;
    if (!/^[0-9a-f]{32}$/.test(hostKey)) return fail('invalid_request', 'invalid hostKey');
    return this.transaction(() => {
      const previous = this.getHostedCommand(operationId);
      if (previous) {
        if (!sameLateIntent(previous, validated) || previous.sessionId !== sessionId || previous.hostKey !== hostKey ||
            validateHostedCommand(() => payloadDigest(previous.scope)) !== scopeDigest) {
          return fail('idempotency_conflict', 'operation ID business intent mismatch');
        }
        return { created: false, command: previous };
      }
      if (!this.row('SELECT 1 FROM sessions WHERE id=?', sessionId)) return fail('invalid_request', 'unknown session');
      const timestamp = new Date().toISOString();
      this.run(`INSERT INTO hosted_command_states VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, NULL, NULL, ?, ?)`,
      operationId, sessionId, parentOperationId, kind, businessDigest, wireDigest, scopeJson, hostKey,
      originInstanceId, subscription, originEpoch, targetTurnId, rpcDeadlineMs, reconcileDeadlineMs, timestamp, timestamp);
      return { created: true, command: this.getHostedCommand(operationId)! };
    });
  }

  markHostedCommandSubmitted(operationId: string): void {
    this.advanceHostedCommand(operationId, 'prepared', 'submitted');
  }
  markHostedCommandWaitingLateResult(operationId: string): void {
    this.advanceHostedCommand(operationId, 'submitted', 'waiting_late_result');
  }
  private advanceHostedCommand(operationId: string, from: string, to: string): void {
    this.transaction(() => {
      const state = this.getHostedCommand(operationId)?.state;
      if (state === to) return;
      if (state !== from) return fail('invalid_request', 'invalid hosted command state transition');
      this.run('UPDATE hosted_command_states SET state=?, updated_at=? WHERE operation_id=?', to, new Date().toISOString(), operationId);
    });
  }

  settleHostedCommand(resolution: HostedCommandResolution): HostedCommandRecord {
    const { operationId, businessDigest, originInstanceId, originSubscriptionId, targetTurnId, state, evidence } =
      validateHostedCommand(() => ({ ...resolution, operationId: string(object(resolution).operationId, 'operationId'),
        businessDigest: hex(resolution.businessDigest, 'businessDigest'),
        originInstanceId: string(resolution.originInstanceId, 'originInstanceId'),
        originSubscriptionId: optionalString(resolution.originSubscriptionId, 'originSubscriptionId'),
        targetTurnId: optionalString(resolution.targetTurnId, 'targetTurnId') }));
    return this.transaction(() => {
      const record = this.getHostedCommand(operationId);
      if (!record || record.businessDigest !== businessDigest || record.originInstanceId !== originInstanceId ||
          record.originSubscriptionId !== originSubscriptionId || record.targetTurnId !== targetTurnId) {
        return fail('invalid_request', 'hosted command evidence identity mismatch');
      }
      const action = validateHostedCommand(() => lateResolutionAction(record, resolution));
      if (action === 'invalid') return fail('invalid_request', 'invalid hosted command settlement');
      if (action === 'repeat' || action === 'ignore') return record;
      const timestamp = new Date().toISOString();
      if (action === 'conflict' || action === 'audit') {
        this.run(`UPDATE hosted_command_states SET updated_at=?, conflict_audit_json=
          json_insert(coalesce(conflict_audit_json,'[]'),'$[#]',json(?)) WHERE operation_id=?`,
        timestamp, JSON.stringify({ action, previousState: record.state, state, evidence }), operationId);
      }
      if (action !== 'conflict') {
        this.run('UPDATE hosted_command_states SET state=?, evidence_json=?, updated_at=? WHERE operation_id=?',
          state, JSON.stringify(evidence), timestamp, operationId);
      }
      return this.getHostedCommand(operationId)!;
    });
  }
  getHostedCommand(operationId: string): HostedCommandRecord | undefined {
    const row = this.row(`${hostedCommandSelect} WHERE operation_id=?`, validateHostedCommand(() => string(operationId, 'operationId')));
    return row && decodeHostedCommand(row);
  }
  listPendingHostedCommands(sessionId?: string): HostedCommandRecord[] {
    const id = validateHostedCommand(() => optionalString(sessionId, 'sessionId'));
    return this.db.prepare(`${hostedCommandSelect} WHERE state NOT IN (${settledLateStates})
      AND (? IS NULL OR session_id=?) ORDER BY operation_id`)
      .all(id, id).map(decodeHostedCommand);
  }

  registerHostedInputBatch(intent: HostedCommandIntent, ids: readonly string[]): void {
    this.transaction(() => {
      for (const operationId of ids) {
        const parentOperationId = operationId === intent.operationId ? null : intent.operationId;
        if (!this.registerHostedCommand({ ...intent, operationId, parentOperationId }).created) return fail('outcome_unknown', 'hosted input already registered');
        this.markHostedCommandSubmitted(operationId);
      }
    });
  }
  finishInputBatch(id: string, mergedIds: readonly string[], turnId: string | null, steer: boolean,
    state: 'confirmed' | 'reconciled' | 'rejected' | 'waiting_late_result', evidence: unknown): Operation {
    return this.transaction(() => {
      const success = state === 'confirmed' || state === 'reconciled';
      const primary = this.getOutbox(id), tracked = this.getHostedCommand(id);
      if (primary.state === 'done' || (tracked && ['confirmed', 'reconciled', 'rejected'].includes(tracked.state))) return this.getOperation(id);
      for (const operationId of [id, ...mergedIds]) {
        const command = this.getHostedCommand(operationId), out = this.getOutbox(operationId);
        if (success && tracked && out.state !== 'in_flight' &&
            !(out.state === 'unknown' && (state === 'reconciled' || command?.state === 'unknown_escalated'))) return fail('outcome_unknown');
        if (tracked && operationId !== id && (command?.parentOperationId !== id || command.businessDigest !== tracked.businessDigest ||
            command.hostKey !== tracked.hostKey || command.originInstanceId !== tracked.originInstanceId ||
            command.originSubscriptionId !== tracked.originSubscriptionId || command.originEpoch !== tracked.originEpoch ||
            command.sessionId !== tracked.sessionId || command.targetTurnId !== tracked.targetTurnId ||
            out.context.targetId !== tracked.sessionId || out.kind !== 'submitInput' || (out.payload as { mode?: string }).mode !== 'queue' ||
            !canTransitionOperation(this.getOperation(operationId).status, 'accepted') || this.operationTurn(operationId))) return fail('idempotency_conflict');
        if (command && state !== 'waiting_late_result' && !['confirmed', 'rejected', 'reconciled'].includes(command.state)) {
          this.settleHostedCommand({ ...command, state: command.state === 'unknown_escalated' ? 'reconciled' : state, evidence });
        }
        if (success && out.state === 'unknown') this.run(`UPDATE ${this.outboxTable(operationId)} SET state='in_flight' WHERE operation_id=?`, operationId);
        else if (state === 'waiting_late_result' && out.state === 'in_flight') this.markDeliveryUnknown(operationId);
        else if (!success && state !== 'waiting_late_result' && ['in_flight', 'unknown'].includes(out.state)) {
          this.reconcileOperation(operationId, 'failed', evidence as ContractError);
        }
      }
      if (success && steer) return this.completeSteer(id);
      if (success) this.acceptSubmission(id, turnId, mergedIds);
      if (success && tracked && turnId && !this.isBusinessEpochCurrent(tracked.sessionId, primary.connectionGeneration)) {
        const row = this.row('SELECT value FROM turns WHERE session_id=? AND id=?', tracked.sessionId, turnId);
        const turn = row ? parse<Turn>(row.value) : null;
        if (!turn || !isTerminalTurn(turn.status)) this.failPreviousHostedTurn(turn ??
          { turnId, sessionId: tracked.sessionId, inputId: id, startedAt: null, model: null, outputIds: [] });
      }
      return this.getOperation(id);
    });
  }
  scanExpiredHostedCommands(nowMs: number,
    finalReceiptCheck?: (command: HostedCommandRecord) => HostedCommandResolution | void,
    replaced?: { sessionId: string; instanceId: string }, kinds?: readonly string[], onError?: () => void,
  ): HostedCommandRecord[] {
    validateHostedCommand(() => counter(nowMs, 'nowMs'));
    if (finalReceiptCheck !== undefined && typeof finalReceiptCheck !== 'function') return fail('invalid_request', 'invalid finalReceiptCheck');
    const candidates = this.db.prepare(`SELECT operation_id, kind='interrupt' AND (
        origin_epoch IS NOT (SELECT connection_generation FROM sessions s WHERE s.id=h.session_id)
        OR (origin_subscription_id IS NULL AND (
          EXISTS (SELECT 1 FROM hosted_cursors c WHERE c.session_id=h.session_id AND c.instance_id<>h.instance_id)
          OR EXISTS (SELECT 1 FROM hosted_subscription_epochs e WHERE e.session_id=h.session_id AND e.epoch>=h.origin_epoch)
        ))
        OR (origin_subscription_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM hosted_subscription_epochs e WHERE e.session_id=h.session_id AND e.state='active'
            AND e.epoch=h.origin_epoch AND e.host_instance_id=h.instance_id AND e.subscription_id=h.origin_subscription_id
        ))) AS closed_epoch FROM hosted_command_states h
      WHERE state IN ${expirableHostedStates} AND (${kinds ? `kind IN (${kinds.map(() => '?').join(',')})` : '1'})
        AND (reconcile_deadline_ms<=? OR (session_id=? AND instance_id=?) OR closed_epoch)
      ORDER BY parent_operation_id IS NOT NULL, reconcile_deadline_ms, operation_id`)
      .all(...(kinds ?? []), nowMs, replaced?.sessionId ?? null, replaced?.instanceId ?? null);
    return candidates.flatMap(({ operation_id, closed_epoch }) => {
      try {
        return this.transaction(() => {
          const id = String(operation_id), command = this.getHostedCommand(id);
          if (!command) return [];
          if (command.state !== 'submitted' && command.state !== 'waiting_late_result') return [command];
          if (command.state === 'submitted' && !closed_epoch && !(replaced?.sessionId === command.sessionId && replaced.instanceId === command.originInstanceId) &&
              this.row('SELECT 1 FROM dispatch_leases WHERE session_id=? AND expires>?', command.sessionId, nowMs)) return [];
          try {
            const receipt = this.transaction(() => finalReceiptCheck?.(command));
            if (receipt !== undefined) {
              if (receipt?.operationId !== id) return fail('invalid_request', 'final receipt operation ID mismatch');
              return [this.settleHostedCommand(receipt)];
            }
          } catch (error) {
            if (!onError) throw error;
            onError();
          }
          const group = this.db.prepare(`UPDATE hosted_command_states SET state='unknown_escalated', updated_at=?
            WHERE (operation_id=? OR parent_operation_id=?) AND kind=? AND state IN ${expirableHostedStates}
            RETURNING operation_id`).all(new Date().toISOString(), id, id, command.kind);
          if (command.kind === 'input' || command.kind === 'interrupt') for (const row of group) {
            const member = String(row.operation_id);
            if (this.hasOperation(member) && this.getOutbox(member).state === 'in_flight') this.markDeliveryUnknown(member);
          }
          return [this.getHostedCommand(id)!];
        });
      } catch (error) {
        if (!onError) throw error;
        onError();
        return [];
      }
    });
  }

  private session(id: string): Session { const r = this.row('SELECT value FROM sessions WHERE id=?', id); if (!r) return fail('invalid_request', 'unknown session'); return parse<Session>(r.value); }
  getSession(id: string): Session { return this.session(id); }
  findInteraction(id: string): Interaction | null { const row = this.row('SELECT value FROM interactions WHERE id=?', id); return row ? parse<Interaction>(row.value) : null; }
  getInteraction(id: string): Interaction { return this.findInteraction(id) ?? fail('invalid_request', 'unknown interaction'); }
  getOperation(id: string): Operation { const r = this.row('SELECT value FROM operations WHERE id=?', id); if (!r) return fail('invalid_request', 'unknown operation'); return parse<Operation>(r.value); }
  hasOperation(id: string): boolean { return !!this.row('SELECT 1 FROM operations WHERE id=?', id); }
  /** Bootstrap a new normalized session. Existing IDs cannot be overwritten. */
  insertSession(session: Session): void { this.transaction(() => { if (this.findSession(session.native)) return fail('idempotency_conflict', 'native session already mapped'); this.run('INSERT INTO sessions(id,value,revision,control_generation) VALUES(?,?,?,?)', session.sessionId, JSON.stringify(session), session.revision, session.control.generation); }); }
  /** Each migration receipt is an immutable digest, checked against the live row on retry. */
  importMigrationSession(migrationId: string, session: Session): 'inserted' | 'already-imported' { return this.transaction(() => {
    if (!migrationId.trim() || !session.sessionId?.trim() || !session.native?.provider || !session.native.hostId?.trim() || !session.native.serviceId?.trim() || !session.native.nativeSessionId?.trim()) return fail('invalid_request','invalid migration session or id'); const digest = payloadDigest(session); const prior = this.row('SELECT session_id,digest,state FROM migration_receipts WHERE migration_id=?',migrationId);
    if (prior && (prior.digest !== digest || prior.session_id !== session.sessionId)) return fail('idempotency_conflict','migration receipt differs');
    const row = this.row('SELECT value FROM sessions WHERE id=?',session.sessionId);
    if (prior && prior.state !== 'removed') { if (!row || payloadDigest(parse<Session>(row.value)) !== digest) return fail('idempotency_conflict','imported session changed or missing'); return 'already-imported'; }
    if (row || this.findSession(session.native)) return fail('idempotency_conflict','session or native reference already exists');
    this.run('INSERT INTO sessions(id,value,revision,control_generation) VALUES(?,?,?,?)',session.sessionId,JSON.stringify(session),session.revision,session.control.generation);
    this.run("INSERT INTO migration_receipts(migration_id,session_id,digest,state) VALUES(?,?,?,'inserted') ON CONFLICT(migration_id) DO UPDATE SET state='inserted'",migrationId,session.sessionId,digest); return 'inserted';
  }); }
  rollbackMigrationSession(migrationId: string): 'removed' | 'retained' | 'absent' { return this.transaction(() => {
    const receipt = this.row('SELECT session_id,digest,state FROM migration_receipts WHERE migration_id=?',migrationId); if (!receipt || receipt.state === 'removed') return 'absent';
    const id=String(receipt.session_id); const row=this.row('SELECT value,event_seq,connection_generation FROM sessions WHERE id=?',id);
    if (!row || payloadDigest(parse<Session>(row.value)) !== receipt.digest || Number(row.event_seq) !== 0 || Number(row.connection_generation) !== 0) return 'retained';
    for (const table of ['turns','messages','interactions','staged_artifacts','tracking_state','notification_preferences','session_settings']) if (this.row(`SELECT 1 AS present FROM ${table} WHERE session_id=? LIMIT 1`,id)) return 'retained';
    if (this.row('SELECT 1 AS present FROM dispatch_leases WHERE session_id=? LIMIT 1',id) || this.row("SELECT 1 AS present FROM operations WHERE json_extract(value,'$.targetId')=? OR json_extract(value,'$.result.sessionId')=? LIMIT 1",id,id) || this.row("SELECT 1 AS present FROM event_keys WHERE json_extract(value,'$.sessionId')=? OR json_extract(value,'$.s')=? LIMIT 1",id,id)) return 'retained';
    this.run('DELETE FROM sessions WHERE id=?',id); this.run("UPDATE migration_receipts SET state='removed' WHERE migration_id=?",migrationId); return 'removed';
  }); }
  /** A lease is a write fence, not proof that any external client has released control. */
  acquireDispatchLease(sessionId: string, owner: string, now: number, ttl: number): number | null { return this.transaction(() => {
    const row = this.row('SELECT owner,expires,generation FROM dispatch_leases WHERE session_id=?',sessionId);
    if (row && Number(row.expires) > now) return null;
    const generation = row ? Number(row.generation) + 1 : 1;
    this.run('INSERT INTO dispatch_leases(session_id,owner,expires,generation) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires,generation=excluded.generation',sessionId,owner,now+ttl,generation); return generation;
  }); }
  assertDispatchLease(sessionId: string, owner: string, generation: number, now = Date.now()): void { const row = this.row('SELECT owner,expires,generation FROM dispatch_leases WHERE session_id=?',sessionId); if (!row || row.owner !== owner || Number(row.generation) !== generation || Number(row.expires) <= now) return fail('control_conflict','dispatch lease expired'); }
  releaseDispatchLease(sessionId: string, owner: string, generation: number): void { this.run('UPDATE dispatch_leases SET expires=0 WHERE session_id=? AND owner=? AND generation=?',sessionId,owner,generation); }
  isDetached(id: string): boolean { return Number(this.row('SELECT detached FROM tracking_state WHERE session_id=?',id)?.detached ?? 0) === 1; }
  detachTracking(context: WriteContext): Operation { return this.transaction(() => {
    const prior = this.existing(context,'detachSession',{}); if (prior.operation) return prior.operation;
    const session = this.session(context.targetId); if (session.revision !== context.expectedRevision) return fail('stale_revision'); if (session.control.generation !== context.controlGeneration) return fail('control_conflict');
    if (session.status !== 'idle' && session.status !== 'read_only') return fail('busy');
    if (this.listTurns(session.sessionId).some(t => t.status === 'running' || t.status === 'queued') || this.snapshotInteractions(session.sessionId).some(i => i.status === 'awaiting_answer' || i.status === 'answer_pending_delivery') || this.pendingOutbox().some(id=>this.getOutbox(id).context.targetId === session.sessionId)) return fail('busy');
    const op = this.receipt(context,'detachSession',prior.digest,{}); this.run('INSERT INTO tracking_state(session_id,detached) VALUES(?,1) ON CONFLICT(session_id) DO UPDATE SET detached=1',session.sessionId);
    this.closeHostedSubscriptionEpochsInTransaction(session.sessionId);
    const done: Operation = {...op,status:'completed',revision:1}; this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(done),op.operationId); this.run("UPDATE outbox SET state='done' WHERE operation_id=?",op.operationId); this.eventFor(session.sessionId,op.operationId,1,'session.detached',op.operationId,done); return done;
  }); }
  private snapshotInteractions(id: string): Interaction[] { return (this.db.prepare('SELECT value FROM interactions WHERE session_id=?').all(id) as Record<string,unknown>[]).map(r=>parse<Interaction>(r.value)); }
  stageArtifact(context: WriteContext, payload: {name:string;mediaType:string;size:number;contentDigest:string;content:Uint8Array}): Operation { return this.transaction(() => {
    if (!(payload.content instanceof Uint8Array) || payload.content.length !== payload.size || payload.size < 0 || payload.size > 20 * 1024 * 1024 || !payload.name || !payload.mediaType || createHash('sha256').update(payload.content).digest('hex') !== payload.contentDigest) return fail('invalid_request','invalid artifact size or digest');
    const data = {name:payload.name,mediaType:payload.mediaType,size:payload.size,contentDigest:payload.contentDigest}; const old = this.existing(context,'stageInputArtifact',data); if (old.operation) return old.operation;
    const session = this.session(context.targetId); if (session.revision !== context.expectedRevision) return fail('stale_revision'); if (session.control.generation !== context.controlGeneration) return fail('control_conflict');
    const op = this.receipt(context,'stageInputArtifact',old.digest,data); const artifact: Artifact = {artifactId:op.operationId,sessionId:session.sessionId,name:payload.name,mediaType:payload.mediaType,size:payload.size,contentVersion:payload.contentDigest};
    this.db.prepare('INSERT INTO staged_artifacts(id,session_id,value,content) VALUES(?,?,?,?)').run(artifact.artifactId,session.sessionId,JSON.stringify(artifact),payload.content);
    const done: Operation = {...op,status:'completed',revision:1,result:{kind:'artifact',artifactId:artifact.artifactId,contentVersion:artifact.contentVersion}}; this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(done),op.operationId); this.run("UPDATE outbox SET state='done' WHERE operation_id=?",op.operationId); this.eventFor(context.targetId,op.operationId,1,'artifact.staged',op.operationId,artifact); return done;
  }); }
  stagedArtifacts(sessionId: string): Artifact[] { this.session(sessionId); return (this.db.prepare('SELECT value FROM staged_artifacts WHERE session_id=? ORDER BY rowid').all(sessionId) as Record<string,unknown>[]).map(r=>parse<Artifact>(r.value)); }
  stagedArtifact(sessionId: string, id: string, version: string): Uint8Array | null { const row = this.row('SELECT session_id,value,content FROM staged_artifacts WHERE id=?',id); if (!row) return null; const item = parse<Artifact>(row.value); if (row.session_id !== sessionId || item.contentVersion !== version) return fail('invalid_request','artifact mismatch'); return Uint8Array.from(row.content as Uint8Array); }
  /** Creation is recorded before the external effect, without inventing a session. */
  registerCreate(context: WriteContext, payload: unknown): Operation { return this.transaction(() => {
    const prior = this.existing(context,'createSession',payload); if (prior.operation) return prior.operation;
    const op: Operation = {operationId:context.operationId,idempotencyKey:context.idempotencyKey,targetId:context.targetId,action:'createSession',payloadDigest:prior.digest,status:'received',revision:0,error:null};
    this.run('INSERT INTO operations(id,idem,digest,value) VALUES(?,?,?,?)',op.operationId,op.idempotencyKey,prior.digest,JSON.stringify(op));
    this.run('INSERT INTO outbox(operation_id,kind,payload,context,connection_generation,state) VALUES(?,?,?,?,?,?)',op.operationId,'createSession',JSON.stringify(payload),JSON.stringify(context),0,'pending'); return op;
  }); }
  claimCreate(id: string): boolean { return this.transaction(() => { const out = this.getOutbox(id); if (out.kind !== 'createSession' || out.state !== 'pending') return false; this.run("UPDATE outbox SET state='in_flight' WHERE operation_id=?",id); return true; }); }
  completeCreate(id: string, session: Session, connectionGeneration = 0): Operation { return this.transaction(() => {
    const out = this.getOutbox(id); const op = this.getOperation(id); if (out.kind !== 'createSession' || out.state !== 'in_flight' || op.status !== 'received' ) return fail('invalid_request');
    if (this.findSession(session.native)) return fail('idempotency_conflict','native session already mapped');
    if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration < 0) return fail('invalid_request','invalid connection generation');
    this.run('INSERT INTO sessions(id,value,revision,control_generation,connection_generation) VALUES(?,?,?,?,?)',session.sessionId,JSON.stringify(session),session.revision,session.control.generation,connectionGeneration);
    this.run('INSERT OR IGNORE INTO interactive_intent(session_id) VALUES(?)',session.sessionId);
    // Creation completion is based on a uniquely verified provider listing, not the submit acknowledgement alone.
    const done: Operation = {...op,status:'completed',revision:1,result:{kind:'session',sessionId:session.sessionId}}; this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(done),id); this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id); this.eventFor(session.sessionId,id,1,'operation.completed',id,done); return done;
  }); }
  quarantineRecovery(id:string, reason:string, generation=this.connectionGeneration(id)):void {
    if (!Number.isSafeInteger(generation) || generation < 0) return fail('invalid_request', 'invalid quarantine generation');
    this.transaction(() => {
      this.run(`INSERT INTO recovery_quarantine(session_id,reason,connection_generation) VALUES(?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET reason=excluded.reason,connection_generation=MAX(connection_generation,excluded.connection_generation)`,id,reason,generation);
      this.closeHostedSubscriptionEpochsInTransaction(id, 'expired');
    });
  }
  clearHostedRecoveryQuarantine(id: string, generation: number): void {
    const result = this.db.prepare('DELETE FROM recovery_quarantine WHERE session_id=? AND connection_generation=? AND reason=?')
      .run(id, generation, recoveryReleaseUnknown);
    if (result.changes !== 1) return fail('control_conflict', 'hosted recovery quarantine changed');
  }
  getRecoveryQuarantine(id:string):{generation:number;releaseConfirmed:boolean}|null {
    const row=this.row('SELECT reason,connection_generation FROM recovery_quarantine WHERE session_id=?',id);
    return row ? {generation:Number(row.connection_generation),releaseConfirmed:row.reason===recoveryReleaseConfirmed} : null;
  }
  recoveryQuarantineCount():number { return Number(this.row('SELECT COUNT(*) AS count FROM recovery_quarantine')?.count ?? 0); }
  recoveryQuarantined(id:string):boolean { return !!this.row('SELECT session_id FROM recovery_quarantine WHERE session_id=?',id); }
  getHostedCursor(sessionId: string): { instanceId: string; lastSeq: number; releaseDir: string | null } | null {
    const row = this.row('SELECT instance_id,last_seq,release_dir FROM hosted_cursors WHERE session_id=?', sessionId);
    return row ? { instanceId: String(row.instance_id), lastSeq: Number(row.last_seq), releaseDir: row.release_dir === null ? null : String(row.release_dir) } : null;
  }
  setHostedCursor(sessionId: string, cursor: { instanceId: string; lastSeq: number; releaseDir?: string | null }): void {
    if (!cursor.instanceId || !Number.isSafeInteger(cursor.lastSeq) || cursor.lastSeq < 0) return fail('invalid_request', 'invalid hosted cursor');
    this.run(`INSERT INTO hosted_cursors VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      instance_id=excluded.instance_id,last_seq=excluded.last_seq,release_dir=excluded.release_dir,updated_at=excluded.updated_at`,
    sessionId, cursor.instanceId, cursor.lastSeq, cursor.releaseDir ?? null, new Date().toISOString());
  }
  clearHostedCursor(sessionId: string): void { this.run('DELETE FROM hosted_cursors WHERE session_id=?', sessionId); }
  hasHostedCursor(sessionId: string): boolean { return !!this.row('SELECT 1 FROM hosted_cursors WHERE session_id=?', sessionId); }
  listHostedSessionIds(): string[] {
    return this.db.prepare('SELECT session_id FROM hosted_cursors ORDER BY session_id').all().map(row => String(row.session_id));
  }
  getHostedGenerationOffset(sessionId: string): HostedGenerationOffset | null {
    const row = this.row('SELECT connection_offset,control_offset FROM hosted_generation_offsets WHERE session_id=?', sessionId);
    return row ? { connection: Number(row.connection_offset), control: Number(row.control_offset) } : null;
  }
  private setHostedGenerationOffset(sessionId: string, offset: HostedGenerationOffset): void {
    this.run(`INSERT INTO hosted_generation_offsets VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      connection_offset=excluded.connection_offset,control_offset=excluded.control_offset`, sessionId, offset.connection, offset.control);
  }
  private hostedSubscriptionEpoch(where: string, ...keys: string[]): HostedSubscriptionEpoch | null {
    validateHostedEpochKeys(...keys);
    const row = this.row(`SELECT session_id AS sessionId, host_instance_id AS hostInstanceId,
      subscription_id AS subscriptionId, epoch, state, updated_at AS updatedAt
      FROM hosted_subscription_epochs WHERE session_id=? AND ${where}`, ...keys) as unknown as HostedSubscriptionEpoch | undefined;
    if (row && (!Number.isSafeInteger(row.epoch) || row.epoch < 1)) return fail('control_conflict', 'invalid persisted hosted epoch');
    return row ?? null;
  }
  getActiveHostedSubscriptionEpoch(sessionId: string): HostedSubscriptionEpoch | null {
    return this.hostedSubscriptionEpoch("state='active' ORDER BY epoch DESC LIMIT 1", sessionId);
  }
  activeBusinessEpoch(sessionId: string): number {
    return this.getActiveHostedSubscriptionEpoch(sessionId)?.epoch ?? this.connectionGeneration(sessionId);
  }
  isBusinessEpochCurrent(sessionId: string, expected: number | undefined): boolean {
    if (expected === undefined) return false;
    const active = this.getActiveHostedSubscriptionEpoch(sessionId);
    if (active) return active.epoch === expected;
    const maxEpoch = this.maxHostedSubscriptionEpoch(sessionId);
    return this.connectionGeneration(sessionId) === expected && (maxEpoch === 0 || expected > maxEpoch);
  }
  findHostedSubscriptionEpoch(sessionId: string, hostInstanceId: string, subscriptionId: string): HostedSubscriptionEpoch | null {
    return this.hostedSubscriptionEpoch('host_instance_id=? AND subscription_id=?', sessionId, hostInstanceId, subscriptionId);
  }
  maxHostedSubscriptionEpoch(sessionId: string): number {
    validateHostedEpochKeys(sessionId);
    const epoch = this.row('SELECT MAX(epoch) AS epoch FROM hosted_subscription_epochs WHERE session_id=?', sessionId)?.epoch;
    if (epoch === null) return 0;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return fail('control_conflict', 'invalid persisted hosted epoch');
    return epoch;
  }
  private closeHostedSubscriptionEpochsInTransaction(sessionId: string, state: 'closed' | 'retired' | 'expired' = 'closed'): void {
    this.run("UPDATE hosted_subscription_epochs SET state=?,updated_at=? WHERE session_id=? AND state='active'",
      state, new Date().toISOString(), sessionId);
  }
  getHostedRetirement(id: string): VerifiedHostedRetirement | null {
    return this.row(`SELECT retire_id AS retireId, instance_id AS instanceId, subscription_id AS subscriptionId,
      final_seq AS finalSeq, state FROM hosted_retirements WHERE session_id=?`, id) as unknown as VerifiedHostedRetirement ?? null;
  }
  pendingHostedRetirementExits(): string[] {
    return this.db.prepare("SELECT session_id FROM hosted_retirements WHERE state='confirmed'").all().map(row => row.session_id as string);
  }
  clearHostedRetirement(id: string, retireId: string): void {
    this.run('DELETE FROM hosted_retirements WHERE session_id=? AND retire_id=?', id, retireId);
  }
  recordHostedRetirement(id: string, evidence: VerifiedHostedRetirement): boolean {
    return this.transaction(() => {
      const cursor = this.getHostedCursor(id);
      const { retireId, instanceId, subscriptionId, finalSeq, state } = evidence;
      if (cursor?.instanceId !== instanceId || cursor.lastSeq !== finalSeq) return false;
      const prior = this.getHostedRetirement(id);
      if (prior?.instanceId === instanceId) {
        if (prior.retireId !== retireId ||
            prior.subscriptionId !== subscriptionId || prior.finalSeq !== finalSeq) return false;
        if (prior.state === 'confirmed' && state === 'cold') {
          this.run("UPDATE hosted_retirements SET state='cold' WHERE session_id=?", id);
        }
        return true;
      }
      const active = this.getActiveHostedSubscriptionEpoch(id);
      // A detached host has no negotiated lease from which to label its final marker.
      // The exact instance and final cursor still fence that subscription's last event.
      if ((active && (active.hostInstanceId !== instanceId ||
          (subscriptionId !== null && active.subscriptionId !== subscriptionId))) ||
          (subscriptionId !== null && !this.findHostedSubscriptionEpoch(id, instanceId, subscriptionId))) return false;
      if (prior) this.clearHostedRetirement(id, prior.retireId);
      this.run('INSERT INTO hosted_retirements VALUES(?,?,?,?,?,?)', id, retireId, instanceId, subscriptionId, finalSeq, state);
      this.closeHostedSubscriptionEpochsInTransaction(id, 'retired');
      const session = this.getSession(id);
      this.updateSessionInTransaction({ ...session, status: 'read_only', revision: session.revision + 1,
        control: { ...session.control, owner: null, input: 'unavailable', generation: session.control.generation + 1,
          reason: 'session host retired cleanly' } }, session);
      return true;
    });
  }
  private commitHostedSubscriptionEpochInTransaction(sessionId: string, hostInstanceId: string, subscriptionId: string, targetEpoch: number): void {
    if (!Number.isSafeInteger(targetEpoch) || targetEpoch < 1) return fail('control_conflict', 'invalid hosted epoch');
    const prior = this.findHostedSubscriptionEpoch(sessionId, hostInstanceId, subscriptionId);
    if (prior) {
      if (prior.state !== 'active') return fail('control_conflict', 'hosted subscription already closed');
      if (prior.epoch !== targetEpoch) return fail('control_conflict', 'hosted subscription epoch changed');
      return;
    }
    if (targetEpoch <= this.maxHostedSubscriptionEpoch(sessionId)) return fail('control_conflict', 'hosted epoch must advance');
    this.closeHostedSubscriptionEpochsInTransaction(sessionId);
    this.run("INSERT INTO hosted_subscription_epochs VALUES(?,?,?,?,'active',?)",
      sessionId, hostInstanceId, subscriptionId, targetEpoch, new Date().toISOString());
  }
  commitHostedObservation(sessionId: string, instanceId: string, seq: number, apply: () => void): boolean {
    return this.transaction(() => {
      const cursor = this.getHostedCursor(sessionId);
      if (!cursor || cursor.instanceId !== instanceId || !Number.isSafeInteger(seq) || seq < 0) return fail('snapshot_required', 'hosted observation cursor changed');
      if (seq <= cursor.lastSeq) return false;
      if (seq !== cursor.lastSeq + 1) return fail('snapshot_required', 'hosted observation sequence gap');
      apply();
      this.setHostedCursor(sessionId, { ...cursor, lastSeq: seq });
      return true;
    });
  }
  commitHostedRestore(params: {
    sessionId: string; expectedRevision: number; controlGeneration: number;
    instanceId: string; barrierSeq: number; releaseDir: string;
    snapshot?: HostedLiveSnapshot | undefined; verifiedEvidence?: VerifiedHostedLiveEvidence; replayedEvents: PlatformObservation[];
    generationOffset?: HostedGenerationOffset;
    coldAttachment?: boolean;
    subscription?: { id: string; epoch: number } | undefined;
    recoveryGeneration?: number | undefined;
    inputReceipts?: ReadonlyArray<{ operationId: string; turnId: string }>;
    receipts?: ReadonlyArray<{ operationId: string; receipt: unknown; verifiedInput?: true }>;
    applyObservation: (observation: PlatformObservation) => void;
  }): { applied: boolean; activeTurnIds: string[]; completedTurnIds: string[]; pendingInteractionIds: string[]; connectionGeneration: number } {
    return this.transaction(() => {
      const { sessionId, snapshot } = params;
      const current = this.session(sessionId);
      const generation = this.connectionGeneration(sessionId);
      const cursor = this.getHostedCursor(sessionId);
      if (current.revision !== params.expectedRevision || current.control.generation !== params.controlGeneration ||
          !this.hasInteractiveIntent(sessionId) || this.isDetached(sessionId) ||
          this.getRecoveryQuarantine(sessionId)?.generation !== params.recoveryGeneration ||
          (cursor?.instanceId === params.instanceId && params.barrierSeq < cursor.lastSeq) ||
          (!snapshot && cursor?.instanceId !== params.instanceId)) {
        return { applied: false, activeTurnIds: [], completedTurnIds: [], pendingInteractionIds: [], connectionGeneration: generation };
      }
      if (snapshot) this.mergeHostedSnapshot(current, generation, snapshot, params.verifiedEvidence);
      if (params.subscription) {
        const { id, epoch } = params.subscription;
        this.commitHostedSubscriptionEpochInTransaction(sessionId, params.instanceId, id, epoch);
      } else this.closeHostedSubscriptionEpochsInTransaction(sessionId);
      for (const { operationId, receipt, verifiedInput } of params.receipts ?? []) {
        if (receipt && typeof receipt === 'object' && 'providerRejection' in receipt) {
          this.reconcileHostedReceipt(sessionId, operationId, receipt, snapshot, verifiedInput);
        }
      }
      for (const observation of params.replayedEvents) params.applyObservation(observation);
      for (const { operationId, turnId } of params.inputReceipts ?? []) {
        this.reconcileHostedReceipt(sessionId, operationId, { status: 'submitted', nativeReference: turnId }, snapshot);
      }
      for (const { operationId, receipt, verifiedInput } of params.receipts ?? []) {
        this.reconcileHostedReceipt(sessionId, operationId, receipt, snapshot, verifiedInput);
      }
      if (params.subscription && this.connectionGeneration(sessionId) !== params.subscription.epoch) {
        return fail('control_conflict', 'hosted epoch does not match connection generation');
      }
      const snapshotProvesIdle = Boolean(
        snapshot &&
        snapshot.activeTurnId === null &&
        snapshot.session?.status !== 'running' &&
        !snapshot.turns.some(turn => !isTerminalTurn(turn.status)),
      );
      if (snapshot && (params.coldAttachment || snapshotProvesIdle)) {
        for (const turn of this.listTurns(sessionId)) {
          if (!isTerminalTurn(turn.status) && turn.turnId !== snapshot.activeTurnId) this.failPreviousHostedTurn(turn);
        }
        for (const row of this.db.prepare("SELECT ot.turn_id, ot.operation_id FROM operation_turns ot JOIN outbox o USING(operation_id) WHERE ot.session_id=? AND o.state IN ('in_flight','unknown')").all(sessionId)) {
          if (String(row.turn_id) !== snapshot.activeTurnId) this.failPreviousHostedTurn({ turnId: String(row.turn_id), sessionId, inputId: String(row.operation_id), startedAt: null, model: null, outputIds: [] });
        }
      }
      if (params.generationOffset) this.setHostedGenerationOffset(sessionId, params.generationOffset);
      else if (cursor && cursor.instanceId !== params.instanceId) {
        this.run('DELETE FROM hosted_generation_offsets WHERE session_id=?', sessionId);
      }
      this.setHostedCursor(sessionId, { instanceId: params.instanceId, lastSeq: params.barrierSeq, releaseDir: params.releaseDir });
      // The authenticated barrier fences the former dispatcher even if its lease timer has not elapsed.
      this.recoverAbandonedInFlightForSession(sessionId, Infinity);
      const turns = this.listTurns(sessionId);
      return {
        applied: true,
        activeTurnIds: turns.filter(turn => turn.status === 'running' || turn.status === 'queued').map(turn => turn.turnId),
        completedTurnIds: turns.filter(turn => turn.status === 'completed').map(turn => turn.turnId),
        pendingInteractionIds: this.snapshotInteractions(sessionId).filter(i => i.status === 'awaiting_answer' || i.status === 'answer_pending_delivery').map(i => i.interactionId),
        connectionGeneration: this.connectionGeneration(sessionId),
      };
    });
  }
  private failPreviousHostedTurn(turn: Omit<Turn, 'status' | 'endedAt'>): void {
    this.eventFor(turn.sessionId, turn.turnId, 0, 'adapter.stream_failed', null, {
      definiteFailure: false, reason: 'previous hosted connection ended' });
    this.putTurnInTransaction({ ...turn, status: 'failed', endedAt: new Date().toISOString() });
  }
  reconcileStaleRunningTurns(sessionId: string): boolean {
    return this.transaction(() => {
      this.session(sessionId);
      let changed = false;
      const closedTurnIds = new Set<string>();
      for (const turn of this.listTurns(sessionId)) {
        if (!isTerminalTurn(turn.status)) {
          this.failPreviousHostedTurn(turn);
          closedTurnIds.add(turn.turnId);
          changed = true;
        }
      }
      const currentGeneration = this.connectionGeneration(sessionId);
      const boundInFlight = this.db.prepare(`
        SELECT ot.turn_id, ot.operation_id, o.connection_generation
        FROM operation_turns ot JOIN outbox o USING(operation_id)
        WHERE ot.session_id=? AND o.state='in_flight'
      `).all(sessionId);
      for (const row of boundInFlight) {
        const turnId = String(row.turn_id);
        const opId = String(row.operation_id);
        if (closedTurnIds.has(turnId) || Number(row.connection_generation) < currentGeneration) {
          if (!closedTurnIds.has(turnId)) {
            this.failPreviousHostedTurn({ turnId, sessionId, inputId: opId, startedAt: null, model: null, outputIds: [] });
            closedTurnIds.add(turnId);
          }
          const out = this.getOutbox(opId);
          const op = this.getOperation(opId);
          if (out.state === 'in_flight' && (op.status === 'unknown' || canTransitionOperation(op.status, 'unknown'))) {
            this.markUnknownInTransaction(opId);
          }
          changed = true;
        }
      }
      const stalePriorOutbox = this.db.prepare(`
        SELECT operation_id FROM outbox
        WHERE json_extract(context,'$.targetId')=? AND state='in_flight' AND connection_generation<?
      `).all(sessionId, currentGeneration);
      for (const row of stalePriorOutbox) {
        const opId = String(row.operation_id);
        const op = this.getOperation(opId);
        if (op.status === 'unknown' || canTransitionOperation(op.status, 'unknown')) {
          this.markUnknownInTransaction(opId);
          changed = true;
        }
      }
      const latest = this.session(sessionId);
      if (latest.status === 'running' && !this.hasOpenInteraction(sessionId)) {
        this.updateSessionInTransaction({ ...latest, status: 'idle', revision: latest.revision + 1 }, latest);
        changed = true;
      }
      return changed;
    });
  }
  unsettledHostedOperationIds(sessionId: string): string[] {
    return this.db.prepare(`SELECT operation_id FROM outbox WHERE state IN ('in_flight','unknown') AND json_extract(context,'$.targetId')=?
      UNION ALL SELECT operation_id FROM steer_outbox_v1 WHERE state IN ('in_flight','unknown') AND json_extract(context,'$.targetId')=?`)
      .all(sessionId, sessionId).map(row => String(row.operation_id));
  }
  reconcileHostedReceipt(sessionId: string, id: string, value: unknown, snapshot?: HostedLiveSnapshot, verifiedInput?: true, finalOnly = false): void {
    if (!this.transactionDepth) return this.transaction(() => this.reconcileHostedReceipt(sessionId, id, value, snapshot, verifiedInput, finalOnly));
    if (!value || typeof value !== 'object') return;
    const receipt = value as Partial<PlatformAcknowledgement> & { providerRejection?: { code?: unknown; message?: unknown } };
    const out = this.getOutbox(id), op = this.getOperation(id);
    if (out.context.targetId !== sessionId || !['in_flight', 'unknown'].includes(out.state) ||
        (op.status !== 'accepted' && !canTransitionOperation(op.status, 'accepted'))) return;
    const command = this.getHostedCommand(id);
    if (command && (!verifiedInput || command.sessionId !== sessionId || command.parentOperationId ||
        !['submitted', 'waiting_late_result', 'unknown_escalated'].includes(command.state))) return;
    const members = command ? this.db.prepare(`SELECT h.operation_id FROM hosted_command_states h
      JOIN operations o ON o.id=h.operation_id WHERE h.parent_operation_id=? ORDER BY o.rowid`).all(id)
      .map(row => String(row.operation_id)) : [];
    if (receipt.status !== 'submitted' || receipt.providerRejection) {
      const rejection = receipt.providerRejection, code = rejection?.code;
      if ((op.status !== 'accepted' || out.kind === 'interruptTurn') && typeof code === 'string' && code !== 'outcome_unknown' && Object.hasOwn(errorDefaults, code)) {
        const error = contractError(code as ErrorCode, typeof rejection?.message === 'string' ? rejection.message : undefined);
        if (command) this.finishInputBatch(id, members, null, false, 'rejected', error);
        else this.reconcileOperation(id, 'failed', error);
      }
      return;
    }
    const table = this.outboxTable(id);
    const restoreClaim = () => this.run(`UPDATE ${table} SET state='in_flight' WHERE operation_id=?`, id);
    if (out.kind === 'submitInput') {
      const turnId = receipt.nativeReference;
      if (typeof turnId !== 'string' || !turnId) return;
      const input = out.payload as import('./contracts.js').SubmitInput;
      if (input.mode === 'steer') {
        if (turnId === input.requiredTurnId && op.status !== 'accepted' && input.expectedConnectionGeneration === out.connectionGeneration &&
            (command ? command.originEpoch === out.connectionGeneration && command.targetTurnId === turnId && !members.length
              : this.isBusinessEpochCurrent(sessionId, out.connectionGeneration))) {
          if (command) this.finishInputBatch(id, [], turnId, true, 'reconciled', receipt);
          else { restoreClaim(); this.completeSteer(id); }
        }
        return;
      }
      const owner = this.row('SELECT operation_id FROM operation_turns WHERE session_id=? AND turn_id=?', sessionId, turnId);
      const linked = this.operationTurn(id);
      if ((owner && owner.operation_id !== id) || (linked && (linked.sessionId !== sessionId || linked.turnId !== turnId))) return;
      if (command) {
        if (command.originEpoch !== out.connectionGeneration || command.targetTurnId !== (input.requiredTurnId ?? null) ||
            payloadDigest(receipt.mergedOperationIds ?? []) !== payloadDigest(members)) return;
        this.finishInputBatch(id, members, turnId, false, 'reconciled', receipt);
        return;
      }
      const mergedIds = Array.isArray(receipt.mergedOperationIds) && input.mode === 'queue'
        ? [...new Set(receipt.mergedOperationIds)].filter(mergedId => {
          if (typeof mergedId !== 'string' || mergedId === id) return false;
          const row = this.row(`SELECT state FROM outbox WHERE operation_id=? AND kind='submitInput'
            AND json_extract(context,'$.targetId')=? AND json_extract(payload,'$.mode')='queue'`, mergedId, sessionId);
          return (row?.state === 'in_flight' || row?.state === 'unknown') && !this.operationTurn(mergedId);
        }) : [];
      for (const mergedId of mergedIds) this.run("UPDATE outbox SET state='in_flight' WHERE operation_id=?", mergedId);
      restoreClaim();
      this.acceptSubmission(id, turnId, mergedIds);
    } else if (out.kind === 'updateSessionSettings' && receipt.settingsApplied === true && op.status !== 'accepted') {
      restoreClaim();
      this.confirmSettings(id, out.payload as Parameters<UnifiedStore['confirmSettings']>[1]);
    } else if (out.kind === 'resolveInteraction') {
      const interaction = this.findInteraction((out.payload as ResolveInteraction).interactionId);
      if (interaction?.status !== 'answer_pending_delivery' || interaction.connectionGeneration !== out.connectionGeneration) return;
      restoreClaim();
      this.acceptResponseSubmission(id);
    } else if (out.kind === 'interruptTurn') {
      const { turnId } = out.payload as { turnId: string };
      if (receipt.nativeReference !== turnId || (command && (command.targetTurnId !== turnId ||
          command.originEpoch !== out.connectionGeneration || !this.interruptOriginCurrent(command)))) return;
      const row = this.row('SELECT value FROM turns WHERE session_id=? AND id=?', sessionId, turnId);
      const turn = row && parse<Turn>(row.value);
      if (turn && isTerminalTurn(turn.status)) this.settleInterruptsInTransaction(turn);
      else if (!finalOnly && op.status !== 'accepted' && command?.state !== 'unknown_escalated') {
        restoreClaim();
        this.acceptSubmission(id, turnId);
        if (command?.state === 'submitted') this.markHostedCommandWaitingLateResult(id);
      }
    } else if (out.kind === 'archiveSession') {
      if (op.status === 'accepted') return;
      restoreClaim();
      this.acceptSubmission(id, receipt.nativeReference ?? null);
    } else if (out.kind === 'requestControl' || out.kind === 'releaseControl') {
      const current = this.session(sessionId);
      const acquired = out.kind === 'requestControl';
      const confirmed = acquired ? receipt.nativeReference === current.native.nativeSessionId
        : ['unsubscribed', 'notSubscribed', 'notLoaded'].includes(receipt.nativeReference ?? '');
      if (!confirmed || (!snapshot?.session && current.control.generation <= out.context.controlGeneration) ||
          current.control.input !== (acquired ? 'available' : 'unavailable') ||
          current.control.owner !== (acquired ? current.native.serviceId : null)) return;
      if (acquired) this.run('INSERT OR IGNORE INTO interactive_intent(session_id) VALUES(?)', sessionId);
      else {
        this.run('DELETE FROM interactive_intent WHERE session_id=?', sessionId);
        this.closeHostedSubscriptionEpochsInTransaction(sessionId);
      }
      this.reconcileOperation(id, 'completed');
    }
  }
  private mergeHostedSnapshot(current: Session, generation: number, snapshot: HostedLiveSnapshot, evidence?: VerifiedHostedLiveEvidence): void {
    const { sessionId } = current;
    const native = snapshot.session;
    const nextGeneration = snapshot.connectionGeneration;
    if (!native || payloadDigest(native.native) !== payloadDigest(current.native) || native.project !== current.project ||
        !Number.isSafeInteger(native.control.generation) || native.control.generation < 0 ||
        nextGeneration === null || !Number.isSafeInteger(nextGeneration) || nextGeneration < generation) return fail('control_conflict', 'hosted native connection changed');
    if (snapshot.interactions.some(row => row.sessionId !== current.native.nativeSessionId && row.sessionId !== sessionId)) {
      return fail('invalid_request', 'hosted snapshot session mismatch');
    }
    const active = ['running', 'waiting_approval', 'waiting_question'].includes(current.status) ||
      snapshot.activeTurnId !== null || snapshot.turns.some(turn => turn.status === 'running' || turn.status === 'queued') ||
      this.hasUnfinishedSessionWork(sessionId);
    // Validate before the new generation expires pending interactions.
    for (const value of snapshot.interactions) {
      const old = this.findInteraction(value.interactionId);
      const incomingActive = value.status === 'awaiting_answer' || value.status === 'answer_pending_delivery';
      if (old && (old.sessionId !== sessionId || old.turnId !== value.turnId ||
          old.nativeRequestId !== value.nativeRequestId || old.toolInputDigest !== value.toolInputDigest ||
          (incomingActive && old.connectionGeneration !== value.connectionGeneration))) {
        return fail('invalid_request', 'hosted request identity changed');
      }
    }
    if (nextGeneration > generation) this.setConnectionGenerationInTransaction(sessionId, generation, nextGeneration);
    const control = { ...native.control, generation: nextGeneration === generation
      ? current.control.generation : Math.max(current.control.generation + 1, native.control.generation) };
    const session = { ...native, sessionId, revision: current.revision, control };
    if (session.archived === undefined && current.archived !== undefined) session.archived = current.archived;
    if (payloadDigest(session) !== payloadDigest(current)) this.updateSessionInTransaction({ ...session, revision: current.revision + 1 }, current);
    this.ingestHistoryInTransaction(current, snapshot, { kind: 'snapshot', evidence, active });
    for (const interaction of snapshot.interactions) {
      const old = this.findInteraction(interaction.interactionId);
      const value = { ...interaction, sessionId };
      if (old) {
        if (old.status === 'awaiting_answer' || old.status === 'answer_pending_delivery') {
          if (interaction.status === 'awaiting_answer') {
            this.run('INSERT OR IGNORE INTO native_interactions(id,value) VALUES(?,?)', value.interactionId, JSON.stringify(interaction));
          }
          if (value.status === 'resolved' || value.status === 'expired' || value.status === 'cancelled') {
            const delivery = this.responseDelivery(value.interactionId);
            // Keep the operation for the journal's ResponseEvidence to settle, even if the native request is already closed.
            const result = this.weakNativeResult(value.nativeResult, delivery);
            this.updateInteractionInTransaction(old, value.status, result, 'interaction.native_result');
            this.closeResponseDelivery(delivery);
          }
        }
      } else if (value.status === 'awaiting_answer' && value.connectionGeneration === nextGeneration) {
        this.insertInteraction(value, interaction);
      } else if (value.status !== 'awaiting_answer' && value.status !== 'answer_pending_delivery') {
        this.run('INSERT INTO interactions(id,session_id,value) VALUES(?,?,?)', value.interactionId, sessionId, JSON.stringify(value));
        this.eventFor(sessionId, value.interactionId, value.revision, 'interaction.created', null, value);
      }
    }
  }
  abandonHostedSession(sessionId: string): void {
    this.transaction(() => {
      this.clearHostedCursor(sessionId);
      this.closeHostedSubscriptionEpochsInTransaction(sessionId);
      this.run('DELETE FROM hosted_generation_offsets WHERE session_id=?', sessionId);
    });
  }
  hasInteractiveIntent(id:string):boolean { return !!this.row('SELECT session_id FROM interactive_intent WHERE session_id=?',id); }
  maxConnectionGeneration(): number {
    const row = this.row(`SELECT MAX(value) AS value FROM (
      SELECT MAX(connection_generation) AS value FROM sessions
      UNION ALL SELECT MAX(connection_generation) FROM recovery_quarantine
      UNION ALL SELECT MAX(epoch) FROM hosted_subscription_epochs
    )`);
    return Number(row?.value ?? 0);
  }
  /** Attach a native mapping and an idempotent bootstrap receipt in one transaction. */
  attachSession(context: WriteContext, session: Session, payload: unknown, connectionGeneration?: number | null,
    observed?: AttachSnapshot, recoverQuarantine?: boolean, hostedOffset?: HostedGenerationOffset): Operation;
  attachSession(context: WriteContext, session: Session, payload: unknown, connectionGeneration: number | null,
    observed: AttachSnapshot, recoverQuarantine: boolean,
    hostedOffset: HostedGenerationOffset | undefined, deferReceipt: boolean): Operation | null;
  attachSession(context: WriteContext, session: Session, payload: unknown, connectionGeneration: number | null = null, observed?: AttachSnapshot, recoverQuarantine = false, hostedOffset?: HostedGenerationOffset, deferReceipt = false): Operation | null { return this.transaction(() => {
    const old = this.existing(context, 'attachSession', payload); if (old.operation) return old.operation;
    if (connectionGeneration !== null && (!Number.isSafeInteger(connectionGeneration) || connectionGeneration < 0)) return fail('invalid_request','invalid connection generation');
    const existing = this.findSession(session.native); const mapped = existing ?? session;
    const previousGeneration = existing ? this.connectionGeneration(mapped.sessionId) : null;
    if (!existing) this.run('INSERT INTO sessions(id,value,revision,control_generation,connection_generation) VALUES(?,?,?,?,?)',mapped.sessionId,JSON.stringify(mapped),mapped.revision,mapped.control.generation,connectionGeneration ?? 0);
    else if (previousGeneration !== null && connectionGeneration !== null && connectionGeneration !== previousGeneration) {
      if (connectionGeneration < previousGeneration) return fail('interaction_expired', 'stale connection generation');
      this.setConnectionGenerationInTransaction(mapped.sessionId, previousGeneration, connectionGeneration);
    }
    if (existing && (payload as {mode?:string}).mode === 'interactive') {
      const current=this.getSession(existing.sessionId);
      if (session.control.generation <= current.control.generation) return fail('control_conflict','control generation must advance');
      const updated={...session,sessionId:existing.sessionId,revision:current.revision+1};
      const reconciled = recoverQuarantine && connectionGeneration !== null && connectionGeneration === previousGeneration;
      if (reconciled) {
        if (!observed) return fail('invalid_request', 'recovery requires a native snapshot');
        this.reconcileRecoveryInteractions(mapped.sessionId, connectionGeneration, observed.interactions);
      }
      this.updateSessionInTransaction(updated,current,reconciled);
    }
    if (observed) {
      this.ingestHistoryInTransaction(mapped, observed, {
        kind: 'attach', baseline: !!existing && (payload as { mode?: string }).mode === 'interactive',
      });
      for (const native of observed.interactions) { const value={...native,sessionId:mapped.sessionId}; const prior=this.row('SELECT session_id FROM interactions WHERE id=?',value.interactionId); if(prior && prior.session_id !== mapped.sessionId) return fail('idempotency_conflict','interaction id belongs to another session'); if(!prior) { if(value.connectionGeneration !== this.connectionGeneration(mapped.sessionId)) { if(hostedOffset && native.status !== 'awaiting_answer') continue; return fail('interaction_expired'); } this.run('INSERT INTO interactions(id,session_id,value) VALUES(?,?,?)',value.interactionId,mapped.sessionId,JSON.stringify(value)); if(native.status === 'awaiting_answer') this.run('INSERT INTO native_interactions(id,value) VALUES(?,?)',value.interactionId,JSON.stringify(native)); this.eventFor(mapped.sessionId,value.interactionId,value.revision,'interaction.created',null,value); } }
    }
    if ((payload as {mode?:string}).mode === 'interactive') this.run('INSERT OR IGNORE INTO interactive_intent(session_id) VALUES(?)',mapped.sessionId);
    if (recoverQuarantine && !deferReceipt) this.run('DELETE FROM recovery_quarantine WHERE session_id=?',mapped.sessionId);
    if (hostedOffset) this.setHostedGenerationOffset(mapped.sessionId, hostedOffset);
    if (deferReceipt) return null;
    const op: Operation = {operationId:context.operationId,idempotencyKey:context.idempotencyKey,targetId:context.targetId,action:'attachSession',payloadDigest:old.digest,status:'completed',revision:1,error:null,result:{kind:'session',sessionId:mapped.sessionId}};
    this.run('INSERT INTO operations(id,idem,digest,value) VALUES(?,?,?,?)',op.operationId,op.idempotencyKey,old.digest,JSON.stringify(op));
    this.run('INSERT INTO outbox(operation_id,kind,payload,context,connection_generation,state) VALUES(?,?,?,?,?,?)',op.operationId,'attachSession',JSON.stringify(payload),JSON.stringify(context),connectionGeneration ?? 0,'done');
    this.eventFor(mapped.sessionId,op.operationId,1,'operation.completed',op.operationId,op);return op;
  }); }
  /** Record a new attach receipt for an already-authorized unchanged session. */
  reuseAttachedSession(context:WriteContext, session:Session, payload:unknown):Operation { return this.transaction(()=>{
    const old=this.existing(context,'attachSession',payload); if(old.operation) return old.operation;
    const current=this.findSession(session.native); if(!current || payloadDigest(current)!==payloadDigest(session) || this.isDetached(current.sessionId)) return fail('control_conflict','attached session changed');
    if ((payload as {mode?:string}).mode === 'interactive') this.run('INSERT OR IGNORE INTO interactive_intent(session_id) VALUES(?)',current.sessionId);
    const op:Operation={operationId:context.operationId,idempotencyKey:context.idempotencyKey,targetId:context.targetId,action:'attachSession',payloadDigest:old.digest,status:'completed',revision:1,error:null,result:{kind:'session',sessionId:current.sessionId}};
    this.run('INSERT INTO operations(id,idem,digest,value) VALUES(?,?,?,?)',op.operationId,op.idempotencyKey,old.digest,JSON.stringify(op));
    this.run('INSERT INTO outbox(operation_id,kind,payload,context,connection_generation,state) VALUES(?,?,?,?,?,?)',op.operationId,'attachSession',JSON.stringify(payload),JSON.stringify(context),this.connectionGeneration(current.sessionId),'done');
    this.eventFor(current.sessionId,op.operationId,1,'operation.completed',op.operationId,op); return op;
  }); }
  private settleTurn(turn: Turn, deferInterrupts = false): void {
    if (!isTerminalTurn(turn.status)) return;
    if (!deferInterrupts) this.settleInterruptsInTransaction(turn);
    const row = this.row('SELECT operation_id FROM operation_turns WHERE session_id=? AND turn_id=?',turn.sessionId,turn.turnId); if (!row) return;
    const id=String(row.operation_id), op=this.getOperation(id); if (op.status !== 'accepted' && op.status !== 'unknown') return;
    const status = turn.status === 'completed' ? 'completed' : 'failed'; const next: Operation = {...op,status,revision:op.revision+1,error:null,result:{kind:'turn',turnId:turn.turnId,status:turn.status as 'completed'|'failed'|'interrupted'}};
    this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(next),id); this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id); this.eventFor(turn.sessionId,id,next.revision,`operation.${status}`,id,next);
  }
  private interruptOriginCurrent(command: HostedCommandRecord): boolean {
    if (command.originSubscriptionId === null) {
      const cursor = this.getHostedCursor(command.sessionId);
      return (!cursor || cursor.instanceId === command.originInstanceId) && this.isBusinessEpochCurrent(command.sessionId, command.originEpoch);
    }
    const active = this.getActiveHostedSubscriptionEpoch(command.sessionId);
    return active?.epoch === command.originEpoch && active.hostInstanceId === command.originInstanceId &&
      active.subscriptionId === command.originSubscriptionId && this.connectionGeneration(command.sessionId) === active.epoch;
  }
  private settleInterruptsInTransaction(turn: Turn): void {
    const rows = this.db.prepare(`SELECT operation_id,state FROM outbox
      WHERE kind='interruptTurn' AND state IN ('pending','in_flight','unknown')
        AND json_extract(context,'$.targetId')=? AND json_extract(payload,'$.turnId')=?`).all(turn.sessionId,turn.turnId);
    if (!rows.length) return;
    const uncertain = turn.status === 'failed' && this.hasUncertainTurnOutcome(turn.sessionId,turn.turnId);
    for (const row of rows) {
      const id = String(row.operation_id);
      const op = this.getOperation(id), command = this.getHostedCommand(id);
      if (command && !this.interruptOriginCurrent(command)) continue;
      if (uncertain) {
        if (row.state === 'in_flight') this.markUnknownInTransaction(id);
        if (row.state === 'pending') {
          this.updateOperationInTransaction(op,'unknown',contractError('outcome_unknown'));
          this.run("UPDATE outbox SET state='unknown' WHERE operation_id=?",id);
        }
        continue;
      }
      if (row.state !== 'pending' && turn.status === 'interrupted') {
        const accepted = op.status === 'received' ? this.updateOperationInTransaction(op,'accepted') : op;
        this.updateOperationInTransaction(accepted,'completed');
      } else {
        this.updateOperationInTransaction(op,'failed',contractError('busy','turn is no longer running'));
      }
      this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id);
      if (command) this.settleHostedCommand({ ...command, state: 'reconciled', evidence: turn });
    }
  }
  private hasUncertainTurnOutcome(sessionId: string, turnId: string): boolean {
    const predicate = `json_extract(value,'$.objectId')=?
      AND json_extract(value,'$.type')='adapter.stream_failed'
      AND json_extract(value,'$.data.definiteFailure') IS NOT 1`;
    return !!this.row(`SELECT 1 FROM events WHERE session_id=? AND ${predicate} LIMIT 1`,sessionId,turnId) ||
      (this.eventFloor(sessionId) > 0 && !!this.row(`SELECT 1 FROM event_keys
        WHERE (json_extract(value,'$._k')=1 AND json_extract(value,'$.s')=?
          AND json_extract(value,'$.o')=? AND json_extract(value,'$.t')='adapter.stream_failed'
          AND json_extract(value,'$.u')=1)
        OR (json_extract(value,'$._k') IS NULL AND json_extract(value,'$.sessionId')=? AND ${predicate})
        LIMIT 1`,sessionId,turnId,sessionId,turnId));
  }
  confirmedSettings(id: string): {model:string|null; preferences:Record<string,string>; revision:number} | null { this.session(id); const row=this.row('SELECT value,revision FROM session_settings WHERE session_id=?',id); return row ? {...parse<{model:string|null;preferences:Record<string,string>}>(row.value),revision:Number(row.revision)} : null; }
  settingsBarrier(id: string): 'pending' | 'unknown' | null {
    const rows = this.db.prepare("SELECT state FROM outbox WHERE json_extract(context,'$.targetId')=? AND kind='updateSessionSettings' AND state IN ('pending','in_flight','unknown')").all(id);
    return rows.some(row => row.state === 'unknown') ? 'unknown' : rows.length ? 'pending' : null;
  }
  confirmSettings(id: string, value: {model:string|null;preferences:Record<string,string>}): Operation { return this.transaction(()=>{
    const op=this.getOperation(id), out=this.getOutbox(id); if(op.action!=='updateSessionSettings'||out.state!=='in_flight'||!canTransitionOperation(op.status,'accepted')||payloadDigest(out.payload)!==payloadDigest(value)) return fail('invalid_request');
    this.run('INSERT INTO session_settings(session_id,value,revision,operation_id) VALUES(?,?,1,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value,revision=session_settings.revision+1,operation_id=excluded.operation_id',op.targetId,JSON.stringify(value),id);
    const accepted=this.updateOperationInTransaction(op,'accepted');
    const done:Operation={...accepted,status:'completed',revision:accepted.revision+1};this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(done),id);this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id);this.eventFor(op.targetId,id,done.revision,'operation.completed',id,done);return done;
  }); }
  /** Persist the actual native turn reference and handle observations that arrived before the acknowledgement. */
  acceptSubmission(id: string, nativeReference: string | null, mergedIds: readonly string[] = []): Operation { return this.transaction(() => {
    const op=this.getOperation(id); const out=this.getOutbox(id); if (out.kind === 'resolveInteraction' || out.state !== 'in_flight' || (op.status !== 'accepted' && !canTransitionOperation(op.status,'accepted'))) return fail('invalid_request');
    if (op.action === 'submitInput' && nativeReference) {
      const linked = this.operationTurn(id);
      if (linked && linked.turnId !== nativeReference) return fail('idempotency_conflict');
      if (!linked) this.run('INSERT INTO operation_turns(operation_id,session_id,turn_id) VALUES(?,?,?)',id,op.targetId,nativeReference);
    }
    if (op.status !== 'accepted') this.updateOperationInTransaction(op,'accepted');
    for (const mergedId of mergedIds) {
      const mergedOp = this.getOperation(mergedId);
      const mergedOut = this.getOutbox(mergedId);
      if (mergedOut.state !== 'in_flight') continue;
      const acceptedMerged = canTransitionOperation(mergedOp.status, 'accepted')
        ? this.updateOperationInTransaction(mergedOp, 'accepted')
        : mergedOp;
      if (canTransitionOperation(acceptedMerged.status, 'completed')) {
        this.updateOperationInTransaction(acceptedMerged, 'completed');
      }
      this.run("UPDATE outbox SET state='done' WHERE operation_id=?", mergedId);
    }
    if (op.action === 'submitInput' && nativeReference) {const row=this.row('SELECT value FROM turns WHERE id=? AND session_id=?',nativeReference,op.targetId); if(row) this.settleTurn(parse<Turn>(row.value));}
    if (out.kind === 'archiveSession') {
      const current = this.session(op.targetId), { archived } = out.payload as { archived: boolean };
      if (current.archived !== archived) this.updateSessionInTransaction({...current, archived, revision:current.revision+1},current);
      this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id);
    }
    return this.getOperation(id);
  }); }
  /** A locally written reply has no remaining send work. Keep its payload for native evidence. */
  acceptResponseSubmission(id: string): Operation { return this.transaction(() => {
    const op = this.getOperation(id), out = this.getOutbox(id);
    if (out.kind !== 'resolveInteraction' || op.action !== out.kind || out.state === 'pending') return fail('invalid_request');
    if (out.state !== 'in_flight') return op;
    if (op.status !== 'accepted' && !canTransitionOperation(op.status, 'accepted')) return fail('invalid_request');
    const accepted = op.status === 'accepted' ? op : this.updateOperationInTransaction(op, 'accepted');
    this.run("UPDATE outbox SET state='done' WHERE operation_id=?", id);
    return accepted;
  }); }
  private updateOperationInTransaction(op: Operation, status: OperationStatus, error: ContractError | null = null): Operation {
    const next: Operation = { ...op, status, revision: op.revision + 1, error };
    this.run('UPDATE operations SET value=? WHERE id=?', JSON.stringify(next), op.operationId);
    this.eventFor(op.targetId, op.operationId, next.revision, `operation.${status}`, op.operationId, next);
    return next;
  }
  completeControl(id: string, observed: Session, connectionGeneration?: number, offset?: HostedGenerationOffset): Operation { return this.transaction(() => {
    const op = this.getOperation(id), out = this.getOutbox(id), current = this.session(op.targetId);
    if (out.state !== 'in_flight' || !['requestControl','releaseControl'].includes(out.kind) ||
        current.control.generation !== out.context.controlGeneration || this.connectionGeneration(current.sessionId) !== out.connectionGeneration) return fail('control_conflict');
    const done = this.updateOperationInTransaction(this.updateOperationInTransaction(op,'accepted'),'completed');
    this.run("UPDATE outbox SET state='done' WHERE operation_id=?",id);
    if (out.kind === 'releaseControl') this.run('DELETE FROM interactive_intent WHERE session_id=?',current.sessionId);
    else this.run('INSERT OR IGNORE INTO interactive_intent(session_id) VALUES(?)',current.sessionId);
    if (connectionGeneration !== undefined && connectionGeneration !== out.connectionGeneration) {
      this.setConnectionGenerationInTransaction(current.sessionId,out.connectionGeneration,connectionGeneration);
    }
    this.updateSessionInTransaction({...observed,revision:current.revision+1},current);
    if (observed.control.input !== 'available') this.closeHostedSubscriptionEpochsInTransaction(current.sessionId);
    if (offset) this.setHostedGenerationOffset(current.sessionId, offset);
    return done;
  }); }
  private putTurnInTransaction(turn: Turn, observedAt?: number, deferInterrupts = false): boolean {
    this.session(turn.sessionId);
    const old = this.row('SELECT value FROM turns WHERE session_id=? AND id=?',turn.sessionId,turn.turnId);
    const prior = old ? parse<Turn>(old.value) : undefined;
    if (prior && prior.sessionId !== turn.sessionId) return fail('invalid_request');
    const next = { ...turn, startedAt: timestampMs(turn.startedAt) !== null ? turn.startedAt : prior?.startedAt ?? null };
    const generation = this.connectionGeneration(turn.sessionId);
    if (prior && (isTerminalTurn(prior.status) || payloadDigest(prior) === payloadDigest(next))) {
      // A history write can win the race with the matching live observation.
      // Give new live evidence its own cursor even when the turn JSON is unchanged.
      const recorded = observedAt !== undefined && turn.status === prior.status &&
        this.turnProgress.recordTurn(turn, generation, this.eventWatermark(turn.sessionId) + 1, observedAt, true);
      if (recorded) this.eventFor(prior.sessionId,prior.turnId,0,'turn.updated',null,prior);
      this.settleTurn(prior, deferInterrupts);
      return recorded;
    }
    this.run('INSERT INTO turns(id,session_id,value) VALUES(?,?,?) ON CONFLICT(session_id,id) DO UPDATE SET value=excluded.value',
      next.turnId,next.sessionId,JSON.stringify(next));
    const event = this.eventFor(next.sessionId,next.turnId,0,'turn.updated',null,next);
    this.turnProgress.recordTurn(turn,generation,event.sequence,observedAt);
    this.settleTurn(next, deferInterrupts);
    return true;
  }
  putTurn(turn: Turn): void { this.transaction(() => this.putTurnInTransaction(turn)); }
  /** Record already-proven old terminal turns as baseline without emitting historical events. */
  baselineReadonlyTurns(sessionId:string,turns:Turn[]):void { this.transaction(()=>{
    const current=this.session(sessionId);
    if(current.status!=='read_only'||current.control.input==='available')return fail('busy');
    for(const turn of turns) {
      if(turn.sessionId!==sessionId||!isTerminalTurn(turn.status))return fail('invalid_request');
      const row=this.row('SELECT value FROM turns WHERE session_id=? AND id=?',sessionId,turn.turnId);
      if(row) {
        const prior=parse<Turn>(row.value);
        if(prior.sessionId!==sessionId)return fail('invalid_request');
        if(isTerminalTurn(prior.status))continue;
        this.turnProgress.recordTurn(turn,this.connectionGeneration(sessionId),this.eventWatermark(sessionId));
      }
      this.run('INSERT INTO turns(id,session_id,value) VALUES(?,?,?) ON CONFLICT(session_id,id) DO UPDATE SET value=excluded.value',
        turn.turnId,sessionId,JSON.stringify(turn));
    }
  }); }

  operationTurn(id: string): { sessionId: string; turnId: string } | null {
    const row = this.row(`SELECT session_id,turn_id FROM operation_turns WHERE operation_id=coalesce(
      (SELECT parent_operation_id FROM hosted_command_states WHERE operation_id=? AND state IN ('confirmed','reconciled')), ?)`, id, id);
    return row ? { sessionId: String(row.session_id), turnId: String(row.turn_id) } : null;
  }
  hasActiveBridgeTurn(sessionId: string): boolean {
    return !!this.row(
      "SELECT 1 FROM operation_turns ot JOIN turns t ON t.id = ot.turn_id AND t.session_id = ot.session_id WHERE ot.session_id=? AND json_extract(t.value,'$.status') IN ('running','queued') LIMIT 1",
      sessionId,
    );
  }
  isBridgeInputTurn(sessionId: string, turnId: string): boolean {
    return !!this.row('SELECT 1 FROM operation_turns WHERE session_id=? AND turn_id=?', sessionId, turnId);
  }
  unknownOperationIds(): string[] {
    const rows = this.db.prepare("SELECT id FROM operations WHERE json_extract(value,'$.status')='unknown' ORDER BY rowid").all() as Array<{ id: string }>;
    return rows.map(r => String(r.id));
  }
  /** Apply live turn evidence and its session status atomically; stale terminals never clear newer work. */
  observeTurn(turn: Turn, observedAt = Date.now()): boolean {
    return this.transaction(() => this.applyCurrentTurnInTransaction(turn, observedAt));
  }
  reconcileTurn(turn: Turn): void {
    this.transaction(() => this.applyCurrentTurnInTransaction(turn));
  }
  private applyCurrentTurnInTransaction(turn: Turn, observedAt?: number): boolean {
    const current=this.session(turn.sessionId), previous=this.listTurns(turn.sessionId).find(t=>t.turnId===turn.turnId);
    const changed = this.putTurnInTransaction(turn, observedAt);
    if (!this.canObserveRunStatus(current)) return changed;
    const interactions=this.snapshotInteractions(turn.sessionId).filter(i=>i.status==='awaiting_answer'||i.status==='answer_pending_delivery');
    const active=this.listTurns(turn.sessionId).some(t=>t.status==='running'||t.status==='queued');
    let status=current.status;
    if (interactions.length) status=interactions.some(i=>i.kind==='approval') ? 'waiting_approval' : 'waiting_question';
    else if (active) status='running';
    else if (isTerminalTurn(turn.status) && (previous?.status==='running' || previous?.status==='queued' ||
        changed && previous?.status===turn.status && current.status==='running' ||
        !previous && this.row('SELECT turn_id FROM operation_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1',turn.sessionId)?.turn_id===turn.turnId)) {
      status=turn.status==='completed' ? 'idle' : turn.status as 'failed'|'interrupted';
    }
    if (status!==current.status) this.updateSessionInTransaction({...current,status,revision:current.revision+1},current);
    return changed;
  }
  observeInteractionStatus(sessionId:string, turnId:string): void { this.transaction(() => {
    const current=this.session(sessionId); if (!this.canObserveRunStatus(current)) return;
    const interactions=this.snapshotInteractions(sessionId).filter(i=>i.status==='awaiting_answer'||i.status==='answer_pending_delivery');
    const turns=this.listTurns(sessionId); let status=current.status;
    if(interactions.length) status=interactions.some(i=>i.kind==='approval') ? 'waiting_approval' : 'waiting_question';
    else if (turns.some(t=>t.status==='running'||t.status==='queued')) status='running';
    else if (['waiting_question','waiting_approval'].includes(current.status)) {
      const latest = turns.some(turn=>turn.turnId===turnId) ? turns.at(-1) : undefined;
      status = latest?.status === 'failed' || latest?.status === 'interrupted' ? latest.status : 'idle';
    }
    if (status!==current.status) this.updateSessionInTransaction({...current,status,revision:current.revision+1},current);
  }); }
  private canObserveRunStatus(session: Session): boolean {
    return session.control.input === 'available' &&
      ['idle','running','waiting_question','waiting_approval','failed','interrupted'].includes(session.status) &&
      !this.isDetached(session.sessionId) && !this.recoveryQuarantined(session.sessionId);
  }
  listTurns(sessionId: string): Turn[] { this.session(sessionId); return (this.db.prepare('SELECT value FROM turns WHERE session_id=? ORDER BY rowid').all(sessionId) as Record<string,unknown>[]).map(r => parse<Turn>(r.value)); }
  queuedInputs(sessionId:string): Array<{inputId:string}> { this.session(sessionId); return this.pendingOutbox(sessionId,'submitInput').filter(id=>(this.getOutbox(id).payload as {mode?:string}).mode==='queue').map(inputId=>({inputId})); }
  cancelQueuedInput(context: WriteContext, inputId: string): Operation { return this.transaction(() => {
    const payload = {inputId}; const existing = this.existing(context,'cancelQueuedInput',payload); if (existing.operation) return existing.operation;
    const out = this.getOutbox(inputId); if (out.context.targetId !== context.targetId || out.kind !== 'submitInput' || (out.payload as {mode?: string}).mode !== 'queue' || out.state !== 'pending') return fail('busy','input is no longer queued');
    if (out.context.identity.source !== context.identity.source || out.context.identity.subject !== context.identity.subject) return fail('unauthorized');
    this.cancelPending(inputId); const op = this.receipt(context,'cancelQueuedInput',existing.digest,payload); const done: Operation = {...op,status:'completed',revision:1}; this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(done),op.operationId); this.run("UPDATE outbox SET state='done' WHERE operation_id=?",op.operationId); this.eventFor(context.targetId,op.operationId,1,'operation.completed',op.operationId,done); return done;
  }); }
  /** Stable insertion ordering supports restart-safe pagination. */
  listSessions(): Session[] { return (this.db.prepare('SELECT value FROM sessions ORDER BY rowid').all() as Record<string, unknown>[]).map(r => parse<Session>(r.value)); }
  listPendingInteractionCandidates(): PendingInteractionCandidate[] {
    return this.readTransaction(() => {
      const pending = this.db.prepare(`
        SELECT session_id, value FROM interactions
        WHERE json_extract(value,'$.status') IN ('awaiting_answer','answer_pending_delivery') ORDER BY rowid
      `).all();
      const bySession = new Map<string, Interaction[]>();
      for (const row of pending) {
        const id = String(row.session_id);
        let interactions = bySession.get(id);
        if (!interactions) bySession.set(id, interactions = []);
        interactions.push(parse<Interaction>(row.value));
      }
      const sessions = this.db.prepare(`
        SELECT id, value, connection_generation FROM sessions
        WHERE (json_extract(value,'$.status')='waiting_approval' OR id IN (SELECT value FROM json_each(?)))
          AND NOT EXISTS (SELECT 1 FROM tracking_state WHERE session_id=sessions.id AND detached=1)
        ORDER BY rowid
      `).all(JSON.stringify([...bySession.keys()]));
      return sessions.map(row => ({
        session: parse<Session>(row.value),
        connectionGeneration: Number(row.connection_generation),
        interactions: bySession.get(String(row.id)) ?? [],
      }));
    });
  }
  findSession(native: Session['native']): Session | undefined { const row = this.row("SELECT value FROM sessions WHERE json_extract(value,'$.native.provider')=? AND json_extract(value,'$.native.hostId')=? AND json_extract(value,'$.native.serviceId')=? AND json_extract(value,'$.native.nativeSessionId')=?",native.provider,native.hostId,native.serviceId,native.nativeSessionId); return row ? parse<Session>(row.value) : undefined; }
  connectionGeneration(id: string): number { const row = this.row('SELECT connection_generation FROM sessions WHERE id=?', id); if (!row) return fail('invalid_request', 'unknown session'); return Number(row.connection_generation); }
  hasUnsettledInput(sessionId: string, exceptIds: string | readonly string[]): boolean {
    const ids = Array.isArray(exceptIds) ? exceptIds : [exceptIds];
    const placeholders = ids.map(() => '?').join(',');
    const epoch = this.activeBusinessEpoch(sessionId);
    return !!this.row(`SELECT 1 FROM outbox WHERE json_extract(context,'$.targetId')=?
      AND (kind='submitInput' OR (kind='interruptTurn' AND json_type(payload,'$.inputId')='text' AND connection_generation=?))
      AND state IN ('in_flight','unknown') AND operation_id NOT IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM hosted_command_states h WHERE h.operation_id=outbox.operation_id
        AND h.state='unknown_escalated' AND h.origin_epoch<>?) LIMIT 1`,sessionId,epoch,...ids,epoch);
  }
  hasOpenInteraction(sessionId: string): boolean { return !!this.row("SELECT 1 FROM interactions WHERE session_id=? AND json_extract(value,'$.status') IN ('awaiting_answer','answer_pending_delivery') LIMIT 1",sessionId); }
  interactionHealthCounts(): {pending:number; unknown:number} {
    const row = this.db.prepare(`
      WITH responses AS (
        SELECT json_extract(i.value,'$.status') AS interaction_status,
          json_extract(i.value,'$.nativeResult.status') AS native_status,
          json_extract(o.value,'$.status') AS response_status
        FROM interactions i
        LEFT JOIN outbox x ON x.kind='resolveInteraction' AND json_extract(x.payload,'$.interactionId')=i.id
        LEFT JOIN operations o ON o.id=x.operation_id
      )
      SELECT
        COUNT(*) FILTER (WHERE interaction_status='answer_pending_delivery') AS pending,
        COUNT(*) FILTER (WHERE response_status='unknown' OR (
          response_status IS NULL AND (interaction_status='answer_pending_delivery' OR
            (interaction_status='resolved' AND native_status='unknown'))
        )) AS unknown
      FROM responses
    `).get()!;
    return {pending:Number(row.pending),unknown:Number(row.unknown)};
  }
  hasStopRequest(sessionId:string,turnId:string):boolean {return !!this.db.prepare(`SELECT 1 FROM outbox
    JOIN operations ON operations.id=outbox.operation_id WHERE kind='interruptTurn'
    AND (state IN ('in_flight','unknown') OR (state='done' AND json_extract(value,'$.status')='completed'))
    AND json_extract(context,'$.targetId')=? AND json_extract(payload,'$.turnId')=? LIMIT 1`).get(sessionId,turnId);}
  hasRestartStopIntent(sessionId: string, turnId: string): boolean {
    return !!this.row(`SELECT 1 FROM outbox WHERE kind='interruptTurn'
      AND json_extract(context,'$.targetId')=? AND json_extract(payload,'$.turnId')=? LIMIT 1`, sessionId, turnId);
  }
  wasQueuedInputCancelled(sessionId:string,inputId:string):boolean {
    return !!this.row(`SELECT 1 FROM outbox JOIN operations ON operations.id=outbox.operation_id
      WHERE json_extract(context,'$.targetId')=? AND (
        (kind='cancelQueuedInput' AND state='done' AND json_extract(value,'$.status')='completed'
          AND json_extract(payload,'$.inputId')=?)
        OR (kind='submitInput' AND state='cancelled' AND operation_id=? AND json_extract(value,'$.error.message')=?)
      ) LIMIT 1`,sessionId,inputId,inputId,STOPPED_QUEUE);
  }
  hasUnfinishedSessionWork(id: string): boolean {
    return !!this.row(`SELECT 1 FROM turns WHERE session_id=? AND json_extract(value,'$.status') IN ('running','queued')
      UNION ALL SELECT 1 FROM interactions WHERE session_id=? AND json_extract(value,'$.status') IN ('awaiting_answer','answer_pending_delivery')
      UNION ALL SELECT 1 FROM outbox WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight','unknown')
      UNION ALL SELECT 1 FROM steer_outbox_v1 WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight','unknown')
      LIMIT 1`, id, id, id, id);
  }
  /** Unknown receipts need separate continuity evidence before they can justify a native load. */
  hasColdRestoreWork(id: string): boolean {
    return !!this.row(`SELECT 1 FROM turns WHERE session_id=? AND json_extract(value,'$.status') IN ('running','queued')
      UNION ALL SELECT 1 FROM interactions WHERE session_id=? AND json_extract(value,'$.status') IN ('awaiting_answer','answer_pending_delivery')
      UNION ALL SELECT 1 FROM outbox WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight')
      UNION ALL SELECT 1 FROM steer_outbox_v1 WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight')
      LIMIT 1`, id, id, id, id);
  }
  hasPendingOutbox(id: string): boolean {
    return !!this.row("SELECT 1 FROM outbox WHERE operation_id=? AND state='pending' AND operation_id NOT IN (SELECT operation_id FROM first_prompt_suspensions) UNION ALL SELECT 1 FROM steer_outbox_v1 WHERE operation_id=? AND state='pending' LIMIT 1",id,id);
  }
  /** Preserve only undispatched draft first prompts while the runtime restores control. */
  suspendFirstPromptDispatches(): void {
    this.run(`
      INSERT OR IGNORE INTO first_prompt_suspensions(operation_id)
      SELECT operation_id FROM outbox
      WHERE state='pending' AND kind='submitInput' AND operation_id LIKE 'new-session-first:%'
        AND json_extract(payload,'$.mode')='new' AND json_type(context,'$.channelScope')='object'
    `);
  }

  rebindFirstPrompt(id: string, session: Session): boolean {
    return this.transaction(() => {
      const out = this.getOutbox(id);
      if (out.state !== 'suspended' || out.context.targetId !== session.sessionId || this.getOperation(id).status !== 'received') return false;
      const current = this.session(session.sessionId);
      if (current.revision !== session.revision || current.control.generation !== session.control.generation ||
          current.control.input !== 'available' || this.isDetached(session.sessionId)) return false;
      const context = {...out.context,expectedRevision:session.revision,controlGeneration:session.control.generation};
      this.run("UPDATE outbox SET context=?,connection_generation=? WHERE operation_id=? AND state='pending'",
        JSON.stringify(context),this.connectionGeneration(session.sessionId),id);
      this.run('DELETE FROM first_prompt_suspensions WHERE operation_id=?',id);
      return true;
    });
  }
  pendingOutbox(targetId?: string, kind?: string): string[] {
    const where = "state='pending'" + (targetId === undefined ? '' : " AND json_extract(context,'$.targetId')=?") + (kind === undefined ? '' : ' AND kind=?');
    const params = [targetId,kind].filter((value): value is string => value !== undefined);
    const rows = this.db.prepare(`SELECT o.id FROM (SELECT operation_id FROM outbox WHERE ${where} AND operation_id NOT IN (SELECT operation_id FROM first_prompt_suspensions) UNION ALL SELECT operation_id FROM steer_outbox_v1 WHERE ${where}) pending JOIN operations o ON o.id=pending.operation_id ORDER BY o.rowid`).all(...params,...params) as Record<string,unknown>[];
    return rows.map(row=>String(row.id));
  }
  notificationPreference(id: string): { enabled: boolean; eventTypes: string[] } | null { this.session(id); const row = this.row('SELECT value FROM notification_preferences WHERE session_id=?', id); return row ? parse(row.value) : null; }
  /** Preference and operation receipt are committed together; no provider RPC is involved. */
  setNotificationPreference(context: WriteContext, value: { enabled: boolean; eventTypes: string[] }): Operation { return this.transaction(() => {
    const previous = this.existing(context, 'setNotificationSubscription', value); if (previous.operation) return previous.operation;
    const session = this.session(context.targetId); if (session.revision !== context.expectedRevision) return fail('stale_revision'); if (session.control.generation !== context.controlGeneration) return fail('control_conflict');
    const op = this.receipt(context, 'setNotificationSubscription', previous.digest, value);
    this.run('INSERT INTO notification_preferences(session_id,value) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value', context.targetId, JSON.stringify(value));
    const completed: Operation = { ...op, status: 'completed', revision: 1 }; this.run('UPDATE operations SET value=? WHERE id=?', JSON.stringify(completed), op.operationId); this.run("UPDATE outbox SET state='done' WHERE operation_id=?", op.operationId); this.eventFor(context.targetId, op.operationId, 1, 'operation.completed', op.operationId, completed); return completed;
  }); }
  /** Compare-and-swap a session, including its control generation. */
  updateSession(session: Session, expectedRevision: number, expectedControlGeneration: number): void { this.transaction(() => {
    const old = this.session(session.sessionId);
    if (old.revision !== expectedRevision) return fail('stale_revision');
    if (old.control.generation !== expectedControlGeneration) return fail('control_conflict');
    if (session.revision !== old.revision + 1 || session.control.generation < old.control.generation) return fail('invalid_request', 'invalid new session revision or generation');
    this.updateSessionInTransaction(session,old);
    if (session.control.input !== 'available') this.closeHostedSubscriptionEpochsInTransaction(session.sessionId);
  }); }
  private updateSessionInTransaction(session: Session, old: Session, interactionsReconciled = false): void {
    if (session.archived === undefined && old.archived !== undefined) session = {...session, archived:old.archived};
    if (session.control.generation !== old.control.generation) this.invalidateDeliveries(session.sessionId, false, interactionsReconciled);
    this.run('UPDATE sessions SET value=?,revision=?,control_generation=? WHERE id=?', JSON.stringify(session), session.revision, session.control.generation, session.sessionId);
    this.eventFor(session.sessionId, session.sessionId, session.revision, 'session.updated', null, session);
  }
  findMessage(sessionId: string, messageId: string): Message | null {
    const row = this.row('SELECT value FROM messages WHERE id=? AND session_id=?', messageId, sessionId);
    return row ? parse<Message>(row.value) : null;
  }
  isMessageDeliveryEligible(sessionId: string, messageId: string): boolean {
    return this.row('SELECT delivery_eligible FROM message_delivery_meta WHERE session_id=? AND message_id=?',
      sessionId, messageId)?.delivery_eligible === 1;
  }
  matchesMessageDeliveryEvidence(message: Message): boolean {
    const row = this.row('SELECT evidence_digest,eligible_event_seq FROM message_delivery_meta WHERE session_id=? AND message_id=? AND delivery_eligible=1',
      message.sessionId, message.messageId);
    if (!row) return false;
    if (row.evidence_digest === messageEvidenceDigest(message)) return true;
    // AGY journal evidence can precede transcript enrichment in the same Core write.
    return !!this.row(`SELECT 1 FROM events WHERE session_id=? AND seq=? AND json_extract(value,'$.type')='message.updated'
      AND json_extract(value,'$.objectId')=? AND json_extract(value,'$.objectRevision')=?`,
      message.sessionId, row.eligible_event_seq as number, message.messageId, message.revision);
  }
  nextMessageSequence(sessionId: string): number {
    const row = this.row("SELECT MAX(json_extract(value,'$.sequence')) AS sequence FROM messages WHERE session_id=?", sessionId);
    return Math.max(0, Number(row?.sequence ?? 0)) + 1;
  }
  putMessage(value: Message, expectedRevision: number | null,
    basis: 'live_observation' | 'history_only' = 'live_observation'): boolean {
    return this.transaction(() => this.putMessageInTransaction(value, expectedRevision, basis) !== null);
  }
  private putMessageInTransaction(value: Message, expectedRevision: number | null, basis: MessageEligibilityBasis,
    preEnrichmentDigest?: string): Message | null {
    this.session(value.sessionId);
    const row = this.row('SELECT session_id,value FROM messages WHERE id=?', value.messageId);
    if (row && row.session_id !== value.sessionId) return fail('idempotency_conflict', 'message id belongs to another session');
    const old = row ? parse<Message>(row.value) : null;
    const changed = !old || payloadDigest(old) !== payloadDigest(value);
    if ((old?.revision ?? null) !== expectedRevision || (old && changed && value.revision !== old.revision + 1)) {
      return fail('stale_revision');
    }
    const meta = this.row('SELECT * FROM message_delivery_meta WHERE session_id=? AND message_id=?', value.sessionId, value.messageId);
    if (old?.final && !value.final) return null;
    if (old && this.isAgyLiveEnrichmentDowngrade(old, value)) {
      if (meta?.delivery_eligible === 1 || (basis !== 'hosted_journal_evidence' && basis !== 'live_observation')) return null;
      preEnrichmentDigest ??= messageEvidenceDigest(value);
      value = old;
    }
    const eligible = basis === 'live_observation' || basis === 'hosted_journal_evidence' ||
      basis === 'readonly_continuous_append' || basis === 'readonly_partial_final';
    const digest = eligible ? preEnrichmentDigest ?? messageEvidenceDigest(value) : null;
    const promote = eligible && (meta?.delivery_eligible !== 1 || meta.evidence_digest !== digest);
    const write = changed && value !== old;
    // A replay can still bring transcript enrichment into history.
    if (!promote && (!write || (eligible && preEnrichmentDigest === undefined))) return null;
    if (write) {
      if (old) this.run('UPDATE messages SET value=? WHERE id=?', JSON.stringify(value), value.messageId);
      else this.run('INSERT INTO messages(id,session_id,value) VALUES(?,?,?)', value.messageId, value.sessionId, JSON.stringify(value));
    }
    const streamKey = `${value.sessionId}:${value.messageId}`;
    const prevEventId = this.streamingEventIds.get(streamKey);
    if (prevEventId && (meta?.delivery_eligible !== 1 || promote)) {
      this.run('DELETE FROM events WHERE event_id=?', prevEventId);
      this.run('DELETE FROM event_keys WHERE event_id=?', prevEventId);
      this.streamingEventIds.delete(streamKey);
    }
    const event = this.eventFor(value.sessionId, value.messageId, value.revision, 'message.updated', null, value);
    if (!value.final && (meta?.delivery_eligible !== 1 || promote)) this.streamingEventIds.set(streamKey, event.eventId);
    if (promote || !old || (meta?.delivery_eligible !== 1 && basis === 'pending_live_reconcile')) {
      const origin: MessageOrigin = old ? 'legacy_unknown' : basis === 'live_observation' ? 'live' :
        basis === 'hosted_journal_evidence' || basis === 'snapshot_only' || basis === 'pending_live_reconcile'
          ? 'snapshot_reconcile' : 'transcript_backfill';
      this.run(`INSERT INTO message_delivery_meta(session_id,message_id,origin,delivery_eligible,eligible_event_seq,basis,evidence_digest,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,message_id) DO UPDATE SET delivery_eligible=excluded.delivery_eligible,
        eligible_event_seq=excluded.eligible_event_seq,basis=excluded.basis,evidence_digest=excluded.evidence_digest,updated_at=excluded.updated_at`,
      value.sessionId, value.messageId, origin, promote ? 1 : 0, promote ? event.sequence : null, basis, digest, event.receivedAt);
    }
    return value;
  }
  private markHistoryBaseline(message: Message): void {
    if (isAgyTranscriptMessage(message)) {
      this.run('INSERT OR IGNORE INTO history_baseline_messages(session_id,message_id) VALUES(?,?)', message.sessionId, message.messageId);
    }
  }
  private messageMap(sessionId: string): Map<string,Message> {
    return new Map(this.db.prepare('SELECT value FROM messages WHERE session_id=? ORDER BY rowid').all(sessionId).map(row => {
      const message = parse<Message>(row.value);
      return [message.messageId,message];
    }));
  }
  private ingestHistoryInTransaction(current: Session, observed: IngestionSnapshot,
    mode: { kind: 'attach'; baseline: boolean } | ({ kind: 'history'; nativeBoundary?: ReadonlySet<string>; nativeIds?: readonly string[] } & HistoryRefreshOptions) |
      { kind: 'snapshot'; evidence: VerifiedHostedLiveEvidence | undefined; active: boolean }): void {
    const { sessionId } = current;
    const source = observed.session;
    if (source && (source.project !== current.project || payloadDigest(source.native) !== payloadDigest(current.native))) {
      return fail('invalid_request', 'snapshot source session mismatch');
    }
    const owners = new Set<string>([sessionId, current.native.nativeSessionId]);
    if (typeof source?.sessionId === 'string' && source.sessionId.length > 0) owners.add(source.sessionId);
    for (const entity of [...observed.messages, ...(observed.turns ?? [])]) {
      if (typeof entity.sessionId !== 'string' || !entity.sessionId.length || !owners.has(entity.sessionId)) {
        return fail('invalid_request', 'snapshot entity session mismatch');
      }
    }
    const persisted = this.messageMap(sessionId);
    for (const message of observed.messages) {
      if (persisted.has(message.messageId)) continue;
      const prior = this.row('SELECT session_id FROM messages WHERE id=?', message.messageId);
      if (prior && prior.session_id !== sessionId) return fail('idempotency_conflict', 'message id belongs to another session');
    }
    const evidence = mode.kind === 'snapshot' ? mode.evidence : undefined;
    const verified = (message: Message) => {
      const digest = evidence?.messages.get(message.messageId);
      return digest !== undefined && digest === messageEvidenceDigest(message);
    };
    const polling = mode.kind === 'history' && mode.purpose === 'readonly_poll' &&
      current.status === 'read_only' && current.control.input !== 'available';
    const appended = new Set<string>();
    if (polling && mode.kind === 'history' && mode.continuousBoundaryProven === true) {
      const prior = new Set(mode.nativeBoundary ?? [...persisted.keys(), ...(mode.previousKnownMessageIds ?? [])]);
      const ids = mode.nativeIds ?? observed.messages.map(message => message.messageId);
      const hadPrior = prior.size > 0;
      let boundary = -1;
      for (const [index, id] of ids.entries()) {
        const known = prior.delete(id);
        if (mode.nativeBoundary ? known : persisted.has(id)) boundary = index;
      }
      if (!prior.size && (boundary >= 0 || !hadPrior) && new Set(ids).size === ids.length) {
        for (const id of ids.slice(boundary + 1)) if (!persisted.has(id)) appended.add(id);
      }
    }
    const enriched = new Map<string, Message>();
    if (current.native.provider === 'agy') {
      // Verified messages are valid counterparts even before their first Core write.
      const counterparts = new Map(persisted);
      for (const message of observed.messages) {
        if (verified(message) && !counterparts.has(message.messageId)) counterparts.set(message.messageId, message);
      }
      const liveIds = new Set(observed.messages.filter(message =>
        verified(message) || (counterparts.has(message.messageId) && !isAgyTranscriptMessage(message))).map(message => message.messageId));
      const { snapshot, updated } = reconcilePersistedAgyHistory({
        ...observed, messages: observed.messages.filter(message => !liveIds.has(message.messageId)),
      }, counterparts);
      for (const message of updated) enriched.set(message.messageId, message);
      const remaining = new Map(snapshot.messages.map(message => [message.messageId, message]));
      observed = { ...snapshot, messages: observed.messages.flatMap(message => {
        const value = liveIds.has(message.messageId) ? message : remaining.get(message.messageId);
        return value ? [value] : [];
      }) };
    }
    for (const turn of observed.turns ?? []) {
      const observedAt = evidence?.turns.has(turn.turnId) ? Date.now() : undefined;
      this.putTurnInTransaction({ ...turn, sessionId }, observedAt, mode.kind === 'snapshot');
    }
    let sequence = this.nextMessageSequence(sessionId);
    const incomingIds = new Set(observed.messages.map(message => message.messageId));
    for (const [id, message] of enriched) {
      // Attach skips existing IDs but still applies transcript enrichment for rollback compatibility.
      if (mode.kind === 'attach' || !incomingIds.has(id)) this.putMessageInTransaction(message, message.revision - 1, 'history_only');
    }
    const preExistingPartialIds = new Set([...persisted.values()].filter(message => !message.final).map(message => message.messageId));
    for (const native of observed.messages) {
      const old = persisted.get(native.messageId);
      if (old && mode.kind === 'attach') continue;
      const enrichment = enriched.get(native.messageId);
      // A newer live final in the package takes precedence over enrichment of an older Core body.
      const message = enrichment && (!old || this.isAgyLiveEnrichmentDowngrade(enrichment, native)) ? enrichment : native;
      const value = { ...message, sessionId, sequence: old?.sequence ?? (mode.kind === 'attach' ? message.sequence : sequence++),
        revision: old?.revision ?? native.revision };
      const changed = !old || payloadDigest(value) !== payloadDigest(old);
      let basis: MessageEligibilityBasis = 'history_only';
      if (mode.kind === 'snapshot') {
        basis = verified(native) ? 'hosted_journal_evidence' :
          changed && value.final && !isAgyTranscriptMessage(value) &&
            (mode.active || !!evidence?.turns.has(value.turnId)) ? 'pending_live_reconcile' : 'snapshot_only';
      } else if (polling && old && !old.final && value.final && preExistingPartialIds.has(value.messageId)) {
        basis = 'readonly_partial_final';
      } else if (polling && appended.has(value.messageId) && (value.role === 'user' || value.role === 'assistant')) {
        basis = 'readonly_continuous_append';
      }
      if (!changed && basis !== 'hosted_journal_evidence') continue;
      const next = old && changed ? { ...value, revision: old.revision + 1 } : value;
      const stored = this.putMessageInTransaction(next, old?.revision ?? null, basis,
        basis === 'hosted_journal_evidence' && message !== native ? messageEvidenceDigest(native) : undefined);
      if (stored) persisted.set(stored.messageId, stored);
      if (!old && (mode.kind === 'snapshot' || mode.kind === 'attach' && mode.baseline)) this.markHistoryBaseline(value);
    }
  }

  private isAgyLiveEnrichmentDowngrade(old: Message, incoming: Message): boolean {
    if (old.source !== 'agy' || incoming.source !== 'agy' || !old.final || !incoming.final ||
        incoming.role !== 'assistant' || old.blocks.length !== 1 || incoming.blocks.length !== 1) return false;
    const previous = old.blocks[0], next = incoming.blocks[0];
    return previous?.type === 'text' && next?.type === 'text' && previous.text !== next.text && previous.text.includes(next.text);
  }
  private readonly nativeHistoryCuts = new Map<string, {
    connection: number; control: number; ids: ReadonlySet<string>;
  }>();
  clearNativeHistoryCut(sessionId: string): void { this.nativeHistoryCuts.delete(sessionId); }

  /** Commit the snapshot only while the read's native identity and control scope still hold. */
  applyHistoryRefresh(expected: Session, generation: number, observed: SessionSnapshot,
    { localDiskRead = false, purpose = 'initial_hydrate', trackNativeBoundary = false, ...boundary }: HistoryRefreshOptions & { localDiskRead?: boolean } = {}): boolean {
    const id = expected.sessionId, control = expected.control.generation;
    const cut = this.nativeHistoryCuts.get(id);
    const nativeBoundary = trackNativeBoundary && purpose === 'readonly_poll' &&
      cut?.connection === generation && cut.control === control ? cut.ids : undefined;
    // AGY returns a transcript followed by ACP-local messages. Only transcript IDs
    // establish the native suffix, including IDs reconciled away during ingestion.
    const nativeIds = trackNativeBoundary ? observed.messages.filter(message => expected.native.provider === 'agy'
      ? isAgyTranscriptMessage(message) : message.source === expected.native.provider).map(message => message.messageId) : undefined;
    const committed = this.transaction(() => {
      const current = this.session(id);
      const readonly = current.status === 'read_only' && current.control.input !== 'available';
      const quarantine = this.getRecoveryQuarantine(id);
      if (this.isDetached(id) || (quarantine && (!readonly ||
          (current.native.provider === 'agy' && !quarantine.releaseConfirmed && !localDiskRead))) ||
          this.connectionGeneration(id) !== generation ||
          current.control.generation !== expected.control.generation || current.control.input !== expected.control.input ||
          (current.status === 'read_only') !== (expected.status === 'read_only') ||
          current.project !== expected.project || payloadDigest(current.native) !== payloadDigest(expected.native)) return false;
      if (readonly) {
        const title = observed.session.title?.trim() || current.title;
        const candidateTime = Date.parse(observed.session.updatedAt ?? ''), currentTime = Date.parse(current.updatedAt ?? '');
        const updatedAt = Number.isFinite(candidateTime) && (!Number.isFinite(currentTime) || candidateTime > currentTime) ? observed.session.updatedAt : current.updatedAt;
        if (title !== current.title || updatedAt !== current.updatedAt) {
          const next = {...current,title,...(updatedAt ? {updatedAt} : {}),revision:current.revision+1};
          this.run('UPDATE sessions SET value=?,revision=? WHERE id=?',JSON.stringify(next),next.revision,id);
          this.eventFor(id,id,next.revision,'session.updated',null,next);
        }
      }
      this.ingestHistoryInTransaction(current, observed, { kind: 'history', ...boundary,
        purpose: trackNativeBoundary && !nativeBoundary ? 'initial_hydrate' : purpose,
        ...(nativeBoundary && nativeIds ? { nativeBoundary, nativeIds } : {}),
      });
      return true;
    });
    if (committed && nativeIds && new Set(nativeIds).size === nativeIds.length) {
      this.nativeHistoryCuts.set(id, { connection: generation, control, ids: new Set([...nativeBoundary ?? [], ...nativeIds]) });
    }
    return committed;
  }
  setConnectionGeneration(sessionId: string, expected: number, next: number): void {
    this.transaction(() => this.setConnectionGenerationInTransaction(sessionId,expected,next));
  }
  private setConnectionGenerationInTransaction(sessionId: string, expected: number, next: number): void {
    const row = this.row('SELECT connection_generation FROM sessions WHERE id=?', sessionId);
    if (!row || Number(row.connection_generation) !== expected) return fail('stale_revision', 'connection generation changed');
    if (!Number.isSafeInteger(next) || next <= expected) return fail('invalid_request', 'connection generation must increase');
    this.invalidateDeliveries(sessionId, true);
    this.run('UPDATE sessions SET connection_generation=? WHERE id=?', next, sessionId);
  }
  insertInteraction(value: Interaction, native: Interaction = value): void { this.transaction(() => {
    if (native.interactionId !== value.interactionId || native.nativeRequestId !== value.nativeRequestId || native.connectionGeneration !== value.connectionGeneration || native.status !== 'awaiting_answer' || value.status !== 'awaiting_answer') return fail('invalid_request','invalid native interaction snapshot');
    const row = this.row('SELECT connection_generation FROM sessions WHERE id=?', value.sessionId);
    if (!row || Number(row.connection_generation) !== value.connectionGeneration) return fail('interaction_expired');
    this.run('INSERT INTO interactions(id,session_id,value) VALUES(?,?,?)', value.interactionId, value.sessionId, JSON.stringify(value));
    this.run('INSERT INTO native_interactions(id,value) VALUES(?,?)', value.interactionId, JSON.stringify(native));
    this.eventFor(value.sessionId, value.interactionId, value.revision, 'interaction.created', null, value);
  }); }
  getNativeInteraction(id: string): Interaction { const row = this.row('SELECT value FROM native_interactions WHERE id=?',id); if (!row) return fail('temporarily_unavailable','original native interaction snapshot unavailable'); return parse<Interaction>(row.value); }
  private responseDelivery(id: string): { operationId: string; state: string } | null {
    const row = this.row("SELECT operation_id,state FROM outbox WHERE kind='resolveInteraction' AND json_extract(payload,'$.interactionId')=? ORDER BY rowid DESC LIMIT 1", id);
    return row ? {operationId: String(row.operation_id), state: String(row.state)} : null;
  }
  getResponseOperation(id: string): Operation | null {
    const delivery = this.responseDelivery(id);
    return delivery ? this.getOperation(delivery.operationId) : null;
  }
  private updateInteractionInTransaction(current: Interaction, status: Interaction['status'], nativeResult: NativeResult | null, eventType: string, operationId: string | null = null): Interaction {
    if (current.status === status && payloadDigest(current.nativeResult) === payloadDigest(nativeResult)) return current;
    const updated: Interaction = { ...current, status, nativeResult, revision: current.revision + 1 };
    this.run('UPDATE interactions SET value=? WHERE id=?', JSON.stringify(updated), updated.interactionId);
    this.eventFor(updated.sessionId, updated.interactionId, updated.revision, eventType, operationId, updated);
    return updated;
  }
  private closeResponseDelivery(delivery: ReturnType<UnifiedStore['responseDelivery']>): void {
    if (delivery?.state === 'pending') this.cancelPending(delivery.operationId);
    if (delivery?.state === 'in_flight') this.markUnknownInTransaction(delivery.operationId);
  }
  private weakNativeResult(result: NativeResult | null, delivery: ReturnType<UnifiedStore['responseDelivery']>): NativeResult | null {
    if (delivery && ['done','unknown','in_flight'].includes(delivery.state)) {
      if (result?.status === 'unknown') return result;
      if (result?.status === 'accepted') return {status: 'unknown', source: result.source};
      return {status: 'unknown', source: 'native_request_closed'};
    }
    return result;
  }
  private reconcileRecoveryInteractions(sessionId: string, generation: number, observed: Interaction[]): void {
    const awaiting = new Map(observed.filter(value => value.status === 'awaiting_answer' &&
      value.connectionGeneration === generation).map(value => [value.interactionId, value]));
    for (const current of this.snapshotInteractions(sessionId)) {
      if (current.status !== 'awaiting_answer' && current.status !== 'answer_pending_delivery') continue;
      const delivery = this.responseDelivery(current.interactionId);
      const native = awaiting.get(current.interactionId);
      if (current.connectionGeneration !== generation || native?.nativeRequestId !== current.nativeRequestId) {
        this.updateInteractionInTransaction(current, 'expired', this.weakNativeResult(current.nativeResult, delivery), 'interaction.expired');
        this.closeResponseDelivery(delivery);
      } else if (current.status === 'answer_pending_delivery' && delivery?.state === 'pending') {
        // The native request still awaits a response. Fence the unsent intent before accepting a new answer.
        this.updateInteractionInTransaction(current, 'awaiting_answer', native.nativeResult, 'interaction.updated');
        this.closeResponseDelivery(delivery);
      }
    }
  }
  expireNativeInteraction(id: string, generation: number, requestId: string, status: 'expired' | 'cancelled', nativeResult: NativeResult | null = null, allowHistorical = false): Interaction { return this.transaction(() => {
    const current = this.getInteraction(id); const connection = this.connectionGeneration(current.sessionId);
    if ((connection !== generation && !(allowHistorical && generation < connection)) ||
        current.connectionGeneration !== generation || current.nativeRequestId !== requestId) return fail('interaction_expired');
    if (current.status !== 'awaiting_answer' && current.status !== 'answer_pending_delivery') return current;
    const delivery = this.responseDelivery(id);
    const rawResult = nativeResult ?? current.nativeResult;
    const weakened = rawResult?.status === 'accepted'
      ? { status: 'unknown' as const, source: rawResult.source }
      : this.weakNativeResult(rawResult, delivery);
    const updated = this.updateInteractionInTransaction(current, status, weakened, `interaction.${status}`);
    this.closeResponseDelivery(delivery);
    return updated;
  }); }
  private existing(context: WriteContext, action: string, payload: unknown): { digest: string; operation?: Operation } {
    const valid = validateWriteContext(context); if (!valid.ok) throw new StoreError(valid.error);
    const digest = payloadDigest({ action, context, payload });
    const row = this.row('SELECT digest,value FROM operations WHERE idem=?', context.idempotencyKey);
    if (row) { if (row.digest !== digest) return fail('idempotency_conflict'); return { digest, operation: parse<Operation>(row.value) }; }
    if (this.row('SELECT id FROM operations WHERE id=?', context.operationId)) return fail('idempotency_conflict', 'operation ID already used');
    return { digest };
  }
  findIdempotent(context: WriteContext, action: string, payload: unknown): Operation | undefined { return this.existing(context, action, payload).operation; }
  private receipt(context: WriteContext, action: string, digest: string, payload: unknown): Operation {
    const operation: Operation = { operationId: context.operationId, idempotencyKey: context.idempotencyKey, targetId: context.targetId, action, payloadDigest: digest, status: 'received', revision: 0, error: null };
    this.run('INSERT INTO operations(id,idem,digest,value) VALUES(?,?,?,?)', operation.operationId, operation.idempotencyKey, digest, JSON.stringify(operation));
    const connection = this.row('SELECT connection_generation FROM sessions WHERE id=?', context.targetId)!;
    this.run('INSERT INTO outbox(operation_id,kind,payload,context,connection_generation,state) VALUES(?,?,?,?,?,?)', operation.operationId, action, JSON.stringify(payload), JSON.stringify(context), Number(connection.connection_generation), 'pending');
    this.eventFor(context.targetId, operation.operationId, operation.revision, 'operation.received', operation.operationId, operation);
    return operation;
  }
  /** Register a generic intent and its delivery record atomically. */
  registerOperation(context: WriteContext, action: string, payload: unknown, executionContext = context): Operation { return this.transaction(() => {
    const existing = this.existing(context, action, payload); if (existing.operation) return existing.operation;
    const session = this.session(context.targetId);
    if (action !== 'releaseControl' && session.revision !== executionContext.expectedRevision) return fail('stale_revision');
    if (session.control.generation !== executionContext.controlGeneration) return fail('control_conflict');
    if (action === 'interruptTurn') {
      if (session.control.input !== 'available') return fail('control_conflict');
      if (!this.listTurns(context.targetId).some(t=>t.turnId === (payload as {turnId:string}).turnId && t.status === 'running')) return fail('busy','turn is no longer running');
      this.cancelPendingInputsInTransaction(session.sessionId);
    }
    return this.receipt(executionContext, action, existing.digest, payload);
  }); }
  queuedInterruptTarget(sessionId: string, inputId: string, scope: ChannelInputScope): QueuedInterruptTarget | null {
    const session = this.session(sessionId);
    const controlGeneration = session.control.generation;
    const connectionGeneration = this.connectionGeneration(sessionId);
    if (session.control.input !== 'available' || session.capabilities.interrupt.status !== 'available' ||
        !this.isBusinessEpochCurrent(sessionId,connectionGeneration) || this.queuedInputs(sessionId)[0]?.inputId !== inputId) return null;
    const input = this.getOutbox(inputId);
    const { identity } = input.context;
    if (input.state !== 'pending' || input.context.controlGeneration !== controlGeneration ||
        input.connectionGeneration !== connectionGeneration || identity.source !== scope.ownerSource ||
        identity.subject !== scope.ownerSubject || payloadDigest((input.payload as SubmitInput).channelScope ?? null) !== payloadDigest(scope)) return null;
    const active = this.listTurns(sessionId).filter(turn => turn.status === 'running' || turn.status === 'queued');
    if (active.length !== 1 || active[0]?.status !== 'running') return null;
    return {turnId:active[0].turnId,inputId,controlGeneration,connectionGeneration};
  }
  isQueuedInterruptCurrent(context: WriteContext, target: QueuedInterruptTarget): boolean {
    if (!context.channelScope || context.controlGeneration !== target.controlGeneration) return false;
    const current = this.queuedInterruptTarget(context.targetId,target.inputId,context.channelScope);
    return current !== null && current.turnId === target.turnId && current.controlGeneration === target.controlGeneration &&
      current.connectionGeneration === target.connectionGeneration;
  }
  registerQueuedInterrupt(context: WriteContext, target: QueuedInterruptTarget, authorize: () => void): Operation {
    return this.transaction(() => {
      authorize();
      const existing = this.existing(context,'interruptTurn',target);
      if (existing.operation) return existing.operation;
      if (!this.isQueuedInterruptCurrent(context,target)) return fail('busy','queued input or captured turn changed');
      return this.receipt(context,'interruptTurn',existing.digest,target);
    });
  }
  recordWokenControl(context: WriteContext, payload: unknown, current: Session): Operation {
    return this.transaction(() => {
      const action = 'requestControl';
      const prior = this.findIdempotent(context, action, payload);
      if (prior) return prior;
      const op = this.registerOperation(context, action, payload, { ...context,
        expectedRevision: current.revision, controlGeneration: current.control.generation });
      this.run("UPDATE outbox SET state='done' WHERE operation_id=?", op.operationId);
      return this.updateOperationInTransaction(this.updateOperationInTransaction(op, 'accepted'), 'completed');
    });
  }
  private stopResult(operation: Operation, authorize: (action: 'interruptTurn' | 'cancelQueuedInput') => void): StopResult {
    if (operation.result?.kind === 'queueCancellation') {
      authorize('cancelQueuedInput');
      return {status:'completed',cancelled:operation.result.cancelled};
    }
    if (operation.result?.kind === 'stopRejected') {
      return {status:'rejected',reason:operation.result.reason};
    }
    authorize('interruptTurn');
    return operation;
  }
  findStopOrCancelQueued(context: WriteContext, authorize: (action: 'interruptTurn' | 'cancelQueuedInput') => void): StopResult | undefined {
    const operation = this.findIdempotent(context,'stopOrCancelQueued',{});
    if (operation) return this.stopResult(operation,authorize);
  }
  stopOrCancelQueued(context: WriteContext, authorize: (action: 'interruptTurn' | 'cancelQueuedInput') => void): StopResult {
    return this.transaction(() => {
      const existing = this.existing(context,'stopOrCancelQueued',{});
      if (existing.operation) return this.stopResult(existing.operation,authorize);
      const session = this.session(context.targetId);
      if (session.control.generation !== context.controlGeneration || session.control.input !== 'available') return fail('control_conflict');
      const running = this.listTurns(session.sessionId).filter(turn => turn.status === 'running');
      if (running.length > 1 || (!running.length && !this.queuedInputs(session.sessionId).length)) {
        const reason = running.length > 1 ? 'ambiguous_running_turn' : 'no_running_turn';
        const op = this.receipt(context,'stopOrCancelQueued',existing.digest,{});
        const accepted = this.updateOperationInTransaction(op,'accepted');
        this.updateOperationInTransaction({...accepted,result:{kind:'stopRejected',reason}},'completed');
        this.run("UPDATE outbox SET state='done' WHERE operation_id=?",op.operationId);
        return {status:'rejected',reason};
      }
      if (!running.length) {
        authorize('cancelQueuedInput');
        const cancelled = this.cancelPendingInputsInTransaction(session.sessionId);
        const op = this.receipt(context,'cancelQueuedInputs',existing.digest,{});
        const accepted = this.updateOperationInTransaction(op,'accepted');
        this.updateOperationInTransaction({...accepted,result:{kind:'queueCancellation',cancelled}},'completed');
        this.run("UPDATE outbox SET state='done' WHERE operation_id=?",op.operationId);
        return {status:'completed',cancelled};
      }
      authorize('interruptTurn');
      const payload = {turnId:running[0]!.turnId};
      this.cancelPendingInputsInTransaction(session.sessionId);
      return this.receipt(context,'interruptTurn',existing.digest,payload);
    });
  }
  private cancelPendingInputsInTransaction(sessionId: string): number {
    const inputs = this.queuedInputs(sessionId);
    for (const {inputId} of inputs) this.cancelPending(inputId,contractError('busy',STOPPED_QUEUE));
    return inputs.length;
  }
  /** Keep steer intents outside the legacy dispatcher; registration fences the captured turn. */
  registerSteer(request: import('./contracts.js').SubmitInput): Operation { return this.transaction(() => {
    const {context,requiredTurnId,expectedConnectionGeneration}=request;
    const existing=this.existing(context,'submitInput',request); if(existing.operation)return existing.operation;
    const session=this.session(context.targetId), turns=this.listTurns(context.targetId).filter(t=>t.status==='running');
    if (!this.isBusinessEpochCurrent(context.targetId, expectedConnectionGeneration) ||
        turns.length !== 1 || turns[0]?.turnId !== requiredTurnId) return fail('interaction_expired','captured turn or epoch changed');
    if(session.revision!==context.expectedRevision)return fail('stale_revision');
    if(session.control.generation!==context.controlGeneration || session.control.input!=='available')return fail('control_conflict');
    const operation:Operation={operationId:context.operationId,idempotencyKey:context.idempotencyKey,targetId:context.targetId,action:'submitInput',payloadDigest:existing.digest,status:'received',revision:0,error:null};
    this.run('INSERT INTO operations(id,idem,digest,value) VALUES(?,?,?,?)',operation.operationId,operation.idempotencyKey,existing.digest,JSON.stringify(operation));
    this.run("INSERT INTO steer_outbox_v1 VALUES(?,?,?,?,?,'pending')",operation.operationId,'submitInput',JSON.stringify(request),JSON.stringify(context),expectedConnectionGeneration!);
    this.eventFor(context.targetId,operation.operationId,0,'operation.received',operation.operationId,operation);return operation;
  }); }
  completeSteer(id:string):Operation {return this.transaction(()=>{const out=this.getOutbox(id),op=this.getOperation(id);if(this.outboxTable(id)!=='steer_outbox_v1'||out.state!=='in_flight'||!canTransitionOperation(op.status,'accepted'))return fail('invalid_request');const done=this.updateOperationInTransaction(this.updateOperationInTransaction(op,'accepted'),'completed');this.run("UPDATE steer_outbox_v1 SET state='done' WHERE operation_id=?",id);return done;});}
  /** The bridge CAS registers an intent, not a claim that the native request accepted it. */
  resolveInteraction(request: ResolveInteraction, now = Date.now()): Operation { return this.transaction(() => {
    const { context } = request; const existing = this.existing(context, 'resolveInteraction', request); if (existing.operation) return existing.operation;
    const session = this.session(context.targetId);
    if (!this.isBusinessEpochCurrent(session.sessionId, request.expectedConnectionGeneration) ||
        this.connectionGeneration(session.sessionId) !== request.expectedConnectionGeneration) return fail('interaction_expired');
    if (session.control.generation !== context.controlGeneration || session.control.input !== 'available' || this.isDetached(session.sessionId) || this.recoveryQuarantined(session.sessionId)) return fail('control_conflict');
    const interaction = this.getInteraction(request.interactionId);
    const interactionWithMeta = interaction as Interaction & { allowAlways?: boolean; allowedScopes?: readonly string[] };
    const sessionScopePermitted =
      interaction.kind === 'approval' &&
      request.answer.kind === 'approval' &&
      request.answer.decision === 'allow' &&
      (request.answer.scope === 'session' || request.answer.scope === 'allow_always') &&
      (interactionWithMeta.allowAlways === true || interactionWithMeta.allowedScopes?.includes(request.answer.scope) === true);
    const validationTarget: ResolveInteraction = sessionScopePermitted && request.answer.kind === 'approval'
      ? { ...request, answer: { ...request.answer, scope: interaction.scope } }
      : request;
    const valid = validateResolution(validationTarget, interaction, now); if (!valid.ok) throw new StoreError(valid.error);
    const updated: Interaction = { ...interaction, status: 'answer_pending_delivery', revision: interaction.revision + 1 };
    this.run('UPDATE interactions SET value=? WHERE id=?', JSON.stringify(updated), updated.interactionId);
    this.eventFor(updated.sessionId, updated.interactionId, updated.revision, 'interaction.answer_pending_delivery', context.operationId, updated);
    // Keep callback metadata in the idempotency digest and persist the native answer shape.
    const { requestRef, ...answer } = request.answer;
    return this.receipt(context, 'resolveInteraction', existing.digest,
      requestRef === undefined ? request : { ...request, answer });
  }); }
  /** A request closure settles delivery only when the adapter can attribute the native result. */
  recordNativeResult(id: string, connectionGeneration: number, nativeRequestId: string, result: NativeResult, terminal = false, evidence?: ResponseEvidence): Interaction { return this.transaction(() => {
    const current = this.getInteraction(id);
    if (current.connectionGeneration !== connectionGeneration || current.nativeRequestId !== nativeRequestId) return fail('interaction_expired');
    if (evidence) return this.confirmResponseInTransaction(current, result, evidence);
    if (this.connectionGeneration(current.sessionId) !== connectionGeneration) return fail('interaction_expired');
    if (current.status === 'resolved' || current.status === 'expired' || current.status === 'cancelled') return current;
    if (!terminal && result.status !== 'accepted') return this.updateInteractionInTransaction(current, current.status, result, 'interaction.native_result');
    const delivery = this.responseDelivery(id);
    const closed = this.updateInteractionInTransaction(current, 'resolved', this.weakNativeResult(result, delivery), 'interaction.native_result');
    // A closure without attribution cancels unsent intent, but claimed work may already have been written.
    this.closeResponseDelivery(delivery);
    return closed;
  }); }
  private confirmResponseInTransaction(current: Interaction, result: NativeResult, evidence: ResponseEvidence): Interaction {
    if (this.connectionGeneration(current.sessionId) !== current.connectionGeneration ||
        !this.isBusinessEpochCurrent(current.sessionId, current.connectionGeneration)) {
      return fail('interaction_expired', 'interaction belongs to a closed epoch');
    }
    const op = this.getOperation(evidence.operationId), out = this.getOutbox(evidence.operationId);
    const request = out.payload as ResolveInteraction;
    if (op.action !== 'resolveInteraction' || out.kind !== op.action ||
        op.targetId !== current.sessionId || out.context.targetId !== current.sessionId ||
        out.context.operationId !== evidence.operationId || request.interactionId !== current.interactionId ||
        evidence.interactionId !== current.interactionId || evidence.nativeRequestId !== current.nativeRequestId ||
        evidence.connectionGeneration !== current.connectionGeneration || out.connectionGeneration !== current.connectionGeneration ||
        request.expectedConnectionGeneration !== current.connectionGeneration ||
        result.status !== 'accepted' || evidence.answerDigest !== answerDigest(request.answer) ||
        (result.disposition === 'skipped'
          ? result.answer !== null || current.kind === 'approval' || !questionDeclineAction(request.answer)
          : !result.answer || evidence.answerDigest !== answerDigest(result.answer))) {
      return fail('invalid_request', 'response evidence does not match the persisted request');
    }
    if (op.status === 'completed' && out.state === 'done') return current;
    if (!(op.status === 'received' && out.state === 'in_flight' ||
        op.status === 'accepted' && (out.state === 'in_flight' || out.state === 'done') ||
        op.status === 'unknown' && out.state === 'unknown')) return fail('invalid_request', 'response was not dispatched');
    const accepted = op.status === 'received' ? this.updateOperationInTransaction(op, 'accepted') : op;
    const resolved = this.updateInteractionInTransaction(current, 'resolved', result, 'interaction.native_result', op.operationId);
    this.updateOperationInTransaction(accepted, 'completed');
    this.run("UPDATE outbox SET state='done' WHERE operation_id=?", op.operationId);
    return resolved;
  }
  private outboxTable(id:string):'outbox'|'steer_outbox_v1' { return this.row('SELECT operation_id FROM steer_outbox_v1 WHERE operation_id=?',id)?'steer_outbox_v1':'outbox'; }
  getOutbox(id: string): { kind: string; payload: unknown; context: WriteContext; connectionGeneration: number; state: string } {
    const r = this.row(`SELECT kind,payload,context,connection_generation,state FROM ${this.outboxTable(id)} WHERE operation_id=?`, id);
    if (!r) return fail('invalid_request', 'unknown outbox');
    const state = r.state === 'pending' && this.row('SELECT 1 FROM first_prompt_suspensions WHERE operation_id=?',id) ? 'suspended' : String(r.state);
    return {kind:String(r.kind),payload:parse(r.payload),context:parse<WriteContext>(r.context),connectionGeneration:Number(r.connection_generation),state};
  }
  /** SQLite serializes claim and generation changes; native submission still requires an adapter-side final fence. */
  claimOutbox(id: string, now = Date.now()): boolean { return this.transaction(() => {
    const table=this.outboxTable(id); const row = this.row(`SELECT kind,payload,context,connection_generation,state FROM ${table} WHERE operation_id=?`, id);
    if (!row || row.state !== 'pending' || this.row('SELECT 1 FROM first_prompt_suspensions WHERE operation_id=?',id)) return false;
    const context = parse<WriteContext>(row.context);
    const session = this.row('SELECT control_generation,connection_generation FROM sessions WHERE id=?', context.targetId);
    const generation = Number(row.connection_generation);
    const currentGeneration = table === 'steer_outbox_v1'
      ? !!session && this.isBusinessEpochCurrent(context.targetId, generation)
      : Number(session?.connection_generation) === generation &&
        (row.kind !== 'resolveInteraction' || this.isBusinessEpochCurrent(context.targetId, generation));
    let valid = !!session && Number(session.control_generation) === context.controlGeneration && currentGeneration;
    if (valid && row.kind === 'resolveInteraction') {
      const req = parse<ResolveInteraction>(row.payload); const interaction = this.getInteraction(req.interactionId);
      valid = interaction.sessionId === context.targetId && interaction.connectionGeneration === req.expectedConnectionGeneration && interaction.status === 'answer_pending_delivery' && interaction.nativeResult === null && Number.isFinite(now) && (interaction.expiresAt === null || (Number.isFinite(Date.parse(interaction.expiresAt)) && Date.parse(interaction.expiresAt) > now));
    }
    if(valid && table==='steer_outbox_v1') {const req=parse<import('./contracts.js').SubmitInput>(row.payload),turns=this.listTurns(context.targetId).filter(t=>t.status==='running');valid=req.mode==='steer' && turns.length===1 && turns[0]?.turnId===req.requiredTurnId && Number(row.connection_generation)===req.expectedConnectionGeneration;}
    if (!valid) {
      this.cancelPending(id, table === 'steer_outbox_v1' && !currentGeneration
        ? contractError('interaction_expired', 'captured epoch changed') : undefined);
      return false;
    }
    this.run(`UPDATE ${table} SET state='in_flight' WHERE operation_id=?`, id); return true;
  }); }
  /** Atomically claim a queued text input together with immediately following compatible queued text inputs. */
  claimQueuedTextBatch(id: string): { claimed: boolean; mergedIds: string[]; mergedText?: string } { return this.transaction(() => {
    const row = this.row('SELECT kind,payload,context,connection_generation,state FROM outbox WHERE operation_id=?', id);
    if (!row || row.state !== 'pending' || row.kind !== 'submitInput' || this.row('SELECT 1 FROM first_prompt_suspensions WHERE operation_id=?', id)) {
      return { claimed: false, mergedIds: [] };
    }
    const context = parse<WriteContext>(row.context);
    const payload = parse<import('./contracts.js').SubmitInput>(row.payload);
    const session = this.row('SELECT control_generation,connection_generation FROM sessions WHERE id=?', context.targetId);
    const valid = !!session && Number(session.control_generation) === context.controlGeneration && Number(session.connection_generation) === Number(row.connection_generation);
    if (!valid) { this.cancelPending(id); return { claimed: false, mergedIds: [] }; }
    this.run("UPDATE outbox SET state='in_flight' WHERE operation_id=?", id);
    if (payload.mode !== 'queue' || !payload.blocks.length || !payload.blocks.every(b => b.type === 'text')) {
      return { claimed: true, mergedIds: [] };
    }
    const texts: string[] = [payload.blocks.map(b => (b.type === 'text' ? b.text : '')).join('\n')];
    const mergedIds: string[] = [];
    const following = this.pendingOutbox(context.targetId, 'submitInput');
    for (const nextId of following) {
      if (nextId === id) continue;
      const nextOut = this.getOutbox(nextId);
      if (nextOut.state !== 'pending' || nextOut.kind !== 'submitInput') break;
      const nextPayload = nextOut.payload as import('./contracts.js').SubmitInput;
      const compatible =
        nextPayload.mode === 'queue' &&
        nextOut.connectionGeneration === Number(row.connection_generation) &&
        nextOut.context.controlGeneration === context.controlGeneration &&
        nextOut.context.identity.source === context.identity.source &&
        nextOut.context.identity.subject === context.identity.subject &&
        nextPayload.channelScope === payload.channelScope &&
        nextPayload.blocks.length > 0 &&
        nextPayload.blocks.every(b => b.type === 'text');
      if (!compatible) break;
      this.run("UPDATE outbox SET state='in_flight' WHERE operation_id=?", nextId);
      mergedIds.push(nextId);
      texts.push(nextPayload.blocks.map(b => (b.type === 'text' ? b.text : '')).join('\n'));
    }
    return mergedIds.length
      ? { claimed: true, mergedIds, mergedText: texts.join('\n\n') }
      : { claimed: true, mergedIds: [] };
  }); }
  /** Pending at restart is not proof of a currently authorized delivery context. */
  failUnreboundPending(ids:string[]):void { this.transaction(()=>{ for(const id of ids) { const out=this.getOutbox(id); if(out.state!=='pending') continue; if(this.row('SELECT id FROM sessions WHERE id=?',out.context.targetId)) {this.cancelPending(id);continue;} const op=this.getOperation(id); if(canTransitionOperation(op.status,'failed')) {const next:Operation={...op,status:'failed',revision:op.revision+1,error:contractError('control_conflict','restart requires a new authorized request')};this.run('UPDATE operations SET value=? WHERE id=?',JSON.stringify(next),id);this.run("UPDATE outbox SET state='cancelled' WHERE operation_id=?",id);} } }); }
  private cancelPending(id: string, error = contractError('control_conflict', 'request was not executed; submit again after control is restored')): void {
    const op = this.getOperation(id);
    if (op.action === 'resolveInteraction') {
      this.failResponseInTransaction(op, contractError('interaction_expired', 'delivery context no longer valid'));
      return;
    }
    this.run(`UPDATE ${this.outboxTable(id)} SET state='cancelled' WHERE operation_id=? AND state='pending'`, id);
    if (canTransitionOperation(op.status, 'failed')) this.updateOperationInTransaction(op, 'failed', error);
  }
  failResponseSubmission(id: string, error: ContractError): Operation { return this.transaction(() => {
    const op = this.getOperation(id);
    if (op.action !== 'resolveInteraction') return fail('invalid_request');
    return this.failResponseInTransaction(op, error);
  }); }
  private failResponseInTransaction(op: Operation, error: ContractError): Operation {
    const out = this.getOutbox(op.operationId);
    if (!['pending','in_flight','unknown'].includes(out.state) || op.status === 'accepted' || !canTransitionOperation(op.status, 'failed')) return op;
    const interaction = this.getInteraction((out.payload as ResolveInteraction).interactionId);
    if (interaction.status === 'answer_pending_delivery') this.updateInteractionInTransaction(interaction, 'expired', interaction.nativeResult, 'interaction.expired', op.operationId);
    this.run("UPDATE outbox SET state='cancelled' WHERE operation_id=?", op.operationId);
    return this.updateOperationInTransaction(op, 'failed', error);
  }
  private invalidateDeliveries(sessionId: string, expireInteractions: boolean, interactionsReconciled = false): void {
    const rows = this.db.prepare(`SELECT operation_id,state,0 AS steer FROM outbox
      WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight')
        AND operation_id NOT IN (SELECT operation_id FROM first_prompt_suspensions)
      UNION ALL SELECT operation_id,state,1 AS steer FROM steer_outbox_v1
      WHERE json_extract(context,'$.targetId')=? AND state IN ('pending','in_flight')`).all(sessionId, sessionId);
    for (const row of rows) {
      const id = String(row.operation_id);
      if (row.state === 'pending') {
        this.cancelPending(id, expireInteractions && row.steer === 1
          ? contractError('interaction_expired', 'captured epoch changed') : undefined);
      } else this.markUnknownInTransaction(id);
    }
    if (interactionsReconciled) return;
    for (const current of this.snapshotInteractions(sessionId)) {
      if ((expireInteractions && current.status === 'awaiting_answer') || current.status === 'answer_pending_delivery') {
        const delivery = this.responseDelivery(current.interactionId);
        const result = delivery?.state === 'done' ? {status:'unknown' as const,source:'delivery_context_changed'} : current.nativeResult;
        this.updateInteractionInTransaction(current, 'expired', result, 'interaction.expired');
      }
    }
  }
  /** Settle recorded stop outcomes, then recover uncertain work whose dispatch lease has expired. */
  recoverAbandonedInFlightForSession(sessionId: string, now = Date.now()): void {
    this.recoverAbandonedInFlight(now, undefined, undefined, sessionId);
  }
  recoverAbandonedInFlight(now = Date.now(), protectedSessions: ReadonlySet<string> = new Set(), hostedProviders: ReadonlySet<Session['native']['provider']> = new Set(), sessionId?: string): Operation[] { return this.transaction(() => {
    const scope = sessionId === undefined ? '' : " AND json_extract(context,'$.targetId')=?";
    const bindings = sessionId === undefined ? [] : [sessionId];
    const stoppedTurns = this.db.prepare(`SELECT DISTINCT turns.value FROM outbox
      JOIN turns ON turns.session_id=json_extract(outbox.context,'$.targetId')
        AND turns.id=json_extract(outbox.payload,'$.turnId')
      WHERE kind='interruptTurn' AND state IN ('pending','in_flight','unknown')
        AND json_extract(turns.value,'$.status') IN ('completed','failed','interrupted')${scope}`).all(...bindings);
    for (const row of stoppedTurns) {
      const turn = parse<Turn>(row.value);
      if (!protectedSessions.has(turn.sessionId)) this.settleInterruptsInTransaction(turn);
    }
    const rows = this.db.prepare(`SELECT operation_id,context FROM outbox WHERE state='in_flight'${scope}
      UNION ALL SELECT operation_id,context FROM steer_outbox_v1 WHERE state='in_flight'${scope}`).all(...bindings, ...bindings);
    const recovered: Operation[] = [];
    for (const row of rows) {
      const op = this.getOperation(String(row.operation_id));
      const context = parse<WriteContext>(row.context), out = this.getOutbox(op.operationId);
      if (op.status === 'accepted' && (sessionId === undefined || this.operationTurn(op.operationId) || out.kind === 'interruptTurn')) continue;
      if (protectedSessions.has(context.targetId)) continue;
      if (out.kind === 'createSession' && hostedProviders.has((out.payload as { provider: Session['native']['provider'] }).provider)) {
        // The host journal and create registry fence this operation ID across bridge epochs.
        this.run("UPDATE outbox SET state='pending' WHERE operation_id=?", op.operationId);
        this.run('UPDATE dispatch_leases SET expires=0 WHERE session_id=?', context.targetId);
        continue;
      }
      const responseLease = out.kind === 'resolveInteraction' ? this.row('SELECT expires FROM dispatch_leases WHERE session_id=?',responseLeaseKey((out.payload as ResolveInteraction).interactionId)) : undefined;
      const lease = responseLease ?? this.row('SELECT expires FROM dispatch_leases WHERE session_id=?',context.targetId);
      if (!lease || Number(lease.expires) <= now) recovered.push(this.markUnknownInTransaction(op.operationId));
    }
    return recovered;
  }); }
  recoverInFlight(): Operation[] { return this.transaction(() => {
    const rows = this.db.prepare("SELECT operation_id FROM outbox WHERE state='in_flight' UNION ALL SELECT operation_id FROM steer_outbox_v1 WHERE state='in_flight'").all() as Record<string, unknown>[];
    return rows.map(row => this.markUnknownInTransaction(String(row.operation_id)));
  }); }
  markDeliveryUnknown(id: string): Operation { return this.transaction(() => this.markUnknownInTransaction(id)); }
  markResponseDeliveryUnknown(id: string): Operation { return this.transaction(() => {
    const out = this.getOutbox(id);
    if (out.kind !== 'resolveInteraction') return fail('invalid_request');
    return out.state === 'in_flight' ? this.markUnknownInTransaction(id) : this.getOperation(id);
  }); }
  private markUnknownInTransaction(id: string): Operation {
    const out = this.getOutbox(id); if (out.state !== 'in_flight' && out.state !== 'unknown') return fail('invalid_request', 'delivery was not in flight');
    const op = this.getOperation(id); if (op.status !== 'unknown' && !canTransitionOperation(op.status, 'unknown')) return fail('invalid_request', 'invalid operation transition');
    if ((out.kind === 'submitInput' || out.kind === 'interruptTurn') && this.getHostedCommand(id)?.state === 'submitted') this.markHostedCommandWaitingLateResult(id);
    const next: Operation = op.status === 'unknown' ? op : { ...op, status: 'unknown', revision: op.revision + 1, error: contractError('outcome_unknown') };
    this.run(`UPDATE ${this.outboxTable(id)} SET state='unknown' WHERE operation_id=?`, id); this.run('UPDATE operations SET value=? WHERE id=?', JSON.stringify(next), id); if (next !== op && this.row('SELECT id FROM sessions WHERE id=?',op.targetId)) this.eventFor(op.targetId, id, next.revision, 'operation.unknown', id, next); return next;
  }
  reconcileOperation(id: string, status: Extract<OperationStatus, 'accepted' | 'completed' | 'failed'>, error: ContractError | null = null): Operation { return this.transaction(() => {
    const op = this.getOperation(id); if (!canTransitionOperation(op.status, status)) return fail('invalid_request', 'invalid operation transition');
    if (op.action === 'resolveInteraction') {
      if (status !== 'failed') return fail('invalid_request', 'response reconciliation needs native evidence');
      return this.failResponseInTransaction(op, error ?? contractError('interaction_expired'));
    }
    const next: Operation = { ...op, status, revision: op.revision + 1, error }; this.run('UPDATE operations SET value=? WHERE id=?', JSON.stringify(next), id);
    this.run(`UPDATE ${this.outboxTable(id)} SET state=? WHERE operation_id=?`, status === 'accepted' ? 'in_flight' : 'done', id); this.run('DELETE FROM first_prompt_suspensions WHERE operation_id=?',id); this.eventFor(op.targetId, id, next.revision, `operation.${status}`, id, next); return next;
  }); }
  private eventFor(sessionId: string, objectId: string, revision: number, type: string, operationId: string | null, data: unknown): Event {
    const now = new Date().toISOString();
    return this.appendEventInTransaction({ eventId: randomUUID(), sessionId, objectId, objectRevision: revision, type, occurredAt: now, receivedAt: now, operationId, data }, true);
  }
  appendEvent(input: EventInput): Event { return this.transaction(() => this.appendEventInTransaction(input, false)); }
  appendObservedEvent(input: EventInput, generation?: number): boolean {
    return this.transaction(() => {
      const prior = this.row('SELECT 1 FROM event_keys WHERE event_id=?', input.eventId);
      if (input.type !== 'tool.updated' || prior) {
        this.appendEventInTransaction(input, false);
        return !prior;
      }
      const data = readToolProgress(input.data);
      if (!data || generation === undefined || generation !== this.connectionGeneration(input.sessionId) ||
        !this.turnProgress.acceptsTool(input.sessionId, generation, data)) return false;
      const event = this.appendEventInTransaction({ ...input, data }, false);
      this.turnProgress.recordTool(event, generation);
      return true;
    });
  }
  private appendEventInTransaction(input: EventInput, internal: boolean): Event {
    const prior = this.row('SELECT value FROM event_keys WHERE event_id=?', input.eventId);
    if (prior) {
      const stored = parse<Event | EventKey>(prior.value);
      if (isCompactEventKey(stored)) {
        if (stored.d !== payloadDigest(input)) return fail('idempotency_conflict');
        return { ...input, schemaVersion: stored.v ?? SCHEMA_VERSION, sequence: stored.q, cursor: encodeCursor(input.sessionId, stored.q) };
      }
      const { schemaVersion: _v, sequence: _s, cursor: _c, ...original } = stored;
      if (payloadDigest(original) !== payloadDigest(input)) return fail('idempotency_conflict');
      return stored;
    }
    const row = this.row('SELECT event_seq FROM sessions WHERE id=?', input.sessionId); if (!row) return fail('invalid_request', 'unknown session');
    const sequence = Number(row.event_seq) + 1; const event: Event = { ...input, schemaVersion: SCHEMA_VERSION, sequence, cursor: encodeCursor(input.sessionId, sequence) };
    this.run('INSERT INTO event_keys(event_id,value) VALUES(?,?)', input.eventId, JSON.stringify(compactEventKey(input, sequence, SCHEMA_VERSION, internal)));
    this.run('INSERT INTO events(event_id,session_id,seq,value) VALUES(?,?,?,?)', input.eventId, input.sessionId, sequence, JSON.stringify(event)); this.run('UPDATE sessions SET event_seq=? WHERE id=?', sequence, input.sessionId); return event;
  }
  slimLegacyEventKeys(batchLimit = 5000): number {
    if (!Number.isSafeInteger(batchLimit) || batchLimit < 1) return fail('invalid_request', 'invalid legacy event key batch limit');
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT event_id,value FROM event_keys WHERE json_extract(value,'$._k') IS NULL ORDER BY rowid LIMIT ?").all(batchLimit);
      const update = this.db.prepare('UPDATE event_keys SET value=? WHERE event_id=?');
      for (const row of rows) {
        const eventId = String(row.event_id);
        const { schemaVersion, sequence, cursor: _cursor, ...input } = parse<Event>(row.value);
        // Legacy event keys carry no provenance, even when their IDs are UUIDs.
        update.run(JSON.stringify(compactEventKey(input, sequence, schemaVersion, false)), eventId);
      }
      return rows.length;
    });
  }
  eventWatermark(sessionId: string): number {
    const row = this.row('SELECT event_seq FROM sessions WHERE id=?', sessionId);
    if (!row) return fail('invalid_request', 'unknown session');
    return Number(row.event_seq);
  }
  initialCursor(sessionId:string):string {this.session(sessionId);return encodeCursor(sessionId,0);}
  latestMessageRole(sessionId: string): 'user' | 'assistant' | 'system' | null {
    const row = this.row("SELECT json_extract(value, '$.role') AS role FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT 1", sessionId);
    if (!row || row.role === 'tool') return null;
    if (row.role === 'user' || row.role === 'assistant' || row.role === 'system') return row.role;
    throw new Error('invalid stored message role');
  }
  snapshot(sessionId: string): Snapshot<SessionSnapshot & { turns: Turn[]; historyBaselineMessageIds?: string[] }> { return this.readTransaction(() => {
    const session = this.session(sessionId);
    const messages = [...this.messageMap(sessionId).values()];
    const metadata = new Map(this.db.prepare('SELECT * FROM message_delivery_meta WHERE session_id=?')
      .all(sessionId).map(row => [row.message_id, row]));
    const messageDeliveryMeta = Object.fromEntries(messages.map((message): [string, MessageDeliveryMeta] => {
      const row = metadata.get(message.messageId);
      return [message.messageId, row ? {
        origin: row.origin as MessageOrigin, deliveryEligible: row.delivery_eligible === null ? null : row.delivery_eligible === 1,
        eligibleEventSeq: row.eligible_event_seq as number | null, basis: row.basis as MessageEligibilityBasis,
        updatedAt: String(row.updated_at),
      } : {
        origin: 'legacy_unknown', deliveryEligible: null, eligibleEventSeq: null, basis: 'legacy_unknown',
        // The current Message contract carries no timestamp.
        updatedAt: (message as Message & { updatedAt?: string }).updatedAt ?? '',
      }];
    }));
    const interactions = (this.db.prepare('SELECT value FROM interactions WHERE session_id=? ORDER BY rowid').all(sessionId) as Record<string, unknown>[]).map(r => parse<Interaction>(r.value));
    const row = this.row('SELECT event_seq FROM sessions WHERE id=?', sessionId)!;
    const historyBaselineMessageIds = this.db.prepare('SELECT message_id FROM history_baseline_messages WHERE session_id=?')
      .all(sessionId).map(row => String(row.message_id));
    return { value: { session, messages, interactions, messageDeliveryMeta, ...(historyBaselineMessageIds.length ? { historyBaselineMessageIds } : {}), turns: this.listTurns(sessionId), turnProgress: this.turnProgress.snapshot(sessionId) }, cursor: encodeCursor(sessionId, Number(row.event_seq)) };
  }); }
  subscribeEvents(sessionId: string, from: string, limit: number): EventSubscription {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return fail('invalid_request', 'invalid limit');
    return this.readTransaction(() => { const sequence = decodeCursor(from, sessionId); const row = this.row('SELECT event_floor,event_seq FROM sessions WHERE id=?', sessionId); if (!row) return fail('invalid_request', 'unknown session');
      if (sequence < Number(row.event_floor)) return { status: 'snapshot_required', error: contractError('snapshot_required') };
      if (sequence > Number(row.event_seq)) return fail('invalid_request', 'future cursor');
      const rows = this.db.prepare('SELECT value FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(sessionId, sequence, limit) as Record<string, unknown>[]; const events = rows.map(r => parse<Event>(r.value));
      return { status: 'events', events, cursor: events.at(-1)?.cursor ?? from };
    });
  }
  /** Retain a watermark even when old events are removed. */
  compactEvents(sessionId: string, throughCursor: string): void {
    this.transaction(() => {
      const sequence = decodeCursor(throughCursor, sessionId);
      const row = this.row('SELECT event_floor,event_seq FROM sessions WHERE id=?', sessionId);
      if (!row || sequence < Number(row.event_floor) || sequence > Number(row.event_seq)) return fail('invalid_request', 'invalid compaction watermark');
      this.run('DELETE FROM events WHERE session_id=? AND seq<=?', sessionId, sequence);
      this.run(`DELETE FROM event_keys WHERE json_extract(value,'$._k')=1 AND json_extract(value,'$.i')=1
        AND json_extract(value,'$.s')=? AND json_extract(value,'$.q')<=?`, sessionId, sequence);
      this.run('UPDATE sessions SET event_floor=? WHERE id=?', sequence, sessionId);
    });
  }
  eventFloor(sessionId: string): number {
    const row = this.row('SELECT event_floor FROM sessions WHERE id=?', sessionId);
    if (!row) return fail('invalid_request', 'unknown session');
    return Number(row.event_floor);
  }
}
