import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import * as camera from '../../services/camera.js';
import * as startup from '../../utils/cameraStartup.js';
import * as frames from '../../utils/cameraFrame.js';
import { buildCameraZoomState } from '../../utils/cameraZoom.js';

const printers = [
  { dev_id: 'remote', name: 'Remote printer' },
  { dev_id: 'a2', name: 'A2L', ip: '192.0.2.2', accessCode: 'fixture-code' },
  { dev_id: 'custom', name: 'Custom printer' },
];
const runtime = { kind: 'electron', accounts: {}, capabilities: { studioCamera: true } };
const oldSettings = { autoOpen: true, customUrls: { remote: '/previous-custom', custom: '/another-custom' } };
const studioResult = {
  success: true, mode: 'studio-mjpeg', url: 'http://127.0.0.1:3123/studio-camera/REMOTE?v=1',
  requestHeaders: { 'X-Bambu-Camera-Session': 'a'.repeat(64) }, initialTimeoutMs: 75_000,
};

test('saving and reopening desktop camera settings preserves one binding and the old custom sources', (t) => {
  const storage = new Map([['bambu_camera_settings', JSON.stringify(oldSettings)]]);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', { value: {
    getItem: (key) => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
  }, configurable: true });

  assert.deepEqual(camera.getCameraConfig(), oldSettings);
  const draft = { ...camera.getCameraConfig(), studioPrinterKey: 'remote' };
  camera.saveCameraConfig(draft);
  assert.deepEqual(camera.getCameraConfig(), draft);
  assert.deepEqual(camera.buildServerCameraConfig(draft), oldSettings);
  camera.saveCameraConfig({ ...draft, studioPrinterKey: '' });
  assert.deepEqual(camera.getCameraConfig(), oldSettings);

  const extended = { ...oldSettings, futureCameraSetting: { enabled: true } };
  storage.set('bambu_camera_settings', JSON.stringify(extended));
  camera.saveCameraConfig({ studioPrinterKey: 'remote' }, { studioBindingOnly: true });
  assert.deepEqual(JSON.parse(storage.get('bambu_camera_settings')), { ...extended, studioPrinterKey: 'remote' });
});

test('camera start uses the credential-free Studio route only for the supported saved printer', async () => {
  const config = { ...oldSettings, studioPrinterKey: 'remote' };
  const source = camera.buildPrinterCameraSource(runtime, config, printers[0]);
  assert.equal(startup.buildInitialCameraState(source).shouldStart, true);
  assert.equal('accessCode' in source || 'ip' in source, false);
  let payload;
  let stopped;
  const operation = { operationId: 'test-operation', key: source.key };
  const ipc = { async start(value) { payload = value; return studioResult; }, async stop(value) { stopped = value; } };
  const result = await startup.startCameraOperation(ipc, operation, camera.buildCameraStartPayload(runtime, source));
  assert.deepEqual(payload, { serialNumber: 'remote', source: 'bambu-studio', operationId: 'test-operation' });
  await startup.stopCameraOperation(ipc, operation);
  assert.deepEqual(stopped, { serialNumber: 'REMOTE', operationId: 'test-operation' });
  assert.equal(startup.cameraStartResultState(result, source).imageState.status, 'loading');
  assert.equal(startup.cameraStartResultState({ ...result, mode: 'rtsps-mjpeg' }, source).stream.success, false);
  assert.equal(startup.cameraStartResultState({ success: true, mode: 'studio-mjpeg' }, source).stream.success, false);
  assert.equal(startup.cameraStartResultState({ ...result, requestHeaders: {} }, source).stream.success, false);
  assert.equal(startup.cameraStartResultState({ ...result, url: 'https://example.invalid/studio-camera/REMOTE?v=1' }, source).stream.success, false);
  assert.deepEqual(camera.buildCameraStartPayload({ kind: 'web' }, source), { serialNumber: 'remote' });
  assert.equal(camera.buildPrinterCameraSource({ ...runtime, capabilities: { studioCamera: false } }, config, printers[0]).source, undefined);
  assert.equal(camera.buildPrinterCameraSource(runtime, config, printers[0], { preview: true }).source, undefined);
});

