import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const current = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const modules = ['session-host/host-main', 'session-host/client', 'session-host/journal',
  'session-host/server', 'store'].map(name => `dist/src/unified/${name}.js`);

function validateRelease(value) {
  if (!value?.trim()) throw new Error('STAGE3_LEGACY_RELEASE is required');
  const release = realpathSync(value);
  if (!statSync(release).isDirectory()) throw new Error(`Expected a release directory: ${release}`);
  const fromCurrent = relative(current, release);
  if ((!isAbsolute(fromCurrent) && fromCurrent.split(sep)[0] !== '..') || existsSync(join(release, '.git'))) {
    throw new Error(`Expected an independent release directory outside a source checkout: ${release}`);
  }
  for (const name of ['generation.json', ...modules]) {
    const file = join(release, name);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) {
      throw new Error(`Expected a regular release file: ${file}`);
    }
  }
  const manifest = JSON.parse(readFileSync(join(release, 'generation.json'), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('generation.json must contain a JSON object');
  }
  const caps = Object.hasOwn(manifest, 'stage3Capabilities') ? manifest.stage3Capabilities : [];
  if (!Array.isArray(caps) || caps.length ||
      ['clean_retirement', 'late_command_reconcile', 'late_result', 'subscription_epoch'].some(key => Object.hasOwn(manifest, key))) {
    throw new Error('generation.json declares Stage 3 capabilities or has invalid stage3Capabilities');
  }
  if (modules.every(name => existsSync(join(current, name)) &&
      readFileSync(join(release, name)).equals(readFileSync(join(current, name))))) {
    throw new Error('Release modules match the current build');
  }
  return release;
}

function runGate(release, file) {
  const temp = mkdtempSync(join(tmpdir(), 'stage3-compat-'));
  try {
    const report = join(temp, 'report.tap');
    const result = spawnSync(process.execPath, ['--no-warnings', '--test', '--experimental-test-isolation=none',
      '--test-reporter=tap', '--test-reporter-destination', report, file],
    {
      cwd: current, stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined, STAGE3_LEGACY_RELEASE: release },
    });
    const tap = existsSync(report) ? readFileSync(report, 'utf8') : '';
    if (tap) process.stdout.write(tap);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Node exited with ${result.signal ?? result.status}`);
    // Node can report an empty test file as a passing case named after the file.
    if (/^ok \d+ - .*stage3-(?:g0|g1-enable)-compat-gate\.test\.js\r?$/m.test(tap)) {
      throw new Error('No test cases were registered');
    }
    const footer = tap.trimEnd().split(/\r?\n/).slice(-8).join('\n');
    const summary = footer.match(/^# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms /);
    if (!summary || Number(summary[1]) <= 0 || summary[1] !== summary[2]) {
      throw new Error('Expected at least one passing test and zero failures, cancellations, skips or todos');
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const release = validateRelease(process.env.STAGE3_LEGACY_RELEASE);
  console.log(`Stage 3 legacy release: ${release}`);
  for (const name of ['g0', 'g1-enable']) {
    const file = `dist/test/stage3-${name}-compat-gate.test.js`;
    console.log(`Running ${file}`);
    try {
      runGate(release, file);
    } catch (error) {
      console.error(`test:compat: ${file}: ${error.message}`);
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(`test:compat: ${error.message}`);
  process.exitCode = 1;
}
