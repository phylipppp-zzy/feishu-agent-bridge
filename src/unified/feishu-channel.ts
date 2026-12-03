import { evaluateMessageDelivery, eventSequence, messageEventSequences, parseCursorSeqStrict, PROCESS_CARD_TEXT_DELAY_MS, TurnCardDelivery } from './turn-card-delivery.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { relative, isAbsolute, sep } from 'node:path';
import type { QueuedInterruptTarget, UnifiedService } from './adapter.js';
import type { Answer, Artifact, ChannelInputScope, Identity, Interaction, Operation, Provider, WriteContext, Session, SessionSnapshot, Message, Turn, Event } from './contracts.js';
import { payloadDigest, shouldAutoQueueInput } from './contracts.js';
import { contractError } from './errors.js';
import { encodeCursor, StoreError, type UnifiedStore } from './store.js';
import { decodeQuestionForm } from './feishu-question-forms.js';
import { historyTextCard, listAllArtifacts, sessionModelPage, showSessionList } from './feishu-channel-lists.js';
import { formatInterruptedTurn } from './card-formatters.js';
import { buildLockedSessionRecoveryCard, buildSessionPanel, lockedSessionReason, noticePanel } from './feishu-session-panel.js';
import { NewSessionDrafts } from './new-session-drafts.js';
import { NewSessionFlow, type NewSessionAction } from './new-session-flow.js';
import { operationCard, providerDisplayLabel, type ChannelCard } from './feishu-cards.js';
import { readTurnReply } from './turn-reply.js';
import { escapeCardMarkdown } from './feishu-card-wire.js';
import { FeishuInteractionCards, isResolvedApproval } from './feishu-interaction-cards.js';
import { FeishuInbox } from './feishu-inbox.js';
import { FeishuSessionBinding } from './feishu-session-binding.js';
import { deliverProjectFiles, exportSessionHistory, FileCommandError } from './feishu-project-delivery.js';
import { buildHealthCard, buildQuotaCard } from './health-card.js';
import { queryAgyQuota, type AgyQuotaSnapshot } from './agy-quota.js';
import { buildAgyStatusCard } from './agy-status-card.js';
import { type AgyStatusSnapshot } from './agy/session-status.js';
import { isTerminalTurn } from './tool-progress.js';
import type { AgySessionHolder } from './agy/process-guard.js';
import type { ReadonlyLiveTurnView } from './agy/readonly-live-turn.js';
import { formatCompactModelBadge, isSubagentActiveStatus, turnProcessCard, type SessionSubagentActivity } from './turn-progress-card.js';
import { buildArtifactTreeCard, buildProjectFilesCard } from './artifact-tree-card.js';
import { addQueuedInputActions, inputConfirmationCard, needsOperationNotice, operationFromReceipt, patchOperationCard, pendingSessionAuthorization, publishOperationFeedback, suppressInputFailure, SUPPRESSED_COMPLETED_ACTIONS } from './feishu-operation-notices.js';
import { BindingExpired, ReadAuthorizationRevoked, TOPIC_TITLE_SCHEMA, projectSessionPresentation, setCustomTopicTitle, syncTopicRootTitle } from './topic-title-sync.js';
import { targetBindingScope, type BindingRow as TaskBindingRow, type TargetRow as TaskTargetRow } from './task-topic/types.js';
import {
  buildAdminHelpCard,
  buildMainChatTopicOnlyGuidanceCard,
  buildMainHelpCard,
  buildSessionHelpCard,
  buildSwarmReadOnlyAgyCard,
  buildSwarmUnsupportedCard,
  pendingHubDisabledCard,
} from './help-cards.js';

/** Identity and destination must come from an authenticated, verified transport envelope. */
const hostedVerificationRetry = '会话正在重启恢复校验中，请稍后重试。';

export interface TrustedEnvelope { eventId: string; destination: string; identity: Identity; cardMessageId?: string }
export interface FeishuPort {
  stopReceiving?(options?: { keepOutbound?: boolean }): void;
  stopDeliveries?(): void;
  isTopicDestination?(destination:string): boolean;
  rootMessageId?(destination: string): Promise<string | null> | string | null;
  chatDestination?(destination:string): string | null;
  createTopic?(destination:string, sessionId:string, card:ChannelCard, deliveryId:string, guard?:()=>Promise<void>): Promise<string>;
  reassignTopic?(destination:string,sessionId:string):void;
  send(destination: string, card: ChannelCard, deliveryId: string, guard?:()=>Promise<void>): Promise<string | void>;
  sendText?(destination: string, text: string, deliveryId: string, guard?: () => Promise<void>): Promise<string | void>;
  update(destination: string, messageId: string, card: ChannelCard, deliveryId: string, guard?:()=>Promise<void>): Promise<void>;
  sendFile(destination: string, name: string, content: Uint8Array, deliveryId: string, guard?: () => Promise<void>): Promise<void>;
  /** Query by transport idempotency key; unknown is never retried automatically. */
  lookupDelivery?(deliveryId: string): Promise<'sent' | 'not_sent' | 'unknown'>;
  lookupMessageId?(deliveryId: string): Promise<string | null>;
  fileMessageLink?(destination:string,sessionId:string,deliveryId:string): Promise<string | null>;
  topicLinkForSession?(destination:string,sessionId:string):Promise<string | null>;
  topicLinkForTask?(destination:string,taskId:string):Promise<string | null>;
}
function isExternallyWorking(snap: SessionSnapshot): boolean {
  return isExternallyWorkingState(snap.session, snap.turns, snap.messages.at(-1)?.role ?? null);
}
export function isExternallyWorkingState(session: Session, turns: readonly Turn[] | undefined,
  lastMessageRole: Message['role'] | null, nowMs = Date.now()): boolean {
  if (session.status !== 'read_only') return false;
  const agy = session.native.provider === 'agy';
  if (!agy && turns?.some(turn => turn.status === 'running')) return true;
  if (!session.updatedAt) return false;
  const ageMs = nowMs - Date.parse(session.updatedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 120_000) return false;
  return lastMessageRole === 'user' ||
    (agy && !!turns?.some(turn => turn.status === 'running' && /^(?:step|line)-\d+$/.test(turn.turnId)));
}

class BindingManagementDenied extends Error {}
type RecoveryEvidence = {
  sequence: number;
  activeTurns: readonly string[];
  instance: string | undefined;
  verifiedInstance: () => string | undefined;
  messageCurrent: (message: Message) => boolean;
  pendingInputs: ReadonlyArray<{ operationId: string; scope: ChannelInputScope }>;
  interactionCurrent: (interaction: Interaction) => boolean;
};
export type RecoveryBoundary = RecoveryEvidence & {
  sessionId: string;
  scope: string;
  hostedTurns: Map<string, string>;
  operations: Set<string>;
  interactions: Set<string>;
};
export function allowsRecoveryInteraction(boundary: RecoveryBoundary, interaction: Interaction): boolean {
  if (interaction.status === 'awaiting_answer') {
    if (!boundary.interactionCurrent(interaction) ||
        interaction.expiresAt !== null && !(Date.parse(interaction.expiresAt) > Date.now())) return false;
    boundary.interactions.add(interaction.interactionId);
  }
  return boundary.interactions.has(interaction.interactionId);
}
export type AuthorizeBindingAdmin = (identity: Identity, destination: string, sessionId: string) => Promise<boolean>;
export type Authorize = (identity: Identity, destination: string, sessionId: string | null) => Promise<boolean>;
export type ChannelAction = (
 | { action: 'list'; search?: string; cursor?: string; provider?: Provider | 'all' }
 | { action: 'history'; cursor?: string }
 | { action: 'export' }
 | { action: 'project_files'; directory:string; showHidden:boolean }
 | { action: 'deliver_files'; args:string }
 | { action: 'panel'; sessionId?: string; turnId?: string; inputId?: string }
 | { action: 'bind'; sessionId: string; mode?: 'read_only' | 'interactive' }
 | { action: 'create'; provider: Provider; project: string; model: string | null }
 | { action: 'attach'; provider: Provider; hostId: string; serviceId: string; nativeSessionId: string; mode: 'read_only' | 'interactive' }
 | { action: 'upgrade' }
 | { action: 'input'; text: string; mode: 'new' | 'queue' | 'steer' }
 | { action: 'answer_form'; interactionId:string; revision:number; connectionGeneration:number; fields:Record<string,unknown>; decline?: boolean }
 | { action: 'answer'; interactionId: string; revision: number; connectionGeneration: number; answer: Answer; toolInputDigest: string | null }
 | { action: 'stop'; turnId: string; revision: number; controlGeneration: number; fallbackCurrent?: boolean; lockTurn?: boolean }
 | ({ action: 'interrupt_queue'; sessionId: string; channelScope: ChannelInputScope } & QueuedInterruptTarget)
 | { action: 'legacy_stop' }
 | { action: 'control'; owner: string; strategy: 'wait' | 'interrupt'; revision: number; controlGeneration: number; release?: boolean }
 | { action: 'artifacts'; sessionId?: string; cursor?: string; newCard?: boolean; messageId?: string }
 | { action: 'full_reply'; messageId: string }
 | { action: 'file'; artifactId: string; contentVersion: string }
 | { action: 'resource_rejected'; reason:'unsupported'|'size'|'encoding' }
 | { action: 'attachment'; name: string; mediaType: string; content: Uint8Array; mode: 'new' | 'queue' | 'steer'; localPath?: string; size?: number }
 | { action: 'models'; cursor?: string }
 | { action: 'legacy_model'; model?: string; effort?: string; invalid?: boolean }
 | { action: 'help'; scope?: 'admin' }
 | { action: 'bridge_command_notice'; command: '/pause' | '/resume-sync' }
 | { action: 'command_error'; command: string; rawText: string }
 | { action: 'swarm'; prompt: string; rawText: string }
 | NewSessionAction
 | { action: 'settings'; model: string | null; preferences: Record<string, string>; revision: number; controlGeneration: number }
 | { action: 'notifications'; enabled: boolean; eventTypes: string[]; revision: number; controlGeneration: number }
 | { action:'notice_settings'; field:'paused'|'completed'|'waiting'|'failed'|'legacy'; value:boolean; settingsRevision:number; revision:number; controlGeneration:number }
 | { action: 'cancel'; inputId: string; revision: number; controlGeneration: number }
 | { action: 'archive'; archived: boolean; revision: number; controlGeneration: number }
 | { action: 'unbind' }
 | { action: 'reconcile'; operationId: string }
 | { action: 'finish'; operationId: string }
 | { action: 'pending' }
 | { action: 'pending_open' }
 | { action: 'inspect_unknown'; operationId:string; cursor?:string; nativeId?:string }
 | { action: 'task_create'; title: string }
 | { action: 'task_mount'; sessionId: string; mode?: 'read_only' | 'interactive' }
 | { action: 'task_panel' }
 | { action: 'handoff_preview'; targetId: string }
 | { action: 'quota' }
 | { action: 'agy_status' }
 | { action: 'rename'; title: string }
 | { action: 'compact'; revision?: number; controlGeneration?: number }
 | { action: 'health' }) & { bindingId?: string };