test('normal desktop detection only enables Studio with the Windows Electron bridge', () => {
  const window = { bambuApi: { isElectron: true, camera: { start() {} } } };
  const windows = { window, navigator: { userAgentData: { platform: 'Windows' } } };
  assert.equal(camera.hasStudioCameraSupport({ kind: 'electron' }, windows), true);
  assert.equal(camera.hasStudioCameraSupport({ kind: 'electron' }, { window, navigator: { platform: 'Linux x86_64' } }), false);
  assert.equal(camera.hasStudioCameraSupport({ kind: 'electron' }, { ...windows, window: {} }), false);
  assert.equal(camera.hasStudioCameraSupport({ ...runtime, kind: 'web' }, windows), false);
});

const boundStartupPrinter = { dev_id: 'bound', name: '工位（工作室）', displayName: '工位（工作室）', baseName: '工位', accountIds: ['account'] };
const flushStartup = () => new Promise(setImmediate);

test('startup waits for the bound inventory, survives effect replay, then applies and opens only once', async () => {
  let reads = 0;
  let resolveName;
  const name = new Promise((resolve) => { resolveName = resolve; });
  const selection = startup.createStudioStartupSelection(() => { reads += 1; return name; });
  const applied = [];
  const apply = (...args) => applied.push(args);

  selection.run([], apply);
  selection.run([{ dev_id: 'local', name: '工位' }], apply);
  await flushStartup();
  assert.equal(reads, 0);

  const leaveFirstEffect = selection.run([boundStartupPrinter], apply);
  leaveFirstEffect();
  const leaveSecondEffect = selection.run([boundStartupPrinter], apply);
  leaveSecondEffect();
  selection.run([boundStartupPrinter, { ...boundStartupPrinter }, { dev_id: 'local', name: '工位' }], apply);
  resolveName('工位');
  await flushStartup();
  assert.equal(reads, 1);
  assert.deepEqual(applied, [['bound', { openWorkspace: true }]]);
  selection.run([boundStartupPrinter], apply);
  await flushStartup();
  assert.equal(applied.length, 1);
});

test('invalid, absent, model-only and ambiguous startup names never bind a device', async () => {
  const other = { dev_id: 'different', name: '工位（家里）', baseName: '工位', model: 'H2D', accountIds: ['second'] };
  for (const name of [undefined, null, 123, '', '工位\n', '工\u202e位', 'x'.repeat(97), '工', 'h2d', 'H2D', '工位']) {
    let reads = 0;
    const selection = startup.createStudioStartupSelection(() => { reads += 1; return name; });
    const applied = [];
    selection.run([boundStartupPrinter, other], (...args) => applied.push(args));
    await flushStartup();
    selection.run([boundStartupPrinter], (...args) => applied.push(args));
    await flushStartup();
    assert.equal(reads, 1);
    assert.deepEqual(applied, [], `unexpected match for ${JSON.stringify(name)}`);
  }
});

test('a pending startup intent yields to manual binding changes and does not steal a manually selected page', async () => {
  const results = [];
  const apply = (...args) => results.push(args);
  const skipped = startup.createStudioStartupSelection(() => '工位');
  skipped.run([boundStartupPrinter], apply);
  skipped.bindingChanged();
  await flushStartup();
  assert.deepEqual(results, []);

  const background = startup.createStudioStartupSelection(() => '工位（工作室）');
  background.run([boundStartupPrinter], apply);
  background.workspaceChanged();
  await flushStartup();
  assert.deepEqual(results, [['bound', { openWorkspace: false }]]);
});

