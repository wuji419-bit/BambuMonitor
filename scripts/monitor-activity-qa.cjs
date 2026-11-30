// Hidden Windows and Web acceptance of the actual App entry point. All data is synthetic.
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');
const { getMainWindowOptions } = require('../electron/window-bounds.cjs');
const { hitTest } = require('./desktop-qa-hit-test.cjs');

const url = process.env.BAMBUMONITOR_QA_URL;
const output = process.env.BAMBUMONITOR_QA_OUTPUT;
const phase = process.env.BAMBUMONITOR_QA_PHASE;
const dpi = Number(process.env.BAMBUMONITOR_QA_DPI);
const preview = process.env.BAMBUMONITOR_QA_PREVIEW === '1';
const shortNames = preview || process.env.BAMBUMONITOR_QA_SHORT_NAMES === '1';
const dataOnly = process.env.BAMBUMONITOR_QA_DATA_ONLY === '1';
if (!process.argv.includes('--background') || !output || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url || '')) {
  console.error('Run node scripts/run-desktop-qa.mjs --activity for an isolated hidden window.');
  app.exit(1);
} else {
  app.setPath('userData', mkdtempSync(join(tmpdir(), 'bambumonitor-activity-profile-')));
  run().then((code) => app.exit(code), (error) => { console.error(error.stack); app.exit(1); });
}

const H2D = 'H2D';
const OFFLINE = 'P1SC';
const UNKNOWN = 'A1mini';
const RUNNING = shortNames ? 'A2L02' : '北区增材制造超长识别名称 A2L02';
const FINISHED = shortNames ? 'A2L01' : '北区增材制造超长识别名称 A2L01';
const DUPLICATE = '同名设备';
const inventory = {
  accounts: [{ accountId: 'QA', label: 'QA', accountMasked: 'QA' }],
  accountStates: [{ accountId: 'QA', status: 'connected' }],
  devices: [H2D, RUNNING, OFFLINE, FINISHED, UNKNOWN].map((name, index) => ({
    dev_id: `QA_${index}`, name, model: ['H2D', 'A2L', 'P1S', 'A2L', 'A1 mini'][index],
    online: true, hasLocalAddress: true, accountIds: ['QA'],
  })),
};

const report = { phase, dpi, dataOnly, shortNames, version: require('../package.json').version, bundle: process.env.BAMBUMONITOR_QA_BUNDLE, platform: process.platform, backgroundOnly: true, simulatedFixtures: true, checks: [], screenshots: [], readings: {}, rendererErrors: [] };
const windows = [];
const connects = [];
const pinRequests = [];
const cameraStarts = [];
const windowOutputs = [];
const fullCards = '[data-printer-card]';
const compactCards = '.compact-row';
const miniCards = '.mini-device';

function evaluate(window, code) {
  return window.webContents.executeJavaScript(code);
}

async function waitFor(window, expression, timeout = 4000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await evaluate(window, expression);
    if (value) return value;
    await delay(35);
  } while (Date.now() < deadline);
  throw new Error(`Renderer condition timed out: ${expression}`);
}

async function settle(window, ms = 140) {
  // Hidden rendering can suspend RAF until capturePage requests a compositor frame.
  await evaluate(window, 'new Promise(resolve => { setTimeout(resolve, 100); requestAnimationFrame(() => requestAnimationFrame(resolve)); })');
  await delay(ms);
}

function setSize(window, width, height) {
  window.setContentSize(width, height);
  return waitFor(window, `Math.abs(innerWidth - ${width}) <= 1 && Math.abs(innerHeight - ${height}) <= 1`);
}

async function openWindow(kind, width, height) {
  const window = new BrowserWindow({
    ...getMainWindowOptions({ x: 0, y: 0, width, height }),
    show: false, skipTaskbar: true, focusable: false,
    webPreferences: {
      ...(kind === 'desktop' ? { preload: join(__dirname, '../electron/preload.cjs') } : { partition: 'activity-web' }),
      nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
    },
  });
  windows.push(window);
  const expected = new URL(url);
  window.webContents.session.setPermissionRequestHandler((_sender, _permission, done) => done(false));
  window.webContents.session.webRequest.onBeforeRequest((request, done) => {
    const { origin, protocol } = new URL(request.url);
    done({ cancel: origin !== expected.origin && origin !== `ws://${expected.host}` && !['data:', 'blob:'].includes(protocol) });
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== expected.origin) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') report.rendererErrors.push({ kind, message: event.message });
  });
  window.webContents.on('render-process-gone', (_event, detail) => {
    report.rendererErrors.push({ kind, ...detail });
    console.error(`${kind} renderer stopped: ${detail.reason} (${detail.exitCode})`);
  });
  console.log(`Loading the hidden ${kind} production entry`);
  const timeout = new AbortController();
  try {
    await Promise.race([
      window.loadURL(url),
      delay(12000, undefined, { signal: timeout.signal }).then(() => { throw new Error(`Hidden ${kind} navigation timed out`); }),
    ]);
  } finally {
    timeout.abort();
  }
  try {
    await waitFor(window, 'document.querySelector(".monitor-shell")?.className && Boolean(window.qaEvents)', 8000);
  } catch (error) {
    report.readings[`${kind}Startup`] = await evaluate(window, `({ ready: document.readyState, probe: Boolean(window.qaEvents), root: document.querySelector('#root')?.innerText.slice(0, 350), scripts: Array.from(document.scripts, script => script.getAttribute('src')) })`);
    throw error;
  }
  window.webContents.setAudioMuted(true);
  window.webContents.debugger.attach('1.3');
  await command(window, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  return window;
}

function command(window, name, options) {
  return window.webContents.debugger.sendCommand(name, options);
}

async function key(window, name) {
  const virtual = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40 }[name];
  const event = { key: name, code: name, windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual };
  await command(window, 'Input.dispatchKeyEvent', name === 'Enter'
    ? { ...event, type: 'keyDown', text: '\r', unmodifiedText: '\r' }
    : { ...event, type: 'rawKeyDown' });
  await command(window, 'Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
}

function button(pattern, scope = 'document') {
  return `qaFindButton(${JSON.stringify(pattern)}, ${scope})`;
}

async function activate(window, expression) {
  await waitFor(window, `Boolean(${expression})`);
  assert.equal(await evaluate(window, `(${expression}).focus(); document.activeElement === (${expression})`), true);
  await key(window, 'Enter');
}

function device(selector, name) {
  return `qaDevice(${JSON.stringify(selector)}, ${JSON.stringify(name)})`;
}

function read(window, name, selector = fullCards) {
  return evaluate(window, `qaRead(${JSON.stringify(selector)}, ${JSON.stringify(name)})`);
}

function body(window) {
  return evaluate(window, 'document.querySelector(".monitor-content").innerText');
}

function forecast(window) {
  return evaluate(window, `document.querySelector('[aria-label="完工估时"]')?.innerText || ''`);
}

function activityGeometry(window, name) {
  return evaluate(window, `qaActivityGeometry(${JSON.stringify(fullCards)}, ${JSON.stringify(name)})`);
}

function rgb(color) {
  return color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number) || [];
}

function graphite(color) {
  const channels = rgb(color);
  return channels.length === 3 && Math.max(...channels) <= 58 && Math.max(...channels) - Math.min(...channels) <= 14;
}

function mint(color) {
  const [red, green, blue] = rgb(color);
  return green >= 115 && green - red > 20 && green - blue > 7;
}

function warmOrange(color) {
  const [red, green, blue] = rgb(color);
  return red >= 205 && green >= 95 && red - green >= 20 && green - blue >= 16;
}

