import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import cameraStream from '../electron/camera-stream.cjs';
import { createCameraSourceManager } from './camera-source-manager.js';

const { createChamberFrameParser, createJpegStreamParser } = cameraStream;

class FakeChamberStream extends EventEmitter {
  static instances = [];

  constructor(options) {
    super();
    this.options = options;
    this.startCalls = 0;
    this.stopCalls = 0;
    FakeChamberStream.instances.push(this);
  }

  start() {
    this.startCalls += 1;
    return this;
  }

  stop() {
    this.stopCalls += 1;
  }
}

function createManualTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimeout(callback, delay) {
      const handle = { id: nextId++ };
      scheduled.set(handle.id, { callback, delay, handle });
      return handle;
    },
    clearTimeout(handle) {
      if (handle) scheduled.delete(handle.id);
    },
    count(delay) {
      return [...scheduled.values()].filter((timer) => delay === undefined || timer.delay === delay).length;
    },
    runOne(delay) {
      const timer = [...scheduled.values()].find((candidate) => candidate.delay === delay);
      assert.ok(timer, `expected a ${delay}ms timer`);
      scheduled.delete(timer.handle.id);
      timer.callback();
    },
  };
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killCalls = [];
  }

  kill(signal) {
    this.killCalls.push(signal);
    return true;
  }
}

function createSpawnHarness() {
  const calls = [];
  return {
    calls,
    spawnImpl(command, args, options) {
      const child = new FakeChild();
      calls.push({ command, args, options, child });
      return child;
    },
  };
}

