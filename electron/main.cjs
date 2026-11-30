const { app, BrowserWindow, ipcMain, screen, globalShortcut, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const { safeStorage } = require('electron');
const crypto = require('crypto');
const http = require('http');
const { fileURLToPath } = require('node:url');
const { spawn } = require('child_process');
const mqtt = require('mqtt');
const { installSafeConsole } = require('./safe-console.cjs');
const { enforceSingleInstance } = require('./single-instance.cjs');
const { connectMqttForRenderer } = require('./mqtt-ipc-result.cjs');
const { createAccountStore } = require('./account-store.cjs');
const { createAccountRuntime } = require('./account-runtime.cjs');
const { createDeviceCredentialStore } = require('./device-credential-store.cjs');
const {
  registerAccountIpc,
  resolveManagedCameraPayload,
  resolveManagedMqttPayload,
} = require('./account-ipc.cjs');
const { buildMqttConnectionOptions } = require('./mqtt-options.cjs');
const { createBambuCloudClient } = require('../core/bambu-cloud.cjs');
const { scanBambuPrinters } = require('../core/lan-discovery.cjs');
const { createMqttConnectionManager } = require('../core/mqtt-connection-manager.cjs');
const {
  clampWindowSize,
  createWindowBoundsCloseHandshake,
  getMainWindowOptions,
  withCurrentWindowSize,
} = require('./window-bounds.cjs');
const {
  ChamberImageStream,
  buildBambuRtspUrl,
  isChamberImageCamera,
  isCameraFrameFresh,
} = require('./camera-stream.cjs');
const {
  STUDIO_HEADER, STUDIO_INITIAL_TIMEOUT_MS, createStudioCameraHub, findStudioDecoder, readStudioSdp,
  hasStudioStartupPrinterFlag, parseStudioStartupPrinterName,
} = require('./studio-camera-source.cjs');

installSafeConsole();
const bambuCloud = createBambuCloudClient({ logger: console });
let desktopAccountStore = null;
let desktopAccountRuntime = null;
let desktopDeviceCredentialStore = null;

function getAuthSessionProtection() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return {
      protect: (value) => safeStorage.encryptString(value),
      unprotect: (value) => safeStorage.decryptString(value),
    };
  } catch {
    return null;
  }
}

function getAccountStore() {
  if (!desktopAccountStore) {
    desktopAccountStore = createAccountStore({
      userDataPath: app.getPath('userData'),
      protection: getAuthSessionProtection(),
    });
  }
  return desktopAccountStore;
}

function getAccountRuntime() {
  if (!desktopAccountRuntime) {
    if (!desktopDeviceCredentialStore) {
      desktopDeviceCredentialStore = createDeviceCredentialStore({
        userDataPath: app.getPath('userData'),
        protection: getAuthSessionProtection(),
      });
    }
    desktopAccountRuntime = createAccountRuntime({
      accountStore: getAccountStore(),
      deviceCredentialStore: desktopDeviceCredentialStore,
      cloud: bambuCloud,
      scan: () => scanBambuPrinters({ logger: console, preserveAddressCandidates: true }),
    });
  }
  return desktopAccountRuntime;
}

let mainWindow;
let studioWindowPage = null;
const isPackagedWindows = process.platform === 'win32' && app.isPackaged;
const initialStudioPrinterName = isPackagedWindows ? parseStudioStartupPrinterName(process.argv.slice(1)) : '';
let studioStartupPrinterName = initialStudioPrinterName;
let tray = null;
let isMouseLocked = false;
let isAlwaysOnTop = true;
let deferWindowActivation = false;
let isAppQuitRequested = false;
let windowOpacity = 1;
let windowBoundsTimer = null;
let pendingWindowBounds = null;
let windowBoundsLifecycleCleanup = null;
const OPACITY_PRESETS = [1, 0.95, 0.9, 0.85, 0.8];

const cameraSources = new Map();
const cameraStarts = new Map();
const cameraProcesses = new Set();
const chamberStreams = new Map();
const studioCameraHub = createStudioCameraHub();
let cameraServer = null;
let cameraServerPort = 0;
let cameraServerPromise = null;
const MQTT_RECONNECT_GRACE_MS = 45000;
const MQTT_RENDERER_CHANNELS = Object.freeze({
  connected: 'mqtt-connected',
  message: 'mqtt-data',
  reconnecting: 'mqtt-reconnecting',
  disconnected: 'mqtt-disconnected',
});
const mqttConnectionManager = createMqttConnectionManager({
  connectImpl: mqtt.connect,
  buildConnectionOptions: buildMqttConnectionOptions,
  emit(event, payload) {
    const channel = MQTT_RENDERER_CHANNELS[event];
    if (channel) sendRendererEvent(channel, payload);
  },
  logger: console,
  reconnectGraceMs: MQTT_RECONNECT_GRACE_MS,
});
// A background launch request only applies to a fresh instance. It must not raise an existing window.
let isBackgroundStudioSecondLaunch = false;
if (isPackagedWindows) {
  app.on('second-instance', (_event, commandLine) => {
    isBackgroundStudioSecondLaunch = Array.isArray(commandLine) && hasStudioStartupPrinterFlag(commandLine.slice(1));
  });
}
const ownsSingleInstanceLock = enforceSingleInstance(app, () => {
  if (isBackgroundStudioSecondLaunch) return;
  bringWindowToFront();
  updateTrayMenu();
});

function sendRendererEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

async function reconcileAccountConnections({ disconnectSerials = [] } = {}) {
  const serialNumbers = [...new Set(disconnectSerials.map((value) => String(value || '').trim()))]
    .filter(Boolean);
  reconcileManagedCameraSources();
  await Promise.allSettled(serialNumbers.map((serialNumber) => (
    mqttConnectionManager.disconnect(serialNumber)
  )));
}

function isCurrentManagedCamera(source) {
  if (source.mode === 'studio-mjpeg') return isCurrentStudioBinding(source);
  const endpoint = getAccountRuntime().resolveCameraPayload({ serialNumber: source.id, legacyIp: source.legacyIp });
  return endpoint?.ip === source.ip && endpoint?.accessCode === source.accessCode;
}

function reconcileManagedCameraSources() {
  for (const source of cameraSources.values()) {
    if (source.managed && !isCurrentManagedCamera(source)) stopCameraSource(source.id);
  }
}

registerAccountIpc({
  ipcMain,
  getRuntime: getAccountRuntime,
  emit(channel, snapshot) {
    reconcileManagedCameraSources();
    sendRendererEvent(channel, snapshot);
  },
  reconcileConnections: reconcileAccountConnections,
  logger: console,
});

function clearWindowBoundsTimer() {
  if (!windowBoundsTimer) return;
  clearTimeout(windowBoundsTimer);
  windowBoundsTimer = null;
}

function clearWindowBoundsState() {
  clearWindowBoundsTimer();
  pendingWindowBounds = null;
}

function clearWindowBoundsLifecycle() {
  const cleanup = windowBoundsLifecycleCleanup;
  windowBoundsLifecycleCleanup = null;
  if (cleanup) cleanup();
}

function getWindowContentBounds(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    const [width, height] = win.getContentSize();
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

function sendWindowBoundsChanged(win, bounds) {
  if (!bounds || !win || win.isDestroyed()) return false;
  try {
    const webContents = win.webContents;
    if (!webContents || webContents.isDestroyed()) return false;
    webContents.send('window-bounds-changed', bounds);
    return true;
  } catch {
    return false;
  }
}

function scheduleWindowBoundsChanged(win) {
  const bounds = getWindowContentBounds(win);
  if (!bounds) return;

  pendingWindowBounds = bounds;
  clearWindowBoundsTimer();
  windowBoundsTimer = setTimeout(() => {
    windowBoundsTimer = null;
    const boundsToSend = pendingWindowBounds;
    pendingWindowBounds = null;
    sendWindowBoundsChanged(win, boundsToSend);
  }, 120);
}

function buildNotificationHeaders(target, body) {
  const headers = {
    'content-type': 'application/json',
    'user-agent': 'BambuMonitor/1.0',
    'x-bambu-monitor-provider': String(target.type || target.id || 'webhook'),
  };

  if (target.secret) {
    const signature = crypto
      .createHmac('sha256', String(target.secret))
      .update(body)
      .digest('hex');

    headers['x-bambu-monitor-signature'] = `sha256=${signature}`;
    headers['x-hub-signature-256'] = `sha256=${signature}`;
    headers[`x-${String(target.type || 'webhook').toLowerCase()}-signature`] = `sha256=${signature}`;
  }

  if (target.token) {
    headers.authorization = `Bearer ${target.token}`;
  }

  if (target.headers && typeof target.headers === 'object') {
    for (const [key, value] of Object.entries(target.headers)) {
      if (key && value !== undefined && value !== null) {
        headers[String(key).toLowerCase()] = String(value);
      }
    }
  }

  return headers;
}

function assertValidWebhookUrl(url) {
  const parsed = new URL(String(url || ''));
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Webhook URL must use http or https');
  }
  return parsed.toString();
}

function getLoginItemOptions(openAtLogin) {
  if (app.isPackaged) {
    return { openAtLogin };
  }

  return {
    openAtLogin,
    path: process.execPath,
    args: [app.getAppPath()],
  };
}

function getStartupEnabled() {
  try {
    return Boolean(app.getLoginItemSettings(getLoginItemOptions(true)).openAtLogin);
  } catch (err) {
    console.warn('Unable to read startup setting:', err.message);
    return false;
  }
}

function setStartupEnabled(enabled) {
  app.setLoginItemSettings(getLoginItemOptions(Boolean(enabled)));
  return getStartupEnabled();
}

function stopCameraProcesses() {
  for (const child of cameraProcesses) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-stopped ffmpeg processes.
    }
  }
  cameraProcesses.clear();
}

function stopChamberStream(id) {
  const entry = chamberStreams.get(id);
  if (!entry) return;
  chamberStreams.delete(id);
  if (entry.graceTimer) {
    clearTimeout(entry.graceTimer);
    entry.graceTimer = null;
  }
  try {
    entry.stream.stop();
  } catch {
    // Ignore cleanup races.
  }
}

function retireCameraSource(id) {
  const source = cameraSources.get(id);
  if (!source) return;
  cameraSources.delete(id);
  source.unwatch?.();
  source.studioSession?.close();
  stopChamberStream(id);
  for (const response of source.responses) response.destroy();
}

function stopCameraSource(id, expected) {
  const owns = (operation) => !expected || (operation
    && operation.operationId === expected.operationId && operation.sender === expected.sender);
  if (owns(cameraStarts.get(id))) cameraStarts.delete(id);
  if (owns(cameraSources.get(id)?.operation)) retireCameraSource(id);
}