function assertRail(rail, percent) {
  assert.ok(rail, 'measured activity needs an exposed segmented rail');
  assert.deepEqual([rail.min, rail.max, rail.now], ['0', '100', String(percent)]);
  assert.match(rail.label, /H2D.*进度/);
  assert.ok(rail.width > 100 && rail.height >= 22, `full ruler must have upright ticks, got ${rail.width}×${rail.height}`);
  assert.ok(rail.masks.some((mask) => /repeating-linear-gradient/.test(mask)), 'computed ruler must have repeated gaps');
  assert.deepEqual(rail.scale?.map(({ copy }) => copy), ['0', '20', '40', '60', '80', '100%']);
  for (const [index, mark] of rail.scale.entries()) {
    const anchor = index === 0 ? mark.left : index === 5 ? mark.right : mark.left + mark.width / 2;
    assert.ok(mark.height > 0 && Math.abs(anchor - (rail.left + rail.width * index / 5)) <= 3, `${mark.copy} misplaced at ${anchor}`);
  }
  const clip = rail.fillClip?.match(/^inset\(0(?:px)?\s+([\d.]+)%/);
  assert.equal(Number(clip?.[1]), 100 - percent, 'painted rail fill must stop at the reported percent');
}

function assertWithin(sample, { singleRow = false, vertical = false } = {}) {
  assert.ok(sample.pageOverflow <= 1 && sample.contentOverflow <= 1, `horizontal overflow: ${JSON.stringify(sample)}`);
  for (const item of sample.items) {
    assert.ok(item.width > 0 && item.height > 0 && item.left >= sample.root.left - 1 && item.right <= sample.root.right + 1,
      `${item.name} left or right of container: ${JSON.stringify(item)}`);
    assert.ok(item.overflowX <= 1, `${item.name} has ${item.overflowX}px internal horizontal overflow`);
    if (vertical) assert.ok(item.top >= sample.root.top - 1 && item.bottom <= sample.root.bottom + 1 && item.overflowY <= 1,
      `${item.name} clipped vertically: ${JSON.stringify(item)}`);
    if (singleRow) assert.ok(Math.abs(item.top - sample.items[0].top) <= 1, `${item.name} wrapped to another row`);
  }
}

function panorama(window, root, items) {
  return evaluate(window, `qaPanorama(${JSON.stringify(root)}, ${JSON.stringify(items)})`);
}

function paintedRail(image, rail, [viewportWidth, viewportHeight], percent) {
  // PNG dimensions report physical pixels even when NativeImage's logical size differs.
  const png = image.toPNG();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const pixels = image.toBitmap();
  assert.equal(pixels.length, width * height * 4);
  const xScale = width / viewportWidth;
  const yScale = height / viewportHeight;
  const left = Math.ceil(rail.left * xScale);
  const right = Math.floor(rail.right * xScale);
  const top = Math.ceil(rail.top * yScale);
  const bottom = Math.floor(rail.bottom * yScale);
  assert.ok(left >= 0 && right <= width && top >= 0 && bottom <= height && right > left && bottom > top,
    'the full ruler must be in the captured image');
  const runCount = (fraction) => {
    const y = Math.floor(top + (bottom - top) * fraction);
    let ticks = 0;
    let previous = false;
    for (let x = left; x < right; x += 1) {
      const offset = (y * width + x) * 4;
      const visible = pixels[offset + 2] >= 48;
      if (visible && !previous) ticks += 1;
      previous = visible;
    }
    return ticks;
  };
  let rightmost = -1;
  for (let y = Math.ceil(top + (bottom - top) * 0.78); y <= top + (bottom - top) * 0.92; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = (y * width + x) * 4;
      const blue = pixels[offset];
      const green = pixels[offset + 1];
      const red = pixels[offset + 2];
      // Exclude the pale position marker and measure only the burnt-orange fill.
      if (red >= 174 && green >= 85 && green <= 177 && blue <= 119 && red - green >= 45 && green - blue >= 30) {
        rightmost = Math.max(rightmost, x);
      }
    }
  }
  const fillEnd = 100 * ((rightmost + 1) / xScale - rail.left) / rail.width;
  const markerY = Math.floor(top + (bottom - top) * 0.71);
  const marker = [];
  for (let x = left; x < right; x += 1) {
    const offset = (markerY * width + x) * 4;
    const [blue, green, red] = pixels.subarray(offset, offset + 3);
    if (red >= 237 && green >= 191 && green <= 224 && blue >= 123 && green - blue >= 29) marker.push(x + .5);
  }
  const markerCenter = marker.reduce((sum, x) => sum + x, 0) / marker.length;
  const markerPercent = 100 * (markerCenter / xScale - rail.left) / rail.width;
  const baseTicks = runCount(0.87);
  const tallTicks = runCount(0.12);
  assert.ok(rightmost >= left && fillEnd >= percent - 1.45 && fillEnd <= percent + 0.6,
    `painted orange fill ends at ${fillEnd.toFixed(2)}% for ${percent}% (${width}×${height}, ${xScale.toFixed(2)}x/${yScale.toFixed(2)}x)`);
  assert.ok(Math.abs(markerPercent - percent) <= .34 && marker.length <= Math.ceil(xScale * 4),
    `painted ruler marker is at ${markerPercent.toFixed(2)}% for ${percent}%`);
  assert.ok(baseTicks >= 40 && tallTicks >= 5 && baseTicks >= tallTicks * 4,
    `expected upright minor and major ticks in the raster, counted ${baseTicks} low and ${tallTicks} tall`);
  return { size: [width, height], xScale, yScale, fillEnd, markerPercent, baseTicks, tallTicks };
}

async function scrollToFinalDevice(window, layout) {
  const sample = await evaluate(window, `(() => {
    const grid = document.querySelector('.device-grid');
    const card = Array.from(grid.querySelectorAll('${fullCards}')).at(-1);
    const before = grid.scrollTop;
    card.scrollIntoView({ block: 'end', inline: 'nearest', behavior: 'instant' });
    const after = grid.scrollTop;
    const { top, bottom } = card.getBoundingClientRect();
    grid.scrollTop = before;
    return { before, after, top, bottom, scrollHeight: grid.scrollHeight, clientHeight: grid.clientHeight };
  })()`);
  assert.ok(sample.after > sample.before && sample.bottom <= layout.root.bottom + 1 && sample.top >= layout.root.top,
    `the last card must be fully reachable by scrolling: ${JSON.stringify(sample)}`);
  return sample;
}

async function checkOverviewVisuals(window, image) {
  const measured = await activityGeometry(window, H2D);
  const running = await activityGeometry(window, RUNNING);
  const layout = await panorama(window, '.monitor-content', fullCards);
  report.readings.overviewVisuals = { measured, running, layout };
  assertWithin(layout);
  assert.equal(layout.items[0].name, OFFLINE);
  assert.ok(measured.cardBounds.right <= running.cardBounds.left + 1
    && Math.abs(measured.cardBounds.top - running.cardBounds.top) <= 2,
  'the live cards must appear side by side in desktop overview');
  if (layout.viewport[1] >= 809) {
    assert.ok(layout.items.every((item) => item.bottom <= layout.root.bottom + 1), 'the desktop reference capture must show all five devices');
  } else if (layout.items.some((item) => item.bottom > layout.root.bottom + 1)) {
    report.readings.overviewVisuals.scrolled = await scrollToFinalDevice(window, layout);
  }
  for (const activity of [measured, running, await activityGeometry(window, OFFLINE)]) {
    assert.ok(activity.connection?.left >= activity.identity?.right + 4, 'the device name and its connection label need visible separation');
  }
  assert.ok(graphite(measured.shell) && graphite(measured.card), `expected graphite shell and measured card, got ${measured.shell} and ${measured.card}`);
  assert.ok(measured.value?.fontSize >= 50 && warmOrange(measured.value.color), `expected a prominent warm-orange percentage: ${JSON.stringify(measured.value)}`);
  assert.ok(measured.estimate?.width > 0 && measured.estimate.left >= measured.value.right - 2
    && measured.estimate.left - measured.value.right < 75
    && measured.estimate.top < measured.value.bottom && measured.estimate.bottom > measured.value.top,
  'the measured estimate must sit visibly beside the percentage');
  assertRail(measured.rail, 7);
  report.readings.overviewVisuals.painted = paintedRail(image, measured.rail, layout.viewport, 7);
  assert.equal(running.value, null);
  assert.equal(running.rail, null);
  const { illustration } = running;
  assert.ok(illustration?.width >= 110 && illustration.height >= 40 && illustration.hidden === 'true');
  const paths = illustration.geometry.filter((shape) => !shape.definition && shape.opacity > 0 && shape.stroke !== 'none');
  const contours = paths.filter((shape) => shape.closed && mint(shape.stroke));
  const nested = contours.some((outer) => contours.some((inner) => inner.x > outer.x && inner.y > outer.y
    && inner.x + inner.width < outer.x + outer.width && inner.y + inner.height < outer.y + outer.height
    && inner.width >= outer.width * 0.65));
  assert.ok(nested, 'the waiting illustration must paint two nested mint outlines');
  assert.ok(paths.some((shape) => !shape.closed && shape.xReversals >= 8 && shape.length > shape.width * 3
    && (mint(shape.stroke) || shape.stroke.startsWith('url('))), 'the waiting illustration needs a visible serpentine infill');
}

async function checkFullGroups(window) {
  const groups = await evaluate(window, `(() => {
    const result = {};
    let current;
    for (const node of document.querySelectorAll('.device-grid > h2, .device-grid > [data-printer-card]')) {
      if (node.matches('h2')) current = result[node.innerText.trim()] = [];
      else current?.push(node.getAttribute('aria-label'));
    }
    return result;
  })()`);
  report.readings.fullGroups = groups;
  assert.deepEqual(groups, { 需关注: [OFFLINE], 当前任务: [H2D, RUNNING], 其他设备: [UNKNOWN, FINISHED] });
  await evaluate(window, `window.qaCurrentGroupCard = ${device(fullCards, RUNNING)}`);
  await send(window, 1, { gcode_state: 'PAUSE' });
  assert.equal(await evaluate(window, `qaCurrentGroupCard === ${device(fullCards, RUNNING)} && qaCurrentGroupCard.dataset.group === 'attention'`), true);
  await send(window, 1, { gcode_state: 'RUNNING' });
  assert.equal(await evaluate(window, `qaCurrentGroupCard === ${device(fullCards, RUNNING)} && qaCurrentGroupCard.dataset.group === 'current'`), true);
}

