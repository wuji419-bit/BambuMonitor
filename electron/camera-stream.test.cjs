const test = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const cameraStreamUtilities = require('./camera-stream.cjs');

test('desktop cached frame freshness rejects old, invalid, and future timestamps', () => {
  assert.equal(typeof cameraStreamUtilities.isCameraFrameFresh, 'function');
  const fresh = cameraStreamUtilities.isCameraFrameFresh;
  assert.equal(fresh(1000, 1100, 100), true);
  assert.equal(fresh(1000, 1101, 100), false);
  assert.equal(fresh(null, 1100, 100), false);
  assert.equal(fresh(1200, 1100, 100), false);
});

const {
  ChamberImageStream,
  buildChamberAuthPacket,
  createChamberFrameParser,
  isChamberImageCamera,
} = require('./camera-stream.cjs');

function fakeSockets(t, { idle = false } = {}) {
  const sockets = [];
  t.mock.method(tls, 'connect', (options, connected) => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.writes = [];
    socket.write = bytes => socket.writes.push(bytes);
    socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
    socket.connected = connected;
    if (idle) {
      let timer;
      const restartIdle = () => {
        clearTimeout(timer);
        timer = setTimeout(() => socket.emit('timeout'), options.timeout);
      };
      socket.on('data', restartIdle);
      socket.once('close', () => { clearTimeout(timer); socket.off('data', restartIdle); });
      restartIdle();
    }
    sockets.push(socket);
    return socket;
  });
  return sockets;
}

function chamberPacket(jpeg = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9])) {
  const header = Buffer.alloc(16);
  header.writeUIntLE(jpeg.length, 0, 3);
  return Buffer.concat([header, jpeg]);
}

test('stopping a chamber stream rejects already queued old frames', (t) => {
  const sockets = fakeSockets(t);
  const stream = new ChamberImageStream({ host: 'camera.test', accessCode: 'test' });
  const frames = [];
  stream.on('frame', frame => frames.push(frame));
  stream.start();
  const queuedData = sockets[0].listeners('data')[0];
  stream.stop();
  queuedData(chamberPacket());
  assert.equal(frames.length, 0, 'stopped stream cannot publish a late JPEG');
  assert.equal(stream.lastFrame, null);
});

test('starting an already active chamber stream does not open a second printer connection', (t) => {
  const sockets = fakeSockets(t);
  const stream = new ChamberImageStream({ host: 'camera.test', accessCode: 'test' });
  t.after(() => stream.stop());
  stream.start();
  stream.start();
  assert.equal(sockets.length, 1);
});

test('chamber startup reconnects at sixteen seconds despite invalid frames and partial bytes', (t) => {
  const { sockets, frames, tick } = timedChamber(t);
  const [socket] = sockets;
  tick(5000);
  socket.emit('data', chamberPacket(Buffer.alloc(5)));
  tick(5000);
  socket.emit('data', chamberPacket().subarray(0, 18));
  tick(5000);
  socket.emit('data', Buffer.alloc(1));
  tick(999);
  assert.equal(socket.destroyed, false);
  tick(1);
  assert.equal(socket.destroyed, true);
  assert.equal(frames.length, 0);
  tick(2999);
  assert.equal(sockets.length, 1);
  tick(1);
  assert.equal(sockets.length, 2);
});

// Decodable 8x8 JPEG generated from an FFmpeg color fixture.
const JPEG_BASE64 = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z';

function timedChamber(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = fakeSockets(t, { idle: true });
  const stream = new ChamberImageStream({ host: 'camera.test', accessCode: 'test' });
  t.after(() => stream.stop());
  const frames = [];
  stream.on('frame', frame => frames.push(frame));
  stream.start();
  return { sockets, frames, tick: ms => t.mock.timers.tick(ms) };
}

