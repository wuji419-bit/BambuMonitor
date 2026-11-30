import { getPrinterCameraKey, getStudioMjpegRequest, STUDIO_CAMERA_SOURCE, STUDIO_CAMERA_MODE, studioCameraErrorMessage } from '../services/camera.js';

export const DEFAULT_CAMERA_START_TIMEOUT_MS = 6000;
const CAMERA_RETRY_DELAYS_MS = [1500, 4000];

export function createStudioStartupSelection(takePrinterName) {
  let intent;
  let finished = false;
  let editedBinding = false;
  let changedWorkspace = false;

  return {
    run(printers, apply) {
      if (finished) return undefined;
      // The managed desktop's account inventory includes ownership even for offline devices.
      const bound = printers.filter((printer) => Array.isArray(printer?.accountIds)
        && printer.accountIds.some(Boolean) && getPrinterCameraKey(printer));
      if (!bound.length) return undefined;

      // StrictMode may replace the effect, but both runs observe the same one-shot read.
      intent ??= Promise.resolve().then(takePrinterName).catch(() => undefined);
      let active = true;
      void intent.then((value) => {
        if (!active || finished) return;
        finished = true;
        if (editedBinding || typeof value !== 'string' || value.length > 96 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return;
        const name = value.trim();
        if (!name) return;
        const keys = new Set(bound.filter((printer) => [printer.name, printer.baseName, printer.displayName]
          .some((alias) => typeof alias === 'string' && alias.trim() === name)).map(getPrinterCameraKey));
        if (keys.size === 1) apply(keys.values().next().value, { openWorkspace: !changedWorkspace });
      });
      return () => { active = false; };
    },
    bindingChanged() { editedBinding = true; },
    workspaceChanged() { changedWorkspace = true; },
  };
}

export function scheduleCameraWallReveal(grid, printerKey, {
  requestFrame = requestAnimationFrame,
  cancelFrame = cancelAnimationFrame,
  onDone,
} = {}) {
  const scrollBefore = grid.scrollTop;
  const userEvents = ['wheel', 'touchstart', 'pointerdown'];
  let pending = true;
  const cleanup = () => {
    if (!pending) return false;
    pending = false;
    cancelFrame(frame);
    for (const type of userEvents) grid.removeEventListener(type, abandon);
    return true;
  };
  const abandon = () => { if (cleanup()) onDone?.(); };
  const frame = requestFrame(() => {
    if (!cleanup()) return;
    onDone?.();
    if (grid.scrollTop !== scrollBefore || grid.clientHeight <= 0) return;
    const card = [...grid.querySelectorAll('[data-camera-card]')]
      .find((node) => node.getAttribute('data-camera-card') === printerKey);
    if (!card) return;
    const viewportTop = grid.getBoundingClientRect().top + grid.clientTop;
    const viewportBottom = viewportTop + grid.clientHeight;
    const bounds = card.getBoundingClientRect();
    if (bounds.top >= viewportTop && bounds.bottom <= viewportBottom) return;
    const delta = bounds.top < viewportTop || bounds.height > grid.clientHeight
      ? bounds.top - viewportTop : bounds.bottom - viewportBottom;
    if (delta) grid.scrollTo({ top: scrollBefore + delta, behavior: 'instant' });
  });
  for (const type of userEvents) grid.addEventListener(type, abandon, { passive: true });
  return cleanup;
}

export function getCameraRetryDelay(attempt) {
  return CAMERA_RETRY_DELAYS_MS[Number(attempt)] ?? null;
}

function usesLocalCustomUrl(source) {
  return Boolean(source.customUrl && (!source.serverManaged || source.useLocalCustomUrl));
}

export function isCameraSourceRetryable(source = {}) {
  if (source.source === STUDIO_CAMERA_SOURCE) return false;
  if (usesLocalCustomUrl(source)) return false;
  return Boolean(source.serverManaged || (
    source.ip
    && source.accessCode
    && source.autoCameraSupported
  ));
}

export function createCameraWorkspaceLifecycle() {
  let active = false;
  let generation = 0;
  const sources = new Map();
  let desired = new Map();
  const signature = (source) => JSON.stringify(source, (key, value) => key === 'name' ? undefined : value);
  const isCurrent = (token) => active && token !== null
    && (typeof token === 'object' ? sources.get(token.key) === token : generation === token);

  return {
    activate() {
      active = true;
      generation += 1;
      return generation;
    },
    invalidate() {
      active = false;
      generation += 1;
      const operations = [...sources.values()];
      sources.clear();
      desired.clear();
      return operations;
    },
    capture() {
      return active ? generation : null;
    },
    updateSources(nextSources) {
      const next = new Map(nextSources.map((source) => [source.key, signature(source)]));
      const changed = nextSources.filter(({ key }) => next.get(key) !== desired.get(key));
      const removed = [...desired.keys()].filter((key) => !next.has(key));
      const retired = [];
      for (const key of [...removed, ...changed.map((source) => source.key)]) {
        const operation = sources.get(key);
        if (operation) retired.push(operation);
        sources.delete(key);
      }
      desired = next;
      return { changed, removed, retired };
    },
    isDesiredSource(source) {
      return desired.get(source.key) === signature(source);
    },
    beginSource(key) {
      if (!active || !key) return null;
      const words = globalThis.crypto.getRandomValues(new Uint32Array(4));
      const operationId = Array.from(words, (word) => word.toString(16).padStart(8, '0')).join('');
      const operation = { key, operationId };
      const previous = sources.get(key);
      sources.set(key, operation);
      return { operation, previous };
    },
    isCurrent,
    runIfCurrent(token, callback) {
      if (!isCurrent(token)) return undefined;
      return callback?.();
    },
  };
}

export async function stopCameraOperation(camera, operation) {
  if (!operation || operation.stopped) return;
  operation.stopped = true;
  try {
    await camera.stop({ serialNumber: operation.serialNumber || operation.key, operationId: operation.operationId });
  } catch {
    // The runtime may have shut down while this operation was pending.
  }
}

export function stopCameraWorkspaceSources(lifecycle, camera) {
  const operations = lifecycle?.invalidate() ?? [];
  return Promise.all(operations.map((operation) => stopCameraOperation(camera, operation)));
}

export async function startCameraOperation(camera, operation, payload, { timeoutMs, label } = {}) {
  if (payload.source === STUDIO_CAMERA_SOURCE) operation.serialNumber = payload.serialNumber.toUpperCase();
  try {
    return await cameraStartWithTimeout(camera.start({ ...payload, operationId: operation.operationId }), timeoutMs, label);
  } catch (error) {
    void stopCameraOperation(camera, operation);
    throw error;
  }
}

export function activateCameraWorkspace({ lifecycle, cameraWallOpenRef } = {}) {
  if (cameraWallOpenRef) cameraWallOpenRef.current = true;
  return lifecycle?.activate() ?? null;
}

export async function cleanupCameraWorkspace({
  lifecycle,
  cameraWallOpenRef,
  cameraRetryTimersRef,
  cameraRetryAttemptsRef,
  restartCameraRef,
  clearTimeoutImpl = globalThis.clearTimeout?.bind(globalThis),
  camera,
} = {}) {
  const stopped = stopCameraWorkspaceSources(lifecycle, camera);
  if (cameraWallOpenRef) cameraWallOpenRef.current = false;
  for (const timer of Object.values(cameraRetryTimersRef?.current || {})) {
    clearTimeoutImpl?.(timer);
  }
  if (cameraRetryTimersRef) cameraRetryTimersRef.current = {};
  if (cameraRetryAttemptsRef) cameraRetryAttemptsRef.current = {};
  if (restartCameraRef) restartCameraRef.current = null;
  await stopped;
}

export function buildInitialCameraState(source = {}) {
  const key = source.key;
  if (!key) return null;

  if (source.source === STUDIO_CAMERA_SOURCE) {
    return {
      key,
      shouldStart: true,
      stream: { success: false, pending: true, source: STUDIO_CAMERA_SOURCE },
      imageState: { status: 'loading' },
    };
  }

  if (usesLocalCustomUrl(source)) {
    return {
      key,
      shouldStart: false,
      stream: { success: true, url: source.customUrl, mode: 'custom' },
      imageState: { status: 'loading' },
    };
  }

  if (source.serverManaged) {
    return {
      key,
      shouldStart: true,
      stream: { success: false, pending: true },
      imageState: { status: 'loading' },
    };
  }

  if (!source.ip || !source.accessCode) {
    return {
      key,
      shouldStart: false,
      stream: { success: false, error: '需要本地 IP 和访问码' },
      imageState: { status: 'error', message: '需要本地 IP 和访问码' },
    };
  }

  if (!source.autoCameraSupported) {
    return {
      key,
      shouldStart: false,
      stream: { success: false, error: '该机型摄像头需要手动配置' },
      imageState: {
        status: 'manual',
        message: '该机型不是自动摄像头流，请在设置里填写 MJPEG 或快照 URL',
      },
    };
  }

  return {
    key,
    shouldStart: true,
    stream: { success: false, pending: true },
    imageState: { status: 'loading' },
  };
}

// A settings change renders before the lifecycle effect can retire the old stream.
export function getCurrentCameraState(source, stream, imageState) {
  if (source && (source.source === STUDIO_CAMERA_SOURCE) !== (stream?.source === STUDIO_CAMERA_SOURCE)) {
    return buildInitialCameraState(source);
  }
  return { stream, imageState };
}

export function cameraStartWithTimeout(promise, timeoutMs = DEFAULT_CAMERA_START_TIMEOUT_MS, label = '摄像头') {
  let timeout = 0;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${label} 打开超时`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeout);
  });
}

export function cameraStartResultState(result, source) {
  if (source?.source === STUDIO_CAMERA_SOURCE) {
    if (result?.success && getStudioMjpegRequest(result)) {
      return {
        stream: { ...result, source: STUDIO_CAMERA_SOURCE },
        imageState: { status: 'loading' },
      };
    }
    return cameraStartErrorState(result, source);
  }
  if (result?.mode === STUDIO_CAMERA_MODE) return cameraStartErrorState();

  if (result?.success) {
    return {
      stream: result,
      imageState: { status: 'loading' },
    };
  }

  const message = result?.error || '打开失败';
  return {
    stream: { success: false, error: message },
    imageState: { status: 'error', message },
  };
}

export function cameraStartErrorState(error, source) {
  if (source?.source === STUDIO_CAMERA_SOURCE) {
    const message = studioCameraErrorMessage(error?.code);
    return {
      stream: { success: false, source: STUDIO_CAMERA_SOURCE, error: message },
      imageState: { status: 'error', message },
    };
  }
  const message = error?.message || '打开失败';
  return {
    stream: { success: false, error: message },
    imageState: { status: 'error', message },
  };
}
