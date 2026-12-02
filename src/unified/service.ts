import type { HistoryReader } from './history-port.js';
import { randomUUID } from 'node:crypto';
import { hostedProjection, isHostedContinuity, offsetHostedSessionSnapshot, readHostedLocal, type HostedGenerationOffset } from './hosted-restore.js';
import type { AttachOptions, InputScopeValidator, PlatformAcknowledgement, PlatformInputBlock, UnifiedService, DispatchGuard, ListQuery, PlatformObservation, PlatformPort, QueuedInterruptTarget, WriteRequest } from './adapter.js';
import { payloadDigest, validateSubmitInput, validateWriteContext, type Interaction, type Message, type Operation, type Provider, type ResolveInteraction, type Session, type SessionSnapshot, type SubmitInput, type WriteContext } from './contracts.js';
import { contractError, isProviderRejection, type ContractError } from './errors.js';
import { recoveryReleaseConfirmed, recoveryReleaseUnknown, responseLeaseKey, StoreError, UnifiedStore, type HistoryRefreshOptions, type HostedSubscriptionEpoch, type HostedCommandRecord } from './store.js';
import type { HostedLiveSnapshot } from './session-host/hosted-port.js';
import { sameRef } from './session-host/protocol.js';
import type { HostedRuntimeEvent } from './runtime-observation-shadow.js';

/** Authentication is supplied by the channel; an identity string alone is never trusted. */
export type Authorize = (identity: WriteContext['identity'], session: Session, action: string) => boolean;
const sessionIdFor = (native: Session['native']): string => `session_${payloadDigest(native)}`;
type AttachRequest = Parameters<UnifiedService['attachSession']>[0];
const recoveryAttachRequired = 'recovery quarantine requires an explicit interactive attach';
type ResumeAttempt = { started: boolean; generation?: number };
type RestoreOptions = { skipIdleColdRestore?: boolean; restartResumeCandidate?: boolean; canColdRestore?: () => boolean };
const confirmsRelease = (receipt: Awaited<ReturnType<PlatformPort['control']>>): boolean =>
  receipt.status === 'submitted' && ['unsubscribed','notSubscribed','notLoaded'].includes(receipt.nativeReference ?? '');
