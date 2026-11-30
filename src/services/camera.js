const CAMERA_CONFIG_KEY = 'bambu_camera_settings';
export const STUDIO_CAMERA_SOURCE = 'bambu-studio';
export const STUDIO_CAMERA_MODE = 'studio-mjpeg';
export const STUDIO_CAMERA_LABEL = 'Studio 当前直播';
export const STUDIO_CAMERA_SESSION_HEADER = 'X-Bambu-Camera-Session';

export function getStudioMjpegRequest(stream) {
  const session = stream?.requestHeaders?.[STUDIO_CAMERA_SESSION_HEADER];
  if (stream?.mode !== STUDIO_CAMERA_MODE || typeof stream.url !== 'string'
    || typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session)) return null;
  try {
    const url = new URL(stream.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
      || !url.pathname.startsWith('/studio-camera/') || url.hash) return null;
  } catch {
    return null;
  }
  const timeoutMs = stream.initialTimeoutMs;
  return {
    requestHeaders: { [STUDIO_CAMERA_SESSION_HEADER]: session },
    initialTimeoutMs: Number.isInteger(timeoutMs) && timeoutMs >= 8000 && timeoutMs <= 90_000 ? timeoutMs : undefined,
  };
}

export function studioCameraErrorMessage(code) {
  switch (code) {
    case 'STUDIO_UNSUPPORTED': return 'Studio Go Live 接入目前仅支持 Windows。';
    case 'STUDIO_NOT_AUTHORIZED': return '请从 BambuMonitor 主窗口启用 Studio 当前直播。';
    case 'STUDIO_DEVICE_NOT_BOUND': return '这台打印机未绑定到当前 BambuMonitor 账号。';
    case 'STUDIO_SOURCE_IN_USE': return 'Studio 当前直播已被占用。请停止原直播来源后重试。';
    case 'STUDIO_NO_FRAMES': return '未收到 Studio 直播首帧，请确认已在本机 Bambu Studio 为目标设备开启 Go Live。';
    case 'STUDIO_STALE': return 'Studio 直播画面已中断，请重试。';
    case 'STUDIO_PORT_IN_USE': return 'Studio 直播端口正被其他程序占用，请释放端口后重试。';
    case 'STUDIO_TOOL_MISSING': return '未找到本机 Bambu Studio 的直播组件。';
    case 'STUDIO_SDP_INVALID': return '本机 Bambu Studio 的直播配置不可用。';
    case 'STUDIO_DECODER_MISSING': return '本机缺少可用的 Studio 直播解码器。';
    case 'STUDIO_DECODER_FAILED': return 'Studio 直播解码失败，请重试。';
    case 'STUDIO_TOO_MANY_VIEWERS': return 'Studio 直播预览过多，请关闭不用的预览后重试。';
    default: return '暂时无法接入 Studio 当前直播，请重试。';
  }
}

export function createDefaultCameraConfig() {
  return {
    autoOpen: false,
    customUrls: {},
  };
}

export function mergeCameraConfig(current = createDefaultCameraConfig(), incoming = {}) {
  const value = incoming?.studioPrinterKey ?? current?.studioPrinterKey;
  const studioPrinterKey = typeof value === 'string' ? value.trim() : '';
  return {
    autoOpen: Boolean(incoming?.autoOpen ?? current?.autoOpen),
    customUrls: incoming?.customUrls && typeof incoming.customUrls === 'object'
      ? { ...incoming.customUrls }
      : { ...(current?.customUrls || {}) },
    ...(studioPrinterKey ? { studioPrinterKey } : {}),
  };
}

export function buildServerCameraConfig(config = {}) {
  const { autoOpen, customUrls } = mergeCameraConfig(createDefaultCameraConfig(), config);
  return { autoOpen, customUrls };
}

export function hasStudioCameraSupport(runtime, environment = globalThis) {
  if (runtime?.kind !== 'electron' || runtime.capabilities?.serverSettings) return false;
  const api = environment.window?.bambuApi;
  const enabled = runtime.capabilities?.studioCamera ?? api?.camera?.studioSupported;
  if (typeof enabled === 'boolean') return enabled;
  if (!api?.isElectron || typeof api.camera?.start !== 'function') return false;
  if (typeof api.platform === 'string') return api.platform === 'win32';
  const platform = environment.navigator?.userAgentData?.platform || environment.navigator?.platform || '';
  return /^Win/i.test(platform);
}

let studioStartupNameTaken = false;

export function takeStudioStartupPrinterName() {
  const camera = globalThis.window?.bambuApi?.camera;
  if (studioStartupNameTaken || typeof camera?.takeStartupPrinterName !== 'function') return undefined;
  studioStartupNameTaken = true;
  return camera.takeStartupPrinterName();
}

