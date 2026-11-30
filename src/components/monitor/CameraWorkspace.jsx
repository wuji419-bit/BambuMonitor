import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Camera, Maximize2, RefreshCw } from 'lucide-react';
import { cameraCompatibilityNote, getCustomCameraUrl, getPrinterCameraKey, STUDIO_CAMERA_LABEL, STUDIO_CAMERA_SESSION_HEADER } from '../../services/camera';
import {
  CAMERA_FRAME_TIMEOUT_MS,
  buildCameraPollErrorState,
  consumeManagedMjpegFrames,
  createVisibilityAwareCameraPoller,
  getCameraFrameRect,
  readCameraSnapshot,
  readCameraSourceId,
  withCameraFrameDeadline,
} from '../../utils/cameraFrame';
import { withRequestTimeout } from '../../../core/request-timeout.js';
import { buildCameraZoomState, canOpenCameraZoom } from '../../utils/cameraZoom';
import {
  buildCameraAddressLabel,
  buildCameraCardPresentation,
  cameraRetryLabel,
  cameraStartupPresentationState,
  formatCameraReceiptAge,
  subscribeCameraReceiptClock,
} from '../../utils/cameraPresentation';
import { isPublicCaptureSearch, publicCameraAddress } from '../../utils/publicCapture';
import { formatEstimate, getPrinterPresentation } from '../../utils/printerPresentation';
import './camera.css';

async function decodeCameraFrame(blob, signal) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const image = new Image();
    const cleanup = () => {
      URL.revokeObjectURL(objectUrl);
      signal.removeEventListener('abort', abort);
      image.onload = null;
      image.onerror = null;
    };
    const abort = () => { cleanup(); image.removeAttribute('src'); reject(signal.reason); };
    image.onload = () => { cleanup(); resolve(image); };
    image.onerror = () => { cleanup(); reject(new Error('camera frame decode failed')); };
    signal.addEventListener('abort', abort, { once: true });
    image.src = objectUrl;
  });
}