const isCleanPreSubscriptionRejection = (error: unknown): boolean => {
  const code = error instanceof StoreError ? error.detail.code
    : error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code : null;
  return code !== null && ['control_conflict', 'busy', 'unauthorized', 'invalid_request', 'unsupported'].includes(code);
};
const GENERIC_SESSION_TITLE_RE = /(?:Claude|Codex|Antigravity) 会话 · [0-9a-f]{8}$/;
const isGenericFallbackTitle = (title: string): boolean => GENERIC_SESSION_TITLE_RE.test(title.trim());
const isMissingNativeSessionError = (error: unknown): boolean => {
  const obj = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown; detail?: { code?: unknown; message?: unknown } }) : null;
  const code = obj?.code ?? obj?.detail?.code;
  if (code === 'ENOENT') return true;
  const msg = typeof obj?.message === 'string' ? obj.message : typeof obj?.detail?.message === 'string' ? obj.detail.message : String(error ?? '');
  return /^(?:agy )?session not found$/i.test(msg.trim()) || /thread not found|no rollout found/i.test(msg);
};
function mergeDiscoveredReadonlyMetadata(current: Session, discovered: Session): Session {
  if (current.status !== 'read_only' || current.control.input === 'available') return current;
  const candTitle = discovered.title?.trim() ?? '';
  const currTitle = current.title?.trim() ?? '';
  const candTime = discovered.updatedAt ? Date.parse(discovered.updatedAt) : NaN;
  const currTime = current.updatedAt ? Date.parse(current.updatedAt) : NaN;
  const isNewer = Number.isFinite(candTime) && (!Number.isFinite(currTime) || candTime > currTime);
  const shouldUpdateTitle =
    !!candTitle &&
    candTitle !== currTitle &&
    !isGenericFallbackTitle(candTitle) &&
    (isGenericFallbackTitle(currTitle) || !currTitle || isNewer);
  const nextTitle = shouldUpdateTitle ? candTitle : current.title;
  const nextUpdatedAt = isNewer ? discovered.updatedAt : current.updatedAt;
  if (nextTitle === current.title && nextUpdatedAt === current.updatedAt) return current;
  return {
    ...current,
    title: nextTitle,
    ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
  };
}
const fail = (code: Parameters<typeof contractError>[0], message?: string): never => { throw new StoreError(contractError(code, message)); };
function responsePrewriteError(error: unknown): ContractError | null {
  if (error instanceof StoreError) return error.detail;
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  const message = 'message' in error && typeof error.message === 'string' ? error.message : undefined;
  switch (error.code) {
    case 'interaction_expired': case 'stale_revision': case 'control_conflict': case 'unauthorized':
    case 'temporarily_unavailable': case 'unsupported': case 'invalid_request': case 'busy':
      return contractError(error.code, message);
    default: return null;
  }
}
function page<T>(items: T[], q: ListQuery) {
  const start = q.cursor === undefined ? 0 : Number(q.cursor);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 1000) return fail('invalid_request');
  return { items: items.slice(start, start + q.limit), nextCursor: start + q.limit < items.length ? String(start + q.limit) : null };
}
const pendingProviderLists=new WeakMap<PlatformPort,{cursor:string|null;work:ReturnType<PlatformPort['list']>}>();
type ControlObservations = {
  connection?: Extract<PlatformObservation,{type:'connection'}>;
  session?: Extract<PlatformObservation,{type:'session'}>;
};
async function boundedProviderList(port:PlatformPort,cursor:string|null):ReturnType<PlatformPort['list']> {const prior=pendingProviderLists.get(port);if(prior && prior.cursor!==cursor) throw contractError('temporarily_unavailable','provider list already pending'); let timer:ReturnType<typeof setTimeout>|undefined;const work=prior?.work ?? Promise.resolve().then(()=>port.list(cursor,100));if(!prior){pendingProviderLists.set(port,{cursor,work});void work.finally(()=>{if(pendingProviderLists.get(port)?.work===work)pendingProviderLists.delete(port);}).catch(()=>{});}try {return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(contractError('temporarily_unavailable','provider list timed out')),2000);})]);} finally {if(timer)clearTimeout(timer);}}
/** Normalized core. Native transports and credentials are injected through PlatformPort. */
export class UnifiedCore implements UnifiedService {
  private readonly unavailableProviders=new Set<Provider>();
  private readonly syncedSettings = new Map<string, { epoch: number; subscriptionId: string | null; revision: number; digest: string }>();
  setProviderAvailable(provider:Provider,available:boolean):void {
    if(available){if(this.unavailableProviders.has(provider)){const port=this.providers.get(provider);if(port)pendingProviderLists.delete(port);}this.unavailableProviders.delete(provider);}
    else {
      this.unavailableProviders.add(provider);
      for (const s of this.store.listSessions()) {
        if (s.native.provider === provider) this.syncedSettings.delete(s.sessionId);
      }
    }
  }
  private settingsSyncMatches(sessionId: string, epoch: number, setting: { model: string | null; preferences: Record<string, string>; revision: number }): boolean {
    const synced = this.syncedSettings.get(sessionId);
    if (!synced) return false;
    return synced.epoch === epoch &&
      synced.subscriptionId === (this.store.getActiveHostedSubscriptionEpoch(sessionId)?.subscriptionId ?? null) &&
      synced.revision === setting.revision &&
      synced.digest === payloadDigest({ model: setting.model, preferences: setting.preferences });
  }
  private markSettingsSynced(sessionId: string, epoch: number, setting: { model: string | null; preferences: Record<string, string>; revision: number }): void {
    this.syncedSettings.set(sessionId, {
      epoch,
      subscriptionId: this.store.getActiveHostedSubscriptionEpoch(sessionId)?.subscriptionId ?? null,
      revision: setting.revision,
      digest: payloadDigest({ model: setting.model, preferences: setting.preferences }),
    });
  }
  private readonly providers = new Map<Provider, PlatformPort>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly controlObservations = new Map<string, ControlObservations>();
  private readonly messageObservations=new Map<string,number>();
  private observationFailure: string | null = null;
  private readonly preResumeRecoveryFailures = new Set<string>();
  private closed=false;
  validateSteerScope?: InputScopeValidator;
  private readonly localInputScopeValidators = new Set<InputScopeValidator>();
  registerInputScopeValidator(validate: InputScopeValidator): () => void {
    this.localInputScopeValidators.add(validate);
    return () => { this.localInputScopeValidators.delete(validate); };
  }
  private inputScopeCurrent(input: SubmitInput, sessionId: string): boolean {
    return this.channelScopeCurrent(input.channelScope,sessionId);
  }
  private channelScopeCurrent(scope: WriteContext['channelScope'], sessionId: string): boolean {
    if (!scope) return true;
    if (this.validateSteerScope) return this.validateSteerScope(scope,sessionId) === true;
    return [...this.localInputScopeValidators].some(validate => validate(scope, sessionId));
  }
  onAcceptedObservation?: (observation:PlatformObservation)=>void;
  topicRecovery?: import('./feishu-channel.js').FeishuChannel['recoveryBoundary'];
  private readonly unsubscribe: Array<() => void> = [];
  private readonly pendingHostedVerification = new Set<string>();
  private readonly retiredHostedSessions = new Set<string>();
  private readonly hostedWakes = new Map<string, { source: Session; ready: Promise<number> }>();
  private readonly survivedHostedRestore = new Set<string>();
  private readonly hostedSnapshotInteractions = new Map<string, Set<string>>();
  private dispatchStopped = false;
  onHostedVerificationRequired?: (sessionId: string) => void;
  onHostedRuntimeEvent?: (event: HostedRuntimeEvent) => void;
  private publishHostedRuntimeEvent(event: HostedRuntimeEvent): void {
    try { this.onHostedRuntimeEvent?.(event); } catch { /* Passive observation must not affect continuity. */ }
  }
  isPendingHostedVerification(id: string): boolean { return this.pendingHostedVerification.has(id); }
  isCurrentHostedInteraction(id: string, interactionId: string): boolean {
    return this.hostedSnapshotInteractions.get(id)?.has(interactionId) ?? true;
  }
  isHostedRetired(id: string): boolean { return this.retiredHostedSessions.has(id); }
  reconcileHostedRetirements(): void {
    for (const id of this.store.pendingHostedRetirementExits()) {
      const session = this.store.getSession(id);
      const port = this.providers.get(session.native.provider);
      if (port) this.reconcileHostedRetirement(session, port);
    }
  }
  private reconcileHostedRetirement(session: Session, port: PlatformPort): boolean {
    const id = session.sessionId;
    const cursor = this.store.getHostedCursor(id);
    if (!cursor || !isHostedContinuity(port) || !port.readHostedRetirement) return false;
    let evidence;
    try {
      evidence = port.readHostedRetirement(session.native, cursor.instanceId);
    } catch {
      this.observationFailure = 'hosted retirement evidence could not be verified; replay required';
      return false;
    }
    if (!evidence || !this.store.recordHostedRetirement(id, evidence)) return false;
    const alreadyRetired = this.retiredHostedSessions.has(id);
    this.retiredHostedSessions.add(id);
    this.pendingHostedVerification.delete(id);
    this.survivedHostedRestore.delete(id);
    if (!alreadyRetired) {
      this.onRecoveryReconciled?.(id);
      this.publishHostedRuntimeEvent({ source: 'reset', sessionId: id });
    }
    return true;
  }
  didHostedSessionSurvive(id: string): boolean { return this.survivedHostedRestore.has(id); }
  isHostedProvider(provider: Provider): boolean {
    const port = this.providers.get(provider);
    return !!port && isHostedContinuity(port);
  }
  stopDispatch(): void { this.dispatchStopped = true; }
  private fenceHostedSession(id: string): void {
    this.pendingHostedVerification.add(id);
    this.publishHostedRuntimeEvent({ source: 'disconnect', sessionId: id });
    this.onHostedVerificationRequired?.(id);
  }
  recoverSkippedHostedSession(id: string): void {
    if (this.pendingHostedVerification.has(id)) this.store.recoverAbandonedInFlightForSession(id, Infinity);
  }
  private hostedWritesFenced(session: Session, action?: string): boolean {
    const id = session.sessionId;
    // An explicit acquire can establish a new barrier for a released session.
    if (action === 'requestControl' && session.control.input !== 'available' && !this.store.hasInteractiveIntent(id)) return false;
    if (this.pendingHostedVerification.has(id)) return true;
    const port = this.providers.get(session.native.provider);
    if (port?.detachHosted && port.setHostedGenerationOffset && session.control.input === 'available' &&
        this.store.hasHostedCursor(id) && !port.hasActiveNativeSession?.(session.native)) {
      this.fenceHostedSession(id);
      return true;
    }
    return false;
  }
  hasProvider(provider: Provider): boolean { return this.providers.has(provider); }
  constructor(readonly store: UnifiedStore, providers: PlatformPort[], private readonly authorize: Authorize, private readonly authorizeBootstrap: (identity: WriteContext['identity'], provider: Provider) => boolean = () => false, private readonly mayDetach: (session: Session) => boolean = () => false, private readonly canDiscover?: (session: Session) => boolean, private readonly historyReader?: HistoryReader,private readonly canInspectCandidate?:(native:Session['native'],project:string)=>boolean) {
    store.suspendFirstPromptDispatches();
    for (const port of providers) {
      if (this.providers.has(port.provider)) throw new Error('duplicate provider');
      port.seedConnectionGeneration?.(store.maxConnectionGeneration());
      // Persisted control is not proof that this fresh provider connection holds a subscription.
      const reconnects = (port.provider === 'codex' || port.provider === 'agy') && !!port.seedConnectionGeneration;
      if (isHostedContinuity(port) || reconnects || port.requiresControlRecovery) for (const current of store.listSessions()) {
        if (current.native.provider !== port.provider) continue;
        if (isHostedContinuity(port)) {
          const retirement = store.getHostedRetirement(current.sessionId);
          const cursor = store.getHostedCursor(current.sessionId);
          if (retirement && (!cursor || cursor.instanceId === retirement.instanceId)) {
            this.retiredHostedSessions.add(current.sessionId);
            continue;
          }
          if (retirement) store.clearHostedRetirement(current.sessionId, retirement.retireId);
          if (cursor && this.reconcileHostedRetirement(current, port)) continue;
          const offset = store.getHostedGenerationOffset(current.sessionId);
          if (offset) port.setHostedGenerationOffset?.(current.native, offset);
          if (store.hasHostedCursor(current.sessionId) || store.hasInteractiveIntent(current.sessionId) || current.control.input === 'available') {
            this.pendingHostedVerification.add(current.sessionId);
          }
          continue;
        }
        if (current.control.input !== 'available') continue;
        if (!reconnects && !port.requiresControlRecovery?.(current.native)) continue;
        const capabilities=Object.fromEntries(Object.entries(current.capabilities).map(([key,value])=>[key,key==='view' ? value : {status:'temporarily_unavailable',reason:'explicit resume required after provider restart'}])) as Session['capabilities'];
        store.updateSession({...current,status:'read_only',revision:current.revision+1,capabilities,control:{...current.control,owner:null,input:'unavailable',generation:current.control.generation+1,reason:'explicit resume required after provider restart'}},current.revision,current.control.generation);
      }
      this.providers.set(port.provider, port);
      if (isHostedContinuity(port) && port.setHostedDisconnectHandler) {
        port.setHostedDisconnectHandler(ref => {
          if (this.closed || this.dispatchStopped) return;
          const session = this.store.findSession(ref);
          if (!session) return;
          if (!this.reconcileHostedRetirement(session, port)) this.fenceHostedSession(session.sessionId);
        });
        this.unsubscribe.push(() => port.setHostedDisconnectHandler?.(undefined));
      }
      if (isHostedContinuity(port) && port.setHostedObservationHandler) {
        port.setHostedObservationHandler(async (observation, event) => {
          const mapped = this.store.findSession(observation.ref);
          if (!mapped || !this.store.hasHostedCursor(mapped.sessionId)) return; // Initial create/resume commits the barrier snapshot.
          try {
            this.captureControlObservation(mapped.sessionId, observation);
            await this.serial(mapped.sessionId, async () => {
              if (this.closed || this.store.isDetached(mapped.sessionId) || this.store.recoveryQuarantined(mapped.sessionId) ||
                  this.pendingHostedVerification.has(mapped.sessionId)) return;
              const accepted: PlatformObservation[] = [];
              const committed = this.store.commitHostedObservation(mapped.sessionId, event.instanceId, event.seq,
                () => this.applyObservationInTransaction(observation, accepted, true));
              if (committed && this.onHostedRuntimeEvent) this.publishHostedRuntimeEvent({
                source: 'hosted_observation', sessionId: mapped.sessionId, ref: observation.ref,
                instanceId: event.instanceId, seq: event.seq, ...(observation.type === 'turn' ? { turn: observation.turn } : {}),
              });
              this.publishObservations(accepted);
              await port.commitAck?.(observation.ref, event.seq);
            });
          } catch (error) {
            this.fenceHostedSession(mapped.sessionId);
            this.observationFailure = 'hosted observation could not be acknowledged; replay required';
            throw error;
          }
        });
        this.unsubscribe.push(() => port.setHostedObservationHandler?.(undefined));
      }
      this.unsubscribe.push(port.onObservation(o => {
        if (isHostedContinuity(port) && port.setHostedObservationHandler &&
            (o.type !== 'event' || o.event.type !== 'artifact.available')) return;
        void this.observe(o).catch(() => { this.observationFailure = 'normalized observation could not be persisted; replay required'; });
      }));
    }
    store.recoverAbandonedInFlight(Date.now(), this.pendingHostedVerification, new Set(providers.filter(isHostedContinuity).map(port => port.provider)));
    if (providers.some(isHostedContinuity)) {
      this.scanHostedInputDeadlines();
      const timer = setInterval(() => this.scanHostedInputDeadlines(), 1_000).unref();
      this.unsubscribe.push(() => clearInterval(timer));
    }
  }
  close(): void { this.closed=true;for (const off of this.unsubscribe) off(); }
  private port(session: Session): PlatformPort { return this.providers.get(session.native.provider) ?? fail('temporarily_unavailable', 'provider unavailable'); }
  private check(context: WriteContext, action: string, allowRetired = false): Session {
    if (this.closed) return fail('temporarily_unavailable', 'core closed');
    const session = this.store.getSession(context.targetId);
    if (!this.authorize(context.identity, session, action)) return fail('unauthorized');
    if ((!allowRetired || !this.isHostedRetired(session.sessionId)) && this.hostedWritesFenced(session, action)) return fail('temporarily_unavailable', 'hosted continuity verification pending');
    if(this.unavailableProviders.has(session.native.provider) && ['attachSession','submitInput','resolveInteraction','interruptTurn','requestControl','releaseControl','updateSessionSettings','archiveSession'].includes(action)) return fail('temporarily_unavailable','provider unavailable');
    if (this.store.recoveryQuarantined(session.sessionId)) return fail('control_conflict',recoveryAttachRequired);
    return session;
  }
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(id) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(fn);
    this.tails.set(id, next); void next.finally(() => { if (this.tails.get(id) === next) this.tails.delete(id); }).catch(() => undefined);
    return next;
  }
  presentSession:(session:Session)=>Session=session=>session;
  onRecoveryReconciled?: (sessionId: string) => void;
  private present(session: Session): Session { session=this.presentSession(session); if(this.unavailableProviders.has(session.native.provider)) {const capabilities=Object.fromEntries(Object.entries(session.capabilities).map(([key,value])=>[key,key==='view'?value:{status:'temporarily_unavailable',reason:'provider unavailable'}])) as Session['capabilities'];return {...session,status:'unreachable',capabilities,control:{...session.control,input:'unavailable',reason:'provider unavailable'}};} const queue = session.status === 'read_only' ? {status:'unsupported' as const,reason:'read-only session'} : session.capabilities.send.status === 'available' && session.control.input === 'available' ? {status:'available' as const} : {status:'temporarily_unavailable' as const,reason:'input control unavailable'}; return {...session,capabilities:{...session.capabilities,queue}}; }
  clearTransientRefreshFailure(): void {
    if (this.observationFailure === 'read-only refresh failed') this.observationFailure = null;
  }
  async listSessions(q: ListQuery) {
    const stored=this.store.listSessions(); const known=new Set(stored.map(s=>payloadDigest(s.native)));
    const rawByKey=new Map<string,Session>(); const rawAll:Session[]=[];
    for(const s of stored) {
      if(!this.store.isDetached(s.sessionId) && (!this.canDiscover || this.canDiscover(s))) {
        rawByKey.set(payloadDigest(s.native),s);
        rawAll.push(s);
      }
    }
    const discoveredByKey=new Map<string,Session>();
    const unavailableProviders:Provider[]=[];
    const requestedProvider=q.provider && q.provider!=='all' ? q.provider : undefined;
    if(this.canDiscover && !q.storedOnly) {
      const targetPorts=[...this.providers.values()].filter(port=>!requestedProvider || port.provider===requestedProvider);
      const results=await Promise.all(targetPorts.map(async port=>{
        const discovered:Session[]=[];
        try {
          let cursor:string|null=null;const seen=new Set<string>();
          do {
            const found=await boundedProviderList(port,cursor);
            for(const item of found.items) {
              if(item.native.provider!==port.provider) return fail('invalid_request','provider discovery mismatch');
              if(this.canDiscover!(item)) discovered.push(item);
            }
            cursor=found.nextCursor;
            if(cursor!==null){if(seen.has(cursor)||seen.size>=1000)return fail('temporarily_unavailable','invalid provider pagination');seen.add(cursor);}
          } while(cursor!==null);
          this.setProviderAvailable(port.provider,true);
          return {provider:port.provider,discovered,unavailable:false};
        } catch {
          this.setProviderAvailable(port.provider,false);
          return {provider:port.provider,discovered,unavailable:true};
        }
      }));
      for(const res of results) {
        if(res.unavailable) unavailableProviders.push(res.provider);
        for(const item of res.discovered) {
          const key=payloadDigest(item.native);
          discoveredByKey.set(key,item);
          if(!known.has(key)) {
            known.add(key);
            const capabilities=Object.fromEntries(Object.entries(item.capabilities).map(([name,value])=>[name,name==='view' ? value : {status:'unsupported',reason:'discovered session is read-only until attached'}])) as Session['capabilities'];
            rawAll.push({...item,sessionId:sessionIdFor(item.native),status:'read_only',capabilities,control:{...item.control,owner:null,input:'unavailable',reason:'discovered session is not attached'}});
          } else {
            const existing=rawByKey.get(key);
            if(existing) {
              const merged=mergeDiscoveredReadonlyMetadata(existing,item);
              if(merged!==existing) {
                const idx=rawAll.indexOf(existing);
                if(idx>=0) rawAll[idx]=merged;
                rawByKey.set(key,merged);
              }
            }
          }
        }
      }
    }
    const all=rawAll.map(s=>this.present(s));
    const timeOf = (s: Session): number => (s.updatedAt ? Date.parse(s.updatedAt) : NaN);
    all.sort((a, b) => {
      const ta = timeOf(a), tb = timeOf(b);
      const fa = Number.isFinite(ta), fb = Number.isFinite(tb);
      if (fa !== fb) return fa ? -1 : 1;
      if (fa && fb && tb !== ta) return tb - ta;
      return payloadDigest(a.native).localeCompare(payloadDigest(b.native));
    });
    const search=q.search?.toLowerCase();const selected=page(all.filter(s=>(!requestedProvider||s.native.provider===requestedProvider)&&(!search||`${s.native.provider} ${s.native.provider==='agy'?'antigravity ':''}${s.title} ${s.project}`.toLowerCase().includes(search))),q);const items:Session[]=[];
    for(const candidate of selected.items) {
      let current=this.store.findSession(candidate.native);
      if(!current) {
        try {this.store.insertSession(candidate);current=candidate;} catch(error) {current=this.store.findSession(candidate.native);if(!current)throw error;}
      } else if(current.status==='read_only' && current.control.input!=='available') {
        const discovered=discoveredByKey.get(payloadDigest(candidate.native));
        if(discovered) {
          const merged=mergeDiscoveredReadonlyMetadata(current,discovered);
          if(merged!==current) {
            try {
              const updated={...merged,revision:current.revision+1};
              this.store.updateSession(updated,current.revision,current.control.generation);
              current=updated;
            } catch(error) {
              const code=error instanceof StoreError ? error.detail.code : undefined;
              if(code!=='stale_revision' && code!=='control_conflict') throw error;
              current=this.store.findSession(candidate.native) ?? current;
            }
          }
        }
      }
      if(this.store.isDetached(current.sessionId) || (this.canDiscover && !this.canDiscover(current))) continue;
      items.push(this.present(current));
    }
    return {items,nextCursor:selected.nextCursor,...(unavailableProviders.length?{unavailableProviders}:{})};
  }
  async listPendingInteractionCandidates() {
    return this.store.listPendingInteractionCandidates()
      .filter(({ session }) => !this.canDiscover || this.canDiscover(session))
      .map(candidate => ({ ...candidate, session: this.present(candidate.session) }));
  }
  async getSession(id: string, options?: { discoverableOnly: true }) {
    const session = this.store.getSession(id);
    if (options?.discoverableOnly && (this.store.isDetached(id) || (this.canDiscover && !this.canDiscover(session)))) {
      return fail('unauthorized');
    }
    return this.present(session);
  }
  async hasStopRequest(sessionId:string,turnId:string) {this.store.getSession(sessionId);return this.store.hasStopRequest(sessionId,turnId);}
  async wasQueuedInputCancelled(sessionId:string,inputId:string) {return this.store.wasQueuedInputCancelled(sessionId,inputId);}
  async getTurn(sessionId:string,turnId:string) {this.store.getSession(sessionId);return this.store.listTurns(sessionId).find(t=>t.turnId===turnId) ?? null;}
  async getWorkState(id:string) { const session=this.store.getSession(id); return {runningTurns:this.store.listTurns(id).filter(t=>t.status==='running'),queuedInputs:this.store.queuedInputs(id),canArchive:typeof this.port(session).archive === 'function'}; }
  async capabilities(id: string) { return this.present(this.store.getSession(id)).capabilities; }
  async readHistory(id: string, q: ListQuery) { const snapshot=this.store.snapshot(id).value; const archived=await this.historyReader?.read(snapshot.session) ?? []; const current=snapshot.messages; const ids=new Set(current.map(m=>m.messageId)); const items=[...archived.filter(m=>!ids.has(m.messageId)),...current]; if(!q.stable) return page(items,q); const fingerprint=payloadDigest(items); let offset=0; if(q.cursor) {let c:any; try {c=JSON.parse(Buffer.from(q.cursor,'base64url').toString());} catch {return fail('invalid_request');} if(c.id!==id || c.fingerprint!==fingerprint || !Number.isSafeInteger(c.offset) || c.offset<0 || c.offset>items.length) return fail('snapshot_required'); offset=c.offset;} if(!Number.isSafeInteger(q.limit)||q.limit<1||q.limit>1000) return fail('invalid_request'); const end=Math.min(offset+q.limit,items.length); return {items:items.slice(offset,end),nextCursor:end<items.length ? Buffer.from(JSON.stringify({id,fingerprint,offset:end})).toString('base64url') : null}; }
  async listInteractions(id: string, q: ListQuery) { return page(this.store.snapshot(id).value.interactions, q); }
  async getInteraction(id: string) { return this.store.getInteraction(id); }
  async getResponseOperation(id: string) { return this.store.getResponseOperation(id); }
  /** Trusted runtime polling for a read-only attachment; never resumes or acquires control. */
  async refreshReadOnlySession(id: string, observed?: SessionSnapshot, options: HistoryRefreshOptions = {}): Promise<boolean> {
    return this.refreshHistory(id, false, options, observed);
  }
  /** Initial history baseline is read-only even when another binding has interactive control. */
  async hydrateSessionHistory(id:string):Promise<boolean> { return this.refreshHistory(id, true, { purpose: 'initial_hydrate' }); }
  /** Best-effort read-only incremental catch-up for idle interactive sessions (e.g. terminal turns). */
  async refreshIdleInteractiveSession(id: string): Promise<boolean> {
    const current = this.store.getSession(id);
    if (current.control.input !== 'available' || current.status !== 'idle') return false;
    if (this.store.isDetached(id) || this.store.recoveryQuarantined(id)) return false;
    if (this.unavailableProviders.has(current.native.provider)) return false;
    if (typeof this.port(current).read !== 'function') return false;
    if (this.store.hasActiveBridgeTurn(id)) return false;
    const hasNonQueuePending = this.store.pendingOutbox(id, 'submitInput')
      .some(opId => (this.store.getOutbox(opId).payload as { mode?: string }).mode !== 'queue');
    if (this.store.hasOpenInteraction(id) || hasNonQueuePending || this.store.hasUnsettledInput(id, '')) return false;
    return this.refreshHistory(id, true, { purpose: 'interactive_idle_refresh' }, undefined, true);
  }
  private async refreshHistory(id:string, allowInteractive:boolean, options: HistoryRefreshOptions,
    supplied?:SessionSnapshot, bestEffort = false):Promise<boolean> {
    let current:Session|undefined;
    try {
      current=this.store.getSession(id);
      const readonly = current.status === 'read_only' && current.control.input !== 'available';
      if (!allowInteractive && !readonly) return fail('busy','only read-only sessions can be refreshed');
      const quarantine = this.store.getRecoveryQuarantine(id);
      if (this.store.isDetached(id) || (quarantine && !readonly)) return false;
      const generation = this.store.connectionGeneration(id);
      const port = this.port(current);
      const readLocal = readonly && !!quarantine && isHostedContinuity(port);
      if (current.native.provider === 'agy' && quarantine && !quarantine.releaseConfirmed && (supplied || !readLocal)) return false;
      const observed = readLocal ? await readHostedLocal(port, current.native) : supplied ?? await port.read(current.native);
      if (payloadDigest(observed.session.native)!==payloadDigest(current.native) || observed.session.project!==current.project) return fail('invalid_request','provider returned wrong native session or project');
      if (!readLocal && observed.connectionGeneration !== undefined && (observed.connectionGeneration < generation || current.control.input === 'available' && observed.connectionGeneration !== generation)) return fail('control_conflict','stale connection generation');
      if (this.closed) return false;
      const committed = this.store.applyHistoryRefresh(current, generation, observed,
        readLocal ? { localDiskRead: true, purpose: 'recovery_reread' } : options);
      if(committed && this.observationFailure==='read-only refresh failed') this.observationFailure=null;
      return committed;
    } catch (error) {
      if (bestEffort) return false;
      const suppress=!!current && current.status==='read_only' && current.control.input!=='available' && (isMissingNativeSessionError(error) || this.unavailableProviders.has(current.native.provider));
      if(!suppress) this.observationFailure='read-only refresh failed';
      throw error;
    }
  }
  async initialCursor(id:string) {return this.store.initialCursor(id);}
  eventWatermark(id: string): number { return this.store.eventWatermark(id); }
  async getMessage(sessionId: string, messageId: string): Promise<Message | null> { return this.store.findMessage(sessionId, messageId); }
  async getSnapshot(id: string) { const snapshot=this.store.snapshot(id); return {...snapshot,value:{...snapshot.value,session:this.present(snapshot.value.session)}}; }
  async subscribeEvents(id: string, cursor: string, limit: number) { return this.store.subscribeEvents(id, cursor, limit); }
  async getControlState(id: string) { return this.store.getSession(id).control; }
  async getOperation(id: string) { return this.store.getOperation(id); }
  /** Authentication of a new-session request has no session object yet. */
  async createSession(request: {context:WriteContext; payload:{provider:Provider; project:string; model:string|null}}): Promise<Operation> {
    if (this.closed) return fail('temporarily_unavailable', 'core closed');
    // A channel must explicitly authorize this operation through the dedicated bootstrap hook.
    if (!this.authorizeBootstrap(request.context.identity, request.payload.provider)) return fail('unauthorized');
    const existing=this.store.findIdempotent(request.context,'createSession',request.payload); if(existing) return existing;
    if(this.unavailableProviders.has(request.payload.provider)) return fail('temporarily_unavailable','provider unavailable');
    return this.store.registerCreate(request.context,request.payload);
  }
  async unknownCreateProvider(identity:{source:string;subject:string},destination:string,operationId:string):Promise<Provider|null>{try{const op=this.store.getOperation(operationId),out=this.store.getOutbox(operationId),provider=(out.payload as {provider?:unknown})?.provider;if(this.closed||(provider!=='codex'&&provider!=='claude'&&provider!=='agy')||!this.authorizeBootstrap(identity,provider)||out.context.identity.source!==identity.source||out.context.identity.subject!==identity.subject||out.context.targetId!==`new:${destination}`||out.kind!=='createSession'||op.action!=='createSession'||op.status!=='unknown')return null;return provider;}catch{return null;}}
  private readonly candidateReads=new Map<string,Promise<import('./contracts.js').CandidateMetadata>>();
  private candidateFlight:Promise<{items:import('./contracts.js').CandidateMetadata[];nextCursor:string|null;partial:boolean}>|undefined;
  async inspectUnknownCreateCandidates(identity:{source:string;subject:string},destination:string,operationId:string,query:{cursor?:string;nativeId?:string}):Promise<{items:import('./contracts.js').CandidateMetadata[];nextCursor:string|null;partial:boolean}>{
    const authorize=()=>{const op=this.store.getOperation(operationId),out=this.store.getOutbox(operationId),payload=out.payload as {provider?:unknown};if(!this.authorizeBootstrap(identity,'codex')||out.context.identity.source!==identity.source||out.context.identity.subject!==identity.subject||out.context.targetId!==`new:${destination}`||out.kind!=='createSession'||op.action!=='createSession'||op.status!=='unknown'||payload.provider!=='codex'||!this.canInspectCandidate||this.closed)throw contractError('unauthorized');};authorize();if(query.cursor&&query.nativeId)throw contractError('invalid_request');if(this.candidateFlight)throw contractError('busy');const port=this.providers.get('codex');if(!port?.readCandidateMetadata||!port.candidateGeneration||(!query.nativeId&&!port.listCandidateIds))throw contractError('unsupported');const generation=port.candidateGeneration();if(!Number.isSafeInteger(generation)||generation!<1)throw contractError('temporarily_unavailable');
    const work=(async()=>{const page=query.nativeId?{items:[query.nativeId],nextCursor:null}:await port.listCandidateIds!(query.cursor??null,5);const items:import('./contracts.js').CandidateMetadata[]=[];let partial='partial' in page&&page.partial===true;for(const id of page.items){if(port.candidateGeneration!()!==generation)throw contractError('snapshot_required');try{const key=`${generation}:${id}`;let call=this.candidateReads.get(key);if(!call){if(this.candidateReads.size>=16)throw contractError('busy');call=port.readCandidateMetadata!(id);this.candidateReads.set(key,call);const pending=call;void call.finally(()=>{if(this.candidateReads.get(key)===pending)this.candidateReads.delete(key)}).catch(()=>{});}let readTimer:ReturnType<typeof setTimeout>|undefined;let item:import('./contracts.js').CandidateMetadata;try{item=await Promise.race([call,new Promise<never>((_,reject)=>{readTimer=setTimeout(()=>reject(contractError('temporarily_unavailable')),1000)})]);}finally{if(readTimer)clearTimeout(readTimer);}if(port.candidateGeneration!()!==generation||item.connectionGeneration!==generation)throw contractError('snapshot_required');if(item.native.provider!=='codex'||item.native.nativeSessionId!==id||item.historyVerified!==false||!this.canInspectCandidate!(item.native,item.project)){partial=true;continue;}items.push(item);}catch(error){if(port.candidateGeneration!()!==generation)throw error;partial=true;}}if(port.candidateGeneration!()!==generation)throw contractError('snapshot_required');authorize();return {items,nextCursor:page.nextCursor,partial};})();this.candidateFlight=work;void work.finally(()=>{if(this.candidateFlight===work)this.candidateFlight=undefined;}).catch(()=>{});let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(contractError('temporarily_unavailable','metadata query timed out')),5000);})]);}finally{if(timer)clearTimeout(timer);}
  }
  async attachSession(request: AttachRequest, options?: AttachOptions): Promise<Operation> {
    if (this.closed) return fail('temporarily_unavailable', 'core closed');
    const {mode: _mode,...ref} = request.payload;
    return this.serial(this.store.findSession(ref)?.sessionId ?? sessionIdFor(ref), () => this.attachSessionInSerial(request, options));
  }
  private async attachSessionInSerial(request: AttachRequest, options: AttachOptions = {}, recoveryResume?: ResumeAttempt): Promise<Operation> {
    const { stillAuthorized, allowQuarantineRecovery = true } = options;
    if (stillAuthorized && !await stillAuthorized()) return fail('unauthorized','attach authorization changed');
    const {provider,hostId,serviceId,nativeSessionId}=request.payload;
    if(this.unavailableProviders.has(provider)) return fail('temporarily_unavailable','provider unavailable');
    const prior=this.store.findIdempotent(request.context,'attachSession',request.payload); if (prior) { if(prior.result?.kind !== 'session') return fail('outcome_unknown'); this.check({...request.context,targetId:prior.result.sessionId},'attachSession'); return prior; }
    const ref = {provider,hostId,serviceId,nativeSessionId};
    const port = this.providers.get(provider) ?? fail('temporarily_unavailable');
    let existingAttachment=this.store.findSession(ref);
    let retirement = existingAttachment && this.store.getHostedRetirement(existingAttachment.sessionId);
    const quarantine=existingAttachment && this.store.getRecoveryQuarantine(existingAttachment.sessionId);
    if (quarantine && (request.payload.mode!=='interactive' || !allowQuarantineRecovery || request.context.operationId.startsWith('restore:'))) return fail('control_conflict',recoveryAttachRequired);
    if (!retirement && !quarantine && request.payload.mode === 'interactive' && existingAttachment &&
        this.store.hasInteractiveIntent(existingAttachment.sessionId) && this.hostedWritesFenced(existingAttachment)) {
      const outcome = await this.restoreInteractiveInSerial(existingAttachment.sessionId, request.context.identity,
        async () => !stillAuthorized || await stillAuthorized());
      if (outcome === 'restored') return this.store.reuseAttachedSession(request.context, this.store.getSession(existingAttachment.sessionId), request.payload);
      existingAttachment = this.store.getSession(existingAttachment.sessionId);
      retirement = this.store.getHostedRetirement(existingAttachment.sessionId);
      if (this.pendingHostedVerification.has(existingAttachment.sessionId)) return fail('temporarily_unavailable', 'hosted continuity verification pending');
    }
    if(!quarantine && existingAttachment && !this.store.isDetached(existingAttachment.sessionId) && ((request.payload.mode==='read_only' && existingAttachment.control.reason!=='discovered session is not attached') || (!retirement && request.payload.mode==='interactive' && existingAttachment.control.input==='available' && existingAttachment.status!=='read_only'))) {
      if ((this.canDiscover && !this.canDiscover(existingAttachment)) || !this.authorize(request.context.identity,existingAttachment,'attachSession')) return fail('unauthorized');
      return this.store.reuseAttachedSession(request.context,existingAttachment,request.payload);
    }
    let observed = retirement && isHostedContinuity(port) ? await readHostedLocal(port, ref) : await port.read(ref);
    if (payloadDigest(observed.session.native) !== payloadDigest(ref)) return fail('invalid_request','provider returned wrong native session');
    const existing = this.store.findSession(ref); if (existing && existing.project !== observed.session.project) return fail('unauthorized','session project changed'); const candidate: Session = {...observed.session, sessionId:existing?.sessionId ?? sessionIdFor(ref), native:ref};
    if ((this.canDiscover && !this.canDiscover(candidate)) || !this.authorize(request.context.identity,candidate,'attachSession')) return fail('unauthorized');
    const interactiveHosted = request.payload.mode === 'interactive' && isHostedContinuity(port);
    const previousIntent = interactiveHosted && this.store.hasInteractiveIntent(candidate.sessionId);
    const wasDetached = this.store.isDetached(candidate.sessionId);
    const resumeAuthorized = async () => (!stillAuthorized || await stillAuthorized()) && !this.closed &&
      (!previousIntent || this.store.hasInteractiveIntent(candidate.sessionId)) &&
      (wasDetached || !this.store.isDetached(candidate.sessionId));
    const openHostedLink = interactiveHosted && !(port.hostedInstanceId
      ? port.hostedInstanceId(ref) : port.hasActiveNativeSession?.(ref));
    const readGeneration = observed.connectionGeneration;
    const validReadGeneration = readGeneration !== undefined && Number.isSafeInteger(readGeneration) && readGeneration >= 0
      ? readGeneration : undefined;
    // A passive session can expose its first connection generation through the resume receipt.
    if (quarantine && !interactiveHosted && readGeneration !== undefined && (!Number.isSafeInteger(readGeneration) ||
      readGeneration < quarantine.generation || (readGeneration === quarantine.generation && !quarantine.releaseConfirmed))) {
      return fail('control_conflict','new connection required to reconcile recovery quarantine');
    }
    if (stillAuthorized && !await stillAuthorized()) return fail('unauthorized','attach authorization changed');
    let resumeAttempted = false; let resumed = false; let attached = false; let cleanResumeRejection = false;
    let resumedGeneration: number | undefined;
    let offset: HostedGenerationOffset | undefined;
    let adjustment: HostedGenerationOffset | undefined;
    let expectedInstanceId: string | undefined;
    let reopenedActive = false;
    try {
      if (openHostedLink) {
        if (!port.attachHosted) return fail('temporarily_unavailable', 'hosted continuity unavailable');
        if (existing) {
          if (this.store.getHostedRetirement(existing.sessionId)?.state === 'confirmed' &&
              (!this.reconcileHostedRetirement(existing, port) ||
                this.store.getHostedRetirement(existing.sessionId)?.state !== 'cold')) {
            return fail('temporarily_unavailable', 'retired host is still exiting');
          }
          this.store.abandonHostedSession(existing.sessionId);
          this.publishHostedRuntimeEvent({ source: 'reset', sessionId: existing.sessionId });
          port.setHostedGenerationOffset?.(ref, null);
          this.pendingHostedVerification.add(existing.sessionId);
        }
        const attachment = await port.attachHosted(ref, null);
        // The host port hides native activity until the new lease's barrier is acknowledged.
        reopenedActive = (attachment.snapshot?.state.data as HostedLiveSnapshot | undefined)?.session?.control.input === 'available';
        if (stillAuthorized && !await stillAuthorized()) return fail('unauthorized','attach authorization changed');
      }
      if (interactiveHosted && quarantine && (reopenedActive || port.hasActiveNativeSession?.(ref))) {
        const liveRead = openHostedLink ? await port.read(ref) : observed;
        if (payloadDigest(liveRead.session.native) !== payloadDigest(ref) || liveRead.session.project !== candidate.project ||
            (stillAuthorized && !await stillAuthorized())) return fail('unauthorized', 'attach authorization changed');
        this.store.quarantineRecovery(candidate.sessionId, recoveryReleaseUnknown, validReadGeneration ?? quarantine.generation);
        const release = await port.control(ref, 'release', {
          expectedControlGeneration: liveRead.session.control.generation,
          expectedConnectionGeneration: liveRead.connectionGeneration ?? null, assertCurrent() {},
        }).catch(() => null);
        if (!release || !confirmsRelease(release)) return fail('outcome_unknown', 'quarantined subscription release could not be confirmed');
        if (stillAuthorized && !await stillAuthorized()) return fail('unauthorized', 'attach authorization changed');
      }
      if (request.payload.mode === 'interactive' && (interactiveHosted || quarantine || provider !== 'claude' || observed.session.control.input !== 'available')) {
        if (existing) port.seedControlGeneration?.(ref,existing.control.generation);
        if (quarantine) this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseUnknown,validReadGeneration ?? quarantine.generation);
        if (recoveryResume) {
          if (validReadGeneration !== undefined) recoveryResume.generation = validReadGeneration;
          recoveryResume.started = true;
        }
        resumeAttempted = true;
        let receipt: Awaited<ReturnType<PlatformPort['resume']>>;
        try {
          receipt = await port.resume(ref, `${request.context.operationId}:resume`);
        } catch (error) {
          if (isCleanPreSubscriptionRejection(error)) {
            cleanResumeRejection = true;
            if (recoveryResume) recoveryResume.started = false;
          }
          throw error;
        }
        resumed = true;
        if (interactiveHosted) expectedInstanceId = port.hostedInstanceId?.(ref);
        const generation = receipt.connectionGeneration;
        if (generation !== undefined && Number.isSafeInteger(generation) && generation >= 0) {
          resumedGeneration = generation;
          if (recoveryResume) recoveryResume.generation = generation;
          if (quarantine) this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseUnknown,generation);
        }
        if (receipt.nativeReference !== nativeSessionId || resumedGeneration === undefined) return fail('outcome_unknown','resume acknowledgement missing identity or generation');
        observed = await port.read(ref);
        if (payloadDigest(observed.session.native) !== payloadDigest(ref) || observed.session.project !== candidate.project || (this.canDiscover && !this.canDiscover(observed.session)) || !this.authorize(request.context.identity,{...observed.session,sessionId:candidate.sessionId},'attachSession')) return fail('unauthorized','session metadata changed during resume');
        if (observed.connectionGeneration !== receipt.connectionGeneration || observed.session.control.input !== 'available') return fail('control_conflict','resume did not establish an interactive subscription');
        const maxEpoch = existing && interactiveHosted ? this.store.maxHostedSubscriptionEpoch(existing.sessionId) : 0;
        if (existing && interactiveHosted && (openHostedLink ||
            resumedGeneration < this.store.connectionGeneration(existing.sessionId) ||
            (maxEpoch > 0 && resumedGeneration <= maxEpoch) ||
            observed.session.control.generation <= existing.control.generation ||
            (quarantine && resumedGeneration <= quarantine.generation))) {
          adjustment = this.hostedOffset(existing, resumedGeneration, observed.session.control.generation, quarantine?.generation);
          const previous = this.store.getHostedGenerationOffset(existing.sessionId);
          offset = { connection: adjustment.connection + (previous?.connection ?? 0), control: adjustment.control + (previous?.control ?? 0) };
          observed = offsetHostedSessionSnapshot(observed, adjustment);
          resumedGeneration += adjustment.connection;
          if (recoveryResume) recoveryResume.generation = resumedGeneration;
          if (quarantine) this.store.quarantineRecovery(candidate.sessionId, recoveryReleaseUnknown, resumedGeneration);
        }
        if (quarantine && ((!openHostedLink && readGeneration !== undefined && resumedGeneration < readGeneration) ||
          resumedGeneration < quarantine.generation || (resumedGeneration === quarantine.generation && !quarantine.releaseConfirmed))) {
          return fail('control_conflict','stale recovery resume connection generation');
        }
        if (!await resumeAuthorized()) return fail('unauthorized','attach authorization changed');
      }
      let session: Session = {...observed.session, sessionId:candidate.sessionId, native:ref};
      if (request.payload.mode === 'read_only') session = {...session,status:'read_only',control:{...session.control,input:'unavailable',owner:null},capabilities:Object.fromEntries(Object.entries(session.capabilities).map(([k,v]) => [k,k === 'view' ? v : {status:'unsupported',reason:'read-only attachment'}])) as Session['capabilities']};
      if (request.payload.mode === 'interactive' && observed.session.control.input !== 'available') return fail('control_conflict');
      if (request.payload.mode === 'interactive' && (!Number.isSafeInteger(observed.connectionGeneration) || observed.connectionGeneration! < 0)) return fail('temporarily_unavailable','connection generation unavailable');
      let result=this.store.attachSession(request.context,session,request.payload,request.payload.mode === 'read_only' ? null : observed.connectionGeneration ?? null,request.payload.mode === 'read_only' ? {...observed,interactions:[]} : observed,!!quarantine,offset,interactiveHosted);
      attached=true;
      if (offset) port.setHostedGenerationOffset?.(ref, offset);
      if (interactiveHosted) {
        const resumeOffset = this.store.getHostedGenerationOffset(candidate.sessionId);
        await this.commitHostedAttachment(this.store.getSession(candidate.sessionId), port, async () =>
          await resumeAuthorized() && this.authorize(request.context.identity, this.store.getSession(candidate.sessionId), 'attachSession'),
        expectedInstanceId ? { instanceId: expectedInstanceId } : undefined, offset !== undefined,
        { offset: resumeOffset,
          recoveryGeneration: quarantine ? this.store.getRecoveryQuarantine(candidate.sessionId)?.generation ??
            fail('control_conflict', 'hosted recovery quarantine changed') : undefined,
          releaseOnRevocation: resumed && expectedInstanceId && resumedGeneration !== undefined ? () => {
            if (recoveryResume) recoveryResume.started = false;
            const id = candidate.sessionId;
            const latest = this.store.getSession(id), generation = this.store.connectionGeneration(id);
            const mapped = this.store.getHostedGenerationOffset(id);
            if (generation - (mapped?.connection ?? 0) !== resumedGeneration! - (resumeOffset?.connection ?? 0) ||
                latest.control.generation - (mapped?.control ?? 0) !== observed.session.control.generation - (resumeOffset?.control ?? 0))
              return fail('control_conflict', 'resumed subscription changed before release');
            return port.control(ref, 'release', {
              expectedControlGeneration: latest.control.generation, expectedConnectionGeneration: generation,
              assertCurrent: () => { if (port.hostedInstanceId?.(ref) !== expectedInstanceId) fail('control_conflict'); },
            });
          } : undefined });
        const verified = this.store.getSession(candidate.sessionId);
        if (verified.control.input !== 'available' || !verified.control.owner) {
          await port.detachHosted?.(ref).catch(() => {});
          this.fenceHostedSession(candidate.sessionId);
          return fail('temporarily_unavailable', 'hosted continuity verification pending');
        }
        result = this.store.reuseAttachedSession(request.context, verified, request.payload);
      }
      this.syncedSettings.delete(candidate.sessionId);
      if (quarantine && !this.store.recoveryQuarantineCount() && this.observationFailure?.startsWith('restart recovery failed; subscription')) this.observationFailure=null;
      const retriedRecovery = request.payload.mode === 'interactive' && !recoveryResume && this.preResumeRecoveryFailures.delete(candidate.sessionId);
      if (quarantine || retriedRecovery) {
        this.onRecoveryReconciled?.(candidate.sessionId);
      }
      return result ?? fail('outcome_unknown', 'attach receipt missing');
    } catch (error) {
      if (interactiveHosted && quarantine && attached && this.store.getRecoveryQuarantine(candidate.sessionId)?.releaseConfirmed === false) {
        this.store.quarantineRecovery(candidate.sessionId, recoveryReleaseUnknown,
          Math.max(quarantine.generation, this.store.connectionGeneration(candidate.sessionId)));
      }
      throw error;
    } finally {
      // Startup recovery owns cleanup through its final authorization and snapshot checks.
      if (resumed && !attached && !recoveryResume) {
        const generation = resumedGeneration ?? observed.connectionGeneration ?? null;
        let releaseConfirmed = false;
        let releaseFailed = false;
        try {
          const receipt = await port.control(ref,'release',{
            expectedControlGeneration: interactiveHosted ? observed.session.control.generation - (adjustment?.control ?? 0) : 0,
            expectedConnectionGeneration: generation === null ? null : generation - (adjustment?.connection ?? 0), assertCurrent() {},
          });
          releaseConfirmed = confirmsRelease(receipt);
        } catch { releaseFailed = true; }
        const recoveryFence = quarantine && this.store.getRecoveryQuarantine(candidate.sessionId);
        if (recoveryFence && generation !== null && generation >= recoveryFence.generation && releaseConfirmed) {
          this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseConfirmed,generation);
        }
        if (releaseFailed || (!releaseConfirmed && (quarantine || stillAuthorized))) {
          if (existing && stillAuthorized && !quarantine) this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseUnknown,generation ?? undefined);
          if (openHostedLink) await port.detachHosted?.(ref).catch(() => {});
          return fail('outcome_unknown','attach failed and subscription release could not be confirmed');
        }
      } else if (quarantine && resumeAttempted && !resumed && !attached && !recoveryResume) {
        const generation = validReadGeneration ?? quarantine.generation;
        if (cleanResumeRejection && quarantine.releaseConfirmed) {
          this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseConfirmed,generation);
        } else if (!cleanResumeRejection) {
          try {
            const receipt = await port.control(ref,'release',{expectedControlGeneration:0,expectedConnectionGeneration:generation,assertCurrent() {}});
            const recoveryFence = this.store.getRecoveryQuarantine(candidate.sessionId);
            if (recoveryFence && generation >= recoveryFence.generation && confirmsRelease(receipt)) {
              this.store.quarantineRecovery(candidate.sessionId,recoveryReleaseConfirmed,generation);
            }
          } catch { /* Preserve original resume error and unknown release state. */ }
        }
      }
      if (openHostedLink && !attached) await port.detachHosted?.(ref).catch(() => {});
    }
  }
  /** The caller revalidates persisted channel authorization for this exact session across native reads. */
  async restoreInteractive(id:string, identity:WriteContext['identity'], stillAuthorized:()=>Promise<boolean>):Promise<void> {
    await this.restoreInteractiveWithOutcome(id, identity, stillAuthorized);
  }
  async restoreInteractiveWithOutcome(id:string, identity:WriteContext['identity'], stillAuthorized:()=>Promise<boolean>, options?: RestoreOptions):Promise<'restored'|'skipped'|'deferred'> {
    return this.serial(id, () => this.restoreInteractiveInSerial(id, identity, stillAuthorized, options));
  }
  private hostedOffset(current: Session, connection: number, control: number, quarantineGeneration = 0): HostedGenerationOffset {
    return {
      connection: Math.max(0, Math.max(this.store.connectionGeneration(current.sessionId),
        this.store.maxHostedSubscriptionEpoch(current.sessionId), quarantineGeneration) + 1 - connection),
      control: Math.max(0, current.control.generation + 1 - control),
    };
  }
  private hostedInputReceipt(port: PlatformPort, ref: Session['native'], command: HostedCommandRecord) {
    if (command.parentOperationId || !['input', 'interrupt'].includes(command.kind)) return;
    const { originInstanceId, operationId } = command;
    const late = port.readHostedLateOperation?.(ref, originInstanceId, operationId);
    const stored = late?.stored ?? port.readHostedReceipt?.(ref, originInstanceId, operationId);
    if (stored?.state === 'terminal' && late?.operationId === operationId &&
        late.instanceId === originInstanceId && late.subscriptionId === command.originSubscriptionId &&
        late.hostKey === command.hostKey && late.kind === command.kind && late.targetTurnId === command.targetTurnId &&
        late.businessDigest === command.businessDigest && late.wireDigest === command.wireDigest &&
        stored.digest === late.wireDigest && ['confirmed', 'rejected', 'reconciled'].includes(late.state) &&
        payloadDigest(stored.receipt) === payloadDigest(late.evidence)) return { operationId, receipt: stored.receipt, verifiedInput: true as const };
  }
  private scanHostedInputDeadlines(replaced?: { sessionId: string; instanceId: string }): void {
    if (this.closed) return;
    const failure = 'hosted input deadline scan failed';
    let hadError = false;
    try {
      this.store.scanExpiredHostedCommands(Date.now(), command => {
        const { native } = this.store.getSession(command.sessionId), port = this.providers.get(native.provider);
        const evidence = port && this.hostedInputReceipt(port, native, command);
        if (evidence) this.store.reconcileHostedReceipt(command.sessionId, command.operationId, evidence.receipt, undefined, true, true);
      }, replaced, ['input', 'interrupt'], () => { hadError = true; });
    } catch { hadError = true; }
    if (hadError) this.observationFailure ??= failure;
    else if (this.observationFailure === failure) this.observationFailure = null;
  }

  private async commitHostedAttachment(current: Session, port: PlatformPort, authorized: () => Promise<boolean>,
    expectedHost?: { instanceId?: string; releaseDir?: string; nativeActive?: boolean }, coldAttachment = false,
    resumedAttachment?: { offset: HostedGenerationOffset | null; recoveryGeneration?: number | undefined;
      releaseOnRevocation?: (() => ReturnType<PlatformPort['control']>) | undefined }): Promise<boolean> {
    const id = current.sessionId;
    this.pendingHostedVerification.add(id);
    this.publishHostedRuntimeEvent({ source: 'disconnect', sessionId: id });
    try {
      if (!port.attachHosted || !port.commitAck) return fail('temporarily_unavailable', 'hosted continuity unavailable');
      const recoveryGeneration = resumedAttachment?.recoveryGeneration;
      const valid = async () => !this.closed && await authorized() && !this.closed &&
        !this.store.isDetached(id) && this.store.getRecoveryQuarantine(id)?.generation === recoveryGeneration &&
        this.store.hasInteractiveIntent(id) && (!this.canDiscover || this.canDiscover(current));
      if (!await valid()) return fail('unauthorized', 'hosted restore authorization changed');
      const prior = this.store.getHostedCursor(id);
      const cursor = !resumedAttachment && prior && expectedHost?.instanceId === prior.instanceId ? prior : null;
      let attachment = await port.attachHosted(current.native, cursor ? { instanceId: cursor.instanceId, seq: cursor.lastSeq } : null);
      let negotiated: boolean;
      let subId: string | undefined;
      let existingEpoch: HostedSubscriptionEpoch | null;
      for (let attempt = 0; ; attempt++) {
        if (expectedHost && (attachment.instanceId !== expectedHost.instanceId || (expectedHost.releaseDir !== undefined && attachment.releaseDir !== expectedHost.releaseDir))) {
          return fail('snapshot_required', 'host identity changed after probe');
        }
        negotiated = attachment.negotiatedCapabilities?.subscription_epoch === true;
        subId = negotiated ? attachment.subscriptionId : undefined;
        existingEpoch = subId === undefined ? null : this.store.findHostedSubscriptionEpoch(id, attachment.instanceId, subId);
        if (existingEpoch && existingEpoch.state !== 'active') return fail('control_conflict', 'hosted subscription already closed');
        if (!negotiated || attachment.mode !== 'replay' || existingEpoch) break;
        if (attempt || !cursor) return fail('snapshot_required', 'hosted subscription changed during replay');
        if (!await valid()) return fail('unauthorized', 'hosted restore authorization changed');
        attachment = await port.attachHosted(current.native, null);
      }
      // A new host whose first native load failed can answer hello before it has any session snapshot.
      const snapshot = attachment.snapshot;
      const { provider, hostId, serviceId, nativeSessionId } = current.native;
      if (expectedHost?.nativeActive === false && attachment.mode === 'snapshot' && snapshot &&
          sameRef(snapshot.ref, [provider, hostId, serviceId, nativeSessionId]) &&
          (snapshot.state.data as HostedLiveSnapshot | undefined)?.session === null) {
        if (!await valid()) return fail('unauthorized', 'hosted restore authorization changed');
        return false;
      }
      const replacingHost = !!prior && prior.instanceId !== attachment.instanceId;
      const offset = resumedAttachment ? resumedAttachment.offset : replacingHost ? null : this.store.getHostedGenerationOffset(id);
      let newOffset = resumedAttachment?.offset ?? undefined;
      let subscription: { id: string; epoch: number } | undefined;
      const raw = snapshot?.state.data as HostedLiveSnapshot | undefined;
      if (negotiated && attachment.mode === 'snapshot') {
        if ((raw?.subscriptionId ?? undefined) !== subId) return fail('snapshot_required', 'hosted subscription mismatch between attach and snapshot');
        if (subId === undefined && raw?.session?.control.input === 'available') {
          return fail('snapshot_required', 'interactive hosted snapshot missing subscription identity');
        }
      }
      if (subId !== undefined) {
        const generation = this.store.connectionGeneration(id);
        const maxEpoch = this.store.maxHostedSubscriptionEpoch(id);
        let epoch = existingEpoch?.epoch ?? generation;
        if (attachment.mode === 'replay') {
          if (epoch !== generation) return fail('snapshot_required', 'hosted replay epoch changed');
        } else {
          if (!raw?.session || typeof raw.connectionGeneration !== 'number' ||
              !Number.isSafeInteger(raw.connectionGeneration) || raw.connectionGeneration < 0 ||
              !Number.isSafeInteger(raw.controlGeneration) || raw.controlGeneration < 0 ||
              !Number.isSafeInteger(raw.session.control.generation) || raw.session.control.generation < 0) {
            return fail('snapshot_required', 'invalid hosted subscription snapshot generations');
          }
          if (existingEpoch) {
            if (epoch < generation) return fail('control_conflict', 'hosted snapshot epoch regressed');
            newOffset = { connection: epoch - raw.connectionGeneration, control: current.control.generation - raw.controlGeneration };
            coldAttachment = false;
          } else if (resumedAttachment) {
            coldAttachment = true;
          } else if (maxEpoch === 0 && !replacingHost && !offset &&
              current.control.input === 'available' && raw.connectionGeneration === generation && generation > 0) {
            epoch = raw.connectionGeneration;
            if (raw.controlGeneration !== current.control.generation) {
              newOffset = { connection: 0, control: current.control.generation - raw.controlGeneration };
            }
          } else {
            epoch = Math.max(maxEpoch + 1, generation + 1, raw.connectionGeneration);
            newOffset = { connection: epoch - raw.connectionGeneration, control: Math.max(0, current.control.generation + 1 - raw.controlGeneration) };
            coldAttachment = true;
          }
          if (existingEpoch && newOffset && (newOffset.connection < 0 ||
              (offset && (newOffset.connection !== offset.connection || newOffset.control > offset.control)))) {
            return fail('control_conflict', 'hosted subscription translator regressed');
          }
        }
        subscription = { id: subId, epoch };
      }
      let projection = hostedProjection(current, attachment, prior, newOffset ?? offset);
      const live = projection.snapshot;
      if (!subscription && expectedHost && !offset && prior?.instanceId !== attachment.instanceId &&
          live?.session && live.connectionGeneration !== null && port.setHostedGenerationOffset &&
          (live.connectionGeneration < this.store.connectionGeneration(id) ||
           ((replacingHost || current.control.input !== 'available') && live.session.control.input === 'available'))) {
        newOffset = this.hostedOffset(current, live.connectionGeneration, live.controlGeneration);
        projection = hostedProjection(current, attachment, prior, newOffset);
        coldAttachment = true;
      } else if (!subscription && live && port.setHostedGenerationOffset && live.connectionGeneration === this.store.connectionGeneration(id) &&
          live.controlGeneration !== current.control.generation) {
        // Keep old callback generations while translating a verified native control change on this connection.
        newOffset = { connection: offset?.connection ?? 0,
          control: (offset?.control ?? 0) + current.control.generation - live.controlGeneration };
        projection = hostedProjection(current, attachment, prior, newOffset);
      }
      if (recoveryGeneration !== undefined && (live?.session?.control.input !== 'available' || !live.session.control.owner)) {
        return fail('control_conflict', 'hosted recovery snapshot is not interactive');
      }
      if (!await valid()) return fail('unauthorized', 'hosted restore authorization changed');
      const accepted: PlatformObservation[] = [];
      const receipts = !replacingHost && !coldAttachment
        ? this.store.unsettledHostedOperationIds(id).flatMap(operationId => {
          const command = this.store.getHostedCommand(operationId);
          if (command) {
            const evidence = command.originInstanceId === attachment.instanceId &&
              command.originSubscriptionId === (subId ?? null) && this.hostedInputReceipt(port, current.native, command);
            return evidence ? [evidence] : [];
          }
          const stored = port.readHostedReceipt?.(current.native, attachment.instanceId, operationId);
          if (stored?.state === 'terminal') return [{ operationId, receipt: stored.receipt }];
          const turnId = !port.readHostedReceipt && port.readHostedInputReceipt?.(current.native, attachment.instanceId, operationId);
          return turnId ? [{ operationId, receipt: { status: 'submitted', nativeReference: turnId } }] : [];
        }) : [];
      const restored = this.store.commitHostedRestore({
        ...projection, sessionId: id, expectedRevision: current.revision, controlGeneration: current.control.generation,
        instanceId: attachment.instanceId, barrierSeq: attachment.barrierSeq, releaseDir: attachment.releaseDir,
        ...(newOffset ? { generationOffset: newOffset } : {}),
        coldAttachment, subscription, recoveryGeneration,
        receipts,
        applyObservation: observation => {
          if (subscription && coldAttachment && observation.type === 'interaction' && observation.responseEvidence) return;
          this.applyObservationInTransaction(observation, accepted, true, recoveryGeneration !== undefined);
        },
      });
      if (!restored.applied) return fail('stale_revision', 'hosted restore state changed');
      if (replacingHost || coldAttachment) this.scanHostedInputDeadlines(replacingHost ? { sessionId: id, instanceId: prior.instanceId } : undefined);
      if (coldAttachment || replacingHost || !existingEpoch) this.syncedSettings.delete(id);
      if (newOffset) port.setHostedGenerationOffset?.(current.native, newOffset);
      else if (replacingHost) port.setHostedGenerationOffset?.(current.native, null);
      try {
        await port.commitAck(current.native, attachment.barrierSeq);
      } catch (error) {
        const code = error instanceof StoreError
          ? error.detail.code
          : typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code : '';
        if (code === 'fenced' || code === 'control_conflict' || code === 'outcome_unknown') {
          return fail('outcome_unknown', 'hosted barrier acknowledgement interrupted');
        }
        throw error;
      }
      if (!await valid()) return fail('unauthorized', 'hosted restore authorization changed');
      if ((subscription || port.hostedInstanceId) && port.hostedInstanceId?.(current.native) !== attachment.instanceId) {
        return fail('temporarily_unavailable', 'hosted session disconnected during barrier acknowledgement');
      }
      if (recoveryGeneration !== undefined) this.store.clearHostedRecoveryQuarantine(id, recoveryGeneration);
      const retirement = this.store.getHostedRetirement(id);
      if (retirement && retirement.instanceId !== attachment.instanceId) {
        this.store.clearHostedRetirement(id, retirement.retireId);
        this.retiredHostedSessions.delete(id);
      }
      this.pendingHostedVerification.delete(id);
      this.preResumeRecoveryFailures.delete(id);
      if (projection.snapshot) this.hostedSnapshotInteractions.set(id, new Set(projection.snapshot.interactions
        .filter(i => i.status === 'awaiting_answer' || i.status === 'answer_pending_delivery').map(i => i.interactionId)));
      if (this.onHostedRuntimeEvent) this.publishHostedRuntimeEvent({
        source: 'hosted_attach', sessionId: id, ref: current.native, instanceId: attachment.instanceId,
        seq: attachment.barrierSeq, ...(projection.snapshot
          ? { activeTurnId: projection.snapshot.activeTurnId }
          : { replayFromSeq: cursor!.lastSeq, replayedEvents: projection.replayedEvents }),
      });
      this.publishObservations(accepted);
      return true;
    } catch (error) {
      if (this.reconcileHostedRetirement(this.store.getSession(id), port)) throw error;
      const retirement = this.store.getHostedRetirement(id);
      const cursor = this.store.getHostedCursor(id);
      if (retirement && cursor && cursor.instanceId !== retirement.instanceId) {
        this.store.clearHostedRetirement(id, retirement.retireId);
        this.retiredHostedSessions.delete(id);
      }
      const release = resumedAttachment?.releaseOnRevocation;
      let released = false;
      if (release) {
        try { released = confirmsRelease(await release()); }
        catch (cause) { this.observationFailure = `hosted release could not be confirmed: ${String(cause)}`; }
        this.markFailedRecovery(id, released);
      }
      await port.detachHosted?.(current.native).catch(() => {});
      this.fenceHostedSession(id);
      if (release && !released) return fail('outcome_unknown', error instanceof Error ? `${recoveryReleaseUnknown}: ${error.message}` : recoveryReleaseUnknown);
      throw error;
    }
  }
  private async restoreInteractiveInSerial(id:string, identity:WriteContext['identity'], stillAuthorized:()=>Promise<boolean>,
    { skipIdleColdRestore = false, restartResumeCandidate = false, canColdRestore }: RestoreOptions = {}):Promise<'restored'|'skipped'|'deferred'> {
    const resumeAttempt: ResumeAttempt = { started: false };
    const skip = () => { this.recoverSkippedHostedSession(id); return 'skipped' as const; };
    try {
      if (this.isHostedRetired(id)) return 'skipped';
      if (!this.store.hasInteractiveIntent(id) || this.store.isDetached(id) || this.store.recoveryQuarantined(id) || !await stillAuthorized()) return skip();
      let current=this.store.getSession(id);
      if (!this.authorize(identity,current,'attachSession') || (this.canDiscover && !this.canDiscover(current))) return skip();
      const port = this.port(current);
      const downgrade = (reason = 'explicit resume required after provider disconnect') => {
        const capabilities=Object.fromEntries(Object.entries(current.capabilities).map(([key,value])=>[key,key==='view' ? value : {status:'temporarily_unavailable',reason}])) as Session['capabilities'];
        const target: Session = {...current,status:'read_only',revision:current.revision+1,capabilities,control:{...current.control,owner:null,input:'unavailable',generation:current.control.generation+1,reason}};
        this.store.updateSession(target,current.revision,current.control.generation);
        current = target;
      };
      if (isHostedContinuity(port) && port.probe && port.attachHosted) {
        const unfinished = this.store.hasColdRestoreWork(id);
        const prior = this.store.getHostedCursor(id);
        this.pendingHostedVerification.add(id);
        this.publishHostedRuntimeEvent({ source: 'disconnect', sessionId: id });
        const probe = await port.probe(current.native);
        if (probe.status !== 'alive' && this.reconcileHostedRetirement(current, port)) return 'skipped';
        if (probe.status === 'alive') {
          const verified = await this.commitHostedAttachment(current, port, async () =>
            await stillAuthorized() && this.authorize(identity, this.store.getSession(id), 'attachSession'), probe);
          current = this.store.getSession(id);
          if (verified && current.control.input === 'available' && current.control.owner) {
            if (!prior || prior.instanceId === probe.instanceId) this.survivedHostedRestore.add(id);
            else this.survivedHostedRestore.delete(id);
            return 'restored';
          }
          await port.detachHosted?.(current.native).catch(() => {});
          this.publishHostedRuntimeEvent({ source: 'disconnect', sessionId: id });
        }
        this.survivedHostedRestore.delete(id);
        if (this.closed || !await stillAuthorized() || !this.authorize(identity, this.store.getSession(id), 'attachSession') ||
            this.store.isDetached(id) || this.store.recoveryQuarantined(id) || (this.canDiscover && !this.canDiscover(current))) return skip();
        const coldRestore = restartResumeCandidate || unfinished || this.store.hasColdRestoreWork(id) ||
          (!skipIdleColdRestore && probe.status !== 'alive') ||
          this.store.unsettledHostedOperationIds(id).some(operationId => {
            const command = this.store.getHostedCommand(operationId);
            const instanceId = command?.originInstanceId ?? probe.instanceId ?? prior?.instanceId;
            return !!instanceId && (
              !!port.readHostedReceipt?.(current.native, instanceId, operationId) ||
              (!!command && !!port.readHostedLateOperation?.(current.native, instanceId, operationId)) ||
              (!port.readHostedReceipt && !!port.readHostedInputReceipt?.(current.native, instanceId, operationId))
            );
          });
        if (coldRestore && canColdRestore && !canColdRestore()) {
          this.pendingHostedVerification.add(id);
          return 'deferred';
        }
        this.store.abandonHostedSession(id);
        this.publishHostedRuntimeEvent({ source: 'reset', sessionId: id });
        this.store.recoverAbandonedInFlightForSession(id, Infinity);
        port.setHostedGenerationOffset?.(current.native, null);
        this.pendingHostedVerification.delete(id);
        if (!coldRestore) {
          if (current.control.input === 'available') downgrade('session awaits on-demand attach after host restart');
          this.preResumeRecoveryFailures.delete(id);
          return 'skipped';
        }
        if (current.control.input === 'available') downgrade();
      } else if (canColdRestore && !canColdRestore()) return 'deferred';
      const before=await port.read(current.native);
      if (payloadDigest(before.session.native)!==payloadDigest(current.native) || before.session.project!==current.project || !await stillAuthorized()) return fail('unauthorized','restore authorization changed');
      if (current.control.input === 'available' && (before.session.control.input !== 'available' ||
          (before.connectionGeneration !== undefined && before.connectionGeneration !== this.store.connectionGeneration(id)))) downgrade();
      const target = current;
      const token=randomUUID();
      await this.attachSessionInSerial({context:{operationId:`restore:${token}`,idempotencyKey:`restore:${token}`,targetId:id,expectedRevision:target.revision,controlGeneration:target.control.generation,identity},payload:{...target.native,mode:'interactive'}},{allowQuarantineRecovery:false,stillAuthorized},resumeAttempt);
      if (!await stillAuthorized()) return fail('unauthorized','restore authorization changed');
      // Re-read trusted provider output after the new generation is established.
      const restored=this.store.getSession(id), generation=this.store.connectionGeneration(id);
      const snapshot=await this.port(restored).read(restored.native);
      if (payloadDigest(snapshot.session.native)!==payloadDigest(restored.native) || snapshot.session.project!==current.project || snapshot.connectionGeneration!==generation || this.store.connectionGeneration(id)!==generation || !await stillAuthorized()) return fail('unauthorized','restore metadata changed');
      this.store.applyHistoryRefresh(restored, generation, snapshot, { purpose: 'recovery_reread' });
      this.preResumeRecoveryFailures.delete(id);
      return 'restored';
    } catch(error) {
      if (this.isHostedRetired(id)) return 'skipped';
      if (resumeAttempt.started && !this.store.recoveryQuarantined(id)) {
        this.preResumeRecoveryFailures.delete(id);
        const current=this.store.getSession(id), connection=this.store.connectionGeneration(id);
        const releaseGeneration = resumeAttempt.generation ?? connection;
        // Fence observations before awaiting the release: native events have no trusted generation tag.
        this.store.quarantineRecovery(id,'recovery verification failed; release pending',Math.max(connection,releaseGeneration));
        let releaseConfirmed=false;
        try {
          const receipt=await this.port(current).control(current.native,'release',{expectedControlGeneration:current.control.generation,expectedConnectionGeneration:releaseGeneration,assertCurrent:()=>{const now=this.store.getSession(id); if(!this.store.recoveryQuarantined(id) || now.control.generation!==current.control.generation || this.store.connectionGeneration(id)!==connection) return fail('control_conflict','recovery release generation changed');}});
          releaseConfirmed=releaseGeneration >= connection && confirmsRelease(receipt);
        } catch { /* The release might have reached the provider: preserve unknown. */ }
        this.markFailedRecovery(id, releaseConfirmed);
        this.observationFailure = releaseConfirmed ? 'restart recovery failed; subscription released; reconciliation required' : 'restart recovery failed; subscription release outcome unknown';
        if (!releaseConfirmed) return fail('outcome_unknown', error instanceof Error ? `${recoveryReleaseUnknown}: ${error.message}` : recoveryReleaseUnknown);
      } else if (this.pendingHostedVerification.has(id)) {
        if (error instanceof StoreError && error.detail.code === 'unauthorized') this.recoverSkippedHostedSession(id);
        this.preResumeRecoveryFailures.add(id);
      } else this.preResumeRecoveryFailures.add(id);
      throw error;
    }
  }

  private markFailedRecovery(id: string, released: boolean): void {
    const reason = released ? recoveryReleaseConfirmed : recoveryReleaseUnknown;
    if (!released || this.store.recoveryQuarantined(id)) this.store.quarantineRecovery(id, reason);
    const current = this.store.getSession(id);
    if (current.control.input !== 'available') return;
    const capabilities = Object.fromEntries(Object.entries(current.capabilities).map(([key, value]) => [key, key === 'view' ? value : { status: 'temporarily_unavailable', reason }])) as Session['capabilities'];
    this.store.updateSession({ ...current, status: 'read_only', revision: current.revision + 1, capabilities,
      control: { ...current.control, owner: null, input: 'unavailable', generation: current.control.generation + 1, reason } },
    current.revision, current.control.generation);
  }

  async cancelQueuedInput(request: {context: WriteContext; payload:{inputId:string}}) { this.check(request.context,'cancelQueuedInput'); return this.store.cancelQueuedInput(request.context,request.payload.inputId); }
  async requestControl({ context, payload }: {context:WriteContext; payload:{owner:string; strategy:'wait'|'interrupt'}}) {
    const action = 'requestControl';
    const session = this.check(context, action, true);
    if (payload.strategy !== 'wait' || session.capabilities.handoff.status !== 'available') return fail('unsupported');
    const prior = this.store.findIdempotent(context, action, payload);
    if (prior) return prior;
    if (!this.isHostedRetired(session.sessionId)) return this.store.registerOperation(context, action, payload);
    const current = await this.wakeHostedSession(session, context, action);
    return this.store.recordWokenControl(context, payload, current);
  }
  async releaseControl(request: {context:WriteContext; payload:{owner:string}}) { const s = this.check(request.context,'releaseControl'); if (s.control.owner !== request.payload.owner) return fail('control_conflict'); if (s.capabilities.handoff.status !== 'available') return fail('unsupported'); return this.store.registerOperation(request.context,'releaseControl',request.payload); }
  async submitInput(request: SubmitInput): Promise<Operation> {
    const valid = validateSubmitInput(request); if (!valid.ok) throw new StoreError(valid.error);
    let s = this.check(request.context, 'submitInput', true);
    if(request.mode==='steer' && s.native.provider!=='codex')return fail('unsupported','steer is available only for Codex');
    if (!this.inputScopeCurrent(request,s.sessionId)) return fail('control_conflict','binding changed');
    const prior = this.store.findIdempotent(request.context, 'submitInput', request); if (prior) return prior;
    for (const block of request.blocks) if (block.type === 'artifact' && !this.store.stagedArtifact(s.sessionId,block.artifactId,block.contentVersion)) return fail('invalid_request','artifact is not staged for this session');
    let execution = request.context;
    if (this.isHostedRetired(s.sessionId)) {
      if (request.mode === 'steer') return fail('interaction_expired', 'hosted subscription retired');
      s = await this.wakeHostedSession(s, request.context, 'submitInput', request.channelScope);
      execution = { ...execution, expectedRevision: s.revision, controlGeneration: s.control.generation };
    }
    const capability = request.mode === 'new' ? 'send' : request.mode;
    if (this.present(s).capabilities[capability].status !== 'available') return fail('unsupported', `${capability} unavailable`);
    if (s.control.input !== 'available') return fail('control_conflict');
    if(request.mode==='steer') return this.store.registerSteer(request);
    return this.store.registerOperation(request.context, 'submitInput', request, execution);
  }
  private async wakeHostedSession(session: Session, context: WriteContext, action: string,
    scope = context.channelScope): Promise<Session> {
    const id = session.sessionId;
    let flight = this.hostedWakes.get(id);
    // While ACK is pending, both the cold view and the committed snapshot may be visible.
    const admission = flight?.source.revision === context.expectedRevision ? flight.source : session;
    if (admission.revision !== context.expectedRevision) return fail('stale_revision');
    if (admission.control.generation !== context.controlGeneration) return fail('control_conflict');
    const authorized = () => {
      const current = this.store.getSession(id);
      return !this.closed && !this.dispatchStopped && !this.store.isDetached(id) && !this.store.recoveryQuarantined(id) &&
        !this.unavailableProviders.has(current.native.provider) && (action === 'requestControl' || this.store.hasInteractiveIntent(id)) &&
        this.authorize(context.identity, current, action) && this.channelScopeCurrent(scope, id);
    };
    if (!authorized()) return fail('unauthorized', 'wake authorization changed');
    if (!flight) {
      const ready = this.serial(id, async () => {
        if (!authorized()) return fail('unauthorized', 'wake authorization changed');
        const current = this.store.getSession(id);
        if (this.isHostedRetired(id)) {
          const token = `wake:${randomUUID()}`;
          await this.attachSessionInSerial({
            context: { ...context, operationId: token, idempotencyKey: token,
              expectedRevision: current.revision, controlGeneration: current.control.generation },
            payload: { ...current.native, mode: 'interactive' },
          }, { allowQuarantineRecovery: false, stillAuthorized: authorized });
        }
        return this.store.getSession(id).control.generation;
      }).finally(() => this.hostedWakes.delete(id));
      flight = { source: session, ready };
      this.hostedWakes.set(id, flight);
    }
    const generation = await flight.ready;
    const current = this.check(context, action);
    if (!authorized()) return fail('unauthorized', 'wake authorization changed');
    if (this.isHostedRetired(id) || current.control.generation !== generation) return fail('control_conflict', 'woken subscription changed');
    return current;
  }
  async resumeFirstPrompt(id: string, authorized: boolean): Promise<Operation | null> {
    const op = this.store.getOperation(id);
    const out = this.store.getOutbox(id);
    const input = out.payload as SubmitInput;
    if (!id.startsWith('new-session-first:') || out.kind !== 'submitInput' || input.mode !== 'new' || !input.channelScope) return null;
    if (out.state !== 'suspended' && out.state !== 'pending') return op;
    if (!authorized || !this.inputScopeCurrent(input,op.targetId)) {
      return this.store.reconcileOperation(id,'failed',contractError('control_conflict','binding changed'));
    }
    if (out.state === 'pending') return op;
    const session = this.store.getSession(op.targetId);
    if (this.store.isDetached(session.sessionId) || !this.authorize(out.context.identity,session,'submitInput')) {
      return this.store.reconcileOperation(id,'failed',contractError('unauthorized'));
    }
    if (this.closed || this.dispatchStopped || this.pendingHostedVerification.has(session.sessionId) ||
        this.unavailableProviders.has(session.native.provider) || this.store.recoveryQuarantined(session.sessionId) ||
        session.status === 'read_only' || session.control.input !== 'available') return null;
    return this.store.rebindFirstPrompt(id,session) ? op : null;
  }
  async captureSteer(identity:{source:string;subject:string},sessionId:string) {
    const session=this.store.getSession(sessionId);
    if (this.pendingHostedVerification.has(sessionId)) return fail('temporarily_unavailable', 'hosted continuity verification pending');
    if(this.closed || !this.authorize(identity,session,'submitInput') || this.unavailableProviders.has(session.native.provider) || this.store.isDetached(sessionId) || this.store.recoveryQuarantined(sessionId))return fail('unauthorized');
    if (session.native.provider === 'codex' && !this.store.isBusinessEpochCurrent(sessionId, this.store.activeBusinessEpoch(sessionId))) {
      return fail('control_conflict', 'hosted subscription is closed');
    }
    if(session.native.provider!=='codex' || session.control.input!=='available' || this.present(session).capabilities.steer.status!=='available')return fail('unsupported','steer unavailable');
    const turns=this.store.listTurns(sessionId).filter(t=>t.status==='running');
    if(turns.length!==1)return fail('busy','one running turn is required');
    return {turnId:turns[0]!.turnId,connectionGeneration:this.store.activeBusinessEpoch(sessionId),controlGeneration:session.control.generation};
  }
  async resolveInteraction(request: ResolveInteraction) {
    this.check(request.context, 'resolveInteraction', true);
    if (this.isHostedRetired(request.context.targetId)) return fail('interaction_expired', 'hosted subscription retired');
    return this.store.resolveInteraction(request);
  }
  async inspectTurnResidual(sessionId:string,turnId:string) {const s=this.store.getSession(sessionId);const turn=this.store.listTurns(sessionId).find(t=>t.turnId===turnId);if(!turn || turn.status!=='interrupted') return {status:'unknown' as const,count:null,observedAt:null,complete:false,reason:'轮次尚未确认中断'};const port=this.port(s);if(!port.inspectTurnResidual) return {status:'unknown' as const,count:null,observedAt:null,complete:false,reason:'此provider未提供可信残留查询'};try {const result=await port.inspectTurnResidual(s.native,turnId); if(!['running','none','unknown'].includes(result.status) || typeof result.complete!=='boolean' || (result.count!==null && (!Number.isSafeInteger(result.count) || result.count<0)) || (result.observedAt!==null && !Number.isFinite(Date.parse(result.observedAt)))) throw Error('invalid residual result'); if(result.status==='unknown' || result.count===null || !result.observedAt) return {status:'unknown' as const,count:null,observedAt:null,complete:false,reason:'查询失败或连接归属不完整'}; if(!result.complete) return result.status==='running' && result.count>0 ? {...result,reason:'至少有已登记任务仍在运行；查询不完整，其他外部作业或后代未确认'} : {status:'unknown' as const,count:null,observedAt:null,complete:false,reason:'查询失败或连接归属不完整'}; if((result.status==='none' && result.count!==0) || (result.status==='running' && result.count===0)) throw Error('invalid residual count');return {...result,reason:result.status==='running'?'目标轮次已登记任务仍在运行；未知外部作业或后代未确认':'未发现目标轮次已登记残留；未知外部作业或后代未确认'};} catch {return {status:'unknown' as const,count:null,observedAt:null,complete:false,reason:'残留查询不可用'};} }
  private checkStopScope(context: WriteContext): Session {
    const valid = validateWriteContext(context);
    if (!valid.ok) throw new StoreError(valid.error);
    const session = this.check(context,'interruptTurn');
    if (!this.channelScopeCurrent(context.channelScope,session.sessionId)) return fail('control_conflict','binding changed');
    return session;
  }
  async interruptTurn(request: { context: WriteContext; payload: { turnId: string } }) {
    const session = this.checkStopScope(request.context);
    if (session.capabilities.interrupt.status !== 'available') return fail('unsupported');
    return this.store.registerOperation(request.context,'interruptTurn',request.payload);
  }
  async captureQueuedInterrupt(sessionId: string, inputId: string, scope: NonNullable<WriteContext['channelScope']>) {
    const session = this.store.getSession(sessionId);
    if (this.closed || this.hostedWritesFenced(session,'interruptTurn') || this.store.isDetached(sessionId) ||
        this.store.recoveryQuarantined(sessionId) || this.present(session).capabilities.interrupt.status !== 'available' ||
        !this.authorize({source:scope.ownerSource,subject:scope.ownerSubject},session,'interruptTurn') ||
        !this.channelScopeCurrent(scope,sessionId)) return null;
    return this.store.queuedInterruptTarget(sessionId,inputId,scope);
  }
  async interruptQueuedTurn({context, payload}: WriteRequest<QueuedInterruptTarget>) {
    const id = `queue-interrupt:${payloadDigest([context.targetId,payload.turnId,payload.inputId])}`;
    // Turn, queue ownership and generations fence the action across session revisions.
    const intent = {...context,operationId:id,idempotencyKey:id,expectedRevision:0};
    return this.serial(intent.targetId,async () => this.store.registerQueuedInterrupt(intent,payload,() => {
      const session = this.checkStopScope(intent);
      if (this.store.isDetached(session.sessionId)) return fail('control_conflict');
      if (this.present(session).capabilities.interrupt.status !== 'available') return fail('unsupported');
    }));
  }
  async stopOrCancelQueued(context: WriteContext, assertCurrent?: () => Promise<void>) {
    this.checkStopScope(context);
    const authorize = (action: 'interruptTurn' | 'cancelQueuedInput') => {
      const session = this.check(context,action);
      if (action === 'interruptTurn' && session.capabilities.interrupt.status !== 'available') return fail('unsupported');
    };
    const replay = this.store.findStopOrCancelQueued(context,authorize);
    if (replay) return replay;
    // Drain any native dispatch and its turn observations before selecting the stop target.
    let tail: Promise<unknown> | undefined;
    do {
      while ((tail = this.tails.get(context.targetId))) await tail.catch(() => undefined);
      if (assertCurrent) await assertCurrent();
    } while (this.tails.has(context.targetId));
    this.checkStopScope(context);
    const settled = this.store.findStopOrCancelQueued(context,authorize);
    if (settled) return settled;
    const owner = randomUUID();
    const lease = this.store.acquireDispatchLease(context.targetId,owner,Date.now(),30000);
    if (lease === null) return fail('busy','another dispatcher owns this session');
    try {
      return this.store.stopOrCancelQueued(context,authorize);
    } finally {
      this.store.releaseDispatchLease(context.targetId,owner,lease);
    }
  }
  async setNotificationSubscription(request: { context: WriteContext; payload: { enabled: boolean; eventTypes: string[] } }) { this.check(request.context, 'setNotificationSubscription'); if (typeof request.payload.enabled !== 'boolean' || !Array.isArray(request.payload.eventTypes) || !request.payload.eventTypes.every(x => typeof x === 'string' && !!x)) return fail('invalid_request'); return this.store.setNotificationPreference(request.context, request.payload); }
  async detachSession(request: {context:WriteContext; payload:Record<string,never>}): Promise<Operation> { const s = this.check(request.context,'detachSession'); if (!this.mayDetach(s)) return fail('busy','other bindings not confirmed absent'); return this.store.detachTracking(request.context); }
  async stageInputArtifact(request: {context:WriteContext; payload:{name:string; mediaType:string; size:number; contentDigest:string; content:Uint8Array}}): Promise<Operation> { this.check(request.context,'stageInputArtifact'); return this.store.stageArtifact(request.context,request.payload); }
  async updateSessionSettings({ context, payload }: {context:WriteContext; payload:{model:string|null; preferences:Record<string,string>}}): Promise<Operation> {
    const session = this.check(context, 'updateSessionSettings', true);
    if (session.capabilities.config.status !== 'available') return fail('unsupported');
    return this.registerHostedWrite(session, context, 'updateSessionSettings', payload);
  }
  async archiveSession({ context, payload }: {context:WriteContext; payload:{archived:boolean}}): Promise<Operation> {
    const session = this.check(context, 'archiveSession', true);
    if (!this.port(session).archive) return fail('unsupported');
    return this.registerHostedWrite(session, context, 'archiveSession', payload);
  }
  private async registerHostedWrite(session: Session, context: WriteContext, action: string, payload: unknown): Promise<Operation> {
    const prior = this.store.findIdempotent(context, action, payload);
    if (prior) return prior;
    if (!this.isHostedRetired(session.sessionId)) return this.store.registerOperation(context, action, payload);
    const current = await this.wakeHostedSession(session, context, action);
    return this.store.registerOperation(context, action, payload, { ...context,
      expectedRevision: current.revision, controlGeneration: current.control.generation });
  }
  async listProjectFiles(sessionId:string,directory:string,showHidden:boolean) { const s=this.store.getSession(sessionId), p=this.port(s); if(!p.listProjectFiles) return fail('unsupported'); return p.listProjectFiles(s.native,directory,showHidden); }
  async selectProjectFiles(sessionId:string,args:string) { const s=this.store.getSession(sessionId), p=this.port(s); if(!p.selectProjectFiles) return fail('unsupported'); return (await p.selectProjectFiles(s.native,args)).map(a=>({...a,sessionId})); }
  async findRegisteredReplyFiles(id: string, blocks: readonly import('./contracts.js').ContentBlock[]) {
    try {
      const session = this.store.getSession(id);
      if (this.unavailableProviders.has(session.native.provider)) return [];
      const files = this.port(session).findRegisteredReplyFiles?.(session.native, blocks) ?? [];
      return files.map(file => ({ ...file, sessionId: id }));
    } catch { return []; }
  }
  async listArtifacts(sessionId: string, query: ListQuery) { const s = this.store.getSession(sessionId); return page([...this.store.stagedArtifacts(sessionId),...(await this.port(s).listArtifacts(s.native)).map(a=>({...a,sessionId}))],query); }
  async readArtifact(sessionId: string, artifactId: string, contentVersion: string) { const s = this.store.getSession(sessionId); return this.store.stagedArtifact(sessionId,artifactId,contentVersion) ?? await this.port(s).readArtifact(s.native,artifactId,contentVersion); }
  async getConfirmedSettings(sessionId: string) { return this.store.confirmedSettings(sessionId); }
  async getContextUsage(sessionId: string) {
    try {
      const s = this.store.getSession(sessionId);
      if (this.unavailableProviders.has(s.native.provider)) return null;
      return await this.port(s).getContextUsage?.(s.native) ?? null;
    } catch {
      return null;
    }
  }
  async listModels(sessionId: string, query: ListQuery) { const s = this.store.getSession(sessionId); return page(await this.port(s).listModels(s.native),query); }
  async health():ReturnType<UnifiedService['health']> {
    const reason = this.observationFailure ?? (this.store.recoveryQuarantineCount() ? 'reconnect and explicitly attach quarantined sessions' :
      this.preResumeRecoveryFailures.size ? 'restart recovery failed; inspect session before retry' : null);
    return [{component:'core',status:reason ? 'degraded' : 'healthy',reason,backlog:this.store.pendingOutbox().length,lastDeliveryAt:null,updatedAt:new Date().toISOString()}];
  }
  /** Dispatch one persisted item; unknown/in-flight work is never automatically resent. */
  async dispatch(id: string): Promise<Operation> {
    if (this.closed || this.dispatchStopped) return this.store.getOperation(id);
    const pending = this.store.getOutbox(id);
    if (pending.state !== 'pending') return this.store.getOperation(id);
    if (pending.kind !== 'createSession' && (this.isHostedRetired(pending.context.targetId) ||
        this.hostedWritesFenced(this.store.getSession(pending.context.targetId), pending.kind))) return this.store.getOperation(id);
    if (pending.kind === 'resolveInteraction') return this.dispatchResponse(id, pending, pending.payload as ResolveInteraction);
    return this.serial(pending.context.targetId, async () => {
      if (this.closed || this.dispatchStopped || (pending.kind !== 'createSession' &&
          (this.isHostedRetired(pending.context.targetId) || this.hostedWritesFenced(this.store.getSession(pending.context.targetId), pending.kind)))) return this.store.getOperation(id);
      const owner = randomUUID(); const generation = this.store.acquireDispatchLease(pending.context.targetId, owner, Date.now(), 30000); if (generation === null) return fail('busy', 'another dispatcher owns this session');
      try {
      if (pending.kind === 'createSession') {
        const data = pending.payload as {provider: Provider; project: string; model: string | null}; if(this.unavailableProviders.has(data.provider)) return fail('temporarily_unavailable','provider unavailable');
        if (!this.store.claimCreate(id)) return this.store.getOperation(id);
        try {
          const port = this.providers.get(data.provider); if (!port) throw contractError('temporarily_unavailable');
          const ack = await port.create(data.project,data.model,id);
          if (ack.nativeReference) {
            if (ack.createdSession) {
              const created = ack.createdSession;
              if (created.native.provider !== data.provider || created.native.nativeSessionId !== ack.nativeReference || !created.native.hostId || !created.native.serviceId || !Number.isSafeInteger(ack.connectionGeneration) || ack.connectionGeneration! < 0) throw contractError('outcome_unknown');
              const session = {...created,sessionId:sessionIdFor(created.native)};
              const result = this.store.completeCreate(id,session,ack.connectionGeneration);
              if (isHostedContinuity(port)) {
                await this.serial(session.sessionId, async () => this.commitHostedAttachment(session, port,
                  async () => this.authorizeBootstrap(pending.context.identity, data.provider))).catch(() => {
                  this.observationFailure = 'hosted create needs continuity verification';
                });
              }
              return result;
            }
            let cursor: string | null = null; const seen = new Set<string>(); const matches: Session[] = [];
            do { const result = await port.list(cursor,100); matches.push(...result.items.filter(s => s.native.provider === data.provider && s.native.nativeSessionId === ack.nativeReference)); cursor = result.nextCursor; if (cursor !== null) { if (seen.has(cursor) || seen.size >= 1000) throw contractError('outcome_unknown'); seen.add(cursor); } } while (cursor !== null);
            if (matches.length === 1 && (matches[0]!.control.input !== 'available' || (Number.isSafeInteger(ack.connectionGeneration) && ack.connectionGeneration! >= 0))) return this.store.completeCreate(id,{...matches[0]!,sessionId:sessionIdFor(matches[0]!.native)},ack.connectionGeneration ?? 0);
          }
        } catch { /* Result cannot safely be distinguished from a lost receipt. */ }
        return this.store.markDeliveryUnknown(id);
      }
      const out = this.store.getOutbox(id);
      if (out.state !== 'pending') return this.store.getOperation(id);
      const session = this.check(out.context, out.kind);
      if ((out.kind === 'submitInput' && !this.inputScopeCurrent(out.payload as SubmitInput,session.sessionId)) ||
          !this.channelScopeCurrent(out.context.channelScope,session.sessionId)) return this.store.reconcileOperation(id,'failed',contractError('control_conflict','binding changed'));
      const earlier = out.kind === 'submitInput' ? this.store.pendingOutbox(session.sessionId, 'submitInput')[0] : id;
      if (earlier !== id) return fail('busy', 'earlier input awaits dispatch');
      if (out.kind === 'submitInput') { const barrier=this.store.settingsBarrier(session.sessionId); if(barrier) return fail(barrier === 'unknown' ? 'outcome_unknown' : 'busy','settings must be reconciled before input'); }
      if (out.kind === 'submitInput' && (out.payload as SubmitInput).mode === 'queue' && (!['idle','failed','interrupted'].includes(session.status) || this.store.listTurns(session.sessionId).some(t=>t.status==='running'||t.status==='queued') || this.store.hasOpenInteraction(session.sessionId) || this.store.hasUnsettledInput(session.sessionId,id))) return this.store.getOperation(id);
      const steer = out.kind === 'submitInput' && (out.payload as SubmitInput).mode === 'steer' ? out.payload as SubmitInput : null;
      const steerTargetCurrent = (input: SubmitInput) => {
        const turns = this.store.listTurns(session.sessionId).filter(turn => turn.status === 'running');
        return turns.length === 1 && turns[0]?.turnId === input.requiredTurnId &&
          this.store.isBusinessEpochCurrent(session.sessionId, input.expectedConnectionGeneration);
      };
      if (steer && !steerTargetCurrent(steer)) {
        return this.store.reconcileOperation(id, 'failed', contractError('interaction_expired', 'captured turn or epoch changed'));
      }
      const interrupt = out.kind === 'interruptTurn' ? out.payload as { turnId: string; inputId?: never } | QueuedInterruptTarget : null;
      const interruptTargetCurrent = () => interrupt && (interrupt.inputId !== undefined
        ? this.store.isQueuedInterruptCurrent(out.context,interrupt)
        : this.store.listTurns(session.sessionId).some(t => t.turnId === interrupt.turnId && t.status === 'running'));
      const interruptTargetChanged = interrupt?.inputId === undefined ? 'turn is no longer running' : 'queued input or captured turn changed';
      if (interrupt && !interruptTargetCurrent()) return this.store.reconcileOperation(id,'failed',contractError('busy',interruptTargetChanged));
      const queuedBatch = out.kind === 'submitInput' && (out.payload as SubmitInput).mode === 'queue'
        ? this.store.claimQueuedTextBatch(id)
        : { claimed: this.store.claimOutbox(id), mergedIds: [] as string[], mergedText: undefined as string | undefined };
      if (!queuedBatch.claimed) return this.store.getOperation(id);
      const batchIds = [id, ...queuedBatch.mergedIds];
      const markBatchUnknown = (): Operation =>
        this.store.finishInputBatch(id, queuedBatch.mergedIds, null, false, 'waiting_late_result', null);
      const failBatch = (detail: ContractError): Operation =>
        this.store.finishInputBatch(id, queuedBatch.mergedIds, null, false, 'rejected', detail);
      let guarded = false;
      const guard: DispatchGuard = {
        operationId: id, expectedControlGeneration: out.context.controlGeneration, expectedConnectionGeneration: out.connectionGeneration,
        assertCurrent: () => {
          if(this.closed) return fail('control_conflict','core closed');
          this.store.assertDispatchLease(session.sessionId, owner, generation);
          const current = this.store.getSession(session.sessionId);
          if (!this.authorize(out.context.identity,current,out.kind) || this.store.isDetached(session.sessionId) || this.store.recoveryQuarantined(session.sessionId)) return fail('unauthorized');
          if (steer && !steerTargetCurrent(steer)) return fail('interaction_expired', 'captured turn or epoch changed');
          if (current.control.generation !== out.context.controlGeneration || (out.kind !== 'requestControl' && current.control.input !== 'available')) return fail('control_conflict');
          if (!steer && this.store.connectionGeneration(session.sessionId) !== out.connectionGeneration) return fail('interaction_expired');
          if ((out.kind === 'submitInput' && !this.inputScopeCurrent(out.payload as SubmitInput,session.sessionId)) ||
              !this.channelScopeCurrent(out.context.channelScope,session.sessionId)) return fail('control_conflict','binding changed');
          if (out.kind === 'submitInput' && (out.payload as SubmitInput).mode === 'queue' && (!['idle','failed','interrupted'].includes(current.status) || this.store.listTurns(session.sessionId).some(t=>t.status==='running'||t.status==='queued') || this.store.hasOpenInteraction(session.sessionId) || this.store.hasUnsettledInput(session.sessionId,batchIds))) return fail('busy','session no longer ready for queued input');
          if (interrupt && !interruptTargetCurrent()) return fail('busy',interruptTargetChanged);
          guarded = true;
        },
      };
      try {
        const epoch = this.store.activeBusinessEpoch(session.sessionId);
        const port = this.port(session); let receipt: PlatformAcknowledgement | undefined;
        if (isHostedContinuity(port) && (interrupt || out.kind === 'submitInput')) guard.recordHostedInput = origin => {
          const fenced = guarded;
          guarded = false;
          const active = this.store.getActiveHostedSubscriptionEpoch(session.sessionId);
          if ((active || origin.originSubscriptionId !== null) && (active?.hostInstanceId !== origin.originInstanceId ||
              active.subscriptionId !== origin.originSubscriptionId || active.epoch !== out.connectionGeneration)) return fail('control_conflict', 'hosted command origin changed');
          if (interrupt && origin.targetTurnId !== interrupt.turnId) return fail('invalid_request', 'hosted interrupt target changed');
          const input = interrupt ? null : out.payload as SubmitInput;
          this.store.registerHostedInputBatch({ ...origin, operationId: id, kind: interrupt ? 'interrupt' : 'input', sessionId: session.sessionId,
            scope: (interrupt ? out.context.channelScope : input?.channelScope) ?? null, originEpoch: out.connectionGeneration,
            targetTurnId: interrupt?.turnId ?? input?.requiredTurnId ?? null }, batchIds);
          guarded = fenced;
        };
        if (out.kind === 'submitInput') {
          const input = out.payload as SubmitInput;
          const setting = input.mode === 'steer' ? null : this.store.confirmedSettings(session.sessionId);
          if (setting && !this.settingsSyncMatches(session.sessionId, epoch, setting)) {
            const restored = await port.updateSettings(session.native, { model: setting.model, preferences: setting.preferences },
              isHostedContinuity(port) ? { ...guard, operationId: `${id}:restore-settings` } : guard);
            if (restored.settingsApplied !== true) return markBatchUnknown();
            this.markSettingsSynced(session.sessionId, epoch, setting);
            // Reset guard so port.input() is fenced independently from the preceding settings sync.
            guarded = false;
          }
          const blocks: PlatformInputBlock[] = queuedBatch.mergedText !== undefined
            ? [{ type: 'text', text: queuedBatch.mergedText }]
            : input.blocks.map(block => { if (block.type === 'text') return block; const artifact = this.store.stagedArtifacts(session.sessionId).find(a => a.artifactId === block.artifactId && a.contentVersion === block.contentVersion); const content = this.store.stagedArtifact(session.sessionId,block.artifactId,block.contentVersion); if (!artifact || !content) return fail('invalid_request','staged artifact missing'); return {...block,name:artifact.name,mediaType:artifact.mediaType,content}; });
          const inputGuard = queuedBatch.mergedIds.length ? { ...guard, mergedOperationIds: queuedBatch.mergedIds } : guard;
          receipt = await port.input(session.native, input.mode === 'queue' ? 'new' : input.mode, blocks, inputGuard, input.requiredTurnId);
        }
        else if (out.kind === 'archiveSession') { if (!port.archive) return this.store.reconcileOperation(id,'failed',contractError('unsupported')); await port.archive(session.native,(out.payload as {archived:boolean}).archived,guard); }
        else if (out.kind === 'updateSessionSettings') {
          const settings = out.payload as { model: string | null; preferences: Record<string, string> };
          const receipt = await port.updateSettings(session.native, settings, guard);
          if (guarded && receipt.settingsApplied === true && this.store.getOutbox(id).state === 'in_flight') {
            const op = this.store.confirmSettings(id, settings);
            const confirmed = this.store.confirmedSettings(session.sessionId);
            if (confirmed) this.markSettingsSynced(session.sessionId, epoch, confirmed);
            return op;
          }
        }
        else if (out.kind === 'requestControl' || out.kind === 'releaseControl') {
          return await this.dispatchControl(port,session,out.kind === 'requestControl',guard,() => guarded,id);
        }
        else if (interrupt) receipt = await port.interrupt(session.native, interrupt.turnId, guard);
        else return this.store.reconcileOperation(id, 'failed', contractError('unsupported'));
        // A provider that omits its mandatory fence cannot establish a reliable acknowledgement.
        if (!guarded && this.store.getOutbox(id).state === 'in_flight') return markBatchUnknown();
        // An observation or control change can invalidate an in-flight submission.
        if (this.store.getOutbox(id).state !== 'in_flight' && this.store.getHostedCommand(id)?.state !== 'unknown_escalated') return this.store.getOperation(id);
        const turnId = receipt?.nativeReference ?? null;
        if (interrupt) {
          if (receipt?.status !== 'submitted' || turnId !== interrupt.turnId) return markBatchUnknown();
          this.store.reconcileHostedReceipt(session.sessionId, id, receipt, undefined, true);
          return this.store.getOperation(id);
        }
        if (steer && turnId !== steer.requiredTurnId) return markBatchUnknown();
        if (out.kind === 'submitInput' && this.store.getHostedCommand(id) &&
            (receipt?.status !== 'submitted' || typeof turnId !== 'string' || !turnId ||
             payloadDigest(receipt.mergedOperationIds ?? []) !== payloadDigest(queuedBatch.mergedIds))) return markBatchUnknown();
        return this.store.finishInputBatch(id, queuedBatch.mergedIds, turnId, !!steer, 'confirmed', receipt ?? null);
      } catch (error) {
        // Terminal evidence may already have settled the interruption.
        if (interrupt) {
          if (this.store.getOutbox(id).state === 'done') return this.store.getOperation(id);
          if (isProviderRejection(error)) return failBatch(contractError(error.code, error.message));
          const rejected = responsePrewriteError(error);
          if (rejected && ((!guarded && rejected.code !== 'outcome_unknown') ||
              (!this.store.getHostedCommand(id) && ['stale_revision', 'unsupported', 'invalid_request', 'busy'].includes(rejected.code)))) return failBatch(rejected);
          return markBatchUnknown();
        }
        if (!guarded && (out.kind === 'requestControl' || out.kind === 'releaseControl')) {
          const rejected = responsePrewriteError(error);
          if (rejected) return this.store.reconcileOperation(id,'failed',rejected);
        }
        const input = out.kind === 'submitInput' ? out.payload as SubmitInput : null;
        if (input && this.store.getHostedCommand(id) && isProviderRejection(error)) return failBatch(contractError(error.code, error.message));
        if (!guarded && error instanceof StoreError && (
            ['busy', 'invalid_request', 'idempotency_conflict'].includes(error.detail.code) ||
            (input &&
              ['control_conflict','interaction_expired','unauthorized'].includes(error.detail.code))
        )) return failBatch(error.detail);
        if (!guarded && error && typeof error === 'object' && 'code' in error) {
          const code = (error as { code: unknown }).code;
          const message = 'message' in error && typeof (error as { message?: unknown }).message === 'string'
            ? (error as { message: string }).message : undefined;
          if (
            code === 'unsupported' ||
            code === 'invalid_request' ||
            code === 'busy' ||
            (out.kind === 'submitInput' && (out.payload as SubmitInput).mode === 'steer' &&
              (code === 'control_conflict' || code === 'interaction_expired' || code === 'unauthorized'))
          ) return failBatch(contractError(code, message));
        }
        // The transport may have written before losing its acknowledgement.
        return markBatchUnknown();
      }
      } finally { this.store.releaseDispatchLease(pending.context.targetId,owner,generation); }
    });
  }
  private async dispatchControl(port: PlatformPort, session: Session, acquire: boolean,
    guard: DispatchGuard, guarded: () => boolean, id: string): Promise<Operation> {
    const observed: ControlObservations = {};
    const controlGuard: DispatchGuard = {...guard,assertCurrent: () => {
      guard.assertCurrent();
      this.controlObservations.set(session.sessionId,observed);
    }};
    let persisted = false;
    let prepared = false;
    const hosted = isHostedContinuity(port);
    const cursor = hosted ? this.store.getHostedCursor(session.sessionId) : null;
    const activeInstance = hosted ? port.hostedInstanceId?.(session.native) : undefined;
    try {
      if (acquire) port.seedControlGeneration?.(session.native,session.control.generation);
      if (hosted && acquire && port.hostedInstanceId && !activeInstance) {
        if (!port.attachHosted) return fail('temporarily_unavailable');
        const before = await port.read(session.native);
        if (payloadDigest(before.session.native) !== payloadDigest(session.native) || before.session.project !== session.project) {
          return fail('control_conflict', 'session project changed');
        }
        const attachment = await port.attachHosted(session.native, null);
        prepared = true;
        if (cursor?.instanceId !== attachment.instanceId) {
          this.store.abandonHostedSession(session.sessionId);
          this.publishHostedRuntimeEvent({ source: 'reset', sessionId: session.sessionId });
          port.setHostedGenerationOffset?.(session.native, null);
          const native = attachment.snapshot?.state.data as HostedLiveSnapshot | undefined;
          // A brand new host may have no session snapshot until the provider connects.
          controlGuard.expectedControlGeneration = native?.controlGeneration ?? 0;
          controlGuard.expectedConnectionGeneration = null;
        }
      }
      const receipt = await port.control(session.native,acquire ? 'acquire' : 'release',controlGuard);
      const expectedInstanceId = port.hostedInstanceId?.(session.native) ?? activeInstance;
      let offset: HostedGenerationOffset | undefined;
      if (hosted && guarded() && receipt.status === 'submitted') {
        // The awaitable observation handler cannot reduce events while this dispatch owns the session tail.
        let snapshot = await port.read(session.native);
        if (payloadDigest(snapshot.session.native) !== payloadDigest(session.native) || snapshot.session.project !== session.project) {
          return this.store.markDeliveryUnknown(id);
        }
        const maxEpoch = this.store.maxHostedSubscriptionEpoch(session.sessionId);
        if (acquire && snapshot.connectionGeneration !== undefined &&
            ((prepared && !this.store.hasHostedCursor(session.sessionId)) ||
             (maxEpoch > 0 && snapshot.connectionGeneration <= maxEpoch))) {
          const adjustment = this.hostedOffset(session, snapshot.connectionGeneration, snapshot.session.control.generation);
          const previous = this.store.getHostedGenerationOffset(session.sessionId);
          offset = { connection: adjustment.connection + (previous?.connection ?? 0), control: adjustment.control + (previous?.control ?? 0) };
          snapshot = offsetHostedSessionSnapshot(snapshot, adjustment);
        }
        observed.session = { type: 'session', ref: session.native, session: snapshot.session };
        if (snapshot.connectionGeneration !== undefined) observed.connection = {
          type: 'connection', ref: session.native, connectionGeneration: snapshot.connectionGeneration,
        };
      }
      const control = observed.session?.session.control;
      if (!guarded() || receipt.status !== 'submitted' || !observed.session || !control ||
          control.generation <= session.control.generation ||
          (acquire ? control.input !== 'available' || !control.owner : control.input !== 'unavailable' || control.owner !== null)) {
        return this.store.markDeliveryUnknown(id);
      }
      const connection = observed.connection?.connectionGeneration ?? receipt.connectionGeneration;
      const op = this.store.completeControl(id,{...observed.session.session,sessionId:session.sessionId},connection,offset);
      if (offset) port.setHostedGenerationOffset?.(session.native, offset);
      this.syncedSettings.delete(session.sessionId);
      persisted = true;
      if (hosted && acquire) {
        const context = this.store.getOutbox(id).context;
        await this.commitHostedAttachment(this.store.getSession(session.sessionId), port, async () =>
          this.authorize(context.identity, this.store.getSession(session.sessionId), 'requestControl'),
        expectedInstanceId ? { instanceId: expectedInstanceId } : undefined, false,
        { offset: this.store.getHostedGenerationOffset(session.sessionId) }).catch(() => {
          this.observationFailure = 'hosted control needs continuity verification';
        });
        const verified = this.store.getSession(session.sessionId);
        if (verified.control.input !== 'available' || !verified.control.owner) {
          await port.detachHosted?.(session.native).catch(() => {});
          this.fenceHostedSession(session.sessionId);
          this.observationFailure = 'hosted control needs continuity verification';
        }
      }
      if (observed.connection && connection !== guard.expectedConnectionGeneration) this.onAcceptedObservation?.(observed.connection);
      return op;
    } finally {
      this.controlObservations.delete(session.sessionId);
      if (prepared && !persisted) await port.detachHosted?.(session.native).catch(() => {});
      if (!persisted && !hosted) for (const observation of [observed.connection,observed.session]) if (observation) {
        void this.observe(observation).catch(() => { this.observationFailure = 'normalized observation could not be persisted; replay required'; });
      }
    }
  }
  private async dispatchResponse(id: string, out: ReturnType<UnifiedStore['getOutbox']>, request: ResolveInteraction): Promise<Operation> {
    const key = responseLeaseKey(request.interactionId);
    return this.serial(key, async () => {
      if (this.closed || this.dispatchStopped || this.hostedWritesFenced(this.store.getSession(out.context.targetId))) return this.store.getOperation(id);
      if (!this.store.hasPendingOutbox(id)) return this.store.getOperation(id);
      const owner = randomUUID();
      const lease = this.store.acquireDispatchLease(key,owner,Date.now(),30000);
      if (lease === null) return fail('busy','another dispatcher owns this interaction');
      let guarded = false;
      try {
        const session = this.check(out.context,out.kind);
        if (!this.store.claimOutbox(id)) return this.store.getOperation(id);
        const original = this.store.getInteraction(request.interactionId);
        const guard: DispatchGuard = {
          operationId: id,
          expectedControlGeneration: out.context.controlGeneration,
          expectedConnectionGeneration: out.connectionGeneration,
          assertCurrent: () => {
            if (this.closed) return fail('control_conflict','core closed');
            this.store.assertDispatchLease(key,owner,lease);
            const current = this.check(out.context,out.kind);
            if (this.store.isDetached(session.sessionId)) return fail('unauthorized');
            if (current.control.generation !== out.context.controlGeneration || current.control.input !== 'available' ||
                payloadDigest(current.native) !== payloadDigest(session.native) || current.project !== session.project) return fail('control_conflict');
            const interaction = this.store.getInteraction(original.interactionId);
            if (!this.store.isBusinessEpochCurrent(session.sessionId, out.connectionGeneration) ||
                this.store.connectionGeneration(session.sessionId) !== out.connectionGeneration ||
                interaction.revision !== original.revision || interaction.status !== 'answer_pending_delivery' ||
                interaction.nativeRequestId !== original.nativeRequestId || interaction.nativeResult !== null ||
                (interaction.expiresAt !== null && Date.parse(interaction.expiresAt) <= Date.now()) ||
                this.store.getOutbox(id).state !== 'in_flight') return fail('interaction_expired');
            guarded = true;
          },
        };
        const receipt = await this.port(session).respond(session.native,this.store.getNativeInteraction(request.interactionId),request.answer,guard);
        return guarded && receipt.status === 'submitted'
          ? this.store.acceptResponseSubmission(id)
          : this.store.markResponseDeliveryUnknown(id);
      } catch (error) {
        const prewrite = !guarded ? responsePrewriteError(error) : null;
        if (prewrite) return this.store.failResponseSubmission(id,prewrite);
        // The transport may have written before losing its acknowledgement.
        return this.store.markResponseDeliveryUnknown(id);
      } finally {
        this.store.releaseDispatchLease(key,owner,lease);
      }
    });
  }
  async dispatchPending(skip?: (id: string) => boolean): Promise<void> {
    for (const id of this.store.pendingOutbox()) {
      if (skip?.(id)) continue;
      try { await this.dispatch(id); }
      catch (error) {
        if (error instanceof StoreError && error.detail.code === 'busy') continue;
        if (error instanceof StoreError && error.detail.code === 'temporarily_unavailable') { this.store.failUnreboundPending([id]); continue; }
        throw error;
      }
    }
  }
  /** Native acknowledgement alone does not establish completion; callers must supply observed evidence. */
  reconcileObserved(id: string, status: 'accepted' | 'completed' | 'failed', error: ReturnType<typeof contractError> | null = null): Operation { return this.store.reconcileOperation(id, status, error); }
  async reconcile(id: string): Promise<Operation> {
    const op=this.store.getOperation(id), link=this.store.operationTurn(id);
    if (op.action !== 'submitInput' || !link || !['accepted','unknown'].includes(op.status)) return op;
    if (typeof this.port(this.store.getSession(link.sessionId)).read !== 'function') return op;
    return this.serial(link.sessionId,async () => {
      const current=this.store.getSession(link.sessionId), context=this.store.getOutbox(id).context;
      if (this.store.isDetached(link.sessionId) || this.store.recoveryQuarantined(link.sessionId) || !this.authorize(context.identity,current,'reconcile') || (this.canDiscover && !this.canDiscover(current))) return fail('unauthorized');
      const generation=this.store.connectionGeneration(link.sessionId), observed=await this.port(current).read(current.native), now=this.store.getSession(link.sessionId);
      if (payloadDigest(observed.session.native)!==payloadDigest(current.native) || observed.session.project!==current.project || payloadDigest(now.native)!==payloadDigest(current.native) || now.project!==current.project || now.revision!==current.revision || this.store.connectionGeneration(link.sessionId)!==generation || this.store.isDetached(link.sessionId) || this.store.recoveryQuarantined(link.sessionId) || !this.authorize(context.identity,now,'reconcile') || (this.canDiscover && !this.canDiscover(now))) return fail('unauthorized','reconcile metadata or authorization changed');
      if (observed.connectionGeneration !== undefined && (observed.connectionGeneration < generation || (current.control.input === 'available' && observed.connectionGeneration !== generation))) return fail('control_conflict','reconcile connection changed');
      if ((observed.turns ?? []).some(t=>t.sessionId!==current.native.nativeSessionId)) return fail('invalid_request','snapshot turn namespace mismatch');
      for (const turn of observed.turns ?? []) if (turn.turnId===link.turnId) this.store.reconcileTurn({...turn,sessionId:link.sessionId});
      return this.store.getOperation(id);
    });
  }
  /** Apply only normalized observations. Existing native/session mappings must already be established. */
  async observe(observation: PlatformObservation): Promise<void> {
    if(this.closed)return;
    const mapped = this.store.findSession(observation.ref);
    if (!mapped || this.store.isDetached(mapped.sessionId)) return fail('invalid_request', 'observation native session is not attached');
    if (this.store.recoveryQuarantined(mapped.sessionId)) return;
    if (this.captureControlObservation(mapped.sessionId, observation)) return;
    const apply = async () => {
      const accepted: PlatformObservation[] = [];
      this.applyObservationInTransaction(observation, accepted);
      this.publishObservations(accepted);
    };
    if (observation.type === 'session' || observation.type === 'turn') await this.serial(mapped.sessionId, apply);
    else await apply();
  }
  private publishObservations(observations: PlatformObservation[]): void {
    for (const observation of observations) {
      if (observation.type === 'interaction') {
        const current = this.hostedSnapshotInteractions.get(observation.interaction.sessionId);
        if (observation.interaction.status === 'awaiting_answer') current?.add(observation.interaction.interactionId);
        else if (observation.interaction.status !== 'answer_pending_delivery') current?.delete(observation.interaction.interactionId);
      }
      try { this.onAcceptedObservation?.(observation); }
      catch { this.observationFailure = 'observation projection notification failed'; }
    }
  }
  private captureControlObservation(sessionId: string, observation: PlatformObservation): boolean {
    const control = this.controlObservations.get(sessionId);
    if (!control) return false;
    if (observation.type === 'connection') control.connection = observation;
    else if (observation.type === 'session') {
      const current = this.store.getSession(sessionId);
      if (payloadDigest(observation.session.native) !== payloadDigest(current.native) || observation.session.project !== current.project ||
          ![current.sessionId, current.native.nativeSessionId].includes(observation.session.sessionId)) return false;
      control.session = observation;
    } else return false;
    return true;
  }
  private applyObservationInTransaction(observation: PlatformObservation, accepted: PlatformObservation[], hosted = false, authorizedRecovery = false): void {
    if (this.closed) return;
    const mapped = this.store.findSession(observation.ref);
    if (!mapped || this.store.isDetached(mapped.sessionId)) return fail('invalid_request', 'observation native session is not attached');
    if (!authorizedRecovery && this.store.recoveryQuarantined(mapped.sessionId)) return;
    if (observation.type !== 'connection') {
      const object = observation.type === 'session' ? observation.session : observation.type === 'turn' ? observation.turn : observation.type === 'message' ? observation.message : observation.type === 'interaction' ? observation.interaction : observation.event;
      if (object.sessionId !== observation.ref.nativeSessionId && object.sessionId !== mapped.sessionId) return fail('invalid_request','observation session mismatch');
      if (observation.type === 'session' && (payloadDigest(observation.session.native)!==payloadDigest(observation.ref) || observation.session.project!==mapped.project)) return fail('invalid_request','observation native reference mismatch');
    }
    if (observation.type === 'connection') {
      const previous = this.store.connectionGeneration(mapped.sessionId);
      if (hosted && observation.connectionGeneration < previous) return;
      if (!Number.isSafeInteger(observation.connectionGeneration) || observation.connectionGeneration < previous) return fail('control_conflict');
      if (observation.connectionGeneration > previous) {
        if (hosted && this.store.getActiveHostedSubscriptionEpoch(mapped.sessionId)) {
          return fail('snapshot_required', 'hosted subscription changed; snapshot required');
        }
        this.store.setConnectionGeneration(mapped.sessionId,previous,observation.connectionGeneration);
        this.syncedSettings.delete(mapped.sessionId);
        accepted.push(observation);
      }
      return;
    }
    if (observation.type === 'message') {
      const m: Message = { ...observation.message, sessionId: mapped.sessionId };
      const generation = observation.connectionGeneration;
      if (generation !== undefined && generation !== this.store.connectionGeneration(mapped.sessionId)) return;
      const prior = this.store.findMessage(m.sessionId, m.messageId);
      const key = JSON.stringify([mapped.sessionId, generation, m.messageId]);
      const seen = hosted ? undefined : this.messageObservations.get(key);
      const comparable = prior ? { ...m, sequence: prior.sequence, revision: prior.revision } : m;
      const identical = prior && payloadDigest(comparable) === payloadDigest(prior);
      if ((seen !== undefined && m.revision <= seen) || (prior?.final && !m.final) ||
          (!identical && generation === undefined && prior && m.revision <= prior.revision &&
            this.store.isMessageDeliveryEligible(m.sessionId, m.messageId))) return;
      const value = identical ? prior : prior ? { ...comparable, revision: prior.revision + 1 } :
        { ...m, sequence: this.store.nextMessageSequence(m.sessionId) };
      if (this.store.putMessage(value, prior?.revision ?? null)) accepted.push(observation);
      if (!hosted) this.messageObservations.set(key, m.revision);
      return;
    }
    if (observation.type === 'interaction') {
      const i: Interaction = {...observation.interaction,sessionId:mapped.sessionId};
      const prior = this.store.findInteraction(i.interactionId);
      const evidence = observation.responseEvidence;
      if (prior && (prior.sessionId !== i.sessionId || prior.turnId !== i.turnId)) return fail('invalid_request','interaction observation target mismatch');
      if (evidence && (!prior || i.status !== 'resolved' || !i.nativeResult)) return fail('invalid_request','response evidence needs an existing resolved request');
      const connection = this.store.connectionGeneration(mapped.sessionId);
      const closureStatus = i.status === 'expired' || i.status === 'cancelled' ? i.status : null;
      const historicalClosure = !!prior && closureStatus !== null && i.connectionGeneration < connection &&
        i.connectionGeneration === prior.connectionGeneration && i.nativeRequestId === prior.nativeRequestId;
      if (!evidence && i.connectionGeneration > connection) {
        if (hosted && this.store.getActiveHostedSubscriptionEpoch(mapped.sessionId)) {
          return fail('snapshot_required', 'hosted subscription changed; snapshot required');
        }
        this.store.setConnectionGeneration(mapped.sessionId,connection,i.connectionGeneration);
        accepted.push({type:'connection',ref:observation.ref,connectionGeneration:i.connectionGeneration});
      } else if (!evidence && i.connectionGeneration < connection && !historicalClosure) return fail('interaction_expired');
      if (!prior) this.store.insertInteraction(i,observation.interaction);
      else if (closureStatus) this.store.expireNativeInteraction(i.interactionId,i.connectionGeneration,i.nativeRequestId,closureStatus,i.nativeResult,historicalClosure);
      else if (i.nativeResult) this.store.recordNativeResult(i.interactionId,i.connectionGeneration,i.nativeRequestId,i.nativeResult,i.status === 'resolved',evidence);
      this.store.observeInteractionStatus(i.sessionId,i.turnId);
      const persisted = this.store.getInteraction(i.interactionId);
      if (!prior || prior.revision !== persisted.revision) accepted.push({...observation,interaction:persisted});
      return;
    }
    if (observation.type === 'event') {
      if(observation.connectionGeneration!==undefined && observation.connectionGeneration!==this.store.connectionGeneration(mapped.sessionId))return;
      const { schemaVersion: _v, sequence: _s, cursor: _c, ...event } = observation.event; const data = event.type === 'artifact.available' && event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? {...event.data,sessionId:mapped.sessionId} : event.data; if(this.store.appendObservedEvent({...event,sessionId:mapped.sessionId,data}, observation.connectionGeneration)) accepted.push(observation); return;
    }
    if (observation.type === 'session') {
      const next = {...observation.session, sessionId:mapped.sessionId, native:mapped.native};
      const owner = randomUUID();
      const lease = hosted ? null : this.store.acquireDispatchLease(next.sessionId, owner, Date.now(), 30_000);
      if (!hosted && lease === null) return fail('busy', 'control observation needs replay');
      try {
        const current = this.store.getSession(next.sessionId);
        if (next.control.generation < current.control.generation) {
          if (hosted) return; // A control command may have committed before its observations are replayed.
          return fail('control_conflict');
        }
        const normalized = {...next, revision:current.revision};
        if (normalized.archived === undefined && current.archived !== undefined) normalized.archived = current.archived;
        if (JSON.stringify(normalized) !== JSON.stringify(current)) this.store.updateSession({...normalized,revision:current.revision+1},current.revision,current.control.generation);
      } finally {
        if (lease !== null) this.store.releaseDispatchLease(next.sessionId, owner, lease);
      }
      return;
    }
    if (observation.connectionGeneration !== undefined && observation.connectionGeneration !== this.store.connectionGeneration(mapped.sessionId)) return;
    if (this.store.observeTurn({ ...observation.turn, sessionId: mapped.sessionId })) accepted.push(observation);
  }
}
