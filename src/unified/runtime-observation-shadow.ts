import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { PlatformObservation } from './adapter.js';
import { CONVERSATION_ID_RE, expandHomePath } from './agy/catalog-types.js';
import { defaultAgyConversationsDir } from './agy/process-guard.js';
import type { NativeSessionRef, Session, Turn } from './contracts.js';
import { isExternallyWorkingState } from './feishu-channel.js';
import type { UnifiedStore } from './store.js';
import { isTerminalTurn } from './tool-progress.js';

type HostedEvidence = {
  sessionId: string; ref: Readonly<NativeSessionRef>; instanceId: string; seq: number; observedAt?: number;
};
type Attach = HostedEvidence & ({ activeTurnId: string | null } |
  { replayFromSeq: number; replayedEvents: readonly PlatformObservation[] });
type Observation = HostedEvidence & { turn?: Readonly<Pick<Turn, 'turnId' | 'status'>> };
export type HostedRuntimeEvent =
  | (Attach & { source: 'hosted_attach' })
  | (Observation & { source: 'hosted_observation' })
  | { source: 'disconnect' | 'reset'; sessionId: string };

type HostedState = {
  instanceId: string; seq: number; activeTurnId: string | null; baseline: boolean; hostAlive: boolean;
  lastHostAliveAt: number; lastTurnEvidenceAt: number | null;
};

export type AgyHolderScanResult = {
  status: 'verified' | 'unverified' | 'unsupported_provider';
  externalCliSessionIds: ReadonlySet<string>;
  error?: unknown;
};
export interface ShadowSessionProjection {
  sessionId: string;
  legacyRunningTurnIds: string[];
  legacyQueuedTurnIds: string[];
  legacyExternallyWorking: boolean;
  instanceId: string | null;
  activeTurnId: string | null;
  observedAt: number | null;
  lastTurnEvidenceAt: number | null;
  certainty: 'observed' | 'unknown';
  externalHolderStatus: AgyHolderScanResult['status'];
  externalCliHolderPresent: boolean | null;
  externalCliRecentWork: boolean;
  externalCliFresh: boolean | null;
}
export interface ShadowDiffRecord extends ShadowSessionProjection {
  status: 'match' | 'divergence' | 'unknown';
  turnDiffKind: 'match' | 'unknown' | 'legacy_zombie_turn' | 'observed_only' | 'both_active_different_turn';
  externalDiffKind: 'match' | 'unknown' | 'unsupported_provider' | 'legacy_only' | 'observed_only';
  sweptAt: number;
}
export interface ShadowSweepSummary {
  sweeps: number; compared: number; transitions: number; written: number; errors: number;
}

export interface RuntimeObservationShadowOptions {
  logPath: string; minIntervalMs?: number; maxBytes?: number; procRoot?: string; conversationsDir?: string;
  onError?: (error: unknown) => void;
}

type SweepDeps = {
  store: Pick<UnifiedStore, 'listSessions' | 'listTurns' | 'latestMessageRole' | 'getHostedCursor' | 'isDetached'> &
    Partial<Pick<UnifiedStore, 'getHostedRetirement'>>;
};
const skippedHolders = { status: 'unsupported_provider', externalCliSessionIds: new Set<string>() } as const;

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const exited = (error: unknown) => errno(error) === 'ENOENT' || errno(error) === 'ESRCH';
function capPermitted(statusPath: string): bigint | null {
  try {
    const match = /^CapPrm:\s*([0-9a-fA-F]+)\s*$/m.exec(readFileSync(statusPath, 'utf8'));
    return match ? BigInt('0x' + match[1]) : null;
  } catch { return null; }
}

