import type { DatabaseSync } from 'node:sqlite';
import type { UnifiedService } from './adapter.js';
import { payloadDigest, type Artifact, type Event, type Message, type MessageDeliveryMeta, type SessionSnapshot, type Turn } from './contracts.js';
import { decodeCursor } from './store.js';

export function parseCursorSeqStrict(cursor: string | undefined, sessionId: string, maxEventSeq: number):
  { ok: true; seq: number } | { ok: false } {
  if (!cursor) return { ok: false };
  try {
    const seq = decodeCursor(cursor, sessionId);
    return seq <= maxEventSeq ? { ok: true, seq } : { ok: false };
  } catch { return { ok: false }; }
}
export interface DeliveryWatermark {
  startEventSeq: number;
  baselineIds?: ReadonlySet<string> | undefined;
  knownIds?: ReadonlySet<string> | undefined;
  provenNewIds?: ReadonlySet<string> | undefined;
  replayUntilEventSeq?: number | null;
  replayIds?: ReadonlySet<string> | undefined;
  inFlightIds?: ReadonlySet<string> | undefined;
  messageEventSeq?: number | undefined;
}
export function evaluateMessageDelivery(message: Message, meta: MessageDeliveryMeta | undefined, cut: DeliveryWatermark): boolean {
  const id = message.messageId;
  if (cut.provenNewIds?.has(id) || cut.replayUntilEventSeq != null &&
      (cut.replayIds?.has(id) || !cut.replayIds && cut.messageEventSeq !== undefined && cut.messageEventSeq <= cut.replayUntilEventSeq)) return true;
  if (meta?.deliveryEligible === true) return meta.eligibleEventSeq !== null && meta.eligibleEventSeq > cut.startEventSeq;
  if (meta?.deliveryEligible === false) return false;
  return !cut.baselineIds?.has(id) && (cut.inFlightIds?.has(id) === true ||
    !cut.knownIds?.has(id) && cut.messageEventSeq !== undefined && cut.messageEventSeq > cut.startEventSeq);
}
export function messageEventSequences(events: readonly Event[], snapshot: SessionSnapshot): Map<string, number> {
  const revisions = new Map(snapshot.messages.map(m => [m.messageId, m.revision]));
  return new Map(events.filter(e => e.type === 'message.updated' && e.objectRevision === revisions.get(e.objectId))
    .map(e => [e.objectId, e.sequence]));
}
import type { FeishuPort } from './feishu-channel.js';
import type { ChannelCard } from './feishu-cards.js';
import { encodeCard } from './feishu-card-wire.js';
import { isTerminalTurn, readToolProgress, type ToolProgress } from './tool-progress.js';
import { aggregateTurnAssistantMessage, formatCardReplyBody } from './turn-reply.js';
import type { CompactTurnInfo, ContextUsageInfo } from './context-usage.js';
import { archiveProcessPage, formatCompactModelBadge, isSubagentActiveStatus, replyText, turnFinalReplyCard, turnProcessCard, type SessionSubagentActivity } from './turn-progress-card.js';
import { timestampMs, type TurnTiming, type TurnToolCounts } from './turn-progress-store.js';

function positiveEnvMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const LONG_TURN_NOTICE_MS = 120_000;
export const PROCESS_CARD_TEXT_DELAY_MS = positiveEnvMs('FEISHU_PROCESS_CARD_DELAY_MS', 5_000);
const PATCH_INTERVAL_MS = positiveEnvMs('FEISHU_PATCH_INTERVAL_MS', 2_500);
const HEARTBEAT_MS = 60_000;
const REJECTION_RETRY_MS = positiveEnvMs('FEISHU_REJECTION_RETRY_MS', 3_000);
const ROUND_SLOT_PREFIX = 'round-process:';
const PROCESS_MAX_ENTRIES = 12;
const PROCESS_MAX_TEXT = 5500;
const PROCESS_MAX_WIRE_BYTES = 20_000;

type BindingKey = [destination: string, sessionId: string, scope: string];
type SlotKey = [...BindingKey, turnId: string];
type Slot = { card_id: string | null; final: number; updated_at: number; current_message: string; latest_sequence: number };
type ProcessDelivery = 'ready' | 'retry_later' | 'abandoned';
type ReplyDelivery = 'sent' | 'retry_later' | 'rejected';
type ReplySlot = { card_id: string | null; delivery_id: string; signature: string; updated_at: number };
type SlotMessage = Pick<Message, 'messageId' | 'sequence' | 'revision' | 'final'>;
type ReplySignature = {
  digest: string;
  message?: SlotMessage | undefined;
  exactReply?: boolean | undefined;
  files?: string[];
  startedAtMs: number | null;
  endedAtMs: number | null;
  completedAtMs: number;
  status: Turn['status'];
  compactInfo?: CompactTurnInfo | undefined;
  contextUsage?: ContextUsageInfo | undefined;
  modelBadge?: string | undefined;
  toolCounts?: TurnToolCounts;
};
type CardAttempt = {
  view: View; message?: SlotMessage | undefined; plain: boolean; retryAfter: number;
  attempts?: number; unknownPatchAttempts?: number; replaced?: boolean; supersededDeliveries?: string[];
  page?: ProcessPage;
};
type ProcessEntry = { id: string; text: string; messageId?: string } | { id: string; tool: ToolProgress };
type ProcessPage = { anchor: string; index: number; createdAt: number; entries: ProcessEntry[];
  turnIds?: string[]; pending?: ProcessEntry[]; archiving?: ProcessEntry[]; archiveAbandoned?: boolean;
  archived: Record<string, string>; confirmed?: boolean; closed?: boolean };
type View = { schema: '1.0' | '2.0'; status: Turn['status'] | null; title: string; signature: string; content_signature?: string; delivery: string; dirty: number };
type PendingFinalization = Partial<Omit<TurnView, 'key' | 'provider' | 'sessionConnected' | 'interrupt' | 'guard' | 'requireMessageEvidence'>> & {
  turn: Turn;
  tools: ToolProgress[];
  replyRetryAfter?: number;
  replyPlain?: boolean;
  replyRateLimitAttempts?: number;
};

interface Dependencies {
  guard(key: BindingKey): Promise<void>;
  stamp(destination: string, card: ChannelCard): ChannelCard;
  wake(destination: string): void;
  readActiveSubagents?(session: SessionSnapshot['session']): Promise<readonly SessionSubagentActivity[] | undefined> | readonly SessionSubagentActivity[] | undefined;
}

interface TurnView {
  key: SlotKey;
  guard?: () => Promise<void>;
  requireMessageEvidence?: boolean;
  turn?: Turn | undefined;
  message?: Message | undefined;
  timing?: TurnTiming | undefined;
  tools: ToolProgress[];
  toolCounts?: TurnToolCounts | undefined;
  provider: SessionSnapshot['session']['native']['provider'];
  sessionConnected?: boolean;
  isCliReadonly?: boolean;
  interrupt?: { revision: number; controlGeneration: number };
  processCardId?: string;
  contextUsage?: ContextUsageInfo | null;
  activeSubagents?: readonly SessionSubagentActivity[] | undefined;
  processCard?: ChannelCard;
  page?: ProcessPage;
  exactReply?: boolean;
  roundTurnIds?: string[];
}

export function eventSequence(sessionId: string, cursor: string | undefined): number {
  try {
    const [id, sequence]: unknown[] = JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString());
    if (id === sessionId && Number.isSafeInteger(sequence) && Number(sequence) >= 0) return Number(sequence);
  } catch { /* Service substitutes may use opaque cursors. */ }
  return 0;
}

const streamId = (key: SlotKey): string => `stream:${payloadDigest([key[2], key[0], key[1], key[3]])}`;
const deliveryId = (prefix: string, key: SlotKey): string => `${prefix}:${payloadDigest(key)}`;
const readReplySignature = (slot: ReplySlot | undefined): ReplySignature | undefined =>
  slot?.signature.startsWith('{') ? JSON.parse(slot.signature) as ReplySignature : undefined;
const slotMessage = (message: Message | undefined): SlotMessage | undefined => message && {
  messageId: message.messageId, sequence: message.sequence, revision: message.revision, final: message.final,
};
const isStaleReplyMessage = (message: SlotMessage | undefined, prior: SlotMessage): boolean =>
  !message || message.sequence < prior.sequence || (message.messageId === prior.messageId &&
    (message.revision < prior.revision || prior.final && !message.final));
const replyFileVersion = (file: Pick<Artifact, 'artifactId' | 'contentVersion'>): string =>
  JSON.stringify([file.artifactId, file.contentVersion]);

function apiRejection(error: unknown): { platformCode?: number } | undefined {
  const failure = error as { deliveryKind?: string; platformCode?: number } | null;
  if (failure && (failure.deliveryKind === 'api_rejected' ||
    Number.isInteger(failure.platformCode) && failure.platformCode !== 0)) return failure;
}

