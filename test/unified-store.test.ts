import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import type { DispatchGuard, HostedContinuityPort } from '../src/unified/adapter.js';
import { UnifiedStore, StoreError, recoveryReleaseConfirmed } from '../src/unified/store.js';
import { answerDigest, type Capabilities, type Interaction, type Provider, type ResolveInteraction, type Session, type SubmitInput, type Turn } from '../src/unified/contracts.js';
import { interactionCard } from '../src/unified/feishu-cards.js';
import { parseFeishuAction } from '../src/unified/feishu-codec.js';
import { decodeQuestionForm, questionForm, renderQuestionForm } from '../src/unified/feishu-question-forms.js';
import { executePendingSubmit } from '../src/unified/hubs/pending-submit.js';
import { DEFAULT_PENDING_ROOT_KEY } from '../src/unified/hubs/pending-types.js';
import { UnifiedCore } from '../src/unified/service.js';
import type { HostedLiveSnapshot } from '../src/unified/session-host/hosted-port.js';
import { idleRunnerState } from '../src/unified/session-host/server.js';
import { turnProgressCard } from '../src/unified/turn-progress-card.js';

const caps = Object.fromEntries(['view','send','queue','steer','answer','approve','interrupt','handoff','files','config'].map(k => [k, {status:'available'}])) as Capabilities;
const session: Session = { sessionId:'s', native:{provider:'codex',hostId:'h',serviceId:'svc',nativeSessionId:'native'}, project:'p', title:'t', status:'idle', revision:0, capabilities:caps, control:{serviceId:'svc',owner:'x',input:'available',generation:1,operationId:null,reason:null} };
const interaction: Interaction = { interactionId:'i',sessionId:'s',turnId:'t',nativeRequestId:'42',connectionGeneration:1,revision:0,status:'awaiting_answer',expiresAt:null,toolInputDigest:null,nativeResult:null,kind:'question',prompt:'?',choices:['a','b'],multiple:false,allowFreeText:false };
function request(id: string, value = 'a'): ResolveInteraction { return {context:{operationId:id,idempotencyKey:id,targetId:'s',expectedRevision:0,controlGeneration:1,identity:{subject:'u',source:'test'}},interactionId:'i',expectedConnectionGeneration:1,answer:{kind:'question',values:[value]},toolInputDigest:null}; }
function evidence(id: string) {
  return {operationId:id,interactionId:'i',nativeRequestId:'42',connectionGeneration:1,answerDigest:answerDigest(request(id).answer)};
}
function nativeAcceptance(id: string) { return {status:'accepted' as const,source:'matching-tool',answer:request(id).answer}; }
function code(fn: () => unknown, expected: string): void { assert.throws(fn, (e: unknown) => e instanceof StoreError && e.detail.code === expected); }
function setup(): {dir:string; path:string; store:UnifiedStore} { const dir = mkdtempSync(join(tmpdir(),'unified-store-')); const path = join(dir,'new.sqlite'); const store = new UnifiedStore(path); store.insertSession(session); store.setConnectionGeneration('s',0,1); store.insertInteraction(interaction); return {dir,path,store}; }
function child(path: string, id: string, mode = 'answer'): Promise<string> {
  return new Promise((resolve,reject) => {
    const out = `${path}.${id}.${mode}.out`;
    const fd = openSync(out,'w');
    try {
      const p = spawn(process.execPath,['--import','tsx',import.meta.filename],{
        env:{...process.env, STORE_WORKER:'1', STORE_PATH:path, STORE_ID:id, STORE_MODE:mode},
        stdio:['ignore',fd,'inherit'],
      });
      p.on('error',reject);
      p.on('close', (code,signal) => {
        if (code !== 0) { reject(new Error(`store worker exited: ${code ?? signal}`)); return; }
        try { resolve(readFileSync(out,'utf8').trim()); }
        catch (error) { reject(error); }
      });
    } finally { closeSync(fd); }
  });
}
if (process.env.STORE_WORKER === '1') {
  const store = new UnifiedStore(process.env.STORE_PATH!); try { if (process.env.STORE_MODE === 'claim') console.log(store.claimOutbox('a') ? 'claimed' : 'blocked'); else if (process.env.STORE_MODE === 'switch') { store.setConnectionGeneration('s',1,2); console.log('switched'); } else { store.resolveInteraction(request(process.env.STORE_ID!)); console.log('won'); } } catch (e) { console.log(e instanceof StoreError ? e.detail.code : 'unexpected'); } finally { store.close(); }
} else {
  test('legacy turns migrate in place and step IDs are scoped to their session', () => {
    const {dir,path,store} = setup();
    const other: Session = {...session,sessionId:'other',native:{...session.native,nativeSessionId:'other-native'},
      status:'read_only',control:{...session.control,owner:null,input:'unavailable'}};
    const turn = (sessionId:string,step:number,status:Turn['status']):Turn => ({
      sessionId,turnId:`step-${step}`,status,inputId:null,startedAt:null,endedAt:null,model:null,outputIds:[],
    });
    const original = [turn('s',0,'running'),turn('s',1,'completed')];
    try {
      store.insertSession(other);
      for (const value of original) store.putTurn(value);
    } finally { store.close(); }

    try {
      const legacy = new DatabaseSync(path);
      try {
        legacy.exec(`BEGIN IMMEDIATE;
          ALTER TABLE turns RENAME TO turns_current;
          CREATE TABLE turns(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL);
          INSERT INTO turns SELECT id,session_id,value FROM turns_current ORDER BY rowid;
          DROP TABLE turns_current;
          CREATE INDEX turns_by_session ON turns(session_id);
          COMMIT;`);
      } finally { legacy.close(); }

      const migrated = new UnifiedStore(path);
      const isolated = [turn('other',0,'failed'),turn('other',1,'interrupted')];
      try {
        assert.deepEqual(migrated.listTurns('s'),original);
        migrated.putTurn(turn('other',0,'running'));
        migrated.baselineReadonlyTurns('other',isolated);
        assert.deepEqual(migrated.listTurns('other'),isolated);
        assert.deepEqual(migrated.listTurns('s'),original);
        migrated.putTurn(turn('s',0,'completed'));
      } finally { migrated.close(); }

      const reopened = new UnifiedStore(path);
      try {
        assert.deepEqual(reopened.listTurns('s'),[turn('s',0,'completed'),original[1]]);
        assert.deepEqual(reopened.listTurns('other'),isolated);
        const raw = new DatabaseSync(path,{readOnly:true});
        try {
          assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version,2);
          assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(),[]);
          assert.ok(raw.prepare('PRAGMA index_list(turns)').all().some(index=>index.name==='turns_by_session'));
        } finally { raw.close(); }
      } finally { reopened.close(); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  test('cross-process answer CAS; native terminal result is authoritative and survives reopen', async () => {
    const {dir,path,store} = setup(); store.close();
    try { const results = await Promise.all([child(path,'one'),child(path,'two')]); assert.equal(results.filter(x => x === 'won').length,1); assert.equal(results.filter(x => x === 'stale_revision').length,1);
      let db = new UnifiedStore(path); const winner = results[0] === 'won' ? 'one' : 'two'; assert.equal(db.getInteraction('i').status,'answer_pending_delivery');
      db.recordNativeResult('i',1,'42',{status:'accepted',source:'terminal',answer:null}); assert.equal(db.getOutbox(winner).state,'cancelled'); db.close();
      db = new UnifiedStore(path); assert.deepEqual(db.getInteraction('i').nativeResult,{status:'accepted',source:'terminal',answer:null}); assert.equal(db.getInteraction('i').status,'resolved'); code(() => db.resolveInteraction(request('third')),'stale_revision'); db.close();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  test('duplicate key, control and connection generations, unknown recovery', () => {
    const {dir,path,store} = setup(); try {
      const a = request('a'); assert.equal(store.resolveInteraction(a).status,'received'); assert.deepEqual(store.resolveInteraction(a),store.getOperation('a')); code(() => store.resolveInteraction(request('a','b')),'idempotency_conflict');
      assert.equal(store.claimOutbox('a'),true); assert.equal(store.claimOutbox('a'),false); store.close();
      const reopened = new UnifiedStore(path); assert.equal(reopened.recoverInFlight()[0]?.status,'unknown'); assert.equal(reopened.getOperation('a').status,'unknown'); assert.equal(reopened.claimOutbox('a'),false);
      code(() => reopened.reconcileOperation('a','completed'),'invalid_request');
      reopened.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,evidence('a'));
      assert.equal(reopened.getOperation('a').status,'completed'); assert.equal(reopened.getOutbox('a').state,'done');
      reopened.setConnectionGeneration('s',1,2); code(() => reopened.recordNativeResult('i',1,'42',{status:'accepted',source:'old',answer:null}),'interaction_expired');
      const next = {...session,revision:1,control:{...session.control,generation:2}}; reopened.updateSession(next,0,1); code(() => reopened.registerOperation({ ...request('x').context, expectedRevision:1 },'send',{}),'control_conflict'); reopened.close();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  test('connection generation seed includes the highest persisted quarantine', () => {
    const {dir,path,store} = setup();
    try {
      assert.equal(store.maxConnectionGeneration(),1);
      store.quarantineRecovery('s',recoveryReleaseConfirmed,8);
      assert.equal(store.connectionGeneration('s'),1);
      assert.equal(store.maxConnectionGeneration(),8);
      const reopened = new UnifiedStore(path);
      try {
        assert.equal(reopened.maxConnectionGeneration(),8);
        reopened.setConnectionGeneration('s',1,9);
        assert.equal(reopened.maxConnectionGeneration(),9);
      } finally { reopened.close(); }
    } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  test('same-generation recovery expires absent requests and fences stale response delivery', () => {
    const {dir,store} = setup();
    try {
      const fixture = (id: string): Interaction => ({...interaction,interactionId:id,nativeRequestId:`native-${id}`});
      const absentPending = fixture('absent-pending');
      const absentClaimed = fixture('absent-claimed');
      const absentSent = fixture('absent-sent');
      const awaiting = fixture('awaiting');
      const unsent = fixture('unsent');
      const sent = fixture('sent');
      for (const value of [absentPending,absentClaimed,absentSent,awaiting,unsent,sent]) store.insertInteraction(value);
      for (const value of [absentPending,absentClaimed,absentSent,unsent,sent]) {
        store.resolveInteraction({...request(value.interactionId),interactionId:value.interactionId});
      }
      for (const id of ['absent-claimed','absent-sent','sent']) assert.equal(store.claimOutbox(id),true);
      for (const id of ['absent-sent','sent']) store.acceptResponseSubmission(id);
      store.quarantineRecovery('s',recoveryReleaseConfirmed);
      const context = request('recovery').context;
      const attached = {...session,status:'waiting_question' as const,control:{...session.control,generation:2}};
      const payload = {...session.native,mode:'interactive'};
      const observed = {messages:[],interactions:[awaiting,unsent,sent,fixture('new'),{...interaction,status:'expired' as const}]};
      const before = store.snapshot('s');
      code(() => store.attachSession(context,attached,payload,1,{
        ...observed,interactions:[...observed.interactions,{...fixture('wrong-generation'),connectionGeneration:2}],
      },true),'interaction_expired');
      assert.deepEqual(store.snapshot('s'),before);
      assert.equal(store.recoveryQuarantined('s'),true);
      assert.equal(store.getOutbox('absent-claimed').state,'in_flight');
      assert.equal(store.getOutbox('absent-pending').state,'pending');

      assert.equal(store.attachSession(context,attached,payload,1,observed,true).status,'completed');
      assert.equal(store.recoveryQuarantined('s'),false);
      assert.equal(store.connectionGeneration('s'),1);
      assert.deepEqual(Object.fromEntries(store.snapshot('s').value.interactions.map(value => [value.interactionId,value.status])),{
        i:'expired','absent-pending':'expired','absent-claimed':'expired','absent-sent':'expired',
        awaiting:'awaiting_answer',unsent:'awaiting_answer',sent:'answer_pending_delivery',new:'awaiting_answer',
      });
      for (const id of ['absent-pending','unsent']) {
        assert.equal(store.getOutbox(id).state,'cancelled');
        assert.equal(store.getOperation(id).status,'failed');
      }
      assert.equal(store.getOutbox('absent-claimed').state,'unknown');
      assert.equal(store.getOperation('absent-claimed').status,'unknown');
      for (const id of ['absent-claimed','absent-sent']) assert.equal(store.getInteraction(id).nativeResult?.status,'unknown');
      for (const id of ['absent-sent','sent']) {
        assert.equal(store.getOutbox(id).state,'done');
        assert.equal(store.getOperation(id).status,'accepted');
      }
      const retry = request('retry');
      assert.equal(store.resolveInteraction({...retry,interactionId:'unsent',context:{
        ...retry.context,expectedRevision:2,controlGeneration:2,
      }}).status,'received');
    } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  test('a local response receipt and a correlated native result advance separate durable states', () => {
    for (const early of [false,true]) {
      const {dir,store} = setup();
      try {
        store.resolveInteraction(request('a'));
        code(() => store.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,evidence('a')),'invalid_request');
        assert.equal(store.claimOutbox('a'),true);
        if (!early) {
          assert.equal(store.acceptResponseSubmission('a').status,'accepted');
          assert.equal(store.getOutbox('a').state,'done');
          assert.equal(store.getInteraction('i').status,'answer_pending_delivery');
          assert.deepEqual(store.interactionHealthCounts(),{pending:1,unknown:0});
        }
        for (const mismatch of [{answerDigest:'other'}, {nativeRequestId:'other'}, {connectionGeneration:2}, {interactionId:'other'}]) {
          code(() => store.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,{...evidence('a'),...mismatch}),'invalid_request');
        }
        const resolved = store.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,evidence('a'));
        assert.equal(resolved.status,'resolved');
        assert.equal(store.getOperation('a').status,'completed');
        assert.equal(store.getOutbox('a').state,'done');
        assert.deepEqual(store.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,evidence('a')),resolved);
        assert.equal(store.acceptResponseSubmission('a').revision,2);
        const events = store.subscribeEvents('s',store.initialCursor('s'),100);
        assert.equal(events.status,'events');
        if (events.status === 'events') assert.deepEqual(events.events.filter(event=>event.type.startsWith('operation.')).map(event=>event.type),['operation.received','operation.accepted','operation.completed']);
      } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
    }
  });
  test('an uncorrelated closure preserves a local receipt and leaves a genuinely in-flight delivery unknown', () => {
    for (const submitted of [true,false]) {
      for (const disconnected of [true,false]) {
        const {dir,store} = setup();
        try {
          store.resolveInteraction(request('a'));
          assert.equal(store.claimOutbox('a'),true);
          if (submitted) store.acceptResponseSubmission('a');
          if (disconnected) store.setConnectionGeneration('s',1,2);
          else store.recordNativeResult('i',1,'42',{status:'accepted',source:'terminal',answer:null});
          assert.equal(store.getOutbox('a').state,submitted ? 'done' : 'unknown');
          assert.equal(store.getResponseOperation('i')?.status,submitted ? 'accepted' : 'unknown');
          assert.equal(store.getInteraction('i').status,disconnected ? 'expired' : 'resolved');
          assert.deepEqual(store.interactionHealthCounts(),{pending:0,unknown:submitted ? 0 : 1});
          assert.equal(store.claimOutbox('a'),false);
          const confirm = () => store.recordNativeResult('i',1,'42',nativeAcceptance('a'),true,evidence('a'));
          if (disconnected) {
            code(confirm, 'interaction_expired');
            assert.equal(store.getInteraction('i').status, 'expired');
            assert.equal(store.getOperation('a').status, submitted ? 'accepted' : 'unknown');
          } else {
            assert.equal(confirm().status, 'resolved');
            assert.equal(store.getOperation('a').status, 'completed');
          }
        } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
      }
    }
  });
  test('two connections fence old pending delivery and retain its context', () => {
    const {dir,path,store: a} = setup(); const b = new UnifiedStore(path);
    try { const req = request('a'); a.resolveInteraction(req);
      assert.deepEqual(a.getOutbox('a').context,req.context); assert.equal(a.getOutbox('a').connectionGeneration,1);
      b.setConnectionGeneration('s',1,2); b.updateSession({...session,revision:1,control:{...session.control,generation:2}},0,1);
      assert.equal(a.claimOutbox('a'),false); assert.equal(a.getOutbox('a').state,'cancelled'); assert.equal(a.getOperation('a').status,'failed');
      assert.equal(a.getInteraction('i').status,'expired'); assert.deepEqual(a.resolveInteraction(req),a.getOperation('a'));
      assert.equal(a.applyHistoryRefresh(session,1,{
        session,interactions:[],
        turns:[{turnId:'t',sessionId:'native',status:'running',inputId:null,startedAt:null,endedAt:null,model:null,outputIds:[]}],
        messages:[{messageId:'m',sessionId:'native',turnId:'t',role:'assistant',blocks:[{type:'text',text:'stale'}],sequence:1,revision:1,final:true,source:'codex'}],
      }), false);
      assert.deepEqual(a.listTurns('s'),[]);
      assert.deepEqual(a.snapshot('s').value.messages,[]);
      assert.equal(a.applyHistoryRefresh(a.getSession('s'),2,{session,messages:[],interactions:[]}), true);
    } finally { b.close(); a.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  test('control change fences pending and a claimed delivery becomes unknown on generation change', () => {
    for (const claimed of [false,true]) { const {dir,path,store: a} = setup(); const b = new UnifiedStore(path);
      try { a.resolveInteraction(request('a')); if (claimed) assert.equal(a.claimOutbox('a'),true);
        b.updateSession({...session,revision:1,control:{...session.control,generation:2}},0,1);
        assert.equal(a.claimOutbox('a'),false); assert.equal(a.getOutbox('a').state,claimed ? 'unknown' : 'cancelled');
        assert.equal(a.getOperation('a').status,claimed ? 'unknown' : 'failed');
        assert.equal(a.getInteraction('i').nativeResult,null);
      } finally { b.close(); a.close(); rmSync(dir,{recursive:true,force:true}); }
    }
  });
  test('concurrent claim and generation switch serialize across SQLite connections', async () => {
    const {dir,path,store} = setup(); store.resolveInteraction(request('a')); store.close();
    try { const results = await Promise.all([child(path,'x','claim'),child(path,'y','switch')]);
      assert.equal(results[1],'switched'); assert.ok(['claimed','blocked'].includes(results[0]!));
      const reopened = new UnifiedStore(path); try {
        assert.equal(reopened.getOutbox('a').state,results[0] === 'claimed' ? 'unknown' : 'cancelled');
        assert.equal(reopened.getOperation('a').status,results[0] === 'claimed' ? 'unknown' : 'failed');
        assert.equal(reopened.claimOutbox('a'),false); assert.equal(reopened.getInteraction('i').status,'expired');
      } finally { reopened.close(); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  test('expired interaction cannot be claimed', () => {
    const {dir,store} = setup(); try { store.resolveInteraction(request('a')); assert.equal(store.claimOutbox('a',NaN),false); assert.equal(store.getOutbox('a').state,'cancelled'); assert.equal(store.getInteraction('i').status,'expired'); } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  test('refuses a database belonging to another application', () => {
    const dir = mkdtempSync(join(tmpdir(),'unified-store-')); const path = join(dir,'other.sqlite');
    try { const db = new DatabaseSync(path); db.exec("CREATE TABLE original(value TEXT); INSERT INTO original VALUES ('keep')"); db.close();
      assert.throws(() => new UnifiedStore(path), /refusing/); const verify = new DatabaseSync(path); assert.equal(verify.prepare('SELECT value FROM original').get()?.value,'keep'); verify.close();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  test('snapshot and event watermark, deduplication, compaction and replay', () => {
    const {dir,store} = setup(); try {
      const snap = store.snapshot('s'); assert.equal(snap.value.interactions.length,1); assert.deepEqual(snap.value.messages,[]);
      const input = {eventId:'e',sessionId:'s',objectId:'s',objectRevision:0,type:'example',occurredAt:'2026-01-01T00:00:00Z',receivedAt:'2026-01-01T00:00:00Z',operationId:null,data:{x:1}};
      const event = store.appendEvent(input); assert.deepEqual(store.appendEvent(input),event); code(() => store.appendEvent({...input,data:{x:2}}),'idempotency_conflict');
      const page = store.subscribeEvents('s',snap.cursor,10); assert.equal(page.status,'events'); if (page.status === 'events') assert.deepEqual(page.events,[event]);
      store.compactEvents('s',event.cursor); assert.deepEqual(store.appendEvent(input),event); assert.equal(store.subscribeEvents('s',snap.cursor,10).status,'snapshot_required'); assert.equal(store.subscribeEvents('s',store.snapshot('s').cursor,10).status,'events');
    } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });

  test('bounded tool projection and live timing survive cursor compaction and restart', async () => {
    const { ToolProgressTracker } = await import('../src/unified/tool-progress.js');
    const { turnProgressCard } = await import('../src/unified/turn-progress-card.js');
    const dir = mkdtempSync(join(tmpdir(), 'tool-projection-'));
    const path = join(dir, 'db');
    let store = new UnifiedStore(path);
    const ref = { provider: 'claude' as const, hostId: 'h', serviceId: 'v', nativeSessionId: 'native' };
    const startedAt = '2026-01-01T00:00:00.000Z';
    const end = Date.parse(startedAt) + 120_001;
    try {
      store.insertSession({ sessionId: 's', native: ref, project: dir, title: 'tools', status: 'idle', revision: 0,
        capabilities: {} as Session['capabilities'],
        control: { serviceId: 'v', owner: 'owner', input: 'available', generation: 0, operationId: null, reason: null } });
      store.setConnectionGeneration('s', 0, 1);
      const turn = { sessionId: 's', turnId: 't', inputId: null, model: null, outputIds: [], endedAt: null, startedAt,
        status: 'running' as const };
      store.putTurn(turn);
      const historicalStart = store.eventWatermark('s');
      assert.equal(store.snapshot('s').value.turnProgress!.timing[0]!.liveStartSequence, null);
      assert.equal(store.observeTurn(turn, Date.parse(startedAt) + 20), true);
      const started = store.snapshot('s').value.turnProgress!.timing[0]!;
      assert.ok(started.liveStartSequence! > historicalStart);
      const runningCursor = store.eventWatermark('s');
      assert.equal(store.observeTurn(turn, Date.parse(startedAt) + 30), false);
      assert.equal(store.eventWatermark('s'), runningCursor);
      const tracker = new ToolProgressTracker();
      const append = (id: string, phase: 'pending' | 'running' | 'succeeded' | 'failed',
        generation = 1, emitter = tracker) => {
        const o = emitter.observe(ref, generation, 't', id, phase, { tool: 'Bash', summary: `Bash · ${id}` });
        assert.equal(o?.type, 'event');
        if (o?.type !== 'event') throw Error('expected tool event');
        const { schemaVersion, sequence, cursor, ...event } = o.event;
        return store.appendObservedEvent({ ...event, sessionId: 's' }, generation);
      };
      assert.equal(append('stale', 'running', 0), false);
      assert.equal(append('long', 'running'), true);
      assert.equal(append('queued', 'pending'), true);
      for (let n = 0; n < 260; n++) {
        assert.equal(append(String(n), 'running'), true);
        assert.equal(append(String(n), n === 0 || n === 259 ? 'failed' : 'succeeded'), true);
      }
      const projection = store.snapshot('s').value.turnProgress!;
      assert.equal(projection.tools.length, 256);
      assert.ok(projection.tools.some(tool => tool.callId === 'long' && tool.phase === 'running'));
      assert.ok(!projection.tools.some(tool => tool.callId === '0' || tool.callId === 'queued'));
      assert.deepEqual(projection.toolCounts, [{ turnId: 't', totalTools: 262, failedTools: 2 }]);
      const cardState = { provider: 'claude', schema: '2.0', message: undefined,
        tools: projection.tools, toolCounts: projection.toolCounts![0], duration: null, files: [] } as const;
      const card = turnProgressCard({ ...cardState, status: 'running' });
      assert.equal(card.executionLog!.count, 262);
      assert.equal(card.executionLog!.failedCount, 2);
      assert.equal(card.executionLog!.runningNote, '⏳ 正在执行：Bash · long');
      assert.equal(card.executionLog!.lines[0], '已省略较早的 247 项');
      assert.equal(turnProgressCard({ ...cardState, status: 'completed' }).text, '完成 262 项工具操作');
      assert.equal(append('0', 'failed', 1, new ToolProgressTracker()), false);
      assert.equal(append('0', 'succeeded', 1, new ToolProgressTracker()), false);
      assert.equal(append('queued', 'running'), true);
      const completed = { ...turn, endedAt: new Date(end).toISOString(), status: 'completed' as const };
      store.putTurn(completed);
      const historicalEnd = store.eventWatermark('s');
      const pendingTiming = store.snapshot('s').value.turnProgress!.timing[0]!;
      assert.equal(pendingTiming.liveStartSequence, started.liveStartSequence);
      assert.equal(pendingTiming.liveEndSequence, null);
      assert.equal(store.observeTurn(completed, end + 10), true);
      assert.equal(store.getSession('s').status, 'idle');
      const completedCursor = store.eventWatermark('s');
      assert.equal(store.observeTurn(completed, end + 20), false);
      assert.equal(store.eventWatermark('s'), completedCursor);
      const checkpoint = store.snapshot('s');
      store.compactEvents('s', checkpoint.cursor);
      store.close();
      store = new UnifiedStore(path);
      const recovered = store.snapshot('s');
      assert.deepEqual(recovered, checkpoint);
      assert.equal(recovered.value.turns[0]?.startedAt, startedAt);
      const { timing, tools, toolCounts } = recovered.value.turnProgress!;
      assert.equal(timing[0]!.endedMs! - timing[0]!.startedMs!, 120_001);
      assert.equal(timing[0]!.liveStartSequence, started.liveStartSequence);
      assert.ok(timing[0]!.liveEndSequence! > historicalEnd);
      assert.deepEqual(toolCounts, [{ turnId: 't', totalTools: 262, failedTools: 2 }]);
      assert.equal(tools.length, 256);
      assert.deepEqual(tools.filter(tool => tool.phase === 'running').map(tool => tool.callId), ['long', 'queued']);
      assert.equal(tools.at(-1)?.phase, 'failed');
      assert.ok(tools.every(tool => tool.connectionGeneration === 1 && tool.sequence > 0));
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('live completion cannot reuse a start from an earlier connection generation', () => {
    const {dir,store} = setup();
    try {
      const turn = { sessionId: 's', turnId: 't', inputId: null, model: null, outputIds: [], endedAt: null,
        startedAt: '2026-01-01T00:00:00.000Z' };
      const start = Date.parse(turn.startedAt);
      assert.equal(store.observeTurn({...turn, status:'running'}, start), true);
      store.setConnectionGeneration('s', 1, 2);
      const completed = {...turn, status:'completed' as const};
      store.putTurn(completed);
      assert.equal(store.observeTurn(completed, start + 120_001), false);
      const timing = store.snapshot('s').value.turnProgress!.timing[0]!;
      assert.equal(timing.liveStartSequence, null);
      assert.equal(timing.liveEndSequence, null);
    } finally { store.close(); rmSync(dir, {recursive:true, force:true}); }
  });

  test('read-only baseline terminalizes existing timing without recording live completion', () => {
    const {dir,path,store} = setup();
    try {
      const startedAt = '2026-01-01T00:00:00.000Z';
      const endedAt = '2026-01-01T00:02:00.000Z';
      const running: Turn = {sessionId:'s',turnId:'t',status:'running',inputId:null,startedAt,endedAt:null,model:null,outputIds:[]};
      store.observeTurn(running,Date.parse(startedAt));
      const runningTiming = store.snapshot('s').value.turnProgress!.timing[0]!;
      const current = store.getSession('s');
      store.updateSession({...current,status:'read_only',revision:current.revision+1,
        control:{...current.control,input:'unavailable',owner:null}},current.revision,current.control.generation);
      const checkpoint = store.snapshot('s').cursor;
      const completed: Turn = {...running,status:'completed',endedAt};
      const historical: Turn = {...completed,turnId:'historical'};
      store.baselineReadonlyTurns('s',[completed,historical]);
      const snapshot = store.snapshot('s');
      assert.equal(snapshot.cursor,checkpoint);
      assert.deepEqual(snapshot.value.turns,[completed,historical]);
      assert.deepEqual(snapshot.value.turnProgress!.timing,[{
        ...runningTiming,endedMs:Date.parse(endedAt),liveEndSequence:null,
      }]);
      const raw = new DatabaseSync(path,{readOnly:true});
      try {
        const row = raw.prepare('SELECT terminal FROM turn_progress_timing WHERE session_id=? AND turn_id=?').get('s','t');
        assert.equal(row?.terminal,1);
      } finally { raw.close(); }
    } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });

  // --- Stage 3 A3: consumer cutover ---
  {
    const identity = { source: 'feishu', subject: 'owner' };
    const id = 's';
    const turn: Turn = { sessionId: id, turnId: 'turn', status: 'running', inputId: null,
      startedAt: null, endedAt: null, model: null, outputIds: [] };
    const question: Interaction = { kind: 'question', interactionId: 'q', sessionId: id, turnId: turn.turnId,
      nativeRequestId: 'native-q', revision: 1, connectionGeneration: 7, status: 'awaiting_answer', expiresAt: null,
      toolInputDigest: null, nativeResult: null, prompt: 'Continue?', choices: ['yes'], multiple: false, allowFreeText: false };
    const answer = { kind: 'question' as const, values: ['yes'] };
    const errCode = (expected: string) => (error: unknown) => error instanceof StoreError && error.detail.code === expected;

    const fixture = (t: TestContext, provider: Provider = 'codex') => {
      const dir = mkdtempSync(join(tmpdir(), 'a3-'));
      const path = join(dir, 'core.sqlite');
      const store = new UnifiedStore(path);
      const db = new DatabaseSync(path);
      const native = { provider, hostId: 'local', serviceId: 'owner', nativeSessionId: id };
      const available = { status: 'available' } as const;
      const s: Session = { sessionId: id, native, project: '/project', title: 'A3', status: 'idle', revision: 1,
        capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
          steer: provider === 'codex' ? available : { status: 'unsupported', reason: 'ACP' },
          interrupt: available, handoff: available, files: available, config: available },
        control: { serviceId: 'owner', owner: 'owner', input: 'available', generation: 7, reason: null, operationId: null } };
      const host = { instance: 'host', barrier: 1, legacy: false, writes: [] as string[], beforeInput: () => {} };
      const live: HostedLiveSnapshot = { session: s, turns: [], activeTurnId: null, interactions: [], messages: [],
        toolProgress: [], connectionGeneration: 7, controlGeneration: 7, subscriptionId: 'sub', hasResidual: false, residualUnknown: false };
      store.attachSession({ targetId: id, operationId: 'seed', idempotencyKey: 'seed', identity, expectedRevision: 0,
        controlGeneration: 0 }, s, { mode: 'interactive' }, 7, live);
      const context = (operationId: string, expectedRevision = store.getSession(id).revision) => ({
        targetId: id, operationId, idempotencyKey: operationId, identity, expectedRevision,
        controlGeneration: store.getSession(id).control.generation,
      });
      const acknowledge = (guard: DispatchGuard, nativeReference: string | null = null) => {
        guard.assertCurrent();
        return { status: 'submitted' as const, nativeReference };
      };
      const port: Partial<HostedContinuityPort> = {
        provider, hostedContinuity: true, onObservation: () => () => {},
        probe: async () => ({ status: 'alive', instanceId: host.instance, releaseDir: '/release' }),
        hostedInstanceId: () => host.instance,
        attachHosted: async (_ref, cursor) => ({
          instanceId: host.instance, releaseDir: '/release', barrierSeq: host.barrier, replayedEvents: [],
          connectionGeneration: live.connectionGeneration!, controlGeneration: live.controlGeneration,
          negotiatedCapabilities: host.legacy ? {} : { subscription_epoch: true },
          ...(live.subscriptionId === undefined ? {} : { subscriptionId: live.subscriptionId }),
          ...(cursor && (host.legacy || cursor.seq === host.barrier) ? { mode: 'replay' as const } : {
            mode: 'snapshot' as const, snapshot: { snapshotId: 'snapshot', barrierSeq: host.barrier,
              ref: [provider, native.hostId, native.serviceId, id], events: [], state: { ...idleRunnerState, data: live } },
          }),
        }),
        commitAck: async () => {},
        read: async () => ({ ...live, session: s, connectionGeneration: live.connectionGeneration! }),
        input: async (_ref, mode, _blocks, guard, turnId) => {
          host.beforeInput();
          const receipt = acknowledge(guard, turnId ?? null);
          host.writes.push(mode);
          return receipt;
        },
        respond: async (_ref, _interaction, value, guard) => {
          assert.deepEqual(value, answer);
          return acknowledge(guard);
        },
        updateSettings: async (_ref, _settings, guard) => {
          const receipt = acknowledge(guard);
          host.writes.push('settings');
          return { ...receipt, settingsApplied: true };
        },
      };
      const core = new UnifiedCore(store, [port as HostedContinuityPort], () => true, () => true, () => true);
      t.after(() => { core.close(); db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
      const restore = async () => assert.equal(await core.restoreInteractiveWithOutcome(id, identity, async () => true), 'restored');
      const replace = async (sameHost = false) => {
        if (!sameHost) host.instance = 'replacement';
        host.barrier++;
        live.subscriptionId = 'new-sub';
        await restore();
        assert.equal(store.getActiveHostedSubscriptionEpoch(id)?.epoch, 8);
      };
      const insert = (item: Interaction = question) => store.insertInteraction(item);
      const response = (operationId: string, item = question) => ({
        context: context(operationId, item.revision), interactionId: item.interactionId,
        expectedConnectionGeneration: item.connectionGeneration, toolInputDigest: null,
        answer: { ...answer, values: [...answer.values] },
      });
      return { core, store, db, host, live, native, restore, replace, insert, response, context };
    };

    for (const legacy of [true, false]) test(`Stage 3 A3: button and form callbacks with ${legacy ? 'legacy generation' : 'request ref'}`, async t => {
      const f = fixture(t);
      await f.restore();
      const previous = { ...question, interactionId: 'previous' };
      const previousForm = { ...question, interactionId: 'previous-form' };
      const second = { ...question, interactionId: 'form' };
      f.live.interactions = [question, second, previous, previousForm];
      f.insert();
      f.insert(second);
      f.insert(previous);
      f.insert(previousForm);
      await f.restore();
      const button = (i: Interaction): Record<string, unknown> => ({ ...interactionCard(i).actions[0]!.value, bindingId: 'binding' });
      const wire = renderQuestionForm(questionForm(second, 'binding')) as {
        body: { elements: { elements: { name?: string; behaviors?: { value: Record<string, unknown> }[] }[] }[] };
      };
      const formElements = wire.body.elements[0]!.elements;
      const formValue = (name: string) => formElements.find(el => el.name === name)!.behaviors![0]!.value;
      const values = [button(question), formValue('submit_question'), formValue('decline_question')];
      for (const value of values) {
        assert.equal(value.connectionGeneration, 7);
        assert.match(String(value.requestRef), /^[a-f0-9]{16}$/);
        if (legacy) delete value.requestRef;
        const fields = { q0_choice: '0' };
        for (const bad of [{ ...value, epoch: 8 }, { ...value, connectionGeneration: undefined }, { ...value, requestRef: 123 }]) {
          assert.throws(() => parseFeishuAction(bad, fields));
        }
        const epochOnly = parseFeishuAction({ ...value, connectionGeneration: undefined, epoch: 7 }, fields);
        assert.ok(epochOnly.action === 'answer' || epochOnly.action === 'answer_form');
        assert.equal(epochOnly.connectionGeneration, 7);
        assert.equal(epochOnly.requestRef, value.requestRef);
        const invalid = parseFeishuAction({ ...value, requestRef: 'tampered' }, fields);
        if (invalid.action === 'answer') await assert.rejects(f.core.resolveInteraction({ ...f.response('bad'), answer: invalid.answer }), errCode('interaction_expired'));
        else if (invalid.action === 'answer_form') assert.throws(() => decodeQuestionForm(invalid, invalid.fields, second, 'binding'), /expired or invalid form/);
        else assert.fail('unexpected action');
      }

      const parsedButton = parseFeishuAction(values[0]);
      const parsedForm = parseFeishuAction(values[1], { q0_choice: '0' });
      assert.equal(parsedButton.action, 'answer');
      assert.equal(parsedForm.action, 'answer_form');
      const form = decodeQuestionForm(parsedForm, parsedForm.fields, second, 'binding');
      for (const [operationId, parsed] of [['button', parsedButton], ['form', form]] as const) {
        const req = { ...f.response(operationId), interactionId: parsed.interactionId,
          expectedConnectionGeneration: parsed.connectionGeneration, answer: parsed.answer };
        const registered = await f.core.resolveInteraction(req);
        assert.equal(registered.status, 'received');
        assert.deepEqual((f.store.getOutbox(operationId).payload as ResolveInteraction).answer, answer);
        assert.deepEqual(await f.core.resolveInteraction(req), registered);
        assert.equal((await f.core.dispatch(operationId)).status, 'accepted');
        const target = f.store.getInteraction(parsed.interactionId);
        await f.core.observe({
          type: 'interaction', ref: f.native,
          interaction: { ...target, status: 'resolved', nativeResult: { status: 'accepted', source: 'native', answer } },
          responseEvidence: { operationId, interactionId: target.interactionId, nativeRequestId: target.nativeRequestId,
            connectionGeneration: target.connectionGeneration, answerDigest: answerDigest(answer) },
        });
        assert.equal(f.store.getOperation(operationId).status, 'completed');
        assert.equal(f.store.getInteraction(parsed.interactionId).status, 'resolved');
      }
      const oldButton = button(previous);
      if (legacy) delete oldButton.requestRef;
      const oldForm = parseFeishuAction({ ...values[1], interactionId: previousForm.interactionId,
        ...(!legacy ? { requestRef: questionForm(previousForm, 'binding').requestRef } : {}) }, { q0_choice: '0' });
      assert.equal(oldForm.action, 'answer_form');
      assert.equal(oldForm.connectionGeneration, 7);
      assert.doesNotThrow(() => decodeQuestionForm(oldForm, oldForm.fields, previousForm, 'binding'));
      f.live.interactions = [];
      await f.replace(true);
      const old = parseFeishuAction(oldButton);
      assert.equal(old.action, 'answer');
      assert.equal(old.connectionGeneration, 7);
      await assert.rejects(f.core.resolveInteraction({ ...f.response('stale', previous),
        expectedConnectionGeneration: old.connectionGeneration, answer: old.answer }), errCode('interaction_expired'));
      assert.throws(() => decodeQuestionForm(oldForm, oldForm.fields, f.store.getInteraction(previousForm.interactionId), 'binding'), /expired or invalid form/);
    });

    test('Stage 3 A3: Pending Hub forwards request refs through the existing form payload and rejects a tampered ref', async t => {
      const f = fixture(t);
      await f.restore();
      f.insert();
      const bindingId = createHash('sha256').update(DEFAULT_PENDING_ROOT_KEY).digest('hex').slice(0, 16);
      const form = questionForm(question, bindingId);
      const value = { action: 'answer_form', bindingId, entry: 'hub', interactionId: question.interactionId,
        revision: form.revision, connectionGeneration: form.connectionGeneration, requestRef: form.requestRef };
      const submit = (requestRef: unknown) => {
        const action = parseFeishuAction({ ...value, requestRef }, { q0_choice: '0' });
        assert.equal(action.action, 'answer_form');
        return executePendingSubmit({
          rootKey: DEFAULT_PENDING_ROOT_KEY, autoDispatch: false, service: f.core, decisionStore: undefined,
          now: Date.now, getRef: () => null, getSourceDestination: () => 'source',
          checkEnvelopeAuth: async () => {}, refresh: async () => ({ sourceUpdated: false, hubUpdated: false }),
        }, 'hub', { eventId: 'event', destination: 'hub', identity }, {
          kind: 'question_form', sourceSessionId: id, bindingId, interactionId: action.interactionId,
          revision: action.revision, connectionGeneration: action.connectionGeneration, fields: action.fields,
        });
      };
      const customBindingId = createHash('sha256').update('pending-hub:custom').digest('hex').slice(0, 16);
      const customAction = parseFeishuAction({ ...value, entry: undefined, bindingId: customBindingId, requestRef: 'tampered' }, { q0_choice: '0' });
      assert.equal(customAction.action, 'answer_form');
      assert.throws(() => decodeQuestionForm({ ...customAction, requestRef: undefined }, customAction.fields, question, customBindingId), /expired or invalid form/);
      await assert.rejects(submit('tampered'), /expired or invalid form/);
      const accepted = await submit(form.requestRef);
      assert.equal(accepted.operation?.status, 'received');
      assert.equal((await submit(form.requestRef)).operation?.operationId, accepted.operation?.operationId);
    });

    for (const status of ['expired', 'cancelled'] as const) test(`Stage 3 A3: historical ${status} cannot prove a response`, async t => {
      const f = fixture(t);
      await f.restore();
      f.insert();
      const req = f.response('response');
      await f.core.resolveInteraction(req);
      await f.core.dispatch('response');
      const pending = f.store.getInteraction(question.interactionId);
      const unanswered = { ...question, interactionId: 'unanswered-hist' };
      f.insert(unanswered);
      await f.replace();
      f.db.prepare('UPDATE interactions SET value=? WHERE id=?').run(JSON.stringify(pending), pending.interactionId);
      f.db.prepare('UPDATE interactions SET value=? WHERE id=?').run(JSON.stringify(unanswered), unanswered.interactionId);
      const nativeResult = { status: 'accepted' as const, source: 'native', answer: req.answer };
      const resolved = { type: 'interaction' as const, ref: f.native,
        interaction: { ...question, status: 'resolved' as const, nativeResult }, responseEvidence: {
          operationId: 'response', interactionId: question.interactionId, nativeRequestId: question.nativeRequestId,
          connectionGeneration: 7, answerDigest: answerDigest(req.answer),
        } };
      await assert.rejects(f.core.observe(resolved), errCode('interaction_expired'));
      await assert.rejects(f.core.observe({ type: 'interaction', ref: f.native,
        interaction: { ...question, status, nativeRequestId: 'wrong' } }), errCode('interaction_expired'));
      await f.core.observe({ type: 'interaction', ref: f.native, interaction: { ...question, status, nativeResult } });
      await f.core.observe({ type: 'interaction', ref: f.native, interaction: { ...unanswered, status, nativeResult } });
      const closed = f.store.getInteraction(question.interactionId);
      assert.equal(closed.status, status);
      assert.deepEqual(closed.nativeResult, { status: 'unknown', source: 'native' });
      assert.deepEqual(f.store.getInteraction(unanswered.interactionId).nativeResult, { status: 'unknown', source: 'native' });
      assert.equal(f.db.prepare('PRAGMA user_version').get()?.user_version, 2);
      await assert.rejects(f.core.observe(resolved), errCode('interaction_expired'));
      assert.notEqual(f.store.getOperation('response').status, 'completed');
    });

    test('Stage 3 A3: host replacement expires a registered steer before dispatch', async t => {
      const f = fixture(t);
      await f.restore();
      f.store.putTurn(turn);
      const cap = await f.core.captureSteer(identity, id);
      const req = (operationId: string): SubmitInput => ({
        context: f.context(operationId), mode: 'steer', blocks: [{ type: 'text', text: 'redirect' }],
        requiredTurnId: cap.turnId, expectedConnectionGeneration: cap.connectionGeneration,
      });
      await f.core.submitInput(req('registered'));
      await f.replace();
      await assert.rejects(f.core.submitInput(req('stale')), errCode('interaction_expired'));
      assert.equal((await f.core.dispatch('registered')).error?.code, 'interaction_expired');
      assert.deepEqual(f.host.writes, []);
    });

    test('Stage 3 A3: steer rechecks the captured turn and business epoch through dispatch', async t => {
      const f = fixture(t);
      await f.restore();
      f.store.putTurn(turn);
      const cap = await f.core.captureSteer(identity, id);
      assert.equal(cap.connectionGeneration, 7);
      const req = (op: string, generation = cap.connectionGeneration): SubmitInput => ({
        context: f.context(op), mode: 'steer', blocks: [{ type: 'text', text: 'redirect' }],
        requiredTurnId: cap.turnId, expectedConnectionGeneration: generation,
      });
      await f.core.submitInput(req('in-flight'));
      await f.core.submitInput(req('closed'));
      f.host.beforeInput = () => {
        f.db.exec("UPDATE hosted_subscription_epochs SET epoch=8 WHERE epoch=7");
      };
      assert.equal((await f.core.dispatch('in-flight')).error?.code, 'interaction_expired');
      f.host.beforeInput = () => {};
      assert.equal((await f.core.captureSteer(identity, id)).connectionGeneration, 8);
      await assert.rejects(f.core.submitInput(req('stale')), errCode('interaction_expired'));
      assert.equal((await f.core.dispatch('closed')).error?.code, 'interaction_expired');
      await f.core.submitInput(req('unclaimed', 8));
      f.db.exec("UPDATE hosted_subscription_epochs SET state='closed' WHERE epoch=8");
      assert.equal(f.store.claimOutbox('unclaimed'), false);
      assert.equal(f.store.getOperation('unclaimed').error?.code, 'interaction_expired');
      await assert.rejects(f.core.captureSteer(identity, id), errCode('control_conflict'));
      await assert.rejects(f.core.submitInput(req('no-active')), errCode('interaction_expired'));
      await assert.rejects(f.core.resolveInteraction(f.response('closed-answer')), errCode('interaction_expired'));
      f.store.setConnectionGeneration(id, 7, 9);
      assert.equal((await f.core.captureSteer(identity, id)).connectionGeneration, 9);
      const v1q = { ...question, interactionId: 'v1-q', connectionGeneration: 9 };
      f.insert(v1q);
      const v1req = f.response('v1-ans', v1q);
      assert.equal((await f.core.resolveInteraction(v1req)).status, 'received');
      assert.equal((await f.core.dispatch('v1-ans')).status, 'accepted');
      assert.deepEqual(f.host.writes, []);
    });

    for (const provider of ['agy', 'claude'] as const) test(`Stage 3 A3: ${provider} rejects explicit steer`, async t => {
      const f = fixture(t, provider);
      await f.restore();
      await assert.rejects(f.core.captureSteer(identity, id), errCode('unsupported'));
    });

    test('Stage 3 A3: turn progress preserves both delegated calls with a reused ID', t => {
      const { store } = fixture(t);
      store.putTurn(turn);
      for (const generation of [7, 8]) {
        if (generation === 8) store.setConnectionGeneration(id, 7, 8);
        assert.equal(store.appendObservedEvent({ eventId: `tool-${generation}`, sessionId: id, objectId: 'call',
          objectRevision: 1, type: 'tool.updated', occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), operationId: null,
          data: { callId: 'call', turnId: turn.turnId, tool: 'invoke_subagent', phase: 'running', summary: `delegate epoch ${generation}` },
        }, generation), true);
      }
      const tools = store.snapshot(id).value.turnProgress!.tools;
      assert.deepEqual(tools.map(item => item.connectionGeneration), [7, 8]);
      const card = turnProgressCard({ provider: 'codex', schema: '2.0', turnId: turn.turnId, status: 'running',
        tools, message: undefined, duration: null, files: [] });
      assert.match(card.text, /delegate epoch 7/);
      assert.match(card.text, /delegate epoch 8/);
    });

    for (const change of ['reload', 'replacement', 'legacy replay'] as const) test(`Stage 3 A3: settings cache across lease rotation and ${change}`, async t => {
      const f = fixture(t);
      await f.restore();
      await f.core.updateSessionSettings({ context: f.context('settings'), payload: { model: 'model', preferences: {} } });
      assert.equal((await f.core.dispatch('settings')).status, 'completed');
      const submit = async (op: string) => {
        await f.core.submitInput({ context: f.context(op), mode: 'new', blocks: [{ type: 'text', text: 'next' }] });
        assert.equal((await f.core.dispatch(op)).status, 'accepted');
      };
      await f.restore();
      await submit('same');
      assert.deepEqual(f.host.writes, ['settings', 'new']);
      if (change === 'legacy replay') {
        f.host.legacy = true;
        await f.restore();
        assert.equal(f.store.connectionGeneration(id), 7);
      } else await f.replace(change === 'reload');
      await submit('changed');
      assert.deepEqual(f.host.writes, ['settings', 'new', 'settings', 'new']);
    });
  }
}