export function scanVerifiedAgyHolders(conversationsDir = defaultAgyConversationsDir(), procRoot = '/proc'): AgyHolderScanResult {
  const externalCliSessionIds = new Set<string>();
  const unverified = (error: unknown): AgyHolderScanResult => ({ status: 'unverified', externalCliSessionIds, error });
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || uid === undefined) return { status: 'unverified', externalCliSessionIds };
  const dir = resolve(expandHomePath(conversationsDir));
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  const selfCapPrm = capPermitted(join(procRoot, 'self/status')) ?? 0n;
  try {
    let mountinfo = '';
    try { mountinfo = readFileSync(join(procRoot, 'self/mountinfo'), 'utf8'); }
    catch (error) { if (errno(error) !== 'ENOENT') throw error; }
    for (const line of mountinfo.split('\n')) {
      const [mount, filesystem] = line.split(' - ');
      const fields = mount?.split(' ');
      const fs = filesystem?.split(' ');
      if (fields?.[4] !== '/proc' || fs?.[0] !== 'proc') continue;
      if ([fields[5], fs[2]].join(',').split(',').some(option => /^hidepid=(?!0$|off$).+/.test(option))) {
        throw new Error('/proc hidepid limits holder coverage');
      }
    }
    for (const pid of readdirSync(procRoot)) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      const pidDir = join(procRoot, pid), fdDir = join(pidDir, 'fd');
      try {
        if (lstatSync(pidDir).uid !== uid) continue;
        const stat = readFileSync(join(pidDir, 'stat'), 'utf8');
        const state = /\) ([A-Za-z]) /.exec(stat.slice(stat.lastIndexOf(')')))?.[1];
        if (!state) throw new Error(`invalid process stat for PID ${pid}`);
        if (state === 'Z' || state === 'X') continue;
        const cmdline = () => readFileSync(join(pidDir, 'cmdline'), 'utf8').split('\0').filter(Boolean);
        const sessionIds: string[] = [];
        try {
          for (const fd of readdirSync(fdDir)) {
            let target: string;
            try { target = readlinkSync(join(fdDir, fd)); } catch (error) { if (exited(error)) continue; throw error; }
            if (!target.startsWith(prefix)) continue;
            const id = /^(.+)\.db(?:-wal|-shm)?$/.exec(target.slice(prefix.length))?.[1];
            if (id && id !== '.' && !id.includes('..') && CONVERSATION_ID_RE.test(id)) sessionIds.push(id);
          }
        } catch (error) {
          if (errno(error) !== 'EACCES') throw error;
          const targetCapPrm = capPermitted(join(pidDir, 'status'));
          const privileged = lstatSync(fdDir).uid !== uid || (targetCapPrm !== null && (targetCapPrm & ~selfCapPrm) !== 0n);
          if (!privileged) throw error;
          const comm = readFileSync(join(pidDir, 'comm'), 'utf8').trim();
          if (!comm || [comm, ...cmdline()].some(value => /agy|antigravity/i.test(value))) throw error;
          continue; // Non-dumpable or capability-privileged non-AGY helper (e.g. ssh-agent, systemd --user).
        }
        if (!sessionIds.length) continue;
        const argv = cmdline();
        if (!argv.length) throw new Error(`missing command line for holder PID ${pid}`);
        if (!argv.includes('acp') && !argv.includes('--worker')) for (const id of sessionIds) externalCliSessionIds.add(id);
      } catch (error) {
        if (errno(error) === 'ESRCH' || (errno(error) === 'ENOENT' && !lstatSync(pidDir, { throwIfNoEntry: false }))) continue;
        return unverified(error);
      }
    }
    return { status: 'verified', externalCliSessionIds };
  } catch (error) { return unverified(error); }
}

function openAndValidate(path: string) {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('runtime observation log must be a regular file');
    fchmodSync(fd, 0o600);
    return { fd, size: stat.size };
  } catch (error) { closeSync(fd); throw error; }
}

export class RuntimeObservationShadow {
  private readonly hosted = new Map<string, HostedState>();
  private readonly latest = new Map<string, { signature: string; record: ShadowDiffRecord; unresolved: { turn: boolean; external: boolean } }>();
  private readonly stats: ShadowSweepSummary = { sweeps: 0, compared: 0, transitions: 0, written: 0, errors: 0 };
  private lastSweepAt: number | undefined;

  constructor(private readonly options: RuntimeObservationShadowOptions) {}

  record(event: HostedRuntimeEvent): void {
    switch (event.source) {
      case 'hosted_attach': this.recordHostedAttach(event); break;
      case 'hosted_observation': this.recordHostedObservation(event); break;
      case 'disconnect': this.recordHostedDisconnect(event.sessionId); break;
      case 'reset': this.recordHostedReset(event.sessionId); break;
    }
  }

