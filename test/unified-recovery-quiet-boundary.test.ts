import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostedContinuityPort, PlatformObservation } from '../src/unified/adapter.js';
import { payloadDigest, type Interaction, type Message, type Session, type Turn } from '../src/unified/contracts.js';
import type { FeishuPort } from '../src/unified/feishu-channel.js';
import { UnifiedRuntime } from '../src/unified/runtime.js';
import type { HostEvent, HostedLiveSnapshot, HostedObservationHandler } from '../src/unified/session-host/hosted-port.js';
import { idleRunnerState } from '../src/unified/session-host/server.js';
import { encodeCursor } from '../src/unified/store.js';

const identity = { source: 'feishu', subject: 'owner' };
const provider = 'agy';
const generation = 7;
const targets = ['stale', 'active', 'waiting'] as const;
const available = { status: 'available' } as const;
const terminal = (turn: Turn): Turn => ({ ...turn, status: 'completed', endedAt: '2026-12-02T09:00:01Z' });
const message = (sessionId: string, turnId: string, body: string, final = true, messageId = body): Message => ({
  sessionId, turnId, messageId, role: 'assistant', blocks: [{ type: 'text', text: body }],
  sequence: 1, revision: 0, final, source: provider,
});
const env = (destination: string, eventId: string) => ({ destination, eventId, identity });