function ObservedCameraCanvas({ url, isMjpegStream, isStudioSource, studioSession, startupTimeoutMs, alt, hasFrame, fit, onObservation, pollerRef }) {
  const canvasRef = useRef(null);
  const fitRef = useRef(fit);
  const repaintRef = useRef(null);
  useLayoutEffect(() => {
    fitRef.current = fit;
    repaintRef.current?.();
  }, [fit]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas.getContext('2d');
    let lastReceiptAt = null;
    let lastFrame = null;
    let lastFrameId = null;
    let sourceId = null;
    let width = 0;
    let height = 0;
    const clearFrame = () => {
      lastFrame?.close?.();
      lastFrame = null;
      context?.clearRect(0, 0, canvas.width, canvas.height);
    };
    const paint = (image) => {
      if (!context) throw new Error('camera canvas unavailable');
      const pixelRatio = window.devicePixelRatio || 1;
      const pixelWidth = Math.max(1, Math.round(width * pixelRatio));
      const pixelHeight = Math.max(1, Math.round(height * pixelRatio));
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      const sourceWidth = image.naturalWidth || image.width || pixelWidth;
      const sourceHeight = image.naturalHeight || image.height || pixelHeight;
      context.clearRect(0, 0, pixelWidth, pixelHeight);
      context.drawImage(image, ...getCameraFrameRect({
        width: pixelWidth, height: pixelHeight, sourceWidth, sourceHeight, fit: fitRef.current,
      }));
    };
    const repaint = () => { if (lastFrame) paint(lastFrame); };
    const measure = () => {
      width = canvas.clientWidth || 320;
      height = canvas.clientHeight || 200;
      repaint();
    };
    repaintRef.current = repaint;
    measure();
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    resizeObserver?.observe(canvas);
    window.addEventListener('resize', measure);

    async function receive(blob, signal) {
      if (signal.aborted) return false;
      const receivedFrom = sourceId;
      const image = await decodeCameraFrame(blob, signal);
      try {
        if (signal.aborted || receivedFrom !== sourceId) return false;
        paint(image);
        lastFrame?.close?.();
        lastFrame = image;
        // A receipt records a successfully drawn frame in this renderer.
        lastReceiptAt = performance.now();
        onObservation('ready', '', lastReceiptAt);
        return true;
      } finally {
        if (image !== lastFrame) image.close?.();
      }
    }

    function acceptSource(response, signal) {
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      const advertisedSource = readCameraSourceId(response);
      if (advertisedSource !== null && advertisedSource !== sourceId) {
        sourceId = advertisedSource;
        clearFrame();
        lastFrameId = null;
        lastReceiptAt = null;
        // The header can arrive while the replacement camera is still silent.
        flushSync(() => onObservation('loading', '', null));
      }
      return true;
    }

    function pollSnapshot(visibilitySignal) {
      return withRequestTimeout(async (signal) => {
        const response = await fetch(url, {
          cache: 'no-store', headers: { accept: 'image/jpeg' }, signal,
        });
        if (!acceptSource(response, signal)) return;
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`camera frame request failed: ${response.status}`);
        }
        const frameId = response.headers.get('X-Bambu-Frame-Id')?.trim() || null;
        if (frameId !== null && frameId === lastFrameId) {
          void response.body?.cancel().catch(() => {});
          if (performance.now() - lastReceiptAt >= CAMERA_FRAME_TIMEOUT_MS) throw new Error('Snapshot is no longer advancing');
          return;
        }
        if (await receive(await readCameraSnapshot(response), signal)) lastFrameId = frameId;
      }, { signal: visibilitySignal, timeoutMs: CAMERA_FRAME_TIMEOUT_MS });
    }

    function streamFrames(visibilitySignal) {
      return withCameraFrameDeadline(async (signal, renewDeadline) => {
        const response = await fetch(url, {
          cache: 'no-store', signal,
          headers: { accept: 'multipart/x-mixed-replace', ...(studioSession ? { [STUDIO_CAMERA_SESSION_HEADER]: studioSession } : {}) },
          ...(isStudioSource ? { credentials: 'omit', redirect: 'error' } : {}),
        });
        if (!acceptSource(response, signal)) return;
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          const error = new Error(`camera stream request failed: ${response.status}`);
          if (isStudioSource) error.code = response.headers.get('X-Bambu-Camera-Code');
          throw error;
        }
        await consumeManagedMjpegFrames(response, { signal, receive, renewDeadline });
      }, { signal: visibilitySignal, startupTimeoutMs });
    }

    const poller = createVisibilityAwareCameraPoller({
      documentVisible: document.visibilityState !== 'hidden',
      cardVisible: typeof IntersectionObserver !== 'function',
      poll: isMjpegStream ? streamFrames : pollSnapshot,
      onError(error) {
        if (error?.name === 'AbortError') return;
        const next = buildCameraPollErrorState({ lastFrameAt: lastReceiptAt }, isMjpegStream ? error : undefined, { studio: isStudioSource });
        if (isStudioSource) {
          // The backend can retire this revision after a frame failure. Retry starts a new binding session.
          poller.stop();
          clearFrame();
        }
        onObservation(next.status, next.message);
      },
    });
    pollerRef.current = poller;
    const setVisibility = (visibility) => {
      poller.setVisibility(visibility);
      if (isStudioSource && lastFrame && (visibility.documentVisible === false || visibility.cardVisible === false)) {
        clearFrame();
        lastReceiptAt = null;
        onObservation('loading', '', null);
      }
    };
    const handleVisibilityChange = () => setVisibility({ documentVisible: document.visibilityState !== 'hidden' });
    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([entry]) => setVisibility({ cardVisible: Boolean(entry?.isIntersecting) }))
      : null;
    document.addEventListener('visibilitychange', handleVisibilityChange);
    observer?.observe(canvas);
    poller.start();
    return () => {
      poller.stop();
      pollerRef.current = null;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      observer?.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', measure);
      repaintRef.current = null;
      lastFrame?.close?.();
      lastFrame = null;
    };
  }, [url, isMjpegStream, isStudioSource, studioSession, startupTimeoutMs, onObservation, pollerRef]);

  return <canvas ref={canvasRef} role="img" aria-label={alt} className="camera-media__image" style={{ opacity: hasFrame ? 1 : 0.35 }} />;
}

