// Background-only acceptance: real renderer, preload and window options, fake devices.
// Never load saved credentials, show a window, focus the desktop or send mouse input.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { hitTest } = require('./desktop-qa-hit-test.cjs');
const { getMainWindowOptions, clampWindowSize } = require('../electron/window-bounds.cjs');

if (!process.argv.includes('--background') || !process.env.BAMBUMONITOR_QA_URL) {
  console.error('Run npm run test:desktop. This harness only supports hidden background windows.');
  app.exit(1);
} else {
  const output = process.env.BAMBUMONITOR_QA_OUTPUT || path.resolve(__dirname, '../output/qa');
  fs.mkdirSync(output, { recursive: true });
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'bambumonitor-background-qa-')));
  const report = { backgroundOnly: true, nativeHitTests: [], layouts: [], errors: [] };
  let window;
  let topRequests = 0;
  const evaluate = (code) => window.webContents.executeJavaScript(code);
  const waitFor = (expression) => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const check = () => {
      if (${expression}) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Renderer condition timed out: ' + ${JSON.stringify(expression)}));
      setTimeout(check, 20);
    }; check();
  })`);

  async function cameraControl(query = {}) {
    const url = new URL('/__qa/camera-control', process.env.BAMBUMONITOR_QA_URL);
    url.search = new URLSearchParams(query);
    const response = await fetch(url);
    assert.equal(response.ok, true);
    return response.json();
  }

  async function waitForCameraTraffic(predicate, description, timeout = 4000) {
    const end = Date.now() + timeout;
    do {
      const counters = await cameraControl();
      if (predicate(counters)) return counters;
      await delay(25);
    } while (Date.now() < end);
    assert.fail(description);
  }

  async function cameraEnter(selector) {
    const focused = await evaluate(`window.bambuQaFocusCameraKey(${JSON.stringify(selector)})`);
    assert.equal(focused, true, `keyboard target must take renderer focus: ${selector}`);
    const event = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
    await waitFor('window.bambuQaCameraKey !== null');
    return evaluate('window.bambuQaCameraKey');
  }

  async function checkCameraRecovery() {
    const state = (value) => `document.querySelector('.camera-card [data-state="${value}"]')`;
    await evaluate('window.bambuQaShowCamera()');
    await waitFor(state('error'));
    await cameraControl({ mode: 'ready', frame: 'first' });
    await waitFor(state('ready'));
    await evaluate(`window.bambuQaCanvas = document.querySelector('.camera-card canvas');
      window.bambuQaPixels = window.bambuQaCanvas.toDataURL();`);
    const retainedFrame = `document.querySelector('.camera-card canvas') === window.bambuQaCanvas
      && window.bambuQaCanvas.toDataURL() === window.bambuQaPixels`;
    await cameraControl({ mode: 'error' });
    await waitFor(state('stale'));
    assert.equal(await evaluate(retainedFrame), true, 'a camera error must retain the last painted frame and canvas');

    await cameraControl({ mode: 'hold' });
    const before = await waitForCameraTraffic((counts) => counts.pending === 1, 'a real camera fetch must be in flight');
    window.webContents.debugger.attach('1.3');
    try {
      await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.equal(await evaluate(`document.querySelector('.camera-card').getAttribute('role')`), 'button', 'stale card can open zoom');
      const retryKey = await cameraEnter('[aria-label="重试 QA camera 摄像头"]');
      assert.deepEqual(retryKey, { trusted: true, key: 'Enter', cancelled: false });
      const requested = await waitForCameraTraffic(
        (counts) => counts.requests > before.requests && counts.aborted > before.aborted && counts.pending === 1,
        'keyboard retry must cancel the held HTTP request and issue a replacement before the normal timeout', 1800,
      );
      assert.deepEqual(await evaluate('window.bambuQaCameraStats'), { parentRestarts: 0, zooms: 0 }, 'mounted media retries without parent restart or card zoom');
      assert.equal(await evaluate(`Boolean(${state('stale')}) && ${retainedFrame}`), true, 'the stale frame remains painted while the replacement request is held');

      await cameraControl({ mode: 'ready', frame: 'second' });
      await waitFor(state('ready'));
      assert.equal(await evaluate(`document.querySelector('.camera-card canvas') === window.bambuQaCanvas
        && window.bambuQaCanvas.toDataURL() !== window.bambuQaPixels`), true, 'the mounted canvas paints the replacement frame');
      const cardKey = await cameraEnter('.camera-card[role="button"]');
      assert.deepEqual(cardKey, { trusted: true, key: 'Enter', cancelled: true });
      assert.deepEqual(await evaluate('window.bambuQaCameraStats'), { parentRestarts: 0, zooms: 1 }, 'Enter directed at the card still opens zoom');
      return { states: ['error', 'ready', 'stale', 'ready'], retainedCanvas: true, retainedPixelsDuringRetry: true,
        requestCounts: { before, requested }, keyboardRetry: 'passed', keyboardCardZoom: 'passed' };
    } finally {
      window.webContents.debugger.detach();
    }
  }

  // Host boundary only: the actual preload sends IPC, but these handlers cannot
  // connect to printers, enable topmost windows or access the installed profile.
  ipcMain.handle('camera-stop-all', () => ({ success: true }));
  ipcMain.handle('mqtt-disconnect-all', () => ({ success: true }));
  ipcMain.handle('startup-get', () => ({ success: true, enabled: false }));
  const inventory = {
    accounts: [{ accountId: 'qa', label: 'QA', accountMasked: 'QA' }],
    accountStates: [{ accountId: 'qa', status: 'connected' }],
    devices: [{ dev_id: 'QA_A2L_02', name: 'A2L02', model: 'A2L', online: true, hasLocalAddress: true, accountIds: ['qa'] }],
  };
  let statusConnections = 0;
  ipcMain.handle('accounts-list', () => ({ success: true, snapshot: inventory }));
  ipcMain.handle('accounts-refresh', () => {
    window.webContents.send('accounts-changed', inventory);
    return { success: true, snapshot: inventory };
  });
  ipcMain.handle('mqtt-connect', (_event, payload) => {
    assert.equal(payload.serialNumber, 'QA_A2L_02');
    assert.ok(!payload.ip && !payload.accessCode && !payload.authToken && !payload.username, 'managed retries must let the main process select the saved source');
    statusConnections += 1;
    if (statusConnections === 2) {
      window.webContents.send('mqtt-data', { serialNumber: 'QA_A2L_02', payload: { print: { gcode_state: 'RUNNING', mc_percent: 35 } } });
    }
    return { success: true, mode: 'local', serialNumber: 'QA_A2L_02' };
  });
  ipcMain.on('toggle-always-on-top', () => { topRequests += 1; });
  ipcMain.on('set-window-opacity', () => {});
  ipcMain.on('resize-me', (_event, bounds) => {
    const size = clampWindowSize(bounds, { width: 3840, height: 2160 });
    window.setMinimumSize(size.minWidth, size.minHeight);
    window.setContentSize(size.width, size.height);
  });

  app.whenReady().then(async () => {
    window = new BrowserWindow({
      ...getMainWindowOptions({ width: 300, height: 92, x: 0, y: 0 }),
      show: false, skipTaskbar: true, focusable: false,
      webPreferences: {
        preload: path.join(__dirname, '../electron/preload.cjs'),
        contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      },
    });
    window.webContents.on('console-message', (event) => {
      if (event.level === 'error') report.errors.push(event.message);
    });
    await window.loadURL(process.env.BAMBUMONITOR_QA_URL);
    await waitFor('document.querySelectorAll(".mini-device").length === 1');
    report.initialRegions = await evaluate(`Array.from(document.querySelectorAll('.monitor-content, .monitor-legacy-surface, .mini-monitor, .mini-device-strip, .mini-primary strong, .mini-progress, .mini-progress span, .mini-actions button')).map(node => ({ selector: node.className || node.tagName, region: getComputedStyle(node).webkitAppRegion }))`);
    const collectPoints = `['.mini-primary strong', '.mini-status', '.mini-progress', '.mini-actions button'].map(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return {name: selector, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
    }).concat([{name: 'empty surface', x: 40, y: 12}])`;
    const points = await evaluate(collectPoints);
    report.nativeHitTests = await hitTest(window, points);
    fs.writeFileSync(path.join(output, 'background-acceptance.json'), JSON.stringify(report, null, 2));
    if (process.env.BAMBUMONITOR_QA_ASSERT === '1') {
      for (const result of report.nativeHitTests) {
        assert.equal(result.hit, result.name === '.mini-actions button' ? 1 : 2, `${result.name} native hit target`);
      }
    }
    for (const [width, expectedDevices] of [[300, 1], [500, 2], [700, 3], [1280, 6]]) {
      window.setContentSize(width, 92);
      await waitFor(`document.querySelectorAll('.mini-device').length === ${expectedDevices}`);
      const layout = await evaluate(`({width: innerWidth, devices: document.querySelectorAll('.mini-device').length, overflow: document.documentElement.scrollWidth > innerWidth})`);
      assert.equal(layout.overflow, false);
      report.layouts.push(layout);
    }
    window.webContents.send('lock-status-changed', true);
    await waitFor(`document.querySelector('.monitor-shell.is-locked')`);
    report.lockedHitTests = await hitTest(window, await evaluate(collectPoints));
    for (const result of report.lockedHitTests) assert.equal(result.hit, 1, 'locked surfaces must not initiate native dragging');
    window.webContents.send('lock-status-changed', false);
    await waitFor(`document.querySelector('.monitor-shell:not(.is-locked)')`);
    report.workload = await evaluate(`(async () => {
      const start = performance.now();
      const sampleStart = window.bambuQaSamples.length;
      for (let index = 0; index < 60; index += 1) {
        window.bambuQaUpdate(index);
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      const samples = window.bambuQaSamples.slice(sampleStart).map(sample => sample.actualDuration).sort((a, b) => a - b);
      return { devices: 30, updates: 60, elapsedMs: performance.now() - start, commits: samples.length,
        p95RenderMs: samples[Math.floor(samples.length * .95)] || 0, maxRenderMs: samples.at(-1) || 0 };
    })()`);
    await evaluate(`document.querySelector('.mini-actions button').click()`);
    await waitFor(`document.querySelector('.mini-actions button').getAttribute('aria-pressed') === 'false'`);
    assert.ok(topRequests >= 2, 'pin click must reach the actual preload IPC boundary');
    await evaluate(`document.querySelector('[aria-label="返回完整模式"]').click()`);
    await waitFor(`document.querySelector('.monitor-shell--full')`);
    report.controls = { pin: 'passed', returnFull: 'passed' };
    report.samples = await evaluate('window.bambuQaSamples');
    report.scaleFactor = await evaluate('devicePixelRatio');
    report.cameraRecovery = await checkCameraRecovery();
    // Load the production entry point with the same hidden window, real preload
    // and synthetic account. Exercise both ways an inventory refresh reaches React.
    await window.loadURL(new URL('/', process.env.BAMBUMONITOR_QA_URL).href);
    const card = "document.querySelector('[data-printer-card]')";
    await waitFor(`${card}?.textContent.includes('A2L02')`);
    await waitFor(`${card}?.textContent.includes('等待设备上报任务状态')`);
    const sendPrint = (print) => window.webContents.send('mqtt-data', {
      serialNumber: 'QA_A2L_02', payload: { print },
    });
    sendPrint({ command: 'push_status', gcode_state: 'RUNNING', mc_percent: 34 });
    await waitFor(`${card}?.dataset.status === 'printing' && ${card}?.textContent.includes('34%')`);
    inventory.devices[0].printStatus = 'IDLE';
    inventory.devices[0].name = 'A2L02 QA';
    window.webContents.send('accounts-changed', inventory);
    await waitFor(`${card}?.textContent.includes('A2L02 QA')`);
    assert.equal(await evaluate(`${card}.dataset.status`), 'printing', 'account event must retain RUNNING');
    inventory.devices[0].name = 'A2L02 refreshed';
    await evaluate(`document.querySelector('[aria-label="同步设备"]').click()`);
    await waitFor(`${card}?.textContent.includes('A2L02 refreshed') && ${card}?.textContent.includes('34%')`);
    sendPrint({ command: 'push_status', nozzle_temper: 221 });
    await waitFor(`${card}?.textContent.includes('221°')`);
    assert.equal(await evaluate(`${card}.dataset.status`), 'printing');
    assert.equal(await evaluate(`${card}.textContent.includes('A2L02 refreshed')`), true);
    assert.equal(statusConnections, 1, 'refresh with an active subscription must reuse the connection');
    window.webContents.send('accounts-changed', { ...inventory, reconnectSerials: ['QA_A2L_02'] });
    await waitFor(`${card}?.textContent.includes('35%') && ${card}?.dataset.status === 'printing'`);
    assert.equal(statusConnections, 2, 'a changed connection source must start one new subscription');
    window.webContents.send('mqtt-disconnected', { serialNumber: 'QA_A2L_02' });
    const retry = "Array.from(document.querySelectorAll('[data-printer-card] button')).find(button => button.textContent.trim() === '重连')";
    await waitFor(retry);
    await evaluate(`(${retry}).click()`);
    await waitFor(`${card}?.dataset.connection === 'online'`);
    assert.equal(statusConnections, 3);
    report.printStatusRecovery = { runningWithoutFilename: true, survivedInventoryRefresh: true, survivedTemperatureDelta: true, reconnectedChangedSource: true, manualRetry: true };
    assert.equal(window.isVisible(), false, 'QA window must never become visible');
    assert.equal(window.isFocused(), false, 'QA window must never take focus');
    // The local camera deliberately returns HTTP 503 during fault injection.
    assert.deepEqual(report.errors.filter(message => !/Failed to load resource:.*503/.test(message)), [], 'the real renderer must not report unexpected errors');
    report.windowStayedHidden = true;
    fs.writeFileSync(path.join(output, 'background-acceptance.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, samples: undefined }, null, 2));
    window.destroy();
    app.exit(0);
  }).catch((error) => {
    report.failure = error.stack;
    void (async () => {
      if (window && !window.isDestroyed()) {
        report.rendererAtFailure = await evaluate(`({url: location.href, readyState: document.readyState, width: innerWidth, devices: document.querySelectorAll('.mini-device').length, html: document.querySelector('#root')?.innerHTML.slice(0, 1500)})`).catch(() => null);
      }
      fs.writeFileSync(path.join(output, 'background-acceptance.json'), JSON.stringify(report, null, 2));
      console.error(error.stack);
      console.error(JSON.stringify(report.rendererAtFailure));
      if (window && !window.isDestroyed()) window.destroy();
      app.exit(1);
    })();
  });
}