function byteStream(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function response(chunks, { contentType = 'image/jpeg', url = 'http://camera.local/live' } = {}) {
  return {
    ok: true,
    status: 200,
    url,
    headers: {
      get(name) {
        if (name.toLowerCase() === 'content-type') return contentType;
        return null;
      },
    },
    body: byteStream(chunks),
  };
}

function redirectResponse(location, { status = 302, url = 'http://camera.local/live' } = {}) {
  return {
    ok: false,
    status,
    url,
    headers: {
      get(name) {
        return name.toLowerCase() === 'location' ? location : null;
      },
    },
    body: null,
  };
}

async function flushPromises() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

async function assertPending(promise) {
  let settled = false;
  promise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await Promise.resolve();
  assert.equal(settled, false);
}

test('snapshot records pair each JPEG with the opaque revision of its receipt', async (t) => {
  const manager = createCameraSourceManager({ ChamberImageStreamImpl: FakeChamberStream });
  t.after(() => manager.shutdown());
  manager.configure({ serialNumber: 'RECEIPT', name: 'P1S', ip: '192.0.2.5', accessCode: 'fixture' });
  const delivered = [];
  const unsubscribe = manager.subscribe('RECEIPT', (frame, frameId) => delivered.push({ frame, frameId }));
  t.after(unsubscribe);
  const first = FakeChamberStream.instances.at(-1);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  first.emit('frame', jpeg);
  const record = manager.getLatestFrameRecord('RECEIPT');
  assert.match(record.frameId, /^[a-z0-9-]+$/i);
  assert.deepEqual(record, delivered[0]);
  assert.deepEqual(manager.getLatestFrameRecord('RECEIPT'), record);
  assert.deepEqual(manager.getLatestFrame('RECEIPT'), jpeg);
  first.emit('frame', Buffer.from(jpeg));
  assert.notEqual(manager.getLatestFrameRecord('RECEIPT').frameId, record.frameId);
  assert.deepEqual(manager.getLatestFrameRecord('RECEIPT'), delivered[1]);

  manager.configure({ serialNumber: 'RECEIPT', name: 'P1S', ip: '192.0.2.6', accessCode: 'fixture' });
  first.emit('frame', jpeg);
  assert.equal(manager.getLatestFrameRecord('RECEIPT'), null);
  FakeChamberStream.instances.at(-1).emit('frame', jpeg);
  const replacement = manager.getLatestFrameRecord('RECEIPT');
  assert.notEqual(replacement.frameId, delivered[1].frameId);
  assert.deepEqual(replacement, delivered[2]);
});

test('bounded JPEG stream parser handles split markers and recovers after oversized data', () => {
  const frames = [];
  const warnings = [];
  const parser = createJpegStreamParser({
    maxFrameBytes: 8,
    maxBufferBytes: 12,
    onFrame: (frame) => frames.push(frame),
    onWarn: (warning) => warnings.push(warning),
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);

  parser(Buffer.from([0x00, 0x01, 0xff]));
  parser(Buffer.from([0xd8, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15]));
  parser(Buffer.from([0x16, 0x17, 0x18]));
  parser(jpeg.subarray(0, 1));
  parser(jpeg.subarray(1));

  assert.deepEqual(frames, [jpeg]);
  assert.equal(warnings.length > 0, true);
});

test('chamber parser skips oversized declared payload and parses the following frame', () => {
  const frames = [];
  const warnings = [];
  const parser = createChamberFrameParser({
    maxFrameBytes: 8,
    maxBufferBytes: 24,
    onFrame: (frame) => frames.push(frame),
    onWarn: (warning) => warnings.push(warning),
  });
  const oversizedHeader = Buffer.alloc(16);
  oversizedHeader.writeUIntLE(10, 0, 3);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const validHeader = Buffer.alloc(16);
  validHeader.writeUIntLE(jpeg.length, 0, 3);

  parser(oversizedHeader);
  assert.equal(warnings.length, 1);
  parser(Buffer.concat([Buffer.alloc(10, 1), validHeader, jpeg]));

  assert.deepEqual(frames, [jpeg]);
  assert.equal(warnings.length, 1);
});

function createManager(overrides = {}) {
  FakeChamberStream.instances = [];
  return createCameraSourceManager({
    ChamberImageStreamImpl: FakeChamberStream,
    random: () => 0,
    ...overrides,
  });
}

test('expired cached frames are not returned as live and recover on the next frame', async () => {
  let clock = 1000;
  const manager = createManager({ now: () => clock, maxFrameAgeMs: 100 });
  manager.configure({ serialNumber: 'FRESH_A', model: 'P1S', ip: '192.168.1.20', accessCode: 'test' });
  const release = manager.acquire('FRESH_A');
  const stream = FakeChamberStream.instances[0];
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  try {
    stream.emit('frame', jpeg);
    assert.deepEqual(manager.getLatestFrame('FRESH_A'), jpeg);
    clock += 101;
    assert.equal(manager.getLatestFrame('FRESH_A'), null, 'old JPEG data is not a live frame');
    stream.emit('frame', jpeg);
    assert.deepEqual(manager.getLatestFrame('FRESH_A'), jpeg);
    assert.equal(FakeChamberStream.instances.length, 1, 'freshness checks do not create extra printer connections');
  } finally {
    release();
    await manager.shutdown();
  }
});

test('silent chamber streams are retired and retried without a new lease for each poll', async () => {
  const timers = createManualTimers();
  let clock = 1000;
  const manager = createManager({ timers, now: () => clock, maxFrameAgeMs: 100 });
  manager.configure({ serialNumber: 'STALLED', model: 'P1S', ip: '192.168.1.20', accessCode: 'test' });
  manager.acquire('STALLED');
  const first = FakeChamberStream.instances[0];
  first.emit('frame', Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
  clock += 101;
  try {
    timers.runOne(100);
    assert.equal(first.stopCalls, 1);
    assert.equal(manager.getLatestFrame('STALLED'), null);
    assert.equal(timers.count(1000), 1, 'one shared retry, not a retry per consumer');
    timers.runOne(1000);
    assert.equal(FakeChamberStream.instances.length, 2);
    assert.equal(manager.inspect()[0].refs, 1);
  } finally {
    await manager.shutdown();
  }
  assert.equal(timers.count(), 0, 'shutdown clears frame deadlines as well as retry timers');
});

test('a silent FFmpeg source also has a bounded first-frame wait', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ timers, spawnImpl: spawn.spawnImpl, maxFrameAgeMs: 100 });
  manager.configure({ serialNumber: 'STALLED_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'test' });
  manager.acquire('STALLED_X');
  const child = spawn.calls[0].child;
  child.kill = function kill(signal) { this.killCalls.push(signal); this.emit('exit', 0); return true; };
  try {
    timers.runOne(100);
    assert.deepEqual(child.killCalls, ['SIGTERM']);
    assert.equal(timers.count(1000), 1);
  } finally {
    await manager.shutdown();
  }
  assert.equal(timers.count(), 0);
});

test('twenty consumers share one chamber-image upstream per normalized serial', () => {
  const manager = createManager();
  manager.configure({
    serialNumber: ' serial_a ',
    model: 'P1S',
    ip: '192.168.1.20',
    accessCode: 'camera-secret',
  });

  const releases = Array.from({ length: 20 }, (_, index) => (
    manager.acquire(index % 2 === 0 ? 'SERIAL_A' : ' serial_a ')
  ));

  assert.equal(FakeChamberStream.instances.length, 1);
  assert.equal(FakeChamberStream.instances[0].startCalls, 1);
  assert.equal(manager.inspect()[0].refs, 20);
  releases.forEach((release) => release());
});

test('subscriptions hold references and the idle stop is canceled by reacquire', () => {
  const timers = createManualTimers();
  const manager = createManager({ timers });
  manager.configure({
    serialNumber: 'SERIAL_A',
    model: 'P1S',
    ip: '192.168.1.20',
    accessCode: 'camera-secret',
  });
  const firstFrames = [];
  const secondFrames = [];

  const unsubscribeFirst = manager.subscribe('SERIAL_A', (frame) => firstFrames.push(frame));
  const unsubscribeSecond = manager.subscribe('SERIAL_A', (frame) => secondFrames.push(frame));
  const stream = FakeChamberStream.instances[0];
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  stream.emit('frame', jpeg);

  assert.equal(stream.startCalls, 1);
  assert.deepEqual(firstFrames, [jpeg]);
  assert.deepEqual(secondFrames, [jpeg]);
  unsubscribeFirst();
  unsubscribeFirst();
  assert.equal(timers.count(30_000), 0);
  unsubscribeSecond();
  assert.equal(timers.count(30_000), 1);

  const release = manager.acquire('SERIAL_A');
  assert.equal(timers.count(30_000), 0);
  assert.equal(stream.startCalls, 1);
  release();
  timers.runOne(30_000);
  assert.equal(stream.stopCalls, 1);
});

test('duplicate callback subscriptions keep independent listener leases', () => {
  const timers = createManualTimers();
  const manager = createManager({ timers });
  manager.configure({
    serialNumber: 'SERIAL_A', model: 'P1S', ip: '192.168.1.20', accessCode: 'secret',
  });
  const frames = [];
  const listener = (frame) => frames.push(frame);
  const unsubscribeFirst = manager.subscribe('SERIAL_A', listener);
  const unsubscribeSecond = manager.subscribe('SERIAL_A', listener);
  const stream = FakeChamberStream.instances[0];
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);

  stream.emit('frame', jpeg);
  assert.equal(frames.length, 2);
  assert.equal(manager.inspect()[0].refs, 2);
  assert.equal(manager.inspect()[0].listeners, 2);

  unsubscribeFirst();
  stream.emit('frame', jpeg);
  assert.equal(frames.length, 3);
  assert.equal(manager.inspect()[0].refs, 1);
  assert.equal(manager.inspect()[0].listeners, 1);

  unsubscribeSecond();
  assert.equal(manager.inspect()[0].refs, 0);
  assert.equal(manager.inspect()[0].listeners, 0);
});

test('selects sources, reports safe misconfiguration, and applies bounded backoff', () => {
  let fetchCalls = 0;
  const manager = createManager({ fetchImpl: () => { fetchCalls += 1; } });
  manager.configure({ serialNumber: 'A1', model: 'A1 mini', ip: '192.168.1.1', accessCode: 'a' });
  manager.configure({ serialNumber: 'A2', model: 'A2', ip: '192.168.1.2', accessCode: 'b' });
  manager.configure({ serialNumber: 'X1', model: 'X1 Carbon', ip: '192.168.1.3', accessCode: 'c' });
  manager.configure({ serialNumber: 'P2', cameraMode: 'rtsps', ip: '192.168.1.4' });
  manager.configure({
    serialNumber: 'EXT',
    model: 'P1S',
    ip: '192.168.1.5',
    accessCode: 'built-in-secret',
    customUrl: 'ftp://user:url-secret@example.test/live',
  });
  manager.configure({
    serialNumber: 'FALLBACK',
    model: 'P1S',
    ip: '192.168.1.6',
    accessCode: 'fallback-secret',
    customUrl: '   ',
    cameraUrl: 'https://camera.example.test/live',
  });

  const records = Object.fromEntries(manager.inspect().map((entry) => [entry.serialNumber, entry]));
  assert.equal(records.A1.mode, 'chamber-image');
  assert.equal(records.A2.mode, 'chamber-image');
  assert.equal(records.X1.mode, 'rtsps');
  assert.equal(records.P2.status, 'misconfigured');
  assert.equal(records.EXT.mode, 'external-http');
  assert.equal(records.EXT.status, 'misconfigured');
  assert.equal(records.FALLBACK.mode, 'external-http');
  const inspection = JSON.stringify(records);
  for (const secret of ['192.168.1.5', 'built-in-secret', 'url-secret', 'ftp://']) {
    assert.equal(inspection.includes(secret), false);
  }
  manager.acquire('EXT');
  assert.equal(fetchCalls, 0);
  assert.deepEqual([0, 1, 2, 3, 8].map(manager.retryDelay), [1000, 2000, 4000, 8000, 30_000]);
});

test('retry jitter never exceeds the hard thirty-second cap', () => {
  const manager = createManager({ random: () => 1 });

  assert.equal(manager.retryDelay(8), 30_000);
});

test('same configuration is a no-op and changed configuration replaces an active source', () => {
  const manager = createManager();
  const device = {
    serialNumber: 'SERIAL_A',
    model: 'P1S',
    ip: '192.168.1.20',
    accessCode: 'first-secret',
  };
  manager.configure(device);
  const originalSourceId = manager.getSourceId('SERIAL_A');
  const release = manager.acquire('SERIAL_A');
  const first = FakeChamberStream.instances[0];

  assert.equal(manager.configure({ ...device }), false);
  assert.equal(manager.getSourceId('SERIAL_A'), originalSourceId);
  assert.equal(FakeChamberStream.instances.length, 1);
  assert.equal(first.stopCalls, 0);

  assert.equal(manager.configure({ ...device, accessCode: 'second-secret' }), true);
  assert.notEqual(manager.getSourceId('SERIAL_A'), originalSourceId);
  assert.equal(first.stopCalls, 1);
  assert.equal(FakeChamberStream.instances.length, 2);
  assert.equal(FakeChamberStream.instances[1].startCalls, 1);
  release();
});

test('external fingerprint normalizes URLs and privately includes credential-derived auth', async () => {
  const fetchCalls = [];
  const manager = createManager({
    fetchImpl(url, options) {
      fetchCalls.push({ url, options });
      return new Promise(() => {});
    },
  });
  manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'http://camera-user:secret-a@camera.local:80/live',
  });
  manager.acquire('HTTP_A');

  assert.equal(manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'http://camera-user:secret-a@camera.local/live',
  }), false);
  assert.equal(fetchCalls.length, 1);

  assert.equal(manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'http://camera-user:secret-b@camera.local/live',
  }), true);
  assert.equal(fetchCalls.length, 2);
  assert.equal(JSON.stringify(manager.inspect()).includes('secret-'), false);
  await manager.shutdown();
});

