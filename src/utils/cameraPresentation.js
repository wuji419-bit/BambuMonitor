const receiptListeners = new Set();
let receiptTimer;

export function subscribeCameraReceiptClock(listener) {
  receiptListeners.add(listener);
  receiptTimer ??= setInterval(() => {
    for (const update of receiptListeners) update();
  }, 1000);
  listener();
  return () => {
    receiptListeners.delete(listener);
    if (!receiptListeners.size) {
      clearInterval(receiptTimer);
      receiptTimer = undefined;
    }
  };
}

function receiptAgeSeconds(lastFrameAt, now) {
  if (!Number.isFinite(lastFrameAt) || !Number.isFinite(now) || now < lastFrameAt) return null;
  return Math.floor((now - lastFrameAt) / 1000);
}

export function formatCameraReceiptAge(lastFrameAt, now) {
  const seconds = receiptAgeSeconds(lastFrameAt, now);
  if (seconds === null) return '';
  if (seconds === 0) return '不到 1 秒前';
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}

export function cameraStartupPresentationState(imageState) {
  // The parent tracks media transitions for retry. Only the mounted view has
  // the pixels and receipt clock needed to present a frame.
  if (imageState?.observedByMedia || imageState?.status === 'ready') return undefined;
  if (imageState?.status === 'stale') return { status: 'error', message: '尚未收到摄像头画面，正在自动重试' };
  return imageState;
}

export function buildCameraCardPresentation({ imageState, stream, customUrl, isSnapshot = false, isMjpeg = false, isStudio = false, hasIp = false, now = Date.now() } = {}) {
  const status = imageState?.status;
  if (isStudio && status === 'stale') {
    return { label: '画面中断', message: imageState.message || 'Studio 直播画面已中断，请重试。', showRetry: true };
  }
  if (status === 'stale') {
    const age = receiptAgeSeconds(imageState.lastFrameAt, now);
    return {
      label: '画面中断',
      message: age === null ? (imageState.message || '画面已停止更新，正在自动重试') : `画面已停止更新，距上次接收 ${age} 秒，正在自动重试`,
      showRetry: true,
    };
  }
  if (status === 'ready') {
    if (isSnapshot) return { label: '快照', message: '', showRetry: false };
    if (isMjpeg) return { label: '画面更新中', message: '', showRetry: false };
    return { label: customUrl ? '自定义画面' : '有画面', message: '', showRetry: false, freshness: '更新情况未知' };
  }
  const label = status === 'preview'
    ? '演示'
    : status === 'manual'
      ? '需配置'
      : status === 'error'
        ? '无画面'
        : (stream?.pending || status === 'loading' || stream?.success)
          ? '连接中'
          : '待连接';
  const waiting = isStudio ? '正在接入 Studio 当前直播…' : (hasIp ? '正在打开摄像头...' : '需要本地 IP 才能自动打开');
  return { label, message: imageState?.message || stream?.error || waiting, showRetry: status === 'error' };
}

export function cameraRetryLabel(printer = {}) {
  return `重试 ${printer.name || '未命名打印机'} 摄像头`;
}

export function buildCameraAddressLabel(printer = {}, { showRawAddress = false } = {}) {
  if (showRawAddress && printer.ip) return `IP ${printer.ip}`;
  return printer.hasLocalAddress || printer.ip ? '已配置本地地址' : '暂无本地地址';
}

export function nextCameraFit(current) {
  return current === 'contain' ? 'cover' : 'contain';
}

export function cameraFitReducer(state, action) {
  if (action?.type === 'sync') {
    return action.imageKey === state.imageKey
      ? state
      : { imageKey: action.imageKey, fit: 'contain' };
  }
  if (action?.type === 'toggle') {
    return { ...state, fit: nextCameraFit(state.fit) };
  }
  return state;
}

export function shouldClearCameraZoom({ selectedKey, printer, zoomState, keepOpen = false } = {}) {
  return Boolean(selectedKey) && (!printer || (!zoomState?.canZoom && !keepOpen));
}