test('the startup reveal scrolls only the wall, once, and yields to intervening scrolling', () => {
  const grid = new EventTarget();
  const target = { getAttribute: () => 'fourth', getBoundingClientRect: () => ({ top: 620 - grid.scrollTop, bottom: 820 - grid.scrollTop, height: 200 }) };
  const scrolled = [];
  Object.assign(grid, {
    scrollTop: 0,
    clientTop: 0,
    clientHeight: 280,
    querySelectorAll: () => [target],
    getBoundingClientRect: () => ({ top: 100 }),
    scrollTo(options) { scrolled.push(options); this.scrollTop = options.top; },
  });
  let frame;
  let completed = 0;
  const schedule = () => startup.scheduleCameraWallReveal(grid, 'fourth', {
    requestFrame(run) { frame = run; return 1; },
    cancelFrame() { frame = undefined; },
    onDone() { completed += 1; },
  });

  schedule();
  frame();
  assert.deepEqual(scrolled, [{ top: 440, behavior: 'instant' }]);
  assert.equal(completed, 1);

  schedule();
  frame();
  assert.equal(scrolled.length, 1, 'an already visible card needs no scroll');

  grid.scrollTop = 0;
  schedule();
  grid.scrollTop = 12;
  frame();
  assert.equal(grid.scrollTop, 12, 'a manual scroll before the frame wins');
  assert.equal(scrolled.length, 1);

  const cancel = schedule();
  cancel();
  assert.equal(frame, undefined, 'leaving the wall cancels the animation frame');
  assert.equal(completed, 3);
});

test('binding, rebinding and unbinding retire only the affected sources and immediately suppress their old media', () => {
  const sources = (studioPrinterKey, devices = printers) => devices.map((printer) => camera.buildPrinterCameraSource(runtime, { ...oldSettings, studioPrinterKey }, printer));
  const lifecycle = startup.createCameraWorkspaceLifecycle();
  lifecycle.activate();
  lifecycle.updateSources(sources(''));
  const { operation: a2 } = lifecycle.beginSource('a2');
  const [remote, stableA2, custom] = sources('remote');
  assert.deepEqual(lifecycle.updateSources([remote, stableA2, custom]).changed.map(({ key }) => key), ['remote']);
  const { operation: oldStudio } = lifecycle.beginSource('remote');
  const remoteWithLanChange = { ...printers[0], ip: '192.0.2.91', accessCode: 'added-later', name: 'Renamed' };
  assert.deepEqual(lifecycle.updateSources(sources('remote', [remoteWithLanChange, ...printers.slice(1)])).changed, []);

  const previousCustom = startup.buildInitialCameraState(sources('')[0]);
  const newlyBound = startup.getCurrentCameraState(remote, previousCustom.stream, { status: 'ready' });
  assert.equal(newlyBound.stream.success, false);
  assert.equal(newlyBound.imageState.status, 'loading');
  const previousStudio = startup.cameraStartResultState(studioResult, remote);
  const [unbound, , newStudio] = sources('custom');
  const switchSources = lifecycle.updateSources(sources('custom'));
  assert.deepEqual(switchSources.changed.map(({ key }) => key), ['remote', 'custom']);
  assert.deepEqual(switchSources.retired, [oldStudio]);
  assert.equal(lifecycle.isCurrent(oldStudio), false);
  assert.equal(lifecycle.isCurrent(a2), true);
  const restored = startup.getCurrentCameraState(unbound, previousStudio.stream, { status: 'ready' });
  assert.equal(restored.stream.url, '/previous-custom');
  assert.equal(restored.imageState.status, 'loading');
  assert.equal(startup.getCurrentCameraState(newStudio, previousCustom.stream, { status: 'ready' }).stream.success, false);
  assert.deepEqual(lifecycle.updateSources(sources('')).changed.map(({ key }) => key), ['custom']);
  assert.equal(lifecycle.isCurrent(a2), true);
});

