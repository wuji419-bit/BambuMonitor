import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('default test runner discovers every source, desktop, server and script suite', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts.test, 'node scripts/run-tests.mjs');
  const { discoverTestFiles } = await import('./run-tests.mjs');
  const files = discoverTestFiles(fileURLToPath(new URL('../', import.meta.url)));
  for (const expected of [
    'src/utils/cameraZoom.test.js', 'src/utils/windowModes.test.js',
    'electron/account-store.test.cjs', 'scripts/nas-release.test.mjs',
    'scripts/test-discovery.test.mjs',
  ]) assert.ok(files.includes(expected), `${expected} must be part of the default test command`);
  assert.deepEqual(files, [...new Set(files)].sort());
  assert.ok(files.every((file) => !/(node_modules|release|dist)[/\\]/.test(file)));
});

test('desktop development uses a portable launcher instead of POSIX environment assignment', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts['electron:dev'], 'node scripts/electron-dev.mjs');
  const { createDevCommands } = await import('./electron-dev.mjs');
  const commands = createDevCommands();
  const desktop = commands.find((command) => command.name === 'desktop');
  assert.equal(desktop.env.ELECTRON_START_URL, 'http://127.0.0.1:5173');
  assert.doesNotMatch(desktop.command, /ELECTRON_START_URL=/);
});

test('desktop QA is explicitly background-only and excluded from distributed runtime files', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts['test:desktop'], 'node scripts/run-desktop-qa.mjs');
  assert.ok(manifest.build.files.includes('core/request-timeout.js'), 'CJS cloud client must ship its dynamically imported helper');
  assert.ok(manifest.build.files.includes('LICENSE'), 'local packaging must preserve the existing license text');
  assert.ok(manifest.build.files.every(file => !file.startsWith('scripts/')));
  const harness = readFileSync(new URL('./desktop-qa.cjs', import.meta.url), 'utf8');
  assert.match(harness, /show: false, skipTaskbar: true, focusable: false/);
  assert.doesNotMatch(harness, /\.show\(|\.focus\(|sendInputEvent|require\('\.\.\/electron\/main\.cjs'\)/);
});
