import type { DirectoryListing } from '../claude/deliver.js';
import type { ModelOption, ConfirmedSettings, ResponseEvidence, ChannelInputScope, StopRejection } from './contracts.js';
import type { Artifact, Capabilities, ControlState, EventSubscription, Interaction, Message, Operation, Page, Provider, ResolveInteraction, Session, SessionSnapshot, Snapshot, SubmitInput, WriteContext, Turn, NativeSessionRef, Answer, Event, TurnResidual, CandidateMetadata } from './contracts.js';

export interface ListQuery { cursor?: string; limit: number; search?: string; provider?: Provider | 'all'; stable?: boolean; storedOnly?: boolean }
export interface PendingInteractionCandidate { session: Session; connectionGeneration: number; interactions: Interaction[] }
export interface WriteRequest<T> { context: WriteContext; payload: T }
export interface AttachOptions { allowQuarantineRecovery?: boolean; stillAuthorized?: () => boolean | Promise<boolean> }
export type InputScopeValidator = (scope:ChannelInputScope, sessionId:string) => boolean;
export type StopResult = Operation | {status:'completed'; cancelled:number} |
  {status:'rejected'; reason:StopRejection};
export interface QueuedInterruptTarget {
  turnId: string;
  inputId: string;
  controlGeneration: number;
  connectionGeneration: number;
}
export type { ResponseEvidence } from './contracts.js';
import type { ContextUsageInfo } from './context-usage.js';
export type { ContextUsageInfo } from './context-usage.js';
/** Unified service contract. Implementations must persist receipts and enforce idempotency atomically. */
export interface UnifiedService {
  registerInputScopeValidator?(validate: InputScopeValidator): () => void;
  hasProvider?(provider: Provider): boolean;
  listSessions(query: ListQuery): Promise<Page<Session>>;
  listPendingInteractionCandidates?(): Promise<PendingInteractionCandidate[]>;
  unknownCreateProvider?(identity:{source:string;subject:string},destination:string,operationId:string):Promise<Provider|null>;
  inspectUnknownCreateCandidates?(identity:{source:string;subject:string},destination:string,operationId:string,query:{cursor?:string;nativeId?:string}):Promise<{items:CandidateMetadata[];nextCursor:string|null;partial:boolean}>;
  getSession(sessionId: string, options?: { discoverableOnly: true }): Promise<Session>;
  capabilities(sessionId: string): Promise<Capabilities>;
  attachSession(request: WriteRequest<{ provider: Provider; hostId: string; serviceId: string; nativeSessionId: string; mode: 'read_only' | 'interactive' }>, options?: AttachOptions): Promise<Operation>;
  detachSession(request: WriteRequest<Record<string, never>>): Promise<Operation>;
  createSession(request: WriteRequest<{ provider: Provider; project: string; model: string | null }>): Promise<Operation>;
  readHistory(sessionId: string, query: ListQuery): Promise<Page<Message>>;
  listProjectFiles?(sessionId:string, directory:string, showHidden:boolean):Promise<DirectoryListing>;
  selectProjectFiles?(sessionId:string, args:string):Promise<Artifact[]>;
  eventWatermark?(sessionId: string): number;
  getMessage?(sessionId: string, messageId: string): Promise<Message | null>;
  getSnapshot(sessionId: string): Promise<Snapshot<SessionSnapshot>>;
  initialCursor?(sessionId:string):Promise<string>;
  restoreInteractive?(sessionId:string,identity:WriteContext['identity'],stillAuthorized:()=>Promise<boolean>):Promise<void>;
  subscribeEvents(sessionId: string, cursor: string, limit: number): Promise<EventSubscription>;
  getTurn?(sessionId:string,turnId:string):Promise<Turn|null>;
  hasStopRequest?(sessionId:string,turnId:string):Promise<boolean>;
  wasQueuedInputCancelled?(sessionId:string,inputId:string):Promise<boolean>;
  getWorkState(sessionId:string): Promise<{runningTurns:Turn[];queuedInputs:Array<{inputId:string}>;canArchive:boolean}>;
  submitInput(request: SubmitInput): Promise<Operation>;
  resumeFirstPrompt?(operationId:string,authorized:boolean):Promise<Operation|null>;
  captureSteer?(identity:{source:string;subject:string},sessionId:string):Promise<{turnId:string;connectionGeneration:number;controlGeneration:number}>;
  listInteractions(sessionId: string, query: ListQuery): Promise<Page<Interaction>>;
  getInteraction(interactionId: string): Promise<Interaction>;
  getResponseOperation?(interactionId: string): Promise<Operation | null>;
  resolveInteraction(request: ResolveInteraction): Promise<Operation>;
  interruptTurn(request: WriteRequest<{ turnId: string }>): Promise<Operation>;
  captureQueuedInterrupt?(sessionId: string, inputId: string, scope: ChannelInputScope): Promise<QueuedInterruptTarget | null>;
  interruptQueuedTurn(request: WriteRequest<QueuedInterruptTarget>): Promise<Operation>;
  stopOrCancelQueued(context: WriteContext, assertCurrent?: () => Promise<void>): Promise<StopResult>;
  inspectTurnResidual?(sessionId:string,turnId:string):Promise<TurnResidual>;
  cancelQueuedInput(request: WriteRequest<{ inputId: string }>): Promise<Operation>;
  getControlState(sessionId: string): Promise<ControlState>;
  requestControl(request: WriteRequest<{ owner: string; strategy: 'wait' | 'interrupt' }>): Promise<Operation>;
  releaseControl(request: WriteRequest<{ owner: string }>): Promise<Operation>;
  findRegisteredReplyFiles?(sessionId: string, blocks: readonly import('./contracts.js').ContentBlock[]): Promise<Artifact[]>;
  listArtifacts(sessionId: string, query: ListQuery): Promise<Page<Artifact>>;
  readArtifact(sessionId: string, artifactId: string, contentVersion: string): Promise<Uint8Array>;
  stageInputArtifact(request: WriteRequest<{ name: string; mediaType: string; size: number; contentDigest: string; content: Uint8Array }>): Promise<Operation>;
  getConfirmedSettings?(sessionId: string): Promise<ConfirmedSettings | null>;
  getContextUsage?(sessionId: string): Promise<ContextUsageInfo | null>;
  listModels(sessionId: string, query: ListQuery): Promise<Page<ModelOption>>;
  updateSessionSettings(request: WriteRequest<{ model: string | null; preferences: Record<string, string> }>): Promise<Operation>;
  getOperation(operationId: string): Promise<Operation>;
  reconcile(operationId: string): Promise<Operation>;
  setNotificationSubscription(request: WriteRequest<{ enabled: boolean; eventTypes: string[] }>): Promise<Operation>;
  health(): Promise<Array<{ backlog: number | null; lastDeliveryAt: string | null; component: string; status: 'healthy' | 'degraded' | 'unreachable' | 'unverified'; updatedAt: string | null; reason: string | null; lastObservedAt?:string|null; lastSuccessAt?:string|null; lastFailureAt?:string|null; lastFailureReason?:string|null; unknown?:number|null }>>;
  archiveSession(request: WriteRequest<{ archived: boolean }>): Promise<Operation>;
}
/** Provider-facing boundary. Core owns authentication, CAS, durable receipts,
 * queues, event ordering/snapshots and notification subscriptions. RPC completion
 * is an acknowledgement, not a persisted Operation or interaction resolution.
 * Unsupported provider capabilities must reject with the stable unsupported error. */