export function buildPrinterCameraSource(runtime, config, printer, { preview = false } = {}) {
  const key = getPrinterCameraKey(printer);
  const isElectron = runtime?.kind === 'electron';
  const name = printer.name || '';
  if (!preview && key && key === config?.studioPrinterKey && hasStudioCameraSupport(runtime)) {
    // Studio owns the feed. Local connection and custom URL changes are irrelevant until unbound.
    return { key, name, source: STUDIO_CAMERA_SOURCE };
  }
  const customUrl = getCustomCameraUrl(config, printer);
  return {
    key,
    name,
    cloudId: printer.cloudId || '',
    model: printer.model || printer.modelCode || '',
    modelCode: printer.modelCode || '',
    ip: printer.ip || '',
    hasLocalAddress: Boolean(printer.hasLocalAddress),
    accessCode: printer.accessCode || '',
    customUrl,
    cameraEndpointRevision: isElectron && !customUrl ? printer.cameraEndpointRevision || '' : '',
    legacyCameraIp: isElectron && !customUrl ? printer.legacyCameraIp || '' : '',
    preview,
    useLocalCustomUrl: isElectron,
    cameraMode: getCameraTransport(printer),
    autoCameraSupported: isAutoCameraSupported(printer),
    serverManaged: isServerManagedCameraSource(runtime, runtime?.capabilities),
  };
}

export function buildCameraStartPayload(runtime, source = {}) {
  const serialNumber = source.key || source.serialNumber || '';
  if (runtime?.kind !== 'electron') return { serialNumber };
  if (source.source === STUDIO_CAMERA_SOURCE) {
    return hasStudioCameraSupport(runtime) ? { serialNumber, source: STUDIO_CAMERA_SOURCE } : { serialNumber };
  }
  if (runtime?.accounts) {
    return {
      serialNumber,
      ...(source.legacyCameraIp ? { legacyIp: source.legacyCameraIp } : {}),
    };
  }
  return {
    serialNumber,
    cloudId: source.cloudId,
    name: source.name,
    model: source.model,
    modelCode: source.modelCode,
    cameraMode: source.cameraMode,
    ip: source.ip,
    accessCode: source.accessCode,
  };
}

export function isServerManagedCameraSource(runtime, capabilities = {}) {
  return Boolean(capabilities.serverSettings || runtime?.accounts);
}

function readStoredCameraConfig() {
  try {
    const stored = JSON.parse(localStorage.getItem(CAMERA_CONFIG_KEY) || 'null');
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

export function getCameraConfig() {
  return mergeCameraConfig(undefined, readStoredCameraConfig());
}

export function saveCameraConfig(config, { studioBindingOnly = false } = {}) {
  if (typeof localStorage === 'undefined') return;
  if (studioBindingOnly) {
    const stored = readStoredCameraConfig();
    const { studioPrinterKey } = mergeCameraConfig(undefined, config);
    if (studioPrinterKey) stored.studioPrinterKey = studioPrinterKey;
    else delete stored.studioPrinterKey;
    localStorage.setItem(CAMERA_CONFIG_KEY, JSON.stringify(stored));
    return;
  }
  localStorage.setItem(CAMERA_CONFIG_KEY, JSON.stringify(mergeCameraConfig(undefined, config)));
}

export function getPrinterCameraKey(printer = {}) {
  return String(printer.dev_id || printer.cloudId || printer.id || '').trim();
}

export function getCustomCameraUrl(config, printer = {}) {
  const urls = config?.customUrls || {};
  return String(urls[getPrinterCameraKey(printer)] || urls[printer.cloudId] || '').trim();
}

export function usesPrivateCameraProtocol(printer = {}) {
  // Mirrors isChamberImageCamera in electron/camera-stream.cjs; camera.test.js
  // cross-checks the two so the renderer cannot silently diverge from the backend.
  if (printer.cameraMode === 'chamber-image') return true;
  if (printer.cameraMode === 'rtsps') return false;

  const model = `${printer.name || ''} ${printer.model || ''} ${printer.modelCode || ''}`.toUpperCase();
  if (!model) return false;
  return /A1|P1P|P1S|P1SC|A2L|A2/.test(model);
}

export function getCameraTransport(printer = {}) {
  return usesPrivateCameraProtocol(printer) ? 'chamber-image' : 'rtsps';
}

export function isAutoCameraSupported(printer = {}) {
  return ['rtsps', 'chamber-image'].includes(getCameraTransport(printer));
}

export function cameraCompatibilityNote(printer = {}) {
  if (usesPrivateCameraProtocol(printer)) {
    return '该机型会尝试 6000 端口 JPEG 流；如果被 Bambu Studio/Handy 占用，可稍后重试或关闭其它实时预览。';
  }
  return '';
}