function stopAllCameraSources() {
  cameraStarts.clear();
  for (const id of cameraSources.keys()) retireCameraSource(id);
  stopCameraProcesses();
}

function retainChamberStream(entry) {
  entry.clients += 1;
  if (entry.graceTimer) {
    clearTimeout(entry.graceTimer);
    entry.graceTimer = null;
  }
}

function releaseChamberStream(source, entry) {
  entry.clients -= 1;
  if (entry.clients <= 0 && !entry.graceTimer && chamberStreams.get(source.id) === entry) {
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (entry.clients <= 0 && chamberStreams.get(source.id) === entry) {
        stopChamberStream(source.id);
      }
    }, 20000);
  }
}

function getChamberStream(source) {
  const key = `${source.id}|${source.ip}|${source.accessCode}`;
  let entry = chamberStreams.get(source.id);

  if (entry && entry.key !== key) {
    stopChamberStream(source.id);
    entry = null;
  }

  if (!entry) {
    const stream = new ChamberImageStream({
      host: source.ip,
      accessCode: source.accessCode,
    });
    stream.on('error', (error) => {
      console.warn(`[Camera ${source.id}] chamber-image error: ${error?.message || error}`);
    });
    stream.on('warn', (warning) => {
      console.warn(`[Camera ${source.id}] chamber-image warning: ${warning}`);
    });
    entry = { key, stream, clients: 0, graceTimer: null, latestFrame: null };
    stream.on('frame', (jpeg) => {
      entry.latestFrame = { jpeg, frameId: crypto.randomUUID() };
    });
    chamberStreams.set(source.id, entry);
    stream.start();
  }

  return entry;
}

function writeMjpegFrame(res, boundary, jpeg) {
  res.write(`--${boundary}\r\n`);
  res.write('Content-Type: image/jpeg\r\n');
  res.write(`Content-Length: ${jpeg.length}\r\n\r\n`);
  res.write(jpeg);
  res.write('\r\n');
}

function handleChamberImageRequest(source, req, res) {
  if (!source.ip || !source.accessCode) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('missing printer IP or access code');
    return;
  }

  const boundary = 'bambuframe';
  const entry = getChamberStream(source);
  retainChamberStream(entry);

  res.writeHead(200, {
    'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
    'cache-control': 'no-store, no-cache, must-revalidate, private',
    pragma: 'no-cache',
    connection: 'close',
    'access-control-allow-origin': '*',
  });

  const onFrame = (jpeg) => {
    // Drop frames for slow clients instead of buffering them without bound.
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) writeMjpegFrame(res, boundary, jpeg);
  };

  if (entry.stream.lastFrame && isCameraFrameFresh(entry.stream.lastFrameAt)) onFrame(entry.stream.lastFrame);
  entry.stream.on('frame', onFrame);

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    entry.stream.removeListener('frame', onFrame);
    releaseChamberStream(source, entry);
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
}

function handleChamberFrameRequest(source, _req, res) {
  if (!source.ip || !source.accessCode) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('missing printer IP or access code');
    return;
  }

  const entry = getChamberStream(source);
  // Snapshot polling keeps the shared stream retained; the grace timer after the
  // last release is what finally frees the printer's single chamber-image slot.
  retainChamberStream(entry);
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    releaseChamberStream(source, entry);
  };
  res.on('close', releaseOnce);

  const sendFrame = (frame) => {
    if (!frame || res.destroyed || res.writableEnded) return;
    const { jpeg, frameId } = frame;
    res.writeHead(200, {
      'content-type': 'image/jpeg',
      'content-length': jpeg.length,
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      pragma: 'no-cache',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'X-Bambu-Frame-Id',
      'x-bambu-frame-id': frameId,
    });
    res.end(jpeg);
  };

  if (entry.latestFrame && isCameraFrameFresh(entry.stream.lastFrameAt)) {
    sendFrame(entry.latestFrame);
    return;
  }

  const cleanup = () => {
    clearTimeout(timeout);
    entry.stream.removeListener('frame', onFrame);
  };
  const onFrame = () => {
    cleanup();
    sendFrame(entry.latestFrame);
  };
  const timeout = setTimeout(() => {
    cleanup();
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('timed out waiting for camera frame');
    }
  }, 4000);

  entry.stream.once('frame', onFrame);
  res.on('close', cleanup);
}

function handleRtspCameraRequest(source, req, res) {
  if (!source?.url) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('camera source not registered');
    return;
  }


  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-rtsp_transport', 'tcp',
    '-i', source.url,
    '-an',
    '-vf', 'fps=4,scale=640:-1',
    '-q:v', '6',
    '-f', 'mpjpeg',
    '-boundary_tag', 'ffmpeg',
    'pipe:1',
  ];

  let responded = false;
  const child = spawn('ffmpeg', args, { windowsHide: true });
  cameraProcesses.add(child);

  const cleanup = () => {
    if (!cameraProcesses.delete(child)) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore process cleanup races.
    }
  };

  child.on('error', (err) => {
    cleanup();
    if (!responded) {
      responded = true;
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'ffmpeg is not installed or not in PATH' : err.message);
    }
  });

  child.stderr.on('data', (chunk) => {
    console.warn(`[Camera ${source.id}] ${chunk.toString().trim()}`);
  });

  child.stdout.once('data', (chunk) => {
    if (res.destroyed) {
      cleanup();
      return;
    }

    responded = true;
    res.writeHead(200, {
      'content-type': 'multipart/x-mixed-replace;boundary=ffmpeg',
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      pragma: 'no-cache',
      connection: 'close',
      'access-control-allow-origin': '*',
    });
    res.write(chunk);
    child.stdout.pipe(res);
  });

  child.on('close', () => {
    cameraProcesses.delete(child);
    if (!responded && !res.destroyed) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('camera stream closed before video data was received');
      return;
    }
    if (!res.destroyed) res.end();
  });

  req.on('close', cleanup);
  res.on('close', cleanup);
}

