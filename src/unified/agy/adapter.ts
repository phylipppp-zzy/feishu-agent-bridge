import {deriveTitleFromInputBlocks} from '../session-title.js';
import { randomUUID } from 'node:crypto';
import type {
  DispatchGuard,
  PlatformAcknowledgement,
  PlatformInputBlock,
  PlatformObservation,
  PlatformPort,
} from '../adapter.js';
import type { ContextUsageInfo } from '../context-usage.js';
import { readAgyContextUsage } from '../context-usage.js';
import {
  readAgySummaryHierarchy,
  readSafeTranscriptTail,
} from './catalog-summaries.js';
import {
  ACTIVE_CASCADE_STATUSES,
  isPlainRecord,
  isTruthyFlag,
} from './catalog-types.js';
import { readDelegatedSessionActivity } from './delegated-status.js';
import type { AgyCatalog, AgyDiscoveredSession } from '../agy-catalog.js';
import type { AgyQuotaClient } from '../agy-quota.js';
import type { AgyAcpTransport, AgyEffortLevel } from '../agy-transport.js';
import type {
  Answer,
  Artifact,
  Interaction,
  Message,
  ModelOption,
  NativeSessionRef,
  Page,
  ResponseEvidence,
  Session,
  SessionSnapshot,
  Turn,
  TurnResidual,
} from '../contracts.js';
import { contractError } from '../errors.js';
import { DEFAULT_LOAD_SESSION_TIMEOUT_MS, resolvePositiveMs, type AgyRequestOptions } from './transport-common.js';
import {
  ack,
  AGY_REASONING_EFFORTS,
  buildPromptBlocks,
  DEFAULT_AGY_MODELS,
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_IDLE_RELEASE_MS,
  DEFAULT_WAKEUP_IDLE_MS,
  extractServerCurrentSettings,
  findEffortConfigId,
  findModeConfigId,
  isGenericAgyTitle,
  isRecord,
  isString,
  liveCaps,
  MAX_TURN_RESIDUAL_SNAPSHOTS,
  normalizeServerModels,
  readCaps,
  stripAgyModelEffortSuffix,
  type ActiveTurnState,
  type AdapterContext,
  type ExistingSnapshotState,
  type ListSnapshot,
  type LiveSessionMeta,
  type Obj,
  type PendingAgyRequest,
  type RecentDiscoveryState,
  type SessionLockState,
  type TurnResidualSnapshot,
} from './adapter-types.js';
import {
  discoverExistingSessions,
  discoverNewerSessions,
  discoverRunningSessions,
  listSessionArtifacts,
  listSessions,
  readAutoActivityForSession,
  readSessionArtifact,
  readSessionSnapshot,
  resolveSessionTitle,
} from './adapter-discovery.js';
import {
  cancelPendingTurnServerRequests,
  expireAllPendingRequests,
  handleAcpNotification,
  handleAcpServerRequest,
  handlePromptCompleted,
  handlePromptFailed,
  handleTransportDisconnect,
  respondToInteraction,
} from './adapter-turns.js';
import {
  createProcExternalAgyHolderDetector,
  defaultAgyConversationsDir,
  formatExternalAgyHolderError,
  type ExternalAgyHolderDetector,
} from './process-guard.js';

export interface LateLoadInfo {
  operationId?: string | undefined;
  cwd: string;
  generation: number;
}

interface LateLoadAdoption {
  authorize(ref: NativeSessionRef, info: LateLoadInfo): boolean | Promise<boolean>;
  onAdopted?(ref: NativeSessionRef, receipt: PlatformAcknowledgement, info: LateLoadInfo): void | Promise<void>;
  onCleanup?(ref: NativeSessionRef, reason: string, info: LateLoadInfo): void;
}

type AbandonedLoad = LateLoadInfo & { token: number; ref: NativeSessionRef; deadline: NodeJS.Timeout;
  phase: 'waiting' | 'adopting' | 'closing'; expired?: boolean };

export class AgyAdapter implements PlatformPort {
  readonly provider = 'agy' as const;

  private readonly active = new Set<string>();
  private readonly controlChanges = new Set<string>();
  private readonly controlEpoch = new Map<string, number>();
  private readonly knownSessions = new Map<string, LiveSessionMeta>();
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly lockedSessions = new Map<string, SessionLockState>();
  private readonly recentTerminalTools = new Map<string, Set<string>>();
  private readonly turnResiduals = new Map<string, TurnResidualSnapshot>();
  private readonly hostedWakeups?: Map<string, number>;
  private readonly hostedWakeupTtlMs: number;
  private readonly hostedDelegated = new Set<string>();
  private readonly sessionTurns = new Map<string, Map<string, Turn>>();
  private readonly liveMessages = new Map<string, Message[]>();
  private readonly preLiveTranscriptIds = new Map<string, Set<string>>();
  private readonly requests = new Map<string, PendingAgyRequest>();
  private readonly listeners = new Set<(event: PlatformObservation) => void>();
  private readonly sessionSettings = new Map<string, { model: string | null; effort?: AgyEffortLevel }>();
  private readonly listSnapshots = new Map<string, ListSnapshot>();
  private readonly recentDiscovery = new Map<string, RecentDiscoveryState>();
  private readonly existingSnapshots = new Map<string, ExistingSnapshotState>();
  private readonly acpTitles = new Map<string, string>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly contextUsageCache = new Map<string, ContextUsageInfo>();
  private readonly inFlightLoads = new Map<string, { generation: number; promise: Promise<PlatformAcknowledgement> }>();
  private readonly abandonedLoads = new Map<string, AbandonedLoad>();
  private loadToken = 0;
  private lateLoadAdoption?: LateLoadAdoption;
  private readonly abandonedLoadCleanupMs: number;
  private readonly loadSessionTimeoutMs: number;
  private readonly promptMaxTimeoutMs: number | null;
  private readonly promptIdleTimeoutMs: number;
  private readonly wakeupIdleMs: number;
  private readonly idleReleaseMs: number;
  private readonly detectExternalHolder: ExternalAgyHolderDetector;
  private idleSweepTimer?: ReturnType<typeof setInterval>;

  private sequence = 0;
  private closed = false;
  private readonly ctx: AdapterContext;

