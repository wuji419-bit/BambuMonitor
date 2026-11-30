export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export function withRequestTimeout(operation, {
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
  setTimeoutImpl = globalThis.setTimeout.bind(globalThis),
  clearTimeoutImpl = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  const controller = new AbortController();
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
  let timer;
  let abortListener;
  const cancelled = new Promise((_resolve, reject) => {
    const cancel = (reason) => {
      reject(reason);
      controller.abort(reason);
    };
    abortListener = () => cancel(signal.reason || Object.assign(new Error('Request cancelled'), { name: 'AbortError' }));
    if (signal?.aborted) {
      abortListener();
      return;
    }
    signal?.addEventListener('abort', abortListener, { once: true });
    timer = setTimeoutImpl(() => cancel(Object.assign(new Error('网络请求超时，请重试'), {
      name: 'TimeoutError', code: 'REQUEST_TIMEOUT',
    })), duration);
  });
  const pending = Promise.resolve().then(() => {
    if (controller.signal.aborted) throw controller.signal.reason;
    return operation(controller.signal);
  });
  return Promise.race([pending, cancelled]).finally(() => {
    if (timer !== undefined) clearTimeoutImpl(timer);
    signal?.removeEventListener('abort', abortListener);
  });
}