async function checkForcedColors(window) {
  await command(window, 'Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  try {
    await waitFor(window, 'matchMedia("(forced-colors: active)").matches');
    const sample = await evaluate(window, `(() => {
      const rail = ${device(fullCards, H2D)}.querySelector('[role="progressbar"]');
      const track = getComputedStyle(rail);
    const ticks = rail.querySelector('.activity-rail__ticks');
    const tickStyle = ticks ? getComputedStyle(ticks) : track;
    const fill = getComputedStyle(rail.querySelector('.activity-rail__fill'));
      const control = qaFindButton('需关注');
      control.focus();
      const focus = getComputedStyle(control);
      return { value: rail.getAttribute('aria-valuenow'), label: rail.getAttribute('aria-label'),
        track: tickStyle.backgroundColor === 'rgba(0, 0, 0, 0)' ? track.backgroundColor : tickStyle.backgroundColor,
        fill: fill.backgroundColor, railWidth: rail.getBoundingClientRect().width,
        outlineStyle: focus.outlineStyle, outlineWidth: parseFloat(focus.outlineWidth), focused: document.activeElement === control };
    })()`);
    report.readings.forcedColors = sample;
    assert.equal(sample.value, '7');
    assert.match(sample.label, /H2D.*进度/);
    assert.ok(sample.railWidth > 0);
    assert.notEqual(sample.fill, sample.track, 'the measured segment must remain visible against the forced-colors rail');
    assert.ok(sample.focused && sample.outlineWidth > 0 && sample.outlineStyle !== 'none');
  } finally {
    await evaluate(window, 'document.activeElement.blur()');
    await command(window, 'Emulation.setEmulatedMedia', { features: [] });
  }
}

async function send(window, index, value, waitMs) {
  const serialNumber = `QA_${index}`;
  if (typeof value === 'string') window.webContents.send(`mqtt-${value}`, { serialNumber });
  else window.webContents.send('mqtt-data', { serialNumber, payload: { print: { command: 'push_status', ...value } } });
  await settle(window, waitMs);
}

async function events(window) {
  return evaluate(window, 'qaEvents.splice(0)');
}

function animationStarts(list, identity) {
  return list.filter((event) => ['animate', 'animationstart'].includes(event.type) && (!identity || event.identity === identity));
}

async function screenshot(window, mode, settled = true, needPixels = false) {
  if (settled) await settle(window);
  assert.equal(window.isVisible(), false);
  assert.equal(window.isFocused(), false);
  const file = join(output, `${phase}-${mode}.png`);
  const save = process.env.BAMBUMONITOR_QA_SCREENSHOTS !== '0';
  // The first hidden capture can wake the compositor with the previous page.
  await window.webContents.capturePage(undefined, { stayHidden: true });
  if (!save && !needPixels) return undefined;
  await delay(settled ? 85 : 35);
  const image = await window.webContents.capturePage(undefined, { stayHidden: true });
  assert.equal(image.isEmpty(), false, 'hidden capture must contain pixels');
  if (save) {
    writeFileSync(file, image.toPNG());
    report.screenshots.push({ mode, file, size: image.getSize() });
  }
  return image;
}

async function check(name, procedure) {
  try {
    await procedure();
    report.checks.push({ name, result: 'pass' });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, result: 'fail', error: error.message });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function selectMode(window, label, mode) {
  await activate(window, button('^更多操作$'));
  // Wait for the menu's own deferred focus before selecting an item by keyboard.
  await waitFor(window, `Boolean(document.activeElement?.closest('[role="menu"]'))`);
  await activate(window, button(`^${label}$`));
  await waitFor(window, `document.querySelector('.monitor-shell--${mode}')?.className`);
}

async function detailsOpen(window, expression, open) {
  await activate(window, expression);
  await waitFor(window, `(() => {
    const node = ${expression};
    return node?.tagName === 'SUMMARY' ? node.parentElement.open === ${open} : node?.getAttribute('aria-expanded') === '${open}';
  })()`);
  return evaluate(window, `(() => {
    const node = ${expression};
    return node.tagName === 'SUMMARY' ? node.parentElement.innerHTML : document.getElementById(node.getAttribute('aria-controls'))?.innerHTML || '';
  })()`);
}

async function detailsAccessibility(window, expression) {
  const { result: { objectId } } = await command(window, 'Runtime.evaluate', { expression });
  try {
    const { node: { backendNodeId } } = await command(window, 'DOM.describeNode', { objectId });
    const { nodes } = await command(window, 'Accessibility.queryAXTree', { backendNodeId });
    const node = nodes.find((entry) => entry.backendDOMNodeId === backendNodeId);
    return { name: node?.name?.value, role: node?.role?.value, expanded: node?.properties?.find(({ name }) => name === 'expanded')?.value?.value };
  } finally {
    await command(window, 'Runtime.releaseObject', { objectId });
  }
}

function wireDesktop() {
  ipcMain.handle('accounts-list', () => ({ success: true, snapshot: inventory }));
  ipcMain.handle('accounts-refresh', (event) => {
    event.sender.send('accounts-changed', inventory);
    return { success: true, snapshot: inventory };
  });
  ipcMain.handle('mqtt-connect', (_event, payload) => {
    assert.ok(!payload.ip && !payload.accessCode && !payload.authToken && !payload.username);
    assert.ok(inventory.devices.some((device) => device.dev_id === payload.serialNumber));
    connects.push(payload.serialNumber);
    return { success: true, mode: connects.filter((serial) => serial === payload.serialNumber).length > 1 ? 'cloud' : 'local' };
  });
  ipcMain.handle('camera-start', (_event, payload) => {
    assert.ok(!payload.ip && !payload.accessCode);
    cameraStarts.push(true);
    return { success: true, mode: 'chamber-image-mjpeg', snapshotUrl: '/__qa/camera-frame' };
  });
  for (const channel of ['camera-stop', 'camera-stop-all', 'mqtt-disconnect', 'mqtt-disconnect-all', 'startup-get']) {
    ipcMain.handle(channel, () => ({ success: true, enabled: false }));
  }
  ipcMain.on('toggle-always-on-top', (_event, flag) => pinRequests.push(flag));
  for (const channel of ['set-window-opacity', 'set-ignore-mouse-events', 'resize-me']) {
    ipcMain.on(channel, (_event, payload) => windowOutputs.push({ channel, payload }));
  }
}

const runningReport = (progress = 7) => ({ gcode_state: 'RUNNING', mc_percent: progress, mc_remaining_time: 403, subtask_name: '活动验收.3mf' });

function state(window, selector, name, attribute, value) {
  return waitFor(window, `${device(selector, name)}?.getAttribute(${JSON.stringify(attribute)}) === ${JSON.stringify(value)}`);
}

