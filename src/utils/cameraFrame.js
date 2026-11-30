import { STUDIO_CAMERA_MODE, studioCameraErrorMessage } from '../services/camera.js';

export const CAMERA_FRAME_TIMEOUT_MS = 8000;
const MANAGED_MJPEG_STARTUP_TIMEOUT_MS = 2 * CAMERA_FRAME_TIMEOUT_MS;
const MAX_CAMERA_FRAME_BYTES = 5 * 1024 * 1024;
const MAX_MJPEG_HEADER_BYTES = 8 * 1024;
const MJPEG_MODES = new Set(['nas-gateway', 'rtsps-mjpeg', 'chamber-image-mjpeg', STUDIO_CAMERA_MODE]);

export function isChamberSnapshotStream(stream) {
  return stream?.mode === 'chamber-image-mjpeg' && Boolean(stream?.snapshotUrl);
}

export function isManagedMjpegCamera(stream) {
  return MJPEG_MODES.has(stream?.mode);
}

export function readCameraSourceId(response) {
  const id = response.headers.get('X-Bambu-Source-Id');
  return id && /^[\w-]{1,128}$/.test(id) ? id : null;
}

export function usesCameraStartupTimeout(stream) {
  return Boolean(
    stream?.success
    && stream?.url
    && !isManagedMjpegCamera(stream),
  );
}

export function shouldRestartCameraAfterImageError(imageState, stream, retryable) {
  return Boolean(
    retryable
    && imageState?.status === 'error'
    && !isManagedMjpegCamera(stream),
  );
}

export function getCameraFrameRect({ width, height, sourceWidth, sourceHeight, fit = 'cover' }) {
  const scale = (fit === 'contain' ? Math.min : Math.max)(width / sourceWidth, height / sourceHeight);
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  return [(width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight];
}

export function buildCameraPollErrorState(previous = {}, managedStreamError, { studio = false } = {}) {
  if (studio) {
    if (Number.isFinite(previous.lastFrameAt) || previous.status === 'ready' || previous.status === 'stale' || managedStreamError?.code === 'STUDIO_STALE') {
      return { status: 'stale', lastFrameAt: previous.lastFrameAt, message: studioCameraErrorMessage('STUDIO_STALE') };
    }
    const code = managedStreamError?.code || (managedStreamError?.name === 'TimeoutError' ? 'STUDIO_NO_FRAMES' : '');
    return { status: 'error', message: studioCameraErrorMessage(code) };
  }
  if (Number.isFinite(previous.lastFrameAt) || previous.status === 'ready' || previous.status === 'stale') {
    return { status: 'stale', lastFrameAt: previous.lastFrameAt, message: '画面已停止更新，正在自动重试' };
  }
  return {
    status: 'error',
    message: !managedStreamError
      ? '摄像头没有返回画面，将自动重试'
      : managedStreamError.name === 'TimeoutError'
        ? '等待摄像头首帧超时，正在自动重试'
        : '摄像头流暂不可用，正在自动重试',
  };
}
function mjpegBoundary(contentType = '') {
  if (!/^multipart\/x-mixed-replace\s*(?:;|$)/i.test(contentType)) throw new Error('Expected an MJPEG stream');
  const match = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] || match?.[2];
  if (!boundary || boundary.length > 70 || !/^[\x20-\x7e]+$/.test(boundary)) throw new Error('Invalid MJPEG boundary');
  return `--${boundary}`;
}

function readMjpegPartSize(text, boundary, maxFrameBytes) {
  const [start, ...headers] = text.replace(/^(?:\r\n)+/, '').split('\r\n');
  if (start === `${boundary}--`) return null;
  if (start !== boundary || !headers.some(header => /^content-type:\s*image\/jpeg\s*$/i.test(header))) {
    throw new Error('Invalid MJPEG part header');
  }
  const size = Number(headers.map(header => /^content-length:\s*(\d+)\s*$/i.exec(header)?.[1]).find(Boolean));
  if (!Number.isSafeInteger(size) || size < 1 || size > maxFrameBytes) throw new Error('Invalid MJPEG frame size');
  return size;
}