export type PlatformAcknowledgement = { status: 'submitted'; nativeReference: string | null; createdSession?: Session; connectionGeneration?: number; settingsApplied?: true; mergedOperationIds?: readonly string[] };
/** Each observation carries its native ref for core's durable ID mapping.
 * Object sessionId must be the ref nativeSessionId or the corresponding unified sessionId; core validates it before mapping.
 * Provider message revision may use a stable native item ID and native event sequence;
 * after reconnect core reconciles snapshot revisions and assigns durable cursors. */
export type PlatformObservation =
  | { type: 'connection'; ref: NativeSessionRef; connectionGeneration: number }
  | { type: 'session'; ref: NativeSessionRef; session: Session }
  | { type: 'turn'; ref: NativeSessionRef; turn: Turn; connectionGeneration?:number }
  | { type: 'message'; ref: NativeSessionRef; message: Message; connectionGeneration?: number }
  | { type: 'interaction'; ref: NativeSessionRef; interaction: Interaction; responseEvidence?: ResponseEvidence }
  | { type: 'event'; ref: NativeSessionRef; event: Event; connectionGeneration?:number };
/** Core holds the session dispatch lock through provider submission. Provider calls
 * assertCurrent immediately before the SDK/socket write; throw aborts submission.
 * External native clients are outside this lock and still require native arbitration. */
export interface DispatchGuard {
  recordHostedInput?(origin: import('./session-host/hosted-port.js').HostedInputOrigin): void;
  operationId?: string; mergedOperationIds?: readonly string[]; expectedControlGeneration: number; expectedConnectionGeneration: number | null; assertCurrent(): void }