test('external fingerprint ignores header insertion order and field-name casing', async () => {
  const fetchCalls = [];
  const manager = createManager({
    fetchImpl(url, options) {
      fetchCalls.push({ url, options });
      return new Promise(() => {});
    },
  });
  manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'https://camera.local/live',
    headers: {
      'X-Camera-Token': 'camera-value',
      Authorization: 'Bearer private-token',
    },
  });
  manager.acquire('HTTP_A');

  assert.equal(manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'https://camera.local/live',
    headers: {
      authorization: 'Bearer private-token',
      'x-camera-token': 'camera-value',
    },
  }), false);
  assert.equal(fetchCalls.length, 1);
  assert.equal(JSON.stringify(manager.inspect()).includes('private-token'), false);
  await manager.shutdown();
});

test('listener failures and mutations are isolated and latest frames are defensive copies', async () => {
  const logs = [];
  const manager = createManager({ logger: { warn: (...args) => logs.push(args) } });
  manager.configure({
    serialNumber: 'SERIAL_A', model: 'P1S', ip: '192.168.1.20', accessCode: 'secret',
  });
  const received = [];
  manager.subscribe('SERIAL_A', (frame) => {
    frame[2] = 0x99;
    throw new Error('listener leaked-secret');
  });
  manager.subscribe('SERIAL_A', () => Promise.reject(new Error('async leaked-secret')));
  manager.subscribe('SERIAL_A', (frame) => received.push(frame));
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);

  FakeChamberStream.instances[0].emit('frame', jpeg);
  await flushPromises();

  assert.deepEqual(received, [jpeg]);
  const firstCopy = manager.getLatestFrame('SERIAL_A');
  firstCopy[2] = 0x88;
  assert.deepEqual(manager.getLatestFrame('SERIAL_A'), jpeg);
  assert.equal(JSON.stringify(logs).includes('leaked-secret'), false);
});

