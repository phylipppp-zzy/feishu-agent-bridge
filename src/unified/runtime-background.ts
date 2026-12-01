import { existsSync } from 'node:fs';
import type { Session } from './contracts.js';
import type { UnifiedRuntime } from './runtime.js';
import type { RuntimeInteractive } from './runtime-interactive.js';

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const pending = items.values();
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (const item of pending) await worker(item);
  }));
}

export async function runBackgroundWork(
  runtime: UnifiedRuntime,
  interactive: RuntimeInteractive,
  drainResources: () => Promise<void> | undefined,
  refresh: () => Promise<void> | undefined,
  requireReadonlyHydration: boolean,
  settleIntake: boolean,
): Promise<void> {
  let failed = false;
  const isolate = async (run: () => Promise<void> | undefined) => {
    try {
      await run();
    } catch {
      failed = true;
    }
  };
  interactive.recoverInbox();
  await drainResources();
  if (settleIntake) await isolate(() => interactive.flushInteractive());
  const activeOperation = (id: string) => interactive.hasOperation(id);
  await runtime.core.dispatchPending(activeOperation);
  await isolate(() => runtime.channel.advanceCompleted(op => interactive.notifyOperation(op.operationId), activeOperation));
  await isolate(refresh);
  const bindings = new Map(runtime.channel.bindingsForRestore().map(binding => [binding.destination, binding]));
  const eligibleDestinations: string[] = [];
  for (const destination of runtime.channel.boundDestinations()) {
    const binding = bindings.get(destination);
    let session: Session | undefined;
    if (binding) {
      try { session = runtime.store.getSession(binding.sessionId); } catch {}
    }
    if (session && session.status === 'read_only' && session.control.input !== 'available' && !existsSync(session.project)) continue;
    if (requireReadonlyHydration && binding?.accessMode === 'read_only' && !runtime.channel.readonlyHydrated(destination, binding.sessionId)) continue;
    eligibleDestinations.push(destination);
  }
  await runBounded(eligibleDestinations, 4, async destination => {
    // A foreground sync can start while this destination is waiting for a worker.
    if (!settleIntake && interactive.isSyncingChannel(destination)) return;
    await isolate(() => interactive.syncChannel(destination));
  });
  const eligibleTasks = runtime.taskChannel?.listActiveBindings() ?? [];
  await runBounded(eligibleTasks, 4, async binding => {
    if (!settleIntake && interactive.isSyncingTask(binding.taskId)) return;
    await isolate(() => interactive.syncTask(binding.taskId));
  });
  await isolate(async () => { runtime.compactEventHistory(); });
  runtime.syncUnknownDeliveryAlerts();
  if (runtime.usageHub?.shouldFlushScheduled()) {
    await isolate(async () => { await runtime.usageHub?.flushScheduled(); });
  }
  runtime.scheduleUsageWake();
  await isolate(() => syncPendingHub(runtime));
  if (runtime.decisionSync?.listDocOutbox().some(row => row.state === 'pending_sync')) {
    await isolate(async () => { runtime.decisionSync?.retryPendingSyncs(); });
  }
  // Send after channel and hub synchronization. The background pass drains on close.
  if (runtime.watchHub?.listOutbox().some(row => row.state === 'pending')) {
    await isolate(async () => { await runtime.watchHub?.flush(); });
  }
  if (failed) throw new Error('isolated work failed');
}

async function syncPendingHub(runtime: UnifiedRuntime): Promise<void> {
  const hub = runtime.pendingHub;
  if (!hub) return;
  const bindSource = (sessionId: string, destination: string) => {
    if (hub.getSourceDestination(sessionId) !== destination) hub.bindSourceSession(sessionId, destination);
  };
  for (const binding of runtime.channel.bindingsForRestore()) bindSource(binding.sessionId, binding.destination);
  const taskChannel = runtime.taskChannel;
  if (taskChannel) {
    for (const binding of taskChannel.listActiveBindings()) {
      for (const target of taskChannel.listTargets(binding.taskId)) {
        if (target.accessMode === 'interactive') bindSource(target.sessionId, binding.destination);
      }
    }
  }
  const trackedCards = [...runtime.channel.listInteractionCards(), ...(taskChannel?.listInteractionCards() ?? [])];
  for (const card of trackedCards) {
    try {
      const interaction = await runtime.core.getInteraction(card.interactionId);
      const session = await runtime.core.getSession(card.sessionId);
      if (interaction.status !== 'awaiting_answer' || session.status === 'read_only' || session.control.input !== 'available') continue;
      const existing = hub.getRef(`interaction:${interaction.interactionId}`);
      if (!existing || (existing.card_active === 1 && (existing.source_card_message_id !== card.messageId || existing.revision < interaction.revision))) {
        await hub.trackSourceCard({
          interactionId: interaction.interactionId, category: interaction.kind === 'approval' ? 'approval' : 'question',
          provider: session.native.provider, sourceSessionId: card.sessionId, sourceDestination: card.destination,
          messageId: card.messageId, revision: interaction.revision, connectionGeneration: interaction.connectionGeneration,
        });
      }
    } catch {}
  }
  await hub.sync();
}