async function desktopCases(window) {
  await state(window, fullCards, H2D, 'data-connection', 'online');
  await send(window, 2, { gcode_state: 'RUNNING', mc_percent: 61, mc_remaining_time: 1 });
  await send(window, 2, 'disconnected');
  await send(window, 1, { nozzle_temper: 223 });
  await check('temperature alone leaves A2L02 awaiting a job report', async () => {
    const job = await read(window, RUNNING);
    assert.match(job.text, /待.*上报|等待.*状态|任务.*未知/);
    assert.doesNotMatch(job.text, /打印中|\d+%/);
  });
  await send(window, 1, { gcode_state: 'IDLE' });
  await events(window);
  await send(window, 1, { gcode_state: 'RUNNING' });
  const firstRunning = await events(window);
  await send(window, 1, { nozzle_temper: 225 });
  const temperatureOnly = await events(window);
  await send(window, 1, { gcode_state: 'RUNNING' });
  const identicalRunning = await events(window);
  await send(window, 3, { gcode_state: 'FINISH' });
  await send(window, 0, runningReport());
  await send(window, 0, { ams: { ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: '99AAFFFF', remain: 73 }] }] } });
  // Retain this mount for the telemetry assertions and capture a quiet review frame.
  await settle(window, 550);
  const initial = await events(window);
  report.readings.initialDesktopMotion = { firstRunning, temperatureOnly, identicalRunning, initial };
  await check('first measured report and pre-existing completion do not backfill motion', async () => {
    assert.deepEqual(animationStarts(initial, H2D), []);
    assert.deepEqual(animationStarts(initial, FINISHED), []);
  });
  const overviewFrame = await screenshot(window, 'full-desktop-1040x810', true, !dataOnly);

  await check('full display separates fixtures and shows 7% and ETA once', async () => {
    const entries = await Promise.all([H2D, RUNNING, OFFLINE, FINISHED, UNKNOWN].map((name) => read(window, name)));
    report.readings.full = entries;
    const [measured, running, offline, done, unknown] = entries;
    assert.equal(measured.progress, '7');
    assert.match(measured.progressLabel, /H2D.*进度/);
    assert.equal((measured.text.match(/\b7\s*%/g) || []).length, 1);
    assert.equal((measured.text.match(/6\s*(?:h|小时)\s*43\s*(?:m|分)/gi) || []).length, 1);
    assert.match(running.text, /打印中/);
    assert.match(running.text, /进度.*(?:未知|待上报)|待.*进度/);
    assert.equal(running.progress, null);
    assert.doesNotMatch(running.text, /\d+\s*%/);
    assert.match(offline.text, /上次|历史/);
    assert.match(offline.text, /重连/);
    assert.match(done.text, /完成/);
    assert.match(unknown.text, /等待|未知/);
  });
  if (!dataOnly) await check('overview paints graphite, adjacent orange readout, true ruler and mint infill', () => checkOverviewVisuals(window, overviewFrame));
  await check('ETA uses the available running estimate and surfaces missing estimates', async () => {
    const text = await forecast(window);
    assert.match(text, /预计最先完成[^\n]*(?:\n[^\n]*){0,3}H2D/);
    assert.match(text, /(?:缺少|缺|暂无|待上报|未知|无|待估计).{0,12}(?:估时|预计|估算)|(?:估时|估算|预计).{0,12}(?:缺少|未知|待上报)/);
  });
  await check('full current-task group keeps active cards separate and mounted across group changes', () => checkFullGroups(window));
  await check('forced colors keep the measured rail and keyboard focus visible', () => checkForcedColors(window));
  await check('需要关注 count, keyboard filter and clear use the same set', async () => {
    const toggle = button('需关注');
    const measured = await read(window, H2D);
    assert.ok(measured);
    await activate(window, toggle);
    try {
      await waitFor(window, `document.querySelectorAll('${fullCards}').length === 1`);
      assert.ok(await read(window, OFFLINE));
      assert.ok(await evaluate(window, `(${toggle}).getAttribute('aria-pressed') === 'true' || (${toggle}).getAttribute('aria-checked') === 'true'`));
      assert.match(await evaluate(window, `(${toggle}).innerText`), /1/);
      await send(window, 1, { gcode_state: 'PAUSE' });
      assert.equal(await evaluate(window, `document.querySelectorAll('${fullCards}').length`), 2);
      assert.match(await evaluate(window, `(${toggle}).innerText`), /2/);
      await send(window, 1, { gcode_state: 'RUNNING' });
      assert.equal(await evaluate(window, `document.querySelectorAll('${fullCards}').length`), 1);
    } finally {
      await activate(window, toggle);
      await waitFor(window, `document.querySelectorAll('${fullCards}').length === 5`);
    }
  });

  await evaluate(window, `window.qaOriginal = ${device(fullCards, H2D)}`);
  let advancedFrame;
  await check('same mounted H2D only animates real forward progress', async () => {
    await evaluate(window, 'document.activeElement.blur()');
    await events(window);
    await send(window, 0, runningReport());
    await send(window, 0, { nozzle_temper: 224 });
    const quiet = await events(window);
    await send(window, 0, { mc_percent: 12 }, 35);
    const advanced = await events(window);
    const inFlight = await read(window, H2D);
    if (inFlight.animations.some((animation) => animation.state === 'running' && !animation.infinite)) {
      await screenshot(window, 'full-progress-7-to-12', false);
    }
    await send(window, 0, { mc_percent: 12 });
    const repeated = await events(window);
    await settle(window, 850);
    advancedFrame = await screenshot(window, 'full-progress-settled-12-percent', true, !dataOnly);
    const settled = await activityGeometry(window, H2D);
    report.readings.advance = { quiet, advanced, repeated, inFlight, settled, card: await read(window, H2D) };
    assert.equal(await evaluate(window, `qaOriginal === ${device(fullCards, H2D)}`), true);
    assert.equal((await read(window, H2D)).progress, '12');
    assert.deepEqual(animationStarts(quiet, H2D), []);
    assert.deepEqual(animationStarts(repeated, H2D), []);
    const effects = animationStarts(advanced, H2D);
    assert.ok(effects.length > 0, '7 → 12 must produce a flip or edge animation beyond a width transition');
    assert.ok(inFlight.animations.some((animation) => animation.state === 'running' && !animation.infinite), 'an update effect must be live when sampled');
    if (effects.some((effect) => effect.type === 'animate')) {
      assert.ok(effects.some((effect) => effect.frames?.some((frame) => /rotate|perspective/.test(frame.transform || ''))), 'digit must actually flip');
      const railAdvance = effects.find((effect) => effect.properties?.includes('clipPath'));
      assert.match(railAdvance?.frames?.[0]?.clipPath || '', /93%/, 'rail animation must start at seven percent');
      assert.match(railAdvance?.frames?.at(-1)?.clipPath || '', /88%/, 'rail animation must end at twelve percent');
      assert.ok(effects.some((effect) => effect.properties?.includes('opacity') && !effect.properties.includes('transform')), 'progress update must also pulse visibly');
      assert.ok(effects.every((effect) => effect.type !== 'animate' || effect.duration <= 850), 'progress effects must settle quickly');
    }
  });
  if (!dataOnly) await check('settled H2D rail matches the 12% telemetry and retains its ETA', async () => {
    const { rail } = await activityGeometry(window, H2D);
    assertRail(rail, 12);
    const { viewport } = await panorama(window, '.monitor-content', fullCards);
    report.readings.advance.painted = paintedRail(advancedFrame, rail, viewport, 12);
    assert.match((await read(window, H2D)).text, /6\s*(?:h|小时)\s*43\s*(?:m|分)/i);
    assert.equal((await read(window, RUNNING)).progress, null);
  });
  await check('unknown running keeps static infill and traces only a newly observed running report', async () => {
    const current = await read(window, RUNNING);
    assert.equal(current.progress, null);
    assert.match(current.progressCopy || current.text, /未知|待上报|等待/);
    assert.doesNotMatch(current.text, /\d+\s*%/);
    assert.ok(current.animations.every((entry) => !entry.infinite), 'unknown motion must settle between observations');
    const observed = animationStarts(firstRunning, RUNNING);
    assert.equal(observed.filter((effect) => effect.properties?.includes('strokeDashoffset')).length, 2, 'one trace and one moving tip');
    assert.ok(observed.some((effect) => effect.properties?.includes('strokeDashoffset')
      && effect.frames?.some((frame) => Number.parseFloat(frame.strokeDashoffset) >= 950)
      && effect.frames?.some((frame) => Number.parseFloat(frame.strokeDashoffset) <= 1)),
    'first newly observed RUNNING must draw along the actual toolpath');
    assert.deepEqual(animationStarts(temperatureOnly, RUNNING), []);
    assert.deepEqual(animationStarts(identicalRunning, RUNNING), []);
  });
  await check('archived print survives handshake and temperature-only online recovery', async () => {
    const records = [];
    for (const recovery of ['connected', { nozzle_temper: 229 }]) {
      await send(window, 0, 'disconnected');
      await state(window, fullCards, H2D, 'data-connection', 'offline');
      await events(window);
      await send(window, 0, recovery);
      await state(window, fullCards, H2D, 'data-connection', 'online');
      records.push({ recovery, device: await read(window, H2D), overview: await forecast(window), events: await events(window) });
      await send(window, 0, runningReport(12));
      records.at(-1).fresh = await read(window, H2D);
      records.at(-1).freshEvents = await events(window);
    }
    report.readings.archivedDesktop = records;
    for (const record of records) {
      assert.match(record.device.text, /上次|历史|待确认|等待.*更新/);
      assert.doesNotMatch(record.overview, /预计最先完成[^\n]*(?:\n[^\n]*){0,2}H2D/);
      assert.deepEqual(animationStarts(record.events, H2D), []);
      assert.equal(record.fresh.progress, '12');
      assert.doesNotMatch(record.fresh.text, /上次状态|历史任务|待确认/);
      assert.deepEqual(animationStarts(record.freshEvents, H2D), []);
    }
  });
  await check('manual reconnect invokes the affected device through the real preload', async () => {
    const before = connects.length;
    await activate(window, button('重连', device(fullCards, OFFLINE)));
    await state(window, fullCards, OFFLINE, 'data-connection', 'online');
    assert.deepEqual(connects.slice(before), ['QA_2']);
  });
  await send(window, 2, 'disconnected');

  await check('source replacement establishes a baseline without backfill', async () => {
    const before = connects.length;
    await events(window);
    window.webContents.send('accounts-changed', { ...inventory, reconnectSerials: ['QA_0'] });
    const deadline = Date.now() + 4000;
    while (connects.length === before && Date.now() < deadline) await delay(25);
    assert.deepEqual(connects.slice(before).filter((serial) => serial === 'QA_0'), ['QA_0']);
    await state(window, fullCards, H2D, 'data-connection', 'online');
    await send(window, 0, runningReport(9));
    assert.equal((await read(window, H2D)).progress, '9');
    assert.deepEqual(animationStarts(await events(window), H2D), []);
  });
  await send(window, 2, 'disconnected');
  await check('reduced motion applies to a real forward update', async () => {
    await command(window, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    try {
      await waitFor(window, 'matchMedia("(prefers-reduced-motion: reduce)").matches');
      await events(window);
      await send(window, 0, { mc_percent: 10 });
      const reduced = await read(window, H2D);
      const unknown = await read(window, RUNNING);
      report.readings.reduced = { reduced, unknown, events: await events(window) };
      assert.equal(reduced.progress, '10');
      assert.deepEqual(animationStarts(report.readings.reduced.events, H2D), []);
      assert.ok(reduced.animations.every((entry) => entry.state !== 'running' || entry.duration <= 5));
      assert.equal(unknown.progress, null);
      assert.match(unknown.text, /进度待上报/);
      assert.ok(unknown.animations.every((entry) => entry.state !== 'running' || entry.duration <= 5));
      assert.ok((await activityGeometry(window, RUNNING)).illustration?.width >= 110, 'static waiting illustration survives reduced motion');
    } finally {
      await command(window, 'Emulation.setEmulatedMedia', { features: [] });
    }
  });
  await check('same filename with a convincing layer and percent reset drops the previous ETA', async () => {
    await send(window, 0, { ...runningReport(10), layer_num: 32, total_layer_num: 180 });
    const before = await read(window, H2D);
    assert.match(before.text, /6\s*小时\s*43\s*分/);
    await events(window);
    await send(window, 0, { gcode_state: 'RUNNING', subtask_name: '活动验收.3mf', mc_percent: 1, layer_num: 1, total_layer_num: 180 });
    const after = await read(window, H2D);
    const resetEvents = await events(window);
    report.readings.sameFilenameReset = { before, after, resetEvents };
    assert.equal(after.progress, '1');
    assert.doesNotMatch(after.text, /6\s*小时\s*43\s*分/);
    assert.deepEqual(animationStarts(resetEvents, H2D), []);
  });
  await check('an actual finish plays once and a new job starts at real zero', async () => {
    await events(window);
    await send(window, 0, { gcode_state: 'FINISH', mc_percent: 100 });
    const completed = await events(window);
    await send(window, 0, { gcode_state: 'FINISH', mc_percent: 100 });
    const repeated = await events(window);
    await send(window, 0, { gcode_state: 'RUNNING', mc_percent: 0, subtask_name: '新任务.3mf' });
    const freshZero = await read(window, H2D);
    const newEvents = await events(window);
    report.readings.completion = { completed, repeated, freshZero, newEvents };
    assert.equal(freshZero.progress, '0');
    assert.match(freshZero.text, /(?:^|\D)0\s*%/);
    assert.equal((await read(window, RUNNING)).progress, null);
    assert.deepEqual(animationStarts(repeated, H2D), []);
    assert.deepEqual(animationStarts(newEvents, H2D), []);
    const progressNames = new Set(animationStarts(report.readings.advance?.advanced || [], H2D).map((event) => event.name));
    assert.ok(animationStarts(completed, H2D).some((event) => !progressNames.has(event.name)), 'completion needs a distinct one-shot animation');
  });
  await send(window, 0, { gcode_state: 'FINISH' });
  await send(window, 0, runningReport());
  await settle(window, 550);
}