test('a throwing then getter is isolated from later frame listeners', () => {
  const logs = [];
  const manager = createManager({ logger: { warn: (...args) => logs.push(args) } });
  manager.configure({
    serialNumber: 'SERIAL_A', model: 'P1S', ip: '192.168.1.20', accessCode: 'secret',
  });
  const frames = [];
  manager.subscribe('SERIAL_A', () => ({
    get then() {
      throw new Error('then-getter-secret');
    },
  }));
  manager.subscribe('SERIAL_A', (frame) => frames.push(frame));
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);

  assert.doesNotThrow(() => FakeChamberStream.instances[0].emit('frame', jpeg));
  assert.deepEqual(frames, [jpeg]);
  assert.equal(JSON.stringify(logs).includes('then-getter-secret'), false);
});

test('RTSPS uses exact FFmpeg arguments, parses split JPEGs, and restarts with reset backoff', () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'rtsp-secret',
  });
  const frames = [];
  manager.subscribe('SERIAL_X', (frame) => frames.push(frame));

  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, 'ffmpeg');
  assert.deepEqual(spawn.calls[0].args, [
    '-hide_banner', '-loglevel', 'warning', '-rtsp_transport', 'tcp',
    '-i', 'rtsps://bblp:rtsp-secret@192.168.1.40:322/streaming/live/1',
    '-an', '-vf', 'fps=4,scale=960:-1', '-q:v', '6', '-f', 'image2pipe',
    '-vcodec', 'mjpeg', 'pipe:1',
  ]);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  spawn.calls[0].child.stdout.emit('data', jpeg.subarray(0, 1));
  spawn.calls[0].child.stdout.emit('data', jpeg.subarray(1));
  assert.deepEqual(frames, [jpeg]);

  spawn.calls[0].child.emit('exit', 1);
  assert.equal(timers.count(1000), 1);
  timers.runOne(1000);
  assert.equal(spawn.calls.length, 2);
  spawn.calls[1].child.emit('error', new Error('private rtsp-secret'));
  assert.equal(timers.count(2000), 1);
  timers.runOne(2000);
  spawn.calls[2].child.stdout.emit('data', jpeg);
  spawn.calls[2].child.emit('exit', 1);
  assert.equal(timers.count(1000), 1);
});

