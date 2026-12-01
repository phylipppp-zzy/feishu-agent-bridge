import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HostedContinuityPort, PlatformObservation, PlatformPort } from './adapter.js';
import { messageEvidenceDigest, payloadDigest, type Interaction, type NativeSessionRef, type Session, type SessionSnapshot, type Turn } from './contracts.js';
import { contractError } from './errors.js';
import { HostedPlatformPort, localHostedRead, type HostedAttachment, type HostedLiveSnapshot, type HostedObservationHandler, type HostedPlatformPortOptions } from './session-host/hosted-port.js';
import { errno, HostError, sameRef, sessionKey, string } from './session-host/protocol.js';
import { inspectReadOnly, SessionHostJournal } from './session-host/journal.js';

const tuple = (ref: NativeSessionRef) => [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const;

export interface HostedGenerationOffset { connection: number; control: number }
export interface VerifiedHostedLiveEvidence {
  messages: ReadonlyMap<string, string>;
  turns: ReadonlySet<string>;
}
const nativeControl = (session: Session, offset: HostedGenerationOffset): Session =>
  ({ ...session, control: { ...session.control, generation: session.control.generation + offset.control } });
const nativeInteraction = (interaction: Interaction, connection: number): Interaction =>
  ({ ...interaction, connectionGeneration: interaction.connectionGeneration + connection });
export function offsetHostedSessionSnapshot(snapshot: SessionSnapshot, offset: HostedGenerationOffset): SessionSnapshot {
  return {
    ...snapshot, session: nativeControl(snapshot.session, offset),
    interactions: snapshot.interactions.map(interaction => nativeInteraction(interaction, offset.connection)),
    ...(snapshot.connectionGeneration === undefined ? {} : { connectionGeneration: snapshot.connectionGeneration + offset.connection }),
  };
}
function offsetObservation(observation: PlatformObservation, offset: HostedGenerationOffset): PlatformObservation {
  if (observation.type === 'session') return { ...observation, session: nativeControl(observation.session, offset) };
  if (observation.type === 'interaction') return {
    ...observation, interaction: nativeInteraction(observation.interaction, offset.connection),
    ...(observation.responseEvidence ? { responseEvidence: { ...observation.responseEvidence,
      connectionGeneration: observation.responseEvidence.connectionGeneration + offset.connection } } : {}),
  };
  if (observation.connectionGeneration === undefined) return observation;
  return { ...observation, connectionGeneration: observation.connectionGeneration + offset.connection };
}

export function isHostedContinuity(port: PlatformPort): port is HostedContinuityPort {
  return (port as HostedContinuityPort).hostedContinuity === true || port instanceof HostedPlatformPort;
}

export function readHostedLocal(port: HostedContinuityPort, ref: NativeSessionRef): Promise<SessionSnapshot> {
  return localHostedRead.run(true, () => port.read(ref));
}

/** Stage 2 closes all links owned by a port. Give each session its own lease owner. */
export function createHostedBridgePort(options: HostedPlatformPortOptions): HostedContinuityPort {
  const { local, clientId = randomUUID() } = options;
  const leases = new Map<string, HostedPlatformPort>();
  const creating = new Map<string, HostedPlatformPort>();
  const offsets = new Map<string, HostedGenerationOffset>();
  const listeners = new Set<(observation: PlatformObservation) => void>();
  let handler: HostedObservationHandler | undefined;
  let onSessionDisconnected: ((ref: NativeSessionRef) => void) | undefined;
  let closing: Promise<void> | undefined;
  const childOptions = { ...options, clientId, local: new Proxy(local, {
    get(target, key) {
      if (key === 'close') return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) };
  const make = () => {
    if (closing) throw contractError('temporarily_unavailable', 'hosted provider closed');
    const port = new HostedPlatformPort({ ...childOptions, onLinkDropped(ref) {
      const key = keyFor(ref);
      if (leases.get(key) !== port) return;
      leases.delete(key);
      options.onLinkDropped?.(ref);
      onSessionDisconnected?.(ref);
    } });
    port.setHostedObservationHandler(async (observation, event) => {
      const offset = offsets.get(keyFor(observation.ref));
      await handler?.(offset ? offsetObservation(observation, offset) : observation, event);
    });
    port.onObservation(observation => { for (const listener of listeners) listener(observation); });
    return port;
  };
  const keyFor = (ref: NativeSessionRef) => JSON.stringify(tuple(ref));
  const probePort = new HostedPlatformPort(childOptions);
  const lease = (ref: NativeSessionRef) => {
    const key = keyFor(ref);
    let port = leases.get(key);
    if (!port) leases.set(key, port = make());
    return port;
  };
  const readReceipt = (ref: NativeSessionRef, instanceId: string, operationId: string) => {
    const native = tuple(ref);
    let key: string | undefined;
    try {
      key = inspectReadOnly(join(options.stateDir, 'session-host', 'registry.sqlite'), db => {
        const matches = db.prepare(`SELECT k.host_key, k.create_operation_id, h.instance_id, h.state, h.protocol_version
          FROM session_keys k LEFT JOIN host_instances h USING (host_key)
          WHERE k.provider=? AND k.host_id=? AND k.service_id=? AND k.native_session_id=?`).all(...native);
        const active = matches.filter(row => row.state !== null && row.state !== 'closed');
        const bound = matches.filter(row => row.create_operation_id !== null);
        if (active.length > 1 || (!active.length && bound.length > 1)) throw new HostError('identity_mismatch');
        const current = active[0] ?? bound[0] ?? matches.find(row => row.host_key === sessionKey(native));
        if (current?.instance_id !== instanceId) return undefined;
        if (current.protocol_version !== 1) throw new HostError('version_mismatch');
        return string(current.host_key, 'host key');
      }, true);
    } catch (error) {
      if (errno(error, 'ENOENT')) return undefined;
      throw error;
    }
    return key === undefined ? undefined : SessionHostJournal.readOperationReadOnly(options.stateDir, key, operationId);
  };
  const hosted = {
    hostedContinuity: true,
    probe: probePort.probe.bind(probePort),
    attachHosted: (ref, cursor) => lease(ref).attachHosted(ref, cursor),
    commitAck: (ref, seq) => {
      const port = leases.get(keyFor(ref));
      if (!port) throw contractError('temporarily_unavailable', 'hosted session detached');
      return port.commitAck(ref, seq);
    },
    async detachHosted(ref) {
      const key = keyFor(ref);
      const port = leases.get(key);
      leases.delete(key);
      await port?.close({ detachOnly: true });
    },
    setHostedGenerationOffset(ref, offset) {
      const key = keyFor(ref);
      if (offset) offsets.set(key, offset);
      else offsets.delete(key);
    },
    readHostedReceipt: readReceipt,
    readHostedInputReceipt(ref, instanceId, operationId) {
      const operation = readReceipt(ref, instanceId, operationId);
      const receipt = operation?.receipt as Partial<import('./adapter.js').PlatformAcknowledgement> | undefined;
      return operation?.state === 'terminal' && receipt?.status === 'submitted' && typeof receipt.nativeReference === 'string'
        ? receipt.nativeReference : null;
    },
    setHostedObservationHandler(value) { handler = value; },
    setHostedDisconnectHandler(value) { onSessionDisconnected = value; },
    onObservation(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async read(ref) {
      if (localHostedRead.getStore()) return local.read(ref);
      const port = leases.get(keyFor(ref));
      const snapshot = await (port ?? local).read(ref);
      const offset = port && offsets.get(keyFor(ref));
      return offset ? offsetHostedSessionSnapshot(snapshot, offset) : snapshot;
    },
    hasActiveNativeSession: ref => leases.get(keyFor(ref))?.hasActiveNativeSession(ref) === true,
    hostedInstanceId: ref => leases.get(keyFor(ref))?.hostedInstanceId(ref),
    async create(cwd, model, operationId = randomUUID()) {
      let port = creating.get(operationId);
      if (!port) creating.set(operationId, port = make());
      try {
        const result = await port.create(cwd, model, operationId);
        if (!result.createdSession) throw contractError('outcome_unknown', 'missing hosted session metadata');
        const key = keyFor(result.createdSession.native);
        const previous = leases.get(key);
        leases.set(key, port);
        if (previous && previous !== port) await previous.close({ detachOnly: true });
        return result;
      } catch (error) {
        await port.close({ detachOnly: true });
        throw error;
      } finally {
        creating.delete(operationId);
      }
    },
    close(options = { detachOnly: true }) {
      return closing ??= (async () => {
        await Promise.allSettled([...new Set([...leases.values(), ...creating.values()])].map(port => port.close(options)));
        await local.close?.(options);
      })();
    },
  } satisfies Partial<HostedContinuityPort>;
  const commands = new Set<PropertyKey>(['resume', 'input', 'interrupt', 'respond', 'updateSettings', 'control', 'archive']);
  const linkedReads = new Set<PropertyKey>(['inspectTurnResidual', 'listModels', 'getContextUsage', 'listArtifacts', 'readArtifact']);
  return new Proxy(local, { get(target, key) {
    if (Object.hasOwn(hosted, key)) return Reflect.get(hosted, key);
    if (commands.has(key) || linkedReads.has(key)) return async (ref: NativeSessionRef, ...args: unknown[]) => {
      const linked = leases.get(keyFor(ref));
      if (!linked && (commands.has(key) || key === 'inspectTurnResidual')) {
        throw contractError('temporarily_unavailable', 'hosted session is detached');
      }
      const port = linked ?? target;
      const method: unknown = Reflect.get(port, key);
      if (typeof method !== 'function') throw contractError('unsupported');
      const offset = offsets.get(keyFor(ref));
      if (!offset || !commands.has(key)) return Reflect.apply(method, port, [ref, ...args]);
      const received = await invokeWithNativeGenerations(port as HostedPlatformPort, key, ref, args, offset);
      return {
        ...received,
        ...(received.connectionGeneration === undefined ? {} : { connectionGeneration: received.connectionGeneration + offset.connection }),
        ...(received.createdSession ? { createdSession: nativeControl(received.createdSession, offset) } : {}),
      };
    };
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

export function hostedProjection(session: Session, attachment: HostedAttachment, cursor: { instanceId: string; lastSeq: number } | null, offset?: HostedGenerationOffset | null) {
  const { instanceId, barrierSeq, snapshot } = attachment;
  const expectedRef = tuple(session.native);
  if (!instanceId || !Number.isSafeInteger(barrierSeq) || barrierSeq < 0 ||
      (cursor?.instanceId === instanceId && barrierSeq < cursor.lastSeq)) throw contractError('snapshot_required');
  const observations: PlatformObservation[] = [];
  let live: HostedLiveSnapshot | undefined;
  if (attachment.mode === 'snapshot') {
    if (!snapshot || snapshot.barrierSeq !== barrierSeq || !sameRef(snapshot.ref, expectedRef)) throw contractError('snapshot_required');
    live = snapshot.state.data as HostedLiveSnapshot | undefined;
    if (!live?.session || live.session.project !== session.project || payloadDigest(live.session.native) !== payloadDigest(session.native) ||
        typeof live.session.sessionId !== 'string' || !live.session.sessionId.length ||
        live.session.control.serviceId !== session.control.serviceId ||
        !Array.isArray(live.turns) || !Array.isArray(live.messages) || !Array.isArray(live.interactions)) throw contractError('unauthorized', 'hosted snapshot scope changed');
  } else if (snapshot || !cursor || cursor.instanceId !== instanceId ||
             attachment.replayedEvents.length !== barrierSeq - cursor.lastSeq) {
    throw contractError('snapshot_required');
  }
  let seq = attachment.mode === 'replay' ? cursor!.lastSeq : 0;
  const events = snapshot?.events ?? attachment.replayedEvents;
  const liveGen = live?.connectionGeneration != null && Number.isSafeInteger(live.connectionGeneration) ? live.connectionGeneration : null;
  const connGens: Array<{ seq: number; gen: number }> = [];
  for (const e of liveGen === null ? [] : events) {
    const obs = e.observation as PlatformObservation | { type: 'session_bound' };
    if (obs.type === 'connection' && Number.isSafeInteger(e.seq) && e.seq <= barrierSeq && Number.isSafeInteger(obs.connectionGeneration) &&
        obs.connectionGeneration >= 0 && obs.connectionGeneration <= liveGen! && (!connGens.length || obs.connectionGeneration > connGens.at(-1)!.gen)) {
      connGens.push({ seq: e.seq, gen: obs.connectionGeneration });
    }
  }
  const firstConn = connGens[0];
  let preConnGen = -1;
  for (const e of firstConn ? events : []) {
    if (e.seq >= firstConn!.seq) break;
    const obs = e.observation as PlatformObservation | { type: 'session_bound' };
    const g = (obs.type === 'message' || obs.type === 'turn') ? obs.connectionGeneration : undefined;
    if (typeof g === 'number' && Number.isSafeInteger(g) && g >= 0 && g < firstConn!.gen) preConnGen = Math.max(preConnGen, g);
  }
  const liveMessages = new Map(live?.messages.map(message => [message.messageId, message]));
  const messages = new Map<string, string>();
  const turns = new Map<string, Turn>();
  for (const event of events) {
    if (event.instanceId !== instanceId || !Number.isSafeInteger(event.seq) || event.seq > barrierSeq || event.seq <= seq ||
        ('ref' in event && !sameRef(event.ref, expectedRef)) ||
        (attachment.mode === 'replay' && (event.seq !== seq + 1 || !('ref' in event)))) {
      throw contractError('snapshot_required', 'invalid hosted replay sequence');
    }
    seq = event.seq;
    const observation = event.observation as PlatformObservation | { type: 'session_bound' };
    if (observation.type === 'session_bound') continue;
    if (payloadDigest(observation.ref) !== payloadDigest(session.native)) throw contractError('unauthorized', 'hosted observation scope changed');
    const generation = 'connectionGeneration' in observation ? observation.connectionGeneration : undefined;
    const inRange = generation !== undefined && Number.isSafeInteger(generation) && generation >= 0 && liveGen !== null && generation <= liveGen;
    if (cursor?.instanceId === instanceId && seq <= cursor.lastSeq) continue;
    // Snapshot pages have already passed the authenticated client's digest and lease checks.
    // Compare the journal's native generation before applying any Core generation offset.
    if (live && (observation.type === 'message' || observation.type === 'turn')) {
      const value = observation.type === 'message' ? observation.message : observation.turn;
      if (typeof value.sessionId !== 'string' || !value.sessionId.length ||
          (value.sessionId !== session.sessionId && value.sessionId !== session.native.nativeSessionId &&
           value.sessionId !== live.session!.sessionId)) {
        throw contractError('unauthorized', 'hosted observation entity scope changed');
      }
      const ceil = connGens.find(c => c.seq > seq);
      const floor = connGens.findLast(c => c.seq < seq);
      const expectedGen = !ceil ? liveGen : floor ? floor.gen : preConnGen;
      if (inRange && generation === expectedGen) {
        if (observation.type === 'message') {
          const { message } = observation;
          const projected = liveMessages.get(message.messageId);
          const digest = messageEvidenceDigest(message);
          if (projected && messageEvidenceDigest(projected) === digest) messages.set(message.messageId, digest);
        } else turns.set(observation.turn.turnId, observation.turn);
      }
    }
    // The snapshot already contains the final entity values. Keep native response
    // receipts and event-only evidence that the state projection cannot carry.
    if (!snapshot || observation.type === 'event' ||
        observation.type === 'interaction' && observation.responseEvidence) observations.push(offset ? offsetObservation(observation, offset) : observation);
  }
  if (live && offset) live = {
    ...live, session: nativeControl(live.session!, offset), controlGeneration: live.controlGeneration + offset.control,
    connectionGeneration: live.connectionGeneration === null ? null : live.connectionGeneration + offset.connection,
    interactions: live.interactions.map(interaction => nativeInteraction(interaction, offset.connection)),
    toolProgress: live.toolProgress.map(progress => ({ ...progress, connectionGeneration: progress.connectionGeneration + offset.connection })),
  };
  const verifiedEvidence: VerifiedHostedLiveEvidence = {
    messages,
    turns: new Set(live?.turns.filter(turn => {
      const recorded = turns.get(turn.turnId);
      return recorded && recorded.status === turn.status;
    }).map(turn => turn.turnId)),
  };
  return { snapshot: live, replayedEvents: observations, verifiedEvidence };
}

function invokeWithNativeGenerations(
  port: HostedPlatformPort, key: PropertyKey, ref: NativeSessionRef, args: unknown[], offset: HostedGenerationOffset,
): Promise<import('./adapter.js').PlatformAcknowledgement> {
  if (key === 'resume') return port.resume(ref);
  // Every guarded command has its fence last, except input's optional turn ID.
  const index = key === 'input' ? 2 : args.length - 1;
  const guard = args[index] as import('./adapter.js').DispatchGuard;
  args[index] = {
    ...guard, expectedControlGeneration: guard.expectedControlGeneration - offset.control,
    expectedConnectionGeneration: guard.expectedConnectionGeneration === null ? null : guard.expectedConnectionGeneration - offset.connection,
  };
  if (key === 'respond') args[0] = nativeInteraction(args[0] as Interaction, -offset.connection);
  return Reflect.apply(Reflect.get(port, key) as (...args: unknown[]) => Promise<import('./adapter.js').PlatformAcknowledgement>, port, [ref, ...args]);
}

export interface RestartResumeIdentity {
  turnId?: string | null;
  instanceId?: string | null;
  connectionGeneration?: number | null;
  bindingScope?: string | null;
  reason?: 'restart_interrupted' | 'unknown' | null;
}

export function classifyRestartResumeCandidate(
  candidate: RestartResumeIdentity & { sessionId: string; interruptedAt?: number },
  session: Session,
  turns: readonly Turn[],
  options: { hostedSurvival: boolean; stopped: boolean; writableBinding: boolean },
): 'alive' | 'completed' | 'user_stopped' | 'normal_failure' | 'unknown' | 'restart_interrupted' {
  const index = turns.findIndex(turn => turn.turnId === candidate.turnId && turn.sessionId === session.sessionId);
  const turn = turns[index];
  if (options.hostedSurvival) {
    return (turn ? turn.status === 'running' || turn.status === 'queued' : ['running', 'waiting_approval', 'waiting_question'].includes(session.status))
      ? 'alive' : 'completed';
  }
  if (options.stopped || turn?.status === 'interrupted') return 'user_stopped';
  if (turn?.status === 'running' || turn?.status === 'queued') return 'alive';
  if (turn?.status === 'completed') return 'completed';
  if (candidate.reason !== 'restart_interrupted') return turn?.status === 'failed' ? 'normal_failure' : 'unknown';
  const boundary = turn?.startedAt ? Date.parse(turn.startedAt) : candidate.interruptedAt ?? Infinity;
  const newer = turns.some((value, i) => value.turnId !== candidate.turnId &&
    (index >= 0 ? i > index || (value.startedAt !== null && Date.parse(value.startedAt) > boundary)
      : !value.startedAt || Date.parse(value.startedAt) >= boundary));
  if (candidate.sessionId !== session.sessionId || !options.writableBinding || session.control.input !== 'available' ||
      !['idle', 'failed'].includes(session.status) || newer ||
      turns.some(value => value.status === 'running' || value.status === 'queued')) return 'unknown';
  return 'restart_interrupted';
}
