import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AgyAdapter } from '../src/unified/agy/adapter.js';
import { AgyCatalog } from '../src/unified/agy/catalog.js';
import { readAgyNativeStepActivity, scanAgySessionHolders } from '../src/unified/agy/process-guard.js';
import { readReadonlyAgyLiveTurn } from '../src/unified/agy/readonly-live-turn.js';
import { collectAgyStatusSnapshot } from '../src/unified/agy/session-status.js';
import { UnifiedStore } from '../src/unified/store.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { AdapterSessionHostRunner, type NativeRunnerState } from '../src/unified/session-host/hosted-port.js';
import { commandDigest, json, nonce, type HostRef } from '../src/unified/session-host/protocol.js';
import { SessionHostServer } from '../src/unified/session-host/server.js';
import type { PlatformPort } from '../src/unified/adapter.js';
import type { Session, Turn } from '../src/unified/contracts.js';
import { UnifiedRuntime } from '../src/unified/runtime.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createAgyNativeDb(conversationsDir: string, id: string, steps: Array<[number, number, number]>): void {
  mkdirSync(conversationsDir, { recursive: true });
  const db = new DatabaseSync(join(conversationsDir, `${id}.db`));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)');
    const ins = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    for (const [idx, stepType, status] of steps) ins.run(idx, stepType, status);
  } finally {
    db.close();
  }
}

