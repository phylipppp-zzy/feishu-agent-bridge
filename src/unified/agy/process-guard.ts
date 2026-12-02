import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONVERSATION_ID_RE, expandHomePath } from './catalog-types.js';

export interface AgyNativeStepActivity {
  activeStepCount: number;
  latestActiveStatus: number | null;
  totalSteps: number;
  maxIdx: number | null;
}

const TERMINAL_NATIVE_STEP_STATUSES = '3, 4, 5, 6, 7';

export function defaultAgyPresenceDir(conversationsDir: string = defaultAgyConversationsDir()): string {
  return join(dirname(resolve(expandHomePath(conversationsDir))), 'presence');
}

/**
 * Inspect AGY's authoritative per-conversation SQLite (`conversations/<id>.db`) read-only.
 * Returns null if the file does not exist or cannot be read.
 * Active native step statuses observed in AGY CLI: 2=running, 8=generating, 9=waiting;
 * terminal statuses: 3=done, 4=error, 5=canceled, 6/7=interrupted/cleared.
 */
export function readAgyNativeStepActivity(
  conversationId: string,
  conversationsDir: string = defaultAgyConversationsDir(),
): AgyNativeStepActivity | null {
  if (!conversationId || !CONVERSATION_ID_RE.test(conversationId) || conversationId.includes('..')) {
    return null;
  }
  const dbPath = join(resolve(expandHomePath(conversationsDir)), `${conversationId}.db`);
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    db.exec('PRAGMA query_only = ON');
    const summary = db.prepare('SELECT COUNT(*) AS total, MAX(idx) AS maxIdx FROM steps').get() as
      | { total?: unknown; maxIdx?: unknown }
      | undefined;
    const active = db.prepare(
      `SELECT COUNT(*) AS cnt, MAX(status) AS latestStatus FROM (SELECT status FROM steps WHERE status NOT IN (${TERMINAL_NATIVE_STEP_STATUSES}) ORDER BY idx DESC LIMIT 5)`,
    ).get() as { cnt?: unknown; latestStatus?: unknown } | undefined;
    const latestActive = db.prepare(
      `SELECT status FROM steps WHERE status NOT IN (${TERMINAL_NATIVE_STEP_STATUSES}) ORDER BY idx DESC LIMIT 1`,
    ).get() as { status?: unknown } | undefined;
    const activeStepCount = Number(active?.cnt ?? 0);
    return {
      activeStepCount: Number.isFinite(activeStepCount) ? activeStepCount : 0,
      latestActiveStatus: typeof latestActive?.status === 'number' ? latestActive.status : null,
      totalSteps: Number(summary?.total ?? 0) || 0,
      maxIdx: typeof summary?.maxIdx === 'number' ? summary.maxIdx : null,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export interface ExternalAgyHolder {
  pid: number;
  tty: string;
  cmdline: string;
}

export type ExternalAgyHolderDetector = (sessionId: string) => ExternalAgyHolder | null;

export interface AgySessionHolder extends ExternalAgyHolder {
  kind: 'external_cli' | 'bridge_acp';
  exe?: string;
}

function isBridgeAcpProcess(argv: readonly string[]): boolean {
  return argv.includes('acp') || argv.includes('--worker');
}

export function defaultAgyConversationsDir(brainDir?: string): string {
  if (brainDir) {
    return join(dirname(brainDir), 'conversations');
  }
  return join(homedir(), '.gemini', 'antigravity-cli', 'conversations');
}

export function createProcExternalAgyHolderDetector(
  conversationsDir: string = defaultAgyConversationsDir(),
): ExternalAgyHolderDetector {
  return (sessionId: string): ExternalAgyHolder | null => {
    if (process.platform !== 'linux' || !sessionId || sessionId.includes('/') || sessionId.includes('..')) {
      return null;
    }
    const targetPrefix = `${join(conversationsDir, sessionId)}.db`;
    const presenceTarget = `${join(defaultAgyPresenceDir(conversationsDir), sessionId)}.lock`;
    let pids: string[];
    try {
      pids = readdirSync('/proc');
    } catch {
      return null;
    }
    const selfPid = String(process.pid);
    for (const pidStr of pids) {
      if (pidStr === selfPid || !/^\d+$/.test(pidStr)) continue;
      let fds: string[];
      try {
        fds = readdirSync(`/proc/${pidStr}/fd`);
      } catch {
        continue;
      }
      let matched = false;
      for (const fd of fds) {
        let target: string;
        try {
          target = readlinkSync(`/proc/${pidStr}/fd/${fd}`);
        } catch {
          continue;
        }
        if (target === targetPrefix || target === `${targetPrefix}-wal` || target === `${targetPrefix}-shm` || target === presenceTarget) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      let argv: string[] = [];
      try {
        const raw = readFileSync(`/proc/${pidStr}/cmdline`, 'utf8');
        argv = raw.split('\0').filter(Boolean);
      } catch {
        continue;
      }
      if (!argv.length || isBridgeAcpProcess(argv)) continue;
      let tty = '';
      try {
        const stdinTarget = readlinkSync(`/proc/${pidStr}/fd/0`);
        if (stdinTarget.startsWith('/dev/')) tty = stdinTarget;
      } catch {
        // Ignore unreadable stdin symlink.
      }
      return {
        pid: Number(pidStr),
        tty,
        cmdline: argv.join(' '),
      };
    }
    return null;
  };
}

export function formatExternalAgyHolderError(holder: ExternalAgyHolder): string {
  const ttyNote = holder.tty ? `，${holder.tty}` : '';
  return `本地终端 agy（PID ${holder.pid}${ttyNote}）正打开此会话，请等待当前任务完成并退出终端，或停止该终端进程后再在飞书继续。`;
}

export function scanAgySessionHolders(
  conversationsDir: string = defaultAgyConversationsDir(),
  procRoot = '/proc',
): Map<string, AgySessionHolder[]> {
  const holders = new Map<string, AgySessionHolder[]>();
  if (process.platform !== 'linux') return holders;
  let pids: string[];
  try {
    pids = readdirSync(procRoot);
  } catch {
    return holders;
  }
  const dir = resolve(expandHomePath(conversationsDir));
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  const presenceDir = defaultAgyPresenceDir(dir);
  const presencePrefix = presenceDir.endsWith(sep) ? presenceDir : presenceDir + sep;
  for (const pid of pids) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const pidDir = join(procRoot, pid);
    const fdDir = join(pidDir, 'fd');
    let fds: string[];
    try {
      fds = readdirSync(fdDir);
    } catch {
      continue;
    }
    const sessionIds = new Set<string>();
    let tty = '';
    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(join(fdDir, fd));
      } catch {
        continue;
      }
      if (fd === '0' && target.startsWith('/dev/')) tty = target;
      let id: string | undefined;
      if (target.startsWith(prefix)) {
        id = /^(.+)\.db(?:-wal|-shm)?$/.exec(target.slice(prefix.length))?.[1];
      } else if (target.startsWith(presencePrefix)) {
        id = /^(.+)\.lock$/.exec(target.slice(presencePrefix.length))?.[1];
      }
      if (id && id !== '.' && !id.includes('..') && CONVERSATION_ID_RE.test(id)) sessionIds.add(id);
    }
    if (!sessionIds.size) continue;
    let argv: string[];
    try {
      argv = readFileSync(join(pidDir, 'cmdline'), 'utf8').split('\0').filter(Boolean);
    } catch {
      continue;
    }
    if (!argv.length) continue;
    let exe = '';
    try {
      exe = readlinkSync(join(pidDir, 'exe'));
    } catch {
      // Ignore unreadable /proc/<pid>/exe in synthetic proc roots or restricted environments.
    }
    const holder: AgySessionHolder = {
      pid: Number(pid),
      tty,
      cmdline: argv.join(' '),
      kind: isBridgeAcpProcess(argv) ? 'bridge_acp' : 'external_cli',
      ...(exe ? { exe } : {}),
    };
    for (const id of sessionIds) {
      const existing = holders.get(id);
      if (existing) existing.push(holder);
      else holders.set(id, [holder]);
    }
  }
  return holders;
}