function getCameraRequestSource(requestUrl, encodedId) {
  const source = cameraSources.get(decodeURIComponent(encodedId));
  const revision = requestUrl.searchParams.get('v');
  if (source?.mode === 'studio-mjpeg') return undefined;
  return revision === null || revision === source?.revision ? source : undefined;
}

function trackCameraResponse(source, res) {
  source.responses.add(res);
  res.once('close', () => source.responses.delete(res));
}

function studioFrameOrigin({ sender, senderFrame } = {}) {
  if (!mainWindow || mainWindow.isDestroyed() || sender !== mainWindow.webContents
    || sender.isDestroyed() || senderFrame !== sender.mainFrame || !studioWindowPage) return null;
  try {
    const page = new URL(studioWindowPage);
    const frame = new URL(senderFrame.url);
    if (page.protocol !== frame.protocol || page.host !== frame.host || frame.username || frame.password) return null;
    if (page.protocol === 'file:' && !page.host) {
      const expected = path.join(__dirname, '../dist/index.html');
      // Chromium and Node may encode the same Windows path differently (for example, "~").
      if (path.resolve(fileURLToPath(page)) === expected && path.resolve(fileURLToPath(frame)) === expected) return 'null';
    }
    if (!app.isPackaged && ['http:', 'https:'].includes(page.protocol)
      && page.pathname === frame.pathname
      && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)) return page.origin;
  } catch { /* An unavailable or untrusted renderer cannot own the source. */ }
  return null;
}

function studioDeviceAccounts(id) {
  return getAccountRuntime().getStudioCameraOwnerIds(id);
}

function isCurrentStudioBinding(source) {
  if (studioFrameOrigin(source.operation) !== source.origin) return false;
  return studioDeviceAccounts(source.id).some((accountId) => source.accountIds.includes(accountId));
}

function watchStudioOwner(operation, lost) {
  const { sender } = operation;
  const onNavigate = (details, _url, isInPlace, isMainFrame) => {
    if ((details?.isMainFrame ?? isMainFrame) && !(details?.isSameDocument ?? isInPlace)) lost();
  };
  sender.on('did-start-navigation', onNavigate);
  sender.on('render-process-gone', lost);
  sender.on('destroyed', lost);
  return () => {
    sender.removeListener('did-start-navigation', onNavigate);
    sender.removeListener('render-process-gone', lost);
    sender.removeListener('destroyed', lost);
  };
}

async function startStudioCamera(event, payload) {
  const fail = (code, error) => ({ success: false, code, error });
  if (process.platform !== 'win32') return fail('STUDIO_UNSUPPORTED', 'Studio Go Live 接入目前仅支持 Windows。');
  const operation = { sender: event?.sender, senderFrame: event?.senderFrame, operationId: payload.operationId, studio: true };
  const origin = studioFrameOrigin(operation);
  if (origin === null || typeof operation.operationId !== 'string' || !/^[\w-]{1,128}$/.test(operation.operationId)) {
    return fail('STUDIO_NOT_AUTHORIZED', '请从 BambuMonitor 主窗口为目标打印机启用 Studio 来源。');
  }
  const id = typeof payload.serialNumber === 'string' ? payload.serialNumber.trim().toUpperCase() : '';
  const accountIds = /^[A-Z0-9_-]{1,128}$/.test(id) ? studioDeviceAccounts(id) : [];
  if (!accountIds.length) return fail('STUDIO_DEVICE_NOT_BOUND', '这台打印机未绑定到当前 BambuMonitor 帐号。');
  if ([...cameraSources.values()].some((source) => source.mode === 'studio-mjpeg' && source.id !== id)
    || [...cameraStarts].some(([key, pending]) => pending.studio && key !== id)) {
    return fail('STUDIO_SOURCE_IN_USE', 'Studio 一次只输出一台打印机。请先停止原来的 Studio 来源。');
  }

  cameraStarts.set(id, operation);
  const unwatch = watchStudioOwner(operation, () => stopCameraSource(id, operation));
  let keepWatch = false;
  try {
    const input = await readStudioSdp(app.getPath('appData'));
    const executable = await findStudioDecoder();
    const port = await ensureCameraServer();
    const binding = { id, origin, operation, accountIds };
    if (cameraStarts.get(id) !== operation || !isCurrentStudioBinding(binding)) {
      return fail('CAMERA_START_SUPERSEDED', 'Studio 摄像头连接已取消。');
    }
    retireCameraSource(id);
    const revision = crypto.randomUUID();
    const key = crypto.randomBytes(32).toString('hex');
    const source = { ...binding, managed: true, mode: 'studio-mjpeg', revision, key, unwatch, responses: new Set() };
    source.studioSession = studioCameraHub.createSession({
      revision, input, executable,
      authorized: () => cameraSources.get(id) === source && isCurrentStudioBinding(source),
    });
    cameraSources.set(id, source);
    keepWatch = true;
    return {
      success: true, mode: 'studio-mjpeg', initialStatus: 'waiting',
      initialTimeoutMs: STUDIO_INITIAL_TIMEOUT_MS,
      url: 'http://127.0.0.1:' + port + '/studio-camera/' + encodeURIComponent(id) + '?v=' + revision,
      requestHeaders: { [STUDIO_HEADER]: key },
    };
  } catch (error) {
    if (['STUDIO_TOOL_MISSING', 'STUDIO_SDP_INVALID', 'STUDIO_DECODER_MISSING'].includes(error?.code)) {
      return fail(error.code, error.message);
    }
    return fail('STUDIO_DECODER_FAILED', '无法准备 Studio 视频。请检查直播工具与 FFmpeg，然后重试。');
  } finally {
    if (!keepWatch) unwatch();
    if (cameraStarts.get(id) === operation) cameraStarts.delete(id);
  }
}