/** Standalone channel database. Never opens core's tables. */
export class FeishuChannel {
  private readonly db: DatabaseSync;
  private readonly inbox: FeishuInbox;
  private readonly sessionBinding: FeishuSessionBinding;
  private readonly newSession: NewSessionFlow;
  private readonly interactionCards: FeishuInteractionCards;
  protected readonly turnCards: TurnCardDelivery;
  private readonly topicSyncs = new Map<string, Promise<void>>();
  private readonly recoveryBoundaries = new Map<string, Map<string, RecoveryBoundary>>();
  private startupDeliveryChecks: Set<string> | undefined;
  private migrationLocked=false;
  private closed = false;
  private readonly unregisterInputScope: (() => void) | undefined;
  private readonly observedHealth=new Set<string>();
  private readonly healthFaults=new Set<string>(); private readonly diagnosticFaults=new Set<string>();
  private readonly destinationLocks = new Map<string, Promise<void>>();
  constructor(private readonly service: UnifiedService & { store?: Pick<UnifiedStore, 'recoveryQuarantined'> }, private readonly port: FeishuPort, private readonly authorize: Authorize, dbPath: string, private readonly authorizeBindingAdmin?: AuthorizeBindingAdmin, private readonly requireReadonlyHydration=false, private readonly channelOptions: { defaultCreateProject?: string; allowedProjectRoots?: readonly string[]; enabledProviders?: readonly Provider[]; autoTakeControlOnInput?: boolean; isBridgeInputTurn?: (sessionId: string, turnId: string) => boolean; isHostedRetired?: (sessionId: string) => boolean; canReconcileReleasedReadonly?: (session: Session) => boolean; readAgySessionHolder?: (session: Session) => AgySessionHolder | null; reconcileStaleRunningBeforeInput?: (session: Session) => Promise<boolean>; onInteractionChanged?: (sessionId:string,interactionId:string) => void; onProgressWake?: (destination: string) => void; readQuota?: () => Promise<AgyQuotaSnapshot | null> | AgyQuotaSnapshot | null; readAgyStatus?: () => Promise<AgyStatusSnapshot> | AgyStatusSnapshot; readReadonlyLiveTurn?: (session: Session) => Promise<ReadonlyLiveTurnView | null> | ReadonlyLiveTurnView | null; readActiveSubagents?: (session: Session) => Promise<readonly SessionSubagentActivity[] | undefined> | readonly SessionSubagentActivity[] | undefined } = {}) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS channel_bindings (destination TEXT PRIMARY KEY, session_id TEXT NOT NULL, binding_id TEXT NOT NULL, owner_source TEXT NOT NULL, owner_subject TEXT NOT NULL, revision INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS channel_inbox_scope (event_id TEXT PRIMARY KEY, scope TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_pending_scope (operation_id TEXT PRIMARY KEY, scope TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_inbox (event_id TEXT PRIMARY KEY, envelope TEXT NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_receipts (event_id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL, result TEXT); CREATE TABLE IF NOT EXISTS channel_cursors (destination TEXT PRIMARY KEY, session_id TEXT NOT NULL, cursor TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_deliveries (delivery_id TEXT PRIMARY KEY, state TEXT NOT NULL); CREATE INDEX IF NOT EXISTS channel_deliveries_state ON channel_deliveries(state); CREATE TABLE IF NOT EXISTS channel_interaction_cards (destination TEXT NOT NULL, session_id TEXT NOT NULL, interaction_id TEXT NOT NULL, revision INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(destination,session_id,interaction_id)); CREATE TABLE IF NOT EXISTS channel_known_messages (destination TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(destination,session_id,message_id)); CREATE TABLE IF NOT EXISTS channel_preferences (destination TEXT PRIMARY KEY, session_id TEXT NOT NULL, enabled INTEGER NOT NULL, event_types TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_pending (operation_id TEXT PRIMARY KEY, destination TEXT NOT NULL, session_id TEXT, kind TEXT NOT NULL, mode TEXT, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_readonly_live_cards (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, anchor_id TEXT NOT NULL, card_id TEXT NOT NULL, signature TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(destination,session_id,binding_scope));`);
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_delivery_diagnostics (delivery_id TEXT PRIMARY KEY, kind TEXT NOT NULL, platform_code INTEGER)');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_health_facts (component TEXT PRIMARY KEY, observed_at TEXT NOT NULL, success_at TEXT, failure_at TEXT, failure_reason TEXT, status TEXT NOT NULL, reason TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_interaction_view (destination TEXT NOT NULL,session_id TEXT NOT NULL,interaction_id TEXT NOT NULL,signature TEXT NOT NULL,PRIMARY KEY(destination,session_id,interaction_id))');
    this.db.exec("CREATE TABLE IF NOT EXISTS channel_candidate_inbox_v1 (event_id TEXT PRIMARY KEY,envelope TEXT NOT NULL,action TEXT NOT NULL,scope TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,result TEXT)");
    this.db.exec("CREATE TABLE IF NOT EXISTS channel_steer_inbox_v1 (event_id TEXT PRIMARY KEY,envelope TEXT NOT NULL,action TEXT NOT NULL,scope TEXT NOT NULL,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,connection_generation INTEGER NOT NULL,control_generation INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,result TEXT)");
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_pending_actors (operation_id TEXT PRIMARY KEY, envelope TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_notice_operation_cards (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, operation_id TEXT NOT NULL, message_id TEXT, PRIMARY KEY(destination,session_id,binding_scope,operation_id))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_notice_operation_states (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, operation_id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(destination,session_id,binding_scope,operation_id))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_notice_markers (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, category TEXT NOT NULL, object_key TEXT NOT NULL, PRIMARY KEY(destination,session_id,binding_scope,category,object_key))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_notice_settings (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, paused INTEGER NOT NULL, completed INTEGER NOT NULL, waiting INTEGER NOT NULL, failed INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(destination,session_id,binding_scope))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_private_titles (native_key TEXT PRIMARY KEY)');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_uncertain (destination TEXT NOT NULL, native_key TEXT NOT NULL, PRIMARY KEY(destination,native_key))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_watermarks (destination TEXT PRIMARY KEY, enabled INTEGER NOT NULL, watermark INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_scope_watermarks (destination TEXT NOT NULL, source TEXT NOT NULL, root TEXT NOT NULL, watermark INTEGER NOT NULL, PRIMARY KEY(destination,source,root))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_claude_scope_watermarks (destination TEXT NOT NULL, source TEXT NOT NULL, root TEXT NOT NULL, watermark INTEGER NOT NULL, PRIMARY KEY(destination,source,root))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_agy_scope_watermarks (destination TEXT NOT NULL, source TEXT NOT NULL, root TEXT NOT NULL, watermark INTEGER NOT NULL, PRIMARY KEY(destination,source,root))');
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_auto_baselines (event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, snapshot TEXT NOT NULL, destination TEXT, binding_scope TEXT)');
    this.db.exec(`CREATE TABLE IF NOT EXISTS channel_binding_watermarks (
      destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, start_event_seq INTEGER NOT NULL,
      auto_mirror_request_id TEXT, auto_mirror_proven_ids TEXT, replay_request_id TEXT, replay_cutoff_seq INTEGER,
      replay_completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, replay_ids TEXT,
      PRIMARY KEY(destination,session_id,binding_scope)
    )`);
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_history_baselines (destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL, PRIMARY KEY(destination,session_id,binding_scope))');
    this.db.exec(TOPIC_TITLE_SCHEMA);
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_restart_resume_queue (session_id TEXT PRIMARY KEY, destination TEXT NOT NULL, owner_source TEXT NOT NULL, owner_subject TEXT NOT NULL, interrupted_at INTEGER NOT NULL)');
    const resumeColumns = new Set(this.db.prepare('PRAGMA table_info(channel_restart_resume_queue)').all().map(column => column.name));
    for (const [name, type] of Object.entries({ turn_id: 'TEXT', instance_id: 'TEXT', connection_generation: 'INTEGER', binding_scope: 'TEXT', reason: 'TEXT' })) {
      if (!resumeColumns.has(name)) this.db.exec(`ALTER TABLE channel_restart_resume_queue ADD COLUMN ${name} ${type}`);
    }
    const columns = this.db.prepare('PRAGMA table_info(channel_bindings)').all() as Array<{name:string}>;
    if (!columns.some(c => c.name === 'access_mode')) this.db.exec("ALTER TABLE channel_bindings ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'read_only'");
    const roColumns = this.db.prepare('PRAGMA table_info(channel_readonly_live_cards)').all() as Array<{name:string}>;
    if (!roColumns.some(c => c.name === 'patch_seq')) this.db.exec('ALTER TABLE channel_readonly_live_cards ADD COLUMN patch_seq INTEGER NOT NULL DEFAULT 0');
    if (!roColumns.some(c => c.name === 'baseline_msg_seq')) this.db.exec('ALTER TABLE channel_readonly_live_cards ADD COLUMN baseline_msg_seq INTEGER NOT NULL DEFAULT -1');
    if (!roColumns.some(c => c.name === 'idle_since')) this.db.exec('ALTER TABLE channel_readonly_live_cards ADD COLUMN idle_since INTEGER');
    if (!roColumns.some(c => c.name === 'process_input')) this.db.exec("ALTER TABLE channel_readonly_live_cards ADD COLUMN process_input TEXT NOT NULL DEFAULT '{}'");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_readonly_turn_routes (
        destination TEXT NOT NULL, session_id TEXT NOT NULL, binding_scope TEXT NOT NULL,
        anchor_id TEXT NOT NULL, baseline_msg_seq INTEGER NOT NULL, reply_turn_id TEXT NOT NULL,
        terminal_input TEXT NOT NULL, source_turn_ids TEXT NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,anchor_id)
      );
    `);
    for(const table of ['channel_interaction_cards','channel_cursors']) {const fields=this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>;if(!fields.some(c=>c.name==='binding_scope')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN binding_scope TEXT NOT NULL DEFAULT ''`);}
    this.db.exec('CREATE INDEX IF NOT EXISTS channel_bindings_session ON channel_bindings(session_id,destination)');
    if (typeof service.eventWatermark === 'function') {
      const cursor = this.db.prepare('SELECT cursor,binding_scope FROM channel_cursors WHERE destination=? AND session_id=?');
      const cut = this.db.prepare('SELECT 1 FROM channel_binding_watermarks WHERE destination=? AND session_id=? AND binding_scope=?');
      for (const { destination, sessionId } of this.bindingsForRestore()) {
        const scope = this.bindingScope(destination), prior = cursor.get(destination, sessionId);
        if (prior?.binding_scope === scope || cut.get(destination, sessionId, scope)) continue;
        let max: number;
        try { max = service.eventWatermark(sessionId); }
        catch (error) {
          if (error instanceof StoreError && error.detail.code === 'invalid_request' && error.message === 'unknown session') continue;
          throw error;
        }
        const parsed = parseCursorSeqStrict(prior?.cursor as string | undefined, sessionId, max);
        this.insertBindingCut([destination, sessionId, scope], parsed.ok ? parsed.seq : max);
      }
    }
    this.turnCards = new TurnCardDelivery(this.db, service, port, {
      guard: key => this.checkBinding(...key),
      stamp: (destination, card) => this.stampCard(destination, card),
      ...(channelOptions.readActiveSubagents ? { readActiveSubagents: channelOptions.readActiveSubagents } : {}),
      wake: destination => {
        if (channelOptions.onProgressWake) channelOptions.onProgressWake(destination);
        else void Promise.resolve(this.topicSyncs.get(destination)).catch(() => {}).then(() => {
          if (!this.closed) return this.sync(destination);
        }).catch(() => {});
      },
    });
    this.inbox = new FeishuInbox(this.db);
    const drafts = new NewSessionDrafts(this.db);
    this.sessionBinding = new FeishuSessionBinding(this.db,service,port,authorize,authorizeBindingAdmin,{
      scope: destination => this.bindingScope(destination),
      binding: destination => this.binding(destination),
      accessMode: destination => this.accessMode(destination),
      context: (...args) => this.context(...args),
      checkBinding: (...args) => this.checkBinding(...args),
      deliver: (...args) => this.deliver(...args),
      stamp: (...args) => this.stampCard(...args),
      handle: (...args) => this.handle(...args),
      bindingChanged: (destination, sessionId, cursor, priorScope) => this.captureBindingCut(destination, sessionId, cursor, priorScope),
    },drafts);
    this.newSession = new NewSessionFlow(drafts,service,port,authorize,this.sessionBinding,channelOptions);
    this.interactionCards = new FeishuInteractionCards(this.db,service,port,{
      checkBinding: (...args) => this.checkBinding(...args),
      accessMode: destination => this.accessMode(destination),
      stamp: (...args) => this.stampCard(...args),
      deliver: (...args) => this.deliver(...args),
    });
    const unregister = service.registerInputScopeValidator?.((scope,id) => this.isCurrentSteerScope(scope,id));
    if (typeof unregister === 'function') this.unregisterInputScope = unregister;
  }
  recordDeliveryDiagnostic(id:string,kind:'api_rejected'|'guard_rejected'|'unknown',code:number|null):void {try {this.db.prepare('INSERT OR REPLACE INTO channel_delivery_diagnostics VALUES (?,?,?)').run(id,kind,code);this.diagnosticFaults.delete('feishu_delivery');} catch(error) {this.diagnosticFaults.add('feishu_delivery');throw error;}}
  unconfirmedDeliveryCount():number {const row=this.db.prepare("SELECT COUNT(*) AS count FROM channel_deliveries d LEFT JOIN channel_delivery_diagnostics x ON x.delivery_id=d.delivery_id WHERE d.state='unknown' AND (x.kind IS NULL OR x.kind='unknown')").get() as {count:number};return Number(row.count);}
  invalidateHealth(component:string,reason:string):void {try {this.db.prepare("UPDATE channel_health_facts SET status='unverified',reason=? WHERE component=?").run(reason,component);} catch(error) {this.healthFaults.add(component);throw error;}}
  recordHealth(component:string,status:'healthy'|'degraded'|'unverified',reason:string|null=null):void {const now=new Date().toISOString();try {this.db.prepare("INSERT INTO channel_health_facts(component,observed_at,success_at,failure_at,failure_reason,status,reason) VALUES (?,?,?,?,?,?,?) ON CONFLICT(component) DO UPDATE SET observed_at=excluded.observed_at,success_at=COALESCE(excluded.success_at,success_at),failure_at=COALESCE(excluded.failure_at,failure_at),failure_reason=COALESCE(excluded.failure_reason,failure_reason),status=excluded.status,reason=excluded.reason").run(component,now,status==='healthy'?now:null,status==='degraded'?now:null,status==='degraded'?reason:null,status,reason);this.observedHealth.add(component);this.healthFaults.delete(component);} catch(error) {this.healthFaults.add(component);throw error;}}
  /** Persist a sanitized retry at its observed time without reverting newer current health. */
  recordRetryHealth(reason:string,observedAt:string):void {
    const value=Date.parse(observedAt);if(!Number.isFinite(value)||value<0||value>Date.now()+5000)throw new Error('invalid retry observation time');const when=new Date(value).toISOString(),component='claude_run';
    try {const prior=this.db.prepare('SELECT observed_at FROM channel_health_facts WHERE component=?').get(component) as {observed_at:string}|undefined;
      if(prior && prior.observed_at>when){this.db.prepare('UPDATE channel_health_facts SET failure_at=?,failure_reason=? WHERE component=? AND (failure_at IS NULL OR failure_at<?)').run(when,reason,component,when);return;}
      this.db.prepare("INSERT INTO channel_health_facts(component,observed_at,success_at,failure_at,failure_reason,status,reason) VALUES (?,?,NULL,?,?,'degraded',?) ON CONFLICT(component) DO UPDATE SET observed_at=excluded.observed_at,failure_at=excluded.failure_at,failure_reason=excluded.failure_reason,status='degraded',reason=excluded.reason").run(component,when,when,reason,reason);this.observedHealth.add(component);this.healthFaults.delete(component);
    } catch(error){this.healthFaults.add(component);throw error;}
  }
  healthFact(component:string):{status:'healthy'|'degraded'|'unverified';reason:string|null;lastObservedAt:string|null;lastSuccessAt:string|null;lastFailureAt:string|null;lastFailureReason:string|null} {const r=this.db.prepare('SELECT status,reason,observed_at,success_at,failure_at,failure_reason FROM channel_health_facts WHERE component=?').get(component) as {status:'healthy'|'degraded'|'unverified';reason:string|null;observed_at:string;success_at:string|null;failure_at:string|null;failure_reason:string|null}|undefined;const fault=this.healthFaults.has(component)||this.diagnosticFaults.has(component);return r?{status:fault?'degraded':this.observedHealth.has(component)?r.status:'unverified',reason:fault?'健康诊断记录失败':this.observedHealth.has(component)?r.reason:'当前进程尚未重新观测',lastObservedAt:r.observed_at,lastSuccessAt:r.success_at,lastFailureAt:r.failure_at,lastFailureReason:r.failure_reason}:{status:fault?'degraded':'unverified',reason:fault?'健康诊断记录失败':'尚无可验证观测',lastObservedAt:null,lastSuccessAt:null,lastFailureAt:null,lastFailureReason:null};}
  close(): void { this.closed = true; this.unregisterInputScope?.(); this.turnCards.close(); this.db.close(); }
  beginMigrationRollback():void { if(this.migrationLocked) throw new Error('migration lock already held'); this.db.exec('BEGIN IMMEDIATE'); this.migrationLocked=true; }
  endMigrationRollback(commit:boolean):void { if(!this.migrationLocked) throw new Error('migration lock not held'); try {this.db.exec(commit?'COMMIT':'ROLLBACK');} catch(e) {if(commit) {try {this.db.exec('ROLLBACK');} catch {}} throw e;} finally {this.migrationLocked=false;} }
  inspectMigrationBinding(id:string,destination:string):'removable'|'retained'|'absent' { if(!this.migrationLocked) throw new Error('migration lock required'); this.db.exec('SAVEPOINT migration_inspect'); try {const result=this.rollbackMigrationBinding(id); if(result==='retained' && !this.db.prepare('SELECT 1 FROM channel_bindings WHERE destination=?').get(destination)) throw new Error('migration binding missing despite receipt; manual review'); this.db.exec('ROLLBACK TO migration_inspect; RELEASE migration_inspect'); return result==='removed'?'removable':result==='absent' && this.db.prepare('SELECT 1 FROM channel_bindings WHERE destination=?').get(destination)?'retained':result;} catch(e) {this.db.exec('ROLLBACK TO migration_inspect; RELEASE migration_inspect'); throw e;} }
  private migrationBegin():void {this.db.exec(this.migrationLocked?'SAVEPOINT migration_op':'BEGIN IMMEDIATE');}
  private migrationCommit():void {this.db.exec(this.migrationLocked?'RELEASE migration_op':'COMMIT');}
  private migrationAbort():void {this.db.exec(this.migrationLocked?'ROLLBACK TO migration_op; RELEASE migration_op':'ROLLBACK');}
  /** Migration is local metadata only: no delivery, callback or provider effect. */
  importMigrationBinding(migrationId: string, record: {destination:string;sessionId:string;bindingId:string;owner:Identity}): 'inserted'|'already-imported' {
    if (![migrationId,record.destination,record.sessionId,record.bindingId,record.owner?.source,record.owner?.subject].every(v=>typeof v === 'string' && v.trim())) throw new Error('invalid migration binding');
    const digest = payloadDigest(record);
    this.migrationBegin();
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS channel_migration_receipts (migration_id TEXT PRIMARY KEY, digest TEXT NOT NULL, destination TEXT NOT NULL)');
      const old = this.db.prepare('SELECT digest FROM channel_migration_receipts WHERE migration_id=?').get(migrationId) as {digest:string}|undefined;
      if (old) {
        if (old.digest !== digest) throw new Error('migration receipt conflict');
        const current = this.db.prepare('SELECT session_id,binding_id,owner_source,owner_subject,revision FROM channel_bindings WHERE destination=?').get(record.destination) as {session_id:string;binding_id:string;owner_source:string;owner_subject:string;revision:number}|undefined;
        if (!current || current.session_id !== record.sessionId || current.binding_id !== record.bindingId || current.owner_source !== record.owner.source || current.owner_subject !== record.owner.subject || current.revision !== 0) throw new Error('migration binding changed');
        this.migrationCommit(); return 'already-imported';
      }
      if (this.db.prepare('SELECT 1 FROM channel_bindings WHERE destination=? OR binding_id=?').get(record.destination,record.bindingId)) throw new Error('migration binding conflict');
      this.db.prepare('INSERT INTO channel_bindings(destination,session_id,binding_id,owner_source,owner_subject,revision) VALUES(?,?,?,?,?,0)').run(record.destination,record.sessionId,record.bindingId,record.owner.source,record.owner.subject);
      this.captureBindingCut(record.destination, record.sessionId);
      this.db.prepare('INSERT INTO channel_migration_receipts VALUES(?,?,?)').run(migrationId,digest,record.destination);
      this.migrationCommit(); return 'inserted';
    } catch (e) { this.migrationAbort(); throw e; }
  }
  /** Conservatively retain bindings if any channel activity exists, or the binding changed. */
  rollbackMigrationBinding(migrationId: string): 'removed'|'retained'|'absent' {
    this.migrationBegin();
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS channel_migration_receipts (migration_id TEXT PRIMARY KEY, digest TEXT NOT NULL, destination TEXT NOT NULL)');
      const receipt = this.db.prepare('SELECT digest,destination FROM channel_migration_receipts WHERE migration_id=?').get(migrationId) as {digest:string;destination:string}|undefined;
      if (!receipt) { this.migrationCommit(); return 'absent'; }
      const row = this.db.prepare('SELECT destination,session_id,binding_id,owner_source,owner_subject,revision,access_mode FROM channel_bindings WHERE destination=?').get(receipt.destination) as {destination:string;session_id:string;binding_id:string;owner_source:string;owner_subject:string;revision:number;access_mode:string}|undefined;
      const record = row && {destination:row.destination,sessionId:row.session_id,bindingId:row.binding_id,owner:{source:row.owner_source,subject:row.owner_subject}};
      const tables = ['channel_inbox_scope','channel_pending_scope','channel_inbox','channel_receipts','channel_cursors','channel_deliveries','channel_interaction_cards','channel_interaction_view','channel_known_messages','channel_history_baselines','channel_preferences','channel_pending'];
      const activity = tables.some(t => !!this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
      if (!row || row.revision !== 0 || row.access_mode !== 'read_only' || !record || payloadDigest(record) !== receipt.digest || activity) { this.migrationCommit(); return 'retained'; }
      for (const table of ['channel_binding_watermarks', 'channel_turn_baseline']) {
        this.db.prepare(`DELETE FROM ${table} WHERE destination=? AND session_id=? AND binding_scope=?`)
          .run(row.destination, row.session_id, this.bindingScope(row.destination));
      }
      this.db.prepare('DELETE FROM channel_bindings WHERE destination=?').run(receipt.destination);
      this.db.prepare('DELETE FROM channel_migration_receipts WHERE migration_id=?').run(migrationId);
      this.migrationCommit(); return 'removed';
    } catch (e) { this.migrationAbort(); throw e; }
  }
  /** A copy of current binding metadata for the trusted runtime restart workflow. */
  bindingsForRestore(): Array<{destination:string;sessionId:string;accessMode:'read_only'|'interactive';owner:Identity;bindingId:string;revision:number}> {
    const rows=this.db.prepare('SELECT destination,session_id,access_mode,owner_source,owner_subject,binding_id,revision FROM channel_bindings ORDER BY destination').all() as Array<{destination:string;session_id:string;access_mode:'read_only'|'interactive';owner_source:string;owner_subject:string;binding_id:string;revision:number}>;
    return rows.map(r=>({destination:r.destination,sessionId:r.session_id,accessMode:r.access_mode,owner:{source:r.owner_source,subject:r.owner_subject},bindingId:r.binding_id,revision:r.revision}));
  }
  captureRecoveryBoundary(read: (sessionId: string) => RecoveryEvidence | undefined, startup: boolean,
    activeOperation: (id: string) => boolean, includeTaskTopics: boolean): void {
    const scopes = new Set<string>();
    const markers = this.db.prepare(`SELECT object_key FROM channel_notice_markers
      WHERE destination=? AND session_id=? AND binding_scope=? AND category='recovery_hosted_turn'`);
    const insert = this.db.prepare("INSERT OR IGNORE INTO channel_notice_markers VALUES (?,?,?,'recovery_hosted_turn',?)");
    const bindings = this.bindingsForRestore().map(b => ({ ...b, scope: this.bindingScope(b.destination) }));
    if (includeTaskTopics) {
      const targets = this.db.prepare("SELECT * FROM task_targets_v1 WHERE task_id=? AND state='active'");
      for (const b of this.db.prepare("SELECT * FROM task_bindings_v1 WHERE state='active'").all() as unknown as TaskBindingRow[]) {
        for (const t of targets.all(b.task_id) as unknown as TaskTargetRow[]) bindings.push({
          destination: b.destination, sessionId: t.session_id, scope: targetBindingScope(b, t),
          owner: { source: b.owner_source, subject: b.owner_subject }, accessMode: t.access_mode,
          bindingId: t.target_id, revision: t.target_generation,
        });
      }
    }
    for (const { destination, sessionId, owner, scope } of bindings) {
      const evidence = read(sessionId);
      if (!evidence) continue;
      const key = [destination, sessionId, scope] as const;
      // Retain the exact hosted turn across crashes between Core's commit and the Feishu receipt.
      const hostedTurns = new Map(markers.all(...key).map(row => JSON.parse(String(row.object_key)) as [string, string]));
      if (evidence.instance) {
        for (const turn of evidence.activeTurns) {
          insert.run(...key, JSON.stringify([turn, evidence.instance]));
          hostedTurns.set(turn, evidence.instance);
        }
      }
      const previous = this.recoveryBoundary(destination, sessionId, scope);
      const operations = previous?.operations ?? new Set<string>();
      for (const pending of evidence.pendingInputs) {
        if (pending.scope.destination === destination && pending.scope.bindingScope === scope && pending.scope.ownerSource === owner.source &&
            pending.scope.ownerSubject === owner.subject) operations.add(pending.operationId);
      }
      // A reconnect must preserve live work already admitted by this process, even if its cursor is behind.
      this.setRecoveryBoundary(destination, { ...evidence, sessionId, scope, hostedTurns,
        sequence: previous?.sequence ?? evidence.sequence, operations,
        interactions: previous?.interactions ?? new Set() });
      scopes.add(JSON.stringify(key));
    }
    this.sessionBinding.captureRecoveryBoundary((destination, id, scope) => scopes.has(JSON.stringify([destination, id, scope])), startup, activeOperation);
    if (startup) this.startupDeliveryChecks = new Set(this.pendingDeliveries().map(row => row.deliveryId));
  }

  recoveryBoundary(destination: string, sessionId: string, scope: string): RecoveryBoundary | undefined {
    const boundary = this.recoveryBoundaries.get(destination)?.get(scope);
    return boundary?.sessionId === sessionId ? boundary : undefined;
  }

  private setRecoveryBoundary(destination: string, boundary: RecoveryBoundary): void {
    const scopes = this.recoveryBoundaries.get(destination) ?? new Map<string, RecoveryBoundary>();
    scopes.set(boundary.scope, boundary);
    this.recoveryBoundaries.set(destination, scopes);
  }

  private async checkProjection(key: [string, string, string], boundary: RecoveryBoundary | undefined): Promise<void> {
    await this.checkBinding(...key);
    if (this.recoveryBoundary(...key) !== boundary) throw new BindingExpired('recovery boundary changed');
  }
  recordRestartResumeCandidate(sessionId: string, destination: string, owner: Identity, interruptedAt = Date.now(), evidence: import('./hosted-restore.js').RestartResumeIdentity = {}): void {
    this.db.prepare(`INSERT INTO channel_restart_resume_queue
      (session_id,destination,owner_source,owner_subject,interrupted_at,turn_id,instance_id,connection_generation,binding_scope,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      destination=excluded.destination,owner_source=excluded.owner_source,owner_subject=excluded.owner_subject,
      interrupted_at=excluded.interrupted_at,turn_id=excluded.turn_id,instance_id=excluded.instance_id,
      connection_generation=excluded.connection_generation,binding_scope=excluded.binding_scope,reason=excluded.reason
      WHERE excluded.reason IS NULL OR excluded.reason='restart_interrupted'`)
      .run(sessionId, destination, owner.source, owner.subject, interruptedAt, evidence.turnId ?? null,
        evidence.instanceId ?? null, evidence.connectionGeneration ?? null, evidence.bindingScope ?? null, evidence.reason ?? null);
  }
  peekRestartResumeCandidate(sessionId: string, maxAgeMs = 10 * 60_000, now = Date.now()): ({ destination: string; owner: Identity; interruptedAt: number } & import('./hosted-restore.js').RestartResumeIdentity) | null {
    const row = this.db.prepare('SELECT * FROM channel_restart_resume_queue WHERE session_id=?')
      .get(sessionId) as { destination: string; owner_source: string; owner_subject: string; interrupted_at: number;
        turn_id: string | null; instance_id: string | null; connection_generation: number | null; binding_scope: string | null;
        reason: 'restart_interrupted' | 'unknown' | null } | undefined;
    if (!row) return null;
    const age = now - Number(row.interrupted_at);
    if (!Number.isFinite(age) || age < -60_000 || age > maxAgeMs) {
      this.db.prepare('DELETE FROM channel_restart_resume_queue WHERE session_id=?').run(sessionId);
      return null;
    }
    return {
      destination: row.destination,
      owner: { source: row.owner_source, subject: row.owner_subject },
      interruptedAt: Number(row.interrupted_at),
      ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
      ...(row.instance_id !== null ? { instanceId: row.instance_id } : {}),
      ...(row.connection_generation !== null ? { connectionGeneration: row.connection_generation } : {}),
      ...(row.binding_scope !== null ? { bindingScope: row.binding_scope } : {}),
      ...(row.reason !== null ? { reason: row.reason } : {}),
    };
  }
  consumeRestartResumeCandidate(sessionId: string): void {
    this.db.prepare('DELETE FROM channel_restart_resume_queue WHERE session_id=?').run(sessionId);
  }
  takeRestartResumeCandidate(sessionId: string, maxAgeMs = 10 * 60_000, now = Date.now()): { destination: string; owner: Identity; interruptedAt: number } | null {
    const candidate = this.peekRestartResumeCandidate(sessionId, maxAgeMs, now);
    if (candidate) this.consumeRestartResumeCandidate(sessionId);
    return candidate;
  }
  pruneExpiredRestartResumeCandidates(maxAgeMs = 10 * 60_000, now = Date.now()): void {
    this.db.prepare('DELETE FROM channel_restart_resume_queue WHERE interrupted_at < ?').run(now - maxAgeMs);
  }
  async isRestoreBindingAuthorized(binding:ReturnType<FeishuChannel['bindingsForRestore']>[number]):Promise<boolean> {
    const current=this.bindingsForRestore().find(b=>b.destination===binding.destination);
    return !!current && current.accessMode==='interactive' && payloadDigest(current)===payloadDigest(binding) && await this.authorize(current.owner,current.destination,current.sessionId);
  }
  boundDestinations(): string[] { return (this.db.prepare('SELECT destination FROM channel_bindings ORDER BY destination').all() as Array<{destination:string}>).map(x=>x.destination); }
  minBoundEventCursorBySession(): Map<string, number> {
    const rows = this.db.prepare(`SELECT b.session_id,b.binding_id,b.revision,b.access_mode,c.cursor,c.binding_scope
      FROM channel_bindings b LEFT JOIN channel_cursors c
        ON c.destination=b.destination AND c.session_id=b.session_id`).all() as Array<{
      session_id:string; binding_id:string; revision:number; access_mode:string; cursor:string|null; binding_scope:string|null;
    }>;
    const minimum = new Map<string, number>();
    for (const { cursor, binding_scope, ...binding } of rows) {
      const id = binding.session_id;
      const sequence = eventSequence(id, binding_scope === JSON.stringify(binding) ? cursor ?? undefined : undefined);
      minimum.set(id, Math.min(minimum.get(id) ?? sequence, sequence));
    }
    return minimum;
  }
  listInteractionCards(): Array<{destination:string;sessionId:string;interactionId:string;revision:number;messageId:string}> {
    return this.db.prepare('SELECT destination,session_id AS sessionId,interaction_id AS interactionId,revision,message_id AS messageId FROM channel_interaction_cards').all() as Array<{destination:string;sessionId:string;interactionId:string;revision:number;messageId:string}>;
  }
  destinationsForSession(sessionId: string): string[] {
    if (this.closed) return [];
    return (this.db.prepare('SELECT destination FROM channel_bindings WHERE session_id=? ORDER BY destination')
      .all(sessionId) as Array<{destination:string}>).map(row=>row.destination);
  }
  advanceOperation(operationId: string): Promise<Operation | null> {
    return this.sessionBinding.advanceOperation(operationId);
  }
  async advanceCompleted(onDerived?: (operation: Operation) => void, skip?: (operationId: string) => boolean): Promise<void> {
    for (const id of this.startupDeliveryChecks ?? []) {
      if (!this.db.prepare('SELECT 1 FROM channel_deliveries WHERE delivery_id=?').get(id)) {
        this.startupDeliveryChecks?.delete(id);
        continue;
      }
      if (await this.reconcileDelivery(id) !== 'unknown') this.startupDeliveryChecks?.delete(id);
    }
    return this.sessionBinding.advanceCompleted(onDerived,skip);
  }
  pendingOperations(destination: string): Array<{operationId:string;kind:string;state:string}> { return this.db.prepare("SELECT operation_id AS operationId,kind,state FROM channel_pending WHERE destination=? AND state='pending'").all(destination) as Array<{operationId:string;kind:string;state:string}>; }
  pendingDeliveries(): Array<{deliveryId: string; state: string}> {
    return this.db.prepare("SELECT delivery_id AS deliveryId,state FROM channel_deliveries WHERE state='unknown'").all() as Array<{deliveryId:string;state:string}>;
  }
  async reconcileDelivery(deliveryId: string): Promise<'sent' | 'not_sent' | 'unknown'> {
    const row = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(deliveryId) as {state:string} | undefined;
    if (!row) throw new Error('unknown delivery');
    if (row.state === 'sent') return 'sent';
    if (row.state === 'expired' || row.state === 'rejected') return 'not_sent';
    const state = await this.port.lookupDelivery?.(deliveryId) ?? 'unknown';
    if (state === 'sent') this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(deliveryId);
    return state;
  }
  private async checkBinding(destination: string, sessionId: string, scope?:string): Promise<void> {
    if (this.closed) throw new BindingExpired('channel closed');
    if(scope!==undefined && scope!==this.bindingScope(destination)) throw new BindingExpired('binding changed');
    const b = this.db.prepare('SELECT session_id,owner_source,owner_subject FROM channel_bindings WHERE destination=?').get(destination) as {session_id:string;owner_source:string;owner_subject:string} | undefined;
    if (!b || b.session_id !== sessionId || !await this.authorize({source:b.owner_source,subject:b.owner_subject},destination,sessionId)) throw new ReadAuthorizationRevoked('binding unauthorized or changed');
    if (this.closed || this.binding(destination) !== sessionId || (scope!==undefined && scope!==this.bindingScope(destination))) throw new BindingExpired('binding changed');
  }
  private bindingScope(destination: string): string { const row = this.db.prepare('SELECT session_id,binding_id,revision,access_mode FROM channel_bindings WHERE destination=?').get(destination); return JSON.stringify(row ?? null); }
  private actionScope(action: ChannelAction, destination: string): string { return ['list','health','quota','agy_status','pending','pending_open','create','attach'].includes(action.action) ? 'global' : this.bindingScope(destination); }
  /** A successful initial history read is baselined once per binding epoch. */
  async isReadonlyBaselineAuthorized(destination:string,sessionId:string):Promise<boolean> {const scope=this.bindingScope(destination);try {await this.checkBinding(destination,sessionId,scope);return this.accessMode(destination)==='read_only' && scope===this.bindingScope(destination);} catch {return false;}}
  readonlyHydrated(destination:string, sessionId:string):boolean { const scope=this.bindingScope(destination);return !!this.db.prepare('SELECT 1 FROM channel_history_baselines WHERE destination=? AND session_id=? AND binding_scope=?').get(destination,sessionId,scope); }
  markAutoPrivateTitle(native:Session['native']):void {this.db.prepare('INSERT OR IGNORE INTO channel_auto_private_titles VALUES (?)').run(payloadDigest(native));}
  isAutoPrivateTitle(native:Session['native']):boolean {return !!this.db.prepare('SELECT 1 FROM channel_auto_private_titles WHERE native_key=?').get(payloadDigest(native));}
  markAutoUncertain(destination:string,native:Session['native']):void {this.db.prepare('INSERT OR IGNORE INTO channel_auto_uncertain VALUES (?,?)').run(destination,payloadDigest(native));}
  isAutoUncertain(destination:string,native:Session['native']):boolean {return !!this.db.prepare('SELECT 1 FROM channel_auto_uncertain WHERE destination=? AND native_key=?').get(destination,payloadDigest(native));}
  configureAutoScopeWatermarks(destination:string|null,source:string,roots:string[],nowSeconds:number,provider:Provider='codex'):Array<{root:string;watermark:number}> {
    if(!Number.isSafeInteger(nowSeconds) || nowSeconds<0 || !source || roots.some(root=>!isAbsolute(root))) throw new Error('invalid auto scope');
    const inside=(child:string,root:string)=>{const rel=relative(root,child);return rel==='' || (!isAbsolute(rel) && rel!=='..' && !rel.startsWith(`..${sep}`));};
    const table=provider==='codex'?'channel_auto_scope_watermarks':provider==='agy'?'channel_auto_agy_scope_watermarks':'channel_auto_claude_scope_watermarks';
    this.db.exec('BEGIN IMMEDIATE');try {
      if(!destination){this.db.prepare(`DELETE FROM ${table}`).run();this.db.exec('COMMIT');return [];}
      const previous=this.db.prepare(`SELECT root,watermark FROM ${table} WHERE destination=? AND source=?`).all(destination,source) as Array<{root:string;watermark:number}>;
      const retained=new Map<string,number>();
      const put=(root:string,watermark:number)=>retained.set(root,Math.min(retained.get(root) ?? watermark,watermark));
      for(const old of previous) for(const root of roots) {if(inside(old.root,root)) put(old.root,old.watermark);else if(inside(root,old.root)) put(root,old.watermark);}
      for(const root of roots) put(root,nowSeconds);
      this.db.prepare(`DELETE FROM ${table}`).run();
      const insert=this.db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?)`);
      for(const [root,watermark] of retained) insert.run(destination,source,root,watermark);
      this.db.exec('COMMIT');return [...retained].map(([root,watermark])=>({root,watermark}));
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  configureAutoWatermark(destination:string|null,nowSeconds:number):number|null {if(!Number.isSafeInteger(nowSeconds) || nowSeconds<0) throw new Error('invalid watermark');this.db.exec('BEGIN IMMEDIATE');try {if(!destination){this.db.prepare('UPDATE channel_auto_watermarks SET enabled=0').run();this.db.exec('COMMIT');return null;}this.db.prepare('UPDATE channel_auto_watermarks SET enabled=0 WHERE destination<>?').run(destination);const row=this.db.prepare('SELECT enabled,watermark FROM channel_auto_watermarks WHERE destination=?').get(destination) as {enabled:number;watermark:number}|undefined;const watermark=row?.enabled ? row.watermark : nowSeconds;this.db.prepare('INSERT INTO channel_auto_watermarks VALUES (?,1,?) ON CONFLICT(destination) DO UPDATE SET enabled=1,watermark=excluded.watermark').run(destination,watermark);this.db.exec('COMMIT');return watermark;}catch(error){this.db.exec('ROLLBACK');throw error;}}
  private captureBindingCut(destination: string, sessionId: string, fallback?: string, priorScope?: string): void {
    const scope = this.bindingScope(destination);
    const staged = this.db.prepare('SELECT event_id,snapshot FROM channel_auto_baselines WHERE destination=? AND session_id=? AND binding_scope=?')
      .get(destination, sessionId, scope);
    const max = this.service.eventWatermark?.(sessionId);
    const boundaries = this.recoveryBoundaries.get(destination);
    const previous = [...boundaries?.values() ?? []].find(boundary => boundary.sessionId === sessionId);
    if (previous && !boundaries?.has(scope) && max !== undefined) {
      this.setRecoveryBoundary(destination, { ...previous, scope, sequence: max,
        hostedTurns: new Map(), operations: new Set(), interactions: new Set() });
    }
    const baseline = staged ? JSON.parse(String(staged.snapshot)) as { cursor: string; provenIds?: string[]; replayIds?: string[] } : undefined;
    const priorKey = [destination, sessionId, priorScope ?? ''] as const;
    const prior = priorScope && max !== undefined ? parseCursorSeqStrict(this.db.prepare(
      'SELECT cursor FROM channel_cursors WHERE destination=? AND session_id=? AND binding_scope=?'
    ).get(...priorKey)?.cursor as string | undefined, sessionId, max) : undefined;
    const cursor = baseline?.cursor ?? (prior?.ok ? encodeCursor(sessionId, prior.seq) : fallback);
    const cut = parseCursorSeqStrict(cursor, sessionId, max ?? Number.MAX_SAFE_INTEGER);
    const seq = cut.ok ? cut.seq : priorScope ? this.db.prepare(
      'SELECT start_event_seq FROM channel_binding_watermarks WHERE destination=? AND session_id=? AND binding_scope=?'
    ).get(...priorKey)?.start_event_seq as number | undefined : cursor === undefined ? max : undefined;
    if (seq !== undefined) {
      const key: [string, string, string] = [destination, sessionId, scope];
      this.insertBindingCut(key, seq);
      if (staged && baseline?.provenIds?.length) this.db.prepare(`UPDATE channel_binding_watermarks SET auto_mirror_request_id=?,auto_mirror_proven_ids=?
        WHERE destination=? AND session_id=? AND binding_scope=? AND auto_mirror_request_id IS NULL`)
        .run(String(staged.event_id), JSON.stringify(baseline.provenIds), ...key);
      if (baseline?.replayIds) this.recordReplay(key, seq, baseline.replayIds);
      this.turnCards.baseline(key, encodeCursor(sessionId, seq));
    }
    this.turnCards.discardOtherScopes(destination, scope);
  }

  private insertBindingCut(key: [string, string, string], seq: number): void {
    this.db.prepare(`INSERT OR IGNORE INTO channel_binding_watermarks
      (destination,session_id,binding_scope,start_event_seq,updated_at) VALUES (?,?,?,?,?)`)
      .run(...key, seq, new Date().toISOString());
  }

  async prepareAutoBaseline(eventId: string, sessionId: string, options: {
    snapshot?: { cursor: string; value: SessionSnapshot }; provenNewIds?: readonly string[] | undefined; replayHistory?: boolean;
  } = {}): Promise<void> {
    if (this.db.prepare('SELECT 1 FROM channel_auto_baselines WHERE event_id=?').get(eventId)) return;
    const snapshot = options.snapshot ?? await this.service.getSnapshot(sessionId);
    const proven = new Set(options.provenNewIds);
    const baseline = { cursor: snapshot.cursor, messages: snapshot.value.messages.filter(m => !proven.has(m.messageId))
      .map(({ messageId, revision }) => ({ messageId, revision })), provenIds: [...proven],
      replayIds: options.replayHistory ? snapshot.value.messages.map(m => m.messageId) : undefined };
    this.db.prepare('INSERT OR IGNORE INTO channel_auto_baselines(event_id,session_id,snapshot) VALUES (?,?,?)')
      .run(eventId, sessionId, JSON.stringify(baseline));
  }
  private autoBaselineOffset=0;
  hasPendingAutoBaseline(destination:string,sessionId:string):boolean {return !!this.db.prepare('SELECT 1 FROM channel_auto_baselines WHERE destination=? AND session_id=? AND binding_scope=?').get(destination,sessionId,this.bindingScope(destination));}
  async applyPendingAutoBaselines():Promise<void> {
    let rows=this.db.prepare('SELECT rowid AS row_id,event_id FROM channel_auto_baselines WHERE destination IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 32').all(this.autoBaselineOffset) as Array<{row_id:number;event_id:string}>;
    if(!rows.length && this.autoBaselineOffset) {this.autoBaselineOffset=0;rows=this.db.prepare('SELECT rowid AS row_id,event_id FROM channel_auto_baselines WHERE destination IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 32').all(0) as Array<{row_id:number;event_id:string}>;}
    if(rows.length) this.autoBaselineOffset=rows[rows.length-1]!.row_id; let failed=false;
    for(const row of rows) try {await this.applyAutoBaseline(row.event_id);} catch {failed=true;}
    if(failed) throw new Error('auto baseline unavailable');
  }
  async applyAutoBaseline(eventId:string):Promise<void> {
    const row=this.db.prepare('SELECT session_id,snapshot,destination,binding_scope FROM channel_auto_baselines WHERE event_id=?').get(eventId) as {session_id:string;snapshot:string;destination:string|null;binding_scope:string|null}|undefined;
    if(!row?.destination || !row.binding_scope) return;
    if(row.binding_scope!==this.bindingScope(row.destination)) {this.db.prepare('DELETE FROM channel_auto_baselines WHERE event_id=?').run(eventId);return;}
    const key: [string, string, string] = [row.destination, row.session_id, row.binding_scope];
    await this.baselineReadonlyHistory(row.destination, row.session_id, JSON.parse(row.snapshot));
    await this.checkBinding(...key);
    this.captureBindingCut(row.destination, row.session_id);
    this.db.prepare('DELETE FROM channel_auto_baselines WHERE event_id=?').run(eventId);
  }

  private recordReplay(key: [string, string, string], cutoff: number, ids: string[]): void {
    this.db.prepare(`UPDATE channel_binding_watermarks SET replay_request_id=?,replay_cutoff_seq=?,replay_ids=?,replay_completed=0
      WHERE destination=? AND session_id=? AND binding_scope=? AND replay_request_id IS NULL`)
      .run(`ro-replay:${key[1]}`, cutoff, JSON.stringify(ids), ...key);
  }

  async replayReadonlyHistoryOnce(sessionId: string): Promise<boolean> {
    const destination = this.db.prepare("SELECT destination FROM channel_bindings WHERE session_id=? AND access_mode='read_only' LIMIT 1").get(sessionId)?.destination;
    if (typeof destination !== 'string') return false;
    const key: [string, string, string] = [destination, sessionId, this.bindingScope(destination)];
    await this.checkBinding(...key);
    const snapshot = await this.service.getSnapshot(sessionId);
    await this.checkBinding(...key);
    const cut = parseCursorSeqStrict(snapshot.cursor, sessionId, this.service.eventWatermark?.(sessionId) ?? Number.MAX_SAFE_INTEGER);
    if (!cut.ok) throw new Error('invalid history replay cut');
    const marker = this.db.prepare('SELECT replay_completed FROM channel_binding_watermarks WHERE destination=? AND session_id=? AND binding_scope=?');
    if (marker.get(...key)?.replay_completed === 1) return true;
    if (!marker.get(...key)) { await this.sync(destination); await this.checkBinding(...key); }
    if (!marker.get(...key)) throw new Error('history replay requires a valid binding watermark');
    this.recordReplay(key, cut.seq, snapshot.value.messages.map(m => m.messageId));
    await this.topicSyncs.get(destination);
    await this.sync(destination);
    return marker.get(...key)?.replay_completed === 1;
  }
  async baselineReadonlyHistory(destination:string,sessionId:string,prepared?:{cursor:string;messages:Array<{messageId:string;revision:number}>}):Promise<void> {
    const scope = this.bindingScope(destination);
    await this.checkBinding(destination, sessionId, scope);
    if (this.readonlyHydrated(destination, sessionId)) return;
    const snapshot=prepared ?? await this.service.getSnapshot(sessionId).then(s=>{
      const start = this.db.prepare('SELECT start_event_seq FROM channel_binding_watermarks WHERE destination=? AND session_id=? AND binding_scope=?')
        .get(destination, sessionId, scope)?.start_event_seq as number | undefined;
      return { cursor: start === undefined ? s.cursor : encodeCursor(sessionId, start), messages: s.value.messages.filter(m =>
        !evaluateMessageDelivery(m, s.value.messageDeliveryMeta?.[m.messageId], { startEventSeq: start ?? Infinity })) };
    });
    await this.checkBinding(destination, sessionId, scope);
    if (!snapshot) throw new Error('history snapshot unavailable');
    if (this.accessMode(destination) !== 'read_only') {
      const session = await this.service.getSession(sessionId);
      if (session.status !== 'read_only' || session.control.input === 'available') throw new Error('session is no longer read-only');
      await this.checkBinding(destination, sessionId, scope);
    }
    this.db.exec('BEGIN IMMEDIATE'); try {if(scope!==this.bindingScope(destination)) throw new Error('binding changed'); const put=this.db.prepare('INSERT INTO channel_known_messages(destination,session_id,message_id,revision) VALUES (?,?,?,?) ON CONFLICT(destination,session_id,message_id) DO UPDATE SET revision=MAX(revision,excluded.revision)'); if(!this.service.eventWatermark) for(const m of snapshot.messages) put.run(destination,sessionId,m.messageId,m.revision); this.turnCards.baseline([destination,sessionId,scope],snapshot.cursor,snapshot.messages); this.db.prepare('INSERT INTO channel_cursors(destination,session_id,cursor,binding_scope) VALUES (?,?,?,?) ON CONFLICT(destination) DO UPDATE SET session_id=excluded.session_id,cursor=excluded.cursor,binding_scope=excluded.binding_scope WHERE channel_cursors.session_id<>excluded.session_id OR channel_cursors.binding_scope<>excluded.binding_scope').run(destination,sessionId,snapshot.cursor,scope); this.db.prepare('INSERT OR IGNORE INTO channel_history_baselines VALUES (?,?,?)').run(destination,sessionId,scope);this.db.exec('COMMIT');} catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  private binding(destination: string): string | null { return (this.db.prepare('SELECT session_id FROM channel_bindings WHERE destination=?').get(destination) as {session_id: string} | undefined)?.session_id ?? null; }
  private isCurrentOwnedScope(scope:{destination:string;bindingScope:string;ownerSource:string;ownerSubject:string},sessionId:string):boolean {const owner=this.db.prepare('SELECT owner_source,owner_subject FROM channel_bindings WHERE destination=?').get(scope.destination) as {owner_source:string;owner_subject:string}|undefined;return owner?.owner_source===scope.ownerSource && owner.owner_subject===scope.ownerSubject && this.binding(scope.destination)===sessionId && this.bindingScope(scope.destination)===scope.bindingScope;}
  isCurrentSteerScope(scope:{destination:string;bindingScope:string;ownerSource:string;ownerSubject:string},sessionId:string):boolean {return this.isCurrentOwnedScope(scope,sessionId) && this.accessMode(scope.destination)==='interactive';}
  public accessMode(destination:string): 'read_only'|'interactive' { const row=this.db.prepare('SELECT access_mode FROM channel_bindings WHERE destination=?').get(destination) as {access_mode:string}|undefined; return row?.access_mode === 'interactive' ? 'interactive' : 'read_only'; }
  private context(e: TrustedEnvelope, targetId: string, expectedRevision: number, controlGeneration: number): WriteContext {
    const id = createHash('sha256').update(JSON.stringify([e.destination, e.eventId])).digest('hex');
    return { operationId: `feishu:${id}`, idempotencyKey: `feishu:${id}`, targetId, expectedRevision, controlGeneration, identity: e.identity };
  }
  private stampCard(destination:string, card:ChannelCard): ChannelCard {
    const row=this.db.prepare('SELECT binding_id FROM channel_bindings WHERE destination=?').get(destination) as {binding_id:string} | undefined;
    if (!row) return card;
    const stampAction = <T extends ChannelCard['actions'][number]>(action: T): T =>
      ['list','new_help','agy_status','usage_report'].includes(String(action.value.action)) || action.url
        ? action
        : { ...action, value: { ...action.value, bindingId: row.binding_id } };
    return {
      ...card,
      actions: card.actions.map(stampAction),
      ...(card.sections ? {
        sections: card.sections.map(sec => sec.actions ? { ...sec, actions: sec.actions.map(stampAction) } : sec),
      } : {}),
    };
  }
  private async deliver(destination: string, card: ChannelCard, id: string, guard?:()=>Promise<void>): Promise<string | void> {
    await guard?.();
    // A failed or interrupted delivery has unknown outcome; do not silently resend.
    const inserted = this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?, 'unknown')").run(id);
    if (!inserted.changes) return;
    const messageId = await this.port.send(destination, this.stampCard(destination,card), id,guard);
    await guard?.();
    this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(id);
    return messageId;
  }
  private async deliverOrUpdate(e:TrustedEnvelope, card:ChannelCard, suffix:string, guard:()=>Promise<void>, fallback = true) {
    const id=`${e.eventId}:${suffix}`;
    if (e.cardMessageId) {
      const updated = await patchOperationCard(this.db,this.port,e,e.cardMessageId,this.stampCard(e.destination,card),`${id}:update`,guard);
      if (updated || !fallback) return;
    }
    return this.deliver(e.destination,card,id,guard);
  }
  private async checkManager(e: TrustedEnvelope, action: ChannelAction): Promise<void> {
    if (!['bind','unbind','archive','control','settings','notifications','notice_settings','create','attach','upgrade','finish'].includes(action.action)) return;
    if (action.action === 'finish') { const pending = this.db.prepare('SELECT kind FROM channel_pending WHERE operation_id=? AND destination=?').get(action.operationId,e.destination) as {kind:string} | undefined; if (pending?.kind === 'artifact') return; }
    if (!await this.canManageBinding(e)) throw new BindingManagementDenied('binding management unauthorized');
  }
  private async canManageBinding(e: TrustedEnvelope): Promise<boolean> {
    const row = this.db.prepare('SELECT session_id,owner_source,owner_subject FROM channel_bindings WHERE destination=?').get(e.destination) as {session_id:string;owner_source:string;owner_subject:string} | undefined;
    return !row || (row.owner_source === e.identity.source && row.owner_subject === e.identity.subject) ||
      !!await this.authorizeBindingAdmin?.(e.identity,e.destination,row.session_id);
  }
  /** Capture a binding on the authenticated transport before deferred resource download. */
  async captureBindingScope(e:TrustedEnvelope):Promise<string> {
    const scope=this.bindingScope(e.destination); const session=this.binding(e.destination);
    if (!session || !await this.authorize(e.identity,e.destination,session)) throw new Error('unauthorized or unbound');
    if (this.accessMode(e.destination) !== 'interactive') throw new Error('read-only binding');
    if (scope!==this.bindingScope(e.destination)) throw new Error('binding changed');
    return scope;
  }
  /** Persist verified input before returning; no core operation or outbound send occurs here. */
  async intake(e: TrustedEnvelope, a: ChannelAction, expectedScope?:string): Promise<{eventId:string;state:string}> {
    if (!e.eventId || !e.destination || !e.identity?.subject || !e.identity.source) throw new Error('invalid trusted envelope');
    const capturedScope = this.actionScope(a,e.destination);
    if (expectedScope !== undefined && (!['attachment','resource_rejected'].includes(a.action) || capturedScope !== expectedScope)) throw new BindingExpired('binding changed');
    if (a.bindingId) { const row = this.db.prepare('SELECT binding_id FROM channel_bindings WHERE destination=?').get(e.destination) as {binding_id:string} | undefined; if (row?.binding_id !== a.bindingId && !this.sessionBinding.permitsCompletedUpgrade(e,a,{bindingId:a.bindingId})) throw new Error('binding changed'); }
    const bound = this.binding(e.destination);
    // Capture at ingress, before any asynchronous authorization or queue wait can
    // allow the current turn to change. The core performs its own authorization.
    const steerCapture=a.action==='input' && a.mode==='steer' && bound && this.service.captureSteer ? this.service.captureSteer(e.identity,bound).then(value=>({value}),error=>({error})) : null;
    if (e.eventId.startsWith('card:') && a.action === 'bind' && bound && !a.bindingId) throw new Error('binding changed');
    const target = a.action === 'bind' ? a.sessionId : bound;
    if (!await this.authorize(e.identity,e.destination,target)) throw new Error('unauthorized');
    await this.checkManager(e,a);
    if (bound && e.cardMessageId && a.action === 'answer' && a.answer.kind === 'approval' &&
        await isResolvedApproval(this.service,bound,a.interactionId) && this.actionScope(a,e.destination) === capturedScope) {
      throw contractError('interaction_expired','approval already resolved');
    }
    const steer = a.action === 'input' && a.mode === 'steer';
    const steerReplay = steer ? this.db.prepare('SELECT digest,state FROM channel_steer_inbox_v1 WHERE event_id=?')
      .get(e.eventId) as {digest:string;state:string}|undefined : undefined;
    if (steer && (steerReplay || (bound && !this.db.prepare('SELECT 1 FROM channel_inbox WHERE event_id=?').get(e.eventId)))) {
      const action=JSON.stringify(a),envelope=JSON.stringify(e),digest=payloadDigest({destination:e.destination,identity:e.identity,action:JSON.parse(action)});
      if(steerReplay){if(steerReplay.digest!==digest)throw Error('idempotency conflict');return {eventId:e.eventId,state:steerReplay.state};}
      if (!bound) throw new BindingExpired('steer binding changed');
      let capture:{turnId:string;connectionGeneration:number;controlGeneration:number}|undefined, rejection:string|null=null;
      if(this.accessMode(e.destination)!=='interactive' || !steerCapture)rejection='unsupported';else {const captured=await steerCapture; if('error' in captured) {const error=captured.error,detail=error && typeof error==='object' && 'detail' in error ? (error as {detail?:{code?:string}}).detail:undefined;if(!detail?.code || !['busy','unsupported','control_conflict','temporarily_unavailable','unauthorized'].includes(detail.code))throw error;rejection=detail.code;} else capture=captured.value;}
      this.db.exec('BEGIN IMMEDIATE');try {
        if(this.db.prepare('SELECT 1 FROM channel_inbox WHERE event_id=? UNION ALL SELECT 1 FROM channel_candidate_inbox_v1 WHERE event_id=?').get(e.eventId,e.eventId))throw Error('idempotency conflict');
        const old=this.db.prepare('SELECT digest,state FROM channel_steer_inbox_v1 WHERE event_id=?').get(e.eventId) as {digest:string;state:string}|undefined;
        if(old){if(old.digest!==digest)throw Error('idempotency conflict');this.db.exec('COMMIT');return {eventId:e.eventId,state:old.state};}
        if(!this.isCurrentOwnedScope({destination:e.destination,bindingScope:capturedScope,ownerSource:e.identity.source,ownerSubject:e.identity.subject},bound))throw Error('binding changed');
        this.db.prepare("INSERT INTO channel_steer_inbox_v1 VALUES(?,?,?,?,?,?,?,?,?,'received',?)").run(e.eventId,envelope,action,capturedScope,bound,capture?.turnId ?? '',capture?.connectionGeneration ?? 0,capture?.controlGeneration ?? 0,digest,rejection?JSON.stringify({status:'rejected',reason:rejection}):null);
        this.db.exec('COMMIT');return {eventId:e.eventId,state:'received'};
      } catch(error){this.db.exec('ROLLBACK');throw error;}
    }
    if(a.action==='inspect_unknown'){const action=JSON.stringify(a),envelope=JSON.stringify(e),digest=payloadDigest({destination:e.destination,identity:e.identity,action:JSON.parse(action)});this.db.exec('BEGIN IMMEDIATE');try{if(this.db.prepare('SELECT 1 FROM channel_inbox WHERE event_id=? UNION ALL SELECT 1 FROM channel_steer_inbox_v1 WHERE event_id=?').get(e.eventId,e.eventId))throw Error('idempotency conflict');const old=this.db.prepare('SELECT digest,state FROM channel_candidate_inbox_v1 WHERE event_id=?').get(e.eventId) as {digest:string;state:string}|undefined;if(old){if(old.digest!==digest)throw Error('idempotency conflict');this.db.exec('COMMIT');return {eventId:e.eventId,state:old.state};}if(this.actionScope(a,e.destination)!==capturedScope)throw Error('binding changed');this.db.prepare("INSERT INTO channel_candidate_inbox_v1 VALUES (?,?,?,?,?,'received',NULL)").run(e.eventId,envelope,action,capturedScope,digest);this.db.exec('COMMIT');return {eventId:e.eventId,state:'received'};}catch(error){this.db.exec('ROLLBACK');throw error;}}
    const serializedAction = JSON.stringify(
      a.action === 'attachment'
        ? a.mediaType === 'application/pdf' && a.localPath
          ? { ...a, content: [], size: a.size ?? a.content.byteLength }
          : { ...a, content: Array.from(a.content) }
        : a,
    );
    const digest = payloadDigest({destination:e.destination,identity:e.identity,action:JSON.parse(serializedAction)});
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT digest,state FROM channel_receipts WHERE event_id=?').get(e.eventId) as {digest:string;state:string} | undefined;
      if(this.db.prepare('SELECT 1 FROM channel_candidate_inbox_v1 WHERE event_id=? UNION ALL SELECT 1 FROM channel_steer_inbox_v1 WHERE event_id=?').get(e.eventId,e.eventId))throw Error('idempotency conflict');
      if (old) { if (old.digest !== digest) throw new Error('idempotency conflict'); this.db.exec('COMMIT'); return {eventId:e.eventId,state:old.state}; }
      this.db.prepare("INSERT INTO channel_receipts VALUES (?,?,'received',NULL)").run(e.eventId,digest);
      if (this.actionScope(a,e.destination) !== capturedScope) throw new Error('binding changed during intake');
      this.db.prepare("INSERT INTO channel_inbox VALUES (?,?,?,'received')").run(e.eventId,JSON.stringify(e),serializedAction);
      this.db.prepare('INSERT INTO channel_inbox_scope VALUES (?,?)').run(e.eventId,capturedScope);
      this.db.exec('COMMIT'); if(e.eventId.startsWith('card:')) {try {this.recordHealth('feishu_callback','healthy');} catch {}} return {eventId:e.eventId,state:'received'};
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  unknownInbox(): string[] { return [...(this.db.prepare("SELECT event_id FROM channel_inbox WHERE state='unknown' ORDER BY rowid").all() as Array<{event_id:string}>),...(this.db.prepare("SELECT event_id FROM channel_candidate_inbox_v1 WHERE state='unknown' ORDER BY rowid").all() as Array<{event_id:string}>),...(this.db.prepare("SELECT event_id FROM channel_steer_inbox_v1 WHERE state='unknown' ORDER BY rowid").all() as Array<{event_id:string}>)].map(x=>x.event_id); }
  pendingInbox(destination?: string): string[] { return this.inbox.pending(destination); }
  pendingInboxDestinations(): string[] { return this.inbox.destinations(); }
  operationForEvent(eventId: string): Operation | null { return this.inbox.operationForEvent(eventId); }
  /** A crash after execution begins remains unknown and requires reconciliation. */
  async drain(eventId: string): Promise<unknown> {
    const pre = (this.db.prepare('SELECT envelope FROM channel_inbox WHERE event_id=?').get(eventId) ?? this.db.prepare('SELECT envelope FROM channel_candidate_inbox_v1 WHERE event_id=?').get(eventId) ?? this.db.prepare('SELECT envelope FROM channel_steer_inbox_v1 WHERE event_id=?').get(eventId)) as {envelope:string} | undefined;
    if (!pre) throw new Error('event not found');
    const destination = (JSON.parse(pre.envelope) as TrustedEnvelope).destination;
    const previous = this.destinationLocks.get(destination) ?? Promise.resolve();
    let release!: () => void; const lock = new Promise<void>(r => { release = r; });
    const tail = previous.then(() => lock); this.destinationLocks.set(destination,tail);
    await previous;
    try { return this.db.prepare('SELECT 1 FROM channel_steer_inbox_v1 WHERE event_id=?').get(eventId) ? await this.drainSteer(eventId) : this.db.prepare('SELECT 1 FROM channel_candidate_inbox_v1 WHERE event_id=?').get(eventId) ? await this.drainCandidate(eventId) : await this.drainLocked(eventId); } finally { release(); if (this.destinationLocks.get(destination) === tail) this.destinationLocks.delete(destination); }
  }
  private async drainSteer(eventId:string):Promise<unknown> {
    const row=this.db.prepare('SELECT * FROM channel_steer_inbox_v1 WHERE event_id=?').get(eventId) as {envelope:string;action:string;scope:string;session_id:string;turn_id:string;connection_generation:number;control_generation:number;state:string;result:string|null}|undefined;
    if(!row)throw Error('event not found');if(row.state!=='received')return row.result?JSON.parse(row.result):{status:'unknown'};
    const e=JSON.parse(row.envelope) as TrustedEnvelope,a=JSON.parse(row.action) as Extract<ChannelAction,{action:'input'}>,scope={destination:e.destination,bindingScope:row.scope,ownerSource:e.identity.source,ownerSubject:e.identity.subject};
    if(!this.isCurrentOwnedScope(scope,row.session_id) || !await this.authorize(e.identity,e.destination,row.session_id) || !this.isCurrentOwnedScope(scope,row.session_id)) {this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='expired' WHERE event_id=? AND state='received'").run(eventId);return {status:'expired'};}
    const guard = async () => {
      if (!this.isCurrentOwnedScope(scope,row.session_id) || !await this.authorize(e.identity,e.destination,row.session_id) ||
          !this.isCurrentOwnedScope(scope,row.session_id)) throw Error('binding changed or unauthorized');
    };
    if (row.result) {
      const result = JSON.parse(row.result);
      const verifying = result.reason === 'temporarily_unavailable';
      const claimed = this.db.prepare("UPDATE channel_steer_inbox_v1 SET state=? WHERE event_id=? AND state='received'")
        .run(verifying ? 'rejected' : 'unknown', eventId);
      if (!claimed.changes) return {status:'unknown'};
      const text = verifying ? hostedVerificationRetry : '当前没有可追加的唯一运行轮，或当前会话不支持此操作。请刷新会话状态。';
      await this.deliver(e.destination,{title:'追加输入未提交',text,actions:[]},`${eventId}:steer-rejected`,guard);
      if (!verifying) this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='rejected' WHERE event_id=? AND state='unknown'").run(eventId);
      return result;
    }
    if(!this.isCurrentSteerScope(scope,row.session_id)){this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='expired' WHERE event_id=? AND state='received'").run(eventId);return {status:'expired'};}
    const session=await this.service.getSession(row.session_id);
    if(!this.isCurrentSteerScope(scope,row.session_id) || session.control.generation!==row.control_generation){this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='expired' WHERE event_id=? AND state='received'").run(eventId);return {status:'expired'};}
    if(!this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='unknown' WHERE event_id=? AND state='received'").run(eventId).changes)return {status:'unknown'};
    try {const op=await this.service.submitInput({context:this.context(e,row.session_id,session.revision,row.control_generation),mode:'steer',blocks:[{type:'text',text:a.text}],requiredTurnId:row.turn_id,expectedConnectionGeneration:row.connection_generation,channelScope:scope});this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='completed',result=? WHERE event_id=? AND state='unknown'").run(JSON.stringify(op),eventId);return op;}
    catch(error) {
      const detail = error && typeof error === 'object' && 'detail' in error ? (error as {detail?:{code?:string}}).detail : undefined;
      if (!detail?.code || !['busy','stale_revision','control_conflict','unsupported','interaction_expired','unauthorized','invalid_request','temporarily_unavailable'].includes(detail.code)) throw error;
      const result = {status:'rejected',reason:detail.code};
      this.db.prepare("UPDATE channel_steer_inbox_v1 SET state='rejected',result=? WHERE event_id=? AND state='unknown'").run(JSON.stringify(result),eventId);
      if (detail.code === 'temporarily_unavailable') {
        await this.deliver(e.destination,{title:'追加输入未提交',text:hostedVerificationRetry,actions:[]},`${eventId}:steer-rejected`,guard);
      }
      return result;
    }
  }
  private async drainCandidate(eventId:string):Promise<unknown> {const row=this.db.prepare('SELECT * FROM channel_candidate_inbox_v1 WHERE event_id=?').get(eventId) as {envelope:string;action:string;scope:string;state:string;result:string|null}|undefined;if(!row)throw Error('event not found');if(row.state!=='received')return row.result?JSON.parse(row.result):{status:'unknown'};const e=JSON.parse(row.envelope) as TrustedEnvelope,a=JSON.parse(row.action) as ChannelAction,bound=this.binding(e.destination);if(row.scope!==this.bindingScope(e.destination)||!await this.authorize(e.identity,e.destination,bound)){this.db.prepare("UPDATE channel_candidate_inbox_v1 SET state='expired' WHERE event_id=? AND state='received'").run(eventId);return {status:'expired'};}if(!this.db.prepare("UPDATE channel_candidate_inbox_v1 SET state='unknown' WHERE event_id=? AND state='received'").run(eventId).changes)return {status:'unknown'};const effects={started:false};let result:unknown;try{result=await this.execute(e,a,bound,row.scope,effects);}catch(error){if(effects.started||row.scope!==this.bindingScope(e.destination)||!await this.authorize(e.identity,e.destination,bound)||row.scope!==this.bindingScope(e.destination))throw error;const guard=async()=>{if(row.scope!==this.bindingScope(e.destination)||!await this.authorize(e.identity,e.destination,bound)||row.scope!==this.bindingScope(e.destination))throw Error('binding changed or unauthorized');};await guard();effects.started=true;await this.deliver(e.destination,{title:'候选暂不可用',text:'无法读取候选元数据；请核对操作状态后重试。',actions:[]},`${eventId}:candidate-error`,guard);result={status:'unavailable'};}this.db.prepare("UPDATE channel_candidate_inbox_v1 SET state='completed',result=? WHERE event_id=? AND state='unknown'").run(JSON.stringify(result??null),eventId);return result;}
  private async drainLocked(eventId: string): Promise<unknown> {
    const row = this.db.prepare('SELECT envelope,action,state FROM channel_inbox WHERE event_id=?').get(eventId) as {envelope:string;action:string;state:string} | undefined;
    if (!row) throw new Error('event not found');
    if (row.state !== 'received') { const receipt=this.db.prepare('SELECT result FROM channel_receipts WHERE event_id=?').get(eventId) as {result:string|null}; return receipt.result ? JSON.parse(receipt.result) : {status:'unknown'}; }
    const e = JSON.parse(row.envelope) as TrustedEnvelope;
    const raw = JSON.parse(row.action) as ChannelAction;
    const a = raw.action === 'attachment' ? {...raw,content:Uint8Array.from(raw.content as unknown as number[])} : raw;
    const scope = this.db.prepare('SELECT scope FROM channel_inbox_scope WHERE event_id=?').get(eventId) as {scope:string} | undefined;
    const bindingRow=this.db.prepare('SELECT session_id,binding_id,revision,access_mode FROM channel_bindings WHERE destination=?').get(e.destination) as {session_id:string;binding_id:string;revision:number;access_mode:string} | undefined;
    const bound = bindingRow?.session_id ?? null;
    const executionScope = JSON.stringify(bindingRow ?? null);
    const validScope = () => scope && (scope.scope === 'global' || scope.scope === this.bindingScope(e.destination) ||
      this.sessionBinding.permitsCompletedUpgrade(e,a,{scope:scope.scope}));
    const expired = () => {
      const result = {status:'expired',reason:'binding_changed'};
      this.db.prepare("UPDATE channel_inbox SET state='expired' WHERE event_id=?").run(eventId);
      this.db.prepare("UPDATE channel_receipts SET state='expired',result=? WHERE event_id=?").run(JSON.stringify(result),eventId);
      return result;
    };
    if (!validScope()) return expired();
    const rejectUnauthorized=() => { const result={status:'rejected',reason:'unauthorized'}; this.db.exec('BEGIN IMMEDIATE'); try { this.db.prepare("UPDATE channel_inbox SET state='rejected' WHERE event_id=? AND state='received'").run(eventId); this.db.prepare("UPDATE channel_receipts SET state='rejected',result=? WHERE event_id=?").run(JSON.stringify(result),eventId); this.db.exec('COMMIT'); } catch(error) {this.db.exec('ROLLBACK');throw error;} return result; };
    if (!await this.authorize(e.identity,e.destination,a.action === 'bind' ? a.sessionId : bound)) return rejectUnauthorized();
    try { await this.checkManager(e,a); } catch(error) { if (error instanceof BindingManagementDenied) return rejectUnauthorized(); throw error; }
    if (!validScope() || executionScope !== this.bindingScope(e.destination)) return expired();
    const autoUpgradeInput = Boolean(
      this.channelOptions.autoTakeControlOnInput &&
      (a.action === 'input' || a.action === 'swarm'),
    );
    if (bound && this.accessMode(e.destination) === 'read_only' && !autoUpgradeInput && (['input','answer','answer_form','attachment','stop','interrupt_queue','legacy_stop','control','settings','cancel','archive'].includes(a.action) || (a.action === 'reconcile' && !pendingSessionAuthorization(this.db,this.port,this.authorize,e,a.operationId)) || (a.action === 'legacy_model' && !!a.model))) {
      const result={status:'rejected',reason:'read_only_binding'};
      this.db.exec('BEGIN IMMEDIATE');
      try { this.db.prepare("UPDATE channel_inbox SET state='rejected' WHERE event_id=? AND state='received'").run(eventId); this.db.prepare("UPDATE channel_receipts SET state='rejected',result=? WHERE event_id=?").run(JSON.stringify(result),eventId); this.db.exec('COMMIT'); } catch(error) { this.db.exec('ROLLBACK'); throw error; }
      await this.deliver(e.destination,{title:'操作未执行',template:'grey',text:'此话题为只读。点击「一键接入并续聊」后可在飞书继续操作。',actions:[{label:'一键接入并续聊',value:{action:'upgrade'}},{label:'会话控制',value:{action:'panel',sessionId:bound}}]},`${eventId}:readonly-rejected`);
      return result;
    }
    if (bound && a.action === 'attach') throw new Error('use upgrade for a bound destination');
    const claim=this.db.prepare("UPDATE channel_inbox SET state='unknown' WHERE event_id=? AND state='received'").run(eventId);
    if (!claim.changes) return {status:'unknown'};
    this.db.prepare("UPDATE channel_receipts SET state='unknown' WHERE event_id=?").run(eventId);
    let result:unknown; const effects={started:false};
    let verificationRejected = false;
    try { result=await this.execute(e,a,bound,executionScope,effects); }
    catch (error) {
      if(a.action==='list' && !effects.started && executionScope===this.bindingScope(e.destination) && await this.authorize(e.identity,e.destination,bound) && executionScope===this.bindingScope(e.destination)) {const result={status:'rejected',reason:'temporarily_unavailable'}; const current=async()=>{if(executionScope!==this.bindingScope(e.destination) || !await this.authorize(e.identity,e.destination,bound) || executionScope!==this.bindingScope(e.destination)) throw new Error('binding changed or unauthorized');}; await this.deliver(e.destination,{title:'会话列表暂不可用',text:'读取会话列表失败，请稍后重试。',actions:[]},`${eventId}:list-unavailable`,current);this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare("UPDATE channel_receipts SET state='completed',result=? WHERE event_id=?").run(JSON.stringify(result),eventId);this.db.prepare("UPDATE channel_inbox SET state='completed' WHERE event_id=?").run(eventId);this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e;}return result;}
      const readOnly=['help','command_error','bridge_command_notice','new_help','pending','pending_open','list','health','quota','agy_status','panel','history','artifacts','project_files','deliver_files','export','file','full_reply','models'].includes(a.action) || (a.action==='legacy_model' && !a.model);
      if (readOnly && !effects.started && (error instanceof BindingExpired || error instanceof ReadAuthorizationRevoked)) { const result={status:error instanceof BindingExpired ? 'expired' : 'rejected',reason:error instanceof BindingExpired ? 'binding_changed' : 'unauthorized'}; this.db.exec('BEGIN IMMEDIATE'); try {this.db.prepare('UPDATE channel_inbox SET state=? WHERE event_id=?').run(result.status,eventId);this.db.prepare('UPDATE channel_receipts SET state=?,result=? WHERE event_id=?').run(result.status,JSON.stringify(result),eventId);this.db.exec('COMMIT');} catch(e) {this.db.exec('ROLLBACK');throw e;} return result; }
      if(error instanceof FileCommandError) { const allowed=executionScope===this.bindingScope(e.destination) && await this.authorize(e.identity,e.destination,bound); const stale=executionScope!==this.bindingScope(e.destination); if(stale || !allowed) {if(effects.started) throw error; const result={status:stale?'expired':'rejected',reason:stale?'binding_changed':'unauthorized'}; this.db.exec('BEGIN IMMEDIATE'); try {this.db.prepare('UPDATE channel_inbox SET state=? WHERE event_id=?').run(result.status,eventId); this.db.prepare('UPDATE channel_receipts SET state=?,result=? WHERE event_id=?').run(result.status,JSON.stringify(result),eventId); this.db.exec('COMMIT');} catch(e) {this.db.exec('ROLLBACK');throw e;} return result;} result={status:'rejected',reason:error.message}; await this.deliver(e.destination,{title:'文件操作未完成',text:error.message,actions:[]},`${eventId}:file-rejected`); this.db.prepare("UPDATE channel_receipts SET state='completed',result=? WHERE event_id=?").run(JSON.stringify(result),eventId); this.db.prepare("UPDATE channel_inbox SET state='completed' WHERE event_id=?").run(eventId); return result; }
      const detail=error && typeof error==='object' && 'detail' in error ? (error as {detail?:{code?:string}}).detail : undefined;
      const messages:Record<string,string>={busy:'目标已变化或正在处理，请刷新面板查看。',stale_revision:'会话状态已变化，请刷新面板。',control_conflict:'控制状态已变化，请刷新面板。',unsupported:'当前不支持此操作。',interaction_expired:'问题或审批已失效，请刷新。',unauthorized:'没有操作权限。',invalid_request:'请求无效，请刷新面板。',temporarily_unavailable:hostedVerificationRetry};
      if (!detail?.code || !messages[detail.code]) throw error;
      if (detail.code === 'temporarily_unavailable' && effects.started) throw error;
      result={status:'rejected',reason:detail.code};
      if(executionScope!==this.bindingScope(e.destination) || !await this.authorize(e.identity,e.destination,bound) || executionScope!==this.bindingScope(e.destination)) throw error;
      verificationRejected = detail.code === 'temporarily_unavailable';
      const generic = {title:'操作未执行',text:messages[detail.code]!,actions:[]};
      if (detail.code === 'unsupported' && bound && (a.action === 'input' || a.action === 'attachment')) {
        const latest = await this.service.getSession(bound).catch(() => null);
        const recovery = latest && lockedSessionReason(latest)
          ? buildLockedSessionRecoveryCard(latest,this.accessMode(e.destination)==='interactive' && await this.canManageBinding(e))
          : null;
        const guard = async () => {
          if (executionScope !== this.bindingScope(e.destination) || !await this.authorize(e.identity,e.destination,bound) ||
              executionScope !== this.bindingScope(e.destination)) throw error;
        };
        await this.deliver(e.destination,recovery ?? generic,`${eventId}:rejected`,guard);
      } else if (!verificationRejected) {
        await this.deliver(e.destination,generic,`${eventId}:rejected`);
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try { this.db.prepare("UPDATE channel_receipts SET state='completed',result=? WHERE event_id=?").run(JSON.stringify(result ?? null),eventId); this.db.prepare("UPDATE channel_inbox SET state='completed' WHERE event_id=?").run(eventId); this.db.exec('COMMIT'); }
    catch (error) {this.db.exec('ROLLBACK');throw error;}
    if (verificationRejected) {
      const guard = async () => {
        if (executionScope !== this.bindingScope(e.destination) || !await this.authorize(e.identity,e.destination,bound) ||
            executionScope !== this.bindingScope(e.destination)) throw Error('binding changed or unauthorized');
      };
      await this.deliver(e.destination,{title:'操作未执行',text:hostedVerificationRetry,actions:[]},`${eventId}:rejected`,guard);
    }
    return result;
  }
  async handle(e: TrustedEnvelope, a: ChannelAction): Promise<unknown> { await this.intake(e,a); return this.drain(e.eventId); }
  private async execute(e: TrustedEnvelope, a: ChannelAction, bound: string | null, executionScope:string, effects:{started:boolean}): Promise<unknown> {
    const guard = async () => { if(executionScope!==this.bindingScope(e.destination)) throw new BindingExpired('binding changed'); const allowed=await this.authorize(e.identity,e.destination,bound); if(executionScope!==this.bindingScope(e.destination)) throw new BindingExpired('binding changed'); if(!allowed) throw new ReadAuthorizationRevoked('unauthorized'); };
    const reply = async (card: ChannelCard, suffix = 'reply', extraGuard?:()=>Promise<void>) => { const current=extraGuard ? async()=>{await guard();await extraGuard();await guard();} : guard; await current(); effects.started=true; return this.deliver(e.destination, card, `${e.eventId}:${suffix}`,current); };
    const replyOrUpdate = async (card: ChannelCard, suffix = 'reply', extraGuard?:()=>Promise<void>, fallback = true) => {
      const current=extraGuard ? async()=>{await guard();await extraGuard();await guard();} : guard;
      await current(); effects.started=true;
      return this.deliverOrUpdate(e,card,suffix,current,fallback);
    };
    const updateReply = (card:ChannelCard) => replyOrUpdate(card,'reply',undefined,false);
    if(a.action==='resource_rejected'){const text={unsupported:'仅支持图片（PNG/JPG/GIF/WebP）、PDF 文档，以及常见 UTF-8 文本/代码文件（.txt/.md/.json/.yaml/.log/.py/.ts 等）。',size:'文本附件为空或超过 1 MiB（图片/PDF 上限 20 MiB），未提交。',encoding:'文本/代码附件不是有效 UTF-8 或包含 NUL 字节，未提交。'}[a.reason];await reply({title:'附件未提交',text,actions:[]});return {status:'rejected',reason:a.reason};}
    if (a.action === 'bridge_command_notice') {
      await reply({
        title: a.command,
        text: a.command === '/pause'
          ? '统一桥接不会把 `/pause` 转发给 Agent。要停止正在生成的回复，请发送 `/stop`，或在「会话控制」中停止。要暂停推送，请在「会话控制」中选择「暂停通知」。'
          : '统一桥接会自动同步。要重新接收推送，请在「会话控制」中选择「恢复通知」。',
        actions: bound ? [{label:'会话控制',value:{action:'panel'}}] : [],
      });
      return {status:'guidance'};
    }
    if (a.action === 'command_error') {
      await reply({
        title: '命令参数有误',
        template: 'orange',
        text: `命令 \`${escapeCardMarkdown(a.command)}\` 参数格式不正确，请检查后重试，或发送 /help 查看用法。`,
        actions: [],
      });
      return { status: 'rejected', reason: 'invalid_command' };
    }
    if (a.action === 'task_create' || a.action === 'task_mount' || a.action === 'task_panel' || a.action === 'handoff_preview') { throw contractError('unsupported', 'action is unavailable for this destination'); }
    if (a.action === 'help') {
      if (a.scope === 'admin') { await reply(buildAdminHelpCard()); return {status:'guidance'}; }
      if (bound && typeof this.service.getSession === 'function') {
        const boundSession = await this.service.getSession(bound);
        await reply(buildSessionHelpCard(boundSession.native.provider, this.accessMode(e.destination)));
        return {status:'guidance'};
      }
      await reply(buildMainHelpCard());
      return {status:'guidance'};
    }
    if (a.action === 'new_help' || a.action === 'new_provider' || a.action === 'new_pick') {
      return this.newSession.handle(e,a,{scope:executionScope,guard,reply,context:this.context(e,`new:${e.destination}`,0,0),bound});
    }
    if (a.action === 'pending_open') { await reply(pendingHubDisabledCard()); return {status:'guidance'}; }
    if (a.action === 'pending') { const pending=this.pendingOperations(e.destination),actions:ChannelCard['actions']=[];for(const p of pending){actions.push({label:`继续 ${p.kind}`,value:{action:'finish',operationId:p.operationId}});if(p.kind==='session'&&this.service.inspectUnknownCreateCandidates&&this.service.unknownCreateProvider){try{if(await this.service.unknownCreateProvider(e.identity,e.destination,p.operationId)==='codex')actions.push({label:'查看 Codex 候选',value:{action:'inspect_unknown',operationId:p.operationId}})}catch{}}}await reply({title:'待完成操作',format:'plain',text:pending.length ? `查询完成结果后继续。操作 ID：${pending.map(p=>p.operationId).join('、')}` : '没有待完成操作',actions});return pending; }
    if(a.action==='inspect_unknown'){const row=this.db.prepare("SELECT p.destination,p.kind,p.state,s.scope,a.envelope FROM channel_pending p JOIN channel_pending_scope s ON s.operation_id=p.operation_id JOIN channel_pending_actors a ON a.operation_id=p.operation_id WHERE p.operation_id=?").get(a.operationId) as {destination:string;kind:string;state:string;scope:string;envelope:string}|undefined;const actor=row?JSON.parse(row.envelope) as TrustedEnvelope:null;if(!row||row.destination!==e.destination||row.kind!=='session'||row.state!=='pending'||row.scope!==executionScope||!actor||actor.identity.source!==e.identity.source||actor.identity.subject!==e.identity.subject||!this.service.inspectUnknownCreateCandidates)throw new Error('candidate inspection unavailable');await guard();const result=await this.service.inspectUnknownCreateCandidates(e.identity,e.destination,a.operationId,{...(a.cursor?{cursor:a.cursor}:{}),...(a.nativeId?{nativeId:a.nativeId}:{})});await guard();const lines=result.items.map(x=>`Codex ${JSON.stringify(x.native.hostId)}/${JSON.stringify(x.native.serviceId)} · ${x.native.nativeSessionId} · ${JSON.stringify(x.project)} · 观测状态 ${x.status}`);await reply({title:'Codex 候选元数据',format:'plain',text:`原创建结果仍未知；以下候选不代表该次创建成功，历史未验证。${result.partial?' 部分候选未能读取。':''}\n${lines.length?lines.join('\n'):'当前页没有可展示的候选。'}`,actions:result.nextCursor?[{label:'下一页',value:{action:'inspect_unknown',operationId:a.operationId,cursor:result.nextCursor}}]:[]});return result;}
    if (a.action === 'list') return showSessionList(this.service,this.port,this.authorize,e,a,guard,replyOrUpdate);
    if (a.action === 'quota') {
      const quota = await this.readQuotaSnapshot(true);
      const health = typeof this.service.health === 'function' ? await this.service.health().catch(() => []) : [];
      await reply(buildQuotaCard(quota, health));
      return quota ?? { state: 'offline_empty' };
    }
    if (a.action === 'agy_status') {
      const snapshot = await this.channelOptions.readAgyStatus?.() ?? {
        observedAt: new Date().toISOString(), running: [], held: [], completed: [],
        totalSummaries: 0, summariesAvailable: false, bridgeOnly: true,
      };
      return replyOrUpdate(buildAgyStatusCard(snapshot));
    }
    if (a.action === 'health') {
      const health = await this.service.health();
      const hasAgyQuotaEntry = health.some(h => h.component === 'agy_quota');
      const quota = this.channelOptions.readQuota || hasAgyQuotaEntry
        ? await this.readQuotaSnapshot(false)
        : undefined;
      await reply(buildHealthCard(health, quota));
      return health;
    }
    if (a.action === 'bind') {
      return a.mode === 'interactive'
        ? this.sessionBinding.beginInteractiveAttach(e,a.sessionId,executionScope,guard,reply)
        : this.sessionBinding.bindReadOnly(e,a.sessionId,executionScope,reply);
    }
    if (a.action === 'create' || a.action === 'attach') {
      let createTarget = e.destination;
      if (a.action === 'create' && bound && this.port.isTopicDestination?.(e.destination)) {
        const parentChat = this.port.chatDestination?.(e.destination) ?? null;
        if (!parentChat) {
          await replyOrUpdate({ title: '请在主群新建会话', text: '当前话题已绑定会话，请前往主群发送 /new 或 /create 新建会话。', actions: [] });
          return { status: 'guidance' };
        }
        await guard();
        if (!await this.authorize(e.identity, parentChat, null)) throw new Error('unauthorized');
        await guard();
        createTarget = parentChat;
      }
      const pendingEnvelope = createTarget === e.destination ? e : { ...e, destination: createTarget };
      const ctx = this.context(e, `new:${createTarget}`, 0, 0);
      this.sessionBinding.recordPending(ctx.operationId,pendingEnvelope,null,'session',a.action === 'attach' ? a.mode : 'interactive');
      const op = a.action === 'create' ? await this.service.createSession({ context: ctx, payload: { provider: a.provider, project: a.project, model: a.model } }) : await this.service.attachSession({ context: ctx, payload: { provider: a.provider, hostId: a.hostId, serviceId: a.serviceId, nativeSessionId: a.nativeSessionId, mode: a.mode } });
      if (needsOperationNotice(op)) await (a.action === 'create' ? replyOrUpdate : reply)(operationCard(op));
      else if (a.action === 'create' && e.cardMessageId) await replyOrUpdate({title:'正在创建会话',text:'已提交创建，完成后将自动打开新话题。',actions:[{label:'查看处理进度',value:{action:'finish',operationId:op.operationId}}]});
      return op;
    }
    if (!bound && this.port.isTopicDestination?.(e.destination) === true && a.action !== 'finish' && a.action !== 'reconcile') {
      await reply({title:'当前话题未绑定会话',template:'grey',text:'此话题当前未绑定任何会话。请回主群发送 /sessions 重新选择会话，或发送 /new 新建会话。',actions:[]});
      return {status:'guidance'};
    }
    if (a.action === 'unbind') {
      if (!bound) throw new Error('destination is not bound');
      await guard(); effects.started=true;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM channel_bindings WHERE destination=?').run(e.destination);
        this.db.prepare('DELETE FROM channel_cursors WHERE destination=?').run(e.destination);
        this.db.prepare('DELETE FROM channel_readonly_live_cards WHERE destination=?').run(e.destination);
        this.db.prepare('DELETE FROM channel_readonly_turn_routes WHERE destination=?').run(e.destination);
        this.db.exec('COMMIT');
      } catch(error) { this.db.exec('ROLLBACK'); throw error; }
      this.turnCards.discardOtherScopes(e.destination, this.bindingScope(e.destination));
      const unboundGuard = async () => {
        if (this.binding(e.destination) || !await this.authorize(e.identity,e.destination,bound) || this.binding(e.destination)) throw new BindingExpired('binding or authorization changed');
      };
      await this.deliver(e.destination,{title:'已解除绑定',template:'grey',text:'当前话题已与原会话解除绑定。如需继续，请回主群发送 /sessions 打开会话，或发送 /new 新建会话。',actions:[]},`${e.eventId}:reply`,unboundGuard);
      return {unbound:true};
    }
    if (bound && this.channelOptions.autoTakeControlOnInput && (a.action === 'input' || a.action === 'swarm')) {
      const mode = this.accessMode(e.destination);
      const needsReattach = mode === 'read_only' || (mode === 'interactive' &&
        !this.channelOptions.isHostedRetired?.(bound) && (await this.service.getSession(bound)).control.input !== 'available');
      if (needsReattach) {
        const text = a.action === 'swarm' ? (a.prompt ? `/swarm ${a.prompt}` : '/swarm') : a.text;
        const inputMode = a.action === 'input' ? a.mode : 'new';
        return this.sessionBinding.beginInteractiveAttach(e, bound, executionScope, guard, reply, { text, mode: inputMode });
      }
    }
    if (a.action === 'upgrade') {
      if (!bound) throw new Error('no bound session');
      return this.sessionBinding.beginInteractiveAttach(e,bound,executionScope,guard,reply);
    }
    if (a.action === 'finish') return this.sessionBinding.finish(e,a.operationId,bound,guard,reply);
    if (!bound && (['models','legacy_model','legacy_stop','stop','project_files','artifacts','file','full_reply','history','export','swarm','compact'].includes(a.action) ||
      (a.action === 'input' && this.port.isTopicDestination?.(e.destination) === false))) {
      await reply(buildMainChatTopicOnlyGuidanceCard(a.action === 'swarm' || a.action === 'input' ? a.action : undefined));
      return {status:'guidance'};
    }
    if (a.action === 'reconcile') {
      const pending=pendingSessionAuthorization(this.db,this.port,this.authorize,e,a.operationId); if (!bound && !pending) throw new Error('destination is not bound');
      const op=await this.service.getOperation(a.operationId), pendingGuard=pending && op.targetId===`new:${pending.destination}` && ['createSession','attachSession'].includes(op.action) ? pending.guard : undefined;
      await guard(); await pendingGuard?.();
      if (op.targetId!==bound && !pendingGuard) throw new Error('operation target mismatch');
      const result=await this.service.reconcile(a.operationId); await reply(operationCard(result),'reply',pendingGuard); return result;
    }
    if (!bound) throw new Error('destination is not bound');
    let session = await this.service.getSession(bound);
    const current = () => this.context(e, bound, session.revision, session.control.generation);
    const channelScope = {destination:e.destination,bindingScope:executionScope,ownerSource:e.identity.source,ownerSubject:e.identity.subject};
    if (a.action === 'interrupt_queue') {
      const { turnId, inputId, controlGeneration, connectionGeneration } = a;
      if (a.sessionId !== bound || payloadDigest(a.channelScope) !== payloadDigest(channelScope)) {
        throw new StoreError(contractError('control_conflict','queue card binding or owner changed'));
      }
      await guard();
      const op = await this.service.interruptQueuedTurn({
        context:{...this.context(e,bound,0,controlGeneration),channelScope},
        payload:{turnId,inputId,controlGeneration,connectionGeneration},
      });
      const card = operationCard(op);
      if (op.status === 'received' || op.status === 'accepted') {
        card.text += '\n本轮结束且会话可接收输入后，队列将按顺序发送。';
        card.actions.push({label:'查看中断状态',value:{action:'reconcile',operationId:op.operationId}});
      }
      await reply(card);
      return op;
    }
    const reconcileStaleRunning = async () => {
      if (session.status !== 'running' || !this.channelOptions.reconcileStaleRunningBeforeInput) return;
      await guard();
      const reconciled = await this.channelOptions.reconcileStaleRunningBeforeInput(session).catch(() => false);
      if (reconciled) {
        await guard();
        session = await this.service.getSession(bound);
      }
    };
    if (a.action === 'panel') {
      if (a.sessionId && a.sessionId !== bound) throw new Error('session mismatch');
      const mode=this.accessMode(e.destination);
      const work=mode === 'interactive' ? await this.service.getWorkState(bound) : null;
      const quota = session.native.provider === 'agy' && this.channelOptions.readQuota
        ? await this.readQuotaSnapshot(false)
        : undefined;
      let contextUsage = null;
      try { contextUsage = await this.service.getContextUsage?.(bound) ?? null; } catch { contextUsage = null; }
      let modelBadge = '';
      try {
        const settings = await this.service.getConfirmedSettings?.(bound);
        modelBadge = formatCompactModelBadge(
          settings?.model ?? contextUsage?.model,
          settings?.preferences?.reasoningEffort ?? settings?.preferences?.effort,
        );
      } catch {
        modelBadge = formatCompactModelBadge(contextUsage?.model);
      }
      let externalHolder = this.readExternalHolder(session);
      let externallyWorking = false;
      if (mode === 'read_only' || session.status === 'read_only') {
        const live = session.native.provider === 'agy' && this.channelOptions.readReadonlyLiveTurn
          ? await Promise.resolve(this.channelOptions.readReadonlyLiveTurn(session)).catch(() => null)
          : null;
        if (!externalHolder && live?.holder?.kind === 'external_cli') {
          externalHolder = { pid: live.holder.pid, ...(live.holder.tty ? { tty: live.holder.tty } : {}) };
        }
        externallyWorking = Boolean(live?.running) || this.topicTitleIsRunning(e.destination, bound, executionScope);
      }
      const panelOptions = {
        accessMode: mode,
        recoveryQuarantined: this.service.store?.recoveryQuarantined(bound) ?? false,
        externallyWorking,
        ...(quota !== undefined ? { quota } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        ...(modelBadge ? { modelBadge } : {}),
        ...(externalHolder ? { externalHolder } : {}),
        ...(lockedSessionReason(session) ? {canReleaseLockedControl: mode === 'interactive' && await this.canManageBinding(e)} : {}),
      };
      await reply(buildSessionPanel(session,this.noticePanel(e.destination,bound,executionScope,session),work,panelOptions));
      return work ? {running:work.runningTurns.length,queued:work.queuedInputs.length} : {accessMode:mode};
    }
    if (a.action === 'compact') {
      if (this.accessMode(e.destination) === 'read_only') {
        await reply({
          title: '无法压缩只读会话',
          text: '当前话题为只读镜像，无法执行 /compact。点击下方按钮一键接入后即可使用。',
          actions: [{ label: '一键接入并续聊', value: { action: 'upgrade' } }],
        });
        return { status: 'read_only' };
      }
      await guard();
      await reconcileStaleRunning();
      let beforeUsage = null;
      try { beforeUsage = await this.service.getContextUsage?.(bound) ?? null; } catch { beforeUsage = null; }
      const compactAutoQueue = shouldAutoQueueInput(session);
      const compactMode: 'new' | 'queue' = compactAutoQueue ? 'queue' : 'new';
      const op = await this.service.submitInput({
        context: current(),
        mode: compactMode,
        blocks: [{ type: 'text', text: '/compact' }],
        channelScope,
      });
      if (op.operationId && op.status !== 'failed') {
        this.turnCards.recordCompactBaseline(
          bound,
          op.operationId,
          beforeUsage,
          op.status === 'queued' || compactMode === 'queue',
        );
      }
      if (op.status === 'queued' || (compactMode === 'queue' && op.status === 'received')) {
        await reply(await addQueuedInputActions(this.service,inputConfirmationCard('queue','/compact'),op,session,channelScope));
      } else if (needsOperationNotice(op) && !await suppressInputFailure(this.service, op)) {
        await reply(operationCard(op));
      }
      return op;
    }
    if (a.action === 'legacy_stop') {
      await guard();
      const result = await this.service.stopOrCancelQueued({...current(),channelScope},guard);
      if ('operationId' in result) {
        if (needsOperationNotice(result)) await reply(operationCard(result));
      } else if ('cancelled' in result) {
        await reply({title:'中断回复',text:`已取消排队中的 ${result.cancelled} 条输入`,actions:[]});
      } else {
        await reply({title:'中断回复',text:result.reason === 'no_running_turn' ? '当前没有可中断的回复。' : '当前有多个进行中的回复，请打开会话控制选择本轮。',actions:[{label:'会话控制',value:{action:'panel'}}]});
      }
      return result;
    }
    if (a.action === 'project_files') {
      if (!this.service.listProjectFiles) throw new Error('project browsing unavailable');
      const listing = await this.service.listProjectFiles(bound, a.directory, a.showHidden);
      await reply(buildProjectFilesCard(listing));
      return listing;
    }
    if (a.action === 'deliver_files') return deliverProjectFiles(this.db,this.service,this.port,[e.destination,bound,executionScope],a.args,guard,reply,()=>{effects.started=true;});
    if (a.action === 'export') return exportSessionHistory(this.db,this.service,this.port,[e.destination,bound,executionScope],guard,reply,()=>{effects.started=true;});
    if (a.action === 'history') { await this.applyPendingAutoBaselines(); const hydrate=(this.service as UnifiedService & {hydrateSessionHistory?:(id:string)=>Promise<boolean>}).hydrateSessionHistory; if(this.requireReadonlyHydration && this.accessMode(e.destination)==='read_only' && !this.readonlyHydrated(e.destination,bound) && hydrate) {await guard(); if(await hydrate.call(this.service,bound)) {await guard();await this.baselineReadonlyHistory(e.destination,bound);} await guard();} const page = await this.service.readHistory(bound,{limit:20,...(a.cursor ? {cursor:a.cursor}:{})}); await (a.cursor ? updateReply : reply)(await historyTextCard(this.db,this.port,[e.destination,bound,executionScope],page.items.map(m => `${m.role}: ${m.blocks.map(b => b.type === 'text' ? b.text : `[文件 ${escapeCardMarkdown(b.artifactId)}]`).join(' ')}`).join('\n'),page.nextCursor ? [{label:'下一页',value:{action:'history',cursor:page.nextCursor}}] : [],guard,()=>{effects.started=true;})); return page; }
    if (a.action === 'artifacts') {
      if (a.sessionId && a.sessionId !== bound) throw new Error('session mismatch');
      const rawItems = await listAllArtifacts(this.service, bound);
      let turnFiles: Artifact[] = [];
      if (a.messageId) {
        try {
          const msg = await readTurnReply(this.service, bound, a.messageId,
            this.turnCards.isExactReplyMessage([e.destination,bound,executionScope], a.messageId));
          if (msg) turnFiles = await this.service.findRegisteredReplyFiles?.(bound, msg.blocks) ?? [];
        } catch { /* Fall back to all session artifacts if reply lookup fails. */ }
      }
      const pinnedKeys = turnFiles.map(f => `${f.relativePath || f.name}\0${f.contentVersion}`);
      const combinedItems = turnFiles.length ? [...turnFiles, ...rawItems] : rawItems;
      const { card, items: pageItems, nextCursor } = buildArtifactTreeCard(combinedItems, {
        projectDir: session.project,
        ...(a.cursor !== undefined ? { cursor: a.cursor } : {}),
        ...(a.sessionId !== undefined ? { sessionId: a.sessionId } : {}),
        ...(a.messageId !== undefined ? { messageId: a.messageId } : {}),
        ...(pinnedKeys.length ? { pinnedKeys } : {}),
      });
      await (a.newCard ? reply : replyOrUpdate)(card);
      return { items: pageItems, nextCursor };
    }
    if (a.action === 'full_reply') {
      const message = await readTurnReply(this.service, bound, a.messageId,
        this.turnCards.isExactReplyMessage([e.destination,bound,executionScope], a.messageId));
      if (!message) throw new FileCommandError('此会话中没有该回复。');
      return this.turnCards.sendFullReply([e.destination,bound,executionScope], message, guard, reply, () => { effects.started = true; });
    }
    if (a.action === 'file') {
      const scope=executionScope;
      const files = await listAllArtifacts(this.service,bound);
      const file = files.find(f => f.artifactId === a.artifactId && f.contentVersion === a.contentVersion);
      if (!file) throw new Error('artifact not found');
      const id = `file:v2:${payloadDigest([scope,e.destination,bound,file.artifactId,file.contentVersion])}`;
      const current=guard;
      await current();
      if (this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?, 'unknown')").run(id).changes) {
        const content = await this.service.readArtifact(bound, file.artifactId, file.contentVersion); await current();
        effects.started=true; await this.port.sendFile(e.destination, file.name, content, id, current);
        this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(id);
        return {deliveryId:id};
      }
      const url=await this.port.fileMessageLink?.(e.destination,bound,id) ?? null; await current();
      await reply(url ? {title:'文件已发送',text:'可打开原消息查看文件。',actions:[{label:'定位原文件消息',value:{},url}]} : {title:'文件发送状态未知',text:'尚无法定位原消息，请稍后查看；不会重复上传。',actions:[]});
      return {deliveryId:id,status:url ? 'located' : 'unknown',...(url ? {url} : {})};
    }
    if(a.action==='notice_settings') {await guard(); const old=this.noticeSettings(e.destination,bound,executionScope); const priorPush=this.allowTurnPush(e.destination,bound,executionScope); if(old.revision!==a.settingsRevision) throw {detail:contractError('stale_revision','stale notification settings')}; const next={...old,...(a.field==='legacy'?{}:{[a.field]:a.value}),revision:old.revision+1}; const policyCursor = await this.noticePolicyCursor(bound, a.field !== 'waiting' && a.field !== 'failed', guard); this.db.exec('BEGIN IMMEDIATE'); try {if(a.field==='legacy') this.db.prepare("UPDATE channel_preferences SET event_types='[]' WHERE destination=? AND session_id=?").run(e.destination,bound); if(a.field==='paused' && !a.value) {this.db.prepare('UPDATE channel_preferences SET enabled=1 WHERE destination=? AND session_id=?').run(e.destination,bound);this.db.prepare("DELETE FROM channel_notice_markers WHERE destination=? AND session_id=? AND binding_scope=? AND category='waiting'").run(e.destination,bound,executionScope);} this.db.prepare('INSERT OR REPLACE INTO channel_notice_settings VALUES (?,?,?,?,?,?,?,?)').run(e.destination,bound,executionScope,Number(next.paused),Number(next.completed),Number(next.waiting),Number(next.failed),next.revision);if (policyCursor !== undefined) this.turnCards.noticePolicy([e.destination,bound,executionScope],this.noticePolicySequence(bound,policyCursor),priorPush,this.allowTurnPush(e.destination,bound,executionScope));this.db.exec('COMMIT');} catch(error) {this.db.exec('ROLLBACK');throw error;}
      const panel = this.noticePanel(e.destination, bound, executionScope, session);
      if (e.cardMessageId) {
        const accessMode = this.accessMode(e.destination);
        const work = accessMode === 'interactive' ? await this.service.getWorkState(bound) : null;
        await updateReply(buildSessionPanel(session, panel, work, {
          accessMode,
          externalHolder: this.readExternalHolder(session),
          externallyWorking: this.topicTitleIsRunning(e.destination, bound, executionScope),
          recoveryQuarantined: this.service.store?.recoveryQuarantined(bound) ?? false,
        }));
      } else await reply({ title: '通知设置', ...panel });
      return next;
    }
    if (a.action === 'notifications') {
      if (session.revision !== a.revision || session.control.generation !== a.controlGeneration) throw new Error('stale revision');
      const prior = this.allowTurnPush(e.destination,bound,executionScope);
      const cursor = await this.noticePolicyCursor(bound, true, guard);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT OR REPLACE INTO channel_preferences VALUES (?,?,?,?)').run(e.destination,bound,a.enabled ? 1 : 0,JSON.stringify(a.eventTypes));
        this.turnCards.noticePolicy([e.destination,bound,executionScope],this.noticePolicySequence(bound,cursor),prior,this.allowTurnPush(e.destination,bound,executionScope));
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      await reply({title:'通知设置',text:a.enabled ? '通知已开启' : '通知已暂停',actions:[]});
      return {status:'completed',enabled:a.enabled,eventTypes:a.eventTypes};
    }
    if (a.action === 'models' || a.action === 'legacy_model') {
      if (a.action === 'legacy_model' && a.invalid) { await reply({title:'模型',text:'格式：/model <模型> [思考强度]；发送 /model 查看选项。',actions:[]}); return {status:'guidance'}; }
      if (a.action === 'legacy_model' && a.model) {
        const preferences: Record<string, string> = a.effort ? { reasoningEffort: a.effort } : {};
        const op=await this.service.updateSessionSettings({context:{...current(),channelScope},payload:{model:a.model,preferences}});
        if (needsOperationNotice(op)) await reply(operationCard(op));
        return op;
      }
      const cursor = a.action === 'models' ? a.cursor : undefined;
      const {card,page} = await sessionModelPage(this.service,session,cursor,this.accessMode(e.destination)==='read_only');
      await (cursor ? replyOrUpdate : reply)(card); return page;
    }
    if (a.action === 'rename') {
      const externallyWorking = session.status === 'read_only' &&
        (this.topicTitleIsRunning(e.destination, bound, executionScope) ||
          isExternallyWorking((await this.service.getSnapshot(bound)).value));
      await guard();
      const cleaned = setCustomTopicTitle(this.db, e.destination, bound, a.title);
      const mode = this.accessMode(e.destination);
      const externalHolder = this.readExternalHolder(session);
      const queuedCount = await this.readQueuedCount(bound, mode);
      const activeBackgroundCount = await this.readActiveBackgroundCount(session, externallyWorking);
      await syncTopicRootTitle(this.db, this.port, e.destination, executionScope, session, card => this.stampCard(e.destination, card), guard, {
        externallyWorking,
        accessMode: mode,
        recoveryQuarantined: this.service.store?.recoveryQuarantined(bound) ?? false,
        externalHolder,
        ...(queuedCount !== undefined ? { queuedCount } : {}),
        ...(activeBackgroundCount !== undefined ? { activeBackgroundCount } : {}),
      });
      await reply({ title: '话题标题已更新', text: `已将当前话题标题设为：**${escapeCardMarkdown(cleaned)}**`, actions: [] });
      return { status: 'completed', title: cleaned };
    }
    if (a.action === 'swarm') {
      if (session.native.provider !== 'agy') { await reply(buildSwarmUnsupportedCard()); return {status:'rejected',reason:'unsupported'}; }
      if (this.accessMode(e.destination) === 'read_only') { await reply(buildSwarmReadOnlyAgyCard()); return {status:'rejected',reason:'read_only_binding'}; }
      await reconcileStaleRunning();
      const mode = shouldAutoQueueInput(session) ? 'queue' : 'new';
      const swarmOp = await this.service.submitInput({context:current(),mode,blocks:[{type:'text',text:a.rawText}],
        channelScope});
      if (swarmOp.status === 'queued' || (mode === 'queue' && swarmOp.status === 'received')) {
        await reply(await addQueuedInputActions(this.service,inputConfirmationCard('queue',a.rawText),swarmOp,session,channelScope));
      } else if (swarmOp.status === 'failed' || swarmOp.status === 'unknown') await reply(operationCard(swarmOp));
      return swarmOp;
    }
    let stopTurnId: string | undefined;
    if (a.action === 'stop' && this.service.getTurn) {
      await guard();
      const turn = await this.service.getTurn(bound,a.turnId);
      if (turn && ['completed','failed','interrupted'].includes(turn.status)) {
        const running = a.fallbackCurrent && !a.lockTurn && a.bindingId && a.controlGeneration === session.control.generation
          ? (await this.service.getWorkState(bound)).runningTurns : [];
        if (running.length === 1) stopTurnId = running[0]!.turnId;
        else {
          const labels:Record<string,string> = {completed:'已完成',failed:'已失败',interrupted:'已中断'};
          const text = turn.status === 'interrupted'
            ? `${formatInterruptedTurn(await this.service.inspectTurnResidual?.(bound,a.turnId))}\n未再次发出中断。`
            : `目标轮次${labels[turn.status]}，未再次发出中断。`;
          await reply({title:'中断回复',text,actions:[]});
          return {status:'already_finished',turnStatus:turn.status};
        }
      }
      await guard();
    }
    if ((a.action === 'input' || a.action === 'attachment') && a.mode === 'new') await reconcileStaleRunning();
    const autoQueue = shouldAutoQueueInput(session);
    let op;
    let lockedReleaseGeneration: number | undefined;
    let effectiveInputMode: 'new' | 'queue' | 'steer' | undefined;
    let queuedPreviewText: string | undefined;
    if (a.action === 'input') {
      const isCompactInput = /^\/compact(?:\s|$)/.test(a.text.trim());
      let beforeUsage = null;
      if (isCompactInput) {
        try { beforeUsage = await this.service.getContextUsage?.(bound) ?? null; } catch { beforeUsage = null; }
      }
      effectiveInputMode = a.mode === 'new' && autoQueue ? 'queue' : a.mode;
      queuedPreviewText = a.text;
      op = await this.service.submitInput({context:current(),mode:effectiveInputMode,blocks:[{type:'text',text:a.text}],channelScope});
      if (isCompactInput && op.operationId && op.status !== 'failed') {
        this.turnCards.recordCompactBaseline(
          bound,
          op.operationId,
          beforeUsage,
          op.status === 'queued' || effectiveInputMode === 'queue',
        );
      }
    }
    else if (a.action === 'answer_form') {
      const i = await this.service.getInteraction(a.interactionId);
      if (i.sessionId !== bound) return {status:'rejected',reason:'invalid_or_expired_form'};
      const binding = this.db.prepare('SELECT binding_id FROM channel_bindings WHERE destination=?').get(e.destination) as {binding_id:string};
      let decoded;
      try { decoded=decodeQuestionForm(a,a.fields,i,binding.binding_id,this.accessMode(e.destination) === 'read_only'); }
      catch { await reply({title:'答复未提交',text:'问题已变化、已处理或答复无效，请刷新后重试。',actions:[]}); return {status:'rejected',reason:'invalid_or_expired_form'}; }
      op=await this.service.resolveInteraction({context:this.context(e,bound,decoded.revision,session.control.generation),interactionId:decoded.interactionId,expectedConnectionGeneration:decoded.connectionGeneration,answer:decoded.answer,toolInputDigest:null});
    }
    else if (a.action === 'answer') { const i = await this.service.getInteraction(a.interactionId); if (i.sessionId !== bound) throw new Error('interaction target mismatch'); op = await this.service.resolveInteraction({context:this.context(e,bound,a.revision,session.control.generation),interactionId:a.interactionId,expectedConnectionGeneration:a.connectionGeneration,answer:a.answer,toolInputDigest:a.toolInputDigest}); }
    else if (a.action === 'attachment') {
      if (a.mediaType === 'application/pdf' && a.localPath) {
        effectiveInputMode = a.mode === 'new' && autoQueue ? 'queue' : a.mode;
        const byteSize = a.size ?? a.content.byteLength;
        const promptText = `用户上传了 PDF 附件：${a.name}（${byteSize} 字节）\n本地路径：${a.localPath}\n请使用 read_file 读取该文件。`;
        queuedPreviewText = promptText;
        op = await this.service.submitInput({context:current(),mode:effectiveInputMode,blocks:[{type:'text',text:promptText}],channelScope});
      } else {
        if (session.native.provider === 'agy' && session.capabilities?.send?.status !== 'available') {
          throw new StoreError(contractError('unsupported', 'send unavailable'));
        }
        const stageContext = current();
        this.sessionBinding.recordPending(stageContext.operationId,e,bound,'artifact',a.mode);
        const digest = createHash('sha256').update(a.content).digest('hex');
        op = await this.service.stageInputArtifact({context:stageContext,payload:{name:a.name,mediaType:a.mediaType,size:a.content.byteLength,contentDigest:digest,content:a.content}});
      }
    }
    else { const ctx = this.context(e,bound,a.revision,a.controlGeneration); switch (a.action) {
      case 'stop': op = await this.service.interruptTurn({
        context:{...ctx,channelScope,expectedRevision:a.bindingId ? session.revision : ctx.expectedRevision},
        payload:{turnId:stopTurnId ?? a.turnId},
      }); break;
      case 'control':
        if (a.release) {
          if (e.cardMessageId && a.controlGeneration === session.control.generation && lockedSessionReason(session)) {
            lockedReleaseGeneration = a.controlGeneration;
            this.db.prepare("UPDATE channel_receipts SET result=? WHERE event_id=? AND state='unknown'")
              .run(JSON.stringify({status:'unknown',operationId:ctx.operationId,lockedReleaseGeneration}),e.eventId);
          }
          try {
            op = await this.service.releaseControl({context:ctx,payload:{owner:a.owner}});
          } finally {
            if (lockedReleaseGeneration !== undefined && (!op || op.status === 'failed')) {
              this.db.prepare("UPDATE channel_receipts SET result=NULL WHERE event_id=? AND state='unknown'").run(e.eventId);
              lockedReleaseGeneration = undefined;
            }
          }
        } else {
          // A released AGY session can receive history updates between the two clicks.
          const acquireContext = session.native.provider === 'agy' && session.control.input === 'unavailable'
            ? {...ctx,expectedRevision:session.revision} : ctx;
          op = await this.service.requestControl({context:{...acquireContext,channelScope},payload:{owner:a.owner,strategy:a.strategy}});
        }
        break;
      case 'settings': op = await this.service.updateSessionSettings({context:{...ctx,channelScope},payload:{model:a.model,preferences:a.preferences}}); break;
      case 'cancel':
        this.turnCards.clearCompactBaseline(a.inputId);
        op = await this.service.cancelQueuedInput({context:ctx,payload:{inputId:a.inputId}});
        break;
      case 'archive': op = await this.service.archiveSession({context:{...ctx,channelScope},payload:{archived:a.archived}}); break;
    } }
    if (a.action === 'answer' || a.action === 'answer_form') {
      if (this.channelOptions.onInteractionChanged) this.channelOptions.onInteractionChanged(bound,a.interactionId);
      else await this.refreshInteraction(e.destination,bound,a.interactionId);
      return op;
    }
    if ((a.action === 'cancel' || a.action === 'control') && e.cardMessageId && op.status === 'completed') {
      const currentSession = await this.service.getSession(bound);
      const externalHolder = this.readExternalHolder(currentSession);
      const options = {
        accessMode: this.accessMode(e.destination),
        externallyWorking: this.topicTitleIsRunning(e.destination, bound, executionScope),
        externalHolder,
        recoveryQuarantined: this.service.store?.recoveryQuarantined(bound) ?? false,
        lockedReleaseGeneration: lockedReleaseGeneration ?? null,
        ...(lockedSessionReason(currentSession) ? {canReleaseLockedControl:await this.canManageBinding(e)} : {}),
      };
      await updateReply(buildSessionPanel(currentSession,this.noticePanel(e.destination,bound,executionScope,currentSession),await this.service.getWorkState(bound),options));
    } else if ((a.action === 'input' || (a.action === 'attachment' && a.mediaType === 'application/pdf' && a.localPath)) && (op.status === 'queued' || (effectiveInputMode === 'queue' && op.status === 'received'))) {
      await reply(await addQueuedInputActions(this.service,inputConfirmationCard('queue',queuedPreviewText ?? ''),op,session,channelScope));
    } else if (needsOperationNotice(op) && !await suppressInputFailure(this.service,op)) await reply(operationCard(op));
    return lockedReleaseGeneration === undefined ? op : {...op,lockedReleaseGeneration};
  }
  private async readQuotaSnapshot(allowOfflineFallback: boolean): Promise<AgyQuotaSnapshot | null> {
    if (this.channelOptions.readQuota) {
      try { return await this.channelOptions.readQuota(); } catch { return null; }
    }
    if (!allowOfflineFallback) return null;
    try { return await queryAgyQuota({ offline: true }); } catch { return null; }
  }
  private noticeSettings(destination:string,sessionId:string,scope:string):{paused:boolean;completed:boolean;waiting:boolean;failed:boolean;revision:number} { const row=this.db.prepare('SELECT paused,completed,waiting,failed,revision FROM channel_notice_settings WHERE destination=? AND session_id=? AND binding_scope=?').get(destination,sessionId,scope) as {paused:number;completed:number;waiting:number;failed:number;revision:number}|undefined;const legacy=this.db.prepare('SELECT enabled FROM channel_preferences WHERE destination=? AND session_id=?').get(destination,sessionId) as {enabled:number}|undefined;return row ? {paused:!!row.paused || legacy?.enabled===0,completed:!!row.completed,waiting:!!row.waiting,failed:!!row.failed,revision:row.revision} : {paused:legacy?.enabled===0,completed:true,waiting:true,failed:true,revision:0}; }
  private noticePanel(destination:string,sessionId:string,scope:string,session:Session) {
    const legacy=this.db.prepare('SELECT event_types,enabled FROM channel_preferences WHERE destination=? AND session_id=?').get(destination,sessionId) as {event_types:string;enabled:number}|undefined;
    return noticePanel(session,this.noticeSettings(destination,sessionId,scope),legacy);
  }
  ownsInteractionCard(destination: string, sessionId: string, interactionId: string, messageId: string): boolean {
    return this.binding(destination) === sessionId &&
      this.interactionCards.owns(destination,sessionId,interactionId,messageId,this.bindingScope(destination));
  }
  async refreshInteraction(destination: string, sessionId: string, interactionId: string): Promise<void> {
    const scope = this.bindingScope(destination);
    if (this.binding(destination) !== sessionId) return;
    const notice = this.noticeSettings(destination,sessionId,scope);
    try {
      await this.renderTopicInteraction([destination, sessionId, scope], interactionId, !notice.paused && notice.waiting);
    } catch (error) {
      if (!(error instanceof BindingExpired || error instanceof ReadAuthorizationRevoked)) throw error;
    }
  }
  private async reconcileCards(destination:string, sessionId:string, scope:string): Promise<void> {
    const rows = this.db.prepare('SELECT interaction_id FROM channel_interaction_cards WHERE destination=? AND session_id=? AND binding_scope=?').all(destination,sessionId,scope) as Array<{interaction_id:string}>;
    for (const row of rows) await this.renderTopicInteraction([destination, sessionId, scope], row.interaction_id);
  }
  private renderTopicInteraction(key: [string, string, string], id: string, allowCreate = true): Promise<void> {
    const [destination, sessionId, scope] = key;
    const boundary = this.recoveryBoundary(...key);
    return this.interactionCards.render(destination, sessionId, id, scope, allowCreate, boundary && {
      guard: () => this.checkProjection(key, boundary),
      allows: interaction => allowsRecoveryInteraction(boundary, interaction),
    });
  }
  private allowTurnPush(destination: string, sessionId: string, scope: string): boolean {
    const notice = this.noticeSettings(destination,sessionId,scope);
    const preference = this.db.prepare('SELECT event_types FROM channel_preferences WHERE destination=? AND session_id=?')
      .get(destination,sessionId) as {event_types:string} | undefined;
    const types = preference ? JSON.parse(preference.event_types) as string[] : [];
    return !notice.paused && notice.completed && (!types.length || types.includes('turn.updated'));
  }

  private async noticePolicyCursor(sessionId: string, changed: boolean, guard: () => Promise<void>): Promise<string | undefined> {
    if (!changed) return;
    const cursor = this.service.eventWatermark ? '' : (await this.service.getSnapshot(sessionId)).cursor;
    await guard();
    return cursor;
  }
  private noticePolicySequence(sessionId: string, fallback?: string): number {
    return this.service.eventWatermark?.(sessionId) ?? eventSequence(sessionId, fallback);
  }

  /** Poll using the bound owner's current authorization. Timer wakes share this flight. */
  sync(destination: string): Promise<void> {
    const active = this.topicSyncs.get(destination);
    if (active) return active;
    const work = (async () => { while (await this.syncTopic(destination)) { /* advance the topic cursor */ } })()
      .finally(() => this.topicSyncs.delete(destination));
    this.topicSyncs.set(destination, work);
    return work;
  }

  private readExternalHolder(session: Session): { pid: number; tty?: string } | null {
    if (session.native.provider !== 'agy' || !this.channelOptions.readAgySessionHolder) return null;
    try {
      const holder = this.channelOptions.readAgySessionHolder(session);
      if (!holder || holder.kind !== 'external_cli') return null;
      return { pid: holder.pid, ...(holder.tty ? { tty: holder.tty } : {}) };
    } catch {
      return null;
    }
  }
  private async readQueuedCount(sessionId: string, mode: 'read_only' | 'interactive'): Promise<number | undefined> {
    if (mode !== 'interactive' || typeof this.service.getWorkState !== 'function') return undefined;
    try {
      return (await this.service.getWorkState(sessionId)).queuedInputs.length;
    } catch {
      return undefined;
    }
  }
  private async readActiveBackgroundCount(session: Session, externallyWorking: boolean): Promise<number | undefined> {
    if (externallyWorking || (session.status !== 'idle' && session.status !== 'read_only') ||
        !this.channelOptions.readActiveSubagents) return undefined;
    try {
      const tasks = await this.channelOptions.readActiveSubagents(session);
      return tasks?.filter(task => isSubagentActiveStatus(task.status)).length;
    } catch {
      return undefined;
    }
  }
  private topicTitleIsRunning(destination: string, sessionId: string, scope: string): boolean {
    // The title table may still have the legacy schema until the first title sync.
    const row = this.db.prepare(
      'SELECT * FROM channel_topic_titles WHERE destination=? AND session_id=? AND binding_scope=?',
    ).get(destination, sessionId, scope);
    return (row?.synced_status || (String(row?.synced_title ?? '').startsWith('🔵') ? 'running' : '')) === 'running';
  }

  private async syncTopic(destination: string): Promise<boolean> {
    const row=this.db.prepare('SELECT session_id,binding_id,revision,access_mode FROM channel_bindings WHERE destination=?').get(destination) as {session_id:string;binding_id:string;revision:number;access_mode:'read_only'|'interactive'}|undefined; if(!row) throw new Error('destination is not bound'); const sessionId=row.session_id, scope=JSON.stringify(row);
    const scopeKey: [string, string, string] = [destination, sessionId, scope];
    const recovery = this.recoveryBoundary(...scopeKey);
    const recoveryScopes = this.recoveryBoundaries.get(destination);
    if (recovery) for (const priorScope of recoveryScopes?.keys() ?? []) {
      if (priorScope !== scope) recoveryScopes?.delete(priorScope);
    }
    const syncGuard = () => this.checkProjection(scopeKey, recovery);
    let titleEvidence = !recovery;
    const publishFeedback = (operation: Operation) => publishOperationFeedback(this.db,this.service,this.authorize,scopeKey,operation,syncGuard,
      async session => {
        const externalHolder = this.readExternalHolder(session);
        const lockedRelease = operation.action === 'releaseControl' ? this.db.prepare(`
          SELECT json_extract(r.result,'$.lockedReleaseGeneration') AS generation
          FROM channel_receipts r JOIN channel_inbox_scope s USING (event_id)
          WHERE s.scope=? AND r.state='completed' AND json_extract(r.result,'$.operationId')=?
        `).get(scope, operation.operationId) as { generation: number | null } | undefined : undefined;
        return buildSessionPanel(session,this.noticePanel(destination,sessionId,scope,session),await this.service.getWorkState(sessionId), {
          accessMode: row.access_mode, externalHolder,
          externallyWorking: this.topicTitleIsRunning(destination, sessionId, scope),
          recoveryQuarantined: this.service.store?.recoveryQuarantined(sessionId) ?? false,
          lockedReleaseGeneration: lockedRelease?.generation ?? null,
        });
      },
      (envelope,card,suffix,guard) => this.deliverOrUpdate(envelope,card,suffix,guard,false));
    const syncTitle = async (session: Session, externallyWorking: boolean) => {
      if (!titleEvidence) return;
      const externalHolder = this.readExternalHolder(session);
      const queuedCount = await this.readQueuedCount(sessionId, row.access_mode);
      const activeBackgroundCount = await this.readActiveBackgroundCount(session, externallyWorking);
      await syncGuard();
      await syncTopicRootTitle(
        this.db, this.port, destination, scope, session,
        card => this.stampCard(destination, card), syncGuard,
        {
          externallyWorking,
          accessMode: row.access_mode,
          recoveryQuarantined: this.service.store?.recoveryQuarantined(sessionId) ?? false,
          externalHolder,
          ...(queuedCount !== undefined ? { queuedCount } : {}),
          ...(activeBackgroundCount !== undefined ? { activeBackgroundCount } : {}),
        },
      );
    };
    const reconcileReleasedReadonly = async (session: Session): Promise<boolean> => {
      if (row.access_mode !== 'interactive' ||
          session.status !== 'read_only' || session.control.owner !== null || session.control.input !== 'unavailable') return false;
      if (session.native.provider === 'agy' && session.capabilities?.handoff?.status === 'available') {
        // Keep the recovery card's binding valid until this release generation is superseded.
        const releases = this.db.prepare(`
          SELECT r.event_id AS eventId, r.state, json_extract(r.result,'$.operationId') AS id FROM channel_receipts r
          JOIN channel_inbox_scope s USING (event_id)
          WHERE s.scope=? AND r.state IN ('unknown','completed') AND json_extract(r.result,'$.lockedReleaseGeneration')=?
          ORDER BY r.rowid DESC
        `).all(scope,session.control.generation-1) as {eventId:string;state:string;id:string}[];
        for (const release of releases) {
          const operation = await this.service.getOperation(release.id).catch(error => {
            // The marker can be visible before the core has registered the operation.
            if (release.state === 'unknown' && error instanceof StoreError && error.detail.code === 'invalid_request') return null;
            throw error;
          });
          await syncGuard();
          if (operation?.status === 'completed') {
            // Sync may have passed the completion event before the receipt became visible.
            if (release.state === 'completed' && (!recovery || recovery.operations.has(operation.operationId)) && !this.db.prepare('SELECT 1 FROM channel_deliveries WHERE delivery_id=?')
              .get(`${release.eventId}:reply:update`)) await publishFeedback(operation);
            return false;
          }
        }
      }
      if (!this.channelOptions.autoTakeControlOnInput || this.channelOptions.canReconcileReleasedReadonly?.(session) === false ||
          /disconnect|recovery|unavailable|quarantine|restart/i.test(session.control.reason ?? '')) return false;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const update = this.db.prepare("UPDATE channel_bindings SET access_mode='read_only',binding_id=?,revision=revision+1 WHERE destination=? AND session_id=? AND binding_id=? AND revision=? AND access_mode='interactive'")
          .run(randomUUID(), destination, sessionId, row.binding_id, row.revision);
        if (update.changes) this.captureBindingCut(destination, sessionId, undefined, scope);
        this.db.exec('COMMIT');
        return !!update.changes;
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    };
    const sendSync=async(d:string,card:ChannelCard,id:string)=>{await syncGuard();const result=await this.deliver(d,card,`sync:${payloadDigest([scope,id])}`,syncGuard);await syncGuard();return result;};
    await syncGuard();
    const preference = this.db.prepare('SELECT enabled,event_types FROM channel_preferences WHERE destination=? AND session_id=?').get(destination,sessionId) as {enabled:number;event_types:string} | undefined;
    await this.reconcileCards(destination,sessionId,scope); await syncGuard();
    const notice=this.noticeSettings(destination,sessionId,scope); const allowWaiting=!notice.paused && notice.waiting;
    const eventTypes = preference ? JSON.parse(preference.event_types) as string[] : [];
    const staged = this.db.prepare('SELECT event_id FROM channel_auto_baselines WHERE destination=? AND session_id=? AND binding_scope=?').get(...scopeKey);
    if (staged) { await this.applyAutoBaseline(String(staged.event_id)); await syncGuard(); }
    const readCut = this.db.prepare('SELECT * FROM channel_binding_watermarks WHERE destination=? AND session_id=? AND binding_scope=?');
    const sibling = JSON.stringify({ ...row, access_mode: row.access_mode === 'interactive' ? 'read_only' : 'interactive' });
    const saveCursor = this.db.prepare('INSERT OR REPLACE INTO channel_cursors VALUES (?,?,?,?)');
    const cursors = this.db.prepare('SELECT cursor FROM channel_cursors WHERE destination=? AND session_id=? AND binding_scope=?');
    const savedCursor = cursors.get(...scopeKey)?.cursor as string | undefined;
    const max = this.service.eventWatermark?.(sessionId);
    const consume = parseCursorSeqStrict(savedCursor, sessionId, max ?? Number.MAX_SAFE_INTEGER);
    if (!readCut.get(...scopeKey)) {
      const prior = consume.ok ? consume.seq : savedCursor === undefined ? readCut.get(destination, sessionId, sibling)?.start_event_seq : undefined;
      if (typeof prior === 'number' && prior <= (max ?? Number.MAX_SAFE_INTEGER)) this.insertBindingCut(scopeKey, prior);
    }
    const cut = readCut.get(...scopeKey), startEventSeq = cut?.start_event_seq as number | undefined;
    const opaque = max === undefined && startEventSeq === undefined;
    if (!opaque && savedCursor !== undefined && !consume.ok) return false;
    const replayUntilEventSeq = cut?.replay_completed === 0 ? cut.replay_cutoff_seq as number | null : null;
    const replayIds = new Set<string>(cut?.replay_ids && replayUntilEventSeq !== null ? JSON.parse(String(cut.replay_ids)) : []);
    const provenNewIds = new Set<string>(cut?.auto_mirror_proven_ids ? JSON.parse(String(cut.auto_mirror_proven_ids)) : []);
    const overrides = new Set([...replayIds, ...provenNewIds]), pendingCut = new Set<string>();
    let expiredFrom: number | undefined;
    let more = false;
    let cursor = opaque ? savedCursor ?? cursors.get(destination, sessionId, sibling)?.cursor as string | undefined : consume.ok ? savedCursor : savedCursor === undefined && startEventSeq !== undefined ? encodeCursor(sessionId, startEventSeq) : undefined;
    const fresh = (sequence: number | null | undefined): sequence is number => sequence != null && (!recovery || sequence > recovery.sequence);
    const currentMessages = new Map<Message, boolean>();
    const currentMessageEvidence = (message: Message) => {
      if (!recovery) return true;
      if (!currentMessages.has(message)) currentMessages.set(message, recovery.messageCurrent(message));
      return currentMessages.get(message) === true;
    };
    const messageEvidence = (snapshot: SessionSnapshot, message: Message, after = -1) => {
      const meta = snapshot.messageDeliveryMeta?.[message.messageId];
      return message.sessionId === sessionId && meta?.deliveryEligible === true && fresh(meta.eligibleEventSeq) &&
        meta.eligibleEventSeq > after && currentMessageEvidence(message);
    };
    let recoveryTurns: Set<string> | undefined;
    const turnEvidence = (snapshot: SessionSnapshot, events: readonly Event[]) => {
      if (!recovery) return;
      const ids = new Set<string>();
      const statuses = new Map(snapshot.turns?.map(t => [t.turnId, t.status]));
      const instance = recovery.verifiedInstance();
      for (const turn of snapshot.turns ?? []) {
        if (turn.sessionId === sessionId && turn.status === 'running' && instance && recovery.hostedTurns.get(turn.turnId) === instance) ids.add(turn.turnId);
      }
      for (const t of snapshot.turnProgress?.timing ?? []) {
        if (statuses.get(t.turnId) === 'running' && fresh(t.liveStartSequence) || fresh(t.liveEndSequence) ||
            instance && recovery.hostedTurns.get(t.turnId) === instance && t.liveEndSequence !== null) ids.add(t.turnId);
      }
      for (const t of snapshot.turnProgress?.tools ?? []) {
        if (statuses.get(t.turnId) === 'running' && fresh(t.sequence)) ids.add(t.turnId);
      }
      for (const m of snapshot.messages) {
        if (overrides.has(m.messageId) || (m.role === 'assistant' && m.final || statuses.get(m.turnId) === 'running') &&
            (messageEvidence(snapshot, m) || instance && recovery.hostedTurns.get(m.turnId) === instance && currentMessageEvidence(m))) {
          ids.add(m.turnId || m.messageId);
        }
      }
      for (const e of events) {
        if (e.type !== 'artifact.available' || !fresh(e.sequence)) continue;
        const data = e.data as {turnId?: string; messageId?: string} | null;
        const id = data?.turnId;
        if (id && (this.turnCards.hasSentReply([...scopeKey, id]) ||
          data.messageId && this.turnCards.isExactReplyMessage(scopeKey, data.messageId, true))) ids.add(id);
      }
      return ids;
    };
    const allowedPush = () => this.allowTurnPush(destination,sessionId,scope);
    const remember = this.db.prepare('INSERT OR REPLACE INTO channel_known_messages VALUES (?,?,?,?)');
    const known = this.db.prepare('SELECT revision FROM channel_known_messages WHERE destination=? AND session_id=? AND message_id=?');
    const isKnown = (m: Message) => Number(known.get(destination, sessionId, m.messageId)?.revision ?? -1) >= m.revision;
    const unseen = (m: Message) => overrides.has(m.messageId) || !isKnown(m);
    const settled = (m: Message) => {
      if (!m.final) return;
      pendingCut.delete(m.messageId);
      if (!isKnown(m)) remember.run(destination, sessionId, m.messageId, m.revision);
    };
    const activeMessages = this.db.prepare("SELECT current_message FROM channel_stream_cards WHERE destination=? AND session_id=? AND binding_scope=? AND card_id IS NOT NULL");
    const eligible = (snapshot: SessionSnapshot & { historyBaselineMessageIds?: string[] }, events: readonly Event[]) => {
      const eventSeqs = messageEventSequences(events, snapshot);
      const baselineIds = new Set(snapshot.historyBaselineMessageIds);
      const inFlightIds = new Set(activeMessages.all(...scopeKey).map(r => String(r.current_message)));
      const artifactMessages = new Set(events.flatMap(e => {
        const data = e.data as {messageId?: string; turnId?: string} | null;
        return e.type === 'artifact.available' && fresh(e.sequence) && data?.messageId && data.turnId &&
          (this.turnCards.hasSentReply([...scopeKey, data.turnId]) || this.turnCards.isExactReplyMessage(scopeKey, data.messageId, true))
          ? [data.messageId] : [];
      }));
      return (m: Message) => {
        const id = m.messageId, meta = snapshot.messageDeliveryMeta?.[id];
        if (recovery && artifactMessages.has(id) && currentMessageEvidence(m)) return true;
        if (recovery && !overrides.has(id) && !messageEvidence(snapshot, m) &&
            !(recovery.hostedTurns.has(m.turnId) && recovery.hostedTurns.get(m.turnId) === recovery.verifiedInstance() &&
              currentMessageEvidence(m))) return false;
        if (opaque && meta?.deliveryEligible == null) return !baselineIds.has(id) &&
          !this.turnCards.isBaselinedMessage(scopeKey, id, m.revision);
        return evaluateMessageDelivery(m, meta, {
          startEventSeq: startEventSeq ?? Infinity, replayUntilEventSeq, replayIds, provenNewIds, inFlightIds,
          messageEventSeq: eventSeqs.get(id), baselineIds: meta?.deliveryEligible == null &&
            this.turnCards.isBaselinedMessage(scopeKey, id, m.revision) ? new Set([id]) : baselineIds,
          knownIds: meta?.deliveryEligible == null && isKnown(m) ? new Set([id]) : undefined,
        });
      };
    };
    const isCliReadonly = (session: Session) => this.accessMode(destination) === 'read_only' || session.status === 'read_only';
    const isCliPrompt = (session: Session, message: Message) => message.role === 'user' && message.final &&
      message.source === session.native.provider && isCliReadonly(session) && !this.channelOptions.isBridgeInputTurn?.(sessionId, message.turnId);
    const readonlyPatchIntervalMs = (() => {
      const raw = Number(process.env.FEISHU_PATCH_INTERVAL_MS);
      return Number.isSafeInteger(raw) && raw > 0 ? raw : 2500;
    })();
    const isApiRejectionError = (error: unknown): boolean => {
      const failure = error as { deliveryKind?: string; platformCode?: number } | null;
      return Boolean(
        failure &&
        (failure.deliveryKind === 'api_rejected' ||
          (Number.isInteger(failure.platformCode) && failure.platformCode !== 0)),
      );
    };
    type ReadonlyCardRow = {
      anchor_id: string;
      card_id: string;
      signature: string;
      updated_at: number;
      patch_seq: number;
      baseline_msg_seq: number;
      idle_since: number | null;
      process_input: string;
    };
    type ReadonlyProcess = {
      tools: ReadonlyLiveTurnView['tools'];
      contextUsage?: Exclude<ReadonlyLiveTurnView['contextUsage'], undefined>;
      userMessageId?: string;
    };
    type ReadonlyTerminal = ReadonlyProcess & { turn: Turn; processCardId?: string };
    type ReadonlyRoute = Pick<ReadonlyCardRow, 'anchor_id' | 'baseline_msg_seq'> & {
      reply_turn_id: string;
      terminal_input: string;
      source_turn_ids: string;
    };
    const readonlySlot = this.db.prepare(`SELECT anchor_id,card_id,signature,updated_at,patch_seq,baseline_msg_seq,idle_since,process_input
      FROM channel_readonly_live_cards WHERE destination=? AND session_id=? AND binding_scope=?`);
    const clearReadonlySlot = this.db.prepare(`DELETE FROM channel_readonly_live_cards
      WHERE destination=? AND session_id=? AND binding_scope=? AND anchor_id=?`);
    const readonlyRoutes = this.db.prepare(`SELECT anchor_id,baseline_msg_seq,reply_turn_id,terminal_input,source_turn_ids
      FROM channel_readonly_turn_routes WHERE destination=? AND session_id=? AND binding_scope=?
      ORDER BY baseline_msg_seq DESC,rowid DESC`);
    const saveReadonlyRoute = this.db.prepare(`INSERT INTO channel_readonly_turn_routes VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(destination,session_id,binding_scope,anchor_id)
      DO UPDATE SET terminal_input=excluded.terminal_input,source_turn_ids=excluded.source_turn_ids`);
    const processCreateId = (anchorId: string) => `ro-live-send:${payloadDigest([scope, destination, sessionId, anchorId])}`;
    const anchorStep = (anchorId: string) => /:user-(\d+)$/.exec(anchorId)?.[1];
    const turnScopedMessages = (ordered: readonly Message[], baselineSeq: number, anchorId: string, nextStep?: number): Message[] => {
      const step = anchorStep(anchorId);
      let sawUser = false;
      const candidates: Message[] = [];
      let lo = 0;
      let hi = ordered.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (ordered[mid]!.sequence <= baselineSeq) lo = mid + 1;
        else hi = mid;
      }
      for (let index = lo; index < ordered.length; index++) {
        const m = ordered[index]!;
        const messageStep = /^step-(\d+)$/.exec(m.turnId)?.[1];
        if (messageStep !== undefined && nextStep !== undefined && Number(messageStep) >= nextStep) break;
        if (m.role === 'user') {
          if (step !== undefined && messageStep !== undefined) {
            if (Number(messageStep) > Number(step)) break;
            if (Number(messageStep) < Number(step)) continue;
          }
          if (sawUser || candidates.length) break;
          sawUser = true;
        } else if (m.role === 'assistant' &&
          (step === undefined || messageStep === undefined || Number(messageStep) > Number(step))) {
          candidates.push(m);
        }
      }
      return candidates;
    };
    const syncReadonlyLiveCard = async (
      session: Session,
      snapshot: SessionSnapshot | null,
      events: readonly Event[] = [],
      canDeliver?: (message: Message) => boolean,
      recoveryTurns?: ReadonlySet<string>,
    ): Promise<{ handledIds: Set<string>; skipTurnIds: Set<string>; liveRunning: boolean }> => {
      const handledIds = new Set<string>();
      const skipTurnIds = new Set<string>();
      const result = (liveRunning = false) => ({ handledIds, skipTurnIds, liveRunning });
      this.db.prepare('DELETE FROM channel_readonly_live_cards WHERE destination=? AND binding_scope<>?').run(destination, scope);
      this.db.prepare('DELETE FROM channel_readonly_turn_routes WHERE destination=? AND binding_scope<>?').run(destination, scope);
      const cliReadonly = isCliReadonly(session);
      let live: ReadonlyLiveTurnView | null = null;
      if (cliReadonly && this.channelOptions.readReadonlyLiveTurn) {
        try {
          live = await this.channelOptions.readReadonlyLiveTurn(session);
        } catch {
          live = { state: 'unavailable', anchorId: 'unavailable', running: false, previewText: '', tools: [], activeSubagents: [], signature: 'unavailable' };
        }
      }
      await syncGuard();
      let active = readonlySlot.get(...scopeKey) as ReadonlyCardRow | undefined;
      const routes = readonlyRoutes.all(...scopeKey) as ReadonlyRoute[];
      let liveRunning = live?.state === 'running';
      const hasWork = Boolean(live?.tools.some(tool => tool.tool !== 'thinking' || tool.phase === 'running') || live?.activeSubagents.length);
      const displayLive = liveRunning && (hasWork || Boolean(live?.previewText));
      if (!active && !routes.length && (!cliReadonly || !this.channelOptions.readReadonlyLiveTurn)) return result();
      if (!snapshot && !active && !displayLive) return result(liveRunning);
      const snap = snapshot ?? (await this.service.getSnapshot(sessionId)).value;
      const owns = (entity: { sessionId?: string }) => entity.sessionId === sessionId || opaque && entity.sessionId === undefined;
      const snapshotMessages = snap.messages.filter(owns)
        .sort((a, b) => a.sequence - b.sequence || a.messageId.localeCompare(b.messageId));
      const canDeliverMessage = canDeliver ?? eligible(snap, events);
      const ordered = snapshotMessages.filter(canDeliverMessage);
      await syncGuard();
      const hasNewPrompt = (anchor: string, userMessageId?: string) => {
        const step = anchorStep(anchor);
        return ordered.some(m => m.role === 'user' && (userMessageId ? m.messageId === userMessageId :
          step !== undefined && m.turnId === `step-${step}`) && messageEvidence(snap, m));
      };
      const liveStep = live ? anchorStep(live.anchorId) : undefined;
      const activeUser = active && (JSON.parse(active.process_input) as ReadonlyProcess).userMessageId;
      const prompt = snapshotMessages.findLast(m => m.role === 'user');
      const livePrompt = live && (liveStep !== undefined
        ? snapshotMessages.findLast(m => isCliPrompt(session, m) && m.turnId === `step-${liveStep}`)
        : prompt && isCliPrompt(session, prompt) && (prompt.messageId === activeUser ||
          (events.some(e => owns(e) && e.type === 'message.updated' && e.objectId === prompt.messageId) ||
            messageEvidence(snap, prompt, consume.ok ? consume.seq : startEventSeq ?? Infinity)) &&
          !snapshotMessages.some(m => m.sequence > prompt.sequence && m.role === 'assistant' && m.final && isKnown(m)) &&
          !routes.some(r => `step-${anchorStep(r.anchor_id)}` === prompt.turnId ||
            (JSON.parse(r.terminal_input) as ReadonlyTerminal).userMessageId === prompt.messageId)) ? prompt : undefined);
      const eligiblePrompt = livePrompt && canDeliverMessage(livePrompt) ? livePrompt : undefined;
      const liveAnchor = eligiblePrompt ? `cli-user:${payloadDigest(eligiblePrompt.messageId)}` : live?.anchorId;
      if (recovery && live && !hasNewPrompt(live.anchorId, eligiblePrompt?.messageId)) {
        liveRunning = false;
        live = null;
      }
      if (recovery && active && !hasNewPrompt(active.anchor_id, (JSON.parse(active.process_input) as ReadonlyProcess).userMessageId) &&
          !recoveryTurns?.has(active.anchor_id)) {
        const id = processCreateId(active.anchor_id);
        if (this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(id) &&
            await this.reconcileDelivery(id) === 'sent' && !active.card_id) {
          const cardId = await this.port.lookupMessageId?.(id);
          await syncGuard();
          if (cardId) this.db.prepare(`UPDATE channel_readonly_live_cards SET card_id=?
            WHERE destination=? AND session_id=? AND binding_scope=? AND anchor_id=?`).run(cardId, ...scopeKey, active.anchor_id);
        }
        if (live) clearReadonlySlot.run(...scopeKey, active.anchor_id);
        active = undefined;
      }
      const routesByAnchor = new Map(routes.map(route => [route.anchor_id, route]));
      const anchorSteps = new Set([...routesByAnchor.keys(), active?.anchor_id, live?.anchorId]
        .flatMap(anchor => anchor ? [anchorStep(anchor)] : []).filter(step => step !== undefined));
      const scopedEvents = events.filter(owns);
      const updatedMessages = new Set(scopedEvents.filter(event => event.type === 'message.updated').map(event => event.objectId));
      const eventTurns = new Set<string>();
      for (const e of scopedEvents) {
        if (e.type === 'turn.updated') eventTurns.add(e.objectId);
        else if (e.type === 'artifact.available') {
          const id = (e.data as { turnId?: string } | undefined)?.turnId;
          if (id) eventTurns.add(id);
        }
      }
      const turns = new Map(snap.turns?.filter(owns).map(turn => [turn.turnId, turn]));
      for (const e of scopedEvents) {
        if (e.type !== 'turn.updated' || turns.has(e.objectId)) continue;
        const turn = e.data as Turn | undefined;
        if (turn && isTerminalTurn(turn.status)) turns.set(e.objectId, { ...turn, turnId: e.objectId });
      }
      const timing = new Map(snap.turnProgress?.timing.map(turn => [turn.turnId, turn]));
      const knownHandled = new Set<string>();
      const mark = (messages: readonly Message[], handled: boolean) => {
        for (const m of messages) {
          skipTurnIds.add(m.turnId || m.messageId);
          if (handled && m.final) handledIds.add(m.messageId);
        }
      };
      // AGY history may represent the CLI prompt itself as a completed step.
      if (session.native.provider === 'agy') {
        const assistantTurns = new Set(ordered.filter(m => m.role === 'assistant').map(m => m.turnId || m.messageId));
        for (const m of ordered) {
          const id = m.turnId || m.messageId;
          const status = turns.get(id)?.status;
          if (m.role === 'user' && /^step-\d+$/.test(id) &&
            (cliReadonly || anchorSteps.has(id.slice('step-'.length))) &&
            !assistantTurns.has(id) && status !== 'failed' && status !== 'interrupted') skipTurnIds.add(id);
        }
      }
      const now = Date.now();
      const terminalWithoutReply = (anchorId: string, userMessageId?: string): Turn | undefined => {
        const step = anchorStep(anchorId);
        const prompt = snapshotMessages.find(m => m.role === 'user' && (userMessageId ? m.messageId === userMessageId : m.turnId === `step-${step}`));
        const promptTurnId = prompt?.turnId ?? (step === undefined ? undefined : `step-${step}`);
        // AGY can emit synthetic completed steps for prompts. A failure or interruption
        // is sufficient terminal evidence when it explicitly identifies this anchor.
        return [...turns.values()].find(turn => (turn.status === 'failed' || turn.status === 'interrupted') &&
          (turn.turnId === anchorId || turn.turnId === promptTurnId || prompt && turn.inputId === prompt.messageId));
      };
      const reconcileReadonlyFinalCard = async (
        slot: ReadonlyCardRow | ReadonlyRoute,
        candidates: readonly Message[],
        liveView: ReadonlyLiveTurnView | null,
        route?: ReadonlyRoute,
        releaseWithoutProcess = false,
        defer = false,
      ): Promise<boolean> => {
        const last = candidates.findLast(m => m.final);
        const aliases = new Set<string>(route ? JSON.parse(route.source_turn_ids) as string[] : []);
        const process = 'process_input' in slot ? JSON.parse(slot.process_input) as Partial<ReadonlyProcess> : {};
        const previous = route ? JSON.parse(route.terminal_input) as ReadonlyTerminal : undefined;
        const emptyFailure = terminalWithoutReply(slot.anchor_id, process.userMessageId ?? previous?.userMessageId);
        const sourceId = last ? last.turnId || last.messageId : emptyFailure?.turnId;
        const sourceTurn = emptyFailure ?? (sourceId ? turns.get(sourceId) : undefined);
        const sourceTiming = (sourceTurn && timing.get(sourceTurn.turnId)) ?? (sourceId ? timing.get(sourceId) : undefined);
        const turnId = route?.reply_turn_id ?? sourceId ?? slot.anchor_id;
        if (recoveryTurns && ![turnId, ...(sourceId ? [sourceId] : [])].some(id => recoveryTurns.has(id))) return false;
        const processCardId = 'card_id' in slot ? slot.card_id : previous?.processCardId;
        const terminal: ReadonlyTerminal = {
          ...process,
          ...previous,
          turn: {
            turnId, sessionId,
            status: sourceTurn?.status === 'failed' || sourceTurn?.status === 'interrupted' ? sourceTurn.status : previous?.turn.status ?? 'completed',
            inputId: null, outputIds: [], model: sourceTurn?.model ?? previous?.turn.model ?? null,
            startedAt: sourceTurn?.startedAt && sourceTurn.startedAt !== sourceTurn.endedAt
              ? sourceTurn.startedAt : previous?.turn.startedAt ?? (process.userMessageId && 'updated_at' in slot
                ? new Date(slot.updated_at).toISOString() : null),
            endedAt: sourceTurn?.endedAt ?? previous?.turn.endedAt ?? new Date(now).toISOString(),
          },
          tools: liveView?.tools.length ? liveView.tools : previous?.tools ?? process.tools ?? [],
          ...(!sourceId && processCardId ? { processCardId } : {}),
          ...(liveView?.contextUsage ? { contextUsage: liveView.contextUsage } : {}),
        };
        if (!sourceId) {
          mark(candidates, false);
          if (defer) saveReadonlyRoute.run(...scopeKey, slot.anchor_id, slot.baseline_msg_seq, turnId, JSON.stringify(terminal), '[]');
          return defer;
        }
        for (const m of candidates) if (m.final) aliases.add(m.turnId || m.messageId);
        if (sourceId) aliases.add(sourceId);
        for (const alias of aliases) { knownHandled.add(alias); skipTurnIds.add(alias); }
        skipTurnIds.add(turnId);
        const message = last;
        const key: [...typeof scopeKey, string] = [...scopeKey, turnId];
        const input = {
          ...terminal, key, message, timing: sourceTiming, provider: session.native.provider, isCliReadonly: true, guard: syncGuard,
          exactReply: true,
          ...(processCardId ? { processCardId } : {}),
        };
        let ready = false;
        try {
          const needsFinalization = await this.turnCards.needsFinalization(input, candidates, scopedEvents, recovery ? undefined : expiredFrom,
            candidates.some(m => m.final && unseen(m)), opaque);
          await syncGuard();
          if (needsFinalization) {
            if (terminal.userMessageId) {
              if (!await this.turnCards.syncRoundProcess(input, terminal.userMessageId, candidates.filter(m => m !== last), true)) return false;
              delete input.processCardId;
            }
            saveReadonlyRoute.run(...scopeKey, slot.anchor_id, slot.baseline_msg_seq, turnId, JSON.stringify(terminal), JSON.stringify([...aliases]));
            ready = await this.turnCards.finalizeTurnCard(input);
          } else ready = true;
          mark(candidates, ready);
          return ready;
        } finally {
          if (releaseWithoutProcess && (ready || this.turnCards.hasPendingFinalization(key))) {
            clearReadonlySlot.run(...scopeKey, slot.anchor_id);
          }
        }
      };
      const steps = [...new Set([...anchorSteps].map(Number))].sort((a, b) => a - b);
      const nextSteps = new Map(steps.slice(0, -1).map((step, index) => [step, steps[index + 1]]));
      const scopedMessages = (slot: Pick<ReadonlyCardRow, 'anchor_id' | 'baseline_msg_seq'> & { process_input?: string }, route?: ReadonlyRoute) => {
        const input = slot.process_input ?? route?.terminal_input;
        const userId = input && (JSON.parse(input) as ReadonlyProcess).userMessageId;
        if (userId) {
          const from = snapshotMessages.findIndex(m => m.role === 'user' && m.messageId === userId);
          if (from !== -1) {
            const end = snapshotMessages.findIndex((m, i) => i > from && m.role === 'user');
            const aliases = new Set<string>(route ? JSON.parse(route.source_turn_ids) as string[] : []);
            return snapshotMessages.slice(from + 1, end === -1 ? undefined : end).filter(m => m.role === 'assistant' &&
              (aliases.has(m.turnId || m.messageId) || canDeliverMessage(m)));
          }
        }
        const nextStep = nextSteps.get(Number(anchorStep(slot.anchor_id)));
        if (!route || !this.turnCards.hasSentReply([...scopeKey, route.reply_turn_id])) {
          return turnScopedMessages(ordered, slot.baseline_msg_seq, slot.anchor_id, nextStep);
        }
        const aliases = new Set<string>(JSON.parse(route.source_turn_ids) as string[]);
        return turnScopedMessages(snapshotMessages, slot.baseline_msg_seq, slot.anchor_id, nextStep)
          .filter(m => aliases.has(m.turnId || m.messageId) || canDeliverMessage(m));
      };
      // Resolve late history against the original CLI anchor, including the idle-grace placeholder.
      for (const route of routes) {
        const aliases = JSON.parse(route.source_turn_ids) as string[];
        if (recoveryTurns && ![route.reply_turn_id, ...aliases].some(id => recoveryTurns.has(id))) continue;
        for (const alias of aliases) skipTurnIds.add(alias);
        skipTurnIds.add(route.reply_turn_id);
        if (route.anchor_id === active?.anchor_id) continue;
        const candidates = scopedMessages(route, route)
          .filter(m => !handledIds.has(m.messageId) && !knownHandled.has(m.turnId || m.messageId));
        if (expiredFrom !== undefined || candidates.some(m => m.final && (unseen(m) || updatedMessages.has(m.messageId))) ||
          this.turnCards.hasPendingFinalization([...scopeKey, route.reply_turn_id]) ||
          aliases.some(id => eventTurns.has(id)) || eventTurns.has(route.reply_turn_id)) {
          await reconcileReadonlyFinalCard(route, candidates, null, route);
        }
      }
      const activeProcess = active && JSON.parse(active.process_input) as Partial<ReadonlyProcess> | undefined;
      const activeTerminal = active && terminalWithoutReply(active.anchor_id, activeProcess?.userMessageId);
      if (activeTerminal) skipTurnIds.add(activeTerminal.turnId);

      if (active) {
        const route = routesByAnchor.get(active.anchor_id);
        const matchingLive = activeProcess?.userMessageId ? activeProcess.userMessageId === livePrompt?.messageId : live?.anchorId === active.anchor_id;
        const finishing = route || activeTerminal || !liveRunning || !matchingLive;
        let releaseWithoutProcess = false;
        // A previous request can have reached Feishu before its returned message ID was journaled.
        const id = processCreateId(active.anchor_id);
        const delivery = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(id);
        if (!active.card_id && delivery) {
          const receipt = delivery.state === 'sent' ? 'sent' : await this.port.lookupDelivery?.(id) ?? 'unknown';
          await syncGuard();
          if (receipt === 'sent') {
            const cardId = await this.port.lookupMessageId?.(id);
            await syncGuard();
            if (cardId) {
              this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(id);
              this.db.prepare(`UPDATE channel_readonly_live_cards SET card_id=? WHERE destination=? AND session_id=? AND binding_scope=?`).run(cardId, ...scopeKey);
              active = { ...active, card_id: cardId };
            }
          } else if (receipt === 'not_sent') {
            this.db.prepare("DELETE FROM channel_deliveries WHERE delivery_id=? AND state='unknown'").run(id);
          }
          if (receipt !== 'not_sent' && !active.card_id) {
            if (!finishing) {
              mark(scopedMessages(active), false);
              return result(liveRunning);
            }
            releaseWithoutProcess = true;
          }
        }
        if (live?.state === 'unavailable' && !activeTerminal && !route && !releaseWithoutProcess) {
          mark(scopedMessages(active), false);
          return result();
        }
        if (finishing) {
          const candidates = scopedMessages(active, route);
          releaseWithoutProcess ||= !!activeProcess?.userMessageId;
          const defer = Boolean(liveRunning && liveAnchor && liveAnchor !== active.anchor_id && !matchingLive);
          const ready = await reconcileReadonlyFinalCard(active, candidates, matchingLive ? live : null, route, releaseWithoutProcess, defer);
          if (!ready && readonlySlot.get(...scopeKey)) return result(liveRunning);
          if (!releaseWithoutProcess || defer) {
            clearReadonlySlot.run(...scopeKey, active.anchor_id);
          }
          if (activeTerminal && matchingLive) return result();
          active = undefined;
        }
      }
      if (!liveRunning || !live || !liveAnchor || routesByAnchor.has(liveAnchor)) return result(liveRunning);
      if (!active && (!displayLive || !allowedPush())) return result(liveRunning);
      if (!active) {
        // Capture already delivered output only. New intermediate DONE steps may be present on this very poll.
        const baselineSeq = Math.max(-1, ...ordered.filter(m => m.role === 'assistant' && m.final &&
          !unseen(m)).map(m => m.sequence));
        this.db.prepare(`INSERT OR IGNORE INTO channel_readonly_live_cards
          (destination,session_id,binding_scope,anchor_id,card_id,signature,updated_at,baseline_msg_seq,process_input)
          VALUES (?,?,?,?,'','',?,?,?)`).run(...scopeKey, liveAnchor, now, baselineSeq,
          JSON.stringify(eligiblePrompt ? { userMessageId: eligiblePrompt.messageId } : {}));
        active = readonlySlot.get(...scopeKey) as ReadonlyCardRow;
      }
      const processInput = JSON.parse(active.process_input) as Partial<ReadonlyProcess>;
      const userMessageId = processInput.userMessageId ?? eligiblePrompt?.messageId;
      if (userMessageId && !processInput.userMessageId) {
        active.process_input = JSON.stringify({ ...processInput, userMessageId });
        this.db.prepare(`UPDATE channel_readonly_live_cards SET process_input=? WHERE destination=? AND session_id=? AND binding_scope=?`)
          .run(active.process_input, ...scopeKey);
      }
      const liveMessages = scopedMessages(active);
      mark(liveMessages, false);
      if (active.idle_since !== null) {
        this.db.prepare(`UPDATE channel_readonly_live_cards SET idle_since=NULL WHERE destination=? AND session_id=? AND binding_scope=?`).run(...scopeKey);
      }
      if (userMessageId && allowedPush()) {
        const preview: Message | undefined = live.previewText ? { messageId: `cli-preview:${userMessageId}`, sessionId,
          turnId: active.anchor_id, role: 'assistant', blocks: [{ type: 'text', text: live.previewText }],
          sequence: 0, revision: 0, final: false, source: 'readonly_live' } : undefined;
        const liveTools = live.tools.map(tool => ({ ...tool, turnId: active!.anchor_id }));
        await this.turnCards.syncRoundProcess({ key: [...scopeKey, active.anchor_id], provider: session.native.provider,
          message: preview, tools: liveTools, activeSubagents: live.activeSubagents, isCliReadonly: true, guard: syncGuard,
          ...(active.card_id ? { processCardId: active.card_id } : {}),
          timing: { turnId: active.anchor_id, startedMs: active.updated_at, endedMs: null, liveStartSequence: null, liveEndSequence: null },
          ...(live.contextUsage ? { contextUsage: live.contextUsage } : {}),
        }, userMessageId, preview ? [...liveMessages, preview] : liveMessages);
        const stored = JSON.stringify({ userMessageId, tools: liveTools, ...(live.contextUsage ? { contextUsage: live.contextUsage } : {}) });
        if (active.process_input !== stored) this.db.prepare(`UPDATE channel_readonly_live_cards SET process_input=?
          WHERE destination=? AND session_id=? AND binding_scope=?`).run(stored, ...scopeKey);
        return result(liveRunning);
      }
      if (!active.card_id && !hasWork && (!live.previewText || now - active.updated_at < PROCESS_CARD_TEXT_DELAY_MS)) return result(liveRunning);
      if (active.card_id && (active.signature === live.signature || now - active.updated_at < readonlyPatchIntervalMs)) return result(liveRunning);
      if (!allowedPush()) return result(liveRunning);

      const process = JSON.stringify({ tools: live.tools, ...(live.contextUsage ? { contextUsage: live.contextUsage } : {}) });
      this.db.prepare(`UPDATE channel_readonly_live_cards SET process_input=? WHERE destination=? AND session_id=? AND binding_scope=?`)
        .run(process, ...scopeKey);
      const card = this.stampCard(destination, turnProcessCard({
        provider: session.native.provider, status: 'running', schema: '2.0', duration: null, files: [],
        message: live.previewText ? {
          messageId: live.anchorId, sessionId, turnId: live.anchorId, role: 'assistant',
          blocks: [{ type: 'text', text: live.previewText }], sequence: 0, revision: 0, final: false, source: 'readonly_live',
        } : undefined,
        tools: live.tools, turnId: live.anchorId, activeSubagents: live.activeSubagents, isCliReadonly: true,
        ...(live.contextUsage ? { contextUsage: live.contextUsage } : {}),
      }));
      const nextSeq = Number(active.patch_seq) + 1;
      const id = active.card_id
        ? `ro-live-upd:${payloadDigest([scope, destination, sessionId, active.card_id, nextSeq])}`
        : processCreateId(live.anchorId);
      if (!this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?, 'unknown')").run(id).changes) {
        // A repeated PATCH to the same process card is safe after an ambiguous transport failure.
        if (active.card_id) this.db.prepare(`UPDATE channel_readonly_live_cards SET patch_seq=? WHERE destination=? AND session_id=? AND binding_scope=?`).run(nextSeq, ...scopeKey);
        return result(liveRunning);
      }
      let cardId = active.card_id;
      try {
        await syncGuard();
        if (cardId) await this.port.update(destination, cardId, card, id, syncGuard);
        else cardId = await this.port.send(destination, card, id, syncGuard) ?? '';
      } catch (error) {
        if (!isApiRejectionError(error)) throw error;
        this.db.prepare("DELETE FROM channel_deliveries WHERE delivery_id=? AND state='unknown'").run(id);
        return result(liveRunning);
      }
      await syncGuard();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(id);
        this.db.prepare(`UPDATE channel_readonly_live_cards SET card_id=?,signature=?,updated_at=?,patch_seq=?
          WHERE destination=? AND session_id=? AND binding_scope=?`).run(cardId, live.signature, now, nextSeq, ...scopeKey);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      return result(liveRunning);
    };
    const deliverCliPrompts = async (snapshot: SessionSnapshot, candidates: readonly Message[]) => {
      const { session } = snapshot;
      if (!isCliReadonly(session) || !candidates.length) return;
      const ordered = [...candidates].sort((a, b) => a.sequence - b.sequence || a.messageId.localeCompare(b.messageId));
      for (const message of ordered) {
        if (!unseen(message) || !isCliPrompt(session, message)) continue;
        const rawText = message.blocks
          .map(block => (block.type === 'text' ? block.text : `[附件 ${block.artifactId}]`))
          .join('\n')
          .trim();
        if (!rawText) {
          settled(message);
          continue;
        }
        const chars = [...rawText];
        const body = chars.length > 1500 ? `${chars.slice(0, 1480).join('').trimEnd()}…（完整内容见 /history）` : rawText;
        const deliveryId = `cli-prompt:${payloadDigest([scope, destination, sessionId, message.messageId])}`;
        await syncGuard();
        const claim = this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?, 'unknown')");
        const sent = this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?");
        let claimed = claim.run(deliveryId).changes;
        if (!claimed && this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(deliveryId)?.state !== 'sent') {
          const remote = await this.port.lookupDelivery?.(deliveryId);
          await syncGuard();
          if (remote === 'sent') sent.run(deliveryId);
          else if (remote === 'not_sent') {
            this.db.prepare("DELETE FROM channel_deliveries WHERE delivery_id=? AND state='unknown'").run(deliveryId);
            claimed = claim.run(deliveryId).changes;
            if (!claimed) continue;
          } else continue;
        }
        if (claimed) {
          const providerLabel = providerDisplayLabel(session.native.provider);
          const { statusLabel } = projectSessionPresentation(session, {
            accessMode: row.access_mode,
            externalHolder: this.readExternalHolder(session),
            externallyWorking: isExternallyWorking(snapshot),
            recoveryQuarantined: this.service.store?.recoveryQuarantined(sessionId) ?? false,
          });
          const cliCard: ChannelCard = {
            schema: '2.0',
            title: `💻 CLI 指令 · ${providerLabel} · ${statusLabel}`,
            template: 'blue',
            text: `${body}\n\n---\n**会话状态**：${statusLabel}（电脑终端发起 · 发消息可自动接管续聊）`,
            actions: [{ label: '查看状态', value: { action: 'panel' } }],
          };
          await this.port.send(destination, this.stampCard(destination, cliCard), deliveryId, syncGuard);
          await syncGuard();
          sent.run(deliveryId);
        }
        settled(message);
      }
    };
    const deliverMessages = async (snapshot: SessionSnapshot, events: readonly Event[]) => {
      const canDeliver = eligible(snapshot, events);
      recoveryTurns = turnEvidence(snapshot, events);
      const progress = snapshot.turnProgress?.timing ?? [];
      const consumed = consume.ok ? consume.seq : startEventSeq ?? Infinity;
      if (recovery && (progress.some(t => [t.liveStartSequence, t.liveEndSequence].some(seq => fresh(seq) && seq > consumed)) ||
          events.some(e => e.type === 'operation.received' && fresh(e.sequence) && !e.objectId.startsWith('restore:')) ||
          snapshot.messages.some(m => (m.role === 'user' || recoveryTurns?.has(m.turnId || m.messageId)) &&
            messageEvidence(snapshot, m, consumed)))) {
        titleEvidence = true;
      }
      const push = { ...snapshot, messages: snapshot.messages.filter(m => m.sessionId === sessionId && canDeliver(m)) };
      for (const m of push.messages) if (overrides.has(m.messageId) &&
        (m.role === 'assistant' || isCliPrompt(push.session, m))) pendingCut.add(m.messageId);
      await deliverCliPrompts(snapshot, push.messages);
      const ro = await syncReadonlyLiveCard(push.session, snapshot, events, canDeliver, recoveryTurns);
      const candidates = push.messages.filter(m => m.role === 'assistant' && unseen(m) && !ro.handledIds.has(m.messageId));
      const handled = await this.turnCards.sync(scopeKey, snapshot, events, candidates, allowedPush, recovery ? undefined : expiredFrom, {
        isCliReadonly: isCliReadonly(push.session), skipTurnIds: ro.skipTurnIds, eligible: canDeliver, startEventSeq, opaque,
        recoveryTurns, replayIds, guard: syncGuard,
      });
      await syncGuard();
      if (recovery) for (const [id, instance] of recovery.hostedTurns) {
        const key = [...scopeKey, id] as [string, string, string, string];
        if (!snapshot.turns?.some(t => t.turnId === id && isTerminalTurn(t.status)) ||
            !this.turnCards.hasSentReply(key) || this.turnCards.hasPendingFinalization(key)) continue;
        this.db.prepare(`DELETE FROM channel_notice_markers WHERE destination=? AND session_id=? AND binding_scope=?
          AND category='recovery_hosted_turn' AND object_key=?`).run(...scopeKey, JSON.stringify([id, instance]));
        recovery.hostedTurns.delete(id);
      }
      for (const m of snapshot.messages) if ((m.sessionId === sessionId || opaque && m.sessionId === undefined) &&
        (handled.has(m.messageId) || ro.handledIds.has(m.messageId))) settled(m);
      return ro.liveRunning;
    };
    if (cursor) {
      const events = await this.service.subscribeEvents(sessionId,cursor,100); await syncGuard();
      if (events.status === 'events') {
        if (savedCursor && events.events.length === 0 && events.cursor === cursor) {
          const hasPendingCards = this.turnCards.hasPendingWork(scopeKey);
          const hasInteractionCards = Boolean(
            this.db.prepare('SELECT 1 FROM channel_interaction_cards WHERE destination=? AND session_id=? AND binding_scope=? LIMIT 1')
              .get(destination, sessionId, scope),
          );
          const hasReadonlyLiveCard = Boolean(
            this.db.prepare('SELECT 1 FROM channel_readonly_live_cards WHERE destination=? AND session_id=? AND binding_scope=? LIMIT 1')
              .get(destination, sessionId, scope),
          );
          if (!overrides.size && replayUntilEventSeq === null && !hasPendingCards && !hasInteractionCards && !hasReadonlyLiveCard) {
            const session = await this.service.getSession(sessionId); await syncGuard();
            const hasPendingCli = isCliReadonly(session) && this.db.prepare(
              "SELECT 1 FROM channel_deliveries WHERE state='unknown' AND delivery_id GLOB 'cli-prompt:*' LIMIT 1"
            ).get();
            if (!hasPendingCli) {
              if (recovery) return reconcileReleasedReadonly(session);
              const { liveRunning } = await syncReadonlyLiveCard(session, null);
              const externallyWorking = session.status === 'read_only' && (liveRunning ||
                (this.topicTitleIsRunning(destination, sessionId, scope) &&
                  isExternallyWorking((await this.service.getSnapshot(sessionId)).value)));
              await syncTitle(session, externallyWorking);
              return reconcileReleasedReadonly(session);
            }
          }
        }
        const snapshot=await this.service.getSnapshot(sessionId); await syncGuard();
        for (const i of snapshot.value.interactions) await this.renderTopicInteraction(scopeKey, i.interactionId, allowWaiting);
        const deliveryEvents = events.events;
        const liveRunning = await deliverMessages(snapshot.value, deliveryEvents);
        await syncTitle(snapshot.value.session, liveRunning || isExternallyWorking(snapshot.value));
        if (await reconcileReleasedReadonly(snapshot.value.session)) return true;
        let retryCount=0; let firstRetry='';
        const visible=deliveryEvents.filter(event=>!eventTypes.length || eventTypes.includes(event.type));
        const hasTurnFailure=visible.some(event=>event.type==='turn.updated' && (event.data as {status?:string}|null)?.status==='failed');
        for (const event of deliveryEvents) {
          await syncGuard();
          if (recovery) {
            if (!fresh(event.sequence)) continue;
            if (event.type === 'operation.received' && !event.objectId.startsWith('restore:')) recovery.operations.add(event.objectId);
            if (event.type.startsWith('operation.') && !recovery.operations.has(event.objectId)) continue;
            if (event.type === 'session.updated' || event.type === 'turn.updated' && !recoveryTurns?.has(event.objectId)) continue;
          }
          if (event.type === 'message.updated' || event.type === 'tool.updated' || event.type === 'artifact.available') continue;
        // The reply card presents terminal status. Interruption feedback also reports residual background work.
        const turnStatus = event.type === 'turn.updated' ? (event.data as {status?: Turn['status']} | undefined)?.status : undefined;
        if (turnStatus === 'completed' || turnStatus === 'failed') continue;
          const data=event.data && typeof event.data==='object' ? event.data as Record<string,unknown> : {};
          const op=event.type.startsWith('operation.') ? operationFromReceipt(data) : null;
          if (op && await suppressInputFailure(this.service,op)) continue;
          if (op) await publishFeedback(op);
          const statusValue=typeof data.status==='string' ? data.status : ''; const stopTurn=typeof data.turnId==='string'?data.turnId:event.objectId; const explicitStop=event.type==='turn.updated' && statusValue==='interrupted' && !!await this.service.hasStopRequest?.(sessionId,stopTurn); await syncGuard(); if((notice.paused || (eventTypes.length && !eventTypes.includes(event.type))) && !explicitStop) continue; const opId=typeof data.operationId==='string'?data.operationId:event.objectId; const previousOp=event.type.startsWith('operation.') ? this.db.prepare('SELECT state FROM channel_notice_operation_states WHERE destination=? AND session_id=? AND binding_scope=? AND operation_id=?').get(destination,sessionId,scope,opId) as {state:string}|undefined : undefined; if((event.type==='operation.unknown' && previousOp && previousOp.state!=='unknown') || (event.type==='operation.completed' && previousOp?.state==='completed')) continue; const resolvingUnknown=previousOp?.state==='unknown' && ['operation.failed','operation.completed'].includes(event.type); const resolving=event.type==='operation.completed' && resolvingUnknown; const category = event.type.startsWith('interaction.') || (event.type==='session.updated' && ['waiting_question','waiting_approval'].includes(statusValue)) ? 'waiting' : (resolving || event.type==='provider.api_retry' || event.type==='provider.usage_limit' || event.type==='adapter.stream_failed' || event.type==='operation.unknown' || event.type==='operation.failed' || (event.type==='turn.updated' && ['failed','interrupted'].includes(statusValue)) || (event.type==='session.updated' && statusValue==='failed')) ? 'failed' : (event.type==='turn.updated' && statusValue==='completed') ? 'completed' : null; if(category && !explicitStop && (notice.paused || !notice[category])) continue;
          if (!opaque && turnStatus === 'interrupted' && !explicitStop && !snapshot.value.turnProgress?.timing.some(t =>
            t.turnId === stopTurn && (t.liveEndSequence ?? -1) > (startEventSeq ?? Infinity))) continue;
          if (event.type === 'provider.api_retry') { retryCount++; firstRetry ||= event.eventId; continue; }
          if (event.type === 'provider.usage_limit' && (data.status === 'rejected' || data.status === 'allowed_warning')) { await sendSync(destination,{title:'额度提示',text:data.status === 'rejected' ? '模型服务报告额度不足或受到限额，请稍后恢复后再使用。' : '模型服务提示额度接近限制，当前仍可继续。',actions:[]},`event:${destination}:${sessionId}:${event.eventId}`); continue; }
          if (event.type === 'provider.usage_available' && data.status === 'allowed') { await sendSync(destination,{title:'额度提示',text:'模型服务报告本次额度检查结果：可用。',actions:[]},`event:${destination}:${sessionId}:${event.eventId}`); continue; }
          const status=typeof data.status==='string' ? data.status : '';
          if(event.type==='session.updated' && !['waiting_question','waiting_approval'].includes(status)) this.db.prepare("DELETE FROM channel_notice_markers WHERE destination=? AND session_id=? AND binding_scope=? AND category='waiting'").run(destination,sessionId,scope);
          // Pending interaction cards above already present the question or approval.
          if (event.type==='interaction.created') continue;
          if (event.type==='operation.completed' && !resolving && typeof data.action==='string' && SUPPRESSED_COMPLETED_ACTIONS.has(data.action)) continue;
          if (event.type==='session.updated' && status==='failed' && hasTurnFailure) continue;
          const waitingSession=event.type==='session.updated' && ['waiting_question','waiting_approval'].includes(status);
          if (waitingSession && (snapshot.value.session.status!==status || snapshot.value.interactions.some(i=>['awaiting_answer','answer_pending_delivery'].includes(i.status) && (status==='waiting_approval' ? i.kind==='approval' : i.kind!=='approval')))) continue;
          const critical=event.type==='operation.failed' || event.type==='operation.unknown' || event.type==='operation.completed' || (event.type==='turn.updated' && ['failed','interrupted'].includes(status)) || (event.type==='session.updated' && ['failed','waiting_question','waiting_approval'].includes(status));
          if (critical) {
            const statusText:Record<string,string>={failed:'运行失败，未形成完整回复',interrupted:'本轮回复已中断，未形成完整回复；后台任务是否终止尚未确认',waiting_question:'等待回答',waiting_approval:'等待审批'};
            const waitingHint=this.accessMode(destination)==='read_only' && (snapshot.value.session.native.provider==='claude' || snapshot.value.session.native.provider==='agy') && ['waiting_question','waiting_approval'].includes(status) ? '；外部终端会话若仅同步等待状态，请回原终端处理。' : '';
            let card=event.type.startsWith('operation.') && typeof data.action==='string' && typeof data.status==='string' ? operationCard(data as unknown as import('./contracts.js').Operation) : {title:'会话更新',text:(statusText[status] ?? '会话状态已更新')+waitingHint,actions:[]}; if(event.type==='turn.updated' && status==='interrupted') {const turnId=typeof data.turnId==='string'?data.turnId:event.objectId; await syncGuard(); const residual=await this.service.inspectTurnResidual?.(sessionId,turnId);await syncGuard();card={...card,text:formatInterruptedTurn(residual)};}
            const linked=data.result && typeof data.result==='object' ? data.result as {kind?:string;turnId?:string} : undefined; const objectKey=category==='waiting' ? `${event.objectId}:${status}` : linked?.kind==='turn' && linked.turnId ? linked.turnId : event.type==='turn.updated' ? (typeof data.turnId==='string'?data.turnId:event.objectId) : event.objectId; const noticeKey=category==='failed' ? `${objectKey}:${status || event.type}` : objectKey; const exists=category && this.db.prepare('SELECT 1 FROM channel_notice_markers WHERE destination=? AND session_id=? AND binding_scope=? AND category=? AND object_key=?').get(destination,sessionId,scope,category,noticeKey); if(exists && !resolvingUnknown) continue;
            if(resolvingUnknown) {const old=this.db.prepare('SELECT message_id FROM channel_notice_operation_cards WHERE destination=? AND session_id=? AND binding_scope=? AND operation_id=?').get(destination,sessionId,scope,opId) as {message_id:string|null}|undefined; if(!old?.message_id) continue; const delivery=`operation-resolution:${payloadDigest([scope,destination,sessionId,opId,event.type])}`; if(!this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?, 'unknown')").run(delivery).changes) continue; await syncGuard();await this.port.update(destination,old.message_id,this.stampCard(destination,card),delivery,syncGuard);await syncGuard();this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(delivery);} else {const messageId=await sendSync(destination,card,`event:${destination}:${sessionId}:${event.eventId}`); if(event.type==='operation.unknown') this.db.prepare('INSERT OR REPLACE INTO channel_notice_operation_cards VALUES (?,?,?,?,?)').run(destination,sessionId,scope,opId,messageId ?? null);}  if(category) this.db.prepare('INSERT OR IGNORE INTO channel_notice_markers VALUES (?,?,?,?,?)').run(destination,sessionId,scope,category,noticeKey); if(event.type==='operation.unknown' || event.type==='operation.failed' || resolving) this.db.prepare('INSERT OR REPLACE INTO channel_notice_operation_states VALUES (?,?,?,?,?)').run(destination,sessionId,scope,opId,event.type.slice('operation.'.length));
          }
        }
        if (retryCount) { await syncGuard(); await sendSync(destination,{title:'连接重试',text:`模型服务正在重试（本次收到 ${retryCount} 次重试通知）。`,actions:[]},`retry:${destination}:${sessionId}:${firstRetry}:${events.cursor}`); }
        more = events.events.length === 100 && cursor !== events.cursor;
        cursor = events.cursor;
      } else { expiredFrom = consume.ok ? consume.seq : startEventSeq; cursor = undefined; }
    }
    if (!cursor) {
      const snapshot = await this.service.getSnapshot(sessionId); await syncGuard();
      if (savedCursor === undefined && !opaque && startEventSeq === undefined) {
        const bootstrap = parseCursorSeqStrict(snapshot.cursor, sessionId, this.service.eventWatermark?.(sessionId) ?? Number.MAX_SAFE_INTEGER);
        if (!bootstrap.ok) throw new Error('invalid binding bootstrap cursor');
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.insertBindingCut(scopeKey, bootstrap.seq);
          saveCursor.run(destination, sessionId, snapshot.cursor, scope);
          this.db.exec('COMMIT');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
        await syncTitle(snapshot.value.session, isExternallyWorking(snapshot.value));
        for (const i of snapshot.value.interactions) await this.renderTopicInteraction(scopeKey, i.interactionId, allowWaiting);
        return false;
      }
      if (opaque && !savedCursor) {
        this.turnCards.baseline(scopeKey, snapshot.cursor, snapshot.value.messages);
        saveCursor.run(destination,sessionId,snapshot.cursor,scope);
      }
      const liveRunning = await deliverMessages(snapshot.value, []);
      await syncTitle(snapshot.value.session, liveRunning || isExternallyWorking(snapshot.value));
      if (await reconcileReleasedReadonly(snapshot.value.session)) return true;
      for (const i of snapshot.value.interactions) await this.renderTopicInteraction(scopeKey, i.interactionId, allowWaiting);
      cursor = snapshot.cursor;
    }
    await syncGuard();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (opaque || startEventSeq !== undefined) saveCursor.run(destination,sessionId,cursor,scope);
      const reached = parseCursorSeqStrict(cursor, sessionId, this.service.eventWatermark?.(sessionId) ?? Number.MAX_SAFE_INTEGER);
      if (replayUntilEventSeq !== null && reached.ok && reached.seq >= replayUntilEventSeq && ![...pendingCut].some(id => replayIds.has(id))) {
        this.db.prepare('UPDATE channel_binding_watermarks SET replay_completed=1,replay_ids=NULL WHERE destination=? AND session_id=? AND binding_scope=?').run(...scopeKey);
      }
      if (provenNewIds.size && ![...pendingCut].some(id => provenNewIds.has(id))) {
        this.db.prepare('UPDATE channel_binding_watermarks SET auto_mirror_proven_ids=NULL WHERE destination=? AND session_id=? AND binding_scope=?').run(...scopeKey);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return more && !this.closed;
  }
}
