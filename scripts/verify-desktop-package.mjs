import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';

const root = fileURLToPath(new URL('../', import.meta.url));
const outputDir = process.argv[2];
const releaseDir = resolve(root, outputDir ?? 'release');
const reportPath = outputDir === undefined
  ? resolve(root, 'output/qa/package-verification.json')
  : resolve(releaseDir, 'package-verification.json');
const archivePath = resolve(releaseDir, 'win-unpacked/resources/app.asar');
const executablePath = resolve(releaseDir, 'win-unpacked/BambuMonitor.exe');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const files = asar.listPackage(archivePath).map(file => file.replaceAll('\\', '/'));
const rendererAssets = readdirSync(resolve(root, 'dist/assets')).map((name) => `dist/assets/${name}`);
for (const required of ['core/request-timeout.js', 'core/bambu-cloud.cjs', 'core/print-report.js', 'core/mqtt-connection-manager.cjs', 'electron/camera-stream.cjs', 'LICENSE', 'dist/index.html', ...rendererAssets]) {
  assert.ok(files.includes(`/${required}`), `${required} must be packaged`);
  assert.deepEqual(asar.extractFile(archivePath, normalize(required)), readFileSync(resolve(root, required)), `${required} must match the verified local source`);
}
assert.ok(!files.some(file => /^\/(?:scripts|docs|\.github)\//.test(file)), 'development-only files must not ship');
assert.ok(!files.some(file => /^\/(?:core|electron)\/.*\.test\./.test(file)), 'app test fixtures must not ship');
assert.equal(JSON.parse(asar.extractFile(archivePath, 'package.json').toString()).version, manifest.version);
const smokeScript = `
  const assert = require('node:assert/strict');
  const { createBambuCloudClient } = require(${JSON.stringify(`${archivePath}/core/bambu-cloud.cjs`)});
  const { getPrintReport } = require(${JSON.stringify(`${archivePath}/core/print-report.js`)});
  const { createMqttConnectionManager } = require(${JSON.stringify(`${archivePath}/core/mqtt-connection-manager.cjs`)});
  assert.equal(typeof createMqttConnectionManager, 'function');
  assert.equal(getPrintReport({ print: { command: 'push_status', gcode_state: 'RUNNING' } }).gcode_state, 'RUNNING');
  assert.equal(getPrintReport({ print: { command: 'pause', result: 'SUCCESS' } }), null);
  const { ChamberImageStream } = require(${JSON.stringify(`${archivePath}/electron/camera-stream.cjs`)});
  (async () => {
    const client = createBambuCloudClient({ fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ devices: [] }) }) });
    const devices = await client.listDevices('local-packaging-smoke-token');
    assert.equal(devices.success, true);
    assert.deepEqual(devices.devices, []);
    const stalled = createBambuCloudClient({ requestTimeoutMs: 5, fetchImpl: () => new Promise(() => {}) });
    const result = await stalled.listDevices('local-packaging-smoke-token');
    assert.equal(result.success, false);
    assert.match(result.error, /超时/);
    const tls = require('node:tls');
    const { EventEmitter } = require('node:events');
    const originalConnect = tls.connect;
    let connections = 0;
    tls.connect = () => {
      connections += 1;
      const socket = new EventEmitter();
      socket.destroy = () => socket.emit('close');
      return socket;
    };
    const camera = new ChamberImageStream({host: 'camera.test', accessCode: 'local-test'});
    try {
      camera.start(); camera.start();
      assert.equal(connections, 1);
      const lateData = camera._socket.listeners('data')[0];
      camera.stop();
      const header = Buffer.alloc(16); header.writeUIntLE(5, 0, 3);
      lateData(Buffer.concat([header, Buffer.from([255, 216, 1, 255, 217])]));
      assert.equal(camera.frameCount, 0);
    } finally { camera.stop(); tls.connect = originalConnect; }
    console.log('Packaged cloud client and dynamic ESM timeout import passed');
  })().catch(error => { console.error(error); process.exitCode = 1; });
`;
const { stdout, stderr } = await promisify(execFile)(executablePath, ['--eval', smokeScript], {
  cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 20000,
});
assert.match(stdout, /dynamic ESM timeout import passed/);
assert.equal(stderr.trim(), '');
const installer = resolve(releaseDir, `BambuMonitor Setup ${manifest.version}.exe`);
const bytes = readFileSync(installer);
const report = {
  version: manifest.version, installer, bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  packageFiles: files.length, runtimeSmokeTest: 'passed',
  includesTimeoutHelper: true, includesExistingLicense: true,
  excludesDevelopmentFiles: true, installed: false, published: false,
};
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