async function checkProductionControls(window) {
  await check('full details expose live temperature and AMS, with keyboard expansion', async () => {
    await send(window, 0, { nozzle_temper: 224 });
    const details = button('设备详情', device(fullCards, H2D));
    const initial = await detailsAccessibility(window, details);
    const controlled = await detailsOpen(window, details, true);
    const expanded = await detailsAccessibility(window, details);
    assert.match(controlled, /224°C/);
    assert.match(controlled, /AMS/);
    assert.match(controlled, /73%/);
    assert.equal(initial.expanded, false);
    assert.equal(expanded.expanded, true);
    await detailsOpen(window, details, false);
  });
  await check('production settings open and close through keyboard without demo controls', async () => {
    const controls = await evaluate(window, `Array.from(document.querySelectorAll('button, [role=menuitem], summary'), node =>
      [node.textContent, node.getAttribute('aria-label'), node.title].filter(Boolean).join(' '))`);
    assert.ok(controls.every((name) => !/\bdemo\b|\bsimulat|演示|模拟/i.test(name)), `unexpected controls: ${controls}`);
    await activate(window, button('^更多操作$'));
    const openMenu = await evaluate(window, 'document.querySelector("[role=menu]").innerText');
    assert.doesNotMatch(openMenu, /\bdemo\b|\bsimulat|演示|模拟/i);
    await activate(window, button('^设置$'));
    await waitFor(window, 'document.querySelector(\'[role=dialog][aria-label="设置"]\')?.className');
    assert.equal(await evaluate(window, 'qaFindButton("^保存设置$")?.disabled'), false);
    await activate(window, button('^关闭设置$'));
    await waitFor(window, '!document.querySelector(\'[role=dialog][aria-label="设置"]\')');
  });
  await check('production lock action emits passthrough and recovers using the native status event', async () => {
    const before = windowOutputs.length;
    await activate(window, button('^更多操作$'));
    await activate(window, button('^锁定穿透$'));
    await waitFor(window, 'Boolean(document.querySelector(".monitor-shell.is-locked"))');
    assert.deepEqual(windowOutputs.slice(before).filter((entry) => entry.channel === 'set-ignore-mouse-events').map((entry) => entry.payload), [true]);
    window.webContents.send('lock-status-changed', false);
    await waitFor(window, 'Boolean(document.querySelector(".monitor-shell:not(.is-locked)"))');
  });
  await check('production camera tab starts simulated camera, paints a frame and returns to devices', async () => {
    const ready = await fetch(new URL('/__qa/camera-control?mode=ready', url));
    assert.ok(ready.ok);
    const before = cameraStarts.length;
    await evaluate(window, `Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); true`);
    try {
      await activate(window, button('^摄像头$'));
      await waitFor(window, 'document.querySelector(".camera-workspace .camera-card [data-state=ready]")?.getAttribute("data-state")', 8000);
      assert.ok(cameraStarts.length > before);
      assert.equal(await evaluate(window, `Array.from(document.querySelectorAll('.camera-workspace canvas'))
        .some((node) => node.width > 0 && node.height > 0 && node.getContext('2d').getImageData(0, 0, node.width, node.height).data.some((value) => value !== 0))`), true);
    } finally {
      await evaluate(window, 'delete document.visibilityState');
      await activate(window, button('^设备$'));
      await waitFor(window, `Boolean(${device(fullCards, H2D)})`);
    }
  });
}

async function miniLayout(window) {
  return evaluate(window, `Array.from(document.querySelectorAll('${miniCards}'), node => {
    const rect = node.getBoundingClientRect();
    const name = node.querySelector('.mini-primary strong, strong');
    const identity = name?.title || name?.textContent || '';
    const last = identity.slice(-2);
    const walker = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) parts.push(text);
    const suffix = parts.findLast(text => text.data.trimEnd().endsWith(last));
    let tailVisible = false;
    if (suffix) {
      const range = document.createRange();
      range.setStart(suffix, suffix.data.lastIndexOf(last));
      range.setEnd(suffix, suffix.data.lastIndexOf(last) + last.length);
      const tail = range.getBoundingClientRect();
      const clip = suffix.parentElement.getBoundingClientRect();
      const nameRect = name.getBoundingClientRect();
      tailVisible = tail.width > 0 && tail.right <= Math.min(clip.right, nameRect.right, rect.right) + 1
        && tail.left >= Math.max(clip.left, nameRect.left, rect.left) - 1;
    }
    return { identity, tailVisible, width: rect.width, top: rect.top, copy: node.innerText };
  })`);
}

async function waitPage(window, previous, timeout = 3700) {
  const start = performance.now();
  do {
    const layout = await miniLayout(window);
    const chars = layout.map((entry) => entry.identity).join('|');
    if (chars && chars !== previous) return { layout, page: chars, duration: performance.now() - start };
    await delay(35);
  } while (performance.now() - start < timeout);
  throw new Error('Mini page did not advance');
}

async function pointsInMini(window) {
  return evaluate(window, `(() => {
    const pick = (name, node) => {
      const rect = node.getBoundingClientRect();
      return { name, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    const device = document.querySelector('.mini-device:has([role=progressbar])');
    const nodes = [
      ['name', device.querySelector('.mini-primary strong, strong')],
      ['state', device.querySelector('.mini-status, [aria-live]')],
      ['track', device.querySelector('[role=progressbar], .mini-progress')],
      ...Array.from(document.querySelectorAll('.mini-actions button'), node => ['button ' + node.getAttribute('aria-label'), node]),
    ];
    return [...nodes.map(([label, node]) => pick(label, node)),
      { name: 'blank', x: 40, y: 12 }, { name: 'resize', x: innerWidth - 1, y: innerHeight - 1 }];
  })()`);
}

