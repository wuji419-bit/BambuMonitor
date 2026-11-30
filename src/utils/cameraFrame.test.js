import test from 'node:test';
import assert from 'node:assert/strict';
import * as frameUtilities from './cameraFrame.js';

test('camera contain fits the entire source while cover deliberately crops', () => {
  assert.equal(typeof frameUtilities.getCameraFrameRect, 'function');
  const source = { width: 300, height: 300, sourceWidth: 1600, sourceHeight: 900 };
  assert.deepEqual(frameUtilities.getCameraFrameRect({ ...source, fit: 'contain' }), [0, 65.625, 300, 168.75]);
  const cover = frameUtilities.getCameraFrameRect({ ...source, fit: 'cover' });
  assert.ok(cover[0] < 0);
  assert.equal(cover[3], 300);
});

test('a failed snapshot becomes stale without hiding its last good frame', () => {
  const state = buildCameraPollErrorState({ status: 'ready', lastFrameAt: 1000 });
  assert.equal(state.status, 'stale');
  assert.equal(state.lastFrameAt, 1000);
  assert.match(state.message, /停止更新/);
  assert.equal(buildCameraPollErrorState(state).status, 'stale');
});

test('stale snapshot errors retain the latest successful receipt even before ready is published', () => {
  const error = buildCameraPollErrorState({ lastFrameAt: 1000 });
  assert.equal(error.status, 'stale');
  assert.equal(error.lastFrameAt, 1000);
});

import {
  buildCameraPollErrorState,
  createVisibilityAwareCameraPoller,
  isChamberSnapshotStream,
  shouldRestartCameraAfterImageError,
  usesCameraStartupTimeout,
} from './cameraFrame.js';

test('recognizes chamber snapshot streams that should be actively repainted', () => {
  assert.equal(isChamberSnapshotStream({ mode: 'chamber-image-mjpeg', snapshotUrl: 'http://127.0.0.1:2322/camera-frame/a' }), true);
  assert.equal(isChamberSnapshotStream({ mode: 'rtsps-mjpeg', snapshotUrl: 'http://127.0.0.1:2322/camera-frame/a' }), false);
  assert.equal(isChamberSnapshotStream({ mode: 'chamber-image-mjpeg', url: 'http://127.0.0.1:2322/camera/a' }), false);
});

test('reads opaque source IDs even on silent and timeout responses', () => {
  const header = { 'x-bambu-source-id': 'bambu_2-abc' };
  assert.equal(frameUtilities.readCameraSourceId(new Response(null, { headers: header })), 'bambu_2-abc');
  assert.equal(frameUtilities.readCameraSourceId(new Response(null, { status: 504, headers: header })), 'bambu_2-abc');
});

test('treats missing revisions and malformed identity headers as unversioned', () => {
  assert.equal(frameUtilities.readCameraSourceId(new Response()), null);
  assert.equal(frameUtilities.readCameraSourceId(new Response(null, { headers: { 'x-bambu-source-id': 'bad, joined' } })), null);
});

test('retry advances a pending snapshot poll without starting duplicate work', async () => {
  const queued = new Map();
  let timer = 0;
  let requests = 0;
  const poller = createVisibilityAwareCameraPoller({
    cardVisible: true,
    setTimeoutImpl(callback, delay) {
      queued.set(++timer, { callback, delay });
      return timer;
    },
    clearTimeoutImpl(id) { queued.delete(id); },
    poll() { requests += 1; },
  });
  poller.start();
  const [id, first] = [...queued.entries()][0];
  queued.delete(id);
  await first.callback();
  assert.deepEqual([...queued.values()].map(item => item.delay), [700]);
  poller.retry();
  poller.retry();
  assert.deepEqual([...queued.values()].map(item => item.delay), [0]);
  assert.equal(requests, 1);
  poller.setVisibility({ cardVisible: false });
  poller.retry();
  assert.equal(queued.size, 0);
  poller.stop();
});