test('external HTTP strips URL credentials, sends Basic auth, and caches a JPEG snapshot', async () => {
  const fetchCalls = [];
  const jpeg = Buffer.from([0xff, 0xd8, 0x20, 0xff, 0xd9]);
  const manager = createManager({
    fetchImpl(url, options) {
      fetchCalls.push({ url, options });
      return Promise.resolve(response([jpeg], { url: String(url) }));
    },
  });
  manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'https://camera-user:camera-password@camera.local/snapshot?quality=1',
  });
  const frames = [];
  manager.subscribe('HTTP_A', (frame) => frames.push(frame));

  await flushPromises();

  assert.equal(fetchCalls.length, 1);
  assert.equal(String(fetchCalls[0].url), 'https://camera.local/snapshot?quality=1');
  assert.equal(
    fetchCalls[0].options.headers.Authorization,
    `Basic ${Buffer.from('camera-user:camera-password').toString('base64')}`,
  );
  assert.deepEqual(frames, [jpeg]);
  const publicState = JSON.stringify(manager.inspect());
  assert.equal(publicState.includes('camera-password'), false);
  assert.equal(publicState.includes('camera.local'), false);
});

test('external HTTP rejects cross-origin redirects before forwarding secret headers', async () => {
  const timers = createManualTimers();
  const fetchCalls = [];
  const manager = createManager({
    fetchImpl(url, options) {
      fetchCalls.push({ url: String(url), options });
      return Promise.resolve(redirectResponse('https://other-camera.local/live'));
    },
    timers,
  });
  manager.configure({
    serialNumber: 'HTTP_A',
    customUrl: 'http://camera.local/live',
    headers: { Authorization: 'Bearer redirect-secret' },
  });
  manager.acquire('HTTP_A');

  await flushPromises();

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].options.redirect, 'manual');
  assert.equal(fetchCalls[0].options.headers.Authorization, 'Bearer redirect-secret');
  assert.equal(fetchCalls.some((call) => call.url.includes('other-camera.local')), false);
  assert.equal(JSON.stringify(manager.inspect()).includes('redirect-secret'), false);
  await manager.shutdown();
});