function handleStudioCameraRequest(req, res, requestUrl, parts) {
  const unavailable = () => {
    res.writeHead(404, { 'cache-control': 'no-store' });
    res.end();
  };
  const [, id] = parts;
  const source = parts.length === 2 && cameraSources.get(id);
  const host = '127.0.0.1:' + cameraServerPort;
  const origin = req.headers?.origin;
  // Packaged Chromium's file page may omit Origin on GET. The revision and
  // session key still authenticate every GET; an explicit foreign Origin is denied.
  const originMatches = origin === source?.origin || (
    req.method === 'GET' && origin === undefined && source?.origin === 'null'
  );
  if (req.socket?.remoteAddress !== '127.0.0.1' || req.headers?.host !== host
    || source?.mode !== 'studio-mjpeg' || requestUrl.searchParams.size !== 1
    || requestUrl.searchParams.get('v') !== source.revision || !originMatches) {
    return unavailable();
  }
  if (!isCurrentStudioBinding(source)) {
    retireCameraSource(id);
    return unavailable();
  }

  const headers = {
    'access-control-allow-origin': source.origin,
    'access-control-expose-headers': 'X-Bambu-Source-Id, X-Bambu-Camera-Code',
    vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  };
  if (req.method === 'OPTIONS') {
    if (req.headers['access-control-request-method'] !== 'GET'
      || req.headers['access-control-request-headers']?.trim().toLowerCase() !== STUDIO_HEADER.toLowerCase()) return unavailable();
    res.writeHead(204, {
      ...headers,
      'cache-control': 'no-store',
      'access-control-allow-methods': 'GET',
      'access-control-allow-headers': STUDIO_HEADER,
    });
    res.end();
    return;
  }
  const provided = req.headers[STUDIO_HEADER.toLowerCase()];
  if (req.method !== 'GET' || typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)
    || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(source.key))) return unavailable();
  source.studioSession.subscribe(res, headers);
}

function handleCameraRequest(req, res) {
  const requestUrl = new URL(req.url, 'http://127.0.0.1');
  const parts = requestUrl.pathname.split('/').filter(Boolean);
  if (parts[0] === 'studio-camera') return handleStudioCameraRequest(req, res, requestUrl, parts);

  if (req.method === 'GET' && requestUrl.pathname === '/camera-debug') {
    const now = Date.now();
    const sources = Array.from(cameraSources.values()).filter((source) => source.mode !== 'studio-mjpeg').map((source) => {
      const entry = chamberStreams.get(source.id);
      const stream = entry?.stream;
      return {
        id: source.id,
        name: source.name,
        ip: source.ip,
        mode: source.mode || 'rtsps',
        hasFrame: Boolean(stream?.lastFrame),
        frameCount: stream?.frameCount || 0,
        lastFrameAgeMs: stream?.lastFrameAt ? now - stream.lastFrameAt : null,
        clients: entry?.clients || 0,
      };
    });

    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({ sources }, null, 2));
    return;
  }

  if (req.method !== 'GET' || parts[0] !== 'camera' || !parts[1]) {
    if (req.method === 'GET' && parts[0] === 'camera-frame' && parts[1]) {
      const frameSource = getCameraRequestSource(requestUrl, parts[1]);
      if (!frameSource) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('camera source not registered');
        return;
      }
      if (frameSource.mode !== 'chamber-image') {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('snapshot frames are only available for chamber-image cameras');
        return;
      }
      trackCameraResponse(frameSource, res);
      handleChamberFrameRequest(frameSource, req, res);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }

  const source = getCameraRequestSource(requestUrl, parts[1]);
  if (!source) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('camera source not registered');
    return;
  }

  trackCameraResponse(source, res);
  if (source.mode === 'chamber-image') {
    handleChamberImageRequest(source, req, res);
    return;
  }

  handleRtspCameraRequest(source, req, res);
}

async function ensureCameraServer() {
  if (cameraServer && cameraServerPort) return cameraServerPort;
  if (cameraServerPromise) return cameraServerPromise;

  const server = http.createServer(handleCameraRequest);
  server.on('clientError', (_err, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  cameraServer = server;

  cameraServerPromise = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      cameraServerPort = Number(address?.port || 0);
      server.off('error', reject);
      server.on('error', (err) => {
        console.warn(`[Camera] local camera server error: ${err?.message || err}`);
      });
      resolve(cameraServerPort);
    });
  });

  try {
    return await cameraServerPromise;
  } catch (err) {
    if (cameraServer === server) {
      cameraServer = null;
      cameraServerPort = 0;
    }
    throw err;
  } finally {
    cameraServerPromise = null;
  }
}

