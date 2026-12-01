#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runJournalMaintenance } from '../dist/src/unified/session-host/journal-maintenance.js';
try {
  const { values: v } = parseArgs({ options: {
    'state-dir': { type: 'string' }, 'runtime-dir': { type: 'string' }, key: { type: 'string' },
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, 'query-retention-hours': { type: 'string' },
    'reconcile-stale-unknown': { type: 'boolean' }, 'min-unknown-age-hours': { type: 'string' },
    'core-db': { type: 'string' }, 'backup-dir': { type: 'string' }, 'full-backup': { type: 'boolean' },
    'audit-jsonl': { type: 'string' },
  } });
  if (!v['state-dir'] || !v['runtime-dir'] || !v.key || (v.apply && v['dry-run'])) {
    throw new Error('usage: session-host-gc.mjs --state-dir DIR --runtime-dir DIR --key KEY [--dry-run | --apply]');
  }
  for (const flag of ['query-retention-hours', 'min-unknown-age-hours']) {
    if (v[flag] !== undefined && !/^\d+(?:\.\d+)?$/.test(v[flag])) throw new Error('invalid --' + flag);
  }
  const summary = await runJournalMaintenance({
    stateDir: v['state-dir'], runtimeDir: v['runtime-dir'], key: v.key, apply: v.apply,
    queryRetentionHours: Number(v['query-retention-hours'] ?? 24),
    reconcileStaleUnknown: v['reconcile-stale-unknown'], minUnknownAgeHours: Number(v['min-unknown-age-hours'] ?? 6),
    coreDb: v['core-db'], backupDir: v['backup-dir'], fullBackup: v['full-backup'], auditJsonl: v['audit-jsonl'],
  });
  console.log(JSON.stringify(summary));
  if (['error', 'unreadable', 'skipped_unverified'].includes(summary.status) || summary.retirement === 'unverified') process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
