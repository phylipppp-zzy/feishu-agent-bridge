import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseFeishuText } from '../src/unified/feishu-codec.js';
import type { ChannelAction, FeishuPort } from '../src/unified/feishu-channel.js';
import { FeishuSdkPort, handleSdkCardCallback } from '../src/unified/feishu-sdk-port.js';
import { AgyAcpTransport } from '../src/unified/agy-transport.js';
import type { AgyRequestOptions } from '../src/unified/agy/transport-common.js';
import { AgyAdapter } from '../src/unified/agy-adapter.js';
import { ClaudeAdapter } from '../src/unified/claude-adapter.js';
import { CodexAdapter } from '../src/unified/codex-adapter.js';
import { CodexTransport } from '../src/unified/codex-transport.js';
import { AgyCatalog } from '../src/unified/agy-catalog.js';
import { createHostedBridgePort, readHostedLocal } from '../src/unified/hosted-restore.js';
import { createIntegratedRuntime, createLiveRuntime, liveRuntimeLifecycle, UnifiedRuntime, validateRuntimeConfig, type RuntimeConfig } from '../src/unified/runtime.js';
import { isStampedProcessAlive, processStamp, SessionHostLauncher } from '../src/unified/session-host/launcher.js';
import { SessionHostClient, type ClientOptions } from '../src/unified/session-host/client.js';
import { SessionHostJournal } from '../src/unified/session-host/journal.js';
import { SessionHostRegistry } from '../src/unified/session-host/registry.js';
import { UnifiedStore } from '../src/unified/store.js';
import { UnifiedCore } from '../src/unified/service.js';
import { contractError } from '../src/unified/errors.js';
import { AgyQuotaClient } from '../src/unified/agy-quota.js';
import type { ChannelCard } from '../src/unified/feishu-cards.js';
import type { DispatchGuard, HostedContinuityPort, PlatformObservation, PlatformPort } from '../src/unified/adapter.js';
import { answerDigest, type Interaction, type Message, type NativeSessionRef, type Provider, type Session, type Turn } from '../src/unified/contracts.js';
import { AdapterSessionHostRunner, HostedPlatformPort, localHostedRead, type HostedLiveSnapshot, type HostedObservationHandler, type HostEvent } from '../src/unified/session-host/hosted-port.js';
import { HostError, type Fields } from '../src/unified/session-host/protocol.js';
import { idleRunnerState } from '../src/unified/session-host/server.js';

const filename = fileURLToPath(import.meta.url);
const releaseDir = resolve(dirname(filename), '../..');
const identity = { source: 'feishu', subject: 'owner' };
const destination = 'chat';
const ref = { provider: 'agy', hostId: 'bridge-fixture', serviceId: 'agy-fixture', nativeSessionId: 'hosted-fixture' } as const;
const hostRef = [ref.provider, ref.hostId, ref.serviceId, ref.nativeSessionId] as const;
const seedOperation = 'bridge-create';
type OriginalCard = { messageId: string; action: Extract<ChannelAction, { action: 'answer' }> };

function config(dir: string, provider: Provider = 'agy', codexEndpoint = 'codex-proxy://default'): RuntimeConfig {
  return {
    coreDb: join(dir, 'core.sqlite'), channelDb: join(dir, 'channel.sqlite'), artifactStatePath: join(dir, 'artifacts'),
    hostId: ref.hostId, agy: { serviceId: ref.serviceId }, claudeServiceId: 'claude-fixture', codexServiceId: 'codex-fixture',
    claudeStateDir: dir, codexEndpoint, ownerOpenId: identity.subject,
    allowedDestinations: [destination], intervalMs: 100, autoResumeOnRestart: true,
    allowedProjectRoots: [dir], outputRoots: [dir],
    catalogSources: [{ provider, directory: join(dir, 'catalog'), hostId: ref.hostId, serviceId: `${provider}-fixture` }],
    sessionHost: { enabled: true, drainTimeoutMs: 2_000 },
  };
}
function lines<T>(path: string): T[] {
  try { return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, why: string): Promise<T> {
  const limit = Date.now() + 8_000;
  while (Date.now() < limit) {
    const value = await read();
    if (value !== false && value !== undefined) return value;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${why}`);
}

function fakeAcp(dir: string): void {
  writeFileSync(join(dir, 'acp.mjs'), `
    import { createInterface } from 'node:readline';
    import { appendFileSync, existsSync } from 'node:fs';
    const sessionId = ${JSON.stringify(ref.nativeSessionId)};
    const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
    const update = update => send({ method: 'session/update', params: { sessionId, update } });
    const text = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    let prompt, sentOffline = false, offlineComplete = false;
    createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line);
      appendFileSync(${JSON.stringify(join(dir, 'native.log'))}, line + '\\n');
      const { id, method, params } = message;
      const reply = result => send({ id, result });
      if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      else if (method === 'session/new' || method === 'session/load') reply({ sessionId });
      else if (method === 'session/prompt') {
        prompt = id;
        offlineComplete = params.prompt[0]?.text === 'complete offline';
        text('First chunk.');
        if (!offlineComplete) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'approve-tool', status: 'pending', kind: 'execute', title: 'Fixture' });
          send({ id: 'approve-native', method: 'session/request_permission', params: {
            sessionId, toolCall: { toolCallId: 'approve-tool', kind: 'execute', title: 'Fixture', rawInput: { CommandLine: 'true' } },
            options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
          } });
        }
      } else if (id === 'approve-native' && 'result' in message) {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'approve-tool', status: 'completed' });
        text(' Original approval accepted.');
        send({ id: prompt, result: { stopReason: 'end_turn' } });
      } else if (id !== undefined) reply({});
    });
    setInterval(() => {
      if (prompt === undefined || sentOffline || !existsSync(${JSON.stringify(join(dir, 'emit-offline'))})) return;
      sentOffline = true;
      text(' Offline continuation.');
      if (offlineComplete) send({ id: prompt, result: { stopReason: 'end_turn' } });
      appendFileSync(${JSON.stringify(join(dir, 'native.log'))}, JSON.stringify({ offline: true }) + '\\n');
    }, 20).unref();
  `);
}

function fakeClaude(dir: string, offlineCompletion: boolean): string {
  const script = join(dir, 'claude-host.mjs');
  writeFileSync(script, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { FakeQuery } from ${JSON.stringify(new URL('./claude-fake-query.js', import.meta.url).href)};
    import { ClaudeSessionHostRunner } from ${JSON.stringify(new URL('../src/unified/session-host/providers/claude-runner.js', import.meta.url).href)};
    import { runSessionHost } from ${JSON.stringify(new URL('../src/unified/session-host/host-main.js', import.meta.url).href)};
    const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, i) =>
      [process.argv[2 + 2*i], process.argv[3 + 2*i]]));
    const log = value => appendFileSync(${JSON.stringify(join(dir, 'native.log'))}, JSON.stringify(value) + '\\n');
    const sdk = {
      listSessions: async () => [], getSessionMessages: async () => [],
      query: ({ prompt, options }) => {
        const fake = new FakeQuery(options, prompt);
        const emit = event => fake.emit({ type: 'stream_event', event, session_id: fake.sessionId, parent_tool_use_id: null });
        const delta = text => emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        void (async () => {
          const input = await fake.nextMessage(1, 5000);
          log({ method: 'session/prompt' });
          emit({ type: 'message_start', message: { id: 'claude-stream' } });
          emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          delta('First chunk.');
          const toolId = 'claude-tool-id';
          const answer = ${offlineCompletion} ? null : options.canUseTool('AskUserQuestion', {
            questions: [{ question: 'Which option?', options: [{ label: 'A' }] }],
          }, { signal: new AbortController().signal, suggestions: [], toolUseID: toolId, requestId: 'request' });
          while (!existsSync(${JSON.stringify(join(dir, 'emit-offline'))})) await sleep(20);
          delta(' Offline continuation.');
          log({ offline: true });
          if (answer) {
            log({ id: 'approve-native', decision: await answer });
            fake.emit({ type: 'user', session_id: fake.sessionId, message: { content: [
              { type: 'tool_result', tool_use_id: toolId, content: 'answered' },
            ] } });
          }
          emit({ type: 'message_stop' });
          fake.result([input.uuid]);
        })().catch(error => log({ error: String(error) }));
        return fake;
      },
    };
    await runSessionHost({
      provider: args['--provider'], key: args['--key'], stateDir: args['--state-dir'], runtimeDir: args['--runtime-dir'],
      releaseDir: args['--release-dir'], configFile: args['--config-file'],
    }, (_provider, config, bootstrap) => new ClaudeSessionHostRunner({
      ...bootstrap, stateDir: config.claudeStateDir, sdk, approvalPolicy: { enabled: false },
    }));
  `);
  return script;
}

async function fakeCodex(t: TestContext, dir: string, offlineCompletion: boolean): Promise<string> {
  type Socket = { on(event: 'message', handle: (data: Buffer) => void): void; send(data: string): void; terminate(): void };
  const { WebSocketServer } = createRequire(import.meta.url)('ws') as {
    WebSocketServer: new (options: { host: string; port: number }) => NodeJS.EventEmitter & {
      address(): { port: number }; clients: Set<Socket>; close(done: () => void): void;
    };
  };
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const threadId = 'codex-hosted-fixture';
  const turn = { id: 'codex-turn', status: 'inProgress', items: [] as Fields[] };
  const thread = () => ({ id: threadId, cwd: dir, name: 'Fixture', status: { type: 'idle' }, turns: [] });
  const log = (value: Fields) => appendFileSync(join(dir, 'native.log'), JSON.stringify(value) + '\n');
  let offline: NodeJS.Timeout | undefined;
  t.after(async () => {
    if (offline) clearInterval(offline);
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>(done => ws.close(done));
  });
  ws.on('connection', (socket: Socket) => socket.on('message', data => {
    const { id, method } = JSON.parse(data.toString()) as Fields;
    const send = (value: Fields) => socket.send(JSON.stringify(value));
    const reply = (result: Fields) => send({ id, result });
    const notify = (method: string, data: Fields) => send({ method, params: { threadId, turnId: turn.id, ...data } });
    const delta = (delta: string) => notify('item/agentMessage/delta', { itemId: 'message', delta });
    const complete = () => {
      notify('item/completed', { item: { id: 'message', type: 'agentMessage', text: 'First chunk. Offline continuation.' } });
      notify('turn/completed', { turn: { ...turn, status: 'completed' } });
    };
    if (method === 'initialize') reply({});
    else if (method === 'thread/start' || method === 'thread/read') reply({ thread: thread() });
    else if (method === 'turn/start') {
      log({ method: 'session/prompt' });
      notify('turn/started', { turn });
      reply({ turn });
      delta('First chunk.');
      if (!offlineCompletion) send({ id: 'approve-native', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: turn.id, itemId: 'approval', command: 'true', availableDecisions: ['accept', 'decline'] } });
      offline = setInterval(() => {
        try { readFileSync(join(dir, 'emit-offline')); } catch { return; }
        clearInterval(offline);
        delta(' Offline continuation.');
        log({ offline: true });
        if (offlineCompletion) complete();
      }, 20);
    } else if (id === 'approve-native') {
      log({ id });
      notify('serverRequest/resolved', { requestId: id });
      complete();
    }
  }));
  await once(ws, 'listening');
  return `ws://127.0.0.1:${ws.address().port}`;
}