async function layoutCases(window) {
  await check('menu arrows and Escape preserve keyboard focus', async () => {
    const menu = button('^更多操作$');
    await activate(window, menu);
    await waitFor(window, `document.activeElement?.getAttribute('role') === 'menuitem'`);
    await key(window, 'ArrowDown');
    assert.match(await evaluate(window, 'document.activeElement.innerText'), /超迷你模式/);
    await key(window, 'Escape');
    assert.equal(await evaluate(window, `document.activeElement === (${menu}) && (${menu}).getAttribute('aria-expanded') === 'false'`), true);
  });
  await events(window);
  const beforeCompactMode = windowOutputs.length;
  await selectMode(window, '紧凑模式', 'compact');
  await setSize(window, 380, 500);
  await settle(window);
  await check('compact fits the default width with all identities and usable row widths', async () => {
    const geometry = await evaluate(window, `Array.from(document.querySelectorAll('${compactCards}'), node => {
      const rect = node.getBoundingClientRect();
      return { name: node.getAttribute('aria-label'), width: rect.width, height: rect.height,
        overflow: node.scrollWidth > node.clientWidth + 1 };
    })`);
    report.readings.compactDensity = geometry;
    assert.equal(geometry.length, 5);
    assert.ok(geometry.every((row) => row.height > 0 && row.width > 0 && !row.overflow));
    assert.ok(windowOutputs.slice(beforeCompactMode).some(({ channel, payload }) => channel === 'resize-me'
      && payload.width === 380 && payload.height === 500 && payload.minWidth === 340 && payload.minHeight === 260),
    'compact mode should request its 380×500 default and 340×260 minimum through preload');
    const normal = await panorama(window, '.monitor-content', compactCards);
    assertWithin(normal);
    await screenshot(window, 'compact-default-380x500');
    await setSize(window, 340, 420);
    const narrow = await panorama(window, '.monitor-content', compactCards);
    assertWithin(narrow);
    report.readings.compactGeometry = { normal, narrow };
  });
  await setSize(window, 460, 650);
  await screenshot(window, 'compact-desktop-460x650');
  await check('compact retains measurements, offers keyboard details and avoids replay', async () => {
    const measured = await read(window, H2D, compactCards);
    assert.equal(measured.progress, '7');
    assert.equal((measured.text.match(/\b7\s*%/g) || []).length, 1);
    assert.equal((measured.text.match(/6\s*(?:h|小时)\s*43\s*(?:m|分)/gi) || []).length, 1);
    assert.equal((await read(window, RUNNING, compactCards)).progress, null);
    assert.deepEqual(animationStarts(await events(window), H2D), []);
    const details = button('AMS.*详情|详情|展开', device(compactCards, H2D));
    const collapsed = await detailsAccessibility(window, details);
    const controlled = await detailsOpen(window, details, true);
    const expanded = await detailsAccessibility(window, details);
    report.readings.compactDetailsAX = { collapsed, expanded };
    assert.match(controlled, /PLA|73%|tray/i);
    assert.match(expanded.name, /H2D/);
    assert.match(expanded.name, /详情/);
    assert.match(expanded.role, /button|DisclosureTriangle/i);
    assert.equal(collapsed.expanded, false);
    assert.equal(expanded.expanded, true);
    await screenshot(window, 'compact-details-460x650');
    await detailsOpen(window, details, false);
  });

  await events(window);
  await selectMode(window, '超迷你模式', 'mini');
  await setSize(window, 300, 92);
  await waitFor(window, `document.querySelectorAll('${miniCards}').length === 1`);
  const first = await miniLayout(window);
  await screenshot(window, 'mini-unlocked-300x92');
  await check('mini at 300 hosts one device and turns a page in about three seconds', async () => {
    assert.equal(first.length, 1);
    assert.equal(first[0].identity, OFFLINE, 'offline device must participate in paging');
    const second = await waitPage(window, first[0].identity);
    assert.ok(second.duration > 2000 && second.duration < 3650, `page changed after ${second.duration.toFixed()} ms since first capture`);
    assert.equal(second.layout.length, 1);
    assert.match(second.layout[0].copy, /7\s*%|打印中/);
    assertWithin(await panorama(window, '.mini-monitor', '.mini-device, .mini-actions button'), { vertical: true });
    assert.deepEqual(animationStarts(await events(window), H2D), []);
    report.readings.mini300 = { initial: first, second };
    await screenshot(window, 'mini-measured-300x92');
  });
  for (const [width, capacity] of [[520, 2], [900, 4]]) {
    await check(`mini at ${width} fits ${capacity} devices on one unclipped row`, async () => {
      await setSize(window, width, 92);
      await waitFor(window, `document.querySelectorAll('${miniCards}').length === ${capacity}`, 7000);
      const layout = await panorama(window, '.mini-device-strip', miniCards);
      const surface = await panorama(window, '.mini-monitor', '.mini-actions button');
      report.readings[`mini${width}`] = { layout, surface };
      assert.equal(layout.items.length, capacity);
      assertWithin(layout, { singleRow: true, vertical: true });
      assertWithin(surface, { vertical: true });
      assert.ok(layout.items.every((item) => item.right <= surface.items[0].left + 1), 'devices must not overlap the native actions');
      const mini = await miniLayout(window);
      assert.ok(mini.every((item) => item.tailVisible), 'every listed name must retain its distinguishing suffix');
      await screenshot(window, `mini-unlocked-${width}x92`, false);
    });
  }
  await setSize(window, 700, 92);
  await waitFor(window, `document.querySelectorAll('${miniCards}').length === 3`, 7000);
  const wide = await miniLayout(window);
  await screenshot(window, 'mini-unlocked-700x92');
  await check('mini at 700 fits three on one row and pages every identity including offline', async () => {
    assert.equal(wide.length, 3);
    assert.ok(wide.every((entry) => entry.width >= 188 && Math.abs(entry.top - wide[0].top) <= 1));
    assertWithin(await panorama(window, '.mini-device-strip', miniCards), { singleRow: true, vertical: true });
    let current = wide.map((entry) => entry.identity).join('|');
    const observed = [wide];
    const times = [];
    for (let page = 0; page < 2; page += 1) {
      const next = await waitPage(window, current, 3800);
      observed.push(next.layout);
      times.push(next.duration);
      current = next.page;
      if (next.layout.length === 2) await screenshot(window, 'mini-last-page-700x92');
    }
    const seen = observed.flat();
    report.readings.mini700 = { observed, times };
    assert.ok(observed.some((entries) => entries.length === 2));
    assert.deepEqual(new Set(seen.map((item) => item.identity)), new Set([H2D, RUNNING, FINISHED, UNKNOWN, OFFLINE]));
    assert.ok(times[1] > 2400 && times[1] < 3500, `observed paging interval was ${times[1].toFixed()} ms`);
    for (const name of [RUNNING, FINISHED]) {
      assert.ok(seen.some((entry) => entry.identity === name && entry.tailVisible), `${name} needs a visible distinguishing tail`);
    }
    assert.deepEqual(animationStarts(await events(window), H2D), []);
  });

  await check('native mini preserves drag, both button hit areas and locked client areas', async () => {
    if (process.platform !== 'win32') throw new Error('Native hit-test acceptance requires Windows');
    await waitFor(window, `Boolean(document.querySelector('${miniCards} [role=progressbar]'))`, 7000);
    const unlocked = await hitTest(window, await pointsInMini(window));
    window.webContents.send('lock-status-changed', true);
    await waitFor(window, 'Boolean(document.querySelector(".monitor-shell.is-locked"))');
    const locked = await hitTest(window, await pointsInMini(window));
    window.webContents.send('lock-status-changed', false);
    await waitFor(window, 'Boolean(document.querySelector(".monitor-shell:not(.is-locked)"))');
    report.readings.native = { unlocked, locked, scale: await evaluate(window, 'devicePixelRatio') };
    assert.equal(report.readings.native.scale, dpi / 100, 'native renderer must use the requested DPI');
    assert.equal(unlocked.filter((entry) => entry.name.startsWith('button ')).length, 2);
    for (const entry of unlocked) {
      if (entry.name === 'resize') assert.ok(entry.hit >= 10 && entry.hit <= 17, `native edge hit ${entry.hit}`);
      else assert.equal(entry.hit, entry.name.startsWith('button ') ? 1 : 2, entry.name);
    }
    for (const entry of locked.filter((item) => item.name !== 'resize')) assert.equal(entry.hit, 1, entry.name);
  });
  await check('mini pin and return have names, keyboard activation and a native IPC effect', async () => {
    const pin = button('^(?:取消置顶|窗口置顶)$');
    const before = pinRequests.length;
    const pressed = await evaluate(window, `(${pin}).getAttribute('aria-pressed')`);
    await activate(window, pin);
    await waitFor(window, `(${pin}).getAttribute('aria-pressed') === '${pressed === 'true' ? 'false' : 'true'}'`);
    assert.deepEqual(pinRequests.slice(before), [pressed !== 'true']);
    await events(window);
    await activate(window, button('^返回完整模式$'));
    await state(window, fullCards, H2D, 'data-connection', 'online');
    await settle(window);
    assert.equal((await read(window, H2D)).progress, '7');
    assert.deepEqual(animationStarts(await events(window), H2D), []);
  });
}

async function webFixture(value) {
  const response = await fetch(new URL('/__qa/web', url), { method: 'POST', body: JSON.stringify(value) });
  assert.equal(response.ok, true);
  return (await response.json()).data;
}

