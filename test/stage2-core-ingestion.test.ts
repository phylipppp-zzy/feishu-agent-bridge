import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import { payloadDigest, messageEvidenceDigest, type Message, type MessageDeliveryMeta, type Session, type Turn } from '../src/unified/contracts.js';
import { hostedProjection } from '../src/unified/hosted-restore.js';
import { UnifiedCore } from '../src/unified/service.js';
import { UnifiedStore, decodeCursor, type HistoryRefreshOptions } from '../src/unified/store.js';
import type { HostedAttachment, HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { sessionKey } from '../src/unified/session-host/protocol.js';
import { idleRunnerState, parseRunnerState } from '../src/unified/session-host/server.js';

const ref = { provider: 'agy', hostId: 'host', serviceId: 'agy', nativeSessionId: 'native' } as const;
const hostRef = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const;
const id = 'mapped-session';
const identity = { source: 'feishu', subject: 'owner' };
const message = (messageId: string, turnId: string, text: string, role: Message['role'] = 'assistant'): Message =>
  ({ messageId, turnId, sessionId: ref.nativeSessionId, role, blocks: [{ type: 'text', text }], sequence: 1, revision: 1, final: true, source: 'agy' });
const turn = (turnId: string): Turn => ({ turnId, sessionId: ref.nativeSessionId, status: 'completed', inputId: null, startedAt: null, endedAt: null, model: null, outputIds: [] });
const blocks = (text: string): Message['blocks'] => [{ type: 'text', text }];
const observation = (value: Message, connectionGeneration = 0): Extract<PlatformObservation, { type: 'message' }> => ({ type: 'message', ref, message: value, connectionGeneration });

function fixture(t: TestContext, status: Session['status'] = 'idle') {
  const dir = mkdtempSync(join(tmpdir(), 'stage2-core-')), path = join(dir, 'core.sqlite');
  const session: Session = {
    sessionId: id, native: ref, project: dir, title: 'Fixture', status, revision: 0,
    control: { serviceId: ref.serviceId, owner: status === 'read_only' ? null : ref.serviceId, generation: 0, input: status === 'read_only' ? 'unavailable' : 'available', operationId: null, reason: null },
    capabilities: { view: { status: 'available' }, steer: { status: 'unsupported' } } as Session['capabilities'],
  };
  let store = new UnifiedStore(path);
  store.insertSession(session);
  let core = new UnifiedCore(store, [{ provider: 'agy', onObservation: () => () => {} } as unknown as PlatformPort], () => true);
  t.after(() => { core.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const context = (operationId: string) => ({ operationId, idempotencyKey: operationId, targetId: id, expectedRevision: store.getSession(id).revision, controlGeneration: store.getSession(id).control.generation, identity });
  const history = (messages: Message[], turns: Turn[] = []) => ({ session: { ...session, sessionId: ref.nativeSessionId }, messages, turns, interactions: [] });
  return {
    dir, path, session, context, history,
    get store() { return store; }, get core() { return core; },
    reopen(port?: PlatformPort) { core.close(); store.close(); store = new UnifiedStore(path); core = new UnifiedCore(store, port ? [port] : [], () => true); },
    enableHosting() { store.attachSession(context('interactive'), { ...session, control: { ...session.control, generation: 1 } }, { mode: 'interactive' }, 0); },
    refresh(messages: Message[], options?: HistoryRefreshOptions, turns: Turn[] = []) { assert.equal(store.applyHistoryRefresh(store.getSession(id), 0, history(messages, turns), options), true); },
    meta: (messageId: string) => store.snapshot(id).value.messageDeliveryMeta![messageId]!,
  };
}

type Fixture = ReturnType<typeof fixture>;
type Delivery = readonly [MessageDeliveryMeta['origin'], boolean | null, MessageDeliveryMeta['basis']];
const historyOnly = ['transcript_backfill', false, 'history_only'] as const;
const liveDelivery = ['live', true, 'live_observation'] as const;
const snapshotOnly = ['snapshot_reconcile', false, 'snapshot_only'] as const;
const pending = ['snapshot_reconcile', false, 'pending_live_reconcile'] as const;
const journalDelivery = ['snapshot_reconcile', true, 'hosted_journal_evidence'] as const;

function checkMsg(f: Fixture, messageId: string, text: string, [origin, eligible, basis]: Delivery, seq?: number) {
  assert.deepEqual(f.store.findMessage(id, messageId)?.blocks, blocks(text), messageId);
  const meta = f.meta(messageId);
  assert.deepEqual([meta.origin, meta.deliveryEligible, meta.basis], [origin, eligible, basis], messageId);
  if (eligible) assert.ok(Number.isSafeInteger(meta.eligibleEventSeq) && meta.eligibleEventSeq! > 0, messageId);
  if (!eligible || seq !== undefined) assert.equal(meta.eligibleEventSeq, seq ?? null, messageId);
  return meta.eligibleEventSeq!;
}

async function checkHistory(f: Fixture, ...ids: string[]) {
  assert.deepEqual((await f.core.readHistory(id, { limit: 100 })).items.map(row => row.messageId), ids);
}
test('AGY step/line history is readable and provider metadata cannot grant eligibility', async t => {
  const f = fixture(t);
  const rows = [message('old-user', 'step-1', 'old question', 'user'), message('old-reply', 'line-2', 'old answer')];
  const observed = { ...f.history(rows), messageDeliveryMeta: { 'old-reply': {
    origin: 'live', deliveryEligible: true, eligibleEventSeq: 99, basis: 'live_observation', updatedAt: 'provider-value',
  } as const } };
  assert.equal(f.store.applyHistoryRefresh(f.session, 0, observed), true);
  await checkHistory(f, 'old-user', 'old-reply');
  checkMsg(f, 'old-user', 'old question', historyOnly);
  checkMsg(f, 'old-reply', 'old answer', historyOnly);
});
test('AGY live echo enriches the canonical reply without a second eligibility event', async t => {
  const f = fixture(t);
  f.enableHosting();
  const user = message('user', 'live-turn', 'question', 'user');
  const reply = message('reply', 'live-turn', 'answer');
  await f.core.observe(observation(user));
  await f.core.observe(observation(reply));
  const userSeq = checkMsg(f, 'user', 'question', liveDelivery);
  const replySeq = checkMsg(f, 'reply', 'answer', liveDelivery);
  merge(f, barrier(hostedState(f, [message('echo-user', 'step-1', 'question', 'user'),
    message('echo-reply', 'line-2', 'answer with detail'), user, reply]), 'host', 1, [entry(observation(reply))]));
  await checkHistory(f, 'user', 'reply');
  const cursor = f.store.snapshot(id).cursor;
  await f.core.observe(observation({ ...reply, revision: 20 }));
  assert.equal(f.store.snapshot(id).cursor, cursor);
  checkMsg(f, 'user', 'question', liveDelivery, userSeq);
  checkMsg(f, 'reply', 'answer with detail', liveDelivery, replySeq);
});
for (const scenario of ['later matching reply', 'divergent body', 'live user only'] as const) {
  test(`AGY reconciliation preserves history for ${scenario}`, async t => {
    const f = fixture(t);
    const liveUser = message('live-user', 'live-turn', 'same prompt', 'user');
    const liveReply = message('live-reply', 'live-turn', 'matching answer');
    const nativeUser = message('first-user', 'step-1', 'same prompt', 'user');
    const nativeReply = message('first-reply', 'line-2', 'different answer');
    await f.core.observe(observation(liveUser));
    if (scenario !== 'live user only') await f.core.observe(observation(liveReply));
    const rows = [nativeUser, nativeReply];
    if (scenario === 'later matching reply') {
      rows.push(message('second-user', 'step-3', 'same prompt', 'user'),
        message('second-reply', 'line-4', 'matching answer enriched'));
    }
    f.refresh(rows);
    const userOnly = scenario === 'live user only';
    await checkHistory(f, ...(userOnly ? ['live-user', 'first-reply'] : ['live-user', 'live-reply', 'first-user', 'first-reply']));
    checkMsg(f, 'live-user', 'same prompt', liveDelivery);
    if (!userOnly) {
      checkMsg(f, 'live-reply', scenario === 'later matching reply' ? 'matching answer enriched' : 'matching answer', liveDelivery);
      checkMsg(f, 'first-user', 'same prompt', historyOnly);
    }
    const conflict = '[对账冲突：原生回复与本地记录内容分歧，已保留双方来源]\n\n';
    checkMsg(f, 'first-reply', (scenario === 'divergent body' ? conflict : '') + 'different answer', historyOnly);
  });
}

function barrier(live: HostedLiveSnapshot, instanceId: string, barrierSeq: number,
  events: NonNullable<HostedAttachment['snapshot']>['events'] = []): HostedAttachment {
  return { mode: 'snapshot', instanceId, releaseDir: '/release', barrierSeq, replayedEvents: [],
    connectionGeneration: 70, controlGeneration: 80,
    snapshot: { snapshotId: 'barrier', ref: hostRef, barrierSeq, events, state: { ...idleRunnerState, data: live } } };
}

const entry = (observation: PlatformObservation, seq = 1, instanceId = 'host') =>
  ({ seq, instanceId, terminal: true, observation });
const hostedState = (f: Fixture, messages: Message[], turns: Turn[] = [], connectionGeneration = 0): HostedLiveSnapshot =>
  ({ ...f.history(messages, turns), activeTurnId: null, connectionGeneration, controlGeneration: 1,
    toolProgress: [], hasResidual: false, residualUnknown: false });

function merge(f: Fixture, attachment: HostedAttachment) {
  const session = f.store.getSession(id);
  const { instanceId, barrierSeq, releaseDir } = attachment;
  const projection = hostedProjection(session, attachment, f.store.getHostedCursor(id));
  assert.equal(f.store.commitHostedRestore({ ...projection, sessionId: id, expectedRevision: session.revision,
    controlGeneration: session.control.generation, instanceId, barrierSeq, releaseDir, applyObservation: () => assert.fail() }).applied, true);
}
test('offline AGY final is durable before ACK, including bridge reopen and host journal renumbering', async t => {
  const f = fixture(t, 'running');
  f.enableHosting();
  const final = message('offline-final', 'live-turn', 'finished while offline');
  const stale = message('stale-generation', 'stale-turn', 'stale callback');
  const finished = turn('live-turn');
  const prompt = message('live-prompt', 'live-turn', 'question for offline turn', 'user');
  f.refresh([prompt]);
  const live = hostedState(f, [
    message('old-user', 'step-1', 'old prompt', 'user'), message('old-reply', 'line-2', 'old reply'),
    message('echo-user', 'step-3', 'question for offline turn', 'user'),
    message('echo-reply', 'line-4', 'finished while offline with detail'), prompt, final, stale,
  ], [finished], 2);
  live.session = { ...live.session!, status: 'idle', control: { ...live.session!.control, generation: 1 } };
  const journal = new SessionHostJournal(f.dir, sessionKey(hostRef));
  t.after(() => journal.close());
  let instanceId = 'host-1';
  let lastSeq = 12;
  let loseAck = true;
  journal.beginInstance(instanceId);
  const partial = { ...final, final: false, blocks: blocks('unfinished') };
  const events: PlatformObservation[] = [
    observation(partial, 1), observation(stale, 27), observation(final, 1), observation(partial, 1),
    { type: 'turn', ref, turn: finished, connectionGeneration: 1 },
    { type: 'connection', ref, connectionGeneration: 2 }, observation(stale, 1),
  ];
  for (const [i, event] of events.entries()) {
    journal.recordUnackedEvent({ instanceId, seq: lastSeq - events.length + i + 1, observation: event,
      terminal: event.type === 'turn' || (event.type === 'message' && event.message.final) }, { ...idleRunnerState, data: live });
  }
  const offsets: number[] = [];
  const port = {
    setHostedGenerationOffset(_ref: typeof ref, offset: { connection: number } | null) { if (offset) offsets.push(offset.connection); },
    provider: 'agy', hostedContinuity: true, onObservation: () => () => {},
    probe: async () => ({ status: 'alive', instanceId, nativeActive: true }),
    attachHosted: async () => barrier(parseRunnerState(journal.getState('snapshot')).data as HostedLiveSnapshot, instanceId,
      lastSeq, journal.listUnackedEvents(instanceId, lastSeq)),
    async commitAck(_ref: typeof ref, seq: number) {
      const reader = new UnifiedStore(f.path);
      try {
        const snapshot = reader.snapshot(id);
        assert.deepEqual(reader.getHostedCursor(id), { instanceId, lastSeq: seq, releaseDir: '/release' });
        const meta = snapshot.value.messageDeliveryMeta![final.messageId]!;
        assert.ok(meta.eligibleEventSeq! <= decodeCursor(snapshot.cursor, id));
        const logged = reader.subscribeEvents(id, reader.initialCursor(id), 100);
        assert.equal(logged.status, 'events');
        assert.deepEqual(logged.events.filter(event => event.objectId === final.messageId).map(event => event.sequence),
          [meta.eligibleEventSeq]);
        assert.equal(snapshot.value.turns?.[0]?.status, 'completed');
      } finally { reader.close(); }
      if (loseAck) throw new Error('ACK lost after Core commit');
      journal.ackUpTo(instanceId, seq);
    },
  } as unknown as PlatformPort;
  f.reopen(port);
  const restore = () => f.core.restoreInteractiveWithOutcome(id, identity, async () => true);
  await assert.rejects(restore(), /ACK lost after Core commit/);
  assert.equal(journal.listUnackedEvents(instanceId).length, events.length);
  const committed = f.store.snapshot(id).cursor;
  await checkHistory(f, 'live-prompt', 'old-user', 'old-reply', 'offline-final', 'stale-generation');
  checkMsg(f, prompt.messageId, 'question for offline turn', historyOnly);
  checkMsg(f, 'old-user', 'old prompt', snapshotOnly);
  checkMsg(f, 'old-reply', 'old reply', snapshotOnly);
  checkMsg(f, 'stale-generation', 'stale callback', pending);
  const finalSeq = checkMsg(f, 'offline-final', 'finished while offline with detail', journalDelivery);
  f.reopen(port);
  await assert.rejects(restore(), /ACK lost after Core commit/);
  assert.equal(f.store.snapshot(id).cursor, committed);
  instanceId = 'host-2';
  lastSeq = journal.beginInstance(instanceId);
  loseAck = false;
  assert.equal(await restore(), 'restored');
  assert.equal(offsets.at(-1), 1);
  checkMsg(f, 'offline-final', 'finished while offline with detail', journalDelivery, finalSeq);
  assert.deepEqual(journal.listUnackedEvents(instanceId), []);
  const replacementCursor = f.store.snapshot(id).cursor;
  assert.equal(await restore(), 'restored');
  assert.equal(f.store.snapshot(id).cursor, replacementCursor);
});
test('host projection rejects journal instance, barrier and native reference mismatches', t => {
  const f = fixture(t);
  const msg = message('offline', 'live-turn', 'done');
  const live = hostedState(f, [msg]);
  const valid = entry(observation(msg), 2);
  for (const corrupt of [{ instanceId: 'other' }, { seq: 3 },
    { observation: { ...observation(msg), ref: { ...ref, nativeSessionId: 'other' } } },
    ...['other', '', undefined].map(sessionId => ({ observation: observation({ ...msg, sessionId: sessionId! }) }))]) {
    assert.throws(() => hostedProjection(f.session, barrier(live, 'host', 2, [{ ...valid, ...corrupt }]), null));
  }
  for (const sessionId of ['', undefined]) {
    const broken = { ...live, session: { ...live.session!, sessionId: sessionId! } };
    assert.throws(() => hostedProjection(f.session, barrier(broken, 'host', 2), null));
  }
  const stale = message('stale-g1', 'live-turn', 'stale'), real = message('real-g2', 'live-turn', 'real');
  const projected = hostedProjection(f.session, barrier(hostedState(f, [stale, real], [], 2), 'host', 7, [
    entry(observation(stale, 1), 6), entry(observation(real, 2), 7),
  ]), null);
  assert.deepEqual([...projected.verifiedEvidence.messages.keys()], ['real-g2']);
});
for (const enriched of [false, true]) {
  test(`hosted evidence promotes snapshot-only content in place (enriched: ${enriched})`, t => {
    const f = fixture(t);
    f.enableHosting();
    const msg = message('snapshot-only', 'live-turn', 'already in Core');
    const text = enriched ? 'already in Core with details' : 'already in Core';
    merge(f, barrier(hostedState(f, [{ ...msg, blocks: blocks(text) }]), 'host', 1));
    const before = f.store.snapshot(id);
    checkMsg(f, msg.messageId, text, snapshotOnly);
    const live = hostedState(f, [msg]);
    merge(f, barrier(live, 'host', 2, [entry(observation(msg), 2)]));
    assert.deepEqual(f.store.snapshot(id).value.messages, before.value.messages);
    const seq = checkMsg(f, msg.messageId, text, journalDelivery, decodeCursor(before.cursor, id) + 1);
    const db = new DatabaseSync(f.path);
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT evidence_digest FROM message_delivery_meta').get()?.evidence_digest, messageEvidenceDigest(msg));
    merge(f, barrier(live, 'replacement', 1, [entry(observation(msg), 1, 'replacement')]));
    checkMsg(f, msg.messageId, text, journalDelivery, seq);
  });
}

for (const order of ['snapshot first', 'live first', 'generationless live'] as const) {
  test(`live final and hosted snapshot converge (${order})`, async t => {
    const f = fixture(t, 'running');
    f.enableHosting();
    const msg = message('mixed-order', 'live-turn', 'canonical final');
    const earlier = order === 'generationless live' ? { ...msg, blocks: blocks('snapshot content') } : msg;
    const attachment = barrier(hostedState(f, [earlier]), 'host', 2);
    if (order !== 'live first') {
      merge(f, attachment);
      checkMsg(f, msg.messageId, order === 'generationless live' ? 'snapshot content' : 'canonical final', pending);
    }
    const before = f.store.snapshot(id).cursor;
    await f.core.observe(order === 'generationless live' ? { type: 'message', ref, message: msg } : observation(msg));
    const origin = order === 'live first' ? 'live' : 'snapshot_reconcile';
    checkMsg(f, msg.messageId, 'canonical final', [origin, true, 'live_observation'], decodeCursor(before, id) + 1);
    const committed = f.store.snapshot(id);
    if (order === 'live first') merge(f, attachment);
    if (order === 'live first') assert.deepEqual(f.store.snapshot(id), committed);
    await f.core.observe(observation({ ...msg, final: false, revision: 10 }));
    assert.deepEqual(f.store.snapshot(id), committed);
  });
}
test('matching message sequences do not control partial/final or live content watermarks', async t => {
  const f = fixture(t);
  const partial = message('partial', 'live-turn', 'part');
  const other = message('same-seq', 'other-turn', 'same sequence');
  f.store.putMessage({ ...partial, sessionId: id, final: false }, null);
  f.store.putMessage({ ...other, sessionId: id }, null);
  const earlier = checkMsg(f, 'partial', 'part', liveDelivery);
  f.refresh([{ ...partial, blocks: blocks('history partial'), final: false }]);
  const historySeq = f.store.eventWatermark(id);
  checkMsg(f, 'partial', 'history partial', liveDelivery, earlier);
  await f.core.observe(observation({ ...partial, blocks: blocks('full'), revision: 2 }));
  const final = f.meta('partial').eligibleEventSeq!;
  await f.core.observe(observation({ ...partial, blocks: blocks('full update'), revision: 3 }));
  const updated = f.meta('partial').eligibleEventSeq!;
  assert.ok(earlier < final && final < updated);
  assert.deepEqual(f.store.snapshot(id).value.messages.map(item => item.sequence), [1, 1]);
  const result = f.store.subscribeEvents(id, f.store.initialCursor(id), 100);
  assert.equal(result.status, 'events');
  assert.deepEqual(result.events.filter(event => event.objectId === 'partial').map(event => event.sequence), [historySeq, final, updated]);
});
test('only a proven readonly suffix or tracked partial final can become eligible', async t => {
  const f = fixture(t, 'read_only');
  const partial = { ...message('m1', 'step-5', 'part'), final: false };
  const anchor = message('m2', 'step-6', 'history');
  const tail = message('m3', 'step-7', 'already persisted');
  f.refresh([partial, anchor, tail]);
  const poll = { purpose: 'readonly_poll', continuousBoundaryProven: true, previousKnownMessageIds: new Set(['m1', 'm2']) } as const;
  const overlap = message('overlap', 'step-4', 'partial overlap');
  f.refresh([partial, anchor, overlap], poll);
  checkMsg(f, 'overlap', 'partial overlap', historyOnly);
  const late = message('late', 'step-2', 'old page');
  const appended = message('appended', 'step-8', 'new reply');
  assert.equal(await f.core.refreshReadOnlySession(id, f.history([partial, anchor, overlap, late, tail, appended]), poll), true);
  const appendDelivery = ['transcript_backfill', true, 'readonly_continuous_append'] as const;
  const appendSeq = checkMsg(f, 'appended', 'new reply', appendDelivery, f.store.eventWatermark(id));
  checkMsg(f, 'late', 'old page', historyOnly);
  const dup = message('duplicate', 'step-9', 'completed within this batch');
  f.refresh([{ ...partial, final: true, blocks: blocks('complete') }, { ...dup, final: false }, dup],
    { ...poll, continuousBoundaryProven: false });
  assert.ok(checkMsg(f, 'm1', 'complete', ['transcript_backfill', true, 'readonly_partial_final']) > appendSeq);
  checkMsg(f, 'duplicate', 'completed within this batch', historyOnly);
  for (const purpose of ['initial_hydrate', 'interactive_attach', 'interactive_idle_refresh', 'recovery_reread'] as const) {
    const current = f.store.snapshot(id).value.messages.map(row => row.messageId === 'appended' ? { ...row, blocks: blocks(purpose) } : row);
    f.refresh([...current, message(purpose, 'step-10', purpose)], { ...poll, purpose });
    checkMsg(f, purpose, purpose, historyOnly);
    checkMsg(f, 'appended', purpose, appendDelivery, appendSeq);
  }
});
test('an invalid entity owner or cross-session message ID aborts the complete history batch', t => {
  const f = fixture(t);
  const other = { ...f.session, sessionId: 'other', native: { ...ref, nativeSessionId: 'other-native' } };
  f.store.insertSession(other);
  const collision = message('collision', 'live-turn', 'owned elsewhere');
  f.store.putMessage({ ...collision, sessionId: other.sessionId }, null);
  const valid = message('valid', 'step-1', 'would otherwise be written');
  const before = f.store.snapshot(id);
  for (const sessionId of ['bogus', '', undefined]) {
    assert.throws(() => f.refresh([valid, { ...collision, messageId: 'foreign', sessionId: sessionId! }]), /session mismatch/);
    assert.throws(() => f.refresh([valid], {}, [{ ...turn('foreign'), sessionId: sessionId! }]), /session mismatch/);
  }
  assert.throws(() => f.refresh([valid, collision], {}, [turn('valid')]), /belongs to another session/);
  assert.deepEqual(f.store.snapshot(id), before);
  const catalog = f.history([{ ...valid, sessionId: 'catalog-key' }]);
  assert.throws(() => f.store.applyHistoryRefresh(f.session, 0, { ...f.history([{ ...valid, sessionId: '' }]), session: { ...catalog.session, sessionId: '' } }), /entity session mismatch/);
  assert.throws(() => f.store.applyHistoryRefresh(f.session, 0, { ...catalog, session: other }), /source session mismatch/);
  assert.equal(f.store.applyHistoryRefresh(f.session, 0, {
    ...catalog, session: { ...catalog.session, sessionId: 'catalog-key' },
  }), true);
  assert.equal(f.store.findMessage(id, 'valid')?.sessionId, id);
});
test('migration keeps wire bytes/digest and reports legacy messages with unknown eligibility', t => {
  const f = fixture(t);
  const msg = { ...message('legacy', 'line-7', 'old reply'), sessionId: id, sequence: 17 };
  f.store.attachSession(f.context('import'), { ...f.session, control: { ...f.session.control, generation: 1 } },
    { mode: 'interactive' }, 0, f.history([msg]));
  const db = new DatabaseSync(f.path);
  t.after(() => db.close());
  const readRaw = () => db.prepare('SELECT value FROM messages WHERE id=?').get('legacy')?.value;
  assert.equal(readRaw(), JSON.stringify(msg));
  assert.deepEqual(f.store.snapshot(id).value.historyBaselineMessageIds, ['legacy']);
  db.exec('DROP TABLE message_delivery_meta');
  f.reopen();
  assert.deepEqual(f.meta('legacy'), { origin: 'legacy_unknown', deliveryEligible: null, eligibleEventSeq: null, basis: 'legacy_unknown', updatedAt: '' });
  assert.equal(readRaw(), JSON.stringify(msg));
  assert.equal(payloadDigest(f.store.findMessage(id, 'legacy')), payloadDigest(msg));
  assert.deepEqual(f.store.snapshot(id).value.historyBaselineMessageIds, ['legacy']);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