  recordHostedAttach(event: Attach): void {
    const prior = this.hosted.get(event.sessionId);
    const now = event.observedAt ?? Date.now();
    const replay = 'replayFromSeq' in event;
    const contiguous = replay && prior?.instanceId === event.instanceId && prior.seq === event.replayFromSeq;
    const state: HostedState = {
      instanceId: event.instanceId, seq: event.seq, hostAlive: true, lastHostAliveAt: now,
      baseline: !replay || (contiguous && prior.baseline),
      activeTurnId: replay ? (contiguous ? prior.activeTurnId : null) : event.activeTurnId,
      lastTurnEvidenceAt: replay ? (contiguous ? prior.lastTurnEvidenceAt : null) : now,
    };
    if (replay) for (const observation of event.replayedEvents) {
      if (observation.type === 'turn') this.applyTurn(state, observation.turn, now);
    }
    this.hosted.set(event.sessionId, state);
  }
  recordHostedObservation(event: Observation): void {
    const now = event.observedAt ?? Date.now();
    let state = this.hosted.get(event.sessionId);
    if (state?.instanceId === event.instanceId && state.seq >= event.seq) return;
    if (state?.instanceId !== event.instanceId || event.seq !== state.seq + 1) {
      state = { instanceId: event.instanceId, seq: event.seq, activeTurnId: null, baseline: false, hostAlive: false,
        lastHostAliveAt: now, lastTurnEvidenceAt: null };
      this.hosted.set(event.sessionId, state);
    }
    state.seq = event.seq;
    state.lastHostAliveAt = now;
    if (event.turn) this.applyTurn(state, event.turn, now);
  }
  private applyTurn(state: HostedState, turn: NonNullable<Observation['turn']>, now: number): void {
    state.lastTurnEvidenceAt = now;
    if (turn.status === 'running') state.activeTurnId = turn.turnId;
    else if (isTerminalTurn(turn.status) && state.activeTurnId === turn.turnId) state.activeTurnId = null;
  }
  recordHostedDisconnect(id: string): void {
    const state = this.hosted.get(id);
    if (state) state.hostAlive = false;
  }

  recordHostedReset(id: string): void { this.hosted.delete(id); }
  getStats(): ShadowSweepSummary { return { ...this.stats }; }
  getLatestDiffs(): ShadowDiffRecord[] { return structuredClone([...this.latest.values()].map(value => value.record)); }