  constructor(
    readonly transport: AgyAcpTransport,
    readonly catalog: AgyCatalog,
    readonly hostId: string,
    readonly serviceId: string,
    readonly quotaClient?: AgyQuotaClient,
    options: {
      approvalPolicy?: AdapterContext['approvalPolicy'];
      loadSessionTimeoutMs?: number;
      abandonedLoadCleanupMs?: number;
      lateLoadAdoption?: LateLoadAdoption;
      promptMaxTimeoutMs?: number | null;
      promptIdleTimeoutMs?: number;
      wakeupIdleMs?: number;
      hostedWakeupTtlMs?: number;
      idleReleaseMs?: number;
      disableIdleSweep?: boolean;
      onHostedStateChange?: () => void;
      externalHolderDetector?: ExternalAgyHolderDetector;
    } = {},
  ) {
    if (!isString(hostId) || !isString(serviceId)) {
      throw contractError('invalid_request', 'hostId and serviceId are required');
    }
    if (options.lateLoadAdoption) this.setLateLoadAdoption(options.lateLoadAdoption);
    this.abandonedLoadCleanupMs = resolvePositiveMs(options.abandonedLoadCleanupMs, 30_000, 'abandonedLoadCleanupMs');
    this.loadSessionTimeoutMs = resolvePositiveMs(options.loadSessionTimeoutMs, DEFAULT_LOAD_SESSION_TIMEOUT_MS, 'loadSessionTimeoutMs');
    const maxTimeout = options.promptMaxTimeoutMs ?? null;
    this.promptMaxTimeoutMs = maxTimeout === null
      ? null
      : resolvePositiveMs(maxTimeout, maxTimeout, 'promptMaxTimeoutMs');
    this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
    this.wakeupIdleMs = options.wakeupIdleMs ?? DEFAULT_WAKEUP_IDLE_MS;
    this.hostedWakeupTtlMs = resolvePositiveMs(options.hostedWakeupTtlMs, 10 * 60_000, 'hostedWakeupTtlMs');
    this.idleReleaseMs = options.idleReleaseMs ?? DEFAULT_SESSION_IDLE_RELEASE_MS;
    this.detectExternalHolder = options.externalHolderDetector
      ?? createProcExternalAgyHolderDetector(defaultAgyConversationsDir((catalog as { brainDir?: string }).brainDir));
    if (options.disableIdleSweep) this.hostedWakeups = new Map();
    if (!options.disableIdleSweep && this.idleReleaseMs > 0 && Number.isFinite(this.idleReleaseMs)) {
      const interval = Math.max(1_000, Math.min(60_000, Math.floor(this.idleReleaseMs / 2)));
      this.idleSweepTimer = setInterval(() => {
        void this.reconcileIdleAndExternalHolders().catch(() => {});
      }, interval);
      this.idleSweepTimer.unref?.();
    }

    this.ctx = {
      transport: this.transport,
      catalog: this.catalog,
      hostId: this.hostId,
      serviceId: this.serviceId,
      ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
      wakeupIdleMs: this.wakeupIdleMs,
      promptIdleTimeoutMs: this.promptIdleTimeoutMs,
      active: this.active,
      controlChanges: this.controlChanges,
      controlEpoch: this.controlEpoch,
      knownSessions: this.knownSessions,
      activeTurns: this.activeTurns,
      lockedSessions: this.lockedSessions,
      turnResiduals: this.turnResiduals,
      sessionTurns: this.sessionTurns,
      liveMessages: this.liveMessages,
      preLiveTranscriptIds: this.preLiveTranscriptIds,
      requests: this.requests,
      listSnapshots: this.listSnapshots,
      recentDiscovery: this.recentDiscovery,
      existingSnapshots: this.existingSnapshots,
      acpTitles: this.acpTitles,
      isClosed: () => this.closed,
      nextSequence: () => ++this.sequence,
      ref: id => this.ref(id),
      check: ref => this.check(ref),
      emit: obs => this.emit(obs),
      emitInteraction: (interaction, evidence) => this.emitInteraction(interaction, evidence),
      emitSession: (ref, id) => this.emitSession(ref, id),
      buildSession: (id, summary, liveMeta, createdAtOverride) =>
        this.buildSession(id, summary, liveMeta, createdAtOverride),
      upsertLiveMessage: (sessionId, message) => this.upsertLiveMessage(sessionId, message),
      putSessionTurn: (sessionId, turn) => this.putSessionTurn(sessionId, turn),
      getSessionModel: sessionId => this.sessionSettings.get(sessionId)?.model ?? null,
      recentTerminalTools: this.recentTerminalTools,
      recordTurnResidual: (sessionId, turnState) => this.recordTurnResidual(sessionId, turnState),
      pruneSnapshots: () => this.pruneSnapshots(),
    };

    const prevNotification = transport.onNotification;
    const prevServerRequest = transport.onServerRequest;
    const prevDisconnect = transport.onDisconnect;

    transport.onNotification = notification => {
      try {
        prevNotification(notification);
      } catch {}
      handleAcpNotification(this.ctx, notification);
      options.onHostedStateChange?.();
    };

    transport.onServerRequest = req => {
      try {
        prevServerRequest(req);
      } catch {}
      void handleAcpServerRequest(this.ctx, req).catch(() => {
        try {
          if (!this.closed && this.transport.connected && req.generation === this.transport.connectionGeneration) {
            this.transport.respondServerError(req.generation, req.rpcId, -32603, 'Internal error handling server request');
          }
        } catch {}
      });
    };

    transport.onDisconnect = (generation, reason) => {
      try {
        prevDisconnect(generation, reason);
      } catch {}
      for (const [id, load] of this.abandonedLoads) {
        if (!this.closed && load.generation === generation) this.clearAbandonedLoad(id, load.token, 'ACP connection closed');
      }
      handleTransportDisconnect(this.ctx, generation, reason);
      options.onHostedStateChange?.();
    };
  }

  seedConnectionGeneration(minimum: number): void {
    if (!Number.isSafeInteger(minimum) || minimum < 0) {
      throw contractError('invalid_request', 'minimum generation must be a non-negative integer');
    }
    if (this.active.size || this.requests.size) {
      throw contractError('busy', 'adapter has active native state');
    }
    if (this.transport.connected && this.transport.connectionGeneration > minimum) {
      return;
    }
    this.transport.seedGeneration(minimum);
  }

  seedControlGeneration(ref: NativeSessionRef, minimum: number): void {
    const id = this.check(ref);
    if (
      !Number.isSafeInteger(minimum) ||
      minimum < 0 ||
      this.active.has(id) ||
      this.controlChanges.has(id) ||
      this.pendingRequests(id).length > 0
    ) {
      throw contractError('busy', 'session has active native state');
    }
    this.controlEpoch.set(id, Math.max(minimum, this.controlEpoch.get(id) ?? 0));
  }

  onObservation(listener: (event: PlatformObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      delete this.idleSweepTimer;
    }
    this.lastActivityAt.clear();
    for (const turn of this.activeTurns.values()) {
      if (turn.wakeupTimer) {
        clearTimeout(turn.wakeupTimer);
        delete turn.wakeupTimer;
      }
    }
    expireAllPendingRequests(this.ctx, this.transport.connectionGeneration || null);
    this.activeTurns.clear();
    this.recentTerminalTools.clear();
    this.lockedSessions.clear();
    this.active.clear();
    this.listSnapshots.clear();
    this.recentDiscovery.clear();
    this.existingSnapshots.clear();
    this.listeners.clear();
    try { await this.transport.close(); }
    finally { for (const [id, load] of this.abandonedLoads) this.clearAbandonedLoad(id, load.token, 'adapter closed'); }
  }

  private ref(id: string): NativeSessionRef {
    return {
      provider: 'agy',
      hostId: this.hostId,
      serviceId: this.serviceId,
      nativeSessionId: id,
    };
  }

  private check(ref: NativeSessionRef): string {
    if (
      ref.provider !== 'agy' ||
      ref.hostId !== this.hostId ||
      ref.serviceId !== this.serviceId ||
      !isString(ref.nativeSessionId)
    ) {
      throw contractError('invalid_request', 'native session reference mismatch');
    }
    return ref.nativeSessionId;
  }

  hasActiveNativeSession(ref: NativeSessionRef): boolean {
    return !this.closed && this.transport.connected &&
      ref.provider === this.provider && ref.hostId === this.hostId && ref.serviceId === this.serviceId &&
      this.active.has(ref.nativeSessionId) && this.knownSessions.has(ref.nativeSessionId);
  }