function closeCameraServer() {
  stopAllCameraSources();

  if (cameraServer) {
    try {
      cameraServer.close();
    } catch {
      // Ignore shutdown races.
    }
  }

  cameraServer = null;
  cameraServerPort = 0;
}

function getIconPath() {
  const isDev = !app.isPackaged;
  if (isDev) {
    return path.join(__dirname, '../public/tray-icon.png');
  }
  return path.join(__dirname, '../dist/tray-icon.png');
}

function updateTrayMenu() {
  if (!tray) return;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: mainWindow && mainWindow.isVisible() ? '隐藏窗口' : '显示窗口',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          bringWindowToFront();
        }
      },
    },
    {
      label: isAlwaysOnTop ? '取消置顶' : '窗口置顶',
      click: () => {
        deferWindowActivation = false;
        setAlwaysOnTop(!isAlwaysOnTop);
      },
    },
    {
      label: isMouseLocked ? '解除锁定' : '锁定点击',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        setMouseLock(!isMouseLocked);
      },
    },
    {
      label: '透明度',
      submenu: OPACITY_PRESETS.map((value) => ({
        label: `${Math.round(value * 100)}%`,
        type: 'radio',
        checked: Math.abs(windowOpacity - value) < 0.001,
        click: () => {
          setWindowOpacity(value);
        },
      })),
    },
    {
      label: '开机自启动',
      type: 'checkbox',
      checked: getStartupEnabled(),
      click: (menuItem) => {
        setStartupEnabled(menuItem.checked);
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);

  tray.setContextMenu(contextMenu);
}

function setWindowOpacity(opacity) {
  const nextOpacity = Number(opacity);
  if (!Number.isFinite(nextOpacity)) return;
  windowOpacity = Math.min(1, Math.max(0.5, nextOpacity));
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setOpacity(windowOpacity);
    if (mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-opacity-changed', windowOpacity);
    }
  }
  updateTrayMenu();
}

function bringWindowToFront({ focus = true } = {}) {
  if (!mainWindow || mainWindow.isDestroyed() || (deferWindowActivation && !focus)) return;
  deferWindowActivation = false;

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }

  if (isAlwaysOnTop) {
    try {
      mainWindow.setAlwaysOnTop(false);
      mainWindow.setAlwaysOnTop(true, process.platform === 'win32' ? 'screen-saver' : 'floating');
    } catch {
      mainWindow.setAlwaysOnTop(true);
    }
  }

  try {
    mainWindow.moveTop();
  } catch {
    // Some platforms do not expose moveTop for every window state.
  }

  if (focus) {
    try {
      mainWindow.focus();
    } catch {
      // Ignore OS focus-stealing prevention.
    }
  }
}

function setAlwaysOnTop(flag) {
  isAlwaysOnTop = !!flag;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!deferWindowActivation) {
      try {
        mainWindow.setAlwaysOnTop(isAlwaysOnTop, process.platform === 'win32' ? 'screen-saver' : 'floating');
      } catch {
        mainWindow.setAlwaysOnTop(isAlwaysOnTop);
      }
      if (isAlwaysOnTop) {
        bringWindowToFront();
      }
    }
    if (mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('always-on-top-changed', isAlwaysOnTop);
    }
  }
  updateTrayMenu();
}

function setMouseLock(lockFlag) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const nextLocked = !!lockFlag;
  isMouseLocked = nextLocked;
  mainWindow.setIgnoreMouseEvents(nextLocked, nextLocked ? { forward: true } : undefined);
  if (mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('lock-status-changed', nextLocked);
  }
  updateTrayMenu();
}