async function legacyReconnect(window) {
  const { applyMqttConnectedState, applyMqttDisconnectedState } = await import('../src/utils/mqttConnectionState.js');
  const { applyPrinterTelemetry } = await import('../src/utils/printerTelemetry.js');
  const { projectPublicDeviceEvent } = await import('../server/public-device.js');
  const now = Date.now();
  const name = '旧客户端重连';
  const legacy = {
    dev_id: 'QA_LEGACY_RECONNECT', name, hasLocalAddress: true, connectionState: 'online',
    jobStatus: 'printing', status: 'printing', printStatus: 'RUNNING', progress: 78,
    layer: '78/100', filename: 'legacy-repeat.3mf', remainingMinutesRaw: 20,
    remainingUpdatedAt: now, remainingStatus: 'printing', lastTelemetryAt: now,
  };
  const raw = (printer, print) => applyPrinterTelemetry(printer, { print: { command: 'push_status', ...print } });
  const readings = {};
  const publish = async (stage, printer) => {
    const event = projectPublicDeviceEvent({ type: 'device.updated', device: printer });
    const { clients } = await webFixture({ event });
    assert.equal(clients, 1);
    await settle(window);
    const { connectionState, jobStatusSource, progress, progressObservedAt, remainingMinutesRaw, remainingObservedAt } = event.device;
    const displayed = await read(window, name);
    const overview = await forecast(window);
    readings[stage] = { connectionState, jobStatusSource, progress, progressObservedAt, remainingMinutesRaw, remainingObservedAt, displayed, overview };
    assert.equal(displayed.connection, connectionState);
  };
  report.readings.legacyReconnect = readings;
  await publish('legacy', legacy);
  const offline = applyMqttDisconnectedState(legacy);
  await publish('offline', offline);
  const handshake = applyMqttConnectedState(offline);
  await publish('handshake', handshake);
  const warmed = raw(handshake, { nozzle_temper: 217 });
  await publish('temperatureOnly', warmed);
  const bare = raw(warmed, { gcode_state: 'RUNNING' });
  await publish('bareRunning', bare);
  const measured = raw(bare, { mc_percent: 0 });
  await publish('zero', measured);
  await publish('estimate', raw(measured, { mc_remaining_time: 27 }));

  assert.equal(readings.legacy.progress, 78);
  assert.equal(readings.legacy.remainingMinutesRaw, 20);
  assert.equal(readings.legacy.progressObservedAt, undefined);
  assert.equal(readings.legacy.remainingObservedAt, undefined);
  assert.equal(readings.offline.connectionState, 'offline');
  for (const stage of ['offline', 'handshake', 'temperatureOnly', 'bareRunning']) {
    const entry = readings[stage];
    assert.equal(entry.progressObservedAt, null, stage);
    assert.equal(entry.remainingObservedAt, null, stage);
    assert.equal(entry.displayed.progress, null, stage);
    assert.doesNotMatch(entry.displayed.text, /预计剩余\s*20\s*分/, stage);
    assert.doesNotMatch(entry.overview, new RegExp(name), stage);
  }
  assert.equal(readings.bareRunning.jobStatusSource, 'mqtt');
  assert.equal(readings.bareRunning.displayed.status, 'printing');
  assert.equal(readings.zero.displayed.progress, '0');
  assert.equal(readings.zero.remainingObservedAt, null);
  assert.ok(Number.isFinite(readings.zero.progressObservedAt));
  assert.equal(readings.estimate.displayed.progress, '0');
  assert.match(readings.estimate.displayed.text, /27\s*分/);
  assert.ok(Number.isFinite(readings.estimate.remainingObservedAt));
}

async function measuredCloudFallback(window) {
  const cloudInventory = {
    ...inventory,
    devices: inventory.devices.map((device, index) => index === 4 ? { ...device, printStatus: 'RUNNING' } : device),
  };
  window.webContents.send('accounts-changed', cloudInventory);
  await waitFor(window, `${device(fullCards, UNKNOWN)}?.innerText.includes('打印中')`);
  const cloud = await read(window, UNKNOWN);
  assert.equal(cloud.progress, null);
  assert.doesNotMatch(cloud.text, /剩余\s*\d/);
  assert.match(await forecast(window), /缺少估时|估时待上报/);
  await send(window, 4, { mc_percent: 0 });
  const percentOnly = await read(window, UNKNOWN);
  assert.equal(percentOnly.progress, '0');
  assert.doesNotMatch(percentOnly.text, /剩余\s*\d/);
  await send(window, 4, { mc_remaining_time: 22 });
  const etaOnly = await read(window, UNKNOWN);
  assert.equal(etaOnly.progress, '0');
  assert.match(etaOnly.text, /22\s*(分钟|分|m)/u);
  for (const invalid of [' ', true, -1, 101]) {
    await send(window, 4, { mc_percent: invalid });
    assert.equal((await read(window, UNKNOWN)).progress, '0');
  }
  report.readings.cloudMeasurements = { cloud, percentOnly, etaOnly };
}

