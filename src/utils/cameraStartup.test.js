import test from 'node:test';
import assert from 'node:assert/strict';

import * as cameraLifecycle from './cameraStartup.js';
import {
  buildInitialCameraState,
  activateCameraWorkspace,
  cameraStartWithTimeout,
  cameraStartErrorState,
  cameraStartResultState,
  cleanupCameraWorkspace,
  createCameraWorkspaceLifecycle,
  getCameraRetryDelay,
  isCameraSourceRetryable,
} from './cameraStartup.js';

test('marks startable cameras as pending immediately', () => {
  const state = buildInitialCameraState({
    key: 'A2L02_SERIAL',
    name: 'A2L02',
    ip: '192.0.2.94',
    accessCode: '12345678',
    autoCameraSupported: true,
  });

  assert.equal(state.shouldStart, true);
  assert.deepEqual(state.stream, { success: false, pending: true });
  assert.deepEqual(state.imageState, { status: 'loading' });
});

test('starts server-managed cameras without browser credentials', () => {
  const state = buildInitialCameraState({
    key: 'NAS_SERIAL',
    serverManaged: true,
  });

  assert.equal(state.shouldStart, true);
  assert.deepEqual(state.stream, { success: false, pending: true });
  assert.deepEqual(state.imageState, { status: 'loading' });
});

test('desktop custom URL takes precedence over managed discovery while NAS retains its gateway', () => {
  const source = { key: 'FIXTURE', serverManaged: true, customUrl: 'https://camera.example/fixture.jpg' };
  const desktop = { ...source, useLocalCustomUrl: true };
  assert.deepEqual(buildInitialCameraState(desktop), {
    key: source.key,
    shouldStart: false,
    stream: { success: true, mode: 'custom', url: source.customUrl },
    imageState: { status: 'loading' },
  });
  assert.equal(isCameraSourceRetryable(desktop), false);
  assert.equal(buildInitialCameraState(source).shouldStart, true);
  assert.equal(isCameraSourceRetryable(source), true);
});

test('times out a hung camera-start call', async () => {
  await assert.rejects(
    cameraStartWithTimeout(new Promise(() => {}), 5, 'A2L02'),
    /A2L02/,
  );
});

test('normalizes camera start results and errors', () => {
  assert.deepEqual(
    cameraStartResultState({ success: true, url: 'http://127.0.0.1/camera/a', mode: 'chamber-image-mjpeg' }),
    {
      stream: { success: true, url: 'http://127.0.0.1/camera/a', mode: 'chamber-image-mjpeg' },
      imageState: { status: 'loading' },
    },
  );

  assert.deepEqual(cameraStartErrorState(new Error('boom')), {
    stream: { success: false, error: 'boom' },
    imageState: { status: 'error', message: 'boom' },
  });
});

test('bounds automatic camera retries', () => {
  assert.equal(getCameraRetryDelay(0), 1500);
  assert.equal(getCameraRetryDelay(1), 4000);
  assert.equal(getCameraRetryDelay(2), null);
});

test('overlapping source starts only expose the newest operation', () => {
  const lifecycle = createCameraWorkspaceLifecycle();
  lifecycle.activate();
  const { operation: first } = lifecycle.beginSource('A');
  const { operation: other } = lifecycle.beginSource('B');
  const { operation: second, previous } = lifecycle.beginSource('A');
  assert.equal(previous, first);
  assert.notEqual(first.operationId, second.operationId);
  assert.equal(lifecycle.isCurrent(first), false);
  assert.equal(lifecycle.isCurrent(second), true);
  assert.equal(lifecycle.isCurrent(other), true);
  assert.deepEqual(lifecycle.invalidate(), [second, other]);
  lifecycle.activate();
  assert.equal(lifecycle.isCurrent(second), false);
});

test('a timed-out start stops only that operation even if it finishes after a newer start', async () => {
  const lifecycle = createCameraWorkspaceLifecycle();
  lifecycle.activate();
  const { operation: first } = lifecycle.beginSource('A');
  let finishFirst;
  const stops = [];
  const camera = {
    start: ({ operationId }) => (operationId === first.operationId
      ? new Promise((resolve) => { finishFirst = resolve; })
      : Promise.resolve({ success: true })),
    async stop(payload) { stops.push(payload); },
  };
  const start = cameraLifecycle.startCameraOperation;
  assert.equal(typeof start, 'function');
  await assert.rejects(start(camera, first, { serialNumber: 'A' }, { timeoutMs: 1 }), /超时/);
  const { operation: second } = lifecycle.beginSource('A');
  assert.deepEqual(await start(camera, second, { serialNumber: 'A' }), { success: true });
  finishFirst({ success: true });
  await Promise.resolve();
  assert.deepEqual(stops, [{ serialNumber: 'A', operationId: first.operationId }]);
});

test('keeps server-managed custom camera sources retryable', () => {
  assert.equal(isCameraSourceRetryable({
    serverManaged: true,
    customUrl: 'https://camera.internal/stream',
  }), true);
  assert.equal(isCameraSourceRetryable({
    customUrl: 'https://camera.internal/stream',
    ip: '192.168.1.2',
    accessCode: '12345678',
    autoCameraSupported: true,
  }), false);
});

test('unmount cleanup invalidates pending camera starts and releases timers and runtime', async () => {
  const lifecycle = createCameraWorkspaceLifecycle();
  lifecycle.activate();
  const token = lifecycle.capture();
  let resolveStart;
  const pendingStart = new Promise((resolve) => { resolveStart = resolve; });
  let stateWrites = 0;
  let restarts = 0;
  const completion = pendingStart.then(() => lifecycle.runIfCurrent(token, () => {
    stateWrites += 1;
    restarts += 1;
  }));
  const cleared = [];
  const stops = [];
  const { operation } = lifecycle.beginSource('A');
  const cameraWallOpenRef = { current: true };
  const cameraRetryTimersRef = { current: { A: 11, B: 12 } };
  const cameraRetryAttemptsRef = { current: { A: 2 } };
  const restartCameraRef = { current: () => { restarts += 1; } };

  await cleanupCameraWorkspace({
    lifecycle,
    cameraWallOpenRef,
    cameraRetryTimersRef,
    cameraRetryAttemptsRef,
    restartCameraRef,
    clearTimeoutImpl: (timer) => cleared.push(timer),
    camera: { async stop(payload) { stops.push(payload); } },
  });
  resolveStart({ success: true });
  await completion;

  assert.deepEqual(cleared.sort(), [11, 12]);
  assert.deepEqual(cameraRetryTimersRef.current, {});
  assert.deepEqual(cameraRetryAttemptsRef.current, {});
  assert.equal(cameraWallOpenRef.current, false);
  assert.equal(restartCameraRef.current, null);
  assert.deepEqual(stops, [{ serialNumber: 'A', operationId: operation.operationId }]);
  assert.equal(stateWrites, 0);
  assert.equal(restarts, 0);
});

test('runtime replacement reactivates camera state after the old runtime cleanup', async () => {
  const lifecycle = createCameraWorkspaceLifecycle();
  const cameraWallOpenRef = { current: true };
  await cleanupCameraWorkspace({ lifecycle, cameraWallOpenRef });
  assert.equal(cameraWallOpenRef.current, false);

  const token = activateCameraWorkspace({ lifecycle, cameraWallOpenRef });
  assert.equal(cameraWallOpenRef.current, true);
  assert.equal(lifecycle.isCurrent(token), true);
});