function ObservedCameraMedia({ zoomState, imageKey, title, imageState, startup, customUrl, fit, onImageStateChange, layout, layoutProps }) {
  const Layout = layout;
  const [observation, setObservation] = useState(null);
  const [imageAttempt, setImageAttempt] = useState(0);
  const observationRef = useRef(null);
  const receiptRef = useRef(null);
  const pollerRef = useRef(null);
  const imageRef = useRef(null);
  const publicationRef = useRef(null);

  useLayoutEffect(() => {
    const publication = { active: true, update: onImageStateChange };
    publicationRef.current = publication;
    return () => { publication.active = false; };
  }, [onImageStateChange]);

  const observe = useCallback((status, message, receiptAt) => {
    const publication = publicationRef.current;
    if (!publication?.active) return;
    if (receiptAt !== undefined) receiptRef.current = receiptAt;
    if (observationRef.current?.status === status && observationRef.current.message === message) return;
    const next = { status, message };
    observationRef.current = next;
    setObservation(next);
    publication.update?.((previous) => {
      const current = previous[imageKey];
      if (!publication.active || (current?.status === 'loading' && !current.observedByMedia && current !== startup)) return previous;
      if (current?.observedByMedia && current.status === status && current.message === message) return previous;
      return { ...previous, [imageKey]: { ...next, observedByMedia: true } };
    });
  }, [imageKey, startup]);
  const readReceipt = useCallback(() => receiptRef.current, []);
  const retryMedia = useCallback(() => {
    if (pollerRef.current) pollerRef.current.retry();
    else setImageAttempt(attempt => attempt + 1);
  }, []);
  const hasFrame = observation?.status === 'ready' || (!zoomState.isStudioSource && observation?.status === 'stale');
  const observesFrames = zoomState.isSnapshotStream || zoomState.isMjpegStream;
  const alt = `${title} 摄像头`;
  const media = observesFrames
    ? <ObservedCameraCanvas url={zoomState.imageUrl} isMjpegStream={zoomState.isMjpegStream} isStudioSource={zoomState.isStudioSource} alt={alt} hasFrame={hasFrame}
      studioSession={zoomState.studioRequest?.requestHeaders[STUDIO_CAMERA_SESSION_HEADER]} startupTimeoutMs={zoomState.studioRequest?.initialTimeoutMs}
      fit={fit} onObservation={observe} pollerRef={pollerRef} />
    : <img key={imageAttempt} ref={imageRef} className="camera-media__image" src={zoomState.imageUrl} alt={alt}
      style={{ objectFit: fit, opacity: hasFrame ? 1 : 0.35 }}
      onLoad={(event) => { if (imageRef.current === event.currentTarget) observe('ready', ''); }}
      onError={(event) => {
        if (imageRef.current === event.currentTarget) observe('error', customUrl ? '自定义摄像头地址无法显示' : '摄像头暂时无法打开');
      }} />;
  const state = observation || cameraStartupPresentationState(imageState) || { status: 'loading' };
  return <Layout {...layoutProps} media={media} state={state}
    readReceipt={observesFrames && hasFrame ? readReceipt : undefined} retryMedia={retryMedia} />;
}

export function CameraMedia({ zoomState, imageKey, title, imageState, customUrl, fit = 'cover', onImageStateChange, layout: Layout, layoutProps }) {
  // A restart can keep the same URL, especially through the NAS gateway.
  const incomingStartup = imageState?.status === 'loading' && !imageState.observedByMedia ? imageState : null;
  const [session, setSession] = useState(() => ({ startup: incomingStartup, revision: 0 }));
  if (incomingStartup && incomingStartup !== session.startup) {
    setSession({ startup: incomingStartup, revision: session.revision + 1 });
  }
  if (!zoomState.canRender) {
    return <Layout {...layoutProps} state={cameraStartupPresentationState(imageState)} />;
  }
  return <ObservedCameraMedia
    key={JSON.stringify([imageKey, zoomState.sourceMode, zoomState.isSnapshotStream, zoomState.imageUrl, zoomState.sourceGeneration, session.revision])}
    zoomState={zoomState}
    imageKey={imageKey}
    title={title}
    imageState={imageState}
    startup={session.startup}
    customUrl={customUrl}
    fit={fit}
    onImageStateChange={onImageStateChange}
    layout={Layout}
    layoutProps={layoutProps}
  />;
}