export type PlatformInputBlock = {type:'text'; text:string} | {type:'artifact'; artifactId:string; contentVersion:string; name:string; mediaType:string; content:Uint8Array};
export interface PlatformPort {
  readonly provider: Provider;
  probe?(ref: NativeSessionRef): Promise<import('./session-host/hosted-port.js').HostedContinuityProbe>;
  attachHosted?(ref: NativeSessionRef, cursor: import('./session-host/hosted-port.js').HostCursor | null): Promise<import('./session-host/hosted-port.js').HostedAttachment>;
  /** The barrier ACK also releases buffered observations. */
  commitAck?(ref: NativeSessionRef, seq: number): Promise<void>;
  detachHosted?(ref: NativeSessionRef): Promise<void>;
  setHostedGenerationOffset?(ref: NativeSessionRef, offset: { connection: number; control: number } | null): void;
  readHostedInputReceipt?(ref: NativeSessionRef, instanceId: string, operationId: string): string | null;
  readHostedLateOperation?(ref: NativeSessionRef, instanceId: string, operationId: string): (import('./session-host/journal.js').OperationLateRecord & { hostKey?: string; stored?: import('./session-host/journal.js').StoredOperation | undefined }) | undefined;
  readHostedReceipt?(ref: NativeSessionRef, instanceId: string, operationId: string): import('./session-host/journal.js').StoredOperation | undefined;
  setHostedObservationHandler?(handler: import('./session-host/hosted-port.js').HostedObservationHandler | undefined): void;
  setHostedDisconnectHandler?(handler: ((ref: NativeSessionRef) => void) | undefined): void;
  hostedInstanceId?(ref: NativeSessionRef): string | undefined;
  /** Whether persisted control needs to be re-established with this adapter. */
  requiresControlRecovery?(ref: NativeSessionRef): boolean;
  candidateGeneration?():number|null;
  listCandidateIds?(cursor:string|null,limit:number):Promise<{items:string[];nextCursor:string|null;partial?:boolean}>;
  readCandidateMetadata?(id:string):Promise<CandidateMetadata>;
  close?(options?: { detachOnly?: boolean }): Promise<void>;
  seedConnectionGeneration?(minimum: number): void;
  seedControlGeneration?(ref: NativeSessionRef, minimum: number): void;
  /** A live provider connection holds this exact ref, even when native listing omits it. */
  hasActiveNativeSession?(ref: NativeSessionRef): boolean;
  list(cursor: string | null, limit: number): Promise<Page<Session>>;
  discoverExisting?(cursor:string|null,limit:number):Promise<Page<Session>>;
  readAutoActivity?(ref:NativeSessionRef,watermark:number,observed:number):Promise<{status:'proven'|'unknown'|'future';snapshot?:SessionSnapshot;oldMessageIds?:string[];newMessageIds?:string[];oldTurns?:Turn[]}>;
  discoverRunning?(cursor: string | null, limit: number): Promise<Page<Session>>;
  discoverNewer?(watermark:number,cursor:string|null,limit:number):Promise<Page<Session>>;
  read(ref: NativeSessionRef): Promise<SessionSnapshot>;
  resume(ref: NativeSessionRef, operationId?: string): Promise<PlatformAcknowledgement>;
  create(cwd: string, model: string | null, operationId?: string): Promise<PlatformAcknowledgement>;
  /** For input, nativeReference must be the resulting turn ID, or null if not provable. */
  input(ref: NativeSessionRef, mode: 'new' | 'steer', blocks: PlatformInputBlock[], guard: DispatchGuard, turnId?: string): Promise<PlatformAcknowledgement>;
  interrupt(ref: NativeSessionRef, turnId: string, guard: DispatchGuard): Promise<PlatformAcknowledgement>;
  inspectTurnResidual?(ref:NativeSessionRef,turnId:string):Promise<TurnResidual>;
  respond(ref: NativeSessionRef, interaction: Interaction, answer: Answer, guard: DispatchGuard): Promise<PlatformAcknowledgement>;
  onObservation(listener: (observation: PlatformObservation) => void): () => void;
  listProjectFiles?(ref:NativeSessionRef, directory:string, showHidden:boolean):Promise<DirectoryListing>;
  selectProjectFiles?(ref:NativeSessionRef, args:string):Promise<Artifact[]>;
  findRegisteredReplyFiles?(ref: NativeSessionRef, blocks: readonly import('./contracts.js').ContentBlock[]): Artifact[];
  listArtifacts(ref: NativeSessionRef): Promise<Artifact[]>;
  readArtifact(ref: NativeSessionRef, artifactId: string, contentVersion: string): Promise<Uint8Array>;
  listModels(ref: NativeSessionRef): Promise<ModelOption[]>;
  getContextUsage?(ref: NativeSessionRef): Promise<ContextUsageInfo | null>;
  updateSettings(ref: NativeSessionRef, settings: { model: string | null; preferences: Record<string, string> }, guard: DispatchGuard): Promise<PlatformAcknowledgement>;
  control(ref: NativeSessionRef, action: 'acquire' | 'release', guard: DispatchGuard): Promise<PlatformAcknowledgement>;
  archive?(ref: NativeSessionRef, archived: boolean, guard: DispatchGuard): Promise<PlatformAcknowledgement>;
}
/** Compatibility name for the provider port, not the core service. */
export type AgentAdapter = PlatformPort;

/** Hosted providers opt in to the restart protocol alongside the ordinary port. */
export interface HostedContinuityPort extends PlatformPort {
  readonly hostedContinuity?: boolean;
}