test('delivers a decodable first JPEG split at 1, 6 and 11 seconds on each physical socket', (t) => {
  const { sockets, frames, tick } = timedChamber(t);
  const jpeg = Buffer.from(JPEG_BASE64, 'base64');
  const packet = chamberPacket(jpeg);
  const firstCut = Math.floor(packet.length / 3);
  const secondCut = firstCut * 2;
  for (let index = 0; index < 2; index++) {
    const socket = sockets[index];
    tick(1000);
    socket.emit('data', packet.subarray(0, firstCut));
    tick(5000);
    socket.emit('data', packet.subarray(firstCut, secondCut));
    tick(4000);
    // Sample socket state at 10s and still attempt delivery at 11s.
    const closedAtTen = socket.destroyed;
    tick(1000);
    socket.emit('data', packet.subarray(secondCut));
    assert.deepEqual({ closedAtTen, frames: frames.length }, { closedAtTen: false, frames: index + 1 });
    assert.deepEqual(frames[index], jpeg);
    if (index === 0) {
      socket.emit('close');
      tick(2999);
      assert.equal(sockets.length, 1);
      tick(1);
      assert.equal(sockets.length, 2);
    }
  }
});

test('chamber idle still disconnects at eight seconds before and after a valid frame', (t) => {
  const { sockets, tick } = timedChamber(t);
  tick(7999);
  assert.equal(sockets[0].destroyed, false);
  tick(1);
  assert.equal(sockets[0].destroyed, true);
  tick(3000);
  sockets[1].emit('data', chamberPacket());
  tick(7999);
  assert.equal(sockets[1].destroyed, false);
  tick(1);
  assert.equal(sockets[1].destroyed, true);
});

test('chamber total deadline still disconnects at ten seconds after a valid frame despite bytes', (t) => {
  const { sockets, frames, tick } = timedChamber(t);
  const [socket] = sockets;
  socket.emit('data', chamberPacket());
  tick(5000);
  socket.emit('data', chamberPacket().subarray(0, 18));
  tick(4999);
  assert.equal(socket.destroyed, false);
  tick(1);
  assert.equal(socket.destroyed, true);
  assert.equal(frames.length, 1);
});

test('a retired socket cannot overwrite the current frame or restart its successor', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = fakeSockets(t);
  const stream = new ChamberImageStream({ host: 'camera.test', accessCode: 'test' });
  t.after(() => stream.stop());
  stream.start();
  const oldData = sockets[0].listeners('data')[0];
  const oldClosed = sockets[0].listeners('close')[0];
  sockets[0].emit('timeout');
  t.mock.timers.tick(3001);
  sockets[1].emit('data', chamberPacket());
  const frameCount = stream.frameCount;
  oldData(chamberPacket());
  oldClosed();
  t.mock.timers.tick(3001);
  assert.equal(stream.frameCount, frameCount);
  assert.equal(sockets.length, 2);
});

test('builds Bambu chamber-image auth packet', () => {
  const packet = buildChamberAuthPacket('123456789');

  assert.equal(packet.length, 80);
  assert.equal(packet.readUInt32LE(0), 0x40);
  assert.equal(packet.readUInt32LE(4), 0x3000);
  assert.equal(packet.subarray(16, 20).toString('ascii'), 'bblp');
  assert.equal(packet.subarray(48, 57).toString('ascii'), '123456789');
});

test('detects P1/A1/A2 chamber-image camera models', () => {
  assert.equal(isChamberImageCamera({ name: 'A1mini' }), true);
  assert.equal(isChamberImageCamera({ name: 'P1SC' }), true);
  assert.equal(isChamberImageCamera({ name: 'A2L01' }), true);
  assert.equal(isChamberImageCamera({ name: 'H2D', model: 'H2D' }), false);
});

test('parses split chamber-image JPEG frames', () => {
  const frames = [];
  const warnings = [];
  const parser = createChamberFrameParser({
    onFrame: (frame) => frames.push(frame),
    onWarn: (warning) => warnings.push(warning),
  });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
  const header = Buffer.alloc(16, 0);
  header.writeUIntLE(jpeg.length, 0, 3);

  parser(Buffer.concat([header.subarray(0, 7)]));
  parser(Buffer.concat([header.subarray(7), jpeg.subarray(0, 3)]));
  parser(jpeg.subarray(3));

  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], jpeg);
  assert.deepEqual(warnings, []);
});

test('accepts JPEG frames with non-APP0 headers', () => {
  const frames = [];
  const parser = createChamberFrameParser({
    onFrame: (frame) => frames.push(frame),
  });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x03, 0x04, 0xff, 0xd9]);
  const header = Buffer.alloc(16, 0);
  header.writeUIntLE(jpeg.length, 0, 3);

  parser(Buffer.concat([header, jpeg]));

  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], jpeg);
});