export class TurnCardDelivery {
  private readonly timers = new Map<string, { key: SlotKey; at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly compactBaselines = new Map<string, {
    sessionId: string;
    operationId: string;
    beforeTokens: number | null;
    maxTokens: number | null;
    recordedAt: number;
    queued: boolean;
    turnId?: string;
  }>();
  private closed = false;
  private readonly processWrites = new Map<string, { settled: Promise<void>; dirty: boolean }>();
  private readonly finalizing = new Set<string>();
  private viewSchemaReady = false;
  constructor(private readonly db: DatabaseSync, private readonly service: UnifiedService,
    private readonly port: FeishuPort, private readonly deps: Dependencies) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_stream_cards (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, message_id TEXT NOT NULL, card_id TEXT, revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, final INTEGER NOT NULL, current_message TEXT NOT NULL, latest_sequence INTEGER NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,message_id));
      CREATE TABLE IF NOT EXISTS channel_turn_card_views (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, turn_id TEXT NOT NULL, schema TEXT NOT NULL, status TEXT, title TEXT NOT NULL, signature TEXT NOT NULL,
        delivery TEXT NOT NULL, dirty INTEGER NOT NULL, PRIMARY KEY(destination,session_id,binding_scope,turn_id));
      CREATE TABLE IF NOT EXISTS channel_turn_card_attempts (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, turn_id TEXT NOT NULL, attempt TEXT NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,turn_id));
      CREATE TABLE IF NOT EXISTS channel_turn_baseline (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, sequence INTEGER NOT NULL, PRIMARY KEY(destination,session_id,binding_scope));
      CREATE TABLE IF NOT EXISTS channel_turn_baseline_messages (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, message_id TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,message_id));
      CREATE TABLE IF NOT EXISTS channel_turn_notice_policy (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, sequence INTEGER NOT NULL, allowed INTEGER NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,sequence));
      CREATE TABLE IF NOT EXISTS channel_turn_pending_finalization (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, turn_id TEXT NOT NULL, terminal_input TEXT NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,turn_id));
      CREATE TABLE IF NOT EXISTS channel_turn_reply_cards (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, turn_id TEXT NOT NULL, card_id TEXT, delivery_id TEXT NOT NULL,
        signature TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(destination,session_id,binding_scope,turn_id));
      CREATE TABLE IF NOT EXISTS channel_round_process (destination TEXT NOT NULL, session_id TEXT NOT NULL,
        binding_scope TEXT NOT NULL, anchor_id TEXT NOT NULL, page TEXT NOT NULL,
        PRIMARY KEY(destination,session_id,binding_scope,anchor_id));
    `);
  }
  /** Record that the user triggered /compact so its turn card renders before/after context without hijacking other turns. */
  recordCompactBaseline(sessionId: string, operationId: string, beforeUsage: ContextUsageInfo | null, queued = false): void {
    const now = Date.now();
    for (const [opId, entry] of this.compactBaselines) {
      if (now - entry.recordedAt > 10 * 60_000) this.compactBaselines.delete(opId);
    }
    if (this.compactBaselines.size >= 64) {
      const oldest = this.compactBaselines.keys().next().value;
      if (oldest) this.compactBaselines.delete(oldest);
    }
    this.compactBaselines.set(operationId, {
      sessionId,
      operationId,
      beforeTokens: beforeUsage?.usedTokens ?? null,
      maxTokens: beforeUsage?.maxTokens ?? null,
      recordedAt: now,
      queued,
    });
  }
  clearCompactBaseline(operationId: string): void {
    this.compactBaselines.delete(operationId);
  }
  private resolveCompactInfo(
    sessionId: string,
    turn: Turn | undefined,
    turnId: string,
    turnStartedMs: number | null,
    currentUsage: ContextUsageInfo | null,
  ): CompactTurnInfo | undefined {
    const now = Date.now();
    let matched: {
      sessionId: string;
      operationId: string;
      beforeTokens: number | null;
      maxTokens: number | null;
      recordedAt: number;
      queued: boolean;
      turnId?: string;
    } | undefined;
    for (const [opId, entry] of this.compactBaselines) {
      if (now - entry.recordedAt > 10 * 60_000) {
        this.compactBaselines.delete(opId);
        continue;
      }
      if (entry.sessionId !== sessionId) continue;
      if (entry.turnId === turnId) {
        matched = entry;
        break;
      }
      if (turn?.inputId && entry.operationId === turn.inputId) {
        entry.turnId = turnId;
        matched = entry;
        break;
      }
    }
    if (!matched && !turn?.inputId) {
      for (const entry of this.compactBaselines.values()) {
        if (entry.sessionId !== sessionId || entry.turnId || entry.queued) continue;
        if (turnStartedMs !== null && turnStartedMs < entry.recordedAt - 5_000) continue;
        entry.turnId = turnId;
        matched = entry;
        break;
      }
    }
    if (!matched) return undefined;
    return {
      isCompact: true,
      beforeTokens: matched.beforeTokens,
      afterTokens: currentUsage?.usedTokens ?? null,
      maxTokens: currentUsage?.maxTokens ?? matched.maxTokens,
    };
  }
  hasPendingWork(key: BindingKey): boolean {
    const [destination, sessionId, scope] = key;
    const active = this.db.prepare(`SELECT 1 FROM channel_stream_cards s
      LEFT JOIN channel_turn_card_views v ON v.destination=s.destination AND v.session_id=s.session_id
        AND v.binding_scope=s.binding_scope AND v.turn_id=s.message_id
      WHERE s.destination=? AND s.session_id=? AND s.binding_scope=? AND
        (v.dirty=1 OR (v.status='running' OR v.status IS NULL AND s.final=0) AND NOT EXISTS (
          SELECT 1 FROM channel_deliveries WHERE delivery_id=v.delivery AND state='rejected'
        ) OR EXISTS (
          SELECT 1 FROM channel_deliveries d JOIN channel_delivery_diagnostics x USING(delivery_id)
          WHERE d.delivery_id=v.delivery AND d.state='unknown' AND x.kind='api_rejected' AND x.platform_code<>0
        )) LIMIT 1`).get(destination, sessionId, scope);
    if (active) return true;
    const pending = this.db.prepare(`SELECT 1 FROM channel_turn_pending_finalization
      WHERE destination=? AND session_id=? AND binding_scope=? LIMIT 1`).get(...key);
    return Boolean(pending || this.db.prepare(`SELECT 1 FROM channel_round_process WHERE destination=? AND session_id=? AND binding_scope=?
      AND json_extract(page,'$.closed') IS NULL AND (json_extract(page,'$.index')>0 AND json_extract(page,'$.confirmed')=0
        OR json_extract(page,'$.archiving') IS NOT NULL AND json_extract(page,'$.archiveAbandoned') IS NULL) LIMIT 1`).get(...key));
  }

  isBaselinedMessage(key: BindingKey, messageId: string, revision: number): boolean {
    const row = this.db.prepare(`SELECT revision FROM channel_turn_baseline_messages
      WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`)
      .get(...key, messageId) as { revision: number } | undefined;
    return Boolean(row && Number(row.revision) >= revision);
  }

  close(): void {
    this.closed = true;
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  discardOtherScopes(destination: string, scope: string): void {
    for (const [id, { key, timer }] of this.timers) {
      if (key[0] === destination && key[2] !== scope) { clearTimeout(timer); this.timers.delete(id); }
    }
    this.db.prepare('DELETE FROM channel_turn_pending_finalization WHERE destination=? AND binding_scope<>?').run(destination, scope);
    this.db.prepare('DELETE FROM channel_turn_card_attempts WHERE destination=? AND binding_scope<>?').run(destination, scope);
    this.db.prepare('DELETE FROM channel_turn_baseline_messages WHERE destination=? AND binding_scope<>?').run(destination, scope);
    this.db.prepare('DELETE FROM channel_round_process WHERE destination=? AND binding_scope<>?').run(destination, scope);
  }
  private cancel(key: SlotKey): void {
    const id = streamId(key);
    clearTimeout(this.timers.get(id)?.timer);
    this.timers.delete(id);
  }
  private schedule(key: SlotKey, at: number): void {
    if (this.closed) return;
    const id = streamId(key);
    if (this.timers.get(id)?.at === at) return;
    this.cancel(key);
    const timer = setTimeout(() => {
      if (this.timers.get(id)?.timer !== timer) return;
      this.timers.delete(id);
      if (!this.closed) this.deps.wake(key[0]);
    }, Math.max(0, at - Date.now()));
    timer.unref();
    this.timers.set(id, { key, at, timer });
  }
  baseline(key: BindingKey, cursor: string, history?: readonly Pick<Message, 'messageId' | 'revision'>[]): void {
    this.db.prepare('INSERT OR IGNORE INTO channel_turn_baseline VALUES (?,?,?,?)').run(...key, eventSequence(key[1], cursor));
    if (history) {
      const insert = this.db.prepare('INSERT OR IGNORE INTO channel_turn_baseline_messages VALUES (?,?,?,?,?)');
      // An empty history is still a captured baseline.
      insert.run(...key, '', -1);
      for (const message of history) insert.run(...key, message.messageId, message.revision);
    }
  }
  private async backfillReadonlyBaseline(key: BindingKey): Promise<void> {
    const missing = this.db.prepare(`SELECT 1 FROM channel_history_baselines h
      WHERE h.destination=? AND h.session_id=? AND h.binding_scope=? AND NOT EXISTS (
        SELECT 1 FROM channel_turn_baseline_messages b
        WHERE b.destination=h.destination AND b.session_id=h.session_id AND b.binding_scope=h.binding_scope
      )`);
    if (!missing.get(...key)) return;
    await this.deps.guard(key);
    this.journal(() => {
      if (!missing.get(...key)) return;
      this.db.prepare(`INSERT OR IGNORE INTO channel_turn_baseline_messages
        SELECT destination,session_id,?,message_id,revision FROM channel_known_messages
        WHERE destination=? AND session_id=?`).run(key[2], key[0], key[1]);
      this.db.prepare('INSERT OR IGNORE INTO channel_turn_baseline_messages VALUES (?,?,?,?,?)').run(...key, '', -1);
    });
  }
  noticePolicy(key: BindingKey, sequence: number, prior: boolean, allowed: boolean): void {
    if (prior === allowed) return;
    this.db.prepare('INSERT OR IGNORE INTO channel_turn_notice_policy VALUES (?,?,?,?,?)').run(...key, -1, Number(prior));
    this.db.prepare('INSERT OR REPLACE INTO channel_turn_notice_policy VALUES (?,?,?,?,?)')
      .run(...key, sequence, Number(allowed));
  }
  private slot(key: SlotKey): Slot | undefined {
    return this.db.prepare('SELECT * FROM channel_stream_cards WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?')
      .get(...key) as Slot | undefined;
  }
  private replySlot(key: SlotKey): ReplySlot | undefined {
    return this.db.prepare(`SELECT card_id,delivery_id,signature,updated_at FROM channel_turn_reply_cards
      WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).get(...key) as ReplySlot | undefined;
  }
  hasSentReply(key: SlotKey): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM channel_turn_reply_cards r JOIN channel_deliveries d USING(delivery_id)
      WHERE r.destination=? AND r.session_id=? AND r.binding_scope=? AND r.turn_id=? AND d.state='sent'`).get(...key));
  }
  isExactReplyMessage(key: BindingKey, messageId: string, sentOnly = false): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM channel_turn_reply_cards r JOIN channel_deliveries d USING(delivery_id)
      WHERE destination=? AND session_id=? AND binding_scope=? AND (?=0 OR d.state='sent') AND CASE WHEN json_valid(signature) THEN
        json_extract(signature,'$.exactReply')=1 AND json_extract(signature,'$.message.messageId')=? END LIMIT 1`)
      .get(...key, Number(sentOnly), messageId));
  }
  private pendingFinalization(key: SlotKey): PendingFinalization | undefined {
    const row = this.db.prepare(`SELECT terminal_input FROM channel_turn_pending_finalization
      WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).get(...key) as { terminal_input: string } | undefined;
    return row && JSON.parse(row.terminal_input) as PendingFinalization;
  }
  hasPendingFinalization(key: SlotKey): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM channel_turn_pending_finalization
      WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).get(...key));
  }
  private clearFinalization(key: SlotKey): void {
    this.db.prepare(`DELETE FROM channel_turn_pending_finalization
      WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
  }
  private saveFinalization(key: SlotKey, input: PendingFinalization): void {
    this.db.prepare(`INSERT INTO channel_turn_pending_finalization VALUES (?,?,?,?,?)
      ON CONFLICT(destination,session_id,binding_scope,turn_id) DO UPDATE SET terminal_input=excluded.terminal_input
      WHERE terminal_input<>excluded.terminal_input`).run(...key, JSON.stringify(input));
  }
  private view(key: SlotKey): View | undefined {
    if (!this.viewSchemaReady) {
      const columns = this.db.prepare('PRAGMA table_info(channel_turn_card_views)').all();
      if (!columns.some(column => column.name === 'content_signature')) {
        this.db.exec("ALTER TABLE channel_turn_card_views ADD COLUMN content_signature TEXT NOT NULL DEFAULT ''");
      }
      this.viewSchemaReady = true;
    }
    return this.db.prepare('SELECT * FROM channel_turn_card_views WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?')
      .get(...key) as View | undefined;
  }
  private saveView(key: SlotKey, view: View): void {
    this.db.prepare(`INSERT OR REPLACE INTO channel_turn_card_views
      (destination,session_id,binding_scope,turn_id,schema,status,title,signature,delivery,dirty,content_signature)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(...key, view.schema, view.status, view.title, view.signature, view.delivery, view.dirty, view.content_signature ?? '');
  }
  private async deliveryState(id: string): Promise<'sent' | 'suppressed' | 'rejected' | 'not_sent' | 'unknown' | undefined> {
    const row = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(id) as {state: string} | undefined;
    if (row?.state === 'sent' || row?.state === 'suppressed' || row?.state === 'rejected') return row.state;
    if (row?.state !== 'unknown') return undefined;
    const receipt = await this.port.lookupDelivery?.(id) ?? 'unknown';
    if (receipt === 'sent') {
      this.delivered(id);
    } else if (receipt === 'unknown' && this.db.prepare(`SELECT 1 FROM channel_delivery_diagnostics
      WHERE delivery_id=? AND kind='api_rejected' AND platform_code<>0`).get(id)) {
      return 'not_sent';
    }
    return receipt;
  }
  private claim(id: string, state: 'unknown' | 'suppressed' = 'unknown'): boolean {
    const claimed = !!this.db.prepare('INSERT OR IGNORE INTO channel_deliveries VALUES (?,?)').run(id, state).changes;
    if (claimed) this.db.prepare('DELETE FROM channel_delivery_diagnostics WHERE delivery_id=?').run(id);
    return claimed;
  }
  private delivered(id: string): void {
    this.db.prepare("UPDATE channel_deliveries SET state='sent' WHERE delivery_id=?").run(id);
  }
  private journal(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try { write(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private attempt(key: SlotKey): CardAttempt | undefined {
    const row = this.db.prepare(`SELECT attempt FROM channel_turn_card_attempts
      WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).get(...key) as { attempt: string } | undefined;
    return row && JSON.parse(row.attempt) as CardAttempt;
  }
  private saveAttempt(key: SlotKey, attempt: CardAttempt): void {
    this.db.prepare('INSERT OR REPLACE INTO channel_turn_card_attempts VALUES (?,?,?,?,?)').run(...key, JSON.stringify(attempt));
  }
  private confirmCard(key: SlotKey, attempt: CardAttempt, cardId: string | null): void {
    this.journal(() => {
      this.delivered(attempt.view.delivery);
      if (cardId !== null && attempt.supersededDeliveries?.length) {
        const stmt = this.db.prepare("UPDATE channel_deliveries SET state='suppressed' WHERE delivery_id=? AND state='unknown'");
        for (const staleId of attempt.supersededDeliveries) {
          if (staleId && staleId !== attempt.view.delivery) stmt.run(staleId);
        }
      }
      this.saveView(key, { ...attempt.view, dirty: 0 });
      this.recordSlot(key, cardId, attempt.message);
      if (attempt.page) this.saveProcessPage(key, attempt.page);
      this.db.prepare(`DELETE FROM channel_turn_card_attempts
        WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
    });
  }
  private clearUnknown(id: string): void {
    this.db.prepare("DELETE FROM channel_deliveries WHERE delivery_id=? AND state='unknown'").run(id);
  }
  private async writeCard(key: SlotKey, card: ChannelCard, cardId: string | null, attempt: CardAttempt,
    guard: () => Promise<void>, prepareSlot?: () => void): Promise<ProcessDelivery> {
    const [destination] = key;
    const { view, plain } = attempt;
    const id = view.delivery;
    let claimed = false;
    this.journal(() => {
      claimed = this.claim(id);
      if (claimed) {
        prepareSlot?.();
        this.saveAttempt(key, attempt);
      }
    });
    if (!claimed) return 'retry_later';
    try {
      const payload = this.deps.stamp(destination, plain ? { ...card, format: 'plain' } : card);
      if (cardId) await this.port.update(destination, cardId, payload, id, guard);
      else cardId = await this.port.send(destination, payload, id, guard) ?? null;
    } catch (error) {
      const failure = apiRejection(error);
      if (!failure) {
        await guard();
        if (isTerminalTurn(view.status ?? undefined)) this.schedule(key, Date.now());
        throw error;
      }
      const attempts = (attempt.attempts ?? 0) + Number(failure.platformCode === 230429);
      let retry: CardAttempt | undefined;
      if (failure.platformCode === 230099 && !plain) {
        retry = { ...attempt, plain: true, view: { ...view, delivery: `${id}:plain` }, retryAfter: 0 };
      } else if (failure.platformCode === 230429 && attempts <= 6) {
        const delay = Math.min(30_000, REJECTION_RETRY_MS * 2 ** (attempts - 1));
        retry = { ...attempt, attempts, retryAfter: Date.now() + delay };
      }
      await guard();
      this.journal(() => {
        if (retry?.view.delivery === id) this.clearUnknown(id);
        else this.db.prepare("UPDATE channel_deliveries SET state='rejected' WHERE delivery_id=?").run(id);
        this.db.prepare("INSERT OR REPLACE INTO channel_delivery_diagnostics VALUES (?, 'api_rejected', ?)")
          .run(id, failure.platformCode ?? null);
        if (retry) this.saveAttempt(key, retry);
        else {
          this.saveView(key, { ...view, dirty: 0 });
          this.db.prepare(`DELETE FROM channel_turn_card_attempts
            WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
        }
      });
      if (!retry) {
        this.cancel(key);
        return 'abandoned';
      }
      if (!retry.retryAfter) return this.writeCard(key, card, retry.replaced ? null : cardId, retry, guard);
      this.schedule(key, retry.retryAfter);
      return 'retry_later';
    }
    await guard();
    this.confirmCard(key, attempt, cardId);
    return 'ready';
  }
  private async registeredReplyFiles(sessionId: string, message: Message): Promise<Artifact[]> {
    try {
      const files = await this.service.findRegisteredReplyFiles?.(sessionId, message.blocks) ?? [];
      return files.filter(file => file.sessionId === sessionId);
    } catch { return []; /* File actions are optional. */ }
  }

  private async cardState(input: TurnView, status: Turn['status'], schema: '1.0' | '2.0', prior?: ReplySignature) {
    const { key, message, tools, toolCounts, provider, timing, sessionConnected, interrupt } = input;
    const [, sessionId, scope] = key;
    const terminal = isTerminalTurn(status);
    const start = timing?.startedMs ?? timestampMs(input.turn?.startedAt) ?? prior?.startedAtMs ?? null;
    const end = timing?.endedMs ?? timestampMs(input.turn?.endedAt) ?? prior?.endedAtMs ?? null;
    const duration = start === null ? null : !terminal ? Math.max(0, Date.now() - start)
      : end !== null && end >= start ? end - start : null;
    const files = message && terminal ? await this.registeredReplyFiles(sessionId, message) : [];
    let contextUsage = input.contextUsage ?? null;
    if (input.contextUsage === undefined) {
      try { contextUsage = await this.service.getContextUsage?.(sessionId) ?? null; }
      catch { /* Context data is optional. */ }
    }
    if (!contextUsage) contextUsage = prior?.contextUsage ?? null;
    let modelBadge = '';
    try {
      const settings = await this.service.getConfirmedSettings?.(sessionId);
      modelBadge = formatCompactModelBadge(
        input.turn?.model ?? settings?.model ?? contextUsage?.model,
        settings?.preferences?.reasoningEffort ?? settings?.preferences?.effort,
      );
    } catch {
      modelBadge = formatCompactModelBadge(input.turn?.model ?? contextUsage?.model);
    }
    const compactInfo = prior?.compactInfo ?? this.resolveCompactInfo(sessionId, input.turn, key[3], start, contextUsage);
    if (!input.turn?.model) modelBadge = prior?.modelBadge ?? modelBadge;
    const isCliReadonly = input.isCliReadonly ?? scope.includes('"access_mode":"read_only"');
    return {
      provider, status, schema, message, tools, toolCounts: toolCounts ?? (tools.length === 0 ? prior?.toolCounts : undefined),
      duration, files, turnId: input.turn?.turnId ?? key[3], sessionId,
      sessionConnected: Boolean(sessionConnected), isCliReadonly,
      startedAtMs: start, endedAtMs: end, completedAtMs: end ?? prior?.completedAtMs ?? Date.now(),
      ...(input.activeSubagents?.length ? { activeSubagents: input.activeSubagents } : {}),
      ...(modelBadge ? { modelBadge } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...(compactInfo ? { compactInfo } : {}),
      ...(status === 'running' && !isCliReadonly && sessionConnected && interrupt ? {
        stopAction: { label: '⏹ 中断当前回复',
          value: { action: 'stop', turnId: input.turn?.turnId ?? key[3], ...interrupt, lockTurn: true } },
      } : {}),
    };
  }

  private async putCard(input: TurnView): Promise<ProcessDelivery> {
    const { key, message, tools, sessionConnected } = input;
    const status = input.turn?.status ?? 'running';
    const terminal = isTerminalTurn(status);
    const binding: BindingKey = [key[0], key[1], key[2]];
    const guard = input.guard ?? (() => this.deps.guard(binding));
    let current = this.slot(key);
    let old = this.view(key);
    if (!terminal && isTerminalTurn(old?.status ?? undefined)) return 'abandoned';
    let cardId = current?.card_id ?? null;
    const firstId = streamId(key);
    const finalId = deliveryId('turn-process-final', key);
    let pending = this.attempt(key);
    let rejected = false;
    const staleDeliveries: string[] = [];
    const abandonUnknown = (view: View): ProcessDelivery => {
      this.journal(() => {
        // Keep the ambiguous write visible for reconciliation while settling the process view locally.
        this.db.prepare("INSERT OR IGNORE INTO channel_delivery_diagnostics VALUES (?, 'unknown', NULL)").run(view.delivery);
        this.saveView(key, {
          ...view, status, dirty: 0, delivery: view.delivery.startsWith(finalId) ? view.delivery : finalId,
        });
        this.db.prepare(`DELETE FROM channel_turn_card_attempts
          WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
      });
      return 'abandoned';
    };
    if (pending) {
      const receipt = await this.deliveryState(pending.view.delivery);
      await guard();
      const pendingTerminal = isTerminalTurn(pending.view.status ?? undefined);
      // A live PATCH rejected by the platform leaves its cooldown on this card.
      if (terminal && cardId && pending.attempts && pending.retryAfter > Date.now() &&
        (receipt === undefined || receipt === 'not_sent')) {
        this.schedule(key, pending.retryAfter);
        return 'retry_later';
      }
      if (terminal && (pending.replaced || !pending.view.delivery.startsWith(finalId)) && receipt !== 'unknown' && receipt !== 'sent') {
        // A queued retry under a live or legacy delivery key cannot serve as the archive write.
        this.journal(() => {
          if (receipt === 'not_sent') this.clearUnknown(pending!.view.delivery);
          this.db.prepare(`DELETE FROM channel_turn_card_attempts
            WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
          if (!cardId) this.db.prepare(`DELETE FROM channel_stream_cards
            WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`).run(...key);
        });
        if (!cardId) return 'ready';
        pending = undefined;
      } else if (receipt === 'unknown') {
        // An interrupted non-terminal PATCH on an existing cardId is fully superseded by any newer/terminal
        // view because im.message.patch is an idempotent full-card replacement. Discard the stale attempt so
        // completed/failed/interrupted turns never deadlock behind an orphaned running heartbeat PATCH.
        if (cardId !== null && !pending.replaced && !pendingTerminal) {
          // Keep the stale receipt linked until a replacement PATCH can run.
          const patchAt = current!.updated_at + PATCH_INTERVAL_MS;
          if (!terminal && patchAt > Date.now()) {
            this.schedule(key, patchAt);
            return 'retry_later';
          }
          if (pending.supersededDeliveries?.length) staleDeliveries.push(...pending.supersededDeliveries);
          staleDeliveries.push(pending.view.delivery);
          this.journal(() => {
            this.db.prepare(`DELETE FROM channel_turn_card_attempts
              WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=?`).run(...key);
          });
          if (old) old = { ...old, signature: '', dirty: 1 };
          pending = undefined;
        } else {
          if (!terminal) return 'abandoned';
          if (cardId === null || pending.replaced || !pendingTerminal) return abandonUnknown(pending.view);
          const previousRetry = /:patch-retry-(\d+)(?::plain)?$/.exec(pending.view.delivery);
          const unknownAttempts = pending.unknownPatchAttempts ?? (previousRetry ? Number(previousRetry[1]) : 0);
          if (unknownAttempts >= 3) return abandonUnknown(pending.view);
          const nextAttempt = unknownAttempts + 1;
          const retryDelivery = `${finalId}:patch-retry-${nextAttempt}`;
          const nextSuperseded = [...new Set([...(pending.supersededDeliveries ?? []), pending.view.delivery])];
          const nextPending: CardAttempt = {
            ...pending,
            unknownPatchAttempts: nextAttempt,
            retryAfter: Date.now() + Math.min(20_000, 5_000 * 2 ** (nextAttempt - 1)),
            supersededDeliveries: nextSuperseded,
            view: { ...pending.view, delivery: retryDelivery },
          };
          this.saveAttempt(key, nextPending);
          this.schedule(key, nextPending.retryAfter);
          return 'retry_later';
        }
      } else if (receipt === 'sent') {
        if (!cardId || pending.replaced) {
          cardId = await this.port.lookupMessageId?.(pending.view.delivery) ?? null;
          await guard();
        }
        this.confirmCard(key, pending, cardId);
        old = this.view(key);
        current = this.slot(key);
        pending = undefined;
      } else if (pending.retryAfter > Date.now()) {
        this.schedule(key, pending.retryAfter);
        return 'retry_later';
      } else if (receipt === 'not_sent') {
        this.clearUnknown(pending.view.delivery);
      }
    } else if (old) {
      // Older versions recorded the target view before the Feishu request settled.
      const receipt = await this.deliveryState(old.delivery);
      await guard();
      if (terminal && old.delivery.startsWith(finalId) && old.dirty === 0) {
        return receipt === 'sent' ? 'ready' : 'abandoned';
      }
      if (receipt === 'unknown') {
        if (!cardId || isTerminalTurn(old.status ?? undefined)) {
          return terminal ? abandonUnknown(old) : 'abandoned';
        }
        staleDeliveries.push(old.delivery);
        old = { ...old, signature: '', dirty: 1 };
      } else {
        rejected = receipt === 'rejected';
        if (receipt === 'not_sent') {
          this.clearUnknown(old.delivery);
          old = { ...old, status: null, title: '', signature: '', dirty: 1 };
          this.saveView(key, old);
          if (!cardId && isTerminalTurn(input.turn?.status)) {
            this.db.prepare(`DELETE FROM channel_stream_cards
              WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`).run(...key);
            return 'ready';
          }
        } else if (receipt === 'sent' && !cardId) {
          cardId = await this.port.lookupMessageId?.(old.delivery) ?? null;
          await guard();
          if (cardId) this.db.prepare(`UPDATE channel_stream_cards SET card_id=?
            WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`).run(cardId, ...key);
        }
      }
    }
    if (rejected && (old?.delivery.startsWith(finalId) || !terminal)) return 'abandoned';
    const now = Date.now();
    const schema = old?.schema ?? (cardId && !input.processCardId ? '1.0' : '2.0');
    const state = await this.cardState(input, status, schema);
    await guard();
    if (!terminal && (this.replySlot(key) || this.hasPendingFinalization(key))) return 'abandoned';
    if (status === 'queued') return 'abandoned';
    if (!terminal && !cardId && !pending && !old?.delivery) {
      const immediate = tools.some(tool => tool.tool !== 'thinking' || tool.phase === 'running') ||
        (input.toolCounts?.totalTools ?? 0) > tools.filter(tool => tool.tool === 'thinking').length ||
        Boolean(input.activeSubagents?.length || state.compactInfo?.isCompact || state.turnId.startsWith('wakeup:') || input.page?.index);
      if (!immediate) {
        if (!message?.blocks.some(block => block.type === 'text' && block.text.trim())) return 'abandoned';
        const started = current?.updated_at || now;
        if (!current) {
          this.db.prepare("INSERT OR IGNORE INTO channel_stream_cards VALUES (?,?,?,?,NULL,0,?,0,'',0)").run(...key, started);
          current = this.slot(key);
        }
        if (started + PROCESS_CARD_TEXT_DELAY_MS > now) {
          this.schedule(key, started + PROCESS_CARD_TEXT_DELAY_MS);
          return 'retry_later';
        }
      }
    }
    this.cancel(key);
    // For terminal processing an existing Feishu message ID is required, even when creation just reconciled.
    if (terminal && !cardId) return 'abandoned';
    if (terminal && !pending && old?.delivery.startsWith(finalId) &&
      await this.deliveryState(old.delivery) === 'sent') return 'ready';
    const card = input.processCard ?? turnProcessCard(state);
    const signature = payloadDigest(card);
    // A duration-only change must never turn a heartbeat into a Feishu PATCH.
    const contentSignature = payloadDigest([status, terminal ? card : input.page
      ? { ...card, subtitle: state.startedAtMs } : { ...card, footer: state.startedAtMs }]);
    const heartbeat = () => {
      const start = state.startedAtMs;
      if (!terminal && sessionConnected && start !== null) {
        this.schedule(key, Math.max(now + 1, start + (Math.floor((now - start) / HEARTBEAT_MS) + 1) * HEARTBEAT_MS));
      }
    };
    if (!terminal && !pending && old?.status === status && staleDeliveries.length === 0 &&
      (old.signature === signature || old.content_signature === contentSignature)) {
      if (old.dirty || !old.content_signature) this.saveView(key, { ...old, dirty: 0, content_signature: contentSignature });
      heartbeat();
      return 'ready';
    }
    if (!terminal && !pending && cardId && current && current.updated_at + PATCH_INTERVAL_MS > now) {
      this.saveView(key, { schema, status: old?.status ?? null, title: old?.title ?? '', signature: old?.signature ?? '',
        content_signature: staleDeliveries.length ? '' : old?.content_signature ?? '', delivery: old?.delivery ?? firstId, dirty: 1 });
      this.schedule(key, current.updated_at + PATCH_INTERVAL_MS);
      return 'retry_later';
    }
    // A confirmed create can be patched only when its message ID is known.
    if (!cardId && old?.signature && !rejected && !pending?.replaced) return 'abandoned';
    const uniqueStale = [...new Set([...(pending?.supersededDeliveries ?? []), ...staleDeliveries])];
    const id = terminal ? finalId
      : cardId
        ? `turn-update:${payloadDigest(uniqueStale.length ? [key, old?.delivery ?? firstId, signature, uniqueStale] : [key, old?.delivery ?? firstId, signature])}`
        : firstId;
    const attempt: CardAttempt = {
      ...pending,
      ...(uniqueStale.length ? { supersededDeliveries: uniqueStale } : {}),
      view: { schema, status: status ?? null, title: card.title, signature, content_signature: contentSignature,
        delivery: pending?.view.delivery ?? id, dirty: 1 },
      message: slotMessage(message),
      plain: pending?.plain ?? false, retryAfter: pending?.retryAfter ?? 0,
      ...(input.page ? { page: input.page } : {}),
    };
    const ready = await this.writeCard(key, card, attempt.replaced ? null : cardId, attempt, guard, () => {
      if (!current) this.db.prepare("INSERT INTO channel_stream_cards VALUES (?,?,?,?,NULL,0,0,0,'',0)").run(...key);
      this.saveView(key, old ? { ...old, dirty: 1 }
        : { schema, status: null, title: '', signature: '', delivery: '', dirty: 1 });
    });
    if (ready === 'ready') heartbeat();
    return ready;
  }
  private recordSlot(key: SlotKey, cardId: string | null, message?: SlotMessage): void {
    this.db.prepare(`UPDATE channel_stream_cards SET card_id=?,updated_at=?,current_message=?,latest_sequence=?,revision=?,final=?
      WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`)
      .run(cardId, Date.now(), message?.messageId ?? '', message?.sequence ?? 0, message?.revision ?? 0, Number(!!message?.final), ...key);
  }

  async renderStreamMessage(input: TurnView): Promise<boolean> {
    const { key } = input;
    const id = streamId(key);
    if (this.closed || this.finalizing.has(id) || this.replySlot(key) || this.hasPendingFinalization(key)) return false;
    const inFlight = this.processWrites.get(id);
    if (inFlight) {
      inFlight.dirty = true;
      return false;
    }
    const result = this.putCard(input);
    const write = { settled: result.then(() => undefined, () => undefined), dirty: false };
    this.processWrites.set(id, write);
    try {
      return await result === 'ready';
    } finally {
      this.processWrites.delete(id);
      if (write.dirty && !this.closed && !this.finalizing.has(id)) {
        // Read the latest snapshot on the next wake, using the ordinary window.
        const slot = this.slot(key);
        const next = slot?.card_id ? slot.updated_at + PATCH_INTERVAL_MS : this.timers.get(id)?.at ?? Date.now();
        this.schedule(key, Math.max(next, this.attempt(key)?.retryAfter ?? 0));
      }
    }
  }

  private processPage(key: BindingKey, anchor: string): ProcessPage | undefined {
    const row = this.db.prepare(`SELECT page FROM channel_round_process
      WHERE destination=? AND session_id=? AND binding_scope=? AND anchor_id=?`).get(...key, anchor);
    return row && JSON.parse(String(row.page)) as ProcessPage;
  }
  private saveProcessPage(key: BindingKey | SlotKey, page: ProcessPage): void {
    this.db.prepare('INSERT OR REPLACE INTO channel_round_process VALUES (?,?,?,?,?)')
      .run(key[0], key[1], key[2], page.anchor, JSON.stringify(page));
  }
  async syncRoundProcess(input: TurnView, anchor: string, messages: readonly Message[], closing = false): Promise<boolean> {
    if (this.closed) return false;
    const binding: BindingKey = [input.key[0], input.key[1], input.key[2]];
    const now = Date.now();
    const maxAgeMs = positiveEnvMs('FEISHU_PROCESS_CARD_MAX_AGE_MS', 20 * 60_000);
    const pageKey = (index: number): SlotKey => [...binding, `${ROUND_SLOT_PREFIX}${payloadDigest([anchor, index])}`];
    const guard = input.guard ?? (() => this.deps.guard(binding));
    await guard();
    const saved = this.processPage(binding, anchor);
    if (input.processCardId && !saved) {
      this.db.prepare("INSERT OR IGNORE INTO channel_stream_cards VALUES (?,?,?,?,?,0,?,0,'',0)")
        .run(...pageKey(0), input.processCardId, now - PATCH_INTERVAL_MS);
    }
    if (closing && !saved && !this.slot(pageKey(0))) return true;
    let page = saved ?? { anchor, index: 0, createdAt: now, entries: [], archived: {} };
    if (page.closed || page.archiveAbandoned) return Boolean(page.closed || closing);
    if (input.roundTurnIds) page = { ...page, turnIds: [...new Set([...page.turnIds ?? [], ...input.roundTurnIds])] };
    const status = closing ? (isTerminalTurn(input.turn?.status) ? input.turn!.status : 'completed') : 'running';
    const turn = { ...input.turn, turnId: input.turn?.turnId ?? anchor, sessionId: binding[1], status,
      startedAt: input.turn?.startedAt ?? null, endedAt: input.turn?.endedAt ?? null,
      inputId: input.turn?.inputId ?? null, model: input.turn?.model ?? null, outputIds: [] } satisfies Turn;
    const state = await this.cardState({ ...input, turn, message: undefined }, status, '2.0');
    await guard();
    const latest = new Map<string, ProcessEntry>();
    const subagents = input.activeSubagents?.map(s => ({ ...s, agentName: s.agentName.slice(0, 100),
      ...(s.activity ? { activity: s.activity.slice(0, 200) } : {}) }));
    for (const tool of input.tools) {
      const generation = 'connectionGeneration' in tool ? tool.connectionGeneration ?? null : null;
      const id = payloadDigest([tool.turnId, generation, tool.callId]);
      latest.set(id, { id, tool: { turnId: tool.turnId, callId: id, phase: tool.phase, tool: tool.tool, summary: tool.summary.slice(0, 800) } });
    }
    for (const subagent of subagents ?? []) {
      const id = payloadDigest(['subagent', subagent.conversationId]);
      latest.set(id, { id, text: `子代理 ${subagent.agentName} · ${subagent.activity || subagent.status}` });
    }
    for (const message of messages) {
      const parts = formatCardReplyBody(replyText(message), false).text.split(/\n{2,}/)
        .flatMap(paragraph => paragraph.match(/[\s\S]{1,1000}/gu) ?? []);
      parts.forEach((part, index) => {
        const id = payloadDigest(['message', message.messageId, index]);
        if (part.trim()) latest.set(id, { id, text: part, messageId: message.messageId });
      });
    }
    const previews = [...latest.values()].filter(entry => 'text' in entry && entry.messageId);
    const render = (entries: readonly ProcessEntry[], archived = false): ChannelCard => {
      const visible = new Set(entries.map(entry => entry.id));
      const preview = archived ? undefined : previews.findLast(entry => visible.has(entry.id));
      const top = preview && 'text' in preview ? preview.text : undefined;
      const texts = entries.flatMap(entry => entry.id !== preview?.id && 'text' in entry ? [entry.text] : []);
      const tools = entries.flatMap(entry => 'tool' in entry ? [entry.tool] : []);
      return turnProcessCard({ ...state, status: archived ? (closing ? status : 'completed') : 'running',
        tools, toolCounts: undefined, activeSubagents: subagents, continuation: page.index > 0,
        processHistory: texts, message: top ? { messageId: anchor, sessionId: binding[1], turnId: turn.turnId,
          role: 'assistant', blocks: [{ type: 'text', text: top }], sequence: 0, revision: 0, final: false, source: 'bridge' } : undefined });
    };
    const fits = (card: ChannelCard) => card.text.length + (card.executionLog?.lines.join('\n').length ?? 0) <= PROCESS_MAX_TEXT &&
      Buffer.byteLength(JSON.stringify(encodeCard(this.deps.stamp(binding[0], card)))) <= PROCESS_MAX_WIRE_BYTES;
    const fit = (items: ProcessEntry[], archived = false) => {
      items = items.slice(0, PROCESS_MAX_ENTRIES);
      let card = render(items, archived);
      while (items.length > 1 && (!fits(card) || !archived && !fits(render(items, true)))) {
        items = items.slice(0, -1);
        card = render(items, archived);
      }
      return { items, card };
    };
    const archive = async (card: ChannelCard) => {
      const key = pageKey(page.index);
      this.cancel(key);
      return await this.putCard({ ...input, key, turn: { ...turn, status: closing ? status : 'completed' },
        message: undefined, processCard: card });
    };
    const entries = new Map([...page.entries, ...page.pending ?? []].filter(entry => !('text' in entry) ||
      !closing || !input.message || entry.messageId !== input.message.messageId).map(entry => [entry.id, entry]));
    for (const [id, entry] of latest) if (page.archived[id] !== payloadDigest(entry)) entries.set(id, entry);
    let all = [...entries.values()];
    if (!all.length && !saved && !this.slot(pageKey(page.index))) return true;
    let { items: shown, card } = fit(all);
    const current = pageKey(page.index);
    if (closing && page.index === 0 && shown.length === all.length && !this.slot(current)?.card_id && !this.attempt(current) && !this.view(current)?.delivery) {
      this.cancel(current);
      this.db.prepare('DELETE FROM channel_stream_cards WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?').run(...current);
      this.saveProcessPage(binding, { ...page, pending: [], closed: true });
      return true;
    }
    if (page.archiving || closing && this.slot(pageKey(page.index))?.card_id ||
        page.confirmed && (now >= page.createdAt + maxAgeMs || shown.length < all.length)) {
      const batch = page.archiving ?? fit(closing ? all : page.entries, true).items;
      const archived = { ...page.archived, ...Object.fromEntries(batch.map(entry => [entry.id, payloadDigest(entry)])) };
      const remaining = all.filter(entry => archived[entry.id] !== payloadDigest(entry));
      this.saveProcessPage(binding, { ...page, pending: all, archiving: batch });
      const archiveCard = render(batch, true);
      const receipt = await archive(!closing || remaining.length ? archiveProcessPage(archiveCard) : archiveCard);
      if (receipt === 'abandoned') {
        this.saveProcessPage(binding, { ...page, pending: all, archiving: batch, archiveAbandoned: true });
        return closing;
      }
      if (receipt !== 'ready') return false;
      const closed = closing && !remaining.length;
      const { archiving: _, archiveAbandoned: _abandoned, ...previous } = page;
      page = { ...previous, index: page.index + Number(!closed), createdAt: now,
        entries: [], pending: remaining, archived, confirmed: false, ...(closed ? { closed } : {}) };
      this.saveProcessPage(binding, page);
      if (closed) return true;
      all = remaining;
      ({ items: shown, card } = fit(all));
    }
    const next = { ...page, entries: shown, pending: all.slice(shown.length), confirmed: true };
    const key = pageKey(page.index);
    this.saveProcessPage(binding, { ...page, pending: all });
    if (!await this.renderStreamMessage({ ...input, key, turn: { ...turn, status: 'running' }, processCard: card, page: next })) return false;
    this.saveProcessPage(binding, next);
    if (closing || shown.length < all.length) this.schedule(key, now + PATCH_INTERVAL_MS);
    else {
      const timer = this.timers.get(streamId(key));
      const expires = next.createdAt + maxAgeMs;
      if (expires > now && (!timer || expires < timer.at)) this.schedule(key, expires);
    }
    return !closing;
  }
  async needsFinalization(input: TurnView, messages: readonly Message[], events: readonly Event[],
    expiredFrom: number | undefined, unseenMessage: boolean, opaque?: boolean): Promise<boolean> {
    const { key, message, turn, timing } = input;
    if (this.hasPendingFinalization(key)) return true;
    const reply = this.replySlot(key);
    if (!reply || !this.db.prepare("SELECT 1 FROM channel_deliveries WHERE delivery_id=? AND state='sent'")
      .get(reply.delivery_id)) return true;

    const prior = readReplySignature(reply);
    if (prior?.message && isStaleReplyMessage(message, prior.message)) return false;
    const previous = prior?.message;
    if (message && (prior ? !previous || message.sequence > previous.sequence ||
      message.messageId !== previous.messageId || message.revision > previous.revision || message.final && !previous.final
      : unseenMessage)) return true;

    // A duration can arrive after the body. Require evidence for this turn's timing.
    if (prior && (prior.startedAtMs === null && (timing?.startedMs ?? timestampMs(turn?.startedAt)) != null ||
      prior.endedAtMs === null && (timing?.endedMs ?? timestampMs(turn?.endedAt)) != null)) {
      if (expiredFrom !== undefined && (timing?.liveEndSequence ?? -1) > expiredFrom ||
        events.some(event => event.type === 'turn.updated' &&
          (event.objectId === key[3] || messages.some(item => item.turnId === event.objectId)))) return true;
    }
    if (!message) return false;

    // File events must name a reply in this turn and a version registered for its body.
    const announced = new Set<string>();
    const owns = (sessionId: string | undefined) => sessionId === key[1] || opaque && sessionId === undefined;
    for (const event of events) {
      if (event.type !== 'artifact.available' || !owns(event.sessionId)) continue;
      const data = event.data as Partial<Artifact & { turnId: string; messageId: string }> | null | undefined;
      if (data?.artifactId !== event.objectId || !data?.contentVersion || !messages.some(item =>
        owns(item.sessionId) && item.messageId === data.messageId && item.turnId === data.turnId)) continue;
      announced.add(replyFileVersion({ artifactId: event.objectId, contentVersion: data.contentVersion }));
    }
    // An expired cursor can lose the event, so compare with the file versions recorded at delivery.
    const recoverFiles = expiredFrom !== undefined && prior?.files !== undefined;
    if (!recoverFiles && !announced.size) return false;
    const files = await this.registeredReplyFiles(key[1], message);
    return files.some(file => {
      const version = replyFileVersion(file);
      return !prior?.files?.includes(version) && (recoverFiles || announced.has(version));
    });
  }

  async finalizeTurnCard(input: TurnView): Promise<boolean> {
    const { key, processCardId } = input;
    const id = streamId(key);
    if (this.closed || this.finalizing.has(id)) return false;
    this.finalizing.add(id);
    this.cancel(key);
    try {
      const inFlight = this.processWrites.get(id);
      if (inFlight) await inFlight.settled;
      if (this.closed) return false;
      const guard = input.guard ?? (() => this.deps.guard([key[0], key[1], key[2]]));
      await guard();
      const old = this.view(key);
      if (!this.replySlot(key) && !processCardId) {
        const slot = this.slot(key);
        const settledView = old && isTerminalTurn(old.status ?? undefined) && !old.delivery.startsWith('turn-process-final:') &&
          (old.dirty === 0 || await this.deliveryState(old.delivery) !== 'not_sent');
        const settledSlot = !old && slot?.card_id != null && Number(slot.final) === 1;
        if (settledView || settledSlot) {
          await guard();
          this.clearFinalization(key);
          this.cancel(key);
          return true;
        }
      }
      await guard();
      const prior = this.pendingFinalization(key);
      const turn = input.turn ?? prior?.turn ?? {
        turnId: key[3], sessionId: key[1], status: readReplySignature(this.replySlot(key))?.status ?? 'completed', startedAt: null, endedAt: null,
        model: null, inputId: null, outputIds: [],
      };
      if (!isTerminalTurn(turn.status)) throw new Error('Expected a terminal turn for reply card finalization');
      const previousMessage = input.requireMessageEvidence ? undefined : prior?.message;
      const message = !input.message || previousMessage?.messageId === input.message.messageId &&
        previousMessage.revision > input.message.revision ? previousMessage : input.message;
      const saved: PendingFinalization = {
        ...prior,
        turn: { ...turn, startedAt: turn.startedAt ?? prior?.turn.startedAt ?? null, endedAt: turn.endedAt ?? prior?.turn.endedAt ?? null },
        message,
        timing: input.timing && prior?.timing ? {
          ...input.timing,
          startedMs: input.timing.startedMs ?? prior.timing.startedMs,
          endedMs: input.timing.endedMs ?? prior.timing.endedMs,
        } : input.timing ?? prior?.timing,
        tools: input.tools.length ? input.tools : prior?.tools ?? [],
        toolCounts: input.toolCounts ?? prior?.toolCounts,
        ...(processCardId ? { processCardId } : {}),
        ...(input.isCliReadonly !== undefined ? { isCliReadonly: input.isCliReadonly } : {}),
        ...(input.contextUsage !== undefined ? { contextUsage: input.contextUsage } : {}),
        ...(input.activeSubagents?.length ? { activeSubagents: input.activeSubagents } : {}),
        ...(input.exactReply ? { exactReply: true } : {}),
      };
      this.journal(() => {
        this.saveFinalization(key, saved);
        if (saved.processCardId) {
          this.db.prepare(`INSERT INTO channel_stream_cards VALUES (?,?,?,?,?,0,0,0,'',0)
            ON CONFLICT(destination,session_id,binding_scope,message_id)
            DO UPDATE SET card_id=COALESCE(channel_stream_cards.card_id,excluded.card_id)`).run(...key, saved.processCardId);
        }
      });
      this.cancel(key);
      const fullInput = { ...input, ...saved };
      const process = this.slot(key);
      // A deferred text-only slot is only a timer bookmark. Discard it when the turn finishes first.
      const attemptedProcess = this.attempt(key) || old?.delivery && await this.deliveryState(old.delivery) !== 'rejected';
      await guard();
      if (process?.card_id || attemptedProcess) {
        if (await this.putCard(fullInput) === 'retry_later') return false;
      } else if (process) {
        this.db.prepare(`DELETE FROM channel_stream_cards
          WHERE destination=? AND session_id=? AND binding_scope=? AND message_id=?`).run(...key);
      }
      await guard();
      if (await this.putReplyCard(fullInput, saved, guard) === 'retry_later') return false;
      this.clearFinalization(key);
      return true;
    } finally {
      this.finalizing.delete(id);
    }
  }

  private async putReplyCard(input: TurnView, pending: PendingFinalization, guard: () => Promise<void>): Promise<ReplyDelivery> {
    const { key } = input;
    if ((pending.replyRetryAfter ?? 0) > Date.now()) {
      this.schedule(key, pending.replyRetryAfter!);
      return 'retry_later';
    }
    const createId = deliveryId('turn-reply', key);
    let previous = this.replySlot(key);
    const previousDelivery = previous?.delivery_id ?? createId;
    const receipt = await this.deliveryState(previousDelivery);
    let cardId = previous?.card_id ?? null;
    if (receipt === 'sent' && !cardId) cardId = await this.port.lookupMessageId?.(previousDelivery) ?? null;
    await guard();
    if (receipt === 'rejected' || receipt === 'suppressed') return 'rejected';
    if (receipt === 'unknown' && (!cardId || previousDelivery === createId)) return 'retry_later';
    if (receipt === 'sent' && !cardId) return 'sent';
    if (cardId && previous && !previous.card_id) {
      const backfilled = this.db.prepare(`UPDATE channel_turn_reply_cards SET card_id=?
        WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=? AND delivery_id=? AND card_id IS NULL`)
        .run(cardId, ...key, previousDelivery);
      if (!backfilled.changes) return 'retry_later';
      previous = { ...previous, card_id: cardId };
    }
    const prior = readReplySignature(previous);
    const message = slotMessage(input.message);
    const staleMessage = prior?.message && isStaleReplyMessage(message, prior.message);
    if (staleMessage) return receipt === 'sent' ? 'sent' : 'retry_later';
    const state = await this.cardState(input, pending.turn.status, '2.0', prior);
    const card = turnFinalReplyCard(state);
    const digest = payloadDigest(card);
    // This signature stores the displayed count. cardState only reuses it when no tool rows need filtering.
    const toolCounts = {
      turnId: key[3],
      totalTools: Math.max(0, (state.toolCounts?.totalTools ?? state.tools.length) -
        state.tools.filter(tool => tool.tool === 'thinking').length),
      failedTools: state.toolCounts?.failedTools ?? state.tools.filter(tool => tool.tool !== 'thinking' && tool.phase === 'failed').length,
    };
    // Keep the evidence used for a later reply refresh with the digest. The Core remains the source of the body.
    const signature = JSON.stringify({
      digest, message, files: state.files.map(replyFileVersion).sort(), startedAtMs: state.startedAtMs, endedAtMs: state.endedAtMs,
      completedAtMs: state.completedAtMs, status: state.status, compactInfo: state.compactInfo,
      contextUsage: state.contextUsage, modelBadge: state.modelBadge, toolCounts, exactReply: input.exactReply,
    } satisfies ReplySignature);
    await guard();
    const matches = (current: ReplySlot | undefined) => current?.delivery_id === previous?.delivery_id &&
      current?.signature === previous?.signature && current?.card_id === previous?.card_id && current?.updated_at === previous?.updated_at;
    if (receipt === 'sent' && (prior?.digest ?? previous?.signature) === digest) {
      if (previous && previous.signature !== signature && matches(this.replySlot(key))) {
        this.db.prepare(`UPDATE channel_turn_reply_cards SET signature=?
          WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=? AND delivery_id=? AND updated_at=?`)
          .run(signature, ...key, previousDelivery, previous.updated_at);
      }
      return 'sent';
    }

    const id = cardId ? receipt === 'sent'
      ? `turn-reply-update:${payloadDigest([key, previousDelivery, digest])}` : previousDelivery : createId;
    const updatedAt = Math.max(Date.now(), (previous?.updated_at ?? 0) + 1);
    if (receipt === 'unknown' && cardId && previous && previous.updated_at + REJECTION_RETRY_MS > Date.now()) {
      // PATCH is safe to reapply to the same message. Give an in-flight write time to record its receipt first.
      this.schedule(key, previous.updated_at + REJECTION_RETRY_MS);
      return 'retry_later';
    }
    const saveReply = () => this.db.prepare('INSERT OR REPLACE INTO channel_turn_reply_cards VALUES (?,?,?,?,?,?,?,?)')
      .run(...key, cardId, id, signature, updatedAt);
    let claimed = false;
    this.journal(() => {
      if (!matches(this.replySlot(key))) return;
      const inLedger = this.db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(id) as { state: string } | undefined;
      if ((receipt === 'not_sent' || receipt === 'unknown' && cardId) && inLedger?.state === 'unknown') this.clearUnknown(id);
      claimed = this.claim(id);
      if (claimed) saveReply();
    });
    if (!claimed) return 'retry_later';
    try {
      const payload = this.deps.stamp(key[0], pending.replyPlain ? { ...card, format: 'plain' } : card);
      if (cardId) await this.port.update(key[0], cardId, payload, id, guard);
      else cardId = await this.port.send(key[0], payload, id, guard) ?? null;
    } catch (error) {
      const failure = apiRejection(error);
      if (!failure) {
        await guard();
        if (cardId) this.schedule(key, updatedAt + REJECTION_RETRY_MS);
        throw error;
      }
      const plain = failure.platformCode === 230099 && !pending.replyPlain;
      const attempts = (pending.replyRateLimitAttempts ?? 0) + 1;
      const rateLimited = failure.platformCode === 230429 && attempts <= 6;
      await guard();
      let recorded = false;
      this.journal(() => {
        if (this.replySlot(key)?.updated_at !== updatedAt) return;
        recorded = true;
        if (plain || rateLimited) {
          this.clearUnknown(id);
          if (plain) pending.replyPlain = true;
          if (rateLimited) {
            pending.replyRateLimitAttempts = attempts;
            pending.replyRetryAfter = Date.now() + Math.min(30_000, REJECTION_RETRY_MS * 2 ** (attempts - 1));
          }
          this.saveFinalization(key, pending);
        } else {
          this.db.prepare("UPDATE channel_deliveries SET state='rejected' WHERE delivery_id=?").run(id);
          this.db.prepare("INSERT OR IGNORE INTO channel_delivery_diagnostics VALUES (?, 'api_rejected', ?)")
            .run(id, failure.platformCode ?? null);
        }
      });
      if (!recorded) return 'retry_later';
      if (plain) return this.putReplyCard(input, pending, guard);
      if (rateLimited) this.schedule(key, pending.replyRetryAfter!);
      return rateLimited ? 'retry_later' : 'rejected';
    }
    await guard();
    let confirmed = false;
    this.journal(() => {
      if (this.replySlot(key)?.updated_at === updatedAt) {
        this.delivered(id);
        saveReply();
        confirmed = true;
      }
    });
    return confirmed ? 'sent' : 'retry_later';
  }

  async sendFullReply(key: BindingKey, message: Message, guard: () => Promise<void>,
    reply: (card: ChannelCard) => Promise<string | void>, onSend: () => void) {
    const text = replyText(message);
    const digest = payloadDigest(text);
    const id = `full-reply:${payloadDigest([key, message.messageId, digest])}`;
    await guard();
    if (this.claim(id)) {
      onSend();
      await this.port.sendFile(key[0], `完整正文-${digest.slice(0, 12)}.txt`, Buffer.from(text, 'utf8'), id, guard);
      this.delivered(id);
      return { deliveryId: id };
    }
    const url = await this.port.fileMessageLink?.(key[0], key[1], id) ?? null;
    await reply(url ? { title: '全文已发送', text: '可打开原消息查看文件。', actions: [{ label: '定位原文件消息', value: {}, url }] }
      : { title: '全文发送状态未知', text: '尚无法定位原消息，请稍后查看。', actions: [] });
    return { deliveryId: id, status: url ? 'located' : 'unknown' };
  }

  async sync(key: BindingKey, snapshot: SessionSnapshot, events: readonly Event[],
    messages: readonly Message[], _allowed: () => boolean, expiredFrom?: number,
    options?: { isCliReadonly?: boolean; skipTurnIds?: ReadonlySet<string>; replayIds?: ReadonlySet<string>;
      eligible: (message: Message) => boolean; startEventSeq?: number | undefined; opaque?: boolean;
      recoveryTurns?: ReadonlySet<string> | undefined; guard?: () => Promise<void> }): Promise<Set<string>> {
    const handled = new Set<string>();
    const [destination, sessionId, scope] = key;
    await this.backfillReadonlyBaseline(key);
    const turns = new Map(snapshot.turns?.filter(turn => turn.sessionId === sessionId ||
      options?.opaque && turn.sessionId === undefined).map(turn => [turn.turnId, turn]));
    const scopedEvents = events.filter(event => event.sessionId === sessionId || options?.opaque && event.sessionId === undefined);
    const snapshotTurns = new Set(turns.keys());
    const { session } = snapshot;
    const isCliReadonly = options?.isCliReadonly ?? scope.includes('"access_mode":"read_only"');
    const sessionConnected = session.control?.input === 'available' && session.status !== 'read_only' && session.status !== 'unreachable';
    const interrupt = !isCliReadonly && sessionConnected && session.capabilities?.interrupt?.status === 'available'
      ? { revision: session.revision, controlGeneration: session.control.generation } : undefined;
    const timing = new Map(snapshot.turnProgress?.timing.map(turn => [turn.turnId, turn]));
    const toolCounts = new Map(snapshot.turnProgress?.toolCounts?.map(counts => [counts.turnId, counts]));
    const tools = new Map<string, ToolProgress[]>();
    for (const tool of snapshot.turnProgress?.tools ?? []) {
      const entries = tools.get(tool.turnId) ?? [];
      entries.push(tool);
      tools.set(tool.turnId, entries);
    }
    const candidates = new Set(messages.filter(message => message.sessionId === sessionId).map(message => message.turnId || message.messageId));
    const ids = new Set(candidates);
    const start = options ? options.startEventSeq ?? Infinity : -1;
    const liveTools = new Set(snapshot.turnProgress?.tools.filter(tool => tool.sequence > start).map(tool => tool.turnId));
    const liveTurns = new Set<string>();
    for (const event of scopedEvents) {
      const data = event.data as Partial<Turn & { messageId: string }> | undefined;
      if (event.type === 'turn.updated') {
        ids.add(event.objectId);
        if (data?.status === 'running' && (timing.get(event.objectId)?.liveStartSequence ?? -1) > start) liveTurns.add(event.objectId);
        if (!snapshotTurns.has(event.objectId) && data?.status &&
          (isTerminalTurn(data.status) || !isTerminalTurn(turns.get(event.objectId)?.status))) {
          turns.set(event.objectId, { ...data, turnId: event.objectId } as Turn);
        }
      } else if (event.type === 'operation.failed') {
        const result = (event.data as { result?: { kind?: string; turnId?: string } } | null)?.result;
        if (result?.turnId) ids.add(result.turnId);
        if (result?.kind === 'turn' && result.turnId && event.sequence > start) liveTurns.add(result.turnId);
      } else if (event.type === 'tool.updated') {
        const update = readToolProgress(event.data);
        const cut = parseCursorSeqStrict(event.cursor, sessionId, event.sequence);
        if (update && (options?.opaque || cut.ok && cut.seq === event.sequence && cut.seq > start)) liveTools.add(update.turnId);
      } else if (event.type === 'artifact.available' && data?.turnId && (this.replySlot([...key, data.turnId]) ||
        data.messageId && this.isExactReplyMessage(key, data.messageId, true))) {
        ids.add(data.turnId);
      }
    }
    for (const id of liveTools) ids.add(id);
    for (const turn of turns.values()) if (turn.status === 'running' && (tools.has(turn.turnId) ||
      turn.turnId.startsWith('wakeup:') || this.compactBaselines.size > 0) ||
      expiredFrom !== undefined && (timing.get(turn.turnId)?.liveEndSequence ?? 0) > expiredFrom) ids.add(turn.turnId);
    const active = this.db.prepare(`SELECT s.message_id AS turn_id FROM channel_stream_cards s
      LEFT JOIN channel_turn_card_views v ON v.destination=s.destination AND v.session_id=s.session_id
        AND v.binding_scope=s.binding_scope AND v.turn_id=s.message_id
      WHERE s.destination=? AND s.session_id=? AND s.binding_scope=? AND
        (v.dirty=1 OR (v.status='running' OR v.status IS NULL AND s.final=0) AND NOT EXISTS (
          SELECT 1 FROM channel_deliveries WHERE delivery_id=v.delivery AND state='rejected'
        ) OR EXISTS (
          SELECT 1 FROM channel_deliveries d JOIN channel_delivery_diagnostics x USING(delivery_id)
          WHERE d.delivery_id=v.delivery AND d.state='unknown' AND x.kind='api_rejected' AND x.platform_code<>0
        ))`).all(destination, sessionId, scope) as { turn_id: string }[];
    for (const { turn_id } of active) {
      if (!turn_id.startsWith(ROUND_SLOT_PREFIX)) ids.add(turn_id);
      else if (options?.recoveryTurns) await this.reconcileQuietTurn([...key, turn_id], options.guard ?? (() => this.deps.guard(key)));
    }
    const pending = this.db.prepare(`SELECT turn_id,terminal_input FROM channel_turn_pending_finalization
      WHERE destination=? AND session_id=? AND binding_scope=?`).all(...key) as { turn_id: string; terminal_input: string }[];
    const savedFinalizations = new Map<string, PendingFinalization>();
    for (const { turn_id, terminal_input } of pending) {
      const saved = JSON.parse(terminal_input) as PendingFinalization;
      savedFinalizations.set(turn_id, saved);
      ids.add(turn_id);
      if (!isTerminalTurn(turns.get(turn_id)?.status)) turns.set(turn_id, saved.turn);
      if (saved.timing && (!timing.has(turn_id) ||
        saved.timing.liveEndSequence !== null && timing.get(turn_id)?.liveEndSequence === null)) timing.set(turn_id, saved.timing);
    }
    if (expiredFrom !== undefined) {
      const recent = this.db.prepare(`SELECT turn_id FROM channel_turn_reply_cards
        WHERE destination=? AND session_id=? AND binding_scope=? ORDER BY updated_at DESC LIMIT 32`)
        .all(...key) as { turn_id: string }[];
      for (const slot of recent) ids.add(slot.turn_id);
    }
    const updatedMessages = new Set(scopedEvents.filter(event => event.type === 'message.updated').map(event => event.objectId));
    const ownsAssistant = (message: Message) => message.role === 'assistant' && message.sessionId === sessionId;
    for (const message of snapshot.messages) {
      if (!ownsAssistant(message) || !updatedMessages.has(message.messageId)) continue;
      const id = message.turnId || message.messageId;
      if (!ids.has(id) && this.hasSentReply([...key, id])) ids.add(id);
    }
    for (const id of options?.skipTurnIds ?? []) ids.delete(id);
    const replies = new Map<string, Message[]>();
    const sentReplies = new Map<string, boolean>();
    for (const message of snapshot.messages) {
      const id = message.turnId || message.messageId;
      if (!ownsAssistant(message) || !ids.has(id)) continue;
      if (!(options?.eligible(message) ?? !this.isBaselinedMessage(key, message.messageId, message.revision))) {
        if (options?.recoveryTurns) continue;
        const sent = sentReplies.get(id) ?? this.hasSentReply([...key, id]);
        sentReplies.set(id, sent);
        if (!sent && !this.isExactReplyMessage(key, message.messageId, true)) continue;
      }
      const items = replies.get(id) ?? [];
      items.push(message);
      replies.set(id, items);
    }
    let activeSubagents: readonly SessionSubagentActivity[] | undefined;
    const serviceGetSubagents = (this.service as {
      getActiveSubagents?: (id: string) => Promise<readonly SessionSubagentActivity[] | undefined> | readonly SessionSubagentActivity[] | undefined;
    }).getActiveSubagents;
    const subagentReader = this.deps.readActiveSubagents
      ? () => this.deps.readActiveSubagents!(session)
      : typeof serviceGetSubagents === 'function'
      ? () => serviceGetSubagents.call(this.service, sessionId)
      : undefined;
    const pages = new Map(this.db.prepare(`SELECT page FROM channel_round_process WHERE destination=? AND session_id=?
      AND binding_scope=?`).all(...key).map(row => {
      const page = JSON.parse(String(row.page)) as ProcessPage;
      return [page.anchor, page] as const;
    }));
    if (subagentReader && (ids.size || [...pages.values()].some(page => !page.closed))) {
      try { activeSubagents = await subagentReader(); } catch { /* Optional subagent snapshot */ }
    }
    if (activeSubagents?.length) {
      for (const turn of turns.values()) if (turn.status === 'running' && !options?.skipTurnIds?.has(turn.turnId)) ids.add(turn.turnId);
    }
    const ordered = snapshot.messages.filter(m => m.sessionId === sessionId)
      .sort((a, b) => a.sequence - b.sequence || a.messageId.localeCompare(b.messageId));
    const replayingHistory = (message: Message) => options?.replayIds?.has(message.messageId) &&
      snapshot.messageDeliveryMeta?.[message.messageId]?.deliveryEligible === false;
    const replayTurns = new Set(ordered.filter(m => m.role === 'assistant' && replayingHistory(m)).map(m => m.turnId || m.messageId));
    const anchors: Message[] = [];
    const owners = new Map<string, Message>();
    const anchorById = new Map<string, Message>();
    const firstUserByTurn = new Map<string, Message>();
    const lastUserByTurn = new Map<string, Message>();
    for (const message of ordered) {
      const id = message.turnId || message.messageId;
      if (message.role === 'user') {
        anchors.push(message);
        anchorById.set(message.messageId, message);
        if (!firstUserByTurn.has(id)) firstUserByTurn.set(id, message);
        lastUserByTurn.set(id, message);
      }
      const anchor = anchors.at(-1);
      if (anchor && !owners.has(id)) owners.set(id, anchor);
    }
    const messageTurns = new Map(ordered.map(m => [m.messageId, m.turnId || m.messageId]));
    const savedOwners = new Map([...pages.values()].flatMap(page => (page.turnIds ?? page.entries.flatMap(entry =>
      'tool' in entry ? [entry.tool.turnId] : entry.messageId ? [messageTurns.get(entry.messageId)] : []))
      .map(id => [id, anchorById.get(page.anchor)] as const)));
    const latestAnchor = anchors.at(-1);
    const pendingInteractionTurns = new Set(snapshot.interactions.filter(interaction =>
      (interaction.sessionId === sessionId || options?.opaque && interaction.sessionId === undefined) &&
      (interaction.status === 'awaiting_answer' || interaction.status === 'answer_pending_delivery')).map(interaction => interaction.turnId));
    const rounds = new Map<Message, string[]>();
    if (latestAnchor) for (const id of new Set([...ids, ...turns.keys(), ...pendingInteractionTurns])) {
      if (replayTurns.has(id) || options?.skipTurnIds?.has(id) || options?.recoveryTurns && !options.recoveryTurns.has(id)) continue;
      const turn = turns.get(id);
      if (turn?.status === 'queued' || turn?.inputId && this.compactBaselines.has(turn.inputId)) continue;
      const wakeup = id.startsWith('wakeup:');
      let anchor = (turn?.inputId ? anchorById.get(turn.inputId) : undefined) ?? lastUserByTurn.get(id) ?? savedOwners.get(id);
      if (!anchor && wakeup) {
        // AGY starts a wakeup when the callback arrives, possibly after a newer user instruction.
        if (anchors.length === 1) anchor = latestAnchor;
        else if (!this.slot([...key, id]) && !this.replySlot([...key, id])) {
          ids.delete(id);
          continue;
        }
      } else if (!anchor) {
        const seq = timing.get(id)?.liveStartSequence;
        const started = timing.get(id)?.startedMs ?? timestampMs(turn?.startedAt);
        anchor = (seq != null ? anchors.findLast(a => (snapshot.messageDeliveryMeta?.[a.messageId]?.eligibleEventSeq ?? Infinity) <= seq) : undefined) ??
          (started !== null ? anchors.findLast(a => (timestampMs(turns.get(a.turnId)?.startedAt) ?? Infinity) <= started) : undefined) ??
          owners.get(id);
      }
      if (!anchor) continue;
      const group = rounds.get(anchor) ?? [];
      group.push(id);
      rounds.set(anchor, group);
    }
    for (const anchor of anchors) {
      if (replayingHistory(anchor)) continue;
      const group = rounds.get(anchor) ?? [];
      const page = pages.get(anchor.messageId);
      const anchorTurnId = anchor.turnId || anchor.messageId;
      const openRound = !options?.recoveryTurns && page && !page.closed;
      const superseded = openRound && anchor !== latestAnchor;
      if (!openRound && !group.some(id => ids.has(id))) continue;
      const roundKey: SlotKey = [...key, firstUserByTurn.get(anchorTurnId) === anchor ? anchorTurnId :
        `round-reply:${payloadDigest(anchor.messageId)}`];
      if (!page && options && !options.eligible(anchor) && !this.hasPendingFinalization(roundKey)) continue;
      if (group.some(id => this.slot([...key, id]) || this.replySlot([...key, id]) &&
        !readReplySignature(this.replySlot([...key, id]))?.exactReply)) continue;
      const evidence = group.filter(id => replies.has(id) || (openRound || ids.has(id)) && (liveTurns.has(id) || liveTools.has(id) ||
        (timing.get(id)?.liveStartSequence ?? -1) > start || (timing.get(id)?.liveEndSequence ?? -1) > start || !options || options.opaque));
      if (!evidence.length && !page && !this.replySlot(roundKey) && !this.hasPendingFinalization(roundKey)) continue;
      const roundMessages = evidence.flatMap(id => replies.get(id) ?? [])
        .sort((a, b) => a.sequence - b.sequence || a.messageId.localeCompare(b.messageId));
      const message = roundMessages.findLast(m => m.final);
      const running = group.map(id => turns.get(id)).findLast(turn => turn?.status === 'running');
      const terminal = [turns.get(message?.turnId ?? ''), ...evidence.map(id => turns.get(id)).reverse()]
        .find(turn => isTerminalTurn(turn?.status));
      const interrupted = terminal?.status === 'failed' || terminal?.status === 'interrupted';
      const roundWaiting = group.some(id => pendingInteractionTurns.has(id));
      const subagents = anchor === latestAnchor ? activeSubagents : undefined;
      const finalWithoutTurn = message && message === roundMessages.at(-1) && !turns.has(message.turnId || message.messageId) &&
        !group.some(id => tools.get(id)?.some(tool => tool.phase === 'running'));
      const wakeupPending = group.some(id => id.startsWith('wakeup:') && !isTerminalTurn(turns.get(id)?.status) &&
        (turns.has(id) || tools.get(id)?.some(tool => tool.phase === 'running')));
      const closing = !running && (interrupted || !roundWaiting && !wakeupPending &&
        (anchor !== latestAnchor || session.status !== 'running') &&
        (terminal || finalWithoutTurn) && (message || !subagents?.some(a => isSubagentActiveStatus(a.status))));
      const source = running ?? terminal;
      const roundStart = timing.get(anchor.turnId)?.startedMs ?? timestampMs(turns.get(anchor.turnId)?.startedAt);
      const sourceTiming = source && timing.get(source.turnId);
      const input: TurnView = { key: roundKey, turn: source, message: closing ? message : roundMessages.at(-1),
        timing: { turnId: source?.turnId ?? roundKey[3], startedMs: roundStart ?? sourceTiming?.startedMs ?? timestampMs(source?.startedAt),
          endedMs: sourceTiming?.endedMs ?? timestampMs(source?.endedAt), liveStartSequence: sourceTiming?.liveStartSequence ?? null,
          liveEndSequence: sourceTiming?.liveEndSequence ?? null },
        tools: evidence.flatMap(id => tools.get(id) ?? []), provider: session.native.provider, sessionConnected, isCliReadonly,
        activeSubagents: subagents, exactReply: true, roundTurnIds: group, ...(running && interrupt ? { interrupt } : {}),
        ...(options?.guard ? { guard: options.guard } : {}), ...(options?.recoveryTurns ? { requireMessageEvidence: true } : {}) };
      for (const id of group) ids.delete(id);
      if (!closing) {
        if (!this.replySlot(roundKey) && !this.hasPendingFinalization(roundKey)) {
          await this.syncRoundProcess(input, anchor.messageId, roundMessages, Boolean(superseded));
        }
      } else {
        if (!await this.syncRoundProcess(input, anchor.messageId, roundMessages.filter(m => m !== message), true)) continue;
        const needs = await this.needsFinalization(input, roundMessages, scopedEvents, expiredFrom,
          group.some(id => candidates.has(id)), options?.opaque);
        if (!needs || await this.finalizeTurnCard(input)) for (const item of roundMessages) handled.add(item.messageId);
      }
    }
    for (const id of ids) {
      const slot: SlotKey = [...key, id];
      if (options?.recoveryTurns && !options.recoveryTurns.has(id)) {
        await this.reconcileQuietTurn(slot, options.guard ?? (() => this.deps.guard(key)));
        continue;
      }
      const previous = this.slot(slot);
      const saved = savedFinalizations.get(id);
      const replyMessages = replies.get(id) ?? [];
      const message = aggregateTurnAssistantMessage(replyMessages, id) ?? (options?.recoveryTurns ? undefined : saved?.message);
      const reply = this.replySlot(slot);
      const turn = turns.get(id);
      const calls = tools.get(id) ?? saved?.tools ?? [];
      const progress = timing.get(id);
      const liveProgress = Boolean(turn?.inputId && this.compactBaselines.has(turn.inputId)) || liveTurns.has(id) || liveTools.has(id) || (progress?.liveStartSequence ?? -1) > start || (progress?.liveEndSequence ?? -1) > start;
      if (options && !options.opaque && !message && !previous && !saved && !reply && !liveProgress) continue;
      if (message && previous && message.sequence < previous.latest_sequence && !isTerminalTurn(turn?.status)) continue;
      if (!message && !previous && !reply && !liveProgress && !isTerminalTurn(turn?.status) && turn?.status !== 'running') continue;
      const input = { key: slot, turn, message, timing: timing.get(id), tools: calls, toolCounts: toolCounts.get(id),
        provider: session.native.provider, sessionConnected, isCliReadonly: saved?.isCliReadonly ?? isCliReadonly,
        ...(options?.recoveryTurns ? { requireMessageEvidence: true } : {}),
        ...(interrupt ? { interrupt } : {}), ...(activeSubagents?.length ? { activeSubagents } : {}),
        ...(options?.guard ? { guard: options.guard } : {}) };
      if (isTerminalTurn(turn?.status) || !turn && (reply || message?.final || input.timing?.endedMs != null)) {
        const needsFinalization = await this.needsFinalization(input, replyMessages, scopedEvents, expiredFrom, candidates.has(id), options?.opaque);
        if (!needsFinalization || await this.finalizeTurnCard(input)) {
          for (const item of replyMessages) handled.add(item.messageId);
        }
      } else await this.renderStreamMessage(input);
    }
    return handled;
  }

  private async reconcileQuietTurn(key: SlotKey, guard: () => Promise<void>): Promise<void> {
    this.cancel(key);
    const attempt = this.attempt(key);
    if (attempt && await this.deliveryState(attempt.view.delivery) === 'sent') {
      const cardId = this.slot(key)?.card_id ?? await this.port.lookupMessageId?.(attempt.view.delivery);
      await guard();
      if (cardId && this.attempt(key)?.view.delivery === attempt.view.delivery) this.confirmCard(key, attempt, cardId);
    }
    const reply = this.replySlot(key);
    if (reply && !reply.card_id && await this.deliveryState(reply.delivery_id) === 'sent') {
      const cardId = await this.port.lookupMessageId?.(reply.delivery_id);
      await guard();
      if (cardId) this.db.prepare(`UPDATE channel_turn_reply_cards SET card_id=?
        WHERE destination=? AND session_id=? AND binding_scope=? AND turn_id=? AND delivery_id=? AND card_id IS NULL`)
        .run(cardId, ...key, reply.delivery_id);
    }
  }
}
