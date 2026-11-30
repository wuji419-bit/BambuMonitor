import { isChamberSnapshotStream, isManagedMjpegCamera } from './cameraFrame.js';
import { getStudioMjpegRequest, STUDIO_CAMERA_MODE, STUDIO_CAMERA_SOURCE } from '../services/camera.js';

export function canOpenCameraZoom(zoomState, imageState) {
  return Boolean(zoomState?.canRender && zoomState.hasZoomSource
    && (imageState?.status === 'ready' || (!zoomState.isStudioSource && imageState?.status === 'stale')));
}

export function buildCameraZoomState({ key, printer, stream, imageState, purpose = 'zoom' } = {}) {
  const chamberSnapshot = isChamberSnapshotStream(stream);
  const isNasWallSnapshot = stream?.mode === 'nas-gateway' && purpose === 'wall' && Boolean(stream.snapshotUrl);
  const isSnapshotStream = isNasWallSnapshot || (chamberSnapshot && (purpose === 'wall' || !stream.url));
  const isMjpegStream = !isSnapshotStream && isManagedMjpegCamera(stream);
  const imageUrl = isSnapshotStream ? stream?.snapshotUrl : stream?.url;
  const isStudioSource = stream?.source === STUDIO_CAMERA_SOURCE || stream?.mode === STUDIO_CAMERA_MODE;
  const studioRequest = isStudioSource ? getStudioMjpegRequest(stream) : null;
  const canRender = Boolean(key && stream?.success && imageUrl && (!isStudioSource || studioRequest));
  const hasZoomSource = Boolean(stream?.url || chamberSnapshot);

  return {
    key: key || '',
    canRender,
    hasZoomSource,
    canZoom: purpose === 'zoom' ? canRender : canOpenCameraZoom({ canRender, hasZoomSource, isStudioSource }, imageState),
    imageUrl: canRender ? imageUrl : '',
    isSnapshotStream,
    isMjpegStream,
    isStudioSource,
    studioRequest,
    sourceMode: stream?.mode,
    sourceGeneration: stream?.sourceGeneration,
    isReady: imageState?.status === 'ready',
    title: printer?.name || 'Camera',
    ip: printer?.ip || '',
  };
}