async function webCases() {
  const { applyPrinterTelemetry } = await import('../src/utils/printerTelemetry.js');
  const { projectPublicDeviceEvent } = await import('../server/public-device.js');
  const now = Date.now();
  const webDevice = (serial, name, fields) => ({ dev_id: serial, name, model: 'Q-Mock', hasLocalAddress: true, connectionState: 'online', ...fields });
  const archived = webDevice('QA_ARCHIVED', H2D, { jobStatus: 'printing', printStatus: 'FINISHED', jobStatusSource: null, progress: 7, remainingMinutesRaw: 1, remainingUpdatedAt: now, timeLeft: '1m', lastTelemetryAt: now });
  const oldFixture = webDevice('QA_LEGACY', '旧客户端兼容', { status: 'printing', jobStatus: 'printing', progress: 0, remainingMinutesRaw: 15, remainingUpdatedAt: now, timeLeft: '15m', lastTelemetryAt: now });
  const rawPrint = (device, fields, receipt) => applyPrinterTelemetry(device,
    { print: { command: 'push_status', ...fields } }, { now: receipt });
  const noEstimate = rawPrint(webDevice('QA_MISSING', RUNNING, {}), { gcode_state: 'RUNNING' }, now - 16_000);
  const expired = webDevice('QA_EXPIRED', '过期估时', { jobStatus: 'printing', jobStatusSource: 'mqtt', progress: 33, remainingMinutesRaw: 1, remainingUpdatedAt: now - 900_000, timeLeft: '1m', lastTelemetryAt: now });
  const firstTwin = webDevice('QA_TWIN_A', DUPLICATE, { jobStatus: 'printing', jobStatusSource: 'mqtt', jobGeneration: 1, progress: 19, progressObservedAt: now, lastTelemetryAt: now });
  const secondTwin = webDevice('QA_TWIN_B', DUPLICATE, { jobStatus: 'printing', jobStatusSource: 'mqtt', progress: 42 });
  await webFixture({ devices: [archived, oldFixture, noEstimate, expired, firstTwin, secondTwin] });
  const window = await openWindow('web', 379, 820);
  await waitFor(window, `document.querySelectorAll('${fullCards}').length === 6`);
  await screenshot(window, 'full-web-379x820');
  await check('narrow Web has its own capabilities and no horizontal viewport overflow', async () => {
    assert.equal(await evaluate(window, `document.querySelector('.monitor-shell--web') !== null
      && !document.querySelector('[aria-label="窗口置顶"], [aria-label="取消置顶"]')
      && document.documentElement.scrollWidth <= innerWidth
      && getComputedStyle(document.querySelector('.monitor-drag-region')).webkitAppRegion !== 'drag'`), true);
    const narrow = await panorama(window, '.monitor-content', fullCards);
    report.readings.narrowWeb = narrow;
    assertWithin(narrow);
    await activate(window, button('^更多操作$'));
    assert.equal(await evaluate(window, `Array.from(document.querySelectorAll('[role=menuitem]'), item => item.innerText).some(label => /超迷你|锁定穿透|紧凑模式/.test(label))`), false);
    await key(window, 'Escape');
  });
  await check('Web explicit null stays archived while absent legacy provenance remains compatible', async () => {
    const records = { archived: await read(window, H2D), legacy: await read(window, oldFixture.name), overview: await forecast(window), cold: await events(window) };
    report.readings.web = records;
    assert.match(records.archived.text, /上次状态.*打印中/);
    assert.equal(records.archived.progress, null);
    assert.doesNotMatch(records.archived.text, /已完成/);
    assert.equal(records.legacy.progress, '0');
    assert.doesNotMatch(records.legacy.text, /上次状态|历史任务|任务状态未知/);
    assert.match(records.overview, /预计最先完成[^\n]*(?:\n[^\n]*){0,3}旧客户端兼容/);
    assert.doesNotMatch(records.overview, /预计最先完成[^\n]*(?:\n[^\n]*){0,2}(?:H2D|过期估时)/);
    assert.deepEqual(animationStarts(records.cold, H2D), []);
    assert.deepEqual(animationStarts(records.cold, oldFixture.name), []);
  });
  await check('Web WebSocket updates the correct same-name device and keeps its peer', async () => {
    const twins = `Array.from(document.querySelectorAll('${fullCards}')).filter(node => node.textContent.includes('${DUPLICATE}')).map(node => ({
      label: node.querySelector('header')?.innerText.trim(), accessible: node.getAttribute('aria-label'),
      progress: node.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
    })).sort((left, right) => Number(left.progress) - Number(right.progress))`;
    const current = await evaluate(window, twins);
    assert.deepEqual(current.map((entry) => entry.progress), ['19', '42']);
    assert.equal(new Set(current.map((entry) => entry.label)).size, 2, 'same-name device headers must be visibly distinct');
    assert.equal(new Set(current.map((entry) => entry.accessible)).size, 2, 'same-name device labels must also differ in accessibility');
    for (const entry of current) assert.doesNotMatch(`${entry.label} ${entry.accessible}`, /QA_TWIN_[AB]/);
    const result = await webFixture({ event: { type: 'device.updated', device: { dev_id: firstTwin.dev_id, progress: 20 } } });
    assert.equal(result.clients, 1);
    await waitFor(window, `JSON.stringify((${twins}).map(entry => entry.progress)) === '["20","42"]'`);
    const updated = await evaluate(window, twins);
    assert.deepEqual(updated.map((entry) => entry.label), current.map((entry) => entry.label));
    report.readings.duplicateLabels = { before: current, after: updated };
  });
  if (!dataOnly) await check('Web older, duplicate and temperature-only events cannot replay progress or waiting animations', async () => {
    const update = async (device) => {
      await events(window);
      await webFixture({ event: { type: 'device.updated', device } });
      await settle(window, 35);
      return await events(window);
    };
    const confirmedAt = Date.now();
    const measured = { dev_id: firstTwin.dev_id, progress: 25, progressObservedAt: confirmedAt, lastTelemetryAt: confirmedAt };
    const waiting = rawPrint(noEstimate, { gcode_state: 'RUNNING' }, confirmedAt);
    const waitingTemp = rawPrint(waiting, { nozzle_temper: 225 }, confirmedAt + 1);
    const projected = (device) => projectPublicDeviceEvent({ type: 'device.updated', device }).device;
    assert.equal(noEstimate.jobStatusObservedAt, now - 16_000);
    assert.equal(waiting.jobStatusObservedAt, confirmedAt);
    assert.equal(waitingTemp.jobStatusObservedAt, confirmedAt);
    assert.equal(waitingTemp.lastTelemetryAt, confirmedAt + 1);
    const forward = await update(measured);
    const stale = await update({ ...measured, progress: 23, progressObservedAt: confirmedAt - 1000, lastTelemetryAt: confirmedAt - 1000 });
    const replay = await update({ ...measured, lastTelemetryAt: Date.now(), progressObservedAt: Date.now() });
    const trace = await update(projected(waiting));
    const duplicate = await update(projected(waiting));
    const temperature = await update(projected(waitingTemp));
    const oldStatus = await update(projected(noEstimate));
    report.readings.orderedEvents = { forward, stale, replay, trace, duplicate, oldStatus, temperature,
      pendingReportTimes: [noEstimate, waiting, waitingTemp].map(({ lastTelemetryAt, jobStatusObservedAt }) => ({ lastTelemetryAt, jobStatusObservedAt })) };
    assert.ok(animationStarts(forward).some((entry) => entry.properties?.includes('clipPath')));
    assert.deepEqual(animationStarts(stale), []);
    assert.deepEqual(animationStarts(replay), []);
    assert.ok(animationStarts(trace, RUNNING).some((entry) => entry.properties?.includes('strokeDashoffset')));
    for (const list of [duplicate, oldStatus, temperature]) assert.deepEqual(animationStarts(list, RUNNING), []);
    const pending = await read(window, RUNNING);
    assert.equal(pending.progress, null);
    assert.doesNotMatch(pending.text, /\d+\s*%/);
  });
  await check('Web temp-only delta preserves archived state; current job restores it', async () => {
    const details = button('设备详情|温度.*详情', device(fullCards, H2D));
    await detailsOpen(window, details, true);
    await webFixture({ event: { type: 'device.updated', device: { dev_id: archived.dev_id, temperature: { nozzle: 229 } } } });
    await waitFor(window, `${device(fullCards, H2D)}?.innerText.includes('229')`);
    const held = await read(window, H2D);
    await webFixture({ event: { type: 'device.updated', device: { ...archived, jobStatusSource: 'mqtt', progress: 8, remainingMinutesRaw: 12, remainingUpdatedAt: Date.now(), timeLeft: '12m' } } });
    await waitFor(window, `qaRead('${fullCards}', '${H2D}')?.progress === '8'`);
    const fresh = await read(window, H2D);
    report.readings.webRecovery = { held, fresh };
    assert.match(held.text, /上次|历史|待确认|等待.*更新/);
    assert.doesNotMatch(fresh.text, /上次状态|历史任务|待确认/);
  });
  await check('Web wall clock time zone does not change the selected estimate', async () => {
    const first = (await body(window)).split('\n').filter((line) => /预计最先完成|H2D|旧客户端兼容|12m|15m/.test(line));
    try {
      await command(window, 'Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' });
      await waitFor(window, `Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/Los_Angeles'`);
      await webFixture({ event: { type: 'device.updated', device: { dev_id: firstTwin.dev_id, temperature: { nozzle: 228 } } } });
      await settle(window);
      const second = (await body(window)).split('\n').filter((line) => /预计最先完成|H2D|旧客户端兼容|12m|15m/.test(line));
      assert.deepEqual(second, first);
    } finally {
      await command(window, 'Emulation.setTimezoneOverride', { timezoneId: '' });
    }
  });
  await check('even a near-future receipt must be labelled uncertain and excluded from the forecast', async () => {
    const future = Date.now() + 15_000;
    const name = '未来估时';
    await webFixture({ event: { type: 'device.updated', device: { ...expired, name, lastTelemetryAt: future,
      progressObservedAt: future, remainingUpdatedAt: future, remainingObservedAt: future } } });
    await waitFor(window, `Boolean(${device(fullCards, name)})`);
    const overview = await forecast(window);
    await detailsOpen(window, button('设备详情|温度.*详情', device(fullCards, name)), true);
    const futureDevice = await read(window, name);
    report.readings.futureEstimate = { overview, futureDevice };
    assert.match(futureDevice.text, /时间待校准/);
    assert.doesNotMatch(futureDevice.text, /预计剩余\s*1\s*分|设备上报\s*·\s*刚刚/);
    assert.match(overview, /H2D/);
    assert.doesNotMatch(overview, new RegExp(name));
  });
  await check('legacy cached metrics are revoked across the public reconnect and raw reports', () => legacyReconnect(window));
}

async function captureColdStart() {
  const window = await openWindow('desktop', 1040, 810);
  await state(window, fullCards, H2D, 'data-connection', 'online');
  await send(window, 0, runningReport());
  await send(window, 1, { gcode_state: 'RUNNING' });
  await send(window, 2, { nozzle_temper: 32 });
  await send(window, 2, 'disconnected');
  await send(window, 3, { gcode_state: 'FINISH' });
  const views = await Promise.all([H2D, RUNNING, OFFLINE, FINISHED, UNKNOWN].map((name) => read(window, name)));
  const [measured, running, offline] = views;
  assert.equal(measured.progress, '7');
  assert.match(measured.text, /6\s*小时\s*43\s*分/);
  assert.equal(running.progress, null);
  assert.doesNotMatch(running.text, /\d+\s*%/);
  assert.equal(offline.connection, 'offline');
  assert.doesNotMatch(offline.text, /\d+\s*%/);
  assert.deepEqual(animationStarts(await events(window), H2D), [], 'cold measured baseline must not roll in');
  await settle(window, 1200);
  report.readings.coldStart = views;
  const frame = await screenshot(window, 'full-1040x810');
  await checkOverviewVisuals(window, frame);
  assert.ok(!window.isVisible() && !window.isFocused());
  assert.deepEqual(report.rendererErrors, []);
}

async function run() {
  await app.whenReady();
  wireDesktop();
  console.log(`Activity QA evidence: ${output}`);
  console.log(`Activity QA bundle: ${report.bundle}`);
  try {
    if (preview) {
      await check('short-name production cold start with all five devices', captureColdStart);
      return report.checks.some((entry) => entry.result === 'fail') ? 1 : 0;
    }
    let desktop;
    await check('desktop production entry and fixtures', async () => {
      desktop = await openWindow('desktop', 1040, 810);
      await desktopCases(desktop);
    });
    if (desktop) {
      if (!dataOnly) {
        await checkProductionControls(desktop);
        await check('desktop production mode sequence', () => layoutCases(desktop));
      }
      if (await read(desktop, UNKNOWN)) {
        await check('cloud RUNNING accepts independent percent-only zero and ETA-only MQTT evidence', () => measuredCloudFallback(desktop));
      }
    }
    await check('Web production entry and public fixtures', webCases);
    await check('all QA windows stayed hidden without renderer errors', async () => {
      assert.ok(windows.length >= 2);
      assert.ok(windows.every((window) => !window.isVisible() && !window.isFocused()));
      assert.deepEqual(report.rendererErrors, []);
    });
  } finally {
    report.windowOutputs = windowOutputs;
    const result = join(output, `${phase}-dpi-${dpi}.json`);
    writeFileSync(result, JSON.stringify(report, null, 2));
    console.log(`Report: ${result}`);
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
  }
  return report.checks.some((entry) => entry.result === 'fail') ? 1 : 0;
}