test('startup and provider reconnect keep stale scoped recovery quiet while delivering live work', async t => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-recovery-quiet-'));
  const coreDb = join(root, 'core.sqlite'), channelDb = join(root, 'channel.sqlite');
  const config = { coreDb, channelDb, hostId: 'host', claudeStateDir: root, claudeServiceId: 'claude',
    codexServiceId: 'codex', codexEndpoint: 'codex-proxy://default', ownerOpenId: identity.subject,
    allowedDestinations: [...targets, 'sibling-topic'], intervalMs: 100, sessionHost: { enabled: true }, taskTopic: { enabled: true },
    approvalPolicy: { enabled: false } };
  const ref = (id: string) => ({ provider, hostId: config.hostId, serviceId: 'acp', nativeSessionId: id } as const);
  const turn = (sessionId: string, turnId: string): Turn => ({
    sessionId, turnId, status: 'running', startedAt: '2026-12-02T09:00:00Z', endedAt: null,
    inputId: null, model: null, outputIds: [],
  });
  const running = turn('active', 'step-1');
  const waiting = turn('waiting', 'step-1');
  const oldTurn = terminal(turn('stale', 'step-1'));
  const oldPending = terminal(turn('stale', 'step-2'));
  const priorText = message('stale', oldTurn.turnId, 'historical answer');
  const oldPartial = message('stale', oldTurn.turnId, 'historical partial', false);
  const approval: Interaction = {
    kind: 'approval', interactionId: 'approval', sessionId: 'waiting', turnId: waiting.turnId,
    nativeRequestId: 'approval-native', connectionGeneration: generation, revision: 0, status: 'awaiting_answer',
    expiresAt: null, toolInputDigest: 'tool', nativeResult: null, tool: 'shell', action: 'review command', scope: 'request',
  };
  const expired: Interaction = { ...approval, sessionId: 'stale', status: 'expired',
    interactionId: 'old-approval', nativeRequestId: 'old-native' };
  const snapshots = new Map<string, HostedLiveSnapshot>();
  for (const id of targets) {
    const turns = id === 'active' ? [running] : id === 'waiting' ? [waiting] : [oldTurn, oldPending];
    const session: Session = {
      sessionId: id, native: ref(id), project: root, title: id, revision: 0,
      status: id === 'active' ? 'running' : id === 'waiting' ? 'waiting_approval' : 'idle',
      control: { serviceId: 'acp', owner: 'acp', operationId: null, generation, input: 'available', reason: null },
      capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
        steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
    };
    snapshots.set(id, { session, turns, interactions: id === 'waiting' ? [approval] : id === 'stale' ? [expired] : [],
      messages: id === 'stale' ? [priorText, oldPartial] : [], activeTurnId: turns.find(v => v.status === 'running')?.turnId ?? null,
      toolProgress: [], connectionGeneration: generation, controlGeneration: generation, hasResidual: false, residualUnknown: false });
  }

  const replay = new Map<string, Array<HostEvent & { terminal: boolean }>>();
  const barrier = new Map<string, number>(targets.map(id => [id, 1]));
  const instance = (id: string) => `same-host-${id}`;
  const tuple = (id: string) => [provider, config.hostId, 'acp', id] as const;
  let notify: HostedObservationHandler | undefined;
  let disconnect: ((native: Session['native']) => void) | undefined;
  const append = (id: string, observation: PlatformObservation): HostEvent & { terminal: boolean } => {
    const seq = barrier.get(id)! + 1;
    barrier.set(id, seq);
    return { instanceId: instance(id), ref: tuple(id), connectionGeneration: generation, seq, lease: 'fixture', observation,
      terminal: observation.type !== 'turn' || observation.turn.status !== 'running' };
  };
  const input: string[] = [];
  const unsupported = async (): Promise<never> => { throw new Error('unexpected provider write'); };
  const platform: HostedContinuityPort = {
    provider, hostedContinuity: true, onObservation: () => () => {},
    setHostedObservationHandler(handler) { notify = handler; },
    setHostedDisconnectHandler(handler) { disconnect = handler; },
    async probe(native) { return { status: 'alive', instanceId: instance(native.nativeSessionId), releaseDir: root }; },
    async attachHosted(native, cursor) {
      const id = native.nativeSessionId;
      assert.equal(cursor?.instanceId, instance(id));
      const data = snapshots.get(id)!;
      const barrierSeq = barrier.get(id)!;
      return { mode: 'snapshot', instanceId: instance(id), releaseDir: root, barrierSeq,
        connectionGeneration: generation, controlGeneration: generation, replayedEvents: [],
        snapshot: { snapshotId: id, ref: tuple(id), barrierSeq, events: replay.get(id) ?? [],
          state: { ...idleRunnerState, activeTurn: data.activeTurnId !== null, data } } };
    },
    async commitAck() {},
    async read(native) {
      const snapshot = snapshots.get(native.nativeSessionId)!;
      return { ...snapshot, session: snapshot.session!, connectionGeneration: generation };
    },
    async list() { return { items: [], nextCursor: null }; },
    async input(_native, mode, blocks, guard) {
      guard.assertCurrent();
      assert.equal(mode, 'new');
      assert.equal(blocks[0]?.type, 'text');
      input.push(blocks[0].text);
      return { status: 'submitted', nativeReference: 'new-turn' };
    },
    async detachHosted() {},
    async listModels() { return []; }, async listArtifacts() { return []; },
    resume: unsupported, create: unsupported, interrupt: unsupported, respond: unsupported,
    updateSettings: unsupported, control: unsupported, readArtifact: unsupported,
  };

  const writes: Array<{ kind: 'send' | 'update' | 'file'; destination: string; id: string; text?: string }> = [];
  const sdkReceipts = new Map<string, string>();
  const deletedDelivery = 'stale-process-attempt';
  const port: FeishuPort = {
    isTopicDestination: () => true, rootMessageId: d => `root-${d}`,
    async lookupDelivery(id) { return id === deletedDelivery ? 'not_sent' : sdkReceipts.has(id) ? 'sent' : 'unknown'; },
    async lookupMessageId(id) { return sdkReceipts.get(id) ?? null; },
    async send(destination, card, id, guard) {
      await guard?.();
      writes.push({ kind: 'send', destination, id, text: card.text });
      const messageId = `message-${writes.length}`;
      sdkReceipts.set(id, messageId);
      return messageId;
    },
    async update(destination, _message, card, id, guard) {
      await guard?.();
      writes.push({ kind: 'update', destination, id, text: card.text });
    },
    async sendFile(destination, _name, _content, id, guard) {
      await guard?.();
      writes.push({ kind: 'file', destination, id });
    },
  };
  const start = () => new UnifiedRuntime(config, port, [platform], { runtimeObservationShadow: false });
  let runtime = start();
  const db = new DatabaseSync(channelDb);
  t.after(async () => {
    db.close();
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const state = (table: string, id: string) => db.prepare(`SELECT state FROM ${table} WHERE delivery_id=?`).get(id)?.state;
  const bindScope = (destination: string) => JSON.stringify(db.prepare(
    'SELECT session_id,binding_id,revision,access_mode FROM channel_bindings WHERE destination=?',
  ).get(destination));

  for (const id of targets) {
    const snapshot = snapshots.get(id)!;
    runtime.store.insertSession(snapshot.session!);
    runtime.store.setConnectionGeneration(id, 0, generation);
    runtime.store.setHostedCursor(id, { instanceId: instance(id), lastSeq: 1 });
    db.prepare("INSERT INTO channel_bindings VALUES (?,?,?,?,?,1,'interactive')").run(id, id, `binding-${id}`, identity.source, identity.subject);
    db.prepare('INSERT INTO channel_cursors VALUES (?,?,?,?)').run(id, id, encodeCursor(id, 0), bindScope(id));
    for (const v of snapshot.turns) runtime.store.observeTurn(v);
    for (const m of snapshot.messages) runtime.store.putMessage(m, null);
    for (const i of snapshot.interactions) {
      runtime.store.insertInteraction({ ...i, status: 'awaiting_answer' });
      if (i.status === 'expired') runtime.store.expireNativeInteraction(i.interactionId, generation, i.nativeRequestId, 'expired');
    }
  }
  runtime.store.insertInteraction({ ...approval, interactionId: 'orphaned-approval', nativeRequestId: 'orphaned-native' });
  const seedCore = new DatabaseSync(coreDb);
  for (const id of targets) seedCore.prepare('INSERT INTO interactive_intent VALUES (?)').run(id);
  seedCore.close();
  const scope = bindScope('stale');
  const oldCreate = `turn-reply:${payloadDigest(['stale', 'stale', scope, oldTurn.turnId])}`;
  db.prepare("INSERT INTO channel_deliveries VALUES (?,'unknown'),('sdk-positive','unknown')").run(oldCreate);
  for (const id of ['old-pending', 'sdk-positive']) db.prepare("INSERT INTO channel_binding_deliveries VALUES (?,?,?,?,?,?,?,'pending')")
    .run(id, id, 'stale', 'stale', scope, JSON.stringify(env('stale', id)), JSON.stringify({ title: 'obsolete', text: 'obsolete', actions: [] }));
  db.prepare('INSERT INTO channel_turn_pending_finalization VALUES (?,?,?,?,?)')
    .run('stale', 'stale', scope, oldPending.turnId, JSON.stringify({ turn: oldPending, tools: [] }));
  db.prepare('INSERT INTO channel_interaction_cards VALUES (?,?,?,?,?,?)').run('stale', 'stale', expired.interactionId, 0, 'old-card', scope);
  db.prepare("INSERT INTO channel_notice_operation_states VALUES ('stale','stale',?,'legacy-op','unknown')").run(scope);
  db.prepare("INSERT INTO channel_notice_operation_cards VALUES ('stale','stale',?,'legacy-op','old-notice-card')").run(scope);
  db.exec(`INSERT INTO task_bindings_v1 VALUES ('task','task-stale',1,'feishu','owner',1,'target',1,'active');
    INSERT INTO task_targets_v1 VALUES ('task','target','agy','host','acp','stale','stale',1,'read_only','active');
    INSERT INTO task_interaction_cards_v1 VALUES ('task','task-stale','target',1,'stale','old-approval',0,1,'old-task-card','');
    INSERT INTO task_deliveries_v1 VALUES ('task-positive','task','target','unknown');`);
  db.prepare("INSERT INTO task_cursors_v1 VALUES ('task','target',1,'stale',?,?)").run(encodeCursor('stale', 0),
    JSON.stringify({ taskId: 'task', rootGeneration: 1, targetId: 'target', targetGeneration: 1, sessionId: 'stale', accessMode: 'read_only' }));
  const now = new Date().toISOString();
  runtime.store.compactEvents('stale', runtime.store.snapshot('stale').cursor);
  runtime.store.appendEvent({ eventId: 'old-notice', sessionId: 'stale', objectId: 'legacy-op', objectRevision: 1,
    type: 'operation.unknown', operationId: 'legacy-op', occurredAt: now, receivedAt: now,
    data: { operationId: 'legacy-op', action: 'submitInput', status: 'unknown', error: null } });
  assert.equal(runtime.store.subscribeEvents('stale', encodeCursor('stale', 0), 100).status, 'snapshot_required');

  await runtime.close();
  runtime = start();
  const automatic = async () => {
    runtime['interactive'].notifyInteraction('stale', expired.interactionId);
    runtime['interactive'].notifyInteraction('waiting', 'orphaned-approval');
    runtime.channel['turnCards']['schedule'](['stale', 'stale', scope, oldPending.turnId], Date.now());
    await delay(10);
    await runtime.flushInteractive();
    await runtime.tick();
  };
  await runtime.restoreBindings();
  assert.equal(runtime.core.didHostedSessionSurvive('active'), true);
  await automatic();
  assert.deepEqual(writes.filter(w => w.destination.endsWith('stale')), []);
  assert.equal(state('channel_binding_deliveries', 'sdk-positive'), 'pending');

  // The same host records the terminal result while the bridge is disconnected.
  const finished = terminal(running);
  const reply = message('active', running.turnId, 'continued result');
  const live = snapshots.get('active')!;
  Object.assign(live, { session: { ...live.session!, status: 'idle' }, turns: [finished], activeTurnId: null, messages: [reply] });
  replay.set('active', [
    append('active', { type: 'message', ref: ref('active'), connectionGeneration: generation, message: reply }),
    append('active', { type: 'turn', ref: ref('active'), connectionGeneration: generation, turn: finished }),
  ]);
  const old = snapshots.get('stale')!;
  const historical = terminal(turn('stale', 'step-99'));
  assert.equal(runtime.store.putMessage({ ...oldPartial, revision: 1,
    blocks: [{ type: 'text', text: 'later proven partial' }] }, 0), true);
  old.turns.push(historical);
  old.messages.push(message('stale', historical.turnId, 'reconnected historical answer'));
  old.messages[1] = { ...message('stale', oldTurn.turnId, 'snapshot-only final', true, oldPartial.messageId), revision: 1 };
  barrier.set('stale', 2);
  sdkReceipts.set('sdk-positive', 'already-sent');
  sdkReceipts.set('task-positive', 'already-sent-task');

  runtime.recordProviderConnection(provider, true);
  runtime.setProviderReady(provider, false);
  for (const id of targets) disconnect?.(ref(id));
  runtime.setProviderReady(provider, true);
  const before = runtime.store.eventWatermark('stale');
  assert.deepEqual((await runtime.restoreProviderAfterReconnect(provider)).restored.sort(), [...targets].sort());
  assert.ok(runtime.store.eventWatermark('stale') > before, 'historical snapshot received new local sequences');
  runtime.store.appendEvent({ eventId: 'old-notice-resolution', sessionId: 'stale', objectId: 'legacy-op', objectRevision: 2,
    type: 'operation.completed', operationId: 'legacy-op', occurredAt: now, receivedAt: now,
    data: { operationId: 'legacy-op', action: 'submitInput', status: 'completed', error: null } });
  await runtime.handleTrusted(env('active', 'new-input'), { action: 'input', text: 'fresh user request', mode: 'new' });
  // Stop projection after Core commits the host result and Feishu input, before either is delivered.
  assert.deepEqual(runtime.channel.pendingInbox('active'), ['new-input']);
  runtime['interactive'].stop();
  await runtime.close();
  assert.ok(!writes.some(w => w.destination === 'active' && w.text?.includes('continued result')));
  db.prepare("INSERT INTO channel_deliveries VALUES (?,'unknown')").run(deletedDelivery);
  runtime = start();
  await runtime.restoreBindings();
  await t.test('deleted startup delivery does not block binding completions', async () => {
    const checks = runtime.channel['startupDeliveryChecks'];
    assert.ok(checks?.has(deletedDelivery));
    const cards = runtime.channel['turnCards'], key = ['stale', 'stale', scope, oldTurn.turnId] as const;
    cards['saveAttempt']([...key], { view: { schema: '2.0', status: 'running', title: '', signature: '',
      delivery: deletedDelivery, dirty: 1 }, plain: false, retryAfter: 0 });
    await cards['putCard']({ key: [...key], turn: oldTurn, tools: [], provider });
    assert.equal(state('channel_deliveries', deletedDelivery), undefined);
    await assert.rejects(runtime.channel.reconcileDelivery(deletedDelivery), /unknown delivery/);
    await runtime.channel.advanceCompleted();
    assert.equal(checks?.has(deletedDelivery), false);
    assert.equal(state('channel_binding_deliveries', 'sdk-positive'), 'completed');
  });
  await automatic();
  assert.deepEqual(input, ['fresh user request']);
  assert.equal(state('channel_binding_deliveries', 'sdk-positive'), 'completed');
  assert.equal(state('channel_deliveries', 'sdk-positive'), 'sent');
  assert.equal(state('task_deliveries_v1', 'task-positive'), 'sent');
  assert.equal(state('channel_binding_deliveries', 'old-pending'), 'pending');
  assert.equal(state('channel_deliveries', 'old-pending'), undefined);
  assert.equal(state('channel_deliveries', oldCreate), 'unknown');
  assert.equal(db.prepare("SELECT cursor FROM channel_cursors WHERE destination='stale'").get()?.cursor,
    runtime.store.snapshot('stale').cursor);

  const next = turn('active', 'new-turn');
  const emit = async (observation: PlatformObservation) => {
    assert.ok(notify);
    await notify(observation, append('active', observation));
  };
  await emit({ type: 'turn', ref: ref('active'), connectionGeneration: generation, turn: next });
  await emit({ type: 'message', ref: ref('active'), connectionGeneration: generation, message: message('active', next.turnId, 'fresh live reply') });
  await emit({ type: 'turn', ref: ref('active'), connectionGeneration: generation, turn: terminal(next) });
  await automatic();
  await runtime.close();
  runtime = start();
  await runtime.restoreBindings();
  await automatic();
  assert.deepEqual(writes.filter(w => w.destination.endsWith('stale')), []);
  assert.equal(writes.filter(w => w.kind === 'send' && w.id.startsWith('interaction:') && w.destination === 'waiting').length, 1);
  for (const text of ['continued result', 'fresh live reply']) {
    assert.equal(writes.filter(w => w.kind === 'send' && w.id.startsWith('turn-reply:') && w.text?.includes(text)).length, 1, text);
  }

  const current = runtime.store.getSession('stale');
  runtime.store.updateSession({ ...current, status: 'read_only', revision: current.revision + 1,
    control: { ...current.control, owner: null, input: 'unavailable' } }, current.revision, current.control.generation);
  runtime.store.quarantineRecovery('stale', 'fixture quarantine', generation);
  assert.equal(runtime.store.recoveryQuarantined('stale'), true);
  old.messages.push(message('stale', historical.turnId, 'authorized disk refresh'));
  assert.equal(await runtime.core.refreshReadOnlySession('stale'), true);
  const history = await runtime.channel.handle(env('stale', 'history'), { action: 'history' });
  assert.match(JSON.stringify(history), /reconnected historical answer/);
  assert.match(JSON.stringify(history), /authorized disk refresh/);
  await runtime.channel.handle(env('stale', 'unbind'), { action: 'unbind' });
  await runtime.channel.handle(env('stale', 'rebind'), { action: 'bind', sessionId: 'stale', mode: 'read_only' });
  assert.notEqual(bindScope('stale'), scope);
  const afterRebind = writes.length;
  await automatic();
  assert.deepEqual(writes.slice(afterRebind).filter(w => w.destination === 'stale'), []);
  assert.equal(await runtime.channel.replayReadonlyHistoryOnce('stale'), true);
  assert.ok(writes.slice(afterRebind).some(w => w.destination === 'stale' && w.kind === 'send' &&
    w.text?.includes('reconnected historical answer')));
  assert.equal(runtime.store.recoveryQuarantined('stale'), true);
  assert.equal(state('channel_deliveries', oldCreate), 'unknown');
  await t.test('hosted verification leaves a healthy sibling reply deliverable', async () => {
    // A binding created after startup has no recovery watermark yet.
    await runtime.channel.handle(env('sibling-topic', 'sibling-bind'), { action: 'bind', sessionId: 'active', mode: 'read_only' });
    const boundary = () => runtime.channel.recoveryBoundary('sibling-topic', 'active', bindScope('sibling-topic'));
    assert.equal(boundary(), undefined);
    const siblingTurn = turn('active', 'sibling-turn'), text = 'healthy sibling reply';
    runtime.store.observeTurn(siblingTurn);
    runtime.store.putMessage(message('active', siblingTurn.turnId, text), null);
    runtime.store.observeTurn(terminal(siblingTurn));
    assert.ok(!writes.some(w => w.text?.includes(text)));
    assert.ok(disconnect);
    disconnect(ref('waiting'));
    assert.equal(runtime.core.isPendingHostedVerification('waiting'), true);
    assert.equal(runtime.core.isPendingHostedVerification('active'), false);
    await runtime.tick();
    assert.equal(writes.filter(w => w.destination === 'sibling-topic' && w.id.startsWith('turn-reply:') && w.text?.includes(text)).length, 1);
    assert.equal(boundary(), undefined);
  });
});