function createSummariesDb(path: string, rows: Array<{ id: string; title: string; project: string; status: string; notFullyIdle: number }>): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
      project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
      battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER,
      last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, group_id TEXT
    )`);
    const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const now = new Date().toISOString();
    for (const r of rows) {
      ins.run(
        r.id, r.title, '', 10, now, JSON.stringify([pathToFileURL(r.project).href]),
        r.status, 'cli', '', '', '', 0, '', '', r.notFullyIdle, 0, now, 1, 'antigravity-cli', '',
      );
    }
  } finally {
    db.close();
  }
}

test('AGY presence/*.lock holder detection and native conversations/<id>.db step truth', () => {
  const dir = makeTempDir('agy-native-truth-');
  try {
    const appDir = join(dir, 'antigravity-cli');
    const convDir = join(appDir, 'conversations');
    const presDir = join(appDir, 'presence');
    const brainDir = join(appDir, 'brain');
    const procRoot = join(dir, 'proc');
    const project = join(dir, 'project');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(presDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(project, { recursive: true });

    const cliRunningId = '11111111-1111-4111-8111-111111111111';
    const ghostRunningId = '22222222-2222-4222-8222-222222222222';
    const acpHeldId = '33333333-3333-4333-8333-333333333333';

    createAgyNativeDb(convDir, cliRunningId, [[1, 14, 3], [2, 15, 8]]); // 8 = GENERATING
    createAgyNativeDb(convDir, ghostRunningId, [[1, 14, 3], [2, 15, 3]]); // 3 = DONE
    createAgyNativeDb(convDir, acpHeldId, [[1, 14, 3], [2, 132, 2]]); // 2 = RUNNING

    // Fake /proc: PID 42001 is interactive TUI `agy` holding ONLY presence/<id>.lock (no .db fd)
    mkdirSync(join(procRoot, '42001', 'fd'), { recursive: true });
    writeFileSync(join(procRoot, '42001', 'cmdline'), 'agy\0');
    symlinkSync('/dev/pts/3', join(procRoot, '42001', 'fd', '0'));
    symlinkSync(join(presDir, `${cliRunningId}.lock`), join(procRoot, '42001', 'fd', '12'));

    // Fake /proc: PID 42002 is bridge `agy acp --worker` holding conversations/<id>.db
    mkdirSync(join(procRoot, '42002', 'fd'), { recursive: true });
    writeFileSync(join(procRoot, '42002', 'cmdline'), '/home/u/.gemini/bin/agy\0acp\0--worker\0');
    symlinkSync(join(convDir, `${acpHeldId}.db`), join(procRoot, '42002', 'fd', '15'));

    const holders = scanAgySessionHolders(convDir, procRoot);
    assert.equal(holders.get(cliRunningId)?.length, 1);
    assert.equal(holders.get(cliRunningId)?.[0]?.kind, 'external_cli');
    assert.equal(holders.get(cliRunningId)?.[0]?.tty, '/dev/pts/3');
    assert.equal(holders.get(acpHeldId)?.[0]?.kind, 'bridge_acp');
    assert.equal(holders.get(ghostRunningId), undefined);

    assert.equal(readAgyNativeStepActivity(cliRunningId, convDir)?.activeStepCount, 1);
    assert.equal(readAgyNativeStepActivity(cliRunningId, convDir)?.latestActiveStatus, 8);
    assert.equal(readAgyNativeStepActivity(ghostRunningId, convDir)?.activeStepCount, 0);

    const sumDb = join(appDir, 'conversation_summaries.db');
    createSummariesDb(sumDb, [
      // Newer antigravity-cli leaves status='' and not_fully_idle=0 even while running!
      { id: cliRunningId, title: 'CLI Active Research', project, status: '', notFullyIdle: 0 },
      // Ghost stale flag with no holder and DONE native steps must resolve to idle!
      { id: ghostRunningId, title: 'Ghost Stale Session', project, status: '', notFullyIdle: 1 },
      { id: acpHeldId, title: 'Feishu Active Session', project, status: '', notFullyIdle: 0 },
    ]);

    const cliView = readReadonlyAgyLiveTurn(cliRunningId, project, {
      summariesDbPath: sumDb, brainDir, conversationsDir: convDir, scanHolders: () => holders,
    });
    assert.equal(cliView?.running, true);
    assert.equal(cliView?.holder?.kind, 'external_cli');
    assert.equal(cliView?.nativeActiveSteps, 1);

    const ghostView = readReadonlyAgyLiveTurn(ghostRunningId, project, {
      summariesDbPath: sumDb, brainDir, conversationsDir: convDir, scanHolders: () => holders,
    });
    assert.equal(ghostView?.running ?? false, false);

    const statusSnap = collectAgyStatusSnapshot({
      summariesDbPath: sumDb, brainDir, conversationsDir: convDir, scanHolders: () => holders,
    });
    assert.deepEqual(statusSnap.running.map(x => x.sessionId).sort(), [acpHeldId, cliRunningId].sort());
    assert.deepEqual(statusSnap.completed.map(x => x.sessionId), [ghostRunningId]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sticky latches: stale unknown queries/resume and escalated late ops do not block retirement, while active side effects still block', () => {
  const dir = makeTempDir('agy-journal-liveness-');
  try {
    const key = 'a'.repeat(32);
    const journal = new SessionHostJournal(dir, key);
    try {
      journal.beginInstance('inst-1');
      const now = Date.now();
      // 1. Fresh unknown read blocks within grace, unblocks past grace
      const dRead = commandDigest('read', {}, null);
      journal.prepareOperation('op-read', dRead, 'read');
      journal.markOperationSubmitted('op-read');
      journal.markOperationUnknown('op-read', { code: 'outcome_unknown' });
      assert.equal(journal.hasBlockingOperations(now, 60_000), true);
      assert.equal(journal.hasBlockingOperations(now + 120_000, 60_000), false);

      // 2. Stale unknown resume unblocks past grace
      const dRes = commandDigest('resume', {}, null);
      journal.prepareOperation('op-res', dRes, 'resume');
      journal.markOperationSubmitted('op-res');
      journal.markOperationUnknown('op-res', { code: 'outcome_unknown' });
      assert.equal(journal.hasBlockingOperations(now + 120_000, 60_000), false);

      // 3. Late-managed op blocks while waiting_late_result, unblocks once unknown_escalated
      const dLate = commandDigest('input', { text: 'hi' }, null);
      journal.prepareLateOperation({
        operationId: 'op-late', kind: 'input', businessDigest: dLate, wireDigest: dLate,
        instanceId: 'inst-1', rpcDeadlineMs: now + 1000, reconcileDeadlineMs: now + 2000,
      });
      journal.markLateOperationSubmitted('op-late');
      journal.markLateOperationWaiting('op-late');
      assert.equal(journal.hasBlockingOperations(now + 120_000, 60_000), true);
      journal.escalateExpiredLateOperations(now + 3000);
      assert.equal(journal.hasBlockingOperations(now + 120_000, 60_000), false);

      // 4. Legacy unknown side-effect input STILL blocks even past grace!
      const dSide = commandDigest('input', { text: 'legacy' }, null);
      journal.prepareOperation('op-legacy-input', dSide, 'input');
      journal.markOperationSubmitted('op-legacy-input');
      journal.markOperationUnknown('op-legacy-input', { code: 'outcome_unknown' });
      assert.equal(journal.hasBlockingOperations(now + 1_000_000, 60_000), true);
    } finally {
      journal.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sticky latch: lostWork blocks before ACK/grace and clears once idle + ACKed or detached past grace', async () => {
  const dir = makeTempDir('agy-lostwork-liveness-');
  try {
    const key = 'b'.repeat(32);
    const ref: HostRef = ['agy', 'host-1', 'svc-1', 'sess-lw'];
    const nativeRef = { provider: 'agy' as const, hostId: 'host-1', serviceId: 'svc-1', nativeSessionId: 'sess-lw' };
    const journal = new SessionHostJournal(dir, key);
    try {
      journal.beginInstance('inst-prev');
      journal.setStates({
        snapshot: {
          activeTurn: true, pendingInteraction: null, pendingWakeup: false, pendingSubagent: false,
          residual: 'none',
          data: { session: null, turns: [], messages: [], interactions: [], toolProgress: [], activeTurnId: 't-old', connectionGeneration: 1, controlGeneration: 1 },
        },
      });
      const fakePort = {
        provider: 'agy',
        hasActiveNativeSession: () => false,
        onObservation: () => () => {},
      } as unknown as PlatformPort;
      class TestRunner extends AdapterSessionHostRunner {
        protected inspect(): NativeRunnerState {
          return { activeTurnId: null, hasResidual: false, residualUnknown: false, pendingWakeup: false, pendingSubagent: false };
        }
      }
      const runner = new TestRunner(fakePort, nativeRef, { lostWorkGraceMs: 50 });
      const server = new SessionHostServer({
        runtimeDir: join(dir, 'run'), key, ref, instanceId: 'inst-2', releaseDir: dir,
        secret: Buffer.from(nonce(), 'hex'), journal, runner,
      });
      await server.listen();
      try {
        // Safety: immediately after crash-start, residual='unknown' blocks retirement
        assert.equal(server.getRetirementBlocker(), 'residual unknown');
        // Liveness: once idle + detached past lostWorkGraceMs, lostWork clears
        runner.onIdleCheck(Date.now() + 200, 0);
        assert.equal(server.getRetirementBlocker(), null);
      } finally {
        await server.close();
      }
    } finally {
      journal.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sticky latch: AgyAdapter hostedWakeups clears after TTL when no subagent, stays alive while delegated subagent active', () => {
  const dir = makeTempDir('agy-wakeup-ttl-');
  try {
    const transport = {
      connected: true, connectionGeneration: 1,
      onNotification: () => () => {}, onServerRequest: () => () => {}, onClose: () => () => {},
    } as unknown as ConstructorParameters<typeof AgyAdapter>[0];
    const catalog = new AgyCatalog({ dbPath: join(dir, 'missing.db'), brainDir: dir });
    const adapter = new AgyAdapter(transport, catalog, 'h', 's', undefined, {
      disableIdleSweep: true, hostedWakeupTtlMs: 100,
    });
    const ref = { provider: 'agy' as const, hostId: 'h', serviceId: 's', nativeSessionId: 'conv-w1' };
    const wakeups = (adapter as unknown as { hostedWakeups: Map<string, number> }).hostedWakeups;
    const delegated = (adapter as unknown as { hostedDelegated: Set<string> }).hostedDelegated;
    const now = Date.now();
    wakeups.set('conv-w1', now - 200);
    // Safety: active subagent keeps pendingWakeup alive past TTL
    delegated.add('conv-w1');
    assert.equal(adapter.exportHostedState(ref).pendingWakeup, true);
    // Liveness: once subagent finishes and TTL elapsed, pendingWakeup clears
    delegated.delete('conv-w1');
    assert.equal(adapter.exportHostedState(ref).pendingWakeup, false);
    assert.equal(wakeups.has('conv-w1'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same-instance commitHostedRestore with idle snapshot reconciles zombie running turn and in_flight outbox', () => {
  const dir = makeTempDir('agy-zombie-reconcile-');
  try {
    const store = new UnifiedStore(join(dir, 'core.sqlite'));
    try {
      const now = new Date().toISOString();
      const session: Session = {
        sessionId: 'sess-1',
        native: { provider: 'agy', hostId: 'h', serviceId: 's', nativeSessionId: 'native-1' },
        title: 'Research Track',
        project: '/home/zhangzy/research',
        status: 'running',
        revision: 1,
        updatedAt: now,
        control: { owner: 's', serviceId: 's', input: 'available', generation: 1, operationId: null, reason: null },
        capabilities: {
          view: { status: 'available' }, send: { status: 'available' }, queue: { status: 'available' },
          steer: { status: 'unsupported', reason: 'unsupported' }, interrupt: { status: 'available' }, handoff: { status: 'available' },
        } as Session['capabilities'],
      };
      const zombieTurn: Turn = {
        turnId: 'turn-zombie', sessionId: 'sess-1', status: 'running', inputId: 'op-zombie',
        startedAt: now, endedAt: null, model: null, outputIds: [],
      };
      store.attachSession(
        { operationId: 'seed-1', idempotencyKey: 'seed-1', targetId: 'sess-1', identity: { source: 'feishu', subject: 'u1' }, expectedRevision: 0, controlGeneration: 0 },
        session, { mode: 'interactive' }, 1,
        { session, turns: [zombieTurn], messages: [], interactions: [] },
      );
      const res = store.commitHostedRestore({
        sessionId: 'sess-1', expectedRevision: store.getSession('sess-1').revision, controlGeneration: 1,
        instanceId: 'inst-1', barrierSeq: 1, releaseDir: dir, coldAttachment: false,
        snapshot: {
          session: { ...session, status: 'idle' },
          turns: [], messages: [], interactions: [], toolProgress: [],
          activeTurnId: null, connectionGeneration: 1, controlGeneration: 1,
          hasResidual: false, residualUnknown: false,
        },
        replayedEvents: [],
        applyObservation: () => {},
      });
      assert.equal(res.applied, true);
      assert.deepEqual(res.activeTurnIds, []);
      assert.equal(store.listTurns('sess-1').find(t => t.turnId === 'turn-zombie')?.status, 'failed');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UnifiedRuntime hosted recovery backoff prevents 50ms self-excitation spin loop', () => {
  const proto = UnifiedRuntime.prototype as unknown as {
    bumpHostedRecoveryBackoff: (this: { hostedRecoveryBackoff: Map<string, { attempts: number; nextAt: number }> }, id: string, now?: number) => void;
    isHostedRecoveryDue: (this: { hostedRecoveryBackoff: Map<string, { attempts: number; nextAt: number }> }, id: string, now?: number) => boolean;
  };
  const state = { hostedRecoveryBackoff: new Map<string, { attempts: number; nextAt: number }>() };
  const t0 = 1_000_000;
  assert.equal(proto.isHostedRecoveryDue.call(state, 's1', t0), true);
  proto.bumpHostedRecoveryBackoff.call(state, 's1', t0);
  assert.equal(proto.isHostedRecoveryDue.call(state, 's1', t0 + 999), false);
  assert.equal(proto.isHostedRecoveryDue.call(state, 's1', t0 + 1000), true);
  proto.bumpHostedRecoveryBackoff.call(state, 's1', t0 + 1000);
  assert.equal(proto.isHostedRecoveryDue.call(state, 's1', t0 + 2999), false);
  assert.equal(proto.isHostedRecoveryDue.call(state, 's1', t0 + 3000), true);
  for (let i = 0; i < 6; i++) proto.bumpHostedRecoveryBackoff.call(state, 's1', t0 + 3000);
  assert.equal(state.hostedRecoveryBackoff.get('s1')?.nextAt, t0 + 3000 + 60_000);
});
