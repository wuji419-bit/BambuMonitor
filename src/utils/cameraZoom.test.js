import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCameraZoomState } from './cameraZoom.js';

test('builds zoom state for chamber snapshot streams', () => {
  const state = buildCameraZoomState({
    key: 'A2L02',
    printer: { name: 'A2L02', ip: '192.0.2.94' },
    stream: {
      success: true,
      mode: 'chamber-image-mjpeg',
      snapshotUrl: 'http://127.0.0.1:1234/camera-frame/A2L02?v=1',
    },
    imageState: { status: 'ready' },
  });

  assert.equal(state.canZoom, true);
  assert.equal(state.isSnapshotStream, true);
  assert.equal(state.imageUrl, 'http://127.0.0.1:1234/camera-frame/A2L02?v=1');
  assert.equal(state.title, 'A2L02');
});

test('does not zoom cameras without a ready image URL', () => {
  const state = buildCameraZoomState({
    key: 'P1SC',
    printer: { name: 'P1SC' },
    stream: { success: false, pending: true },
    imageState: { status: 'loading' },
  });

  assert.equal(state.canZoom, false);
});

test('keeps recoverable snapshot streams mounted after a transient frame error', () => {
  const state = buildCameraZoomState({
    key: 'A2-SLOW',
    stream: {
      success: true,
      mode: 'chamber-image-mjpeg',
      snapshotUrl: '/camera-frame/A2-SLOW',
    },
    imageState: { status: 'error' },
  });

  assert.equal(state.canZoom, true);
  assert.equal(state.isSnapshotStream, true);
  assert.equal(state.imageUrl, '/camera-frame/A2-SLOW');
});

test('uses NAS snapshot on the wall and MJPEG in zoom', () => {
  const stream = {
    success: true,
    mode: 'nas-gateway',
    snapshotUrl: '/frame',
    url: '/stream',
  };

  const wallState = buildCameraZoomState({
    key: 'NAS01',
    stream,
    imageState: { status: 'ready' },
    purpose: 'wall',
  });
  const zoomState = buildCameraZoomState({
    key: 'NAS01',
    stream,
    imageState: { status: 'ready' },
    purpose: 'zoom',
  });

  assert.equal(wallState.imageUrl, '/frame');
  assert.equal(wallState.isSnapshotStream, true);
  assert.equal(wallState.canZoom, true);
  assert.equal(zoomState.imageUrl, '/stream');
  assert.equal(zoomState.isSnapshotStream, false);
  assert.equal(zoomState.isMjpegStream, true);
});

test('an initial NAS frame failure keeps the wall poller but cannot open zoom', () => {
  const stream = { success: true, mode: 'nas-gateway', snapshotUrl: '/frame', url: '/stream' };
  const state = buildCameraZoomState({ key: 'NAS', stream, imageState: { status: 'error' }, purpose: 'wall' });
  assert.equal(state.canRender, true);
  assert.equal(state.canZoom, false);
  assert.equal(state.imageUrl, '/frame');
  const mounted = buildCameraZoomState({ key: 'NAS', stream, imageState: { status: 'error' }, purpose: 'zoom' });
  assert.equal(mounted.canZoom, true);
  assert.equal(mounted.isMjpegStream, true);
});

test('selects the managed desktop stream at full cadence whenever a zoom stream exists', () => {
  for (const mode of ['rtsps-mjpeg', 'chamber-image-mjpeg']) {
    const stream = { success: true, mode, url: '/managed', snapshotUrl: '/snapshot', sourceGeneration: 'next' };
    const state = buildCameraZoomState({ key: 'DESKTOP', stream });
    assert.equal(state.imageUrl, '/managed');
    assert.equal(state.isMjpegStream, true);
    assert.equal(state.sourceMode, mode);
    assert.equal(state.sourceGeneration, 'next');
  }
  const opaque = buildCameraZoomState({ key: 'CUSTOM', stream: { success: true, mode: 'custom', url: '/image' } });
  assert.equal(opaque.isMjpegStream, false);
});