test('external HTTP follows at most three same-origin redirects', async () => {
  const timers = createManualTimers();
  const fetchCalls = [];
  const manager = createManager({
    fetchImpl(url, options) {
      const current = String(url);
      fetchCalls.push({ url: current, options });
      const next = current.endsWith('/one') ? '/two' : '/one';
      return Promise.resolve(redirectResponse(next, { url: current }));
    },
    timers,
  });
  manager.configure({ serialNumber: 'HTTP_A', customUrl: 'http://camera.local/one' });
  manager.acquire('HTTP_A');

  await flushPromises();

  assert.equal(fetchCalls.length, 4);
  assert.equal(fetchCalls.every((call) => call.options.redirect === 'manual'), true);
  assert.equal(timers.count(1000), 1);
  await manager.shutdown();
});

test('external multipart MJPEG is parsed across chunks and a non-http redirect is rejected', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0x30, 0x31, 0xff, 0xd9]);
  const fetchResults = [
    response([
      Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\n\r\n'), jpeg.subarray(0, 3)]),
      Buffer.concat([jpeg.subarray(3), Buffer.from('\r\n--frame--\r\n')]),
    ], { contentType: 'multipart/x-mixed-replace; boundary=frame' }),
    response([jpeg], { url: 'file:///private/camera.jpg' }),
  ];
  const manager = createManager({ fetchImpl: () => Promise.resolve(fetchResults.shift()) });
  manager.configure({ serialNumber: 'HTTP_A', cameraUrl: 'http://camera.local/live' });
  const frames = [];
  const unsubscribe = manager.subscribe('HTTP_A', (frame) => frames.push(frame));
  await flushPromises();
  assert.deepEqual(frames, [jpeg]);

  unsubscribe();
  manager.configure({ serialNumber: 'HTTP_B', customUrl: 'http://camera.local/redirect' });
  manager.subscribe('HTTP_B', () => assert.fail('redirected frame must not be delivered'));
  await flushPromises();
  assert.equal(manager.getLatestFrame('HTTP_B'), null);
});