async function bridgeWorker(dir: string): Promise<void> {
  const { provider, codexEndpoint, hostEntryScript } = JSON.parse(readFileSync(join(dir, 'providers.json'), 'utf8')) as {
    provider: Provider; codexEndpoint?: string; hostEntryScript?: string;
  };
  const runtimeConfig = config(dir, provider, codexEndpoint);
  const serviceId = `${provider}-fixture`;
  const catalog = { brainDir: join(dir, 'brain'), dbPath: join(dir, 'summaries.sqlite') };
  const local = provider === 'claude' ? new ClaudeAdapter(ref.hostId, serviceId, dir) :
    provider === 'codex' ? new CodexAdapter(new CodexTransport(runtimeConfig.codexEndpoint), ref.hostId, serviceId) :
      new AgyAdapter(new AgyAcpTransport(), new AgyCatalog(catalog), ref.hostId, serviceId);
  const approvalPolicy = { enabled: false };
  const bootstrap = provider === 'claude' ? { claudeStateDir: dir, approvalPolicy } :
    provider === 'codex' ? { codexEndpoint: runtimeConfig.codexEndpoint, approvalPolicy } :
      { catalog, approvalPolicy, transport: { agyBin: process.execPath, prependArgs: [join(dir, 'acp.mjs')], sandbox: false } };
  const registry = new SessionHostRegistry(dir);
  const bridgeEpoch = registry.allocateBridgeEpoch();
  registry.close();
  const hosted = createHostedBridgePort({
    local, hostId: ref.hostId, serviceId, releaseDir, stateDir: dir, runtimeDir: join(dir, 'run'),
    bridgeEpoch, detachedOnly: true, allowDetachedFallback: true, requestTimeoutMs: 3_000,
    config: bootstrap, ...(hostEntryScript ? { hostEntryScript } : {}),
  });
  let crashBeforeAck = false;
  const base = new Proxy(hosted, { get(target, key) {
    if (key === 'commitAck') return async (...args: Parameters<NonNullable<HostedContinuityPort['commitAck']>>) => {
      if (crashBeforeAck) {
        writeFileSync(join(dir, 'committed-without-ack'), String(args[1]));
        await new Promise<never>(() => {});
      }
      return target.commitAck!(...args);
    };
    return Reflect.get(target, key);
  } });
  let receivingStopped = false;
  const deliveryLog = join(dir, 'feishu.log');
  const record = (kind: 'send' | 'update', messageId: string, card: ChannelCard, deliveryId: string) => {
    appendFileSync(deliveryLog, JSON.stringify({ kind, messageId, card, deliveryId, receivingStopped }) + '\n');
  };
  const feishu: FeishuPort = {
    stopReceiving: () => { receivingStopped = true; },
    async send(_destination, card, deliveryId, guard) {
      await guard?.();
      const messageId = `feishu-${deliveryId}`;
      record('send', messageId, card, deliveryId);
      return messageId;
    },
    async update(_destination, messageId, card, deliveryId, guard) {
      await guard?.();
      record('update', messageId, card, deliveryId);
    },
    async sendFile() {},
  };
  const runtime = await createIntegratedRuntime(runtimeConfig, feishu, [base]);
  const mappedSession = () => runtime.store.listSessions().find(session => session.native.provider === provider);
  const snapshot = () => {
    const mapped = mappedSession();
    if (!mapped) return null;
    return { ...runtime.store.snapshot(mapped.sessionId).value, cursor: runtime.store.getHostedCursor(mapped.sessionId),
      pendingVerification: runtime.core.isPendingHostedVerification(mapped.sessionId),
      survived: runtime.core.didHostedSessionSurvive(mapped.sessionId), cards: runtime.channel.listInteractionCards(),
      candidate: runtime.channel.peekRestartResumeCandidate(mapped.sessionId) };
  };
  const send = (message: object) => new Promise<void>((resolve, reject) => {
    process.send!(message, (error: Error | null) => { if (error) reject(error); else resolve(); });
  });
  async function handle(command: string, input: string | OriginalCard | undefined): Promise<unknown> {
    switch (command) {
      case 'seed': {
        await runtime.core.createSession({ context: { operationId: seedOperation, idempotencyKey: seedOperation,
          targetId: 'new:chat', expectedRevision: 0, controlGeneration: 0, identity },
        payload: { provider, project: dir, model: null } });
        const op = await runtime.core.dispatch(seedOperation);
        assert.equal(op.status, 'completed');
        const session = mappedSession()!;
        assert.ok(runtime.store.getHostedCursor(session.sessionId), JSON.stringify(await runtime.core.health()));
        await runtime.channel.handle({ eventId: 'bridge-attach', destination, identity }, { action: 'attach', ...session.native, mode: 'interactive' });
        const binding = runtime.channel.bindingsForRestore().find(value => value.sessionId === session.sessionId);
        if (!binding) {
          const operation = runtime.channel.operationForEvent('bridge-attach');
          assert.ok(operation);
          await runtime.channel.advanceOperation(operation.operationId);
        }
        assert.equal(runtime.channel.accessMode(destination), 'interactive');
        await runtime.handleTrusted({ eventId: 'initial-input', destination, identity },
          { action: 'input', text: String(input), mode: 'new' });
        await runtime.flushInteractive();
        return snapshot();
      }
      case 'snapshot': await runtime.flushInteractive(); return snapshot();
      case 'restore': await runtime.restoreBindings(); await runtime.flushInteractive(); return snapshot();
      case 'answer': {
        const card = input as OriginalCard;
        await runtime.handleTrusted({ eventId: 'old-feishu-card', destination, identity, cardMessageId: card.messageId }, card.action);
        await runtime.flushInteractive();
        return snapshot();
      }
      case 'fault': crashBeforeAck = true; return true;
      case 'close': await runtime.close(); return true;
      default: throw new Error('unknown bridge command');
    }
  }
  process.on('message', ({ command, input }: { command: string; input?: string | OriginalCard }) => {
    void (async () => {
      try {
        await send({ value: await handle(command, input) });
        if (command === 'close') process.disconnect();
      } catch (error) {
        await send({ error: error instanceof Error ? error.stack : JSON.stringify(error) });
      }
    })();
  });
  process.once('SIGTERM', () => { void runtime.close().then(() => process.disconnect()); });
  await send({ value: bridgeEpoch });
}

type WorkerState = NonNullable<ReturnType<UnifiedStore['snapshot']>['value']> & {
  cursor: ReturnType<UnifiedStore['getHostedCursor']>;
  pendingVerification: boolean;
  survived: boolean;
  cards: Array<{ messageId: string; interactionId: string; revision: number }>;
  candidate: unknown;
};
function nextReply<T>(child: ChildProcess): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const exited = (code: number | null, signal: string | null) => reject(new Error(`bridge exited: ${code ?? signal}`));
    child.once('exit', exited);
    child.once('message', ({ error, value }: { error?: string; value: T }) => {
      child.off('exit', exited);
      if (error) reject(new Error(error)); else resolve(value);
    });
  });
}

