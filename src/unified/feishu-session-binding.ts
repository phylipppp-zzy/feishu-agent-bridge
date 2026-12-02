import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { UnifiedService } from './adapter.js';
import { formatInlineCode, shortenHomePath } from './card-formatters.js';
import { shouldAutoQueueInput, type Operation, type Session, type WriteContext } from './contracts.js';
import { operationCard, providerDisplayLabel, sessionCard, type ChannelCard } from './feishu-cards.js';
import type { Authorize, AuthorizeBindingAdmin, ChannelAction, FeishuPort, TrustedEnvelope } from './feishu-channel.js';
import { needsOperationNotice, operationFromReceipt, pendingSessionAuthorization } from './feishu-operation-notices.js';
import type { NewSessionDraft, NewSessionDrafts } from './new-session-drafts.js';
import { deriveTitleFromInputBlocks, isGenericSessionTitle } from './session-title.js';
import { BindingExpired, ReadAuthorizationRevoked, recordNewTopicRootTitle, topicRootCard, type TopicRootCardOptions } from './topic-title-sync.js';

type AccessMode = 'read_only' | 'interactive';
type UpgradeInputMode = 'new' | 'queue' | 'steer';
type Guard = () => Promise<void>;
type Reply = (card: ChannelCard, suffix?: string) => Promise<string | void>;
type BindingRow = { session_id: string; owner_source: string; owner_subject: string; access_mode: AccessMode };
type PendingRow = {
  operation_id: string;
  destination: string;
  session_id: string | null;
  kind: 'session' | 'artifact';
  mode: AccessMode | 'new' | 'queue' | 'steer' | null;
  state: string;
  envelope: string;
  scope: string;
};
type Delivery = {
  delivery_id: string;
  operation_id: string;
  destination: string;
  session_id: string;
  scope: string;
  envelope: string;
  card: string;
  state: string;
};
type ChannelAccess = {
  scope(destination: string): string;
  binding(destination: string): string | null;
  accessMode(destination: string): AccessMode;
  context(envelope: TrustedEnvelope, targetId: string, revision: number, generation: number): WriteContext;
  checkBinding(destination: string, sessionId: string, scope: string): Promise<void>;
  deliver(destination: string, card: ChannelCard, id: string, guard?: Guard): Promise<string | void>;
  stamp(destination: string, card: ChannelCard): ChannelCard;
  bindingChanged?(destination: string, sessionId: string, snapshotCursor?: string, priorScope?: string): void;
  handle(envelope: TrustedEnvelope, action: ChannelAction): Promise<unknown>;
};

const pendingQuery = `
  SELECT p.*,a.envelope,s.scope FROM channel_pending p
  JOIN channel_pending_actors a USING(operation_id)
  JOIN channel_pending_scope s USING(operation_id)
`;

function isExpiredCard(error: unknown): boolean {
  const failure = error as { platformCode?: unknown; code?: unknown; message?: unknown; response?: { data?: { code?: unknown; msg?: unknown } } } | null;
  const code = String(failure?.platformCode ?? failure?.response?.data?.code ?? failure?.code);
  return code === '230031' || code === '230011'
    || [error, failure?.message, failure?.response?.data?.msg].some(value => typeof value === 'string'
      && /\b(message (?:recalled|deleted|expired)|invalid message_id)\b/i.test(value));
}

function upgradeAttachUncertain(code: string | undefined): boolean {
  return code === 'outcome_unknown' || code === 'temporarily_unavailable';
}