test('external HTTP aborts a stalled request after eight seconds', async () => {
  const timers = createManualTimers();
  const controllers = [];
  class FakeAbortController {
    constructor() {
      this.signal = { aborted: false };
      controllers.push(this);
    }

    abort() {
      this.signal.aborted = true;
    }
  }
  const manager = createManager({
    AbortControllerImpl: FakeAbortController,
    fetchImpl: () => new Promise(() => {}),
    timers,
  });
  manager.configure({ serialNumber: 'HTTP_A', customUrl: 'http://camera.local/stalled' });
  manager.acquire('HTTP_A');

  assert.equal(timers.count(8000), 1);
  timers.runOne(8000);
  assert.equal(controllers[0].signal.aborted, true);
  await manager.shutdown();
});

test('HTTP timeout schedules recovery even if an upstream ignores cancellation', async () => {
  const timers = createManualTimers();
  const manager = createManager({ timers, fetchImpl: () => new Promise(() => {}) });
  manager.configure({ serialNumber: 'HTTP_STUCK', cameraUrl: 'http://camera.test/stalled' });
  manager.acquire('HTTP_STUCK');
  try {
    timers.runOne(8000);
    assert.equal(manager.inspect()[0].retryScheduled, true, 'abort alone must not leave a permanently owned dead source');
    timers.runOne(1000);
    assert.equal(manager.inspect()[0].upstreamStarts, 2);
  } finally {
    await manager.shutdown();
  }
});

test('HTTP camera bytes without complete frames cannot reset the frame deadline', async () => {
  const timers = createManualTimers();
  const manager = createManager({
    timers, maxFrameAgeMs: 100,
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => 'multipart/x-mixed-replace' },
      body: { async *[Symbol.asyncIterator]() { yield Buffer.alloc(3); await new Promise(() => {}); } },
    }),
  });
  manager.configure({ serialNumber: 'HTTP_BYTES', cameraUrl: 'http://camera.test/no-frames' });
  manager.acquire('HTTP_BYTES');
  await flushPromises();
  try {
    timers.runOne(100);
    assert.equal(manager.inspect()[0].retryScheduled, true);
    assert.equal(manager.getLatestFrame('HTTP_BYTES'), null);
    assert.equal(timers.count(8000), 0, 'retiring the source clears its request timer');
  } finally {
    await manager.shutdown();
  }
});

test('late completion from a replaced HTTP source cannot cancel the current timeout', async () => {
  const timers = createManualTimers();
  let resolveFirst;
  const firstFetch = new Promise((resolve) => { resolveFirst = resolve; });
  const fetchResults = [firstFetch, new Promise(() => {})];
  const manager = createManager({
    fetchImpl: () => fetchResults.shift(),
    timers,
  });
  manager.configure({ serialNumber: 'HTTP_A', customUrl: 'http://camera.local/first' });
  manager.acquire('HTTP_A');
  manager.configure({ serialNumber: 'HTTP_A', customUrl: 'http://camera.local/second' });
  assert.equal(timers.count(8000), 1);

  resolveFirst(response([], { url: 'http://camera.local/first' }));
  await flushPromises();

  assert.equal(timers.count(8000), 1);
  await manager.shutdown();
});

test('reconfigure escalates a resistant FFmpeg child and shutdown waits for every generation', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'first',
  });
  manager.acquire('SERIAL_X');
  const first = spawn.calls[0].child;

  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.41', accessCode: 'second',
  });
  const second = spawn.calls[1].child;
  assert.deepEqual(first.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);

  const shuttingDown = manager.shutdown();
  assert.deepEqual(first.killCalls, ['SIGTERM']);
  assert.deepEqual(second.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 2);
  timers.runOne(5000);
  timers.runOne(5000);
  assert.equal(timers.count(5000), 2);
  timers.runOne(5000);
  timers.runOne(5000);
  await shuttingDown;

  assert.deepEqual(first.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(second.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(), 0);
});

