import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/test-compat.mjs', import.meta.url));
const modules = ['session-host/host-main', 'session-host/client', 'session-host/journal',
  'session-host/server', 'store'].map(name => `dist/src/unified/${name}.js`);

function write(root: string, name: string, contents = '') {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function invoke(root: string, entry: string, release?: string) {
  const log = join(root, 'command.log'), fd = openSync(log, 'w');
  try {
    const result = spawnSync(process.execPath, [entry], {
      env: { ...process.env, STAGE3_LEGACY_RELEASE: release }, stdio: ['ignore', fd, fd],
    });
    assert.ifError(result.error);
    return { status: result.status, output: readFileSync(log, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

test('test:compat rejects invalid legacy inputs before launching the tests', t => {
  const release = mkdtempSync(join(tmpdir(), 'compat-release-'));
  t.after(() => rmSync(release, { recursive: true, force: true }));
  const reject = (value: string | undefined, diagnostic: RegExp) => {
    const { status, output } = invoke(release, script, value);
    assert.equal(status, 1, output);
    assert.match(output, diagnostic);
  };
  for (const value of [undefined, '', '   ']) reject(value, /STAGE3_LEGACY_RELEASE is required/);
  reject(dirname(dirname(script)), /outside a source checkout/);
  reject(release, /generation\.json/);
  write(release, 'generation.json', '{}');
  reject(release, /session-host\/host-main\.js/);
  for (const name of modules) write(release, name);
  const caps = ['clean_retirement', 'late_command_reconcile', 'late_result', 'subscription_epoch'];
  for (const value of [...caps.map(cap => [cap]), caps, ['future'], {}, null]) {
    write(release, 'generation.json', JSON.stringify({ stage3Capabilities: value }));
    reject(release, /Stage 3 capabilities/);
  }
  write(release, 'generation.json', '[]');
  reject(release, /JSON object/);
});

test('test:compat enforces the real Node TAP result', t => {
  const root = mkdtempSync(join(tmpdir(), 'compat-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, 'legacy'), current = join(root, 'current');
  write(release, 'generation.json', '{}');
  for (const name of modules) write(release, name);
  mkdirSync(join(current, 'scripts'), { recursive: true });
  copyFileSync(script, join(current, 'scripts/test-compat.mjs'));
  const run = () => invoke(root, join(current, 'scripts/test-compat.mjs'), release);
  const suite = (name: string, code: string) => write(current, `dist/test/stage3-${name}-compat-gate.test.js`, code);
  suite('g0', '');
  suite('g1-enable', '');
  assert.equal(run().status, 1, 'empty suites must fail');
  suite('g0', "require('node:test').test('passing', () => {});");
  suite('g1-enable', "require('node:test').test('also passing', () => {});");
  const passing = run();
  assert.equal(passing.status, 0, passing.output);
  assert.equal(passing.output.match(/^# tests 1$/gm)?.length, 2, passing.output);
  for (const name of ['g0', 'g1-enable']) {
    suite(name, "require('node:test').suite('empty', () => {});");
    const empty = run();
    assert.equal(empty.status, 1, `${name} registered no tests:\n${empty.output}`);
    suite(name, "require('node:test').test('passing', () => {});");
  }
  for (const option of ['{ skip: true }', '{ todo: true }', '{}']) {
    suite('g1-enable', `require('node:test').test('g1 case', ${option}, () => { throw new Error('diagnostic'); });`);
    const result = run();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /g1 case/);
  }
  for (const name of modules) write(current, name);
  const copiedBuild = run();
  assert.equal(copiedBuild.status, 1);
  assert.match(copiedBuild.output, /match the current build/);
});
