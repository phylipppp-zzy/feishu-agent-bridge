import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import type { ReadonlyLiveTurnView } from '../src/unified/agy/readonly-live-turn.js';
import type { Message, Session, Turn } from '../src/unified/contracts.js';
import { parseCursorSeqStrict } from '../src/unified/turn-card-delivery.js';
import { FeishuChannel, type FeishuPort } from '../src/unified/feishu-channel.js';
import { hostedProjection } from '../src/unified/hosted-restore.js';
import { matchRegisteredReplyFiles } from '../src/unified/reply-artifacts.js';
import { createIntegratedRuntime } from '../src/unified/runtime.js';
import { UnifiedCore } from '../src/unified/service.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { sessionKey } from '../src/unified/session-host/protocol.js';
import { idleRunnerState, parseRunnerState } from '../src/unified/session-host/server.js';
import { encodeCursor, UnifiedStore } from '../src/unified/store.js';

const id = 'session', identity = { source: 'feishu', subject: 'owner' };
const native = { provider: 'agy', hostId: 'host', serviceId: 'agy', nativeSessionId: 'native' } as const;
const ref = ['agy', 'host', 'agy', 'native'] as const;
const msg = (messageId: string, turnId: string, text = messageId, role: Message['role'] = 'assistant'): Message =>
  ({ messageId, turnId, sessionId: id, role, blocks: [{ type: 'text', text }], sequence: 1, revision: 1, final: true, source: 'agy' });
const finished = (turnId: string): Turn =>
  ({ turnId, sessionId: id, status: 'completed', inputId: null, startedAt: null, endedAt: null, model: null, outputIds: [] });
const observation = (message: Message): PlatformObservation =>
  ({ type: 'message', ref: native, message: { ...message, sessionId: native.nativeSessionId }, connectionGeneration: 0 });