// NAS, the native chamber route and FFmpeg's mpjpeg muxer all send a length
// per JPEG. Read one part at a time, regardless of fetch's chunk boundaries.
export async function* readManagedMjpegFrames(response, { maxFrameBytes = MAX_CAMERA_FRAME_BYTES } = {}) {
  const boundary = mjpegBoundary(response.headers.get('content-type') || '');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Camera stream has no response body');
  const decoder = new TextDecoder();
  const header = new Uint8Array(MAX_MJPEG_HEADER_BYTES);
  let headerLength = 0;
  let frame;
  let frameOffset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (frame) throw new Error('MJPEG body ended with an incomplete frame');
        return;
      }
      let offset = 0;
      while (offset < value.length) {
        if (!frame) {
          if (headerLength === header.length) throw new Error('MJPEG part header is too large');
          header[headerLength++] = value[offset++];
          if (headerLength < 4 || header[headerLength - 4] !== 13 || header[headerLength - 3] !== 10
            || header[headerLength - 2] !== 13 || header[headerLength - 1] !== 10) continue;
          const size = readMjpegPartSize(decoder.decode(header.subarray(0, headerLength - 4)), boundary, maxFrameBytes);
          if (size === null) return;
          frame = new Uint8Array(size);
          frameOffset = 0;
          headerLength = 0;
        }
        const bytes = Math.min(frame.length - frameOffset, value.length - offset);
        frame.set(value.subarray(offset, offset + bytes), frameOffset);
        offset += bytes;
        frameOffset += bytes;
        if (frameOffset === frame.length) {
          const complete = frame;
          frame = null;
          yield complete;
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function consumeManagedMjpegFrames(response, { signal, receive, renewDeadline }) {
  for await (const bytes of readManagedMjpegFrames(response)) {
    if (signal.aborted) return;
    // A rejected decode or failed draw is not a receipt.
    const painted = await receive(new Blob([bytes], { type: 'image/jpeg' }), signal).catch(() => false);
    if (painted && !signal.aborted) renewDeadline();
  }
  if (!signal.aborted) throw new Error('Camera stream ended');
}

export async function readCameraSnapshot(response, maxFrameBytes = MAX_CAMERA_FRAME_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Camera snapshot has no response body');
  const chunks = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > maxFrameBytes) throw new Error('Camera snapshot is too large');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxFrameBytes) throw new Error('Camera snapshot is too large');
      chunks.push(value);
    }
    return new Blob(chunks, { type: response.headers.get('content-type') || 'image/jpeg' });
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function withCameraFrameDeadline(operation, {
  signal,
  startupTimeoutMs = MANAGED_MJPEG_STARTUP_TIMEOUT_MS,
  timeoutMs = CAMERA_FRAME_TIMEOUT_MS,
  now = () => performance.now(),
  setTimeoutImpl = globalThis.setTimeout.bind(globalThis),
  clearTimeoutImpl = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  const controller = new AbortController();
  let timer;
  let deadline = now() + startupTimeoutMs;
  let rejectCancelled;
  const cancelled = new Promise((_resolve, reject) => { rejectCancelled = reject; });
  const cancel = (error) => {
    rejectCancelled(error);
    controller.abort(error);
  };
  const abort = () => cancel(signal.reason);
  const checkDeadline = () => {
    const delay = deadline - now();
    if (delay > 0) timer = setTimeoutImpl(checkDeadline, delay);
    else cancel(Object.assign(new Error('Camera stopped delivering frames'), { name: 'TimeoutError' }));
  };
  if (signal?.aborted) throw signal.reason;
  signal?.addEventListener('abort', abort, { once: true });
  timer = setTimeoutImpl(checkDeadline, startupTimeoutMs);
  const renewDeadline = () => {
    if (controller.signal.aborted) return;
    if (now() >= deadline) {
      checkDeadline();
      return;
    }
    // The first receipt can shorten the remaining time, so rearm immediately.
    deadline = now() + timeoutMs;
    clearTimeoutImpl(timer);
    timer = setTimeoutImpl(checkDeadline, timeoutMs);
  };
  try {
    return await Promise.race([
      operation(controller.signal, renewDeadline),
      cancelled,
    ]);
  } finally {
    clearTimeoutImpl(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

export function createVisibilityAwareCameraPoller({
  poll,
  onError,
  intervalMs = 700,
  documentVisible = true,
  cardVisible = false,
  setTimeoutImpl = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutImpl = globalThis.clearTimeout?.bind(globalThis),
  createAbortController = () => new AbortController(),
} = {}) {
  let started = false;
  let stopped = false;
  let timer = null;
  let activeController = null;
  let retryRequested = false;

  const canPoll = () => started && !stopped && documentVisible && cardVisible;
  const clearScheduledPoll = () => {
    if (timer !== null) clearTimeoutImpl?.(timer);
    timer = null;
  };
  const suspend = () => {
    clearScheduledPoll();
    activeController?.abort();
  };
  const schedule = (delay = 0) => {
    if (!canPoll() || timer !== null || activeController || typeof setTimeoutImpl !== 'function') return;
    timer = setTimeoutImpl(run, delay);
  };
  const run = async () => {
    timer = null;
    if (!canPoll()) return;
    const controller = createAbortController();
    activeController = controller;
    try {
      await poll(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) onError?.(error);
    } finally {
      if (activeController === controller) activeController = null;
      const delay = retryRequested ? 0 : intervalMs;
      retryRequested = false;
      schedule(delay);
    }
  };

  return {
    start() {
      if (stopped) return;
      started = true;
      schedule();
    },
    setVisibility(next = {}) {
      if (typeof next.documentVisible === 'boolean') documentVisible = next.documentVisible;
      if (typeof next.cardVisible === 'boolean') cardVisible = next.cardVisible;
      if (canPoll()) schedule();
      else suspend();
    },
    retry() {
      if (!canPoll()) return;
      clearScheduledPoll();
      if (activeController) {
        retryRequested = true;
        activeController.abort();
      }
      schedule();
    },
    stop() {
      stopped = true;
      started = false;
      suspend();
    },
  };
}