  /** Inspect native state without loading, closing or prompting the session. */
  exportHostedState(ref: NativeSessionRef) {
    const id = this.check(ref);
    const turn = this.activeTurns.get(id);
    const generation = this.transport.connectionGeneration;
    const meta = this.knownSessions.get(id);
    const residuals = [...this.turnResiduals].filter(([key, state]) =>
      key === `${id}:${state.turnId}` && state.inProgressToolCallIds.size > 0);
    return structuredClone({
      session: meta ? this.buildSession(id, null, meta) : null,
      turns: [...(this.sessionTurns.get(id)?.values() ?? [])],
      messages: this.liveMessages.get(id) ?? [],
      interactions: [...this.requests.values()].map(r => r.interaction).filter(i => i.sessionId === id),
      activeTurnId: turn?.turnId ?? null,
      connectionGeneration: generation || null,
      controlGeneration: this.controlEpoch.get(id) ?? 0,
      pendingWakeup: Boolean(turn?.isWakeup || turn?.wakeupTimer || turn?.awaitingAsyncWakeup ||
        this.hasActiveHostedWakeup(id)),
      pendingSubagent: this.hostedDelegated.has(id),
      hasResidual: Boolean(this.hostedDelegated.has(id) || turn?.inProgressToolCalls.size ||
        this.transport.connected && residuals.some(([, state]) => state.generation === generation)),
      residualUnknown: this.lockedSessions.has(id) || residuals.some(([, state]) =>
        !this.transport.connected || state.generation !== generation),
    });
  }

  /** Keep provider-side silent completion detection available to the host scheduler. */
  reconcileHostedTurns(ref: NativeSessionRef, now = Date.now()): void {
    const id = this.check(ref);
    this.reconcileSilentCompletedTurns(now);
    const project = this.knownSessions.get(id)?.cwd;
    if (!project) return;
    const dbPath = this.catalog.dbPath;
    try {
      const hierarchy = readAgySummaryHierarchy(dbPath);
      const activeChildren = hierarchy.activeDescendantsByRoot.get(id)?.length ?? 0;
      const activeDelegates = readDelegatedSessionActivity(id, project, {
        ...(dbPath === undefined ? {} : { summariesDbPath: dbPath }), nowMs: now,
      }).some(item => {
        const status = item.status.trim().toLowerCase();
        return !status || ['queued', 'busy'].includes(status) || status.includes('running');
      });
      if (activeChildren > 0 || activeDelegates) this.hostedDelegated.add(id);
      else this.hostedDelegated.delete(id);
    } catch {
      // Keep the last known blockers when the read-only native index is unavailable.
    }
    this.pruneExpiredHostedWakeup(id, now);
  }

  private pruneExpiredHostedWakeup(id: string, now: number = Date.now()): void {
    const setAt = this.hostedWakeups?.get(id);
    if (setAt === undefined) return;
    const turn = this.activeTurns.get(id);
    if (turn?.isWakeup || turn?.wakeupTimer || turn?.awaitingAsyncWakeup || this.hostedDelegated.has(id)) return;
    if (now - setAt >= this.hostedWakeupTtlMs) this.hostedWakeups?.delete(id);
  }

  private hasActiveHostedWakeup(id: string, now: number = Date.now()): boolean {
    this.pruneExpiredHostedWakeup(id, now);
    return this.hostedWakeups?.has(id) === true;
  }

  private emit(observation: PlatformObservation): void {
    if (this.closed) return;
    for (const listener of this.listeners) {
      listener(observation);
    }
  }

  private emitInteraction(interaction: Interaction, responseEvidence?: ResponseEvidence): void {
    this.emit({
      type: 'interaction',
      ref: this.ref(interaction.sessionId),
      interaction,
      ...(responseEvidence ? { responseEvidence } : {}),
    });
  }

  private pendingRequests(id: string): PendingAgyRequest[] {
    return [...this.requests.values()].filter(({ interaction }) =>
      interaction.sessionId === id &&
      (interaction.status === 'awaiting_answer' || interaction.status === 'answer_pending_delivery'),
    );
  }

  private buildSession(
    id: string,
    summary: AgyDiscoveredSession | null,
    liveMeta?: LiveSessionMeta,
    createdAtOverride?: string,
  ): Session & { subagentCount?: number } {
    const isActive = this.active.has(id) && this.transport.connected;
    const lock = this.lockedSessions.get(id);
    const isLocked = isActive && lock?.generation === this.transport.connectionGeneration;
    const lockReason = isLocked
      ? /timed?\s*out/i.test(lock.reason)
        ? '会话因上游响应超时处于锁定态，请先释放控制或重连'
        : '会话因上轮结果未确认处于锁定态，请先释放控制或重连'
      : null;
    const pending = this.pendingRequests(id);
    const activeTurn = this.activeTurns.get(id);

    let status: Session['status'] = 'read_only';
    if (isActive) {
      if (isLocked) {
        status = 'failed';
      } else if (pending.some(p => p.interaction.kind === 'approval')) {
        status = 'waiting_approval';
      } else if (pending.length > 0) {
        status = 'waiting_question';
      } else if (activeTurn) {
        status = 'running';
      } else {
        status = 'idle';
      }
    }

    const project = summary?.project || liveMeta?.cwd || '';
    const subagentCount = summary?.subagentCount ?? 0;
    const title = resolveSessionTitle(id, summary, liveMeta ?? this.knownSessions.get(id), this.acpTitles.get(id));
    const updatedAt = summary?.lastModifiedAt ?? liveMeta?.updatedAt ?? undefined;
    const createdAt = createdAtOverride ?? liveMeta?.createdAt ?? undefined;

    const capabilities = lockReason
      ? {
          ...liveCaps,
          send: {
            status: 'temporarily_unavailable' as const,
            reason: lockReason,
          },
        }
      : isActive
        ? liveCaps
        : this.canReacquire(id)
          ? { ...readCaps, handoff: liveCaps.handoff }
          : readCaps;

    return {
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(summary ? { subagentCount } : {}),
      sessionId: id,
      native: this.ref(id),
      project,
      title,
      status,
      revision: 0,
      capabilities,
      control: {
        serviceId: this.serviceId,
        owner: isActive ? this.serviceId : null,
        input: isActive ? 'available' : 'unavailable',
        generation: this.controlEpoch.get(id) ?? 0,
        operationId: null,
        reason: lockReason ?? (isActive ? null : 'discovered agy session is read-only until attached'),
      },
    };
  }

  private canReacquire(id: string): boolean {
    return this.transport.connected && this.knownSessions.has(id) && this.controlEpoch.has(id);
  }

  private pruneSnapshots(): void {
    const now = Date.now();
    for (const [key, snap] of this.listSnapshots) {
      if (snap.expires <= now) this.listSnapshots.delete(key);
    }
    for (const [key, state] of this.recentDiscovery) {
      if (state.expires <= now) this.recentDiscovery.delete(key);
    }
    for (const [key, state] of this.existingSnapshots) {
      if (state.expires <= now) this.existingSnapshots.delete(key);
    }
  }

  private upsertLiveMessage(sessionId: string, message: Message): void {
    const list = this.liveMessages.get(sessionId) ?? [];
    const idx = list.findIndex(m => m.messageId === message.messageId);
    if (idx >= 0) {
      list[idx] = message;
    } else {
      list.push(message);
    }
    this.liveMessages.set(sessionId, list);
  }