function CameraReceiptAge({ readReceipt, status }) {
  const [age, setAge] = useState('');
  useEffect(() => subscribeCameraReceiptClock(() => {
    setAge(formatCameraReceiptAge(readReceipt(), performance.now()));
  }), [readReceipt, status]);
  return age ? <span className="camera-freshness__age">上次接收 · {age}</span> : null;
}

export function CameraFreshness({ state, presentation, readReceipt }) {
  return <div className="camera-freshness">
    <b data-state={state?.status || 'idle'}>{presentation.label}</b>
    {readReceipt ? <CameraReceiptAge readReceipt={readReceipt} status={state?.status} /> : null}
    {presentation.freshness ? <span>{presentation.freshness}</span> : null}
  </div>;
}

export function CameraRecovery({ message, label, onRetry }) {
  return <div className="camera-media__recovery">
    <span role="status">{message}</span>
    {onRetry ? <button type="button" aria-label={label} onClick={(event) => { event.stopPropagation(); onRetry(); }}><RefreshCw size={12} />重试</button> : null}
  </div>;
}

function CameraTaskProgress({ activity, title }) {
  const { connection, connectionLabel, job, jobLabel, progress, estimate, tone } = activity;
  const measured = progress !== null;
  const label = !job && connection !== 'online' ? `${connectionLabel} · ${jobLabel}` : jobLabel;
  const progressCopy = measured ? ` ${progress}%` : (job === 'printing' ? ' · 进度待上报' : '');
  const eta = job === 'printing'
    ? (estimate ? `剩余 ${formatEstimate(estimate.minutes)}` : '剩余时间待上报')
    : '';
  // A completed task fills the track visually without claiming a measured 100%.
  const fill = measured ? progress : (job === 'finished' ? 100 : null);
  return <div className="camera-task" data-tone={tone}>
    <div className="camera-task__readouts">
      <div className="camera-task__status">{label + progressCopy}</div>
      {eta ? <div className="camera-task__eta">{eta}</div> : null}
    </div>
    <div className="camera-task__rail" aria-hidden={measured ? undefined : true}
      {...(measured ? { role: 'progressbar', 'aria-label': `${title} 任务进度`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': progress } : {})}>
      {fill !== null ? <div className="camera-task__fill" style={{ inlineSize: `${fill}%` }} /> : null}
    </div>
  </div>;
}

function CameraCardBody({ printer, activity, title, stream, zoomState, customUrl, showRawAddress, isPublicCapture, onRetry, onZoom, media, state, readReceipt, retryMedia }) {
  const note = zoomState.isStudioSource ? '' : cameraCompatibilityNote(printer);
  const addressLabel = zoomState.isStudioSource ? STUDIO_CAMERA_LABEL : (isPublicCapture
    ? publicCameraAddress(printer.ip, true)
    : buildCameraAddressLabel(printer, { showRawAddress }));
  const retry = onRetry ? () => onRetry(printer) : undefined;
  const retryLabel = cameraRetryLabel(printer);
  const presentation = buildCameraCardPresentation({
    imageState: state, stream, customUrl, isSnapshot: zoomState.isSnapshotStream,
    isMjpeg: zoomState.isMjpegStream, isStudio: zoomState.isStudioSource,
    hasIp: Boolean(printer.ip || printer.hasLocalAddress),
  });
  const observesFrames = zoomState.isSnapshotStream || zoomState.isMjpegStream;
  const showMedia = zoomState.canRender && (observesFrames || state?.status !== 'error');
  const canZoom = canOpenCameraZoom(zoomState, state);
  const activate = () => { if (canZoom) onZoom?.(zoomState.key); };
  return <section className={`camera-card${canZoom ? ' is-ready' : ''}`} data-camera-card={zoomState.key} onClick={activate}>
    <div className="camera-media">
      {showMedia ? media : null}
      {showMedia && presentation.showRetry ? <CameraRecovery message={presentation.message} label={retryLabel} onRetry={zoomState.isStudioSource ? retry : retryMedia} /> : null}
      {showMedia && state?.status !== 'ready' && !presentation.showRetry ? <div className="camera-media__waiting">{zoomState.isStudioSource ? '等待 Studio 直播首帧…' : (zoomState.isMjpegStream ? '等待摄像头首帧…' : '等待摄像头画面...')}</div> : null}
      {canZoom ? <button className="camera-media__zoom" type="button" aria-label={`放大 ${title} 摄像头`}><Maximize2 size={14} aria-hidden="true" /></button> : null}
      {!showMedia ? <div className="camera-placeholder"><Camera size={24} /><span>{presentation.message}</span>{note ? <small>{note}</small> : null}{presentation.showRetry && retry ? <button type="button" aria-label={retryLabel} onClick={retry}><RefreshCw size={12} />重试</button> : null}</div> : null}
    </div>
    <footer className="camera-card__footer">
      <div><strong className="camera-card__name" title={title}>{title}</strong><span>{addressLabel}</span></div>
      <CameraFreshness state={state} presentation={presentation} readReceipt={readReceipt} />
      <CameraTaskProgress activity={activity} title={title} />
    </footer>
  </section>;
}

function CameraCard({ printer, activity, stream, imageState, cameraConfig, allowCustomUrls, showRawAddress, isPublicCapture, onRetry, onZoom, onImageStateChange }) {
  const key = getPrinterCameraKey(printer);
  const title = printer.name || '未命名打印机';
  const zoomState = buildCameraZoomState({
    key, printer, stream, imageState: cameraStartupPresentationState(imageState), purpose: 'wall',
  });
  const customUrl = allowCustomUrls && !zoomState.isStudioSource ? getCustomCameraUrl(cameraConfig, printer) : '';
  return <CameraMedia zoomState={zoomState} imageKey={key} title={title} imageState={imageState} customUrl={customUrl}
    onImageStateChange={onImageStateChange} layout={CameraCardBody}
    layoutProps={{ printer, activity, title, stream, zoomState, customUrl, showRawAddress, isPublicCapture, onRetry, onZoom }} />;
}

function presentStandaloneCameraPrinters(printers = [], now = Date.now()) {
  return printers.map((printer) => ({ printer, activity: getPrinterPresentation(printer, now) }));
}

export default function CameraWorkspace({ gridRef, devices, printers, streams = {}, imageStates = {}, visibleCameras = {}, cameraConfig = {}, allowCustomUrls = true, showRawAddress = true, onRetry, onZoom, onImageStateChange }) {
  const isPublicCapture = typeof window !== 'undefined' && isPublicCaptureSearch(window.location.search);
  const entries = useMemo(() => devices ?? presentStandaloneCameraPrinters(printers), [devices, printers]);
  return <div ref={gridRef} className="camera-grid" data-testid="camera-grid" role="region" aria-label="摄像头列表" tabIndex={-1}>
    {!entries.length ? <div className="camera-empty" role="status">正在等待打印机列表...</div> : null}
    {entries.map(({ printer, activity }) => {
      const key = getPrinterCameraKey(printer);
      const camera = visibleCameras[key] || { stream: streams[key], imageState: imageStates[key] };
      return <CameraCard key={`camera-${key}`} printer={printer} activity={activity} stream={camera.stream} imageState={camera.imageState}
        cameraConfig={cameraConfig} allowCustomUrls={allowCustomUrls} showRawAddress={showRawAddress} isPublicCapture={isPublicCapture}
        onRetry={onRetry} onZoom={onZoom} onImageStateChange={onImageStateChange} />;
    })}
  </div>;
}