  sweep(deps: SweepDeps, now = Date.now()): void {
    if (this.lastSweepAt !== undefined && now - this.lastSweepAt < (this.options.minIntervalMs ?? 60_000)) return;
    this.lastSweepAt = now;
    this.stats.sweeps++;
    try {
      const sessions = deps.store.listSessions();
      const ids = new Set(sessions.map(session => session.sessionId));
      for (const id of this.hosted.keys()) if (!ids.has(id)) this.hosted.delete(id);
      for (const id of this.latest.keys()) if (!ids.has(id)) this.latest.delete(id);
      let holders: AgyHolderScanResult = skippedHolders;
      if (sessions.some(session => session.native.provider === 'agy')) {
        holders = scanVerifiedAgyHolders(this.options.conversationsDir, this.options.procRoot);
        if ('error' in holders) this.report(holders.error);
      }
      for (const session of sessions) {
        try {
          this.compare(session, deps, session.native.provider === 'agy' ? holders : skippedHolders, now);
          this.stats.compared++;
        } catch (error) { this.report(error); }
      }
    } catch (error) { this.report(error); }
  }
  private compare(session: Session, deps: SweepDeps, holders: AgyHolderScanResult, now: number): void {
    const { sessionId } = session;
    const turns = deps.store.listTurns(sessionId);
    const running = turns.filter(turn => turn.status === 'running').map(turn => turn.turnId).sort();
    const queued = turns.filter(turn => turn.status === 'queued').map(turn => turn.turnId).sort();
    const evidence = this.hosted.get(sessionId);
    // A durable retirement invalidates even a previously continuous live baseline.
    const hosted = evidence && !deps.store.getHostedRetirement?.(sessionId) ? evidence : undefined;
    const cursor = hosted && deps.store.getHostedCursor(sessionId);
    const observed = hosted?.baseline && hosted.hostAlive && cursor?.instanceId === hosted.instanceId &&
      cursor.lastSeq === hosted.seq && !deps.store.isDetached(sessionId);
    const active = observed ? hosted.activeTurnId : null;
    const role = session.status === 'read_only' ? deps.store.latestMessageRole(sessionId) : null;
    const legacyExternal = isExternallyWorkingState(session, turns, role === 'system' ? null : role, now);
    const age = session.updatedAt ? now - Date.parse(session.updatedAt) : NaN;
    const recent = Number.isFinite(age) && age >= 0 && age < 120_000;
    const hasHolder = holders.externalCliSessionIds.has(session.native.nativeSessionId);
    const present = hasHolder ? true : holders.status === 'verified' ? false : null;
    const fresh = present === null ? null : present && recent;
    const turnDiffKind = !observed ? 'unknown' : active === null
      ? (running.length || queued.length ? 'legacy_zombie_turn' : 'match')
      : (!running.length && !queued.length ? 'observed_only' : !running.includes(active) ? 'both_active_different_turn'
        : running.length > 1 || queued.length > 0 ? 'legacy_zombie_turn' : 'match');
    const externalDiffKind = holders.status === 'unsupported_provider' ? 'unsupported_provider'
      : fresh === null ? 'unknown' : fresh === legacyExternal ? 'match' : legacyExternal ? 'legacy_only' : 'observed_only';
    const previous = this.latest.get(sessionId);
    const turnDiffers = turnDiffKind !== 'unknown' && turnDiffKind !== 'match';
    const externalDiffers = externalDiffKind === 'legacy_only' || externalDiffKind === 'observed_only';
    const unresolved = { turn: turnDiffers || (turnDiffKind === 'unknown' && previous?.unresolved.turn === true),
      external: externalDiffers || (externalDiffKind === 'unknown' && previous?.unresolved.external === true) };
    const divergent = turnDiffers || externalDiffers;
    const status = divergent ? 'divergence' : unresolved.turn || unresolved.external ? 'unknown' : 'match';
    const certainty = observed ? 'observed' : 'unknown';
    const instanceId = hosted?.instanceId ?? null;
    const signature = JSON.stringify([sessionId, turnDiffKind, running, queued, active, instanceId, certainty,
      externalDiffKind, holders.status]);
    if (previous?.signature === signature || (!divergent && (!previous || previous.record.status === 'match'))) return;
    const record: ShadowDiffRecord = {
      sessionId, status, turnDiffKind, externalDiffKind, certainty, instanceId, activeTurnId: active,
      observedAt: hosted?.lastHostAliveAt ?? null, lastTurnEvidenceAt: hosted?.lastTurnEvidenceAt ?? null,
      sweptAt: now, legacyRunningTurnIds: running, legacyQueuedTurnIds: queued,
      legacyExternallyWorking: legacyExternal, externalHolderStatus: holders.status, externalCliHolderPresent: present,
      externalCliRecentWork: recent, externalCliFresh: fresh,
    };
    this.append(record);
    this.latest.set(sessionId, { signature, record, unresolved });
    this.stats.transitions++;
    this.stats.written++;
  }
  private append(record: ShadowDiffRecord): void {
    const { logPath, maxBytes = 2 * 1024 * 1024 } = this.options;
    const line = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(line);
    if (!Number.isSafeInteger(maxBytes) || bytes > maxBytes) throw new Error('runtime observation record exceeds log limit');
    let { fd, size } = openAndValidate(logPath);
    try {
      if (size + bytes > maxBytes) {
        closeSync(fd);
        fd = -1;
        try {
          if (size > maxBytes) unlinkSync(logPath);
          else renameSync(logPath, logPath + '.1');
        } catch (error) { if (errno(error) !== 'ENOENT') throw error; }
        ({ fd, size } = openAndValidate(logPath));
        if (size + bytes > maxBytes) throw new Error('runtime observation log changed during rotation');
      }
      try { writeFileSync(fd, line); }
      catch (error) { ftruncateSync(fd, size); throw error; }
    } finally { if (fd !== -1) closeSync(fd); }
  }

  private report(error: unknown): void {
    this.stats.errors++;
    try {
      if (this.options.onError) this.options.onError(error);
      else process.stderr.write(`runtime observation shadow: ${String(error)}\n`, () => {});
    } catch { /* Diagnostics cannot affect the runtime. */ }
  }
}