async function startBridge(t: TestContext, dir: string) {
  const child = fork(filename, [], { cwd: dir, env: { ...process.env, HOSTED_RESTORE_TEST_WORKER: dir }, execArgv: ['--no-warnings'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const epoch = await nextReply<number>(child);
  return {
    child, epoch,
    async call<T>(command: string, input?: string | OriginalCard): Promise<T> {
      const reply = nextReply<T>(child);
      child.send({ command, input });
      return reply;
    },
    async stop(signal: 'SIGTERM' | 'SIGKILL') {
      const exit = once(child, 'exit');
      child.kill(signal);
      const [code, actualSignal] = await exit;
      if (signal === 'SIGTERM') assert.equal(code, 0);
      else assert.equal(actualSignal, signal);
    },
  };
}

type Delivery = { kind: 'send' | 'update'; messageId: string; card: ChannelCard; deliveryId: string };

async function sessionFixture(t: TestContext, feishu: FeishuPort = { async send() { return 'card'; }, async update() {}, async sendFile() {} }, autoTakeControlOnInput = false, extraSessions = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hr-projection-'));
  mkdirSync(join(dir, 'catalog'));
  const cfg = { ...config(dir), autoTakeControlOnInput, allowedDestinations: [destination, 'chat-2', 'chat-3'] };
  const available = { status: 'available' } as const;
  const nativeSession: Session = { native: ref, project: dir, title: 'Fixture', status: 'waiting_approval', revision: 8,
    sessionId: ref.nativeSessionId,
    control: { serviceId: ref.serviceId, owner: ref.serviceId, generation: 9, input: 'available', operationId: null, reason: null },
    capabilities: { view: available, send: available, queue: available, answer: available, approve: available,
      steer: { status: 'unsupported', reason: 'ACP' }, interrupt: available, handoff: available, files: available, config: available },
  };
  const nativeInteraction: Interaction = { interactionId: 'original-approval', sessionId: ref.nativeSessionId, turnId: 'turn',
    nativeRequestId: 'native-request', connectionGeneration: 5, revision: 4, status: 'awaiting_answer', expiresAt: null,
    kind: 'approval', tool: 'Bash', action: 'Run tool', scope: 'this_request', toolInputDigest: 'digest', nativeResult: null };
  const nativeTurn: Turn = { turnId: 'turn', sessionId: ref.nativeSessionId, status: 'running', inputId: null,
    startedAt: new Date().toISOString(), endedAt: null, model: null, outputIds: [] };
  const session = { ...nativeSession, sessionId: 'mapped-session' };
  const store = new UnifiedStore(cfg.coreDb);
  store.attachSession({ operationId: 'hosted-attach', idempotencyKey: 'hosted-attach', targetId: session.sessionId,
    expectedRevision: 0, controlGeneration: 0, identity }, session, { mode: 'interactive' }, 5,
  { messages: [], turns: [nativeTurn], interactions: [nativeInteraction] });
  store.setHostedCursor(session.sessionId, { instanceId: 'original-host', lastSeq: 5, releaseDir });
  const additional = extraSessions ? ['2', '3'].map(suffix => {
    const extra = { ...session, sessionId: `mapped-${suffix}`, native: { ...ref, nativeSessionId: `hosted-${suffix}` } };
    store.attachSession({ operationId: `seed-${suffix}`, idempotencyKey: `seed-${suffix}`, targetId: extra.sessionId,
      expectedRevision: 0, controlGeneration: 0, identity }, extra, { mode: 'interactive' }, 5);
    store.putTurn({ ...nativeTurn, sessionId: extra.sessionId });
    return extra;
  }) : [];
  store.close();
  let handler: HostedObservationHandler | undefined;
  let acks: number[] = [];
  let attachCalls = 0;
  let detachCalls = 0;
  let closeOptions: { detachOnly?: boolean } | undefined;
  const inputReceipts = new Map<string, string>();
  const journalReceipts = new Map<string, unknown>();
  const offsets: Array<{ connection: number; control: number } | null> = [];
  let instanceId = 'original-host';
  let attachedInstance: string | undefined;
  const live: HostedLiveSnapshot = { session: nativeSession, turns: [nativeTurn], messages: [], interactions: [nativeInteraction],
    activeTurnId: nativeTurn.turnId, connectionGeneration: 5, controlGeneration: 9, toolProgress: [], hasResidual: false, residualUnknown: false };
  let mutateBeforeCommit: (() => void) | undefined;
  let ackFailure: Error | undefined;
  let dead = false;
  const base = new AgyAdapter(new AgyAcpTransport(), new AgyCatalog({ brainDir: dir }), ref.hostId, ref.serviceId);
  const port = Object.assign(base, {
    hostedContinuity: true,
    probe: async (): ReturnType<NonNullable<HostedContinuityPort['probe']>> => ({
      status: dead ? 'dead' : 'alive', instanceId, releaseDir, nativeActive: live.session?.control.input === 'available',
    }),
    hostedInstanceId: () => attachedInstance,
    hasActiveNativeSession: () => !!attachedInstance && live.session?.control.input === 'available',
    async attachHosted(native: NativeSessionRef = ref) {
      attachCalls++;
      mutateBeforeCommit?.();
      attachedInstance = instanceId;
      return { mode: 'snapshot' as const, instanceId, releaseDir, barrierSeq: 6, connectionGeneration: 17,
        controlGeneration: 18, replayedEvents: [], snapshot: { snapshotId: 'snapshot', barrierSeq: 6, ref: [native.provider, native.hostId, native.serviceId, native.nativeSessionId] as const,
          events: [], state: { ...idleRunnerState, data: live } } };
    },
    async commitAck(_ref: typeof ref, seq: number) {
      if (ackFailure) throw ackFailure;
      assert.equal(runtime.store.getHostedCursor(session.sessionId)?.lastSeq, seq);
      acks.push(seq);
    },
    async detachHosted() { detachCalls++; attachedInstance = undefined; },
    setHostedGenerationOffset(_ref: typeof ref, offset: { connection: number; control: number } | null) { offsets.push(offset); },
    readHostedInputReceipt(_ref: typeof ref, _instanceId: string, operationId: string) {
      return inputReceipts.get(operationId) ?? null;
    },
    readHostedReceipt(_ref: typeof ref, _instanceId: string, operationId: string) {
      const input = inputReceipts.get(operationId);
      const receipt = journalReceipts.get(operationId) ?? (input ? { status: 'submitted', nativeReference: input } : undefined);
      return receipt ? { state: 'terminal' as const, digest: 'fixture-digest', receipt } : undefined;
    },
    setHostedObservationHandler(value: HostedObservationHandler | undefined) { handler = value; },
    async close(options?: { detachOnly?: boolean }) { closeOptions = options; },
  } satisfies Partial<HostedContinuityPort>);
  const runtime = await createIntegratedRuntime(cfg, feishu, [port]);
  t.after(async () => {
    try { await runtime.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const emit = (seq: number, observation: PlatformObservation) => handler!(observation, {
    instanceId: 'original-host', seq, ref: hostRef, connectionGeneration: 17, lease: 'lease', observation,
  } satisfies HostEvent);
  return {
    runtime, session, additional, nativeInteraction, emit, inputReceipts, journalReceipts, live, port, offsets,
    setInstance(value: string) { instanceId = value; },
    setDead(value: boolean) { dead = value; },
    failAck(error?: Error) { ackFailure = error; },
    setBeforeCommit(callback: () => void) { mutateBeforeCommit = callback; },
    get acks() { return acks; }, get attaches() { return attachCalls; }, get detaches() { return detachCalls; },
    get closeOptions() { return closeOptions; },
    resetAcks() { acks = []; },
  };
}

function e2e(mode: 'graceful' | 'kill' | 'commit-before-ack', provider: Provider = 'agy') {
  test(`Bridge B restores a live ${provider} UDS host after ${mode}`, { timeout: 25_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-'));
    mkdirSync(join(dir, 'catalog'));
    const registry = new SessionHostRegistry(dir);
    t.after(async () => {
      const host = registry.listActiveInstances()[0];
      if (host && isStampedProcessAlive(host)) {
        process.kill(host.pid, 'SIGTERM');
        await until(() => !isStampedProcessAlive(host), 'host cleanup');
      }
      registry.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const offlineCompletion = mode === 'kill';
    const peer = provider === 'codex' ? { codexEndpoint: await fakeCodex(t, dir, offlineCompletion) } :
      provider === 'claude' ? { hostEntryScript: fakeClaude(dir, offlineCompletion) } : (fakeAcp(dir), {});
    writeFileSync(join(dir, 'providers.json'), JSON.stringify({ provider, ...peer }));
    const first = await startBridge(t, dir);
    await first.call('seed', offlineCompletion ? 'complete offline' : 'wait for approval');
    const before = await until(async () => {
      const state = await first.call<WorkerState>('snapshot');
      return !!state.cursor && state.turns.some(turn => turn.status === 'running') &&
        (offlineCompletion || state.cards.length === 1) && state;
    }, 'running turn and original card');
    const nativeRef = before.session.native;
    const tuple = [nativeRef.provider, nativeRef.hostId, nativeRef.serviceId, nativeRef.nativeSessionId] as const;
    const host = registry.getInstanceByRef(tuple)!;
    const original = before.interactions.find(interaction => interaction.status === 'awaiting_answer');
    const card = before.cards[0];
    if (mode === 'commit-before-ack') {
      await first.call('fault');
      writeFileSync(join(dir, 'emit-offline'), '');
      const seq = await until(() => {
        try { return Number(readFileSync(join(dir, 'committed-without-ack'), 'utf8')); } catch { return false; }
      }, 'SQLite commit before ACK');
      const journal = new SessionHostJournal(dir, host.key);
      try { assert.ok(journal.listUnackedEvents(host.instanceId).some(event => event.seq === seq)); }
      finally { journal.close(); }
      const core = new DatabaseSync(config(dir).coreDb, { readOnly: true });
      try { assert.equal(core.prepare('SELECT last_seq FROM hosted_cursors').get()?.last_seq, seq); } finally { core.close(); }
    }
    await first.stop(mode === 'graceful' ? 'SIGTERM' : 'SIGKILL');
    assert.ok(isStampedProcessAlive(host));
    writeFileSync(join(dir, 'emit-offline'), '');
    await sleep(2_000);
    assert.ok(lines<{ offline?: boolean }>(join(dir, 'native.log')).some(message => message.offline));
    const second = await startBridge(t, dir);
    assert.ok(second.epoch > first.epoch);
    const beforeVerification = await second.call<WorkerState>('snapshot');
    assert.equal(beforeVerification.pendingVerification, true);
    assert.equal(beforeVerification.session.control.generation, before.session.control.generation);
    if (!offlineCompletion) assert.deepEqual(beforeVerification.interactions[0], original);
    const restored = await second.call<WorkerState>('restore');
    assert.equal(restored.survived, true);
    assert.equal(restored.pendingVerification, false);
    assert.equal(restored.session.control.generation, before.session.control.generation);
    assert.equal(restored.cursor?.instanceId, host.instanceId);
    assert.equal(restored.candidate, null);
    const reused = registry.getInstanceByRef(tuple)!;
    assert.deepEqual([reused.pid, reused.startTicks], [host.pid, host.startTicks]);
    if (!offlineCompletion) {
      assert.deepEqual(restored.interactions[0], original);
      assert.deepEqual(restored.cards[0], card);
      const answer: OriginalCard = { messageId: card!.messageId, action: {
        action: 'answer', interactionId: original!.interactionId, revision: original!.revision, connectionGeneration: original!.connectionGeneration,
        toolInputDigest: original!.toolInputDigest, answer: original!.kind === 'question_group'
          ? { kind: 'question_group', answers: { '0': ['A'] } }
          : { kind: 'approval', decision: 'allow', scope: 'this_request' },
      } };
      await second.call('answer', answer);
      await second.call('answer', answer).catch(error => {
        assert.match(String(error), /approval already resolved|interaction_expired/);
      });
    }
    const complete = await until(async () => {
      const state = await second.call<WorkerState>('snapshot');
      const projected = lines<Delivery>(join(dir, 'feishu.log')).some(delivery =>
        delivery.deliveryId.startsWith('turn-reply:') && delivery.card.text.includes('Offline continuation.'));
      return state.turns.some(turn => turn.status === 'completed') && projected && state;
    }, 'completion projected after restoration');
    assert.equal(complete.turns.length, 1);
    const assistant = complete.messages.filter(message => message.role === 'assistant');
    assert.equal(assistant.length, 1);
    assert.match(JSON.stringify(assistant), /First chunk\.(?:\\n|\s)+Offline continuation\./);
    if (!offlineCompletion) {
      assert.equal(complete.interactions[0]?.status, 'resolved');
      if (provider === 'claude') assert.deepEqual(complete.interactions[0]?.nativeResult, { status: 'unknown', source: 'claude_tool_result' });
      else if (provider === 'codex') assert.deepEqual(complete.interactions[0]?.nativeResult, { status: 'unknown', source: 'unknown' });
      else assert.equal(complete.interactions[0]?.nativeResult?.status, 'accepted');
    }
    const native = lines<{ id?: string; method?: string }>(join(dir, 'native.log'));
    assert.equal(native.filter(message => message.id === 'approve-native').length, offlineCompletion ? 0 : 1);
    assert.equal(native.filter(message => message.method === 'session/prompt').length, 1);
    assert.equal(native.filter(message => message.method === 'session/load').length, 0);
    const cards = lines<Delivery>(join(dir, 'feishu.log'));
    assert.ok(cards.filter(delivery => delivery.kind === 'send' && delivery.deliveryId.startsWith('stream:')).length <= 1);
    assert.equal(cards.filter(delivery => delivery.kind === 'send' && delivery.deliveryId.startsWith('turn-reply:')).length, 1);
    assert.ok(!JSON.stringify(cards).includes('服务刚刚完成重启恢复'));
    await second.stop('SIGTERM');
  });
}

if (process.env.HOSTED_RESTORE_TEST_WORKER) {
  await bridgeWorker(process.env.HOSTED_RESTORE_TEST_WORKER);
} else {
  e2e('graceful');
  e2e('kill');
  e2e('commit-before-ack');
  e2e('graceful', 'claude');
  e2e('kill', 'claude');
  e2e('graceful', 'codex');
  e2e('kill', 'codex');

  test('legacy topic commands return bridge guidance without taking control or submitting input', async t => {
    const cards: ChannelCard[] = [];
    const f = await sessionFixture(t, {
      async send(_destination, card) { cards.push(card); return String(cards.length); },
      async update() {}, async sendFile() {},
    }, true);
    const { runtime, session, port } = f;
    runtime.channel.importMigrationBinding('bind-notices', { destination, sessionId: session.sessionId, bindingId: 'bind', owner: identity });
    const calls = [t.mock.method(runtime.core, 'attachSession'), t.mock.method(runtime.core, 'submitInput'),
      t.mock.method(port, 'resume'), t.mock.method(port, 'input')];
    const db = new DatabaseSync(runtime.config.channelDb);
    try {
      for (const mode of ['read_only', 'interactive']) {
        db.prepare('UPDATE channel_bindings SET access_mode=? WHERE destination=?').run(mode, destination);
        for (const command of ['/pause', '/resume-sync']) {
          for (const args of ['', ' ignored args']) {
            const text = command + args;
            const action = parseFeishuText(text, { passthroughUnknownSlash: true });
            assert.deepEqual(action, { action: 'bridge_command_notice', command });
            assert.deepEqual(await runtime.channel.handle({ eventId: mode + text, destination, identity }, action), { status: 'guidance' });
            const card = cards.at(-1)!;
            assert.equal(card.title, command);
            assert.match(card.text, command === '/pause' ? /\/stop.*暂停通知/ : /自动同步.*恢复通知/);
            assert.ok(card.actions.some(button => button.label === '会话控制' && button.value.action === 'panel'));
          }
        }
      }
      for (const call of calls) assert.equal(call.mock.callCount(), 0);
      assert.equal(f.attaches, 0);
      for (const command of ['/compact', '/goal', '/skill-foo']) {
        assert.deepEqual(parseFeishuText(command, { passthroughUnknownSlash: true }),
          { action: 'input', text: command, mode: 'new' });
      }
    } finally { db.close(); }
  });

  test('AGY attach and hosted restore deduplicate and keep transcript backfill out of all proactive delivery paths', async t => {
    const deliveries: Delivery[] = [];
    const f = await sessionFixture(t, {
      async send(_destination, card, deliveryId) {
        const messageId = String(deliveries.length + 1);
        deliveries.push({ kind: 'send', card, deliveryId, messageId });
        return messageId;
      },
      async update(_destination, messageId, card, deliveryId) { deliveries.push({ kind: 'update', card, deliveryId, messageId }); },
      async sendFile() {},
    });
    const { runtime, session, live } = f;
    const { store, core, channel } = runtime;
    const id = session.sessionId;
    const turn = (turnId: string): Turn => ({
      ...live.turns[0]!, turnId, status: 'completed', endedAt: new Date().toISOString(),
    });
    const message = (turnId: string, role: 'user' | 'assistant', text: string, sequence: number): Message => ({
      turnId, role, sessionId: ref.nativeSessionId, messageId: turnId + ':' + role, revision: 1, sequence,
      source: 'agy', final: true, blocks: [{ type: 'text', text }],
    });
    channel.importMigrationBinding('bind-backfill', { destination, sessionId: id, bindingId: 'bind', owner: identity });
    const channelDb = new DatabaseSync(runtime.config.channelDb);
    t.after(() => channelDb.close());
    channelDb.prepare("UPDATE channel_bindings SET access_mode='interactive' WHERE destination=?").run(destination);
    await channel.sync(destination);
    const persistedTurn = '69c07372-d9cb-4a3a-a968-934b1bc2028f';
    store.putMessage({ ...message(persistedTurn, 'user', 'duplicate prompt', 1), sessionId: id }, null);
    store.putMessage({ ...message(persistedTurn, 'assistant', 'duplicate reply', 2), sessionId: id }, null);
    await channel.sync(destination);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('duplicate reply')).length, 1);
    deliveries.length = 0;
    const imported = message('line-1', 'assistant', 'attach history', 3);
    store.attachSession({ operationId: 'backfill-attach', idempotencyKey: 'backfill-attach', targetId: id,
      expectedRevision: store.getSession(id).revision, controlGeneration: 9, identity },
    { ...session, control: { ...session.control, generation: 10 } }, { mode: 'interactive' }, 5,
    { messages: [imported], turns: [turn(imported.turnId)], interactions: [] });
    const restoredPrompt = message('step-8', 'user', 'old unrelated prompt', 6);
    const restored = message('step-9', 'assistant', 'restore history', 7);
    live.messages = [message('step-2', 'user', 'duplicate prompt', 4),
      message('step-3', 'assistant', 'duplicate reply enriched', 5), restoredPrompt, restored,
      message(persistedTurn, 'user', 'duplicate prompt', 1), message(persistedTurn, 'assistant', 'duplicate reply', 2)];
    live.turns.push(...live.messages.filter(row => row.turnId !== persistedTurn).map(row => turn(row.turnId)));
    assert.equal(await core.restoreInteractiveWithOutcome(id, identity, async () => true), 'restored');
    assert.deepEqual((await core.readHistory(id, { limit: 20 })).items.map(row => row.messageId).sort(),
      [persistedTurn + ':user', persistedTurn + ':assistant', imported.messageId, restoredPrompt.messageId, restored.messageId].sort());
    assert.deepEqual(store.findMessage(id, persistedTurn + ':assistant')?.blocks,
      [{ type: 'text', text: 'duplicate reply enriched' }]);

    await channel.sync(destination);
    assert.equal(deliveries.filter(item => /attach history|restore history/.test(item.card.text)).length, 0);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('duplicate reply')).length, 0);
    // Skip message events while leaving a later event available to enter the unseen scan.
    channelDb.prepare('UPDATE channel_cursors SET cursor=? WHERE destination=?').run((await core.getSnapshot(id)).cursor, destination);
    const forgetBackfill = () => channelDb.prepare('DELETE FROM channel_known_messages WHERE message_id IN (?, ?, ?)')
      .run(imported.messageId, restoredPrompt.messageId, restored.messageId);
    forgetBackfill();
    const real = message('f4310787-146e-447e-b5a7-25f03102d0c9', 'assistant', 'live reply after restore', 8);
    await f.emit(7, { type: 'message', ref, connectionGeneration: 5, message: real });
    await f.emit(8, { type: 'turn', ref, connectionGeneration: 5, turn: turn(real.turnId) });
    await channel.sync(destination);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('live reply after restore')).length, 1);
    store.compactEvents(id, (await core.getSnapshot(id)).cursor);
    forgetBackfill();
    channelDb.prepare('UPDATE channel_cursors SET cursor=? WHERE destination=?').run(store.initialCursor(id), destination);
    await channel.sync(destination);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('live reply after restore')).length, 1);
    assert.equal(deliveries.filter(item => /attach history|restore history/.test(item.card.text)).length, 0);
    const reopened = new UnifiedStore(runtime.config.coreDb);
    try { assert.deepEqual(reopened.snapshot(id).value.historyBaselineMessageIds?.sort(), [imported.messageId, restoredPrompt.messageId, restored.messageId].sort()); }
    finally { reopened.close(); }
    const coreDb = new DatabaseSync(runtime.config.coreDb);
    try {
      assert.equal(coreDb.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(coreDb.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { coreDb.close(); }

    channelDb.prepare("UPDATE channel_bindings SET access_mode='read_only' WHERE destination=?").run(destination);
    assert.equal(await channel.replayReadonlyHistoryOnce(id), true);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('attach history')).length, 1);
    assert.equal(deliveries.filter(item => item.kind === 'send' && item.card.text.includes('restore history')).length, 1);

  });

  for (const via of ['attach', 'refresh'] as const) {
    test(`AGY ${via} reconciles stored live rows echoed beside the transcript`, async t => {
      const f = await sessionFixture(t);
      const { store } = f.runtime;
      const session = store.getSession(f.session.sessionId);
      const message = (turnId: string, role: 'user' | 'assistant', text: string, sequence: number): Message => ({
        messageId: `${turnId}:${role}`, sessionId: ref.nativeSessionId, turnId, role, sequence,
        source: 'agy', final: true, revision: 1, blocks: [{ type: 'text', text }],
      });
      const prompt = message('live-turn', 'user', 'prompt', 1);
      const reply = message('live-turn', 'assistant', 'partial reply', 2);
      for (const row of [prompt, reply]) store.putMessage({ ...row, sessionId: session.sessionId }, null);
      const observed = { session: f.live.session!, turns: [], interactions: [],
        messages: [message('step-1', 'user', 'prompt', 3), message('step-2', 'assistant', 'partial reply enriched', 4), prompt, reply] };
      if (via === 'attach') {
        store.attachSession({ operationId: 'history-attach', idempotencyKey: 'history-attach', targetId: session.sessionId,
          expectedRevision: session.revision, controlGeneration: session.control.generation, identity },
        { ...session, control: { ...session.control, generation: session.control.generation + 1 } },
        { mode: 'interactive' }, 5, observed);
      } else {
        assert.equal(store.applyHistoryRefresh(session, 5, observed), true);
      }
      assert.deepEqual(store.snapshot(session.sessionId).value.messages.map(row => row.messageId), [prompt.messageId, reply.messageId]);
      assert.deepEqual(store.findMessage(session.sessionId, reply.messageId)?.blocks, [{ type: 'text', text: 'partial reply enriched' }]);
    });
  }

  test('hosted read methods negotiate queries and keep legacy disk reads off the host', async t => {
    const f = await sessionFixture(t);
    const { port: local, runtime } = f;
    const stateDir = runtime.config.claudeStateDir;
    const port = new HostedPlatformPort({ local, stateDir, releaseDir, hostId: ref.hostId, serviceId: ref.serviceId, bridgeEpoch: 1 });
    const snapshot = { session: f.live.session!, messages: [], turns: [], interactions: [] };
    const read = t.mock.method(local, 'read', async () => snapshot);
    const usage = t.mock.method(local as AgyAdapter, 'getContextUsage', async () => null);
    const artifacts = t.mock.method(local, 'listArtifacts', async () => []);
    const artifact = t.mock.method(local, 'readArtifact', async () => Buffer.from('local'));
    const query = t.mock.fn(async (kind: string) => ({ result: kind === 'readArtifact' ? Buffer.from('host').toString('base64') : kind }));
    const command = t.mock.fn(async (_id: string, kind: string) => ({ state: 'terminal', receipt: kind }));
    const client = { supportsQuery: true, query, command };
    const link = { nativeActive: false, waitingForCommit: false, client };
    t.mock.method(port as unknown as { connected: () => typeof link }, 'connected', () => link);
    const kinds = ['getContextUsage', 'read', 'listModels', 'listArtifacts', 'readArtifact', 'inspectTurnResidual'];
    assert.equal(await port.getContextUsage(ref), 'getContextUsage');
    assert.equal(await port.read(ref), 'read');
    assert.equal(await port.listModels(ref), 'listModels');
    assert.equal(await port.listArtifacts(ref), 'listArtifacts');
    assert.equal(Buffer.from(await port.readArtifact(ref, 'id', 'version')).toString(), 'host');
    assert.equal(await port.inspectTurnResidual(ref, 'turn'), 'inspectTurnResidual');
    assert.deepEqual(query.mock.calls.map(call => call.arguments[0]), kinds);
    assert.equal(command.mock.callCount(), 0);
    for (const call of [read, usage, artifacts, artifact]) assert.equal(call.mock.callCount(), 0);

    client.supportsQuery = false;
    assert.equal(await port.getContextUsage(ref), null);
    assert.equal(await port.read(ref), snapshot);
    assert.deepEqual(await port.listArtifacts(ref), []);
    assert.equal(Buffer.from(await port.readArtifact(ref, 'id', 'version')).toString(), 'local');
    assert.equal(command.mock.callCount(), 0);
    for (const call of [read, usage, artifacts, artifact]) assert.equal(call.mock.callCount(), 1);
    assert.equal(await port.listModels(ref), 'listModels');
    assert.equal(await port.inspectTurnResidual(ref, 'turn'), 'inspectTurnResidual');
    link.nativeActive = true;
    assert.equal(await port.read(ref), 'read');
    assert.deepEqual(command.mock.calls.map(call => call.arguments[1]), ['listModels', 'inspectTurnResidual', 'read']);
    client.supportsQuery = true;
    assert.equal(await readHostedLocal(port, ref), snapshot);
    assert.equal(query.mock.callCount(), kinds.length);
  });

  test('quarantined AGY history refresh and hydrate use the local transcript while input remains fenced', async t => {
    const cards: ChannelCard[] = [];
    const f = await sessionFixture(t, {
      async send(_destination, card) { cards.push(card); return String(cards.length); },
      async update() {}, async sendFile() {},
    });
    const { store, core, channel } = f.runtime;
    const id = f.session.sessionId;
    const readonly: Session = { ...f.session, status: 'read_only',
      control: { ...f.session.control, owner: null, input: 'unavailable', generation: 10 } };
    store.registerOperation({ operationId: 'release', idempotencyKey: 'release', targetId: id,
      expectedRevision: f.session.revision, controlGeneration: f.session.control.generation, identity },
    'releaseControl', { owner: null, strategy: 'wait' });
    assert.equal(store.claimOutbox('release'), true);
    store.completeControl('release', readonly);
    store.quarantineRecovery(id, 'unknown release', 12);
    channel.importMigrationBinding('bind-quarantine', { destination, sessionId: id, bindingId: 'bind', owner: identity });
    await channel.sync(destination);
    const readLocal = t.mock.fn(async () => ({
      session: { ...readonly, sessionId: ref.nativeSessionId }, turns: [], interactions: [], connectionGeneration: 1,
      messages: [{ messageId: 'quarantine-history', sessionId: ref.nativeSessionId, turnId: 'step-2',
        role: 'assistant' as const, source: 'agy', final: true, sequence: 1, revision: 1, blocks: [{ type: 'text' as const, text: 'new CLI reply during quarantine' }] }],
    }));
    t.mock.method(f.port, 'read', async () => {
      if (!localHostedRead.getStore()) throw new Error('quarantined host read');
      return readLocal();
    });
    assert.deepEqual(store.getRecoveryQuarantine(id), { generation: 12, releaseConfirmed: false });
    const supplied = await readLocal();
    assert.equal(await core.refreshReadOnlySession(id, supplied), false);
    assert.equal(await core.refreshReadOnlySession(id), true);
    assert.equal(await core.hydrateSessionHistory(id), true);
    assert.equal(readLocal.mock.callCount(), 3);
    await channel.sync(destination);
    assert.equal(cards.filter(card => card.text.includes('new CLI reply during quarantine')).length, 0);
    assert.deepEqual((await core.readHistory(id, { limit: 10 })).items.map(row => row.messageId), ['quarantine-history']);
    const current = store.getSession(id);
    await assert.rejects(core.submitInput({ context: { operationId: 'blocked', idempotencyKey: 'blocked', targetId: id,
      expectedRevision: current.revision, controlGeneration: current.control.generation, identity },
    mode: 'new', blocks: [{ type: 'text', text: 'blocked' }] }), /quarantine|continuity verification/);
  });

  test('integrated scope wrapper keeps the hosted barrier, native approval and detach semantics', async t => {
    const f = await sessionFixture(t);
    const { core, store } = f.runtime;
    const id = f.session.sessionId;
    assert.equal(core.isPendingHostedVerification(id), true);
    const original = await core.getInteraction(f.nativeInteraction.interactionId);
    assert.equal(original.status, 'awaiting_answer');
    assert.equal((await core.getSnapshot(id)).value.session.control.generation, 9);
    const answer = { kind: 'approval', decision: 'allow', scope: 'this_request' } as const;
    const request = { context: { operationId: 'old-real-answer', idempotencyKey: 'old-real-answer', targetId: id,
      expectedRevision: original.revision, controlGeneration: 9, identity },
      interactionId: original.interactionId, expectedConnectionGeneration: original.connectionGeneration,
      toolInputDigest: original.toolInputDigest, answer };
    await assert.rejects(core.resolveInteraction(request), /hosted continuity verification pending/);
    f.setBeforeCommit(() => {
      assert.equal(store.getHostedCursor(id)?.lastSeq, 5);
      assert.deepEqual(f.acks, []);
    });
    assert.equal(await core.restoreInteractiveWithOutcome(id, identity, async () => true), 'restored');
    assert.equal(f.attaches, 1);
    assert.deepEqual(f.acks, [6]);
    assert.deepEqual(store.getInteraction(original.interactionId), original);
    assert.deepEqual(store.getNativeInteraction(original.interactionId), f.nativeInteraction);
    assert.equal(store.connectionGeneration(id), 5);
    assert.equal(store.getSession(id).control.generation, 9);
    await core.resolveInteraction(request);
    assert.equal(store.claimOutbox(request.context.operationId), true);
    f.resetAcks();
    const observation = { type: 'interaction', ref, interaction: { ...f.nativeInteraction, status: 'resolved',
      nativeResult: { status: 'accepted', answer, source: 'fixture' } },
      responseEvidence: { operationId: request.context.operationId, interactionId: original.interactionId,
        nativeRequestId: original.nativeRequestId, connectionGeneration: 5, answerDigest: answerDigest(answer) } } as const;
    await f.emit(7, observation);
    const revision = store.getInteraction(original.interactionId).revision;
    await f.emit(7, observation);
    assert.equal(store.getOperation(request.context.operationId).status, 'completed');
    assert.equal(store.getInteraction(original.interactionId).revision, revision);
    assert.deepEqual(f.acks, [7, 7]);
    await f.runtime.close();
    assert.deepEqual(f.closeOptions, { detachOnly: true });
  });

  test('authorization changes after attach detach only that lease and keep the cursor fenced', async t => {
    const f = await sessionFixture(t);
    let authorized = true;
    f.setBeforeCommit(() => { authorized = false; });
    await assert.rejects(f.runtime.core.restoreInteractive(f.session.sessionId, identity, async () => authorized),
      /hosted restore authorization changed/);
    assert.deepEqual(f.acks, []);
    assert.equal(f.detaches, 1);
    assert.equal(f.runtime.core.isPendingHostedVerification(f.session.sessionId), true);
    assert.equal(f.runtime.store.getHostedCursor(f.session.sessionId)?.lastSeq, 5);
    assert.equal(f.runtime.store.getInteraction(f.nativeInteraction.interactionId).status, 'awaiting_answer');
  });

  test('a durable hosted input receipt links an unacknowledged bridge operation to its turn', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const session = store.getSession(f.session.sessionId);
    const context = { operationId: 'unacknowledged-input', idempotencyKey: 'unacknowledged-input', targetId: session.sessionId,
      expectedRevision: session.revision, controlGeneration: session.control.generation, identity };
    store.registerOperation(context, 'submitInput', { context, mode: 'new', blocks: [{ type: 'text', text: 'original' }] });
    assert.equal(store.claimOutbox(context.operationId), true);
    f.inputReceipts.set(context.operationId, 'turn');
    await core.restoreInteractive(session.sessionId, identity, async () => true);
    assert.deepEqual(store.operationTurn(context.operationId), { sessionId: session.sessionId, turnId: 'turn' });
    assert.equal(store.getOperation(context.operationId).status, 'accepted');
    assert.deepEqual(f.acks, [6]);
    const turn = store.listTurns(session.sessionId)[0]!;
    await f.emit(7, { type: 'turn', ref, connectionGeneration: 5,
      turn: { ...turn, sessionId: ref.nativeSessionId, status: 'completed', endedAt: new Date().toISOString() } });
    assert.equal(store.getOperation(context.operationId).status, 'completed');
    assert.equal(store.hasUnsettledInput(session.sessionId, []), false);
  });

  test('explicit quarantine recovery offsets both fresh-host generations before checking the quarantine fence', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const { sessionId: id, native } = f.session;
    store.quarantineRecovery(id, 'unknown release', 12);
    const staged = new DatabaseSync(f.runtime.config.coreDb);
    staged.prepare('INSERT INTO hosted_generation_offsets VALUES(?,?,?)').run(id, 40, 30);
    staged.close();
    f.setInstance('replacement-host');
    f.live.session = { ...f.live.session!, status: 'idle', control: { ...f.live.session!.control, generation: 1 } };
    f.live.connectionGeneration = 1;
    f.live.controlGeneration = 1;
    f.live.turns = [];
    f.live.activeTurnId = null;
    f.live.interactions = [];
    t.mock.method(f.port, 'read', async () => ({
      session: f.live.session!, connectionGeneration: 1, turns: [], interactions: [], messages: [],
    }));
    t.mock.method(f.port, 'resume', async () => {
      assert.equal(store.getHostedCursor(id), null);
      assert.equal(store.getHostedGenerationOffset(id), null);
      assert.equal(store.getRecoveryQuarantine(id)?.generation, 12);
      assert.deepEqual(f.offsets, [null]);
      return { status: 'submitted', nativeReference: native.nativeSessionId, connectionGeneration: 1 };
    });
    t.mock.method(f.port, 'control', async () => ({ status: 'submitted', nativeReference: 'unsubscribed' }));
    const op = await core.attachSession({
      context: { operationId: 'recover-quarantine', idempotencyKey: 'recover-quarantine', targetId: id,
        expectedRevision: f.session.revision, controlGeneration: f.session.control.generation, identity },
      payload: { ...native, mode: 'interactive' },
    }, { allowQuarantineRecovery: true });
    assert.equal(op.status, 'completed');
    assert.equal(store.recoveryQuarantined(id), false);
    assert.equal(store.connectionGeneration(id), 13);
    assert.equal(store.getSession(id).control.generation, 10);
    assert.deepEqual(store.getHostedGenerationOffset(id), { connection: 12, control: 9 });
    assert.deepEqual(f.offsets.at(-1), { connection: 12, control: 9 });
    assert.equal(store.getHostedCursor(id)?.instanceId, 'replacement-host');
    assert.equal(core.isPendingHostedVerification(id), false);
  });

  function bindFixture(f: Awaited<ReturnType<typeof sessionFixture>>, session = f.session, target = destination) {
    f.runtime.channel.importMigrationBinding(`bind:${target}`, { destination: target, sessionId: session.sessionId, bindingId: `scope:${target}`, owner: identity });
    const db = new DatabaseSync(f.runtime.config.channelDb);
    try { db.prepare("UPDATE channel_bindings SET access_mode='interactive' WHERE destination=?").run(target); }
    finally { db.close(); }
  }

  function finishFixtureWork(f: Awaited<ReturnType<typeof sessionFixture>>) {
    const { store } = f.runtime;
    const id = f.session.sessionId;
    store.putTurn({ ...store.listTurns(id)[0]!, status: 'completed' });
    store.expireNativeInteraction(f.nativeInteraction.interactionId, 5, f.nativeInteraction.nativeRequestId, 'expired');
    f.live.turns = [];
    f.live.interactions = [];
    f.live.activeTurnId = null;
  }

  test('startup leaves a dead idle host readable and attaches on the first user input', async t => {
    const f = await sessionFixture(t, undefined, true);
    const { store, core, channel } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    bindFixture(f);
    f.setDead(true);
    let loaded = false;
    f.setInstance('replacement-host');
    f.live.connectionGeneration = 3;
    f.live.controlGeneration = 2;
    const passive = { ...f.live.session!, status: 'read_only' as const,
      control: { ...f.live.session!.control, owner: null, input: 'unavailable' as const } };
    f.live.session = passive;
    t.mock.method(f.port, 'read', async () => ({ session: f.live.session!, connectionGeneration: 3, turns: [], interactions: [], messages: [] }));
    const resume = t.mock.method(f.port, 'resume', async () => {
      loaded = true;
      f.live.session = { ...passive, status: 'idle', control: { ...passive.control, generation: 2, owner: ref.serviceId, input: 'available' } };
      return { status: 'submitted', nativeReference: ref.nativeSessionId, connectionGeneration: 3 };
    });
    await f.runtime.restoreBindings();
    assert.equal(f.attaches, 0);
    assert.equal(resume.mock.callCount(), 0);
    assert.equal((await core.getSnapshot(id)).value.session.status, 'read_only');
    assert.equal(store.getSession(id).control.reason, 'session awaits on-demand attach after host restart');
    assert.equal(store.getHostedCursor(id), null);
    assert.equal(core.isPendingHostedVerification(id), false);
    assert.equal(f.runtime.health().status, 'healthy');
    const result = await channel.handle({ eventId: 'lazy-input', destination, identity }, { action: 'input', mode: 'new', text: 'continue' });
    assert.ok(loaded);
    assert.equal(resume.mock.callCount(), 1);
    assert.equal((result as { action?: string }).action, 'submitInput');
  });

  test('startup attaches a live host and cold-loads a dead host with unfinished work', async t => {
    const alive = await sessionFixture(t);
    bindFixture(alive);
    await alive.runtime.restoreBindings();
    assert.equal(alive.attaches, 1);
    assert.equal(alive.runtime.core.didHostedSessionSurvive(alive.session.sessionId), true);
    const dead = await sessionFixture(t);
    bindFixture(dead);
    dead.setDead(true);
    dead.live.turns = [];
    dead.live.interactions = [];
    dead.live.activeTurnId = null;
    dead.live.session = { ...dead.live.session!, status: 'idle', control: { ...dead.live.session!.control, generation: 10 } };
    dead.live.controlGeneration = 10;
    t.mock.method(dead.port, 'resume', async () => ({ status: 'submitted', nativeReference: ref.nativeSessionId, connectionGeneration: 5 }));
    t.mock.method(dead.port, 'read', async () => ({
      session: dead.live.session!, connectionGeneration: 5 + (dead.offsets.at(-1)?.connection ?? 0),
      turns: [], interactions: [], messages: [],
    }));
    await dead.runtime.restoreBindings();
    assert.equal(dead.attaches, 2);
    assert.equal(dead.runtime.store.listTurns(dead.session.sessionId)[0]?.status, 'failed');
    assert.equal(dead.runtime.health().status, 'healthy');
  });

  test('an alive provider host that exited clears its cursor and offset without claiming restoration', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    const db = new DatabaseSync(f.runtime.config.coreDb);
    db.prepare('INSERT INTO hosted_generation_offsets VALUES(?,?,?)').run(id, 40, 30);
    db.close();
    f.setInstance('replacement-host');
    f.live.session = { ...f.live.session!, status: 'read_only',
      control: { ...f.live.session!.control, generation: 12, owner: null, input: 'unavailable', reason: 'provider host exited' } };
    f.live.connectionGeneration = 7;
    f.live.controlGeneration = 12;
    assert.equal(await core.restoreInteractiveWithOutcome(id, identity, async () => true), 'skipped');
    assert.equal(f.detaches, 1);
    assert.equal(store.getHostedCursor(id), null);
    assert.equal(store.getHostedGenerationOffset(id), null);
    assert.equal(core.didHostedSessionSurvive(id), false);
    assert.equal(core.isPendingHostedVerification(id), false);
    assert.equal(store.recoveryQuarantined(id), false);
  });

  test('AGY startup auth breaker defers unfinished loads and allows one probe per cooldown', async t => {
    const f = await sessionFixture(t, undefined, false, true);
    const { runtime } = f;
    bindFixture(f);
    f.additional.forEach((session, index) => bindFixture(f, session, `chat-${index + 2}`));
    f.setDead(true);
    const nativeSession = f.live.session!;
    t.mock.method(f.port, 'read', async (native: NativeSessionRef) => ({
      session: { ...nativeSession, native, sessionId: native.nativeSessionId }, connectionGeneration: 5,
      turns: [], interactions: [], messages: [],
    }));
    const resume = t.mock.method(f.port, 'resume', async () => { throw contractError('unauthorized', 'Authentication required'); });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    await runtime.restoreBindings();
    assert.equal(resume.mock.callCount(), 1);
    assert.equal(runtime.store.recoveryQuarantineCount(), 0);
    assert.equal(runtime.health().status, 'degraded');
    assert.equal((await runtime.restoreProviderAfterReconnect('agy')).failed.length, 3);
    assert.equal(resume.mock.callCount(), 1);
    // The first failed load can leave an otherwise live host without any provider snapshot.
    f.setDead(false);
    f.live.session = null;
    now += 45_001;
    assert.equal((await runtime.restoreProviderAfterReconnect('agy')).failed.length, 3);
    assert.equal(resume.mock.callCount(), 2);
  });

  test('AGY half-open restore retries other candidates after session conflict and resets on success', async t => {
    const f = await sessionFixture(t, undefined, false, true);
    const { runtime } = f;
    const ids = [f.session, ...f.additional].map(session => session.sessionId);
    bindFixture(f);
    f.additional.forEach((session, index) => bindFixture(f, session, `chat-${index + 2}`));
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let phase: 'ipc' | 'auth' | 'half-open' = 'ipc';
    const cold: string[] = [];
    t.mock.method(runtime.core, 'restoreInteractiveWithOutcome', async (
      ...[id, , , options]: Parameters<UnifiedCore['restoreInteractiveWithOutcome']>
    ) => {
      if (!options?.canColdRestore?.()) return 'deferred';
      cold.push(id);
      if (phase === 'ipc') {
        if (cold.length === 1) throw contractError('unauthorized', 'client challenge verification failed');
        throw contractError('unauthorized', 'attach authorization changed');
      }
      if (phase === 'auth') throw Object.assign(contractError('unauthorized', 'auth'), { providerRejection: true });
      if (id === ids[0]) throw contractError('control_conflict', 'session is open in another terminal');
      if (id === ids[1]) {
        assert.equal(runtime['agyAuthProbeInFlight'], true);
        assert.equal(runtime['agyAuthRetryAt'], now - 1);
      }
      if (id === ids[2]) {
        assert.equal(runtime['agyAuthProbeInFlight'], false);
        assert.equal(runtime['agyAuthRetryAt'], 0);
      }
      return 'restored';
    });
    await runtime.restoreBindings();
    assert.deepEqual(cold, ids);
    assert.equal(runtime['agyAuthRetryAt'], 0);
    phase = 'auth';
    cold.length = 0;
    await runtime.restoreProviderAfterReconnect('agy');
    assert.deepEqual(cold, ids.slice(0, 1));
    assert.equal(runtime['agyAuthRetryAt'], now + 45_000);
    phase = 'half-open';
    cold.length = 0;
    now += 45_001;
    const result = await runtime.restoreProviderAfterReconnect('agy');
    assert.deepEqual(cold, ids);
    assert.deepEqual(result, { restored: ids.slice(1), failed: ids.slice(0, 1) });
    assert.equal(runtime['agyAuthRetryAt'], 0);
  });

  test('hosted generation shift keeps resolved interaction identity and rejects shifted pending requests', async t => {
    const f = await sessionFixture(t);
    const { store } = f.runtime;
    const original = f.nativeInteraction;
    const id = f.session.sessionId;
    const current = store.getSession(id);
    const pending = { ...original, interactionId: 'pending-request', nativeRequestId: 'pending-native' };
    store.insertInteraction({ ...pending, sessionId: id }, pending);
    const resolved = store.recordNativeResult(original.interactionId, original.connectionGeneration, original.nativeRequestId,
      { status: 'accepted', source: 'test', answer: null }, true);
    const shifted = { ...resolved, sessionId: ref.nativeSessionId, connectionGeneration: 12, revision: resolved.revision + 1 };
    const commit = (interactions: Interaction[]) => store.commitHostedRestore({
      sessionId: id, instanceId: 'shifted-host', barrierSeq: 6, releaseDir,
      expectedRevision: current.revision, controlGeneration: current.control.generation,
      snapshot: { ...f.live, connectionGeneration: 12, interactions },
      replayedEvents: [], applyObservation() {},
    });
    assert.throws(() => commit([shifted, { ...pending, connectionGeneration: 12 }]), /hosted request identity changed/);
    assert.equal(store.connectionGeneration(id), 5);
    assert.equal(store.getInteraction(pending.interactionId).status, 'awaiting_answer');
    assert.throws(() => commit([{ ...shifted, toolInputDigest: 'different' }]), /hosted request identity changed/);
    assert.equal(commit([shifted]).applied, true);
    assert.deepEqual(store.getInteraction(original.interactionId), resolved);
  });

  test('first takeover with an already linked replacement translates generations and fences a failed barrier', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    assert.equal(await core.restoreInteractiveWithOutcome(id, identity, async () => true), 'restored');
    store.setConnectionGeneration(id, 5, 44);
    const current = store.getSession(id);
    store.updateSession({ ...current, status: 'read_only', revision: current.revision + 1,
      control: { ...current.control, generation: 44, owner: null, input: 'unavailable' } }, current.revision, current.control.generation);
    f.setInstance('linked-host');
    await f.port.attachHosted();
    f.live.session = { ...f.live.session!, status: 'idle', control: { ...f.live.session!.control, generation: 2 } };
    f.live.controlGeneration = 2;
    f.live.connectionGeneration = 3;
    // A previous lease can still be open after a failed/read-only attach.
    t.mock.method(f.port, 'hasActiveNativeSession', () => true);
    t.mock.method(f.port, 'read', async () => ({ session: f.live.session!, connectionGeneration: 3, turns: [], interactions: [], messages: [] }));
    const resume = t.mock.method(f.port, 'resume', async () => ({ status: 'submitted', nativeReference: ref.nativeSessionId, connectionGeneration: 3 }));
    const request = (operationId: string) => ({
      context: { operationId, idempotencyKey: operationId, targetId: id, expectedRevision: current.revision + 1, controlGeneration: 44, identity },
      payload: { ...ref, mode: 'interactive' as const },
    });
    store.setHostedCursor(id, { instanceId: 'obsolete-host', lastSeq: 5, releaseDir });
    assert.equal((await core.attachSession(request('linked-takeover'))).status, 'completed');
    assert.equal(resume.mock.callCount(), 1);
    assert.deepEqual(store.getHostedGenerationOffset(id), { connection: 42, control: 43 });
    assert.equal(store.connectionGeneration(id), 45);
    assert.equal(store.getSession(id).control.generation, 45);

    t.mock.method(f.port, 'control', async () => ({ status: 'submitted', nativeReference: 'unsubscribed' }));
    store.quarantineRecovery(id, 'unknown release', 45);
    f.failAck(new Error('barrier acknowledgment lost'));
    await assert.rejects(core.attachSession(request('lost-barrier')), /barrier acknowledgment lost/);
    assert.equal(store.hasOperation('lost-barrier'), false);
    assert.equal(core.isPendingHostedVerification(id), true);
    assert.equal(f.port.hostedInstanceId(), undefined);
  });

  test('first takeover preserves its parent intent and input after the hosted barrier ACK is lost', async t => {
    const f = await sessionFixture(t, undefined, true);
    const { store, core, channel } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    f.live.session = { ...f.live.session!, status: 'idle' };
    channel.importMigrationBinding('ack-loss-upgrade', { destination, sessionId: id, bindingId: 'readonly', owner: identity });
    using db = new DatabaseSync(f.runtime.config.channelDb);
    db.exec("CREATE TRIGGER fail_upgrade_input BEFORE INSERT ON channel_upgrade_pending_inputs BEGIN SELECT RAISE(ABORT,'fixture insert failed'); END");
    await assert.rejects(channel.handle({ eventId: 'atomicity', destination, identity },
      { action: 'input', mode: 'new', text: 'transaction probe' }), /fixture insert failed/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM channel_pending').get()?.n, 0);
    db.exec('DROP TRIGGER fail_upgrade_input');
    f.failAck(Object.assign(new Error('barrier ACK lost'), { code: 'temporarily_unavailable' }));
    const submit = t.mock.method(core, 'submitInput');
    const result = await channel.handle({ eventId: 'ack-loss', destination, identity }, { action: 'input', mode: 'new', text: 'keep this input' });
    assert.deepEqual(result, { status: 'unknown', reason: 'temporarily_unavailable' });
    const readPending = () => db.prepare('SELECT p.operation_id, p.state, i.text FROM channel_pending p JOIN channel_upgrade_pending_inputs i USING (operation_id)').get();
    const row = readPending();
    assert.ok(row);
    const parent = String(row.operation_id);
    assert.equal(row.state, 'pending');
    assert.equal(row.text, 'keep this input');
    assert.equal(store.hasOperation(parent), false);
    assert.equal(channel.accessMode(destination), 'read_only');
    assert.equal(submit.mock.callCount(), 0);
    await channel.advanceCompleted();
    assert.equal(readPending()?.state, 'pending');
    f.failAck();
    await channel.advanceCompleted();
    await channel.advanceCompleted();
    assert.equal(store.getOperation(parent).status, 'completed');
    assert.equal(store.getOperation(`${parent}:auto-input`).action, 'submitInput');
    assert.equal(channel.accessMode(destination), 'interactive');
    assert.equal(submit.mock.callCount(), 1);
    assert.deepEqual(submit.mock.calls[0]!.arguments[0].blocks, [{ type: 'text', text: 'keep this input' }]);
    assert.equal(readPending(), undefined);
  });

  test('replacement host expiring a bridge-pending interaction across generation offset shift does not wedge recovery', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const id = f.session.sessionId;
    assert.equal(store.getInteraction(f.nativeInteraction.interactionId).status, 'awaiting_answer');
    f.setInstance('replacement-host-expired');
    f.live.connectionGeneration = 1;
    f.live.controlGeneration = 1;
    f.live.interactions = [{
      ...f.nativeInteraction,
      connectionGeneration: 1,
      status: 'expired',
      nativeResult: null,
    }];
    await core.restoreInteractive(id, identity, async () => true);
    assert.equal(store.getInteraction(f.nativeInteraction.interactionId).status, 'expired');
    assert.equal(store.getInteraction(f.nativeInteraction.interactionId).connectionGeneration, 5);

    const activeShift = {
      ...f.nativeInteraction,
      interactionId: f.nativeInteraction.interactionId,
      connectionGeneration: store.connectionGeneration(id),
      status: 'awaiting_answer' as const,
      nativeResult: null,
    };
    const updated = store.getSession(id);
    assert.throws(() => store.commitHostedRestore({
      sessionId: id,
      expectedRevision: updated.revision,
      controlGeneration: updated.control.generation,
      instanceId: 'replacement-host-expired',
      barrierSeq: 9,
      releaseDir,
      snapshot: {
        session: { ...updated, native: ref },
        connectionGeneration: store.connectionGeneration(id),
        controlGeneration: updated.control.generation,
        turns: [],
        messages: [],
        interactions: [activeShift],
        toolProgress: [],
        activeTurnId: null,
        hasResidual: false,
        residualUnknown: false,
      },
      replayedEvents: [],
      applyObservation: () => {},
    }), /hosted request identity changed/);
  });

  test('fenced lease revocation on barrier ACK preserves first-takeover input and a second takeover adopts it in FIFO order', async t => {
    const f = await sessionFixture(t, undefined, true);
    const { store, core, channel } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    f.live.session = { ...f.live.session!, status: 'idle' };
    channel.importMigrationBinding('fenced-ack-upgrade', { destination, sessionId: id, bindingId: 'readonly', owner: identity });
    using db = new DatabaseSync(f.runtime.config.channelDb);
    const submit = t.mock.method(core, 'submitInput');

    // Message A hits HostError('fenced') during commitAck -> classified as outcome_unknown and preserved.
    f.failAck(Object.assign(new Error('lease fenced during barrier ack'), { code: 'fenced' }));
    const resA = await channel.handle({ eventId: 'msg-a', destination, identity }, { action: 'input', mode: 'new', text: 'first message A' });
    assert.deepEqual(resA, { status: 'unknown', reason: 'outcome_unknown' });
    assert.equal(channel.accessMode(destination), 'read_only');
    assert.equal(db.prepare('SELECT count(*) AS n FROM channel_upgrade_pending_inputs').get()?.n, 1);
    assert.equal(submit.mock.callCount(), 0);

    // Before background recovery runs, Message B succeeds on the same binding and adopts Message A in FIFO order.
    f.failAck();
    await channel.handle({ eventId: 'msg-b', destination, identity }, { action: 'input', mode: 'new', text: 'second message B' });
    assert.equal(channel.accessMode(destination), 'interactive');
    assert.equal(db.prepare('SELECT count(*) AS n FROM channel_upgrade_pending_inputs').get()?.n, 0);
    assert.equal(submit.mock.callCount(), 2);
    assert.deepEqual(submit.mock.calls.map(c => c.arguments[0].blocks), [
      [{ type: 'text', text: 'first message A' }],
      [{ type: 'text', text: 'second message B' }],
    ]);
    assert.notEqual(submit.mock.calls[0]!.arguments[0].context.operationId, submit.mock.calls[1]!.arguments[0].context.operationId);
    assert.ok(store.getOperation(submit.mock.calls[0]!.arguments[0].context.operationId).action === 'submitInput');
    assert.ok(store.getOperation(submit.mock.calls[1]!.arguments[0].context.operationId).action === 'submitInput');
  });

  test('upgrade input survives a transient submit failure and is registered once on sync retry', async t => {
    const f = await sessionFixture(t, undefined, true);
    const { store, core, channel } = f.runtime;
    const id = f.session.sessionId;
    finishFixtureWork(f);
    f.live.session = { ...f.live.session!, status: 'idle' };
    channel.importMigrationBinding('input-upgrade', { destination, sessionId: id, bindingId: 'readonly', owner: identity });
    const submit = core.submitInput.bind(core);
    const calls: string[] = [];
    t.mock.method(core, 'submitInput', async (input: Parameters<UnifiedCore['submitInput']>[0]) => {
      calls.push(input.context.operationId);
      if (calls.length === 1) throw new Error('temporary submit failure');
      return submit(input);
    });
    await assert.rejects(channel.handle({ eventId: 'upgrade-input', destination, identity }, { action: 'input', mode: 'new', text: 'keep this' }),
      /temporary submit failure/);
    const db = new DatabaseSync(f.runtime.config.channelDb);
    try {
      const pending = () => db.prepare('SELECT text FROM channel_upgrade_pending_inputs').get()?.text;
      assert.equal(pending(), 'keep this');
      assert.equal(store.hasOperation(calls[0]!), false);
      await channel.advanceCompleted();
      await channel.advanceCompleted();
      assert.deepEqual(calls, [calls[0], calls[0]]);
      assert.ok(calls[0]?.endsWith(':auto-input'));
      assert.equal(store.getOperation(calls[0]!).action, 'submitInput');
      assert.equal(pending(), undefined);
    } finally { db.close(); }
  });

  test('host restart settles persisted turns and readonly topic ignores a fresh bridge turn', async t => {
    const cards: ChannelCard[] = [];
    const f = await sessionFixture(t, {
      isTopicDestination: () => true, rootMessageId: () => 'root',
      async send() { return 'card'; }, async update(_dest, _id, card) { cards.push(card); }, async sendFile() {},
    });
    const runner = new class extends AdapterSessionHostRunner {
      protected inspect() { return {}; }
    }(f.port, ref);
    runner.start({
      getState: () => ({ ...idleRunnerState, activeTurn: true, data: { ...f.live, turns: [
        ...f.live.turns, { ...f.live.turns[0]!, turnId: 'queued', status: 'queued' },
      ] } }),
      setState() {}, emit: () => 1, bindNativeSession: () => hostRef, reconcileOperation() {},
    });
    const hosted = runner.getRunnerState().data as HostedLiveSnapshot;
    assert.equal(hosted.activeTurnId, null);
    assert.ok(hosted.turns.every(turn => turn.status === 'failed' && turn.endedAt));
    const id = f.session.sessionId;
    const current = f.runtime.store.getSession(id);
    f.runtime.store.updateSession({ ...current, status: 'read_only', updatedAt: new Date().toISOString(), revision: current.revision + 1,
      control: { ...current.control, generation: current.control.generation + 1, owner: null, input: 'unavailable' } }, current.revision, current.control.generation);
    f.runtime.channel.importMigrationBinding('bridge-turn', { destination, sessionId: id, bindingId: 'bridge-turn', owner: identity });
    await f.runtime.channel.handle({ eventId: 'bridge-turn-title', destination, identity }, { action: 'rename', title: 'Fresh title' });
    assert.match(cards[0]?.text ?? '', /只读/);
    assert.doesNotMatch(cards[0]?.text ?? '', /终端运行中|CLI 正在运行中/);
  });

  test('guarded hosted interrupt settles a deterministic rejection and preserves transport uncertainty', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const id = f.session.sessionId;
    await core.restoreInteractive(id, identity, async () => true);
    for (const [code, status, providerRejected] of [
      ['stale_revision', 'failed', false], ['temporarily_unavailable', 'unknown', false],
      ['outcome_unknown', 'unknown', false], ['control_conflict', 'unknown', false], ['control_conflict', 'failed', true],
    ] as const) {
      const current = store.getSession(id);
      const operationId = `${code}:${providerRejected}`;
      const turnId = `turn-${operationId}`;
      store.putTurn({ ...store.listTurns(id)[0]!, turnId, status: 'running' });
      t.mock.method(f.port, 'interrupt', async (_ref: NativeSessionRef, _turn: string, guard: DispatchGuard) => {
        guard.assertCurrent();
        const rejection = contractError(code, providerRejected ? 'provider rejected cancellation' : undefined);
        throw providerRejected ? Object.assign(rejection, { providerRejection: true }) : rejection;
      });
      const operation = await core.interruptTurn({ context: { operationId, idempotencyKey: operationId, targetId: id,
        expectedRevision: current.revision, controlGeneration: current.control.generation, identity }, payload: { turnId } });
      const result = await core.dispatch(operation.operationId);
      assert.equal(result.status, status);
      assert.equal(result.error?.code, status === 'failed' ? code : 'outcome_unknown');
      store.putTurn({ ...store.listTurns(id).find(turn => turn.turnId === turnId)!, status: 'interrupted' });
      if (status === 'unknown') assert.equal(store.getOperation(operationId).status, 'completed');
    }
  });

  for (const mode of ['coalesced', 'late-close', 'load-wedged', 'close-rejected', 'close-wedged'] as const) {
    test(`ACP session/load cleanup (${mode})`, async t => {
      const shortTimeout = mode !== 'coalesced';
      const resetsTransport = mode !== 'coalesced' && mode !== 'late-close';
      const dir = mkdtempSync(join(tmpdir(), 'hr-agy-load-'));
      const bin = join(dir, 'agy.mjs');
      const log = join(dir, 'rpc.log');
      writeFileSync(bin, `#!/usr/bin/env node
        import { createInterface } from 'node:readline';
        import { appendFileSync, createReadStream, writeSync } from 'node:fs';
        let loadId;
        let lateLoad = false;
        const reply = (id, result) => writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        createInterface({ input: createReadStream(undefined, { fd: 0, autoClose: false }), crlfDelay: Infinity }).on('line', line => {
          const { id, method } = JSON.parse(line);
          appendFileSync(${JSON.stringify(log)}, line + '\\n');
          if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
          else if (method === 'session/new') reply(id, { sessionId: ${JSON.stringify(ref.nativeSessionId)} });
          else if (method === 'session/load') loadId = id;
          else if (method === 'fixture/release') {
            lateLoad = true;
            reply(loadId, { sessionId: ${JSON.stringify(ref.nativeSessionId)} });
            reply(id, {});
          } else if (method === 'session/close' && lateLoad && ${JSON.stringify(mode)} === 'close-rejected') {
            writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'close rejected' } }) + '\\n');
          } else if (!(method === 'session/close' && lateLoad && ${JSON.stringify(mode)} === 'close-wedged')) reply(id, {});
        });`, { mode: 0o700 });
      const transport = new AgyAcpTransport({ agyBin: bin, closeTimeoutMs: 100 });
      const adapter = new AgyAdapter(transport, new AgyCatalog({ brainDir: dir }), ref.hostId, ref.serviceId,
        undefined, { disableIdleSweep: true, externalHolderDetector: () => null, ...(shortTimeout ? { loadSessionTimeoutMs: 250, ...(resetsTransport ? { abandonedLoadCleanupMs: 400 } : {}) } : {}) });
      t.after(async () => {
        try { await adapter.close(); }
        finally { rmSync(dir, { recursive: true, force: true }); }
      });
      await transport.connect();
      await adapter.create(dir, null);
      await adapter.control(ref, 'release', { expectedControlGeneration: 1, expectedConnectionGeneration: transport.connectionGeneration, assertCurrent() {} });
      const request = transport.request.bind(transport);
      const deadlines: Array<number | null | undefined> = [];
      t.mock.method(transport, 'request', (method: string, params?: unknown, options?: number | AgyRequestOptions) => {
        if (method === 'session/load') deadlines.push(typeof options === 'object' ? options.timeoutMs : options);
        return request(method, params, options);
      });
      const rpcCount = (method: string) => lines<{ method: string }>(log).filter(row => row.method === method).length;
      const first = adapter.resume(ref);
      const second = adapter.resume(ref);
      if (!shortTimeout) {
        await until(() => rpcCount('session/load') === 1, 'the ACP child receiving session/load');
        await transport.request('fixture/release');
        assert.deepEqual(await Promise.all([first, second]), [await first, await first]);
        assert.deepEqual(deadlines, [120_000]);
      } else {
        await Promise.all([first, second].map(load => assert.rejects(load, { code: 'outcome_unknown', message: /request timed out/ })));
        assert.deepEqual(deadlines, [250]);
        await assert.rejects(adapter.resume(ref), { code: 'outcome_unknown', message: /awaiting cleanup/ });
        const generation = transport.connectionGeneration;
        if (mode !== 'load-wedged') {
          await transport.request('fixture/release');
          await until(() => rpcCount('session/close') === 2, 'orphaned worker close');
        }
        if (resetsTransport) {
          await until(() => !transport.connected, 'bounded abandoned-load cleanup');
          await transport.close();
          await transport.connect();
          assert.ok(transport.connectionGeneration > generation);
        } else {
          // Flush the close acknowledgement before issuing another load.
          await transport.request('fixture/checkpoint');
        }
        assert.equal(adapter.hasActiveNativeSession(ref), false);
        const retry = adapter.resume(ref);
        await until(() => rpcCount('session/load') === 2, 'retry after a confirmed close');
        await transport.request('fixture/release');
        await retry;
      }
      assert.equal(adapter.hasActiveNativeSession(ref), true);
    });
  }

  test('requestControl on a released session commits the new hosted barrier before returning', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const { sessionId: id, native } = f.session;
    const original = store.getSession(id);
    const context = { operationId: 'release', idempotencyKey: 'release', targetId: id,
      identity, expectedRevision: original.revision, controlGeneration: original.control.generation };
    store.registerOperation(context, 'releaseControl', {});
    assert.equal(store.claimOutbox('release'), true);
    store.completeControl('release', { ...original, status: 'read_only',
      control: { ...original.control, owner: null, input: 'unavailable', generation: 10 } });
    f.setInstance('acquired-host');
    f.live.session = { ...f.live.session!, status: 'read_only',
      control: { ...f.live.session!.control, owner: null, input: 'unavailable', generation: 0 } };
    f.live.connectionGeneration = null;
    f.live.controlGeneration = 0;
    f.live.interactions = [];
    f.live.turns = [];
    f.live.activeTurnId = null;
    t.mock.method(f.port, 'control', async (...[_ref, action, guard]: Parameters<PlatformPort['control']>) => {
      assert.equal(action, 'acquire');
      assert.equal(guard.expectedControlGeneration, 0);
      assert.equal(guard.expectedConnectionGeneration, null);
      guard.assertCurrent();
      f.live.controlGeneration = 1;
      f.live.connectionGeneration = 1;
      f.live.session = { ...f.live.session!, status: 'idle',
        control: { ...f.live.session!.control, owner: native.serviceId, input: 'available', generation: 1 } };
      return { status: 'submitted', nativeReference: native.nativeSessionId, connectionGeneration: 1 };
    });
    t.mock.method(f.port, 'read', async () => ({
      session: f.live.session!, connectionGeneration: 1, turns: [], interactions: [], messages: [],
    }));
    const request = await core.requestControl({
      context: { ...context, operationId: 'acquire', idempotencyKey: 'acquire',
        expectedRevision: store.getSession(id).revision, controlGeneration: 10 },
      payload: { owner: native.serviceId, strategy: 'wait' },
    });
    assert.equal((await core.dispatch(request.operationId)).status, 'completed');
    assert.equal(store.getHostedCursor(id)?.instanceId, 'acquired-host');
    assert.deepEqual(f.acks, [6]);
    assert.equal(core.isPendingHostedVerification(id), false);
  });

  test('restore settles journaled settings and merged inputs without colliding with an existing turn owner', async t => {
    const f = await sessionFixture(t);
    const { store, core } = f.runtime;
    const id = f.session.sessionId;
    const context = (operationId: string) => ({ operationId, idempotencyKey: operationId, targetId: id,
      identity, expectedRevision: store.getSession(id).revision, controlGeneration: 9 });
    const settings = { model: 'model', preferences: {} };
    store.registerOperation(context('settings'), 'updateSessionSettings', settings);
    const approval = store.getInteraction(f.nativeInteraction.interactionId);
    store.resolveInteraction({ context: { ...context('answer'), expectedRevision: approval.revision },
      interactionId: approval.interactionId, expectedConnectionGeneration: approval.connectionGeneration,
      toolInputDigest: approval.toolInputDigest, answer: { kind: 'approval', decision: 'allow', scope: 'this_request' } });
    store.registerSteer({ context: context('steer'), mode: 'steer', requiredTurnId: 'turn', expectedConnectionGeneration: 5,
      blocks: [{ type: 'text', text: 'addition' }] });
    for (const action of ['settings', 'answer', 'steer']) assert.equal(store.claimOutbox(action), true);
    for (const operationId of ['original', 'collision', 'unsent']) {
      const ctx = context(operationId);
      store.registerOperation(ctx, 'submitInput', { context: ctx, mode: 'new', blocks: [{ type: 'text', text: operationId }] });
      assert.equal(store.claimOutbox(operationId), true);
    }
    store.acceptSubmission('original', 'turn');
    f.inputReceipts.set('collision', 'turn');
    for (const operationId of ['batch-primary', 'batch-member']) {
      const ctx = context(operationId);
      store.registerOperation(ctx, 'submitInput', { context: ctx, mode: 'queue', blocks: [{ type: 'text', text: operationId }] });
    }
    assert.deepEqual(store.claimQueuedTextBatch('batch-primary').mergedIds, ['batch-member']);
    f.live.turns.push({ ...f.live.turns[0]!, turnId: 'batch-turn', status: 'completed', endedAt: new Date().toISOString() });
    f.journalReceipts.set('settings', { status: 'submitted', nativeReference: null, settingsApplied: true });
    f.journalReceipts.set('batch-primary', { status: 'submitted', nativeReference: 'batch-turn', mergedOperationIds: ['batch-member'] });
    await core.restoreInteractive(id, identity, async () => true);
    assert.deepEqual(f.acks, [6]);
    assert.equal(store.getOperation('settings').status, 'completed');
    assert.equal(store.settingsBarrier(id), null);
    for (const action of ['answer', 'steer', 'collision', 'unsent']) {
      assert.equal(store.getOutbox(action).state, 'unknown', action);
      assert.equal(store.getOperation(action).status, 'unknown', action);
    }
    for (const action of ['batch-primary', 'batch-member']) assert.equal(store.getOperation(action).status, 'completed');
    assert.deepEqual(store.operationTurn('original'), { sessionId: id, turnId: 'turn' });
    assert.equal(store.operationTurn('collision'), null);
    assert.equal(store.getInteraction(approval.interactionId).status, 'answer_pending_delivery');
    await core.submitInput({ context: context('next-prompt'), mode: 'queue', blocks: [{ type: 'text', text: 'next' }] });
    assert.equal(store.getOutbox('next-prompt').state, 'pending');
  });

  test('hosted verification settles an approval callback and sends a Chinese retry card', async t => {
    const cards: ChannelCard[] = [];
    const f = await sessionFixture(t, { async send(_destination, card) { cards.push(card); return 'card'; }, async update() {}, async sendFile() {} });
    const { runtime, session } = f;
    runtime.channel.importMigrationBinding('bind-approval', { destination, sessionId: session.sessionId, bindingId: 'bind', owner: identity });
    const db = new DatabaseSync(runtime.config.channelDb);
    try {
      db.prepare("UPDATE channel_bindings SET access_mode='interactive' WHERE destination=?").run(destination);
      const approval = runtime.store.getInteraction(f.nativeInteraction.interactionId);
      const value = { action: 'answer', bindingId: 'bind', interactionId: approval.interactionId, revision: approval.revision,
        connectionGeneration: approval.connectionGeneration, toolInputDigest: approval.toolInputDigest,
        answer: { kind: 'approval', decision: 'allow', scope: 'this_request' } };
      const callback = { event_id: 'verification-click',
        operator: { open_id: identity.subject }, context: { open_chat_id: destination, open_message_id: 'original-card' },
        action: { tag: 'button', value },
      } as Parameters<typeof handleSdkCardCallback>[0];
      await handleSdkCardCallback(callback, identity.subject, new Set([destination]), chat => chat, (e, a) => runtime.handleTrusted(e, a));
      await runtime.flushInteractive();
      const eventId = 'card:verification-click';
      assert.deepEqual(runtime.channel.unknownInbox(), []);
      assert.equal(db.prepare('SELECT state FROM channel_inbox WHERE event_id=?').get(eventId)?.state, 'completed');
      const row = db.prepare('SELECT state,result FROM channel_receipts WHERE event_id=?').get(eventId);
      assert.equal(row?.state, 'completed');
      assert.deepEqual(JSON.parse(String(row?.result)), { status: 'rejected', reason: 'temporarily_unavailable' });
      assert.ok(cards.some(card => card.text === '会话正在重启恢复校验中，请稍后重试。'));
      await runtime.handleTrusted({ eventId: 'verification-steer', destination, identity }, { action: 'input', mode: 'steer', text: 'add' });
      await runtime.flushInteractive();
      assert.equal(db.prepare('SELECT state FROM channel_steer_inbox_v1 WHERE event_id=?').get('verification-steer')?.state, 'rejected');
      assert.ok(cards.some(card => card.title === '追加输入未提交' && card.text === '会话正在重启恢复校验中，请稍后重试。'));
      const toast = await handleSdkCardCallback(callback, identity.subject, new Set([destination]), chat => chat, async () => {
        throw contractError('temporarily_unavailable');
      });
      assert.deepEqual(toast, { toast: { type: 'info', content: '会话正在恢复校验中，请稍后再试。' } });
    } finally { db.close(); }
  });

  test('a dropped host link immediately fences writes and model and context reads stay local', async t => {
    const f = await sessionFixture(t);
    const stateDir = dirname(f.runtime.config.coreDb);
    const registry = new SessionHostRegistry(stateDir);
    const key = registry.reserveKeyForRef(hostRef);
    const instanceId = 'mock-link';
    const metadata = { pid: process.pid, ...processStamp(process.pid)!, unit: null, releaseDir, protocolVersion: 1 as const,
      provider: ref.provider, hostId: ref.hostId, serviceId: ref.serviceId, sessionId: ref.nativeSessionId,
      instanceId, startedAt: new Date().toISOString(), keyId: '0'.repeat(64) };
    registry.upsertInstance(key, metadata, 'attached');
    registry.close();
    const launch = t.mock.method(SessionHostLauncher.prototype, 'launch', async () => ({ key, metadata }));
    const hello = { version: 1 as const, instanceId, ref: hostRef, releaseDir, capabilities: {}, state: {} };
    t.mock.method(SessionHostClient, 'probe', async () => hello);
    let loseConnection: ClientOptions['onError'];
    t.mock.method(SessionHostClient, 'connect', async (options: ClientOptions) => {
      loseConnection = options.onError;
      return {
        hello, attach: async () => ({ mode: 'snapshot', barrierSeq: 6, connectionGeneration: 12, controlGeneration: 12 }),
        snapshot: async () => ({ snapshotId: 'snapshot', barrierSeq: 6, ref: hostRef, events: [],
          state: { ...idleRunnerState, data: f.live } }),
        async ack() {}, close() {}, async detach() {},
      };
    });
    const local = new AgyAdapter(new AgyAcpTransport(), new AgyCatalog({ brainDir: stateDir }), ref.hostId, ref.serviceId);
    const models = t.mock.method(local, 'listModels', async () => []);
    const context = t.mock.method(local, 'getContextUsage', async () => null);
    const port = createHostedBridgePort({ stateDir, runtimeDir: join(stateDir, 'run'), releaseDir,
      local, hostId: ref.hostId, serviceId: ref.serviceId, bridgeEpoch: 2 });
    const store = new UnifiedStore(':memory:');
    const id = f.session.sessionId;
    store.attachSession({ operationId: 'existing', idempotencyKey: 'existing', targetId: id,
      expectedRevision: 0, controlGeneration: 0, identity }, f.session, { mode: 'interactive' }, 5);
    store.setHostedCursor(id, { instanceId, lastSeq: 5 });
    const core = new UnifiedCore(store, [port], () => true);
    t.after(async () => { core.close(); store.close(); await port.close?.(); });
    await core.restoreInteractive(id, identity, async () => true);
    assert.equal(port.hasActiveNativeSession?.(ref), true);
    assert.equal(core.isPendingHostedVerification(id), false);
    const cursor = store.getHostedCursor(id);
    loseConnection!(new HostError('temporarily_unavailable'));
    assert.equal(core.isPendingHostedVerification(id), true);
    assert.equal(port.hasActiveNativeSession?.(ref), false);
    assert.deepEqual(await port.listModels(ref), []);
    assert.equal(await port.getContextUsage?.(ref), null);
    await assert.rejects(port.inspectTurnResidual!(ref, 'turn'), { code: 'temporarily_unavailable' });
    assert.equal(models.mock.callCount(), 1);
    assert.equal(context.mock.callCount(), 1);
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(port.hasActiveNativeSession?.(ref), false);
    assert.deepEqual(store.getHostedCursor(id), cursor);
  });

  test('hosted live runtime constructs offline, shares Claude ownership and keeps AGY health and quota independent', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-live-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'catalog'));
    const cfg = config(dir);
    cfg.sessionHost = { enabled: true, stateDir: join(dir, 'host-state'), runtimeDir: join(dir, 'run'), drainTimeoutMs: 100 };
    const claudeId = 'legacy-claude';
    writeFileSync(join(dir, 'claude-owned.json'), JSON.stringify({
      version: 1, hostId: cfg.hostId, serviceId: cfg.claudeServiceId, generation: 3,
      sessions: { [claudeId]: { origin: 'bridge_sdk' } },
    }));
    const quota = t.mock.method(AgyQuotaClient.prototype, 'query', async () => {
      throw new Error('fixture quota unavailable');
    });
    const agyConnect = t.mock.method(AgyAcpTransport.prototype, 'connect', async () => { assert.fail('hosted runtime started local AGY'); });
    const agyHealth = t.mock.method(AgyAcpTransport.prototype, 'health', () => { assert.fail('unused AGY health overlaid hosted health'); });
    const codexConnect = t.mock.method(CodexTransport.prototype, 'connect', async () => { throw new Error('fixture offline'); });
    const sdkStart = t.mock.method(FeishuSdkPort.prototype, 'start', async () => {});
    const closeClaude = ClaudeAdapter.prototype.close;
    let closedClaude: ClaudeAdapter | undefined;
    t.mock.method(ClaudeAdapter.prototype, 'close', async function (this: ClaudeAdapter) {
      await closeClaude.call(this);
      closedClaude = this;
    });
    const live = await createLiveRuntime(cfg, { appId: 'fixture', appSecret: 'fixture' }, join(dir, 'sdk.sqlite'));
    try {
      for (const provider of ['agy', 'claude', 'codex'] as const) assert.equal(live.runtime.core.isHostedProvider(provider), true);
      const filename = join(cfg.sessionHost.stateDir!, 'session-host', 'registry.sqlite');
      assert.equal(existsSync(filename), true);
      const registry = new SessionHostRegistry(cfg.sessionHost.stateDir!);
      try { assert.equal(registry.getClaudeOwnership(claudeId)?.origin, 'bridge_sdk'); } finally { registry.close(); }
      assert.equal(codexConnect.mock.callCount(), 0);
      assert.equal(agyConnect.mock.callCount(), 0);
      assert.equal(sdkStart.mock.callCount(), 0);
      live.runtime.recordProviderConnection('agy', true);
      assert.equal((await live.runtime.core.health()).find(row => row.component === 'agy_connection')?.status, 'healthy');
      assert.equal(agyHealth.mock.callCount(), 0);
      await live.start();
      assert.equal(quota.mock.callCount(), 1);
      assert.equal(agyConnect.mock.callCount(), 0);
    } finally { await live.close(); }
    assert.ok(closedClaude);
    assert.throws(() => closedClaude!['owned'].get(claudeId), /database is not open/i);
    for (const value of [null, [], { enabled: 'true' }, { enabled: true, extra: true },
      { enabled: true, runtimeDir: 'relative' }, { enabled: true, allowDetachedFallback: 1 },
      { enabled: true, drainTimeoutMs: 22_001 }]) {
      assert.throws(() => validateRuntimeConfig({ ...cfg, sessionHost: value as NonNullable<RuntimeConfig['sessionHost']> }),
        /invalid session host configuration/);
    }
  });

  test('live startup restores before Feishu intake and cancels the wait on close', async () => {
    for (const closeDuringRestore of [false, true]) {
      const steps: string[] = [];
      let restore!: () => void;
      const restored = new Promise<void>(resolve => { restore = resolve; });
      const runtime = {
        async handleTrusted() {}, async captureResourceScope() { return ''; }, startPolling() { steps.push('polling'); },
        async restoreBindings() { steps.push('restore'); await restored; },
        async close(options?: { closeSdk?: () => void }) { options?.closeSdk?.(); },
      };
      const port = { async start() { steps.push('receive'); }, stopReceiving() {}, close() {} };
      const transport = { async connect() {}, close() {} };
      const live = liveRuntimeLifecycle(runtime, transport, port, undefined, undefined, true);
      const start = live.start();
      assert.deepEqual(steps, ['restore']);
      if (closeDuringRestore) {
        const rejected = assert.rejects(start);
        await live.close();
        await rejected;
        restore();
        assert.deepEqual(steps, ['restore']);
      } else {
        restore();
        await start;
        assert.deepEqual(steps, ['restore', 'receive', 'polling']);
        await live.close();
      }
    }
  });

  test('hosted cursor advancement rolls back the observation and rejects gaps', () => {
    const store = new UnifiedStore(':memory:');
    try {
      store.setHostedCursor('session', { instanceId: 'instance', lastSeq: 6, releaseDir });
      assert.throws(() => store.commitHostedObservation('session', 'instance', 8, () => assert.fail('gap applied')));
      assert.throws(() => store.commitHostedObservation('session', 'instance', 7, () => {
        store.setHostedCursor('other', { instanceId: 'nested', lastSeq: 0 });
        throw new Error('injected rollback');
      }), /injected rollback/);
      assert.equal(store.getHostedCursor('other'), null);
      assert.equal(store.getHostedCursor('session')?.lastSeq, 6);
      assert.equal(store.commitHostedObservation('session', 'instance', 7, () => {}), true);
      assert.equal(store.commitHostedObservation('session', 'instance', 7, () => assert.fail('duplicate applied')), false);
    } finally { store.close(); }
  });

  test('SDK keeps turn-card deliveries available until the drain ends', async () => {
    const sdk = new FeishuSdkPort({ appId: 'fixture', appSecret: 'fixture' }, ':memory:', new Set([destination]), identity.subject);
    const injected = sdk as unknown as { client: unknown; ws: unknown };
    const calls: string[] = [];
    injected.ws = { close: () => calls.push('receiving stopped') };
    injected.client = { im: { message: {
      create: async () => ({ code: 0, data: { message_id: 'streaming-card' } }),
      patch: async () => { calls.push('card patched'); return { code: 0 }; },
    } } };
    try {
      const card = { title: 'Turn', text: 'First chunk.', actions: [] };
      await sdk.send(destination, card, 'first-chunk');
      sdk.stopReceiving({ keepOutbound: true });
      await sdk.update(destination, 'streaming-card', { ...card, text: 'Final chunk.' }, 'last-chunk');
      sdk.stopDeliveries();
      await assert.rejects(sdk.update(destination, 'streaming-card', card, 'after-drain'), /SDK port closing/);
      assert.deepEqual(calls, ['receiving stopped', 'card patched']);
    } finally { sdk.close(); }
  });

  test('runtime drains a pending turn card before detaching and stopping deliveries', async t => {
    const steps: string[] = [];
    const receipts: string[] = [];
    let release!: () => void;
    const inboundClosed = new Promise<void>(resolve => { release = resolve; });
    const feishu: FeishuPort = {
      stopReceiving() { steps.push('stop receiving'); release(); },
      stopDeliveries() { steps.push('stop deliveries'); },
      async send(_destination, _card, id) { receipts.push(id); return id; },
      async update(_destination, _id, card, _deliveryId, guard) {
        if (card.text.includes('Final text')) {
          await inboundClosed;
          await guard?.();
          steps.push('patch turn');
        }
      },
      async sendFile() {},
    };
    const f = await sessionFixture(t, feishu);
    const { runtime, session } = f;
    runtime.channel.importMigrationBinding('bind-turn', { destination, sessionId: session.sessionId, bindingId: 'bind', owner: identity });
    const channelDb = new DatabaseSync(runtime.config.channelDb);
    try { channelDb.prepare("UPDATE channel_bindings SET access_mode='interactive' WHERE destination=?").run(destination); }
    finally { channelDb.close(); }
    await runtime.core.restoreInteractive(session.sessionId, identity, async () => true);
    const message = { messageId: 'message', sessionId: ref.nativeSessionId, turnId: 'turn',
      role: 'assistant', revision: 1, sequence: 1, source: 'fixture', final: false, blocks: [{ type: 'text', text: 'First text' }] } as const;
    await f.emit(7, { type: 'message', ref, connectionGeneration: 5, message: { ...message, blocks: [...message.blocks] } });
    const time = new Date().toISOString();
    await f.emit(8, { type: 'event', ref, connectionGeneration: 5, event: {
      schemaVersion: 1, eventId: 'fixture-tool', sessionId: ref.nativeSessionId, objectId: 'tool', objectRevision: 1,
      sequence: 1, type: 'tool.updated', occurredAt: time, receivedAt: time, operationId: null, cursor: 'fixture-tool',
      data: { turnId: 'turn', callId: 'tool', phase: 'running', tool: 'Read', summary: 'Read file' },
    } });
    await runtime.flushInteractive();
    assert.ok(receipts.some(id => id.startsWith('stream:')));
    const now = Date.now.bind(Date);
    t.mock.method(Date, 'now', () => now() + 10_000);
    await f.emit(9, { type: 'message', ref, connectionGeneration: 5,
      message: { ...message, revision: 2, final: true, blocks: [{ type: 'text', text: 'Final text' }] } });
    await runtime.close({ drainTimeoutMs: 1_000 });
    assert.deepEqual(steps, ['stop receiving', 'patch turn', 'stop deliveries']);
    assert.deepEqual(f.closeOptions, { detachOnly: true });
  });

  test('drain, detach, and cleanup consume one shutdown budget', async t => {
    const f = await sessionFixture(t);
    const { runtime } = f;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const budgets: number[] = [];
    const shutdown = runtime as unknown as { waitForShutdown(work: Promise<unknown>, timeoutMs: number): Promise<void> };
    t.mock.method(shutdown, 'waitForShutdown', async (work: Promise<unknown>, timeoutMs: number) => {
      budgets.push(timeoutMs);
      now += Math.min(60, timeoutMs);
      await work;
    });
    let cleaned = false;
    await runtime.close({ drainTimeoutMs: 100, afterDetach: async () => { cleaned = true; } });
    assert.deepEqual(budgets, [100, 40, 0]);
    assert.deepEqual(f.closeOptions, { detachOnly: true });
    assert.equal(cleaned, true);
  });

  test('hosted final messages synthesize artifact observations without advancing the host cursor', async t => {
    const f = await sessionFixture(t);
    const { core, store, config } = f.runtime;
    const id = f.session.sessionId;
    const output = join(dirname(config.coreDb), 'answer.txt');
    writeFileSync(output, 'artifact fixture');
    t.mock.method(f.port, 'read', async () => ({
      session: f.live.session!, connectionGeneration: 5, turns: [], interactions: [], messages: [],
    }));
    await core.restoreInteractive(id, identity, async () => true);
    const observed = new Promise<void>(resolve => {
      const prior = core.onAcceptedObservation;
      core.onAcceptedObservation = observation => {
        prior?.(observation);
        if (observation.type === 'event' && observation.event.type === 'artifact.available') resolve();
      };
    });
    await f.emit(7, { type: 'message', ref, connectionGeneration: 5, message: {
      messageId: 'file-reply', sessionId: ref.nativeSessionId, turnId: 'turn', role: 'assistant',
      revision: 1, sequence: 1, source: 'fixture', final: true,
      blocks: [{ type: 'text', text: `[answer](file://${output})` }],
    } });
    await Promise.race([observed, sleep(800).then(() => assert.fail('no hosted artifact event'))]);
    assert.equal(store.getHostedCursor(id)?.lastSeq, 7);
    assert.deepEqual(f.acks, [6, 7]);
  });

  test('pre-L3 SQLite schemas migrate without losing the legacy queue row', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-migration-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfg = config(dir);
    const feishu: FeishuPort = { async send() {}, async update() {}, async sendFile() {} };
    await new UnifiedRuntime(cfg, feishu, []).close();
    const core = new DatabaseSync(cfg.coreDb);
    const channel = new DatabaseSync(cfg.channelDb);
    core.exec('DROP TABLE hosted_cursors; DROP TABLE hosted_generation_offsets');
    channel.exec(`DROP TABLE channel_restart_resume_queue;
      CREATE TABLE channel_restart_resume_queue (session_id TEXT PRIMARY KEY, destination TEXT NOT NULL, owner_source TEXT NOT NULL, owner_subject TEXT NOT NULL, interrupted_at INTEGER NOT NULL);`);
    const interruptedAt = Date.now();
    channel.prepare('INSERT INTO channel_restart_resume_queue VALUES(?,?,?,?,?)')
      .run('legacy', destination, identity.source, identity.subject, interruptedAt);
    core.close();
    channel.close();
    const migrated = new UnifiedRuntime(cfg, feishu, []);
    try {
      assert.deepEqual(migrated.channel.peekRestartResumeCandidate('legacy'), { destination, owner: identity, interruptedAt });
      migrated.channel.recordRestartResumeCandidate('legacy', destination, identity, interruptedAt, {
        reason: 'restart_interrupted', turnId: 'turn', connectionGeneration: 3, bindingScope: 'scope', instanceId: 'host',
      });
      assert.equal(migrated.channel.peekRestartResumeCandidate('legacy')?.instanceId, 'host');
      assert.deepEqual(migrated.store.listHostedSessionIds(), []);
      for (const path of [cfg.coreDb, cfg.channelDb]) {
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
          assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        } finally { db.close(); }
      }
    } finally { await migrated.close(); }
  });
}