function createWindow(startupMode) {
  isAppQuitRequested = false;
  deferWindowActivation = Boolean(startupMode);
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const isDev = !app.isPackaged;

  mainWindow = new BrowserWindow({
    ...getMainWindowOptions({
      width: 400,
      height: 580,
      x: Math.round(width / 2 - 200),
      y: Math.round(height / 2 - 290),
    }),
    show: !deferWindowActivation,
    alwaysOnTop: isAlwaysOnTop && !deferWindowActivation,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      devTools: isDev,
    },
  });

  const windowForBoundsEvents = mainWindow;
  if (deferWindowActivation) {
    // Renderer startup applies the saved pin and bounds before any user interaction.
    mainWindow.once('focus', () => {
      if (!deferWindowActivation) return;
      deferWindowActivation = false;
      setAlwaysOnTop(isAlwaysOnTop);
    });
  }
  if (startupMode === '--show-inactive') {
    mainWindow.once('ready-to-show', () => {
      if (!deferWindowActivation || windowForBoundsEvents.isDestroyed()) return;
      windowForBoundsEvents.showInactive();
      updateTrayMenu();
    });
  }

  const startUrl = process.env.ELECTRON_START_URL || (!app.isPackaged
    ? 'http://localhost:5173'
    : `file://${path.join(__dirname, '../dist/index.html')}`);

  studioWindowPage = startUrl;
  mainWindow.loadURL(startUrl);
  setWindowOpacity(windowOpacity);
  setAlwaysOnTop(isAlwaysOnTop);

  if (mainWindow.removeMenu) {
    mainWindow.removeMenu();
  }

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toUpperCase();
      const ctrlOrCmd = input.control || input.meta;
      const blocked = key === 'F12'
        || (ctrlOrCmd && input.shift && ['I', 'J', 'C'].includes(key))
        || (ctrlOrCmd && key === 'R');

      if (blocked) {
        event.preventDefault();
      }
    });
  }

  mainWindow.webContents.on('did-finish-load', () => {
    setMouseLock(false);
  });

  clearWindowBoundsLifecycle();
  const boundsWebContents = windowForBoundsEvents.webContents;
  const closeHandshake = createWindowBoundsCloseHandshake({
    requestIdFactory: () => crypto.randomUUID(),
    sendRequest: (sender, payload) => {
      if (sender !== boundsWebContents || sender.isDestroyed()) return;
      sender.send('window-bounds-save-request', payload);
    },
    continueClose: () => {
      if (isAppQuitRequested) {
        app.quit();
        return;
      }
      if (!windowForBoundsEvents.isDestroyed()) {
        windowForBoundsEvents.close();
      }
    },
    timeoutMs: 300,
  });
  const handleWindowResize = () => {
    if (closeHandshake.isWaiting() || closeHandshake.shouldAllowClose()) return;
    scheduleWindowBoundsChanged(windowForBoundsEvents);
  };
  const handleWindowClose = (event) => {
    if (closeHandshake.shouldAllowClose()) return;
    if (closeHandshake.isWaiting()) {
      event.preventDefault();
      return;
    }

    const finalBounds = getWindowContentBounds(windowForBoundsEvents) || pendingWindowBounds;
    if (!finalBounds || boundsWebContents.isDestroyed()) {
      clearWindowBoundsState();
      return;
    }

    event.preventDefault();
    clearWindowBoundsState();
    closeHandshake.begin(boundsWebContents, finalBounds);
  };
  const handleWindowBoundsSaveAck = (event, payload) => {
    if (event.sender !== boundsWebContents || boundsWebContents.isDestroyed()) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    if (typeof payload.requestId !== 'string') return;
    closeHandshake.acknowledge(event.sender, payload.requestId);
  };
  let lifecycleDisposed = false;
  const cleanupWindowBoundsLifecycle = () => {
    if (lifecycleDisposed) return;
    lifecycleDisposed = true;
    windowForBoundsEvents.removeListener('resize', handleWindowResize);
    windowForBoundsEvents.removeListener('close', handleWindowClose);
    ipcMain.removeListener('window-bounds-save-ack', handleWindowBoundsSaveAck);
    closeHandshake.dispose();
    clearWindowBoundsState();
  };
  windowBoundsLifecycleCleanup = cleanupWindowBoundsLifecycle;
  ipcMain.on('window-bounds-save-ack', handleWindowBoundsSaveAck);
  mainWindow.on('resize', handleWindowResize);
  mainWindow.on('close', handleWindowClose);

  mainWindow.once('closed', () => {
    if (windowBoundsLifecycleCleanup === cleanupWindowBoundsLifecycle) {
      clearWindowBoundsLifecycle();
    } else {
      cleanupWindowBoundsLifecycle();
    }
    if (mainWindow === windowForBoundsEvents) {
      mainWindow = null;
    }
  });

  if (!tray) {
    const iconPath = getIconPath();
    const icon = nativeImage.createFromPath(iconPath);
    tray = new Tray(icon);
    tray.setToolTip('打印机监控');
    updateTrayMenu();

    tray.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        bringWindowToFront();
      }
      updateTrayMenu();
    });
  }
}

app.on('ready', () => {
  if (!ownsSingleInstanceLock) return;
  const startupMode = isPackagedWindows
    ? process.argv.find((arg) => arg === '--show-inactive' || arg === '--start-in-tray')
      || (initialStudioPrinterName ? '--show-inactive' : undefined)
    : undefined;
  createWindow(startupMode);

  globalShortcut.register('CommandOrControl+Shift+L', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    setMouseLock(!isMouseLocked);
  });

  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('toggle-layout');
    }
  });
});

app.on('before-quit', () => {
  isAppQuitRequested = true;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  clearWindowBoundsLifecycle();
  clearWindowBoundsState();
  isAppQuitRequested = false;
  globalShortcut.unregisterAll();
  void mqttConnectionManager.shutdown();
  closeCameraServer();
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
});

ipcMain.on('set-ignore-mouse-events', (_event, ignore) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  setMouseLock(!!ignore);
});

ipcMain.on('toggle-always-on-top', (_event, flag) => {
  setAlwaysOnTop(flag);
});

ipcMain.on('set-window-opacity', (_event, opacity) => {
  setWindowOpacity(opacity);
});

ipcMain.on('resize-me', (event, bounds) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  try {
    const currentSize = win.getContentSize();
    const display = screen.getDisplayMatching(win.getBounds());
    const workArea = display?.workAreaSize || screen.getPrimaryDisplay().workAreaSize;
    const resizeBounds = withCurrentWindowSize(bounds, currentSize);
    const { width, height, minWidth, minHeight } = clampWindowSize(resizeBounds, workArea);

    win.setMinimumSize(minWidth, minHeight);
    win.setContentSize(width, height, true);
  } catch (error) {
    console.warn('Unable to apply window bounds:', error?.message || error);
    return;
  }
  if (isAlwaysOnTop) {
    bringWindowToFront({ focus: false });
  }
});