test('retry aborts the in-flight request and schedules its replacement immediately', async () => {
  const queued = new Map();
  const attempts = [];
  let timer = 0;
  const failures = [];
  const poller = createVisibilityAwareCameraPoller({
    cardVisible: true,
    setTimeoutImpl(callback, delay) {
      queued.set(++timer, { callback, delay });
      return timer;
    },
    clearTimeoutImpl(id) { queued.delete(id); },
    async poll(signal) {
      attempts.push(signal);
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    onError(error) { failures.push(error); },
  });
  poller.start();
  const [id, first] = [...queued.entries()][0];
  queued.delete(id);
  const running = first.callback();
  poller.retry();
  await running;
  assert.equal(attempts[0].aborted, true);
  assert.deepEqual([...queued.values()].map(item => item.delay), [0]);
  assert.deepEqual(failures, []);
  poller.stop();
});

test('managed camera consumers own their frame deadlines and retries', () => {
  assert.equal(usesCameraStartupTimeout({
    success: true,
    mode: 'nas-gateway',
    snapshotUrl: '/frame',
    url: '/stream',
  }), false);
  assert.equal(usesCameraStartupTimeout({ success: true, mode: 'custom', url: '/image' }), true);
  assert.deepEqual(buildCameraPollErrorState(), {
    status: 'error',
    message: '摄像头没有返回画面，将自动重试',
  });
});

test('snapshot polling errors keep the warm printer connection instead of restarting it', () => {
  assert.equal(shouldRestartCameraAfterImageError({ status: 'error' }, {
    mode: 'chamber-image-mjpeg', snapshotUrl: '/camera-frame/A2',
  }, true), false);
  assert.equal(shouldRestartCameraAfterImageError({ status: 'error' }, {
    mode: 'rtsps-mjpeg', url: '/camera/A',
  }, true), false);
  assert.equal(shouldRestartCameraAfterImageError({ status: 'error' }, {
    mode: 'nas-gateway', snapshotUrl: '/frame', url: '/stream',
  }, true), false);
  assert.equal(shouldRestartCameraAfterImageError({ status: 'ready' }, {}, true), false);
  assert.equal(shouldRestartCameraAfterImageError({ status: 'error' }, {}, false), false);
});

test('managed MJPEG yields each length-delimited frame across arbitrary chunks', async () => {
  const encoder = new TextEncoder();
  const sample = encoder.encode('--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: 4\r\n\r\n1234\r\n--ffmpeg\r\nContent-Type: image/jpeg\r\nContent-Length: 3\r\n\r\n567\r\n--ffmpeg--\r\n');
  const body = new ReadableStream({
    start(controller) {
      for (let index = 0; index < sample.length; index += 7) controller.enqueue(sample.subarray(index, index + 7));
      controller.close();
    },
  });
  const response = new Response(body, { headers: { 'Content-Type': 'multipart/x-mixed-replace;boundary="ffmpeg"' } });
  const frames = [];
  for await (const frame of frameUtilities.readManagedMjpegFrames(response)) frames.push(new TextDecoder().decode(frame));
  assert.deepEqual(frames, ['1234', '567']);
  assert.equal(body.locked, false);
});

test('managed MJPEG rejects oversize or truncated parts and releases the reader', async () => {
  const headers = { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' };
  for (const [part, limit, expected] of [
    ['Content-Type: image/jpeg\r\nContent-Length: 10\r\n\r\n', 5, /size/],
    ['Content-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n123', 10, /incomplete/],
  ]) {
    const response = new Response(`--frame\r\n${part}`, { headers });
    await assert.rejects(async () => {
      for await (const bytes of frameUtilities.readManagedMjpegFrames(response, { maxFrameBytes: limit })) assert.fail(String(bytes));
    }, expected);
    assert.equal(response.body.locked, false);
  }
});

test('snapshots enforce the frame size limit without a Content-Length header', async () => {
  const response = new Response(new Uint8Array(7));
  await assert.rejects(frameUtilities.readCameraSnapshot(response, 6), /too large/);
  assert.equal(response.body.locked, false);
});

test('MJPEG deadline is renewed by frames and releases an open silent request', async () => {
  let callback;
  let scheduled;
  let now = 0;
  let receiptArrived;
  let networkSignal;
  const deadline = frameUtilities.withCameraFrameDeadline((signal, onFrame) => {
    networkSignal = signal;
    receiptArrived = onFrame;
    return new Promise(() => {});
  }, {
    now: () => now,
    setTimeoutImpl: (fn, delay) => { callback = fn; scheduled = delay; return 1; },
    clearTimeoutImpl: () => { callback = undefined; },
  });
  assert.equal(scheduled, 16000);
  now = 1000;
  receiptArrived();
  assert.equal(scheduled, 8000);
  assert.equal(networkSignal.aborted, false);
  now = 9000;
  callback();
  await assert.rejects(deadline, { name: 'TimeoutError' });
  assert.equal(networkSignal.aborted, true);
  assert.equal(callback, undefined);
});

test('managed startup is bounded even with HTTP headers, bad frames and partial JPEGs', async () => {
  let advanceDeadline;
  let scheduled;
  let now = 0;
  let controller;
  let onBadFrame;
  const badFrame = new Promise(resolve => { onBadFrame = resolve; });
  const body = new ReadableStream({ start(value) { controller = value; } });
  const response = new Response(body, { headers: { 'Content-Type': 'multipart/x-mixed-replace;boundary=frame' } });
  const deadline = frameUtilities.withCameraFrameDeadline((signal, renewDeadline) =>
    frameUtilities.consumeManagedMjpegFrames(response, {
      signal, renewDeadline, async receive() {
        onBadFrame();
        throw new Error('decode failed');
      },
    }), {
    now: () => now,
    setTimeoutImpl(callback, delay) { advanceDeadline = callback; scheduled = now + delay; return 1; },
    clearTimeoutImpl() {},
  });
  const encode = value => new TextEncoder().encode(value);
  now = 9000;
  controller.enqueue(encode('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 3\r\n\r\nbad'));
  await badFrame;
  now = 15000;
  controller.enqueue(encode('\r\n--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 5\r\n\r\nx'));
  assert.equal(scheduled, 16000);
  now = 16000;
  advanceDeadline();
  await assert.rejects(deadline, { name: 'TimeoutError' });
  controller.close();
});

test('managed camera reports known failure immediately and separates it from first-frame timeout', async () => {
  const failure = new Error('fixture backend unavailable');
  const deadline = frameUtilities.withCameraFrameDeadline(async () => { throw failure; }, {
    setTimeoutImpl: () => 1,
    clearTimeoutImpl() {},
  });
  await assert.rejects(deadline, error => error === failure);
  assert.deepEqual(buildCameraPollErrorState({}, failure), {
    status: 'error', message: '摄像头流暂不可用，正在自动重试',
  });
  assert.deepEqual(buildCameraPollErrorState({}, { name: 'TimeoutError' }), {
    status: 'error', message: '等待摄像头首帧超时，正在自动重试',
  });
});

test('pauses NAS polling while hidden and resumes without overlapping requests', async () => {
  let nextTimer = 1;
  let now = 0;
  const timers = new Map();
  const requests = [];
  const poller = createVisibilityAwareCameraPoller({
    documentVisible: true,
    cardVisible: false,
    setTimeoutImpl(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, dueAt: now + delay });
      return id;
    },
    clearTimeoutImpl(id) { timers.delete(id); },
    async poll(signal) {
      requests.push(signal);
      if (requests.length > 1) return;
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    },
  });

  const runNext = async () => {
    const entry = [...timers.entries()].sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
    assert.ok(entry, 'expected a scheduled camera poll');
    const [id, timer] = entry;
    timers.delete(id);
    now = timer.dueAt;
    await timer.callback();
  };
  const advanceBy = async (duration) => {
    const target = now + duration;
    while ([...timers.values()].some((timer) => timer.dueAt <= target)) {
      await runNext();
    }
    now = target;
  };

  poller.start();
  assert.equal(timers.size, 0, 'offscreen cards do not start the timeout budget');
  poller.setVisibility({ cardVisible: true });
  const firstPoll = runNext();
  await Promise.resolve();
  assert.equal(requests.length, 1);

  poller.setVisibility({ documentVisible: false });
  await firstPoll;
  assert.equal(requests[0].aborted, true);
  await advanceBy(30_000);
  assert.equal(timers.size, 0, 'hidden time beyond eight seconds schedules no failures');
  assert.equal(requests.length, 1);

  poller.setVisibility({ documentVisible: true });
  await runNext();
  assert.equal(requests.length, 2, 'visibility restoration resumes requests');
  poller.stop();
  assert.equal(timers.size, 0);
});