  private putSessionTurn(sessionId: string, turn: Turn): void {
    let map = this.sessionTurns.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionTurns.set(sessionId, map);
    }
    map.set(turn.turnId, turn);
  }

  private recordTurnResidual(sessionId: string, turnState: ActiveTurnState): void {
    if (turnState.awaitingAsyncWakeup) this.hostedWakeups?.set(sessionId, Date.now());
    else if (turnState.isWakeup) this.hostedWakeups?.delete(sessionId);
    const key = `${sessionId}:${turnState.turnId}`;
    this.turnResiduals.delete(key);
    this.turnResiduals.set(key, {
      turnId: turnState.turnId,
      generation: turnState.generation,
      inProgressToolCallIds: new Set(turnState.inProgressToolCalls),
      observedAt: new Date().toISOString(),
    });
    while (this.turnResiduals.size > MAX_TURN_RESIDUAL_SNAPSHOTS) {
      const oldest = this.turnResiduals.keys().next().value;
      if (oldest === undefined) break;
      this.turnResiduals.delete(oldest);
    }
  }

  private async applyDefaultModeBestEffort(sessionId: string, res: unknown): Promise<void> {
    const mode = this.transport.defaultMode;
    if (!mode || !this.transport.connected || !isRecord(res)) return;
    if (isRecord(res.modes)) {
      await this.transport.request('session/set_mode', { sessionId, modeId: mode }).catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[agy] session/set_mode(${mode}) failed for ${sessionId}: ${msg}`);
      });
      return;
    }
    if (Array.isArray(res.configOptions)) {
      const modeConfigId = findModeConfigId(res.configOptions);
      if (modeConfigId) {
        await this.transport
          .request('session/set_config_option', { sessionId, configId: modeConfigId, value: mode })
          .catch(err => {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`[agy] session/set_config_option(${modeConfigId}=${mode}) failed for ${sessionId}: ${msg}`);
          });
      }
    }
  }

  async list(cursor: string | null, limit: number): Promise<Page<Session>> {
    return listSessions(this.ctx, cursor, limit);
  }

  async discoverExisting(cursor: string | null, limit: number): Promise<Page<Session>> {
    return discoverExistingSessions(this.ctx, cursor, limit);
  }

  async discoverNewer(watermark: number, cursor: string | null, limit: number): Promise<Page<Session>> {
    return discoverNewerSessions(this.ctx, watermark, cursor, limit);
  }

  async discoverRunning(cursor: string | null, limit: number): Promise<Page<Session>> {
    return discoverRunningSessions(this.ctx, cursor, limit);
  }

  async readAutoActivity(
    ref: NativeSessionRef,
    watermark: number,
    observed: number,
  ): Promise<{
    status: 'proven' | 'unknown' | 'future';
    snapshot?: SessionSnapshot;
    oldMessageIds?: string[];
    newMessageIds?: string[];
    oldTurns?: Turn[];
  }> {
    return readAutoActivityForSession(this.ctx, ref, watermark, observed);
  }

  async read(ref: NativeSessionRef): Promise<SessionSnapshot> {
    return readSessionSnapshot(this.ctx, ref);
  }

  async getContextUsage(ref: NativeSessionRef): Promise<ContextUsageInfo | null> {
    const id = this.check(ref);
    const summary = this.catalog.get(id);
    const fresh = readAgyContextUsage(id, {
      ...(this.catalog.brainDir ? { brainDir: this.catalog.brainDir } : {}),
      ...(summary?.appDataDir ? { appDataDir: summary.appDataDir } : {}),
    });
    if (fresh) {
      if (this.contextUsageCache.size >= 512) {
        const oldest = this.contextUsageCache.keys().next().value;
        if (oldest) this.contextUsageCache.delete(oldest);
      }
      this.contextUsageCache.set(id, fresh);
      return fresh;
    }
    return this.contextUsageCache.get(id) ?? null;
  }

  private captureServerSessionMeta(id: string, cwd: string, res: unknown): void {
    const existing = this.knownSessions.get(id);
    const catalogTitle = this.catalog.get(id)?.title;
    const fallbackTitle =
      catalogTitle && !isGenericAgyTitle(catalogTitle, id)
        ? catalogTitle
        : `Antigravity 会话 · ${id.slice(0, 8)}`;
    const meta: LiveSessionMeta = {
      cwd,
      title: existing?.title ?? fallbackTitle,
      ...(existing?.nativeTitle && {nativeTitle: true}),
      updatedAt: new Date().toISOString(),
      ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
      ...(existing?.models ? { models: existing.models } : {}),
      ...(existing?.effortConfigId ? { effortConfigId: existing.effortConfigId } : {}),
    };

    if (isRecord(res)) {
      if (isRecord(res.models) && Array.isArray(res.models.availableModels)) {
        const parsedModels = normalizeServerModels(res.models.availableModels);
        if (parsedModels.length > 0) meta.models = parsedModels;
      }
      if (Array.isArray(res.configOptions)) {
        const thoughtOpt = findEffortConfigId(res.configOptions);
        if (thoughtOpt) meta.effortConfigId = thoughtOpt;
      }
    }

    const extracted = extractServerCurrentSettings(res);
    if (extracted) {
      const prev = this.sessionSettings.get(id);
      const nextEffort = extracted.effort ?? prev?.effort;
      this.sessionSettings.set(id, {
        model: extracted.model ?? prev?.model ?? null,
        ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
      });
    }

    this.knownSessions.set(id, meta);
  }

  private effortConfigId(id: string): string {
    return this.knownSessions.get(id)?.effortConfigId ?? 'thought_level';
  }

  async create(cwd: string, model: string | null): Promise<PlatformAcknowledgement> {
    if (!isString(cwd)) {
      throw contractError('invalid_request', 'cwd must be a non-empty string');
    }
    if (!this.transport.connected) {
      throw contractError('temporarily_unavailable', 'ACP transport not connected');
    }

    const res = (await this.transport.request('session/new', { cwd, mcpServers: [] })) as Obj;
    const sessionId = isString(res?.sessionId) ? res.sessionId : null;
    if (!sessionId) {
      throw contractError('temporarily_unavailable', 'invalid ACP session/new response');
    }

    const now = new Date().toISOString();
    this.knownSessions.set(sessionId, {
      cwd,
      title: `Antigravity 会话 · ${sessionId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    this.captureServerSessionMeta(sessionId, cwd, res);

    // Register the created session immediately so a subsequent model/config error preserves sessionId.
    this.preLiveTranscriptIds.set(sessionId, new Set());
    this.active.add(sessionId);
    this.lastActivityAt.set(sessionId, Date.now());
    this.controlEpoch.set(sessionId, 0);
    this.lockedSessions.delete(sessionId);
    const generation = this.transport.connectionGeneration;

    await this.applyDefaultModeBestEffort(sessionId, res);

    let settingsApplied: true | undefined;
    if (model !== null && model.trim() !== '') {
      const { baseModel, extractedEffort } = stripAgyModelEffortSuffix(model);
      let modelSet = false;
      try {
        await this.transport.request('session/set_model', {
          sessionId,
          modelId: baseModel,
        });
        modelSet = true;
        if (extractedEffort) {
          await this.transport.request('session/set_config_option', {
            sessionId,
            configId: this.effortConfigId(sessionId),
            value: extractedEffort,
          });
        }
        this.sessionSettings.set(sessionId, {
          model: baseModel,
          ...(extractedEffort ? { effort: extractedEffort } : {}),
        });
        settingsApplied = true;
      } catch {
        if (modelSet) {
          this.sessionSettings.set(sessionId, { model: baseModel });
        }
      }
    }

    return {
      status: 'submitted',
      nativeReference: sessionId,
      createdSession: this.buildSession(sessionId, null, this.knownSessions.get(sessionId), now),
      connectionGeneration: generation,
      ...(settingsApplied ? { settingsApplied } : {}),
    };
  }

  setLateLoadAdoption(adoption: LateLoadAdoption): void {
    this.lateLoadAdoption = adoption;
  }

  hasPendingLateLoad(ref: NativeSessionRef, operationId: string): boolean {
    const id = this.check(ref);
    const pending = this.abandonedLoads.get(id);
    return pending?.operationId === operationId && (this.closed || this.ownsLoad(id, pending));
  }

  resume(ref: NativeSessionRef, operationId?: string): Promise<PlatformAcknowledgement> {
    return this.resumeSession(ref, undefined, operationId);
  }

  private async resumeSession(ref: NativeSessionRef, guard?: DispatchGuard, operationId = guard?.operationId): Promise<PlatformAcknowledgement> {
    const id = this.check(ref);
    if (!this.transport.connected) {
      throw contractError('temporarily_unavailable', 'ACP transport not connected');
    }
    const generation = this.transport.connectionGeneration;
    const inFlight = this.inFlightLoads.get(id);
    if (inFlight?.generation === generation) {
      guard?.assertCurrent();
      const receipt = await inFlight.promise;
      this.assertConnection(generation);
      guard?.assertCurrent();
      return receipt;
    }
    if (this.abandonedLoads.get(id)?.generation === generation) {
      throw contractError('outcome_unknown', 'previous ACP session/load is awaiting cleanup');
    }
    if (this.controlChanges.has(id) || this.activeTurns.has(id) || this.pendingRequests(id).length > 0) {
      throw contractError('busy', 'session has an active turn, pending interaction, or control change');
    }
    this.controlChanges.add(id);
    const promise = this.loadSession(ref, id, generation, guard, operationId);
    this.inFlightLoads.set(id, { generation, promise });
    try {
      return await promise;
    } finally {
      this.inFlightLoads.delete(id);
      this.controlChanges.delete(id);
    }
  }

  private clearAbandonedLoad(id: string, token: number, reason?: string): void {
    const load = this.abandonedLoads.get(id);
    if (load?.token !== token) return;
    clearTimeout(load.deadline);
    this.abandonedLoads.delete(id);
    if (reason !== undefined) this.lateLoadAdoption?.onCleanup?.(load.ref, reason, load);
  }

  private ownsLoad(id: string, load: AbandonedLoad): boolean {
    return !this.closed && this.transport.connected && this.transport.connectionGeneration === load.generation &&
      this.abandonedLoads.get(id)?.token === load.token;
  }

  private hasLoadSuccessor(id: string): boolean {
    return this.active.has(id) || this.inFlightLoads.has(id) || this.controlChanges.has(id);
  }

  private async finishLateLoad(id: string, load: AbandonedLoad,
    outcome: Parameters<NonNullable<AgyRequestOptions['onLateResponse']>>[0]): Promise<void> {
    const { token, ref, cwd, generation } = load;
    // The timeout and its late response can be handled before resume unwinds its own load lock.
    await this.inFlightLoads.get(id)?.promise.catch(() => {});
    if (!this.ownsLoad(id, load)) return;
    if (!outcome.ok) return this.clearAbandonedLoad(id, token, 'late session/load rejected');
    const { lateLoadAdoption: adoption } = this, res = outcome.result;
    const eligible = () => this.ownsLoad(id, load) && !load.expired && !this.detectExternalHolder(id) &&
      this.resolveSessionCwd(id) === cwd && !this.active.has(id) && !this.inFlightLoads.has(id);
    try {
      if (adoption && this.matchesLoadedSession(id, res) && eligible() && !this.controlChanges.has(id) && await adoption.authorize(ref, load)) {
        await this.catalog.refreshAsync();
        if (eligible() && !this.controlChanges.has(id)) {
          load.phase = 'adopting';
          this.controlChanges.add(id);
          try {
            const receipt = await this.completeLoadedSession(ref, id, generation, cwd, res, async () => {
              await this.catalog.refreshAsync();
              if (!eligible() || !await adoption.authorize(ref, load)) throw contractError('control_conflict');
              return () => { if (!eligible()) throw contractError('control_conflict'); };
            });
            await adoption.onAdopted?.(ref, receipt, load);
            this.clearAbandonedLoad(id, token);
            return;
          } catch (error) {
            if (this.ownsLoad(id, load) && !this.inFlightLoads.has(id) && this.active.delete(id)) this.lastActivityAt.delete(id);
            throw error;
          } finally {
            this.controlChanges.delete(id);
          }
        }
      }
    } catch (error) {
      console.warn('[agy] late session/load adoption failed', error);
    }
    await this.closeLateLoad(id, load, isRecord(res) && isString(res.sessionId) ? res.sessionId : id);
  }

  private async closeLateLoad(id: string, load: AbandonedLoad, target: string): Promise<void> {
    if (!this.ownsLoad(id, load) || (target === id && this.hasLoadSuccessor(id))) {
      if (!this.closed) this.clearAbandonedLoad(id, load.token, 'load superseded');
      return;
    }
    load.phase = 'closing';
    if (load.expired) load.deadline.refresh();
    if (this.hasLoadSuccessor(target)) return;
    if (target !== id) this.controlChanges.add(target);
    try { await this.transport.request('session/close', { sessionId: target }); }
    catch { return; } // Keep the deadline when close cannot be confirmed.
    finally { if (target !== id) this.controlChanges.delete(target); }
    if (this.ownsLoad(id, load)) this.clearAbandonedLoad(id, load.token, 'late session/load closed');
  }

  private resolveSessionCwd(id: string): string {
    return this.catalog.get(id)?.project || this.knownSessions.get(id)?.cwd || '';
  }

  private async loadSession(ref: NativeSessionRef, id: string, generation: number, guard?: DispatchGuard,
    operationId?: string): Promise<PlatformAcknowledgement> {
    const token = ++this.loadToken;
    const externalHolder = this.detectExternalHolder(id);
    if (externalHolder) {
      throw contractError('control_conflict', formatExternalAgyHolderError(externalHolder));
    }
    if (!this.knownSessions.has(id)) await this.catalog.refreshAsync();
    const liveMeta = this.knownSessions.get(id);
    const cwd = this.resolveSessionCwd(id);
    if (!cwd) {
      throw contractError('invalid_request', 'session working directory unavailable');
    }
    if (guard && liveMeta && cwd !== liveMeta.cwd) {
      throw contractError('control_conflict', 'session working directory changed');
    }

    if (!this.preLiveTranscriptIds.has(id) && !this.liveMessages.has(id)) {
      try {
        const transcript = await this.catalog.readTranscript(id);
        this.preLiveTranscriptIds.set(id, new Set(transcript.messages.map(message => message.messageId)));
      } catch {
        // With no baseline, keep the native transcript visible.
      }
    }

    this.assertConnection(generation);
    guard?.assertCurrent();
    const abandon = () => {
      const deadline = setTimeout(() => {
        if (!this.ownsLoad(id, load)) return;
        if (load.phase === 'adopting') { load.expired = true; return; }
        if (this.hasLoadSuccessor(id)) return;
        void this.transport.close().catch(error => console.warn('[agy] load cleanup failed', error));
      }, this.abandonedLoadCleanupMs).unref();
      const load: AbandonedLoad = { token, generation, ref, cwd, operationId, deadline, phase: 'waiting' };
      this.abandonedLoads.set(id, load);
      return load;
    };
    const late = (outcome: Parameters<NonNullable<AgyRequestOptions['onLateResponse']>>[0]) => {
      const load = this.abandonedLoads.get(id);
      if (load?.token === token) void this.finishLateLoad(id, load, outcome).catch(error =>
        console.warn('[agy] load cleanup failed', error));
    };
    const res = await this.transport.request('session/load', { sessionId: id, cwd, mcpServers: [] }, {
      timeoutMs: this.loadSessionTimeoutMs,
      onSettled: outcome => {
        if (!outcome.ok && isRecord(outcome.error) && outcome.error.code === 'outcome_unknown' &&
            outcome.error.message === 'ACP request timed out: session/load' &&
            this.transport.connected && this.transport.connectionGeneration === generation) {
          abandon();
        }
      },
      onLateResponse: late,
    });
    if (isRecord(res) && isString(res.sessionId) && res.sessionId !== id) {
      abandon();
      late({ ok: true, result: res });
    }
    return this.completeLoadedSession(ref, id, generation, cwd, res);
  }

  private matchesLoadedSession(id: string, res: unknown): boolean {
    return !isRecord(res) || res.sessionId === undefined || res.sessionId === id;
  }

  private async completeLoadedSession(ref: NativeSessionRef, id: string, generation: number, cwd: string,
    res: unknown, beforeActivate?: () => void | Promise<() => void>): Promise<PlatformAcknowledgement> {
    if (!this.matchesLoadedSession(id, res)) {
      throw contractError('outcome_unknown', 'ACP session/load returned mismatched sessionId');
    }

    this.assertConnection(generation);
    this.captureServerSessionMeta(id, cwd, res);
    await this.applyDefaultModeBestEffort(id, res);
    this.assertConnection(generation);
    if (beforeActivate) (await beforeActivate())?.();
    const existingLock = this.lockedSessions.get(id);
    if (existingLock && existingLock.generation !== generation) {
      this.lockedSessions.delete(id);
    }
    this.active.add(id);
    this.lastActivityAt.set(id, Date.now());
    this.controlEpoch.set(id, (this.controlEpoch.get(id) ?? 0) + 1);
    this.emit({ type: 'connection', ref, connectionGeneration: generation });

    return {
      ...ack(id),
      connectionGeneration: generation,
    };
  }

  private assertConnection(generation: number): void {
    if (this.closed || !this.transport.connected || generation !== this.transport.connectionGeneration) {
      throw contractError('control_conflict', 'connection generation changed');
    }
  }

  async input(
    ref: NativeSessionRef,
    mode: 'new' | 'steer',
    blocks: PlatformInputBlock[],
    guard: DispatchGuard,
  ): Promise<PlatformAcknowledgement> {
    const id = this.check(ref);
    if (mode !== 'new') {
      throw contractError('unsupported', 'steer is available only for Codex');
    }
    if (!this.active.has(id) || this.controlChanges.has(id) || !this.transport.connected) {
      throw contractError('control_conflict', 'session is not subscribed');
    }
    if (!blocks.length) {
      throw contractError('invalid_request', 'input blocks required');
    }
    if (this.activeTurns.has(id)) {
      throw contractError('busy', 'turn already running');
    }
    const externalHolder = this.detectExternalHolder(id);
    if (externalHolder) {
      void this.releaseActiveSessionInternal(id).catch(() => {});
      throw contractError('control_conflict', formatExternalAgyHolderError(externalHolder));
    }
    this.lastActivityAt.set(id, Date.now());
    const lock = this.lockedSessions.get(id);
    if (lock && lock.generation === this.transport.connectionGeneration) {
      throw contractError(
        'control_conflict',
        'session locked after unknown prompt outcome; release and reacquire or reconnect before sending a new turn',
      );
    }

    const promptBlocks = buildPromptBlocks(blocks);

    const generation = this.transport.connectionGeneration;
    if (
      guard.expectedConnectionGeneration !== null &&
      guard.expectedConnectionGeneration !== generation
    ) {
      throw contractError('control_conflict', 'connection generation mismatch');
    }
    guard.assertCurrent();

    const turnId = randomUUID();
    const now = new Date().toISOString();
    const model = this.sessionSettings.get(id)?.model ?? null;
    let baselineUserStepIndex: number | null = null;
    try {
      const dbPath = (this.catalog as { dbPath?: string }).dbPath;
      const hierarchy = readAgySummaryHierarchy(dbPath);
      const row = hierarchy.byId.get(id);
      if (row && typeof row.last_user_input_step_index === 'number' && Number.isSafeInteger(row.last_user_input_step_index)) {
        baselineUserStepIndex = row.last_user_input_step_index;
      }
    } catch {
      baselineUserStepIndex = null;
    }
    const turnState: ActiveTurnState = {
      turnId,
      generation,
      model,
      startedAt: now,
      assistantMessageId: null,
      assistantSequence: null,
      assistantRevision: 0,
      assistantText: '',
      assistantFinalized: false,
      interrupted: false,
      cancelRequested: false,
      baselineUserStepIndex,
      inProgressToolCalls: new Set(),
      toolCalls: new Map(),
      fullToolCalls: new Set(),
      approvalRequestIds: new Map(),
    };
    this.hostedWakeups?.delete(id);
    this.activeTurns.set(id, turnState);

    const userMsg: Message = {
      messageId: turnId,
      sessionId: id,
      turnId,
      role: 'user',
      blocks: blocks.map(b =>
        b.type === 'text'
          ? b
          : { type: 'artifact', artifactId: b.artifactId, contentVersion: b.contentVersion },
      ),
      sequence: ++this.sequence,
      revision: 1,
      final: true,
      source: 'agy',
    };
    this.upsertLiveMessage(id, userMsg);

    const runningTurn: Turn = {
      turnId,
      sessionId: id,
      status: 'running',
      inputId: turnId,
      startedAt: now,
      endedAt: null,
      model,
      outputIds: [],
    };
    this.putSessionTurn(id, runningTurn);

    const liveMeta = this.knownSessions.get(id);
    if (liveMeta) {
      liveMeta.updatedAt = now;
      const summary = this.catalog.get(id);
      const hasRealCatalogTitle = Boolean(summary?.title && !isGenericAgyTitle(summary.title, id));
      if (!hasRealCatalogTitle && isGenericAgyTitle(liveMeta.title, id)) {
        const promptTitle = deriveTitleFromInputBlocks(blocks);
        if (promptTitle) {
          liveMeta.title = promptTitle;
          this.emit({
            type: 'session',
            ref,
            session: this.buildSession(id, summary ?? null, liveMeta),
          });
        }
      }
    }

    this.emit({ type: 'message', ref, message: userMsg, connectionGeneration: generation });
    this.emit({ type: 'turn', ref, turn: runningTurn, connectionGeneration: generation });

    const promptPromise = this.transport.request(
      'session/prompt',
      { sessionId: id, prompt: promptBlocks },
      {
        timeoutMs: this.promptMaxTimeoutMs,
        idleTimeoutMs: this.promptIdleTimeoutMs,
        sessionId: id,
        isWaitingForUser: () =>
          turnState.inProgressToolCalls.size > 0 ||
          turnState.awaitingAsyncWakeup === true ||
          this.pendingRequests(id).some(
            p => p.interaction.status === 'awaiting_answer' || p.submission === 'writing',
          ),
        onSettled: outcome => {
          if (outcome.ok) {
            handlePromptCompleted(this.ctx, id, turnState, outcome.result);
          } else {
            handlePromptFailed(this.ctx, id, turnState, outcome.error);
          }
        },
      },
    );

    void promptPromise.catch(error => handlePromptFailed(this.ctx, id, turnState, error));

    return ack(turnId);
  }

  async interrupt(
    ref: NativeSessionRef,
    turnId: string,
    guard: DispatchGuard,
  ): Promise<PlatformAcknowledgement> {
    const id = this.check(ref);
    if (!this.active.has(id) || !this.transport.connected) {
      throw contractError('control_conflict', 'session is not connected');
    }
    if (!isString(turnId)) {
      throw contractError('invalid_request', 'turnId required');
    }
    const activeTurn = this.activeTurns.get(id);
    if (!activeTurn || activeTurn.turnId !== turnId) {
      throw contractError('stale_revision', 'turn is no longer running');
    }
    if (
      guard.expectedConnectionGeneration !== null &&
      guard.expectedConnectionGeneration !== this.transport.connectionGeneration
    ) {
      throw contractError('control_conflict', 'connection generation mismatch');
    }
    guard.assertCurrent();

    this.transport.notify('session/cancel', { sessionId: id });
    this.hostedWakeups?.delete(id);
    activeTurn.cancelRequested = true;
    activeTurn.cancelRequestedAt = new Date().toISOString();
    cancelPendingTurnServerRequests(this.ctx, id, turnId, activeTurn.generation, 'turn_cancelled');
    return ack(turnId);
  }

  async inspectTurnResidual(ref: NativeSessionRef, turnId: string): Promise<TurnResidual> {
    const id = this.check(ref);
    const activeTurn = this.activeTurns.get(id);
    if (
      activeTurn &&
      activeTurn.turnId === turnId &&
      activeTurn.generation === this.transport.connectionGeneration &&
      this.transport.connected &&
      activeTurn.inProgressToolCalls.size > 0
    ) {
      return {
        status: 'running',
        count: activeTurn.inProgressToolCalls.size,
        observedAt: new Date().toISOString(),
        complete: false,
        reason: '目标轮次存在未完成工具调用；Antigravity ACP 未提供完整后台子进程清单',
      };
    }

    const snap = this.turnResiduals.get(`${id}:${turnId}`);
    if (
      snap &&
      snap.generation === this.transport.connectionGeneration &&
      this.transport.connected
    ) {
      if (snap.inProgressToolCallIds.size > 0) {
        return {
          status: 'running',
          count: snap.inProgressToolCallIds.size,
          observedAt: snap.observedAt,
          complete: false,
          reason: '轮次终结时存在未完成工具调用；Antigravity ACP 未提供完整后台子进程清单',
        };
      }
      return {
        status: 'none',
        count: 0,
        observedAt: snap.observedAt,
        complete: false,
        reason: '轮次终结时未发现已登记活跃工具调用；Antigravity ACP 未提供完整后台子进程清单',
      };
    }

    return {
      status: 'unknown',
      count: null,
      observedAt: null,
      complete: false,
      reason: 'Antigravity ACP 未提供后台子进程清单，已发出 session/cancel，后台残留未确认',
    };
  }

  async respond(
    ref: NativeSessionRef,
    interaction: Interaction,
    answer: Answer,
    guard: DispatchGuard,
  ): Promise<PlatformAcknowledgement> {
    return respondToInteraction(this.ctx, ref, interaction, answer, guard);
  }

  async listArtifacts(ref: NativeSessionRef): Promise<Artifact[]> {
    return listSessionArtifacts(this.ctx, ref);
  }

  async readArtifact(
    ref: NativeSessionRef,
    artifactId: string,
    expectedVersion: string,
  ): Promise<Uint8Array> {
    return readSessionArtifact(this.ctx, ref, artifactId, expectedVersion);
  }

  async listModels(ref: NativeSessionRef): Promise<ModelOption[]> {
    const id = this.check(ref);
    const serverModels = this.knownSessions.get(id)?.models;
    const base = serverModels?.length ? serverModels : DEFAULT_AGY_MODELS;
    return base.map(m => ({
      id: m.id,
      label: m.label,
      reasoningEfforts: [...(m.reasoningEfforts ?? AGY_REASONING_EFFORTS)],
    }));
  }

  async updateSettings(
    ref: NativeSessionRef,
    settings: { model: string | null; preferences: Record<string, string> },
    guard: DispatchGuard,
  ): Promise<PlatformAcknowledgement> {
    const id = this.check(ref);
    if (!this.active.has(id) || this.controlChanges.has(id) || !this.transport.connected) {
      throw contractError('control_conflict', 'session is not connected');
    }
    if (Object.keys(settings.preferences).some(k => k !== 'reasoningEffort')) {
      throw contractError('unsupported', 'unsupported preference');
    }

    const controlGeneration = this.controlEpoch.get(id);
    let baseModel: string | null = null;
    let extractedEffort: AgyEffortLevel | null = null;

    if (settings.model !== null) {
      if (!settings.model.trim()) {
        throw contractError('invalid_request', 'model must be non-empty');
      }
      const stripped = stripAgyModelEffortSuffix(settings.model);
      baseModel = stripped.baseModel;
      extractedEffort = stripped.extractedEffort;

      const models = await this.listModels(ref);
      const found = models.find(m => m.id === baseModel);
      if (!found) {
        throw contractError('invalid_request', 'model not in agy catalog');
      }
    }

    const rawEffort = settings.preferences.reasoningEffort ?? extractedEffort ?? undefined;
    if (
      rawEffort !== undefined &&
      !AGY_REASONING_EFFORTS.includes(rawEffort as AgyEffortLevel)
    ) {
      throw contractError('invalid_request', 'reasoning effort not in agy catalog');
    }
    const effort = rawEffort as AgyEffortLevel | undefined;

    if (this.controlChanges.has(id) || !this.active.has(id) || controlGeneration !== this.controlEpoch.get(id)) {
      throw contractError('control_conflict', 'session control changed');
    }
    if (
      guard.expectedConnectionGeneration !== null &&
      guard.expectedConnectionGeneration !== this.transport.connectionGeneration
    ) {
      throw contractError('control_conflict', 'connection generation mismatch');
    }
    guard.assertCurrent();

    let modelApplied = false;
    try {
      if (baseModel !== null) {
        await this.transport.request('session/set_model', {
          sessionId: id,
          modelId: baseModel,
        });
        modelApplied = true;
      }

      if (effort !== undefined) {
        if (!this.active.has(id) || this.controlChanges.has(id) || !this.transport.connected || controlGeneration !== this.controlEpoch.get(id)) {
          throw contractError('control_conflict', 'session control changed during settings update');
        }
        if (
          guard.expectedConnectionGeneration !== null &&
          guard.expectedConnectionGeneration !== this.transport.connectionGeneration
        ) {
          throw contractError('control_conflict', 'connection generation changed');
        }
        guard.assertCurrent();
        await this.transport.request('session/set_config_option', {
          sessionId: id,
          configId: this.effortConfigId(id),
          value: effort,
        });
      }

      this.sessionSettings.set(id, {
        model: baseModel,
        ...(effort !== undefined ? { effort } : {}),
      });
      return { ...ack(id), settingsApplied: true };
    } catch (error) {
      if (modelApplied) {
        throw contractError('outcome_unknown', 'agy session settings may have partially changed');
      }
      throw error;
    }
  }

  async control(
    ref: NativeSessionRef,
    action: 'acquire' | 'release',
    guard: DispatchGuard,
  ): Promise<PlatformAcknowledgement> {
    const id = this.check(ref);
    if (
      guard.expectedConnectionGeneration !== null &&
      guard.expectedConnectionGeneration !== this.transport.connectionGeneration
    ) {
      throw contractError('control_conflict', 'connection generation mismatch');
    }

    if (action === 'acquire') {
      if (this.active.has(id)) {
        throw contractError('busy', 'already subscribed');
      }
      const seededReacquire = guard.expectedConnectionGeneration === null &&
        this.controlEpoch.get(id) === guard.expectedControlGeneration;
      if (!this.canReacquire(id) && !seededReacquire) {
        throw contractError('unsupported', 'session has no previous interactive attachment');
      }
      const receipt = await this.resumeSession(ref, guard);
      this.emitSession(ref, id);
      return receipt;
    }

    if (!this.active.has(id) || !this.transport.connected) {
      throw contractError('control_conflict', 'not subscribed');
    }
    if (this.controlChanges.has(id) || this.activeTurns.has(id) || this.pendingRequests(id).length > 0) {
      throw contractError('busy', 'session has an active turn, pending interaction, or control change');
    }
    guard.assertCurrent();

    this.controlChanges.add(id);
    try {
      await this.transport.request('session/close', { sessionId: id });
      this.lockedSessions.delete(id);
      if (this.active.delete(id)) {
        this.hostedWakeups?.delete(id);
        this.recentTerminalTools.delete(id);
        this.lastActivityAt.delete(id);
        this.controlEpoch.set(id, (this.controlEpoch.get(id) ?? 0) + 1);
        this.emitSession(ref, id);
      }
    } finally {
      this.controlChanges.delete(id);
    }
    return ack('unsubscribed');
  }

  private reconcileSilentCompletedTurns(now: number): void {
    const SILENCE_MS = 45_000;
    const normalizeText = (s: string) => s.replace(/\r\n?/g, '\n').trim();
    const dbPath = (this.catalog as { dbPath?: string }).dbPath;
    for (const [id, turnState] of [...this.activeTurns.entries()]) {
      if (this.closed || !this.transport.connected) break;
      if (
        turnState.isWakeup
        || turnState.assistantFinalized
        || turnState.cancelRequested
        || turnState.awaitingAsyncWakeup
        || (turnState.inFlightServerRequests ?? 0) > 0
        || turnState.generation !== this.transport.connectionGeneration
      ) continue;
      if (turnState.inProgressToolCalls.size > 0 || this.pendingRequests(id).length > 0) continue;
      const trimmedText = normalizeText(turnState.assistantText);
      if (!trimmedText) continue;
      const lastActive = turnState.lastActivityAt ?? 0;
      if (lastActive <= 0 || now - lastActive < SILENCE_MS) continue;

      let summaryIdle = false;
      try {
        const hierarchy = readAgySummaryHierarchy(dbPath);
        const rootRow = hierarchy.byId.get(id);
        if (!rootRow) continue;
        const rootActive = ACTIVE_CASCADE_STATUSES.has(rootRow.status) || isTruthyFlag(rootRow.not_fully_idle);
        const activeChildren = hierarchy.activeDescendantsByRoot.get(id)?.length ?? 0;
        summaryIdle = !rootActive && activeChildren === 0;
      } catch {
        continue;
      }
      if (!summaryIdle) continue;

      const project = this.knownSessions.get(id)?.cwd ?? this.catalog.get(id)?.project ?? '';
      if (project) {
        const delegated = readDelegatedSessionActivity(id, project, {
          ...(dbPath !== undefined ? { summariesDbPath: dbPath } : {}),
          nowMs: now,
        });
        const hasActiveDelegated = delegated.some(item => {
          const s = item.status.trim().toLowerCase();
          return !s || s === 'running' || s === 'queued' || s === 'busy' || s.includes('running');
        });
        if (hasActiveDelegated) continue;
      }

      try {
        const summary = this.catalog.get(id);
        const brainDir = (this.catalog as { brainDir?: string }).brainDir;
        const tail = readSafeTranscriptTail(id, 64 * 1024, {
          ...(brainDir ? { brainDir } : {}),
          ...(summary?.appDataDir ? { appDataDir: summary.appDataDir } : {}),
        });
        if (!tail) continue;
        const lines = tail.split('\n');
        const startedAtMs = Date.parse(turnState.startedAt);
        const baselineStep = turnState.baselineUserStepIndex;
        let matchedFinalResponse = false;
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]?.trim();
          if (!line) continue;
          let row: unknown;
          try { row = JSON.parse(line); } catch { continue; }
          if (!isPlainRecord(row)) continue;
          if (row.type === 'USER_INPUT' || row.source === 'USER' || row.source === 'USER_EXPLICIT') break;
          if (row.type === 'PLANNER_RESPONSE') {
            const rawCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
            const rawContent = typeof row.content === 'string' ? normalizeText(row.content) : '';
            const stepOk =
              baselineStep === null || baselineStep === undefined || baselineStep < 0
                ? true
                : (typeof row.step_index === 'number' && row.step_index > baselineStep);
            const createdMs = typeof row.created_at === 'string' ? Date.parse(row.created_at) : Number.NaN;
            const timeOk = !Number.isFinite(startedAtMs) || !Number.isFinite(createdMs) || createdMs >= startedAtMs - 5_000;
            if (row.status === 'DONE' && rawCalls.length === 0 && stepOk && timeOk && rawContent === trimmedText) {
              matchedFinalResponse = true;
            }
            break;
          }
        }
        if (matchedFinalResponse) {
          try { this.transport.notify('session/cancel', { sessionId: id }); } catch {}
          (this.transport as { abandonSessionPrompt?: (sessionId: string) => boolean }).abandonSessionPrompt?.(id);
          handlePromptCompleted(this.ctx, id, turnState, { stopReason: 'end_turn' });
        }
      } catch {
        // Leave turn open if transcript verification fails.
      }
    }
  }

  async reconcileIdleAndExternalHolders(now: number = Date.now()): Promise<string[]> {
    if (this.closed || !this.transport.connected) return [];
    this.reconcileSilentCompletedTurns(now);
    const released: string[] = [];
    for (const id of [...this.active]) {
      if (this.closed || !this.transport.connected) break;
      if (this.controlChanges.has(id) || this.activeTurns.has(id) || this.pendingRequests(id).length > 0) continue;
      const externalHolder = this.detectExternalHolder(id);
      const lastActive = this.lastActivityAt.get(id) ?? 0;
      const idleTooLong = this.idleReleaseMs > 0 && Number.isFinite(this.idleReleaseMs) && lastActive > 0 && now - lastActive >= this.idleReleaseMs;
      if (!externalHolder && !idleTooLong) continue;
      if (await this.releaseActiveSessionInternal(id)) {
        released.push(id);
      }
    }
    return released;
  }

  private async releaseActiveSessionInternal(id: string): Promise<boolean> {
    if (this.closed || !this.active.has(id) || this.controlChanges.has(id) || this.activeTurns.has(id) || this.pendingRequests(id).length > 0) {
      return false;
    }
    this.controlChanges.add(id);
    try {
      let closeConfirmed = false;
      try {
        if (this.transport.connected) {
          await this.transport.request('session/close', { sessionId: id });
          closeConfirmed = true;
        }
      } catch {
        // Best-effort close on idle/external release.
      }
      if (closeConfirmed) {
        this.lockedSessions.delete(id);
      }
      if (this.active.delete(id)) {
        this.hostedWakeups?.delete(id);
        this.recentTerminalTools.delete(id);
        this.lastActivityAt.delete(id);
        this.controlEpoch.set(id, (this.controlEpoch.get(id) ?? 0) + 1);
        this.emitSession(this.ref(id), id);
        return true;
      }
      return false;
    } finally {
      this.controlChanges.delete(id);
    }
  }

  private emitSession(ref: NativeSessionRef, id: string): void {
    const summary = this.catalog.get(id);
    const meta = this.knownSessions.get(id);
    if (summary || meta) {
      this.emit({
        type: 'session',
        ref,
        session: this.buildSession(id, summary, meta),
      });
    }

  }
}