export class FeishuSessionBinding {
  private readonly advancing = new Map<string, Promise<Operation | null>>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly registeringDrafts = new Map<string, Promise<Operation | undefined>>();
  private readonly attachingUpgrades = new Set<string>();
  private readonly submittingUpgrades = new Map<string, Promise<Operation | null>>();
  private readonly submittingFirstPrompts = new Map<string, Promise<Operation | null>>();
  private readonly recoveryDeliveries = new Set<string>();
  private readonly recoveryPending = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly service: UnifiedService,
    private readonly port: FeishuPort,
    private readonly authorize: Authorize,
    private readonly authorizeBindingAdmin: AuthorizeBindingAdmin | undefined,
    private readonly channel: ChannelAccess,
    private readonly drafts: NewSessionDrafts,
  ) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS channel_pending_destination ON channel_pending(destination,state);
      CREATE TABLE IF NOT EXISTS channel_binding_deliveries (
        delivery_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, destination TEXT NOT NULL,
        session_id TEXT NOT NULL, scope TEXT NOT NULL, envelope TEXT NOT NULL, card TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS channel_binding_delivery_operation ON channel_binding_deliveries(operation_id,state);
      CREATE TABLE IF NOT EXISTS channel_binding_attach_cards (
        operation_id TEXT NOT NULL, message_id TEXT NOT NULL, envelope TEXT NOT NULL, PRIMARY KEY(operation_id,message_id)
      );
      CREATE TABLE IF NOT EXISTS channel_upgrade_pending_inputs (
        operation_id TEXT PRIMARY KEY, destination TEXT NOT NULL, session_id TEXT NOT NULL,
        text TEXT NOT NULL, mode TEXT NOT NULL, envelope TEXT NOT NULL
      );
    `);
  }

  captureRecoveryBoundary(matches: (destination: string, sessionId: string, scope: string) => boolean, startup: boolean,
    activeOperation: (id: string) => boolean): void {
    for (const row of this.db.prepare("SELECT * FROM channel_binding_deliveries WHERE state='pending'").all() as Delivery[]) {
      if (!(startup || matches(row.destination, row.session_id, row.scope))) continue;
      const prompt = this.drafts.firstPrompt(row.operation_id);
      if (prompt?.destination === row.destination && prompt.session_id === row.session_id && prompt.final_scope === row.scope ||
          this.hasPendingUpgrade(row.operation_id)) continue;
      this.recoveryDeliveries.add(row.delivery_id);
    }
    for (const row of this.db.prepare(`${pendingQuery} WHERE p.state='pending' AND p.kind='session'`).all() as PendingRow[]) {
      if ((startup || row.session_id && matches(row.destination, row.session_id, row.scope)) &&
          !activeOperation(row.operation_id)) this.recoveryPending.add(row.operation_id);
    }
  }

  permitsCompletedUpgrade(e: TrustedEnvelope, action: ChannelAction, old: { bindingId?: string; scope?: string }): boolean {
    if (!e.cardMessageId || (action.action !== 'upgrade' && !(action.action === 'bind' && action.mode === 'interactive'))) return false;
    const binding = this.ownerRow(e.destination);
    if (binding?.access_mode !== 'interactive' || (action.action === 'bind' && binding.session_id !== action.sessionId)) return false;
    return !!this.db.prepare(`${pendingQuery}
      JOIN channel_binding_deliveries d USING(operation_id)
      WHERE p.destination=? AND p.session_id=? AND p.kind='session' AND p.mode='interactive'
        AND p.state='completed' AND d.destination=p.destination AND d.scope=?
        AND json_extract(a.envelope,'$.identity.source')=? AND json_extract(a.envelope,'$.identity.subject')=?
        AND (s.scope=? OR json_extract(s.scope,'$.binding_id')=?)
    `).get(e.destination,binding.session_id,this.channel.scope(e.destination),e.identity.source,e.identity.subject,old.scope ?? null,old.bindingId ?? null);
  }

  private ownerRow(destination: string): BindingRow | undefined {
    return this.db.prepare('SELECT session_id,owner_source,owner_subject,access_mode FROM channel_bindings WHERE destination=?')
      .get(destination) as BindingRow | undefined;
  }

  private async checkOwner(e: TrustedEnvelope, destination: string, current?: BindingRow): Promise<void> {
    if (!current || (current.owner_source === e.identity.source && current.owner_subject === e.identity.subject)) return;
    if (!await this.authorizeBindingAdmin?.(e.identity, destination, current.session_id)) throw new ReadAuthorizationRevoked('binding management unauthorized');
  }

  recordPending(operationId: string, e: TrustedEnvelope, sessionId: string | null, kind: PendingRow['kind'], mode: PendingRow['mode'], inTransaction = false): void {
    if (!inTransaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("INSERT OR IGNORE INTO channel_pending VALUES (?,?,?,?,?,'pending')").run(operationId,e.destination,sessionId,kind,mode);
      this.db.prepare('INSERT OR IGNORE INTO channel_pending_scope VALUES (?,?)').run(operationId,this.channel.scope(e.destination));
      const envelope = JSON.stringify(e);
      this.db.prepare('INSERT OR IGNORE INTO channel_pending_actors VALUES (?,?)').run(operationId,envelope);
      const row = this.db.prepare('SELECT envelope FROM channel_pending_actors WHERE operation_id=?').get(operationId);
      if (row?.envelope !== envelope) throw new Error('pending actor conflict');
      if (!inTransaction) this.db.exec('COMMIT');
    } catch (error) {
      if (!inTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private pending(operationId: string): PendingRow | undefined {
    return this.db.prepare(`${pendingQuery} WHERE p.operation_id=?`).get(operationId) as PendingRow | undefined;
  }

  private setBinding(destination: string, sessionId: string, e: TrustedEnvelope, mode: AccessMode): void {
    this.db.prepare(`
      INSERT INTO channel_bindings(destination,session_id,binding_id,owner_source,owner_subject,revision,access_mode)
      VALUES (?,?,?,?,?,1,?)
      ON CONFLICT(destination) DO UPDATE SET session_id=excluded.session_id,binding_id=excluded.binding_id,
        owner_source=excluded.owner_source,owner_subject=excluded.owner_subject,revision=channel_bindings.revision+1,
        access_mode=excluded.access_mode
    `).run(destination,sessionId,randomUUID(),e.identity.source,e.identity.subject,mode);
    this.db.prepare('DELETE FROM channel_cursors WHERE destination=?').run(destination);
  }

  async bindReadOnly(e: TrustedEnvelope, sessionId: string, scope: string, reply: Reply): Promise<unknown> {
    const session = await this.service.getSession(sessionId);
    if (session.sessionId !== sessionId) throw new Error('binding session mismatch');
    const guard = async () => {
      if (scope !== this.channel.scope(e.destination) ||
          !await this.authorize(e.identity,e.destination,sessionId) ||
          scope !== this.channel.scope(e.destination)) throw new ReadAuthorizationRevoked('binding changed or unauthorized');
    };
    await guard();
    const destination = await this.topic(e.destination,session,`${e.eventId}:topic`,guard,{accessMode:'read_only'});
    if (!await this.authorize(e.identity,destination,sessionId)) throw new ReadAuthorizationRevoked('unauthorized');
    const existing = this.ownerRow(destination);
    const targetScope = this.channel.scope(destination);
    await this.checkOwner(e,destination,existing);
    await guard();

    const snapshotCursor = !this.service.eventWatermark && typeof this.service.getSnapshot === 'function' ? (await this.service.getSnapshot(sessionId)).cursor : undefined;
    let autoExistingInteractive = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (targetScope !== this.channel.scope(destination)) throw new BindingExpired('binding changed');
      const auto = this.db.prepare('SELECT 1 FROM channel_auto_baselines WHERE event_id=? AND session_id=? AND destination IS NULL').get(e.eventId,sessionId);
      if (auto && existing && existing.session_id !== sessionId) throw new BindingExpired('automatic binding superseded');
      if (!existing || (!auto && existing.session_id !== sessionId)) {
        if (this.port.isTopicDestination?.(destination)) this.port.reassignTopic?.(destination,sessionId);
        this.setBinding(destination,sessionId,e,'read_only');
      }
      autoExistingInteractive = !!auto && existing?.access_mode === 'interactive';
      if (autoExistingInteractive) this.db.prepare('DELETE FROM channel_auto_baselines WHERE event_id=?').run(e.eventId);
      else this.db.prepare('UPDATE channel_auto_baselines SET destination=?,binding_scope=? WHERE event_id=? AND session_id=? AND destination IS NULL')
        .run(destination,this.channel.scope(destination),e.eventId,sessionId);
      if (!existing || existing.session_id !== sessionId || auto && !autoExistingInteractive) this.channel.bindingChanged?.(destination, sessionId, snapshotCursor);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const boundScope = this.channel.scope(destination);
    const boundGuard = () => this.channel.checkBinding(destination,sessionId,boundScope);
    const accessMode = this.channel.accessMode(destination);
    if (destination !== e.destination && !existing) {
      await recordNewTopicRootTitle(this.db,this.port,destination,boundScope,session,`${e.eventId}:topic`,{accessMode});
      await boundGuard();
    }
    if (!autoExistingInteractive) {
      await this.channel.deliver(destination,sessionCard(session,accessMode),`${e.eventId}:reply`,boundGuard);
      if (destination !== e.destination) {
        const url = await this.port.topicLinkForSession?.(e.destination,sessionId);
        await reply(url
          ? { title:'会话已打开', text:'在话题中查看和继续操作。', actions:[{label:'打开话题',value:{},url}] }
          : { title:'话题链接暂不可用', text:'会话话题已建立，请稍后重试打开。', actions:[] }, 'open-topic');
      }
    }
    return { sessionId, accessMode, destination };
  }

  private topic(destination: string, session: Session, deliveryId: string, guard: Guard, options?: TopicRootCardOptions): string | Promise<string> {
    return this.port.createTopic && !this.port.isTopicDestination?.(destination)
      ? this.port.createTopic(destination,session.sessionId,topicRootCard(session,undefined,options),deliveryId,guard) : destination;
  }

  async beginInteractiveAttach(
    e: TrustedEnvelope,
    sessionId: string,
    scope: string,
    guard: Guard,
    reply: Reply,
    pendingInput?: { text: string; mode: UpgradeInputMode },
  ): Promise<unknown> {
    const { destination } = e;
    const existing = this.ownerRow(destination);
    if (existing && existing.session_id !== sessionId) {
      await this.showOutcome(e,{title:'无法接入',text:'此话题已绑定其他会话，请在目标话题操作。',actions:[]},'attach-mismatch',guard,reply);
      return { status:'rejected', reason:'session_mismatch' };
    }
    const session = await this.service.getSession(sessionId);
    if (session.sessionId !== sessionId) throw new Error('binding session mismatch');
    await guard();
    if (!await this.authorize(e.identity,destination,sessionId)) throw new ReadAuthorizationRevoked('unauthorized');
    await this.checkOwner(e,destination,existing);
    await guard();

    const context = this.channel.context(e,`new:${destination}`,0,0);
    if (existing?.access_mode === 'interactive' && this.interactiveReady(session)) {
      if (pendingInput?.text.trim()) {
        return this.submitUpgradeInput(context.operationId,e,sessionId,scope,pendingInput,session);
      }
      if (e.cardMessageId) {
        this.rememberDelivery(context.operationId,destination,session,scope,e,sessionCard(session,'interactive'));
        await this.flushDeliveries(context.operationId, true);
      }
      return { status:'completed', sessionId, accessMode:'interactive', destination };
    }

    const hasInput = !!pendingInput?.text.trim();
    if (!hasInput) {
      const matching = this.db.prepare(`${pendingQuery} WHERE p.destination=? AND p.session_id=? AND p.state='pending'
        AND p.kind='session' AND p.mode='interactive' AND s.scope=?
        AND json_extract(a.envelope,'$.identity.source')=? AND json_extract(a.envelope,'$.identity.subject')=? ORDER BY p.rowid
      `).all(destination,sessionId,scope,e.identity.source,e.identity.subject) as PendingRow[];
      for (const prior of matching) {
        const op = await this.readOperation(prior.operation_id);
        await guard();
        if (op && op.status !== 'failed') {
          if (op.status !== 'unknown') this.recoveryPending.delete(prior.operation_id);
          if (e.cardMessageId && e.cardMessageId !== (JSON.parse(prior.envelope) as TrustedEnvelope).cardMessageId) {
            this.db.prepare('INSERT OR IGNORE INTO channel_binding_attach_cards VALUES (?,?,?)')
              .run(prior.operation_id,e.cardMessageId,JSON.stringify(e));
          }
          return op;
        }
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.recordPending(context.operationId,e,sessionId,'session','interactive',true);
      if (pendingInput && hasInput) {
        this.db.prepare('INSERT OR IGNORE INTO channel_upgrade_pending_inputs VALUES (?,?,?,?,?,?)')
          .run(context.operationId, destination, sessionId, pendingInput.text, pendingInput.mode, JSON.stringify(e));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (hasInput) this.attachingUpgrades.add(context.operationId);
    return this.finishInteractiveAttach(context,e,session,scope,guard,reply,pendingInput)
      .finally(() => this.attachingUpgrades.delete(context.operationId));
  }

  private async finishInteractiveAttach(context: WriteContext, e: TrustedEnvelope, session: Session, scope: string,
    guard: Guard, reply: Reply, pendingInput?: { text: string; mode: UpgradeInputMode }): Promise<unknown> {
    const { destination } = e;
    const { sessionId } = session;
    const hasInput = !!pendingInput?.text.trim();
    const stillAuthorized = async () => {
      try {
        await guard();
        if (!await this.authorize(e.identity,destination,sessionId)) return false;
        await this.checkOwner(e,destination,this.ownerRow(destination));
        return scope === this.channel.scope(destination);
      } catch (error) {
        if (error instanceof BindingExpired || error instanceof ReadAuthorizationRevoked) return false;
        throw error;
      }
    };
    const rejectLostAuthorization = () => {
      this.discardPendingUpgrade(context.operationId);
      return scope === this.channel.scope(destination)
        ? {status:'rejected',reason:'unauthorized'}
        : {status:'expired',reason:'binding_changed'};
    };
    let op: Operation;
    try {
      op = await this.attachInteractive(context, session, stillAuthorized, !pendingInput);
    } catch (error) {
      if (!await stillAuthorized()) return rejectLostAuthorization();
      const fault = error as {detail?: Operation['error']; code?: string; message?: string} | null;
      const code = fault?.detail?.code ?? fault?.code ?? 'temporarily_unavailable';
      const detailMessage = typeof fault?.detail?.message === 'string' ? fault.detail.message.trim()
        : typeof fault?.message === 'string' ? fault.message.trim() : '';
      const uncertain = hasInput && upgradeAttachUncertain(code);
      if (detailMessage.includes('本地终端 agy')) {
        const noticeDeliveryId = `${e.eventId}:external-holder`;
        if (this.port.sendText) {
          await this.port.sendText(destination, `⚠️ ${detailMessage}`, noticeDeliveryId, guard);
        } else {
          await this.showOutcome(e, { title: '暂未接管', text: `⚠️ ${detailMessage}`, format: 'plain', actions: [] }, 'external-holder', guard, reply);
        }
        if (!uncertain) this.discardPendingUpgrade(context.operationId);
        return {status:'rejected',reason:code,message:detailMessage};
      }
      const isQuarantineConflict = code === 'control_conflict' && /quarantine|recovery/i.test(detailMessage);
      const reason = code === 'unauthorized' ? '当前账号没有接入权限。'
        : code === 'outcome_unknown' ? '原端接入结果未确认，请先核对会话状态。'
        : code === 'control_conflict'
          ? isQuarantineConflict
            ? '会话处于恢复隔离。请点击「一键接入并续聊」重试。若提示需要新连接，请先让原端重新连接。'
            : '会话控制状态已变化。请刷新会话状态后重试接入。'
          : '原端暂时无法完成接入，请刷新会话状态。';
      const detail = code === 'control_conflict' && detailMessage !== code ? detailMessage : '';
      const text = detail ? `${reason}\n${detail}` : reason;
      const actions = isQuarantineConflict ? [{ label: '一键接入并续聊', value: { action: 'upgrade' } }] : [];
      await this.showOutcome(e,{title:'接入未完成',text,format:'plain',actions},'attach-error',guard,reply);
      if (!uncertain) this.discardPendingUpgrade(context.operationId);
      return {status:uncertain ? 'unknown' : 'rejected',reason:code,...(detail ? {message:detail} : {})};
    }
    if (!await stillAuthorized()) return rejectLostAuthorization();
    const failed = op.status === 'failed' && (!hasInput || !upgradeAttachUncertain(op.error?.code));
    if (failed && typeof op.error?.message === 'string' && op.error.message.includes('本地终端 agy')) {
      const noticeDeliveryId = `${e.eventId}:external-holder`;
      if (this.port.sendText) {
        await this.port.sendText(destination, `⚠️ ${op.error.message}`, noticeDeliveryId, guard);
      } else {
        await this.showOutcome(e, { title: '暂未接管', text: `⚠️ ${op.error.message}`, format: 'plain', actions: [] }, 'external-holder', guard, reply);
      }
      this.discardPendingUpgrade(context.operationId);
      return {status:'rejected',reason:op.error.code,message:op.error.message};
    }
    if (failed && hasInput) this.discardPendingUpgrade(context.operationId);
    if (needsOperationNotice(op)) await this.showOutcome(e,operationCard(op),'reply',guard,reply);
    if (hasInput && op.status === 'completed' && op.result?.kind === 'session') {
      const result = await this.finishSession(e, {
        operation_id: context.operationId,
        destination,
        session_id: sessionId,
        kind: 'session',
        mode: 'interactive',
        state: 'pending',
        envelope: JSON.stringify(e),
        scope,
      }, op, op.result.sessionId, guard, true);
      return operationFromReceipt(result) ?? op;
    }
    return op;
  }

  private attachInteractive(context: WriteContext, session: Session, stillAuthorized: () => Promise<boolean>,
    allowQuarantineRecovery: boolean): Promise<Operation> {
    return this.service.attachSession({ context, payload: { ...session.native, mode: 'interactive' } },
      { allowQuarantineRecovery, stillAuthorized });
  }

  private hasPendingUpgrade(operationId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM channel_upgrade_pending_inputs WHERE operation_id=?').get(operationId);
  }

  private discardPendingUpgrade(operationId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.db.prepare('SELECT state FROM channel_pending WHERE operation_id=?').get(operationId) as { state?: string } | undefined;
      if (pending?.state !== 'completed') {
        this.db.prepare('DELETE FROM channel_upgrade_pending_inputs WHERE operation_id=?').run(operationId);
        this.completePending(operationId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private async showOutcome(e: TrustedEnvelope, card: ChannelCard, suffix: string, guard: Guard, reply: Reply): Promise<void> {
    if (e.cardMessageId && (!this.port.createTopic || this.port.isTopicDestination?.(e.destination))) {
      await this.patch(e.destination,e.cardMessageId,card,`${e.eventId}:${suffix}:update`,guard);
    } else {
      await reply(card,suffix);
    }
  }

  private async confirmDelivery(deliveryId: string, guard: Guard): Promise<boolean> {
    const state = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(deliveryId);
    if (state?.state === 'sent') return true;
    if (state?.state !== 'unknown' || await this.port.lookupDelivery?.(deliveryId) !== 'sent') return false;
    await guard();
    this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(deliveryId);
    return true;
  }

  private async patch(destination: string, messageId: string, card: ChannelCard, deliveryId: string, guard: Guard): Promise<boolean> {
    await guard();
    const state = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(deliveryId)?.state;
    if (state === 'sent') return true;
    if (state === 'expired') return false;
    if (state === 'unknown') {
      const lookup = await this.port.lookupDelivery?.(deliveryId);
      if (lookup === 'sent') {
        await guard();
        this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(deliveryId);
        return true;
      }
      if (lookup === 'unknown') return false;
    }
    this.db.prepare("INSERT OR IGNORE INTO channel_deliveries VALUES (?,'unknown')").run(deliveryId);
    await guard();
    await this.port.update(destination,messageId,this.channel.stamp(destination,card),deliveryId,guard);
    await guard();
    this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(deliveryId);
    return true;
  }

  private async readOperation(id: string): Promise<Operation | undefined> {
    if (typeof this.service.getOperation !== 'function') return undefined;
    try {
      return await this.service.getOperation(id);
    } catch (error) {
      const fault = error as {detail?:{code?:string};code?:string} | null;
      if ((fault?.detail?.code ?? fault?.code) === 'invalid_request') return;
      throw error;
    }
  }

  async showDraftProgress(e: TrustedEnvelope, draft: NewSessionDraft, guard: Guard): Promise<void> {
    const providerLabel = providerDisplayLabel(draft.provider);
    const chosenProject = draft.chosen_index !== null ? draft.projects[draft.chosen_index] : undefined;
    const folderLine = chosenProject ? `\n📂 **文件夹**：\`${formatInlineCode(shortenHomePath(chosenProject))}\`` : '';
    await this.patch(e.destination,e.cardMessageId!,{
      schema:'2.0',
      title:`正在创建 ${providerLabel} 会话…`,
      template:'blue',
      text:`🤖 **Agent**：${providerLabel}${folderLine}\n新话题建立后可以直接打开。`,
      actions:[],
    },`${draft.create_operation_id}:draft-progress`,guard);
  }

  registerDraftCreate(draft: NewSessionDraft): Promise<Operation | undefined> {
    const id = draft.create_operation_id!;
    const active = this.registeringDrafts.get(id);
    if (active) return active;
    const work = this.registerCreation(draft, id).finally(() => this.registeringDrafts.delete(id));
    this.registeringDrafts.set(id, work);
    return work;
  }

  private async registerCreation(draft: NewSessionDraft, id: string): Promise<Operation | undefined> {
    const existing = await this.readOperation(id);
    if (existing || draft.state !== 'creating') return existing;
    const context = draft.create_context!;
    const current = () => this.channel.scope(draft.destination) === draft.scope;
    if (!current() || !await this.authorize(context.identity,draft.destination,null) || !current()) {
      this.rejectDraft(id);
      return;
    }
    try {
      return await this.service.createSession({context,payload:{provider:draft.provider,project:draft.projects[draft.chosen_index!]!,model:null}});
    } catch (error) {
      const code = (error as {detail?:{code?:string}} | null)?.detail?.code;
      if (code === 'temporarily_unavailable') return;
      if (code !== 'unauthorized' && code !== 'invalid_request' && code !== 'unsupported') throw error;
      this.rejectDraft(id);
    }
  }

  private rejectDraft(operationId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.drafts.settle(operationId,'rejected');
      this.completePending(operationId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async finish(e: TrustedEnvelope, operationId: string, bound: string | null, guard: Guard, reply: Reply): Promise<unknown> {
    const pending = this.pending(operationId);
    if (!pending || (pending.destination !== e.destination &&
        !(pending.kind === 'session' && this.port.chatDestination?.(e.destination) === pending.destination))) throw new Error('pending operation not found');
    const original = JSON.parse(pending.envelope) as TrustedEnvelope;
    if (pending.kind === 'session' && (original.identity.source !== e.identity.source || original.identity.subject !== e.identity.subject)) {
      throw new ReadAuthorizationRevoked('pending operation unauthorized');
    }
    const automatic = e.eventId === `auto-finish:${operationId}`;
    if (pending.state === 'completed') {
      if (!automatic) {
        const child = await this.advanceFirstPrompt(operationId) ?? await this.advanceUpgradePendingInput(operationId);
        if (child) return child;
      }
      if (!automatic) await this.flushDeliveries(operationId, true);
      return {status:'completed'};
    }
    if (pending.scope !== this.channel.scope(pending.destination)) return {status:'expired',reason:'binding_changed'};
    const op = await this.service.getOperation(operationId);
    await guard();
    if (op.status !== 'completed' || !op.result) return op;
    if (pending.kind === 'session' && op.result.kind === 'session') return this.finishSession(original,pending,op,op.result.sessionId,guard,!automatic);
    if (pending.kind !== 'artifact' || op.result.kind !== 'artifact' || !pending.session_id || !pending.mode) throw new Error('operation result mismatch');
    if (this.channel.accessMode(e.destination) !== 'interactive') throw new Error('read-only binding');
    if (pending.session_id !== bound || op.targetId !== bound || op.action !== 'stageInputArtifact') throw new Error('binding changed');
    const session = await this.service.getSession(bound);
    await guard();
    const id = `attachment-submit:${operationId}`;
    const context = {...this.channel.context(e,bound,session.revision,session.control.generation),operationId:id,idempotencyKey:id};
    const effectiveMode = pending.mode === 'new' && shouldAutoQueueInput(session)
      ? 'queue' : (pending.mode as 'new' | 'queue' | 'steer');
    const channelScope = {destination:pending.destination,bindingScope:pending.scope,ownerSource:e.identity.source,ownerSubject:e.identity.subject};
    const result = await this.service.submitInput({context,mode:effectiveMode,blocks:[{type:'artifact',artifactId:op.result.artifactId,contentVersion:op.result.contentVersion}],
      channelScope});
    this.completePending(operationId);
    if (needsOperationNotice(result) || result.status === 'queued') {
      const card = operationCard(result);
      if (result.status === 'queued') {
        card.actions.push({label:'查看排队',value:{action:'panel'}});
        card.actions.push({
          label: '撤回排队',
          value: { action: 'cancel', inputId: result.operationId, revision: session.revision, controlGeneration: session.control.generation },
        });
      }
      await reply(card);
    }
    return result;
  }

  private completePending(operationId: string): void {
    this.db.prepare("UPDATE channel_pending SET state='completed' WHERE operation_id=?").run(operationId);
  }

  private async finishSession(original: TrustedEnvelope, pending: PendingRow, op: Operation, sessionId: string, finishGuard: Guard, deliverNow: boolean): Promise<unknown> {
    const source = pending.destination;
    if (!['createSession','attachSession'].includes(op.action) || op.targetId !== `new:${source}` ||
        (pending.session_id && pending.session_id !== sessionId)) throw new Error('operation result mismatch');
    const guard = async () => {
      await finishGuard();
      if (pending.scope !== this.channel.scope(source) || !await this.authorize(original.identity,source,sessionId) ||
          pending.scope !== this.channel.scope(source)) throw new ReadAuthorizationRevoked('pending operation unauthorized or changed');
    };
    await guard();
    const session = await this.service.getSession(sessionId);
    if (session.sessionId !== sessionId) throw new Error('binding session mismatch');
    await guard();
    const draft = this.drafts.forOperation(op.operationId);
    if (draft && (op.action !== 'createSession' || !this.matchesDraftSession(draft,session))) {
      this.rejectDraft(op.operationId);
      await this.patch(source,original.cardMessageId!,{title:'会话创建未完成',template:'red',text:'原端返回的后端或目录与所选项目不一致。请重新发送 /new。',actions:[]},`${op.operationId}:draft-mismatch`,guard);
      return {status:'rejected',reason:'draft_session_mismatch'};
    }
    const sourceSession = this.channel.binding(source);
    const mode = pending.mode === 'interactive' ? 'interactive' : 'read_only';
    if (mode === 'interactive' && sourceSession && sessionId !== sourceSession &&
        !(op.action === 'createSession' && this.port.createTopic && !this.port.isTopicDestination?.(source))) {
      throw new Error('upgrade session mismatch');
    }

    if (mode === 'interactive' && !this.interactiveReady(session)) {
      if (draft || this.hasPendingUpgrade(op.operationId)) return op;
      const reason = {title:'接入未完成',text:'原端尚未确认可交互权限。请刷新会话状态后重试。',actions:[]};
      await this.showOutcome(original,reason,'attach-unavailable',guard,(card,suffix) => this.channel.deliver(source,card,`${op.operationId}:${suffix}`,guard));
      if (draft) this.rejectDraft(op.operationId);
      else this.completePending(op.operationId);
      return {status:'rejected',reason:'interactive_attach_unavailable'};
    }

    const promptTitle = draft?.initial_prompt && deriveTitleFromInputBlocks([{type:'text',text:draft.initial_prompt}]);
    const displaySession = promptTitle && isGenericSessionTitle(session.title) ? {...session,title:promptTitle} : session;
    const destination = await this.topic(source,displaySession,`${op.operationId}:topic`,guard,{accessMode:mode});
    if (!await this.authorize(original.identity,destination,sessionId)) throw new ReadAuthorizationRevoked('unauthorized');
    const targetScope = this.channel.scope(destination);
    const existing = this.ownerRow(destination);
    await this.checkOwner(original,destination,existing);
    await guard();
    if (draft?.initial_prompt && (destination === source ||
        (this.port.isTopicDestination && !this.port.isTopicDestination(destination)) ||
        (existing && (existing.session_id !== sessionId || existing.owner_source !== original.identity.source ||
          existing.owner_subject !== original.identity.subject)))) {
      this.rejectDraft(op.operationId);
      await this.patch(source,original.cardMessageId!,{title:'话题创建未完成',template:'red',text:'无法确认新话题的会话归属。请核对会话后重新发送 /new。',actions:[]},`${op.operationId}:draft-topic-mismatch`,guard);
      return {status:'rejected',reason:'draft_binding_mismatch'};
    }
    if (existing?.session_id === sessionId && destination !== source && mode === 'interactive' && existing.access_mode === 'read_only') {
      if (targetScope !== this.channel.scope(destination)) throw new BindingExpired('binding changed');
      if (draft) this.rejectDraft(op.operationId);
      else this.completePending(op.operationId);
      await this.channel.deliver(destination,{title:'只读话题已存在',template:'grey',text:'可在此话题接入并续聊。',actions:[{label:'一键接入并续聊',value:{action:'upgrade'}},{label:'会话控制',value:{action:'panel',sessionId}}]},`${op.operationId}:existing-readonly`,() => this.channel.checkBinding(destination,sessionId,targetScope));
      return {sessionId,accessMode:'read_only',destination,reason:'upgrade_in_existing_topic'};
    }

    const replace = !existing || existing.session_id !== sessionId;
    const snapshotCursor = !this.service.eventWatermark && typeof this.service.getSnapshot === 'function' ? (await this.service.getSnapshot(sessionId)).cursor : undefined;
    const initialCursor = draft?.initial_prompt ? await this.initialEmptyCursor(sessionId) : undefined;
    let finalScope: string;
    const adoptedUpgradeIds: string[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (targetScope !== this.channel.scope(destination) || pending.scope !== this.channel.scope(source)) throw new BindingExpired('binding changed');
      if (replace) {
        if (this.port.isTopicDestination?.(destination)) this.port.reassignTopic?.(destination,sessionId);
        this.setBinding(destination,sessionId,original,mode);
        this.channel.bindingChanged?.(destination, sessionId, snapshotCursor);
      }
      else if (existing.access_mode !== mode) {
        this.db.prepare('UPDATE channel_bindings SET access_mode=?,binding_id=?,revision=revision+1 WHERE destination=?')
          .run(mode,randomUUID(),destination);
        this.channel.bindingChanged?.(destination, sessionId, snapshotCursor, targetScope);
      }
      finalScope = this.channel.scope(destination);
      this.completePending(op.operationId);
      const card = sessionCard(displaySession,this.channel.accessMode(destination),
        promptTitle && session.status === 'idle' ? '准备提交首条任务' : undefined);
      this.rememberDelivery(op.operationId,destination,session,finalScope,original,card);
      if (replace) {
        this.db.prepare('DELETE FROM channel_upgrade_pending_inputs WHERE destination=? AND operation_id!=?').run(destination, op.operationId);
      } else if (destination === source && mode === 'interactive') {
        const priorUpgrades = this.db.prepare(`SELECT u.operation_id, u.envelope
          FROM channel_upgrade_pending_inputs u
          JOIN channel_pending p USING(operation_id)
          JOIN channel_pending_scope s USING(operation_id)
          WHERE u.operation_id!=? AND u.destination=? AND u.session_id=? AND p.state='pending'
            AND p.kind='session' AND p.mode='interactive' AND s.scope=?
            AND json_extract(u.envelope,'$.identity.source')=? AND json_extract(u.envelope,'$.identity.subject')=?
          ORDER BY u.rowid ASC`).all(
            op.operationId, destination, sessionId, pending.scope, original.identity.source, original.identity.subject
          ) as Array<{ operation_id: string; envelope: string }>;
        for (const prior of priorUpgrades) {
          this.completePending(prior.operation_id);
          this.db.prepare("INSERT OR IGNORE INTO channel_binding_deliveries VALUES (?,?,?,?,?,?,?,'completed')")
            .run(`${prior.operation_id}:topic-reply`, prior.operation_id, destination, sessionId, finalScope, prior.envelope, JSON.stringify(card));
          adoptedUpgradeIds.push(prior.operation_id);
        }
      }
      if (draft) {
        this.drafts.settle(op.operationId,'completed');
        if (initialCursor) {
          this.seedCursor(destination,sessionId,finalScope,initialCursor);
          this.drafts.enqueueFirstPrompt(draft,sessionId,destination,finalScope,original.identity);
        }
      }
      if (destination === source) {
        const callbacks = this.db.prepare('SELECT message_id,envelope FROM channel_binding_attach_cards WHERE operation_id=?')
          .all(op.operationId) as Array<{message_id:string;envelope:string}>;
        for (const callback of callbacks) {
          this.rememberDelivery(op.operationId,destination,session,finalScope,JSON.parse(callback.envelope),card,`:${callback.message_id}`);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    if (!existing && destination !== source) {
      await recordNewTopicRootTitle(this.db,this.port,destination,finalScope,displaySession,`${op.operationId}:topic`,{accessMode:mode});
    }
    if (deliverNow) {
      const child = await this.advanceFirstPrompt(op.operationId);
      if (child) return child;
      for (const priorId of adoptedUpgradeIds) {
        await this.advanceUpgradePendingInput(priorId);
      }
      const upgradeChild = await this.advanceUpgradePendingInput(op.operationId);
      await this.flushDeliveries(op.operationId, true);
      if (upgradeChild) return upgradeChild;
    }
    return {sessionId,accessMode:mode,destination};
  }

  private advanceUpgradePendingInput(operationId: string): Promise<Operation | null> {
    const inFlight = this.submittingUpgrades.get(operationId);
    if (inFlight) return inFlight;
    const work = this.submitPendingUpgrade(operationId).finally(() => this.submittingUpgrades.delete(operationId));
    this.submittingUpgrades.set(operationId, work);
    return work;
  }

  private async submitPendingUpgrade(operationId: string): Promise<Operation | null> {
    // The binding delivery records the scope committed with the upgrade, even after delivery.
    const row = this.db.prepare(`SELECT p.destination,p.session_id,p.text,p.mode,p.envelope,d.scope
      FROM channel_upgrade_pending_inputs p JOIN channel_binding_deliveries d
        ON d.operation_id=p.operation_id AND d.delivery_id=p.operation_id || ':topic-reply'
      WHERE p.operation_id=?`).get(operationId) as
      { destination: string; session_id: string; text: string; mode: UpgradeInputMode; envelope: string; scope: string } | undefined;
    if (!row) return null;
    const original = JSON.parse(row.envelope) as TrustedEnvelope;
    const remove = () => this.db.prepare('DELETE FROM channel_upgrade_pending_inputs WHERE operation_id=?').run(operationId);
    if (row.destination !== original.destination || row.scope !== this.channel.scope(row.destination)) {
      remove();
      return null;
    }
    const child = await this.submitUpgradeInput(operationId, original, row.session_id, row.scope, row);
    if (child !== undefined) remove();
    return child ?? null;
  }

  private async submitUpgradeInput(operationId: string, original: TrustedEnvelope, sessionId: string, bindingScope: string,
    input: { text: string; mode: UpgradeInputMode }, current?: Session): Promise<Operation | null | undefined> {
    const { destination, identity } = original;
    const owned = () => {
      const binding = this.ownerRow(destination);
      return binding?.session_id === sessionId && binding.access_mode === 'interactive' &&
        binding.owner_source === identity.source && binding.owner_subject === identity.subject &&
        bindingScope === this.channel.scope(destination);
    };
    if (!owned() || !await this.authorize(identity,destination,sessionId) || !owned()) return null;
    const channelScope = {
      destination,
      bindingScope,
      ownerSource: identity.source,
      ownerSubject: identity.subject,
    };
    const childId = `${operationId}:auto-input`;
    if (!current) {
      const existing = await this.readOperation(childId);
      if (!owned()) return null;
      if (existing) return existing;
      current = await this.service.getSession(sessionId);
      if (!owned()) return null;
      if (!this.interactiveReady(current)) return undefined;
    }
    const context = {
      operationId: childId,
      idempotencyKey: childId,
      targetId: sessionId,
      expectedRevision: current.revision,
      controlGeneration: current.control.generation,
      identity,
      channelScope,
    };
    return this.service.submitInput({
      context,
      mode: input.mode === 'steer' ? 'steer' : shouldAutoQueueInput(current) ? 'queue' : input.mode,
      blocks: [{ type: 'text', text: input.text }],
      channelScope,
    });
  }

  private interactiveReady(session: Session): boolean {
    return session.control.input === 'available' && session.status !== 'read_only';
  }

  private matchesDraftSession(draft: NewSessionDraft, session: Session): boolean {
    if (session.native.provider !== draft.provider) return false;
    try {
      return realpathSync(session.project) === draft.projects[draft.chosen_index!];
    } catch {
      return false;
    }
  }

  private async initialEmptyCursor(sessionId: string): Promise<string> {
    if (this.service.initialCursor) return this.service.initialCursor(sessionId);
    const snapshot = await this.service.getSnapshot(sessionId);
    if (snapshot.value.messages.length) throw new Error('initial cursor unavailable');
    return snapshot.cursor;
  }

  private seedCursor(destination: string, sessionId: string, scope: string, cursor: string): void {
    this.db.prepare(`
      INSERT INTO channel_cursors(destination,session_id,binding_scope,cursor) VALUES (?,?,?,?)
      ON CONFLICT(destination) DO UPDATE SET session_id=excluded.session_id,binding_scope=excluded.binding_scope,cursor=excluded.cursor
      WHERE channel_cursors.session_id<>excluded.session_id OR channel_cursors.binding_scope<>excluded.binding_scope
    `).run(destination,sessionId,scope,cursor);
  }

  private advanceFirstPrompt(operationId: string): Promise<Operation | null> {
    const active = this.submittingFirstPrompts.get(operationId);
    if (active) return active;
    const work = this.submitFirstPrompt(operationId).finally(() => this.submittingFirstPrompts.delete(operationId));
    this.submittingFirstPrompts.set(operationId,work);
    return work;
  }

  private async submitFirstPrompt(operationId: string): Promise<Operation | null> {
    const row = this.drafts.firstPrompt(operationId);
    if (!row) return null;
    const {destination,session_id:sessionId,final_scope:bindingScope,child_operation_id:childId} = row;
    const identity = JSON.parse(row.identity) as TrustedEnvelope['identity'];
    const owned = () => {
      const binding = this.ownerRow(destination);
      return binding?.session_id === sessionId && binding.owner_source === identity.source &&
        binding.owner_subject === identity.subject && binding.access_mode === 'interactive' && this.channel.scope(destination) === bindingScope;
    };
    const authorized = async () => owned() && await this.authorize(identity,destination,sessionId) && owned();
    const existing = await this.readOperation(childId);
    if (!await authorized()) {
      if (existing) await this.service.resumeFirstPrompt?.(childId,false);
      this.drafts.finishFirstPrompt(operationId,'expired');
      return null;
    }
    if (existing) {
      if (existing.action !== 'submitInput' || existing.targetId !== sessionId || existing.idempotencyKey !== childId) throw new Error('first prompt operation mismatch');
      if (existing.status !== 'received') {
        this.drafts.finishFirstPrompt(operationId,'settled');
        return null;
      }
      const resumed = this.service.resumeFirstPrompt ? await this.service.resumeFirstPrompt(childId,true) : existing;
      if (resumed) this.drafts.finishFirstPrompt(operationId,resumed.status === 'received' ? 'registered' : 'settled');
      return resumed;
    }
    if (row.state === 'registered') throw new Error('registered first prompt operation missing');
    const current = await this.service.getSession(sessionId);
    if (!this.interactiveReady(current)) return null;
    const draft = this.drafts.forOperation(operationId);
    if (!draft || !this.matchesDraftSession(draft,current)) {
      this.drafts.finishFirstPrompt(operationId,'expired');
      return null;
    }
    const cursor = await this.initialEmptyCursor(sessionId);
    if (!await authorized()) {
      this.drafts.finishFirstPrompt(operationId,'expired');
      return null;
    }
    this.seedCursor(destination,sessionId,bindingScope,cursor);
    const channelScope = {destination,bindingScope,ownerSource:identity.source,ownerSubject:identity.subject};
    const context = {
      operationId:childId,idempotencyKey:childId,targetId:sessionId,
      expectedRevision:current.revision,controlGeneration:current.control.generation,identity,channelScope,
    };
    const child = await this.service.submitInput({context,mode:'new',blocks:[{type:'text',text:row.prompt_text}],channelScope});
    this.drafts.finishFirstPrompt(operationId,child.status === 'received' ? 'registered' : 'settled');
    return child;
  }

  private rememberDelivery(operationId: string, destination: string, session: Session, scope: string, original: TrustedEnvelope, card: ChannelCard, suffix = ''): void {
    this.db.prepare("INSERT OR IGNORE INTO channel_binding_deliveries VALUES (?,?,?,?,?,?,?,'pending')")
      .run(`${operationId}:topic-reply${suffix}`,operationId,destination,session.sessionId,scope,JSON.stringify(original),JSON.stringify(card));
  }

  private flushDeliveries(operationId: string, requested = false): Promise<void> {
    const writing = this.writing.get(operationId);
    if (writing) return requested ? writing.then(() => this.flushDeliveries(operationId, true)) : writing;
    const next = this.writeDeliveries(operationId, requested).finally(() => this.writing.delete(operationId));
    this.writing.set(operationId,next);
    return next;
  }

  private async writeDeliveries(operationId: string, requested: boolean): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM channel_binding_deliveries WHERE operation_id=? AND state='pending' ORDER BY rowid")
      .all(operationId) as Delivery[];
    for (const row of rows) {
      const original = JSON.parse(row.envelope) as TrustedEnvelope;
      const guard = async () => {
        await this.channel.checkBinding(row.destination,row.session_id,row.scope);
        if (!await this.authorize(original.identity,row.destination,row.session_id) || row.scope !== this.channel.scope(row.destination)) {
          throw new ReadAuthorizationRevoked('binding delivery unauthorized or changed');
        }
      };
      const card = JSON.parse(row.card) as ChannelCard;
      try {
        if (!requested && this.recoveryDeliveries.has(row.delivery_id)) {
          await guard();
          if (!await this.confirmDelivery(row.delivery_id, guard)) continue;
        } else if (original.destination === row.destination && original.cardMessageId) {
          if (!await this.patch(row.destination,original.cardMessageId,card,row.delivery_id,guard)) continue;
        } else {
          await this.channel.deliver(row.destination,card,row.delivery_id,guard);
          if (!await this.confirmDelivery(row.delivery_id,guard)) continue;
          const draft = this.drafts.forOperation(operationId);
          if (draft?.card_message_id) {
            const draftGuard = async () => {
              await guard();
              if (this.channel.scope(draft.destination) !== draft.scope || !await this.authorize(original.identity,draft.destination,row.session_id) ||
                  this.channel.scope(draft.destination) !== draft.scope) throw new ReadAuthorizationRevoked('draft authorization changed');
            };
            const url = await this.port.topicLinkForSession?.(draft.destination,row.session_id);
            let session: Session | undefined;
            try { session = await this.service.getSession(row.session_id); } catch { /* fallback to draft metadata */ }
            const provider = session?.native.provider ?? draft.provider;
            const providerLabel = provider ? providerDisplayLabel(provider) : '';
            const chosenProject = session?.project ?? (draft.chosen_index !== null ? draft.projects[draft.chosen_index] : undefined);
            const shortPath = chosenProject ? formatInlineCode(shortenHomePath(chosenProject)) : '';
            const contextLine = providerLabel && shortPath
              ? `🤖 **Agent**：${providerLabel}  ｜  📂 **路径**：\`${shortPath}\`\n`
              : providerLabel
              ? `🤖 **Agent**：${providerLabel}\n`
              : shortPath
              ? `📂 **路径**：\`${shortPath}\`\n`
              : '';
            try {
              await this.patch(draft.destination,draft.card_message_id,{
                schema:'2.0',
                title:providerLabel ? `会话已创建 · ${providerLabel}` : '会话已创建',
                template:'green',
                text:`${contextLine}在新话题中继续对话。`,
                actions:url ? [{label:'打开话题',value:{},url}] : [],
              },`${row.delivery_id}:draft`,draftGuard);
            } catch (error) {
              if (!isExpiredCard(error)) throw error;
            }
          }
        }
        this.db.prepare("UPDATE channel_binding_deliveries SET state='completed' WHERE delivery_id=?").run(row.delivery_id);
      } catch (error) {
        if (original.destination === row.destination && original.cardMessageId && isExpiredCard(error)) {
          this.expireCardDelivery(row.delivery_id);
          continue;
        } else if (!(error instanceof BindingExpired || error instanceof ReadAuthorizationRevoked)) throw error;
        this.db.prepare("UPDATE channel_binding_deliveries SET state='expired' WHERE delivery_id=?").run(row.delivery_id);
      }
    }
  }

  private expireCardDelivery(deliveryId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE channel_deliveries SET state='expired' WHERE delivery_id=?").run(deliveryId);
      this.db.prepare("UPDATE channel_binding_deliveries SET state='expired' WHERE delivery_id=?").run(deliveryId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async advanceCompleted(onDerived?: (operation: Operation) => void, skip?: (operationId: string) => boolean): Promise<void> {
    const rows = (table: string) => (this.db.prepare(`SELECT operation_id FROM ${table} WHERE state='pending' ORDER BY rowid`)
      .all() as Array<{operation_id:string}>).map(row=>row.operation_id);
    const recovery = new Set([...this.drafts.firstPromptOperations(), ...rows('channel_pending'), ...rows('channel_binding_deliveries')]);
    for (const row of this.db.prepare(`SELECT p.operation_id FROM channel_upgrade_pending_inputs p
      JOIN channel_pending c USING(operation_id) WHERE c.state='completed' ORDER BY p.rowid ASC`).all()) {
      recovery.add(String(row.operation_id));
    }
    const errors: unknown[] = [];
    for (const operationId of recovery) {
      if (skip?.(operationId)) continue;
      try {
        const derived = await this.advanceOperation(operationId);
        if (derived) onDerived?.(derived);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors,'channel completion recovery failed');
  }

  async advanceOperation(operationId: string): Promise<Operation | null> {
    const advancing = this.advancing.get(operationId);
    if (advancing) return advancing;
    const work = this.advance(operationId).finally(() => this.advancing.delete(operationId));
    this.advancing.set(operationId,work);
    return work;
  }

  private async pendingUpgradeAuthorized(pending: PendingRow, original: TrustedEnvelope, sessionId: string): Promise<boolean> {
    const { destination } = pending;
    const bindingCurrent = () => {
      const owner = this.ownerRow(destination);
      return pending.scope === this.channel.scope(destination) && owner?.session_id === sessionId &&
        owner.owner_source === original.identity.source && owner.owner_subject === original.identity.subject;
    };
    return bindingCurrent() && await this.authorize(original.identity,destination,sessionId) && bindingCurrent();
  }

  private async retryPendingUpgrade(pending: PendingRow, original: TrustedEnvelope, sessionId: string): Promise<Operation | undefined> {
    const { destination, operation_id: operationId } = pending;
    const stillAuthorized = () => this.pendingUpgradeAuthorized(pending, original, sessionId);
    if (!await stillAuthorized()) return;
    const session = await this.service.getSession(sessionId);
    const context = this.channel.context(original,`new:${destination}`,0,0);
    if (session.sessionId !== sessionId || context.operationId !== operationId) throw new Error('pending upgrade identity changed');
    try {
      return await this.attachInteractive(context, session, stillAuthorized, false);
    } catch (error) {
      const fault = error as {detail?:{code?:string};code?:string} | null;
      if (upgradeAttachUncertain(fault?.detail?.code ?? fault?.code)) return;
      throw error;
    }
  }

  private async advance(operationId: string): Promise<Operation | null> {
    const first = await this.advanceFirstPrompt(operationId) ?? await this.advanceUpgradePendingInput(operationId);
    if (first) return first;
    await this.flushDeliveries(operationId);
    const pending = this.pending(operationId);
    if (!pending || pending.state !== 'pending') return null;
    if (this.attachingUpgrades.has(operationId)) return null;
    const { destination, kind } = pending;
    const upgradeSessionId = kind === 'session' && pending.mode === 'interactive' && this.hasPendingUpgrade(operationId)
      ? pending.session_id : null;
    const original = JSON.parse(pending.envelope) as TrustedEnvelope;
    if (original.destination !== destination || pending.scope !== this.channel.scope(destination) ||
        !await this.authorize(original.identity,destination,this.channel.binding(destination))) return null;
    if (this.recoveryPending.has(operationId) && !upgradeSessionId) return null;
    let op = await this.readOperation(operationId);
    if (!op) {
      const draft = this.drafts.forOperation(operationId);
      if (draft) op = await this.registerDraftCreate(draft);
      if (op?.status === 'received') return op;
      if (upgradeSessionId) op = await this.retryPendingUpgrade(pending, original, upgradeSessionId);
    }
    if (!op) return null;
    const sessionOperation = kind === 'session' && ['createSession','attachSession'].includes(op.action) && op.targetId === `new:${destination}`;
    if (sessionOperation && needsOperationNotice(op)) {
      const receipt = this.db.prepare("SELECT json_extract(result,'$.status') AS status FROM channel_receipts WHERE event_id=?").get(original.eventId);
      if (receipt?.status !== op.status) {
        const auth = pendingSessionAuthorization(this.db,this.port,this.authorize,original,op.operationId);
        if (auth?.destination === destination) {
          const suffix = `outcome:${op.status}`;
          try {
            if (this.drafts.forOperation(operationId) && original.cardMessageId) {
              await this.patch(destination,original.cardMessageId,operationCard(op),`${operationId}:${suffix}`,auth.guard);
            } else {
              await this.showOutcome(original,operationCard(op),suffix,auth.guard,
                (card,id) => this.channel.deliver(destination,card,`${original.eventId}:${id}`,auth.guard));
            }
          } catch (error) {
            if (!(error instanceof ReadAuthorizationRevoked)) throw error;
          }
        }
      }
      if (op.status === 'failed' && this.drafts.forOperation(operationId)) this.rejectDraft(operationId);
      if (upgradeSessionId && op.status === 'failed' && !upgradeAttachUncertain(op.error?.code)) this.discardPendingUpgrade(operationId);
      return null;
    }
    if (op.status !== 'completed' || !op.result) return null;
    const proven = sessionOperation ? op.result.kind === 'session' :
      kind === 'artifact' && op.result.kind === 'artifact' && op.action === 'stageInputArtifact' &&
        !!pending.session_id && op.targetId === pending.session_id && this.channel.binding(destination) === pending.session_id;
    if (!proven) return null;
    if (upgradeSessionId && op.result.kind === 'session') {
      const guard = async () => {
        if (!await this.pendingUpgradeAuthorized(pending, original, upgradeSessionId)) {
          throw new ReadAuthorizationRevoked('pending upgrade unauthorized or changed');
        }
      };
      const result = await this.finishSession(original,pending,op,op.result.sessionId,guard,true);
      const derived = operationFromReceipt(result);
      return derived?.action === 'submitInput' ? derived : null;
    }
    const draft = this.drafts.forOperation(operationId);
    if (draft && op.result.kind === 'session') {
      const session = await this.service.getSession(op.result.sessionId);
      if (this.matchesDraftSession(draft,session) && !this.interactiveReady(session)) {
        const stillAuthorized = async () => pending.scope === this.channel.scope(destination) &&
          await this.authorize(original.identity,destination,session.sessionId) && pending.scope === this.channel.scope(destination);
        await this.service.restoreInteractive?.(session.sessionId,original.identity,stillAuthorized);
        if (!this.interactiveReady(await this.service.getSession(session.sessionId))) return null;
      }
    }
    const result = await this.channel.handle(
      {...original,eventId:`auto-finish:${operationId}`},
      {action:'finish',operationId},
    );
    const child = await this.advanceFirstPrompt(operationId) ?? await this.advanceUpgradePendingInput(operationId);
    if (child) return child;
    await this.flushDeliveries(operationId);
    return operationFromReceipt(result);
  }
}