test('resume before an aborted request settles keeps one poll in flight and prevents stale paint', async () => {
  let nextTimer = 1;
  const timers = new Map();
  let resolveFirst;
  const firstSettled = new Promise((resolve) => { resolveFirst = resolve; });
  let requests = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const paints = [];
  const poller = createVisibilityAwareCameraPoller({
    documentVisible: true,
    cardVisible: true,
    setTimeoutImpl(callback) {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeoutImpl(id) { timers.delete(id); },
    async poll(signal) {
      const request = ++requests;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (request === 1) await firstSettled;
      if (!signal.aborted) paints.push(request);
      concurrent -= 1;
    },
  });
  const runNext = async () => {
    const entry = timers.entries().next().value;
    assert.ok(entry, 'expected a scheduled camera poll');
    const [id, callback] = entry;
    timers.delete(id);
    await callback();
  };

  poller.start();
  const firstPoll = runNext();
  await Promise.resolve();
  poller.setVisibility({ cardVisible: false });
  poller.setVisibility({ cardVisible: true });

  if (timers.size > 0) await runNext();
  resolveFirst();
  await firstPoll;
  await runNext();
  poller.stop();

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(paints, [2]);
});

test('stopping a source discards a failure that settles after abort', async () => {
  let run;
  let rejectPoll;
  const errors = [];
  const poller = createVisibilityAwareCameraPoller({
    cardVisible: true,
    setTimeoutImpl(callback) { run = callback; return 1; },
    poll() { return new Promise((_, reject) => { rejectPoll = reject; }); },
    onError(error) { errors.push(error); },
  });
  poller.start();
  const active = run();
  poller.stop();
  rejectPoll(new Error('late decode failure from retired source'));
  await active;
  assert.deepEqual(errors, []);
});