test('idle stop escalates a resistant FFmpeg child exactly once', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  const release = manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;

  release();
  timers.runOne(30_000);
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);
  timers.runOne(5000);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(5000), 1);
  timers.runOne(5000);
  assert.equal(timers.count(), 0);
  await manager.shutdown();
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
});

test('failure retry tracks and escalates the resistant prior FFmpeg child', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const first = spawn.calls[0].child;

  first.emit('error', new Error('failed'));
  assert.deepEqual(first.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);
  assert.equal(timers.count(1000), 1);
  timers.runOne(1000);
  assert.equal(spawn.calls.length, 2);
  timers.runOne(5000);
  assert.deepEqual(first.killCalls, ['SIGTERM', 'SIGKILL']);
  timers.runOne(5000);

  const shuttingDown = manager.shutdown();
  timers.runOne(5000);
  timers.runOne(5000);
  await shuttingDown;
  assert.deepEqual(first.killCalls, ['SIGTERM', 'SIGKILL']);
});

test('shutdown sends SIGTERM, forces SIGKILL, and settles at the final deadline', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;

  const firstShutdown = manager.shutdown();
  const secondShutdown = manager.shutdown();
  assert.equal(firstShutdown, secondShutdown);
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);
  timers.runOne(5000);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(5000), 1);
  await assertPending(firstShutdown);
  timers.runOne(5000);
  await firstShutdown;

  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  child.stdout.emit('data', Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
  child.emit('exit', 1);
  assert.equal(timers.count(), 0);
  assert.equal(manager.getLatestFrame('SERIAL_X'), null);
});

test('FFmpeg signal error keeps escalation armed until exit', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;
  child.kill = function kill(signal) {
    this.killCalls.push(signal);
    this.emit('error', new Error('signal failed with secret'));
    return false;
  };

  const shuttingDown = manager.shutdown();
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);
  await assertPending(shuttingDown);
  timers.runOne(5000);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(5000), 1);
  await assertPending(shuttingDown);
  child.emit('exit', 1);
  await shuttingDown;

  assert.equal(timers.count(), 0);
});

test('shutdown waits for delayed exit after SIGKILL', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;

  const shuttingDown = manager.shutdown();
  timers.runOne(5000);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(5000), 1);
  await assertPending(shuttingDown);
  child.emit('exit', 0);
  await shuttingDown;

  assert.equal(timers.count(), 0);
});

test('shutdown settles at final deadline when FFmpeg never exits and signals throw', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;
  child.kill = function kill(signal) {
    this.killCalls.push(signal);
    throw new Error('signal throw with secret');
  };

  const shuttingDown = manager.shutdown();
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(timers.count(5000), 1);
  await assertPending(shuttingDown);
  timers.runOne(5000);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(timers.count(5000), 1);
  await assertPending(shuttingDown);
  timers.runOne(5000);
  await shuttingDown;

  assert.equal(timers.count(), 0);
});

test('shutdown does not schedule a force kill after a synchronous graceful FFmpeg exit', async () => {
  const timers = createManualTimers();
  const spawn = createSpawnHarness();
  const manager = createManager({ spawnImpl: spawn.spawnImpl, timers });
  manager.configure({
    serialNumber: 'SERIAL_X', cameraMode: 'rtsps', ip: '192.168.1.40', accessCode: 'secret',
  });
  manager.acquire('SERIAL_X');
  const child = spawn.calls[0].child;
  child.kill = function kill(signal) {
    this.killCalls.push(signal);
    if (signal === 'SIGTERM') this.emit('exit', 0);
    return true;
  };

  await manager.shutdown();

  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(timers.count(), 0);
});