function fixture(t: TestContext, readReadonlyLiveTurn?: () => ReadonlyLiveTurnView | null) {
  const dir = mkdtempSync(join(tmpdir(), 'stage2-delivery-')), coreDb = join(dir, 'core'), channelDb = join(dir, 'channel');
  const session: Session = {
    sessionId: id, native, project: dir, title: 'Fixture', status: 'idle', revision: 0,
    capabilities: Object.fromEntries(['view', 'send', 'queue', 'steer', 'answer', 'approve', 'interrupt', 'handoff', 'files', 'config']
      .map(key => [key, { status: key === 'steer' ? 'unsupported' : 'available' }])) as Session['capabilities'],
    control: { serviceId: 'agy', owner: 'agy', generation: 0, input: 'available', operationId: null, reason: null },
  };
  let store = new UnifiedStore(coreDb);
  store.insertSession(session);
  const platform = { provider: 'agy', onObservation: () => () => {} } as unknown as PlatformPort;
  let core = new UnifiedCore(store, [platform], () => true);
  const output: { destination: string; id: string; text: string; update: boolean }[] = [];
  let fault: 'cli-prompt' | 'turn-reply' | undefined, reconciled: string | undefined;
  const port: FeishuPort = {
    send: async (destination, card, id) => {
      output.push({ destination, id, text: card.text, update: false });
      if (fault && id.startsWith(fault + ':')) {
        if (fault === 'turn-reply') reconciled = id;
        fault = undefined;
        throw new Error('receipt lost');
      }
      return 'card-' + output.length;
    },
    update: async (destination, _cardId, card, id) => { output.push({ destination, id, text: card.text, update: true }); },
    sendFile: async () => {}, lookupDelivery: async id => id === reconciled ? 'sent' : 'unknown',
  };
  const open = () => new FeishuChannel(core, port, async () => true, channelDb, undefined, false,
    readReadonlyLiveTurn ? { readReadonlyLiveTurn } : {});
  let regular = open();
  const close = () => { regular.close(); core.close(); store.close(); };
  const db = new DatabaseSync(channelDb);
  t.after(() => { close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, coreDb, channelDb, port, db, output, session, get core() { return core; }, get store() { return store; },
    get regular() { return regular; },
    reopen() {
      close();
      store = new UnifiedStore(coreDb); core = new UnifiedCore(store, [platform], () => true);
      regular = open();
    },
    bind: (eventId = 'bind', destination = 'regular', sessionId = id) =>
      regular.handle({ identity, destination, eventId }, { action: 'bind', sessionId, mode: 'read_only' }),
    sync: () => regular.sync('regular'),
    refresh: (messages: Message[]) => assert.ok(store.applyHistoryRefresh(store.getSession(id), 0, { session, messages, interactions: [] })),
    loseReceipt(kind: typeof fault) { fault = kind; },
    replies(destination: string, update = false) {
      return output.filter(row => row.destination === destination && row.update === update &&
        /^(turn-reply|task-stream)(?:-update)?:/.test(row.id)).map(row => row.text);
    },
  };
}
test('strict cursor rejects malformed, foreign, negative, unsafe and future cuts', () => {
  for (const cursor of ['garbage', encodeCursor('other', 1), encodeCursor(id, -1), encodeCursor(id, 2 ** 53), encodeCursor(id, 9), encodeCursor(id, 1) + '=']) {
    assert.deepEqual(parseCursorSeqStrict(cursor, id, 8), { ok: false });
  }
  assert.deepEqual(parseCursorSeqStrict(encodeCursor(id, 0), id, 8), { ok: true, seq: 0 });
});
for (const scenario of ['old', 'echo', 'duplicate', 'divergent', 'user-only', 'offline'] as const) {
  test(`AGY per-target delivery oracle — ${scenario}`, async t => {
    const f = fixture(t);
    await f.bind();
    const user = msg('live-user', 'live-turn', 'question', 'user');
    const reply = msg('live-reply', 'live-turn', 'answer');
    const old = msg('old-user', 'step-1', 'question', 'user');
    const other = msg('old-reply', 'line-2', 'divergent response');
    if (scenario === 'offline') {
      const control = f.session.control;
      const context = { operationId: 'attach', idempotencyKey: 'attach', targetId: id, expectedRevision: 0, controlGeneration: 0, identity };
      f.store.attachSession(context, { ...f.session, control: { ...control, generation: 1 } }, { mode: 'interactive' }, 0);
      const journal = new SessionHostJournal(f.dir, sessionKey(ref));
      journal.beginInstance('host');
      const data = { session: { ...f.session, sessionId: native.nativeSessionId, control: { ...control, generation: 1 } },
        messages: [old, other, reply].map(m => ({ ...m, sessionId: native.nativeSessionId })),
        turns: [{ ...finished('live-turn'), sessionId: native.nativeSessionId }], interactions: [], activeTurnId: null,
        connectionGeneration: 0, controlGeneration: 1, toolProgress: [], hasResidual: false, residualUnknown: false };
      journal.recordUnackedEvent({ instanceId: 'host', seq: 1, terminal: true, observation: observation(reply) }, { ...idleRunnerState, data });
      journal.close();
      f.reopen();
      const reader = new SessionHostJournal(f.dir, sessionKey(ref));
      t.after(() => reader.close());
      const current = f.store.getSession(id);
      const projection = hostedProjection(current, { mode: 'snapshot', instanceId: 'host', barrierSeq: 1,
        releaseDir: '/release', replayedEvents: [], connectionGeneration: 0, controlGeneration: 1,
        snapshot: { snapshotId: 'offline', ref, barrierSeq: 1, events: reader.listUnackedEvents('host', 1),
          state: parseRunnerState(reader.getState('snapshot')) } }, null);
      assert.ok(f.store.commitHostedRestore({ ...projection, sessionId: id, expectedRevision: current.revision,
        controlGeneration: 1, instanceId: 'host', barrierSeq: 1, releaseDir: '/release', applyObservation: () => assert.fail() }).applied);
      assert.equal(f.store.snapshot(id).value.messageDeliveryMeta?.[reply.messageId]?.basis, 'hosted_journal_evidence');
    } else {
      if (scenario !== 'old') await f.core.observe(observation(user));
      if (['echo', 'duplicate', 'divergent'].includes(scenario)) await f.core.observe(observation(reply));
      if (scenario === 'echo') await f.sync();
      if (scenario === 'echo') f.refresh([old, msg('echo', 'line-2', 'answer enriched')]);
      else if (scenario === 'duplicate') f.refresh([old, other, { ...old, messageId: 'second-user', turnId: 'step-3' },
        msg('matching', 'line-4', 'answer enriched')]);
      else f.refresh([old, other]);
    }
    await f.sync(); await f.sync();
    const expected = ['old', 'user-only'].includes(scenario) ? 0 : 1;
    assert.equal(f.replies('regular').length, expected);
    assert.equal(f.replies('regular', true).length, scenario === 'echo' ? 1 : 0);
    assert.equal(f.output.filter(row => row.id.startsWith('cli-prompt:')).length, ['old', 'offline'].includes(scenario) ? 0 : 1);
    if (expected) assert.deepEqual(f.replies('regular'), [scenario === 'duplicate' ? 'answer enriched' : 'answer']);
    if (scenario === 'echo') assert.deepEqual(f.replies('regular', true), ['answer enriched']);
    if (scenario !== 'echo') assert.ok((await f.core.readHistory(id, { limit: 100 })).items.some(m => m.messageId === 'old-reply'));
    assert.equal(f.db.prepare("SELECT count(*) n FROM channel_deliveries WHERE state='unknown'").get()?.n, 0);
  });
}
test('fixed cuts, expired scans and in-place eligibility promotion', async t => {
  const f = fixture(t);
  f.store.putMessage(msg('old', 'mixed'), null, 'history_only');
  await f.bind();
  const before = f.store.eventWatermark(id);
  assert.equal(f.db.prepare('SELECT start_event_seq FROM channel_binding_watermarks').get()?.start_event_seq, before);
  const live = msg('mount-gap', 'mixed');
  f.store.putMessage(live, null);
  f.store.putTurn(finished('mixed'));
  const later = msg('promoted', 'slotless');
  f.store.putMessage(later, null, 'history_only');
  const coreDb = new DatabaseSync(f.coreDb);
  coreDb.exec("UPDATE message_delivery_meta SET origin='snapshot_reconcile', basis='snapshot_only' WHERE message_id='promoted'");
  coreDb.close();
  f.store.putTurn(finished('historical'));
  f.store.putTurn({ ...finished('live-tool'), status: 'running' });
  f.store.compactEvents(id, f.store.snapshot(id).cursor);
  const now = new Date().toISOString();
  f.store.appendObservedEvent({ eventId: 'tool-event', sessionId: id, objectId: 'tool', objectRevision: 1, type: 'tool.updated',
    occurredAt: now, receivedAt: now, operationId: null, data: { turnId: 'live-tool', callId: 'tool', tool: 'shell', phase: 'running', summary: 'working' } }, 0);
  await f.sync();
  assert.equal(f.replies('regular').length, 1);
  assert.equal(f.output.filter(row => row.id.startsWith('stream:')).length, 1);
  assert.equal(f.db.prepare("SELECT 1 FROM channel_known_messages WHERE message_id='promoted'").get(), undefined);
  f.store.putTurn({ ...finished('historical-event'), status: 'running' });
  f.store.putTurn(finished('historical-event'));
  f.store.putMessage(msg('historical-event', 'historical-event'), null, 'history_only');
  f.store.putMessage(later, later.revision);
  await f.sync();
  assert.deepEqual(f.replies('regular').length, 2);
  assert.match(f.replies('regular')[0]!, /mount-gap/);
  assert.doesNotMatch(f.replies('regular')[0]!, /old/);
  assert.match(f.replies('regular')[1]!, /promoted/);
  assert.equal(f.db.prepare("SELECT 1 FROM channel_turn_card_views WHERE turn_id='historical-event' UNION ALL SELECT 1 FROM channel_turn_reply_cards WHERE turn_id='historical-event'").get(), undefined);
  assert.equal(f.db.prepare('SELECT start_event_seq FROM channel_binding_watermarks').get()?.start_event_seq, before);
});
test('polls and expired cursors leave 32 sent replies alone while a new turn syncs', async t => {
  const f = fixture(t);
  let usedTokens = 1_000;
  t.mock.method(f.core, 'getContextUsage', async () => ({ usedTokens, maxTokens: 100_000 }));
  await f.bind();
  const now = new Date().toISOString();
  for (let i = 1; i <= 32; i++) {
    const turnId = `step-${i}`;
    f.store.putMessage({ ...msg(`old-${i}`, turnId), sequence: i }, null);
    f.store.putTurn(finished(turnId));
    f.store.appendObservedEvent({ eventId: `tool-${i}`, sessionId: id, objectId: `call-${i}`, objectRevision: 1,
      type: 'tool.updated', occurredAt: now, receivedAt: now, operationId: null,
      data: { turnId, callId: `call-${i}`, tool: 'shell', phase: 'succeeded', summary: 'finished' } }, 0);
  }
  await f.sync();
  assert.equal(f.replies('regular').length, 32);
  assert.equal(f.store.snapshot(id).value.turnProgress?.tools.length, 32);
  const oldSlots = f.db.prepare('SELECT * FROM channel_turn_reply_cards ORDER BY turn_id').all();
  assert.equal(oldSlots.length, 32);
  f.output.length = 0;

  usedTokens = 85_000;
  f.store.putTurn({ ...finished('step-33'), status: 'running' });
  await f.sync();
  assert.deepEqual(f.replies('regular'), []);
  assert.deepEqual(f.replies('regular', true), []);

  f.store.putMessage({ ...msg('new prompt', 'step-33', 'new instruction', 'user'), sequence: 33 }, null);
  f.store.putMessage({ ...msg('new reply', 'step-33'), sequence: 34 }, null);
  f.store.putTurn(finished('step-33'));
  const prior = f.db.prepare('SELECT cursor FROM channel_cursors WHERE destination=?').get('regular')?.cursor as string;
  f.store.compactEvents(id, f.store.snapshot(id).cursor);
  assert.equal(f.store.subscribeEvents(id, prior, 100).status, 'snapshot_required');
  await f.sync();
  assert.deepEqual(f.replies('regular'), ['new reply']);
  assert.deepEqual(f.replies('regular', true), []);

  usedTokens = 95_000;
  f.store.putTurn({ ...finished('step-33'), model: 'new-model' });
  await f.sync();
  await f.sync();
  assert.deepEqual(f.replies('regular'), ['new reply']);
  assert.deepEqual(f.replies('regular', true), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM channel_turn_reply_cards WHERE turn_id<>'step-33' ORDER BY turn_id").all(), oldSlots);
});

for (const routed of [false, true]) {
  test(`known terminal reply gets its late files through ${routed ? 'the readonly CLI route' : 'regular sync'}`, async t => {
    let live: ReadonlyLiveTurnView | null = { anchorId: 'cli-live:native:user-0', state: 'running', running: true,
      previewText: 'working', tools: [], activeSubagents: [], signature: 'running' };
    const f = fixture(t, routed ? () => live : undefined);
    const body = msg('local-reply', 'step-1', 'See report.txt and summary.txt');
    const foreign = { ...msg('foreign-reply', 'step-1', 'foreign reply'), sessionId: 'other', sequence: 2 };
    const snapshot = f.core.getSnapshot.bind(f.core);
    let mixed = false;
    t.mock.method(f.core, 'getSnapshot', async (sessionId: string) => {
      const snap = await snapshot(sessionId);
      delete snap.value.messageDeliveryMeta;
      if (mixed && routed) {
        snap.value.messages.push(foreign);
        snap.value.turns?.push({ ...finished('step-1'), sessionId: foreign.sessionId, status: 'failed' });
      }
      return snap;
    });
    const files: Awaited<ReturnType<typeof f.core.findRegisteredReplyFiles>> = [];
    t.mock.method(f.core, 'findRegisteredReplyFiles', async (_id: string, blocks: Message['blocks']) =>
      matchRegisteredReplyFiles(f.session.project, blocks, files));
    const sent: { target: string; template: string | undefined; text: string }[] = [];
    const patches: { target: string; text: string; files: boolean }[] = [];
    const send = f.port.send;
    f.port.send = async (destination, card, delivery) => {
      const target = await send(destination, card, delivery);
      if (target && delivery.startsWith('turn-reply:')) sent.push({ target, template: card.template, text: card.text });
      return target;
    };
    f.port.update = async (_destination, target, card, delivery) => {
      if (delivery.startsWith('turn-reply-update:')) {
        patches.push({ target, text: card.text, files: card.actions.some(action => action.value.action === 'artifacts') });
      }
    };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await f.bind();
    await f.sync();
    live = null;
    mixed = true;
    t.mock.timers.tick(3000);
    f.store.putMessage(body, null);
    f.store.putTurn(finished(body.turnId));
    await f.sync();
    assert.deepEqual(sent.map(({ template, text }) => [template, text]), [['green', 'See report.txt and summary.txt']]);
    const target = sent[0]!.target;
    assert.equal(f.db.prepare('SELECT revision FROM channel_known_messages WHERE message_id=?').get(body.messageId)?.revision, 1);
    assert.equal(Boolean(f.db.prepare('SELECT 1 FROM channel_readonly_turn_routes').get()), routed);

    for (const [index, name] of ['report.txt', 'summary.txt'].entries()) {
      const cursor = f.store.snapshot(id).cursor;
      const file = { artifactId: name, sessionId: id, name, relativePath: name, mediaType: 'text/plain', size: 1, contentVersion: 'v1' };
      files.push(file);
      const now = new Date().toISOString();
      f.store.appendObservedEvent({ eventId: name, sessionId: id, objectId: name, objectRevision: 1,
        type: 'artifact.available', occurredAt: now, receivedAt: now, operationId: null,
        data: { ...file, turnId: body.turnId, messageId: body.messageId } }, 0);
      const events = f.store.subscribeEvents(id, cursor, 100);
      assert.equal(events.status, 'events');
      if (events.status === 'events') assert.deepEqual(events.events.map(event => event.type), ['artifact.available']);
      if (index === 1) {
        f.store.compactEvents(id, f.store.snapshot(id).cursor);
        assert.equal(f.store.subscribeEvents(id, cursor, 100).status, 'snapshot_required');
      }
      await f.sync();
      await f.sync();
      assert.equal(patches.length, index + 1);
      assert.deepEqual(patches.at(-1), { target, text: 'See report.txt and summary.txt', files: true });
    }
    assert.equal(sent.length, 1);

    const revised = { ...body, revision: 2, blocks: [{ type: 'text' as const, text: 'Updated report.txt and summary.txt' }] };
    f.store.putMessage(revised, 1);
    f.db.prepare('UPDATE channel_known_messages SET revision=? WHERE message_id=?').run(revised.revision, revised.messageId);
    await f.sync();
    await f.sync();
    assert.equal(patches.length, 3);
    assert.deepEqual(patches.at(-1), { target, text: 'Updated report.txt and summary.txt', files: true });
  });
}

test('same step-1 in two sessions keeps independent reply evidence and slots', async t => {
  const f = fixture(t);
  const other = 'other-session';
  f.store.insertSession({ ...f.session, sessionId: other, native: { ...native, nativeSessionId: 'other-native' } });
  await f.bind();
  await f.bind('bind-other', 'other', other);
  const first = msg('first reply', 'step-1');
  const second = { ...msg('second reply', 'step-1'), sessionId: other };
  f.store.putMessage(first, null);
  f.store.putMessage(second, null);
  f.store.putTurn(finished('step-1'));
  f.store.putTurn({ ...finished('step-1'), sessionId: other });
  await f.sync();
  await f.regular.sync('other');
  assert.deepEqual(f.replies('regular'), ['first reply']);
  assert.deepEqual(f.replies('other'), ['second reply']);
  const otherSlot = f.db.prepare('SELECT * FROM channel_turn_reply_cards WHERE session_id=?').get(other);
  assert.ok(otherSlot);

  f.store.putMessage({ ...first, revision: 2, blocks: [{ type: 'text', text: 'first revised' }] }, 1);
  await f.regular.sync('other');
  await f.sync();
  await f.sync();
  assert.deepEqual(f.replies('regular', true), ['first revised']);
  assert.deepEqual(f.replies('other', true), []);
  assert.deepEqual(f.db.prepare('SELECT * FROM channel_turn_reply_cards WHERE session_id=?').get(other), otherSlot);
});

for (const mode of ['existing replay', 'new replay', 'proven mirror'] as const) {
  test(`durable scoped cut — ${mode}`, async t => {
    const f = fixture(t);
    f.store.putMessage(msg('old', 'step-1'), null, 'history_only');
    const proven = { ...msg('proven', mode === 'proven mirror' ? 'wakeup:proven' : 'line-2'), final: mode !== 'proven mirror' };
    f.store.putMessage(proven, null, 'history_only');
    if (mode === 'existing replay') {
      await f.bind();
      f.loseReceipt('turn-reply');
      await assert.rejects(Promise.all([f.regular.sync('regular'), f.regular.replayReadonlyHistoryOnce(id)]), /receipt lost/);
      assert.equal(f.db.prepare('SELECT replay_completed FROM channel_binding_watermarks').get()?.replay_completed, 0);
      f.reopen();
    } else {
      const snapshot = await f.core.getSnapshot(id);
      await f.regular.prepareAutoBaseline('bind', id, mode === 'new replay' ? { snapshot, replayHistory: true } :
        { snapshot, provenNewIds: ['proven'] });
      await f.bind();
      f.reopen();
    }
    if (mode === 'proven mirror') {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      await f.sync();
      assert.equal(f.output.filter(row => row.id.startsWith('stream:')).length, 1);
      assert.equal(f.db.prepare('SELECT auto_mirror_proven_ids FROM channel_binding_watermarks').get()?.auto_mirror_proven_ids, '["proven"]');
      t.mock.timers.tick(10_000);
      f.store.putMessage({ ...proven, revision: 2, final: true }, 1, 'history_only');
    }
    f.store.putMessage(msg('late-history', 'line-3'), null, 'history_only');
    f.store.putMessage(msg('late-live', 'live-turn'), null);
    await Promise.all([f.regular.sync('regular'), f.regular.sync('regular')]);
    f.reopen(); await f.regular.sync('regular');
    assert.deepEqual(f.replies('regular').sort(), (mode === 'proven mirror' ? ['late-live', 'proven'] : ['late-live', 'old', 'proven']));
    const cut = f.db.prepare('SELECT * FROM channel_binding_watermarks').get()!;
    assert.equal(cut.replay_completed, mode === 'proven mirror' ? 0 : 1);
    assert.equal(cut.auto_mirror_proven_ids, null);
  });
}
test('unknown CLI prompt claim survives restart without becoming known', async t => {
  const f = fixture(t);
  await f.bind();
  f.loseReceipt('cli-prompt');
  f.store.putMessage(msg('cli', 'step-1', 'prompt', 'user'), null);
  await assert.rejects(f.regular.sync('regular'), /receipt lost/);
  f.reopen(); await f.regular.sync('regular');
  assert.equal(f.output.filter(x => x.id.startsWith('cli-prompt:')).length, 1);
  assert.equal(f.db.prepare("SELECT state FROM channel_deliveries WHERE delivery_id LIKE 'cli-prompt:%'").get()?.state, 'unknown');
  assert.equal(f.db.prepare("SELECT 1 FROM channel_known_messages WHERE message_id='cli'").get(), undefined);
  f.port.lookupDelivery = async () => 'not_sent';
  await f.sync(); await f.sync();
  assert.equal(f.output.filter(x => x.id.startsWith('cli-prompt:')).length, 2);
  assert.equal(f.db.prepare("SELECT state FROM channel_deliveries WHERE delivery_id LIKE 'cli-prompt:%'").get()?.state, 'sent');
  assert.equal(f.db.prepare("SELECT revision FROM channel_known_messages WHERE message_id='cli'").get()?.revision, 1);
});
test('interactive AGY topic mirrors only continuous CLI history and can take control again', async t => {
  const project = mkdtempSync(join(tmpdir(), 'interactive-cli-mirror-'));
  const coreDb = join(project, 'core.sqlite'), channelDb = join(project, 'channel.sqlite');
  const destination = 'topic:cli';
  const available = { status: 'available' } as const;
  const interactive: Session = {
    sessionId: id, native, project, title: 'AGY', status: 'idle', revision: 0,
    capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
      steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
    control: { serviceId: native.serviceId, owner: native.serviceId, generation: 2, input: 'available', operationId: null, reason: null },
  };
  const readonly: Session = {
    ...interactive, status: 'read_only', revision: 1,
    control: { ...interactive.control, owner: null, generation: 1, input: 'unavailable', reason: 'external CLI' },
  };
  const formerPrompt = msg('acp-user', 'acp-turn', 'sent from Feishu', 'user');
  const formerReply = msg('acp-reply', 'acp-turn', 'old Feishu answer');
  const imported = [
    msg('old-user', 'step-1', 'old CLI command', 'user'), msg('old-reply', 'step-2', 'old CLI answer'),
    msg('native-old-user', 'step-3', 'sent from Feishu', 'user'), msg('native-old-reply', 'step-4', 'old Feishu answer'),
  ];
  let messages = [...imported];
  let session = readonly;
  let resumes = 0;
  const submitted: string[] = [];
  const unexpected = async () => { throw new Error('unexpected provider call'); };
  const platform: PlatformPort = {
    provider: 'agy', onObservation: () => () => {},
    list: async () => ({ items: [session], nextCursor: null }),
    read: async () => ({ session, messages, interactions: [], connectionGeneration: resumes }),
    async resume() {
      resumes++;
      session = interactive;
      return { status: 'submitted', nativeReference: native.nativeSessionId, connectionGeneration: resumes };
    },
    async input(_native, mode, blocks, guard) {
      guard.assertCurrent();
      assert.equal(mode, 'new');
      assert.equal(blocks[0]?.type, 'text');
      submitted.push(blocks[0].text);
      return { status: 'submitted', nativeReference: 'resumed-turn' };
    },
    listModels: async () => [], listArtifacts: async () => [],
    create: unexpected, respond: unexpected, control: unexpected, interrupt: unexpected,
    updateSettings: unexpected, readArtifact: unexpected,
  };
  const sent: Array<{ id: string; title: string; text: string }> = [];
  const port: FeishuPort = {
    isTopicDestination: d => d === destination,
    async send(target, card, deliveryId) {
      assert.equal(target, destination);
      sent.push({ id: deliveryId, title: card.title, text: card.text });
      return 'card-' + sent.length;
    },
    update: async () => {}, sendFile: async () => {},
    lookupDelivery: async deliveryId => sent.some(row => row.id === deliveryId) ? 'sent' : 'not_sent',
  };
  const open = () => createIntegratedRuntime({
    coreDb, channelDb, artifactStatePath: join(project, 'artifacts'), catalogSources: [],
    allowedProjectRoots: [project], outputRoots: [project], allowedDestinations: [destination],
    ownerOpenId: identity.subject, hostId: native.hostId, agy: { serviceId: native.serviceId },
    claudeServiceId: 'claude', claudeStateDir: project, codexServiceId: 'codex', codexEndpoint: 'codex-proxy://default',
    intervalMs: 100, autoTakeControlOnInput: true, approvalPolicy: { enabled: false },
  }, port, [platform]);
  let runtime = await open();
  t.after(async () => { await runtime.close(); rmSync(project, { recursive: true, force: true }); });
  runtime.store.insertSession(readonly);
  const original = { targetId: id, operationId: 'original-input', idempotencyKey: 'original-input',
    expectedRevision: readonly.revision, controlGeneration: readonly.control.generation, identity };
  runtime.store.registerOperation(original, 'submitInput', { mode: 'new', blocks: formerPrompt.blocks });
  runtime.store.putTurn(finished(formerPrompt.turnId));
  assert.ok(runtime.store.claimOutbox(original.operationId));
  runtime.store.acceptSubmission(original.operationId, formerPrompt.turnId);
  runtime.store.putMessage(formerPrompt, null);
  runtime.store.putMessage(formerReply, null);
  const seedCore = new DatabaseSync(coreDb);
  seedCore.prepare('INSERT INTO interactive_intent VALUES (?)').run(id);
  seedCore.close();
  const db = new DatabaseSync(channelDb);
  t.after(() => db.close());
  db.prepare("INSERT INTO channel_bindings VALUES (?,?,?,?,?,1,'interactive')")
    .run(destination, id, 'cli-binding', identity.source, identity.subject);
  const scope = JSON.stringify(db.prepare('SELECT session_id,binding_id,revision,access_mode FROM channel_bindings').get());
  db.prepare('INSERT INTO channel_cursors VALUES (?,?,?,?)').run(destination, id, encodeCursor(id, 0), scope);
  await runtime.close();
  runtime = await open();
  assert.ok(runtime.channel.recoveryBoundary(destination, id, scope));
  await runtime.tick();
  assert.equal(sent.length, 0);
  const startupCut = runtime.store.eventWatermark(id);

  messages.splice(1, 0, msg('older-page', 'line-2', 'late appearance of older transcript data'));
  messages.push(msg('cli-user', 'step-5', 'fresh CLI command', 'user'), msg('cli-reply', 'step-6', 'fresh CLI answer'));
  runtime.store.putMessage({ ...msg('feishu-user', 'feishu-turn', 'local input', 'user'), source: 'feishu' }, null);
  runtime.store.putMessage({ ...formerPrompt, revision: 2, blocks: [{ type: 'text', text: 'updated Feishu input' }] }, 1);
  await runtime.tick();
  const meta = runtime.store.snapshot(id).value.messageDeliveryMeta!;
  assert.equal(meta['older-page']?.deliveryEligible, false);
  for (const key of ['cli-user', 'cli-reply']) {
    assert.equal(meta[key]?.basis, 'readonly_continuous_append', key);
    assert.equal(meta[key]?.deliveryEligible, true, key);
    assert.ok(meta[key]!.eligibleEventSeq! > startupCut);
    assert.ok(runtime.store.matchesMessageDeliveryEvidence(runtime.store.findMessage(id, key)!));
  }
  assert.equal(runtime.channel.readonlyHydrated(destination, id), true);
  await runtime.tick();
  const prompts = () => sent.filter(row => row.id.startsWith('cli-prompt:'));
  const replies = () => sent.filter(row => row.id.startsWith('turn-reply:'));
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0]!.title, /💻 CLI 指令/);
  assert.match(prompts()[0]!.text, /fresh CLI command/);
  assert.deepEqual(replies().map(row => row.text), ['fresh CLI answer']);
  assert.equal(runtime.channel.accessMode(destination), 'interactive');
  assert.equal(runtime.store.hasInteractiveIntent(id), true);

  // An ambiguous CLI receipt must still be reconciled when the event cursor is caught up.
  const promptId = prompts()[0]!.id;
  db.prepare("UPDATE channel_deliveries SET state='unknown' WHERE delivery_id=?").run(promptId);
  db.prepare("DELETE FROM channel_known_messages WHERE message_id='cli-user'").run();
  await runtime.channel.sync(destination);
  assert.equal(db.prepare('SELECT state FROM channel_deliveries WHERE delivery_id=?').get(promptId)?.state, 'sent');
  assert.equal(prompts().length, 1);

  await runtime.close();
  messages.push(msg('offline-user', 'step-7', 'while bridge stopped', 'user'), msg('offline-reply', 'step-8'));
  runtime = await open();
  await runtime.tick();
  assert.equal(prompts().length, 1);
  assert.equal(replies().length, 1);

  await runtime.handleTrusted({ destination, identity, eventId: 'resume-from-feishu' },
    { action: 'input', text: 'continue from Feishu', mode: 'new' });
  await runtime.tick();
  assert.deepEqual(submitted, ['continue from Feishu']);
  assert.equal(resumes, 1);
  assert.equal(runtime.store.getSession(id).control.input, 'available');
  assert.equal(runtime.channel.accessMode(destination), 'interactive');
  assert.equal(prompts().length, 1);
});
test('upgrade carries forward the prior consumed cut and delivers the gap', async t => {
  const f = fixture(t);
  await f.bind(); await f.sync();
  const cut = f.store.eventWatermark(id);
  f.store.putMessage(msg('upgrade-gap', 'gap-turn'), null);
  const env = { identity, destination: 'regular' };
  t.mock.method(f.core, 'attachSession', async ({ context }: { context: { operationId: string; targetId: string } }) =>
    ({ ...context, action: 'attachSession', status: 'completed', result: { kind: 'session', sessionId: id } }));
  const op = await f.regular.handle({ ...env, eventId: 'upgrade' }, { action: 'upgrade' }) as { operationId: string };
  t.mock.method(f.core, 'getOperation', async () => op);
  await f.regular.handle({ ...env, eventId: 'finish' }, { action: 'finish', operationId: op.operationId });
  assert.equal(f.regular.accessMode('regular'), 'interactive');
  assert.equal(f.db.prepare('SELECT MAX(start_event_seq) AS seq FROM channel_binding_watermarks').get()?.seq, cut);
  await f.sync();
  assert.deepEqual(f.replies('regular'), ['upgrade-gap']);
});
test('both DBs round-trip through the legacy release for regular bindings', async t => {
  const release = process.env.STAGE2_LEGACY_RELEASE;
  if (!release) return t.skip('set STAGE2_LEGACY_RELEASE to the built ec57310 release');
  const f = fixture(t);
  f.store.putMessage(msg('old', 'step-1'), null, 'history_only');
  await f.bind(); await f.sync();
  const { UnifiedStore: OldStore } = await import(`${release}/dist/src/unified/store.js`);
  const { UnifiedCore: OldCore } = await import(`${release}/dist/src/unified/service.js`);
  const { FeishuChannel: OldChannel } = await import(`${release}/dist/src/unified/feishu-channel.js`);
  const old = new OldStore(f.coreDb), core = new OldCore(old, [], () => true);
  const regular = new OldChannel(core, f.port, async () => true, f.channelDb);
  try {
    await regular.sync('regular');
    old.putMessage(msg('rollback-live', 'new-turn'), null);
  } finally { regular.close(); core.close(); old.close(); }
  f.reopen(); await f.sync();
  assert.deepEqual(f.replies('regular').map(text => text.includes('rollback-live')), [true]);
  const coreDb = new DatabaseSync(f.coreDb);
  try {
    for (const db of [f.db, coreDb]) {
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
  } finally { coreDb.close(); }
});