ipcMain.on('window-minimize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.minimize();
});

ipcMain.on('window-close', () => {
  app.quit();
});

ipcMain.on('app-quit', () => {
  app.quit();
});

ipcMain.handle('startup-get', async () => ({
  success: true,
  enabled: getStartupEnabled(),
}));

ipcMain.handle('startup-set', async (_event, { enabled }) => {
  try {
    return {
      success: true,
      enabled: setStartupEnabled(enabled),
    };
  } catch (err) {
    return { success: false, error: err.message || '设置开机启动失败' };
  }
});

ipcMain.handle('camera-take-startup-printer', (event) => {
  if (!studioStartupPrinterName || studioFrameOrigin(event) === null) return '';
  const selected = studioStartupPrinterName;
  studioStartupPrinterName = '';
  return selected;
});

ipcMain.handle('camera-start', async (event, payload = {}) => {
  if (payload?.source === 'bambu-studio') return startStudioCamera(event, payload);
  let id;
  let operation;
  try {
    let runtime;
    const connectionPayload = resolveManagedCameraPayload(() => {
      runtime = getAccountRuntime();
      return runtime;
    }, payload);
    id = String(
      connectionPayload.serialNumber
      || connectionPayload.cloudId
      || connectionPayload.id
      || connectionPayload.ip
      || '',
    ).trim();
    const mode = isChamberImageCamera(connectionPayload) ? 'chamber-image' : 'rtsps';
    const streamUrl = mode === 'rtsps' ? buildBambuRtspUrl(connectionPayload) : '';

    if (!id || !connectionPayload.ip || !connectionPayload.accessCode || (mode === 'rtsps' && !streamUrl)) {
      return { success: false, error: '缺少打印机 IP 或访问码，无法打开摄像头' };
    }

    const managed = Boolean(runtime?.hasManagedDevice(id));
    const endpoint = { id, legacyIp: payload.legacyIp, ip: connectionPayload.ip, accessCode: connectionPayload.accessCode };
    operation = { operationId: payload.operationId, sender: event?.sender };
    cameraStarts.set(id, operation);
    const port = await ensureCameraServer();
    if (cameraStarts.get(id) !== operation || event?.sender?.isDestroyed?.()
      || (managed && !isCurrentManagedCamera(endpoint))) {
      return { success: false, code: 'CAMERA_START_SUPERSEDED' };
    }
    retireCameraSource(id);
    const revision = crypto.randomUUID();
    cameraSources.set(id, {
      ...endpoint,
      managed,
      operation,
      revision,
      responses: new Set(),
      name: connectionPayload.name || id,
      model: connectionPayload.model || '',
      modelCode: connectionPayload.modelCode || '',
      mode,
      url: streamUrl,
    });

    return {
      success: true,
      url: `http://127.0.0.1:${port}/camera/${encodeURIComponent(id)}?v=${revision}`,
      snapshotUrl: mode === 'chamber-image'
        ? `http://127.0.0.1:${port}/camera-frame/${encodeURIComponent(id)}?v=${revision}`
        : '',
      mode: mode === 'chamber-image' ? 'chamber-image-mjpeg' : 'rtsps-mjpeg',
    };
  } catch (err) {
    return { success: false, error: err.message || '打开摄像头失败' };
  } finally {
    if (operation && cameraStarts.get(id) === operation) cameraStarts.delete(id);
  }
});

ipcMain.handle('camera-stop', async (event, { serialNumber, id, operationId } = {}) => {
  const key = String(serialNumber || id || '').trim();
  if (key) stopCameraSource(key, { operationId, sender: event?.sender });
  return { success: true };
});

ipcMain.handle('camera-stop-all', async () => {
  stopAllCameraSources();
  return { success: true };
});

ipcMain.handle('scan-printers', async () => {
  try {
    return await scanBambuPrinters({ logger: console });
  } catch (err) {
    throw new Error(err.message || '扫描打印机失败');
  }
});

ipcMain.handle('notification-send', async (_event, { targets = [], payload }) => {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { success: false, error: 'No notification targets configured', results: [] };
  }

  const body = JSON.stringify(payload || {});
  const results = [];

  for (const target of targets) {
    const result = {
      id: target?.id || target?.name || 'webhook',
      name: target?.name || target?.id || 'Webhook',
      success: false,
    };

    try {
      const url = assertValidWebhookUrl(target?.url);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: buildNotificationHeaders(target || {}, body),
          body,
          signal: controller.signal,
        });

        result.status = response.status;
        result.success = response.ok;
        if (!response.ok) {
          result.error = await response.text().catch(() => response.statusText);
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      result.error = err?.message || 'Notification failed';
    }

    results.push(result);
  }

  return {
    success: results.some((result) => result.success),
    results,
  };
});

ipcMain.handle('mqtt-connect', async (_event, payload = {}) => {
  try {
    const connectionPayload = resolveManagedMqttPayload(getAccountRuntime, payload);
    return connectMqttForRenderer(mqttConnectionManager, connectionPayload, console);
  } catch (err) {
    return { success: false, error: err.message || '无法读取已保存的打印机连接信息' };
  }
});

ipcMain.handle('mqtt-disconnect', async (_event, { serialNumber } = {}) => {
  return mqttConnectionManager.disconnect(serialNumber);
});

ipcMain.handle('mqtt-disconnect-all', async () => {
  return mqttConnectionManager.shutdown();
});