test('Studio wall and zoom consume managed frames, and only a fresh observed frame opens zoom', async () => {
  for (const purpose of ['wall', 'zoom']) {
    const args = { key: 'remote', stream: studioResult, purpose };
    const ready = buildCameraZoomState({ ...args, imageState: { status: 'ready' } });
    assert.equal(ready.isMjpegStream, true);
    assert.equal(ready.canZoom, true);
    assert.equal(ready.imageUrl, studioResult.url);
    assert.deepEqual(ready.studioRequest.requestHeaders, studioResult.requestHeaders);
    assert.equal(ready.studioRequest.initialTimeoutMs, 75_000);
    assert.equal(buildCameraZoomState({ ...args, imageState: { status: 'stale' } }).canZoom, purpose === 'zoom');
    assert.equal(buildCameraZoomState({ ...args, imageState: { status: 'loading' } }).canZoom, purpose === 'zoom');
  }
  assert.equal(frames.usesCameraStartupTimeout(studioResult), false);
  const multipart = '--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n';
  const response = new Response(new Blob([multipart, Uint8Array.of(255, 216, 255, 217)]), {
    headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' },
  });
  let receipts = 0;
  await assert.rejects(frames.consumeManagedMjpegFrames(response, {
    signal: new AbortController().signal,
    async receive(blob) {
      assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [255, 216, 255, 217]);
      return true;
    },
    renewDeadline() { receipts += 1; },
  }), /stream ended/);
  assert.equal(receipts, 1);
  assert.match(frames.buildCameraPollErrorState({}, { name: 'TimeoutError' }, { studio: true }).message, /Go Live/);
  assert.match(frames.buildCameraPollErrorState({}, { code: 'STUDIO_NO_FRAMES' }, { studio: true }).message, /Go Live/);
  assert.doesNotMatch(frames.buildCameraPollErrorState({}, { code: 'STUDIO_PORT_IN_USE' }, { studio: true }).message, /Go Live/);
  const stale = frames.buildCameraPollErrorState({ lastFrameAt: 123 }, new Error('EOF'), { studio: true });
  assert.equal(stale.status, 'stale');
  assert.match(stale.message, /Studio.*中断/);
  assert.doesNotMatch(stale.message, /Go Live|局域网|访问码/);
});

test('real settings hide the Studio choice when unsupported and real wall/zoom identify the source', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null } });
  const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
  try {
    const { default: Settings } = await server.ssrLoadModule('/src/components/monitor/SettingsSheet.jsx');
    const { default: Wall } = await server.ssrLoadModule('/src/components/monitor/CameraWorkspace.jsx');
    const { default: Zoom } = await server.ssrLoadModule('/src/components/monitor/CameraZoom.jsx');
    const baseline = { cameraConfig: { ...oldSettings, studioPrinterKey: 'remote' }, notificationConfig: { targets: [] } };
    const settings = render(Settings, { printers, baseline, studioCameraSupported: true });
    assert.match(settings, /<select(?![^>]*multiple)[^>]*>[\s\S]*?<option value="">关闭<\/option>/);
    assert.match(settings, /<option value="remote" selected="">Remote printer<\/option>/);
    assert.match(settings, /一次仅选一台/);
    assert.doesNotMatch(render(Settings, { printers, baseline }), /Studio 当前直播/);

    const source = camera.buildPrinterCameraSource(runtime, baseline.cameraConfig, printers[0]);
    const pending = startup.buildInitialCameraState(source);
    const loading = render(Wall, { printers, streams: { remote: pending.stream }, imageStates: { remote: pending.imageState } });
    const selected = loading.match(/<section[^>]*data-camera-card="remote"[\s\S]*?<\/section>/)[0];
    assert.match(selected, /Studio 当前直播/);
    assert.doesNotMatch(selected, /本地 IP|访问码|6000|<canvas/);
    const failed = startup.cameraStartResultState({ success: false, error: '缺少打印机 IP 或访问码' }, source);
    assert.doesNotMatch(render(Wall, { printers: [printers[0]], streams: { remote: failed.stream }, imageStates: { remote: failed.imageState } }), /访问码|本地 IP/);
    const stream = startup.cameraStartResultState(studioResult, source).stream;
    const zoom = render(Zoom, { zoomState: buildCameraZoomState({ key: 'remote', printer: printers[0], stream }), imageKey: 'remote' });
    assert.match(zoom, /Studio 当前直播/);
    assert.match(zoom, /等待 Studio 直播首帧/);
    assert.match(zoom, /<canvas/);
    assert.doesNotMatch(zoom, /data-state="ready"/);
  } finally {
    await server.close();
  }
});
