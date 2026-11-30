const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

function studio() { return require('./studio-camera-source.cjs'); }

const offer = [
  'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=No Name', 'c=IN IP4 127.0.0.1',
  't=0 0', 'a=tool:libavformat 58.76.100', 'm=video 1234 RTP/AVP 96',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 packetization-mode=1; sprop-parameter-sets=Z0IAHw==,aM4G4g==; profile-level-id=42001f',
].join('\r\n') + '\r\n';
const jpegA = Buffer.from([255, 216, 17, 255, 217]);
const jpegB = Buffer.from([255, 216, 19, 255, 217]);

test('validates the official SDP dialect and emits only a fixed local offer', () => {
  const { normalizeStudioSdp, studioDecoderArgs } = studio();
  const answer = normalizeStudioSdp(Buffer.from(offer));
  assert.match(answer, /^c=IN IP4 127\.0\.0\.1\r$/m);
  assert.match(answer, /^m=video 1234 RTP\/AVP 96\r$/m);
  assert.match(answer, /sprop-parameter-sets=Z0IAHw==,aM4G4g==/);
  assert.doesNotMatch(answer, /libavformat/);
  const args = studioDecoderArgs();
  for (const [key, value] of [['-protocol_whitelist','pipe,udp,rtp'],['-localaddr','127.0.0.1'],['-f','sdp'],['-i','pipe:0'],['-fps_mode','passthrough']]) {
    assert.equal(args[args.indexOf(key) + 1], value);
  }
});

test('rejects changed port, non-loopback destinations, protocol or extra tracks and options', () => {
  const { normalizeStudioSdp } = studio();
  for (const value of [
    offer.replace('1234 RTP/AVP', '1236 RTP/AVP'),
    offer.replace('c=IN IP4 127.0.0.1','c=IN IP4 0.0.0.0'),
    offer.replace('c=IN IP4 127.0.0.1','c=IN IP4 192.0.2.42'),
    offer.replace('c=IN IP4 127.0.0.1','c=IN IP4 239.0.0.1'),
    offer.replace('RTP/AVP','RTP/AVP/TCP'),
    offer.replace('H264/90000','H265/90000'),
    offer.replace('42001f','42001f; sprop-parameter-sets=abcd,efgh'),
    offer + 'a=control:https://example.invalid/live\r\n',
    offer + 'a=rtcp:1235 IN IP4 192.0.2.1\r\n',
    offer + 'm=audio 1234 RTP/AVP 0\r\n',
    offer + 'c=IN IP4 127.0.0.1\r\n',
    'v=0\r\n' + 'x'.repeat(16 * 1024),
  ]) {
    assert.throws(() => normalizeStudioSdp(Buffer.from(value)), { code: 'STUDIO_SDP_INVALID' });
  }
});

test('reads only the fixed public SDP and reports missing or invalid input', async (t) => {
  const { readStudioSdp } = studio();
  const root = await mkdtemp(path.join(tmpdir(), 'bambu-sdp-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(readStudioSdp(root), { code: 'STUDIO_TOOL_MISSING' });
  const toolDir = path.join(root, 'BambuStudio', 'cameratools');
  await mkdir(toolDir, { recursive: true });
  const file = path.join(toolDir, 'ffmpeg.sdp');
  await writeFile(file, offer);
  assert.match(await readStudioSdp(root), /m=video 1234 RTP\/AVP 96/);
  await writeFile(file, Buffer.alloc(17 * 1024));
  await assert.rejects(readStudioSdp(root), { code: 'STUDIO_SDP_INVALID' });
});

function tick() { return new Promise(setImmediate); }

function fakeChild({ closeOnKill = true } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.killed = true; if (closeOnKill) this.finish(); },
    finish() { this.emit('close', 0); },
  });
  return child;
}

function fakeResponse() {
  return Object.assign(new EventEmitter(), {
    chunks: [],
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(bytes) { this.chunks.push(bytes); return !this.slow; },
    end(body) { this.body = body; this.writableEnded = true; this.emit('close'); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
}

function controlledTimers() {
  const jobs = new Set();
  return {
    setTimer(fn, ms) { const job = { fn, ms }; jobs.add(job); return job; },
    clearTimer(job) { jobs.delete(job); },
    fire(ms) {
      const job = Array.from(jobs).find((item) => item.ms === ms);
      assert.ok(job, 'timer exists for ' + ms);
      jobs.delete(job); job.fn();
    },
  };
}

function fixture(options = {}) {
  const { createStudioCameraHub } = studio();
  const children = [];
  const timers = controlledTimers();
  let at = 0;
  const hub = createStudioCameraHub({
    ...timers, now: () => at, firstFrameMs: 500, staleMs: 100, idleMs: 30,
    minPublishIntervalMs: options.minPublishIntervalMs ?? 0,
    spawnDecoder() { const child = fakeChild(options); children.push(child); return child; },
  });
  return { hub, children, timers, advance(ms) { at += ms; } };
}

const source = (revision = 'revision-a', authorized = () => true) => ({
  revision, input: offer, executable: 'fixture-ffmpeg', authorized,
});
const hasFrame = (response, bytes) => response.chunks.some((chunk) => Buffer.isBuffer(chunk) && chunk.includes(bytes));

test('wall and zoom wait for a real frame, then share one decoder', async () => {
  const { hub, children } = fixture();
  const session = hub.createSession(source());
  const wall = fakeResponse();
  const zoom = fakeResponse();
  session.subscribe(wall, {});
  session.subscribe(zoom, {});
  await tick();
  assert.equal(children.length, 1);
  assert.equal(wall.status, undefined);
  assert.equal(zoom.status, undefined);
  children[0].stdout.write(jpegA);
  assert.equal(wall.status, 200);
  assert.equal(zoom.status, 200);
  assert.equal(wall.headers['x-bambu-source-id'], 'revision-a');
  assert.ok(hasFrame(wall, jpegA) && hasFrame(zoom, jpegA));
  wall.destroy();
  children[0].stdout.write(jpegB);
  assert.ok(hasFrame(zoom, jpegB));
  assert.equal(children[0].killed, undefined);
  session.close();
  assert.equal(children[0].killed, true);
  assert.equal(zoom.destroyed, true);
});

test('idle release clears cached frames and relaunches only on a fresh subscription', async () => {
  const { hub, children, timers } = fixture();
  const session = hub.createSession(source());
  const view = fakeResponse();
  session.subscribe(view, {});
  await tick();
  children[0].stdout.write(jpegA);
  view.destroy();
  timers.fire(30);
  assert.equal(children[0].killed, true);
  const resumed = fakeResponse();
  session.subscribe(resumed, {});
  await tick();
  assert.equal(children.length, 2);
  assert.equal(resumed.status, undefined);
  assert.equal(hasFrame(resumed, jpegA), false);
  children[1].stdout.write(jpegB);
  assert.ok(hasFrame(resumed, jpegB));
  session.close();
});

test('no first frame produces a typed failure without sending any JPEG', async () => {
  const { hub, children, timers } = fixture();
  const session = hub.createSession(source());
  const waiting = fakeResponse();
  session.subscribe(waiting, {});
  await tick();
  timers.fire(500);
  assert.equal(waiting.status, 503);
  assert.equal(waiting.headers['x-bambu-camera-code'], 'STUDIO_NO_FRAMES');
  assert.equal(waiting.chunks.length, 0);
  assert.equal(children[0].killed, true);
  const retry = fakeResponse();
  session.subscribe(retry, {});
  assert.equal(retry.headers['x-bambu-camera-code'], 'STUDIO_NO_FRAMES');
  assert.equal(children.length, 1);
  session.close();
});

test('a real frame followed by silence expires the revision without replay', async () => {
  const { hub, children, timers, advance } = fixture();
  const session = hub.createSession(source());
  const wall = fakeResponse();
  session.subscribe(wall, {});
  await tick();
  children[0].stdout.write(jpegA);
  advance(100);
  timers.fire(100);
  assert.equal(wall.writableEnded, true);
  assert.equal(children[0].killed, true);
  const zoom = fakeResponse();
  session.subscribe(zoom, {});
  assert.equal(zoom.headers['x-bambu-camera-code'], 'STUDIO_STALE');
  assert.equal(hasFrame(zoom, jpegA), false);
  session.close();
});

test('port conflicts and missing decoder are distinct from waiting for Go Live', async () => {
  for (const expected of ['STUDIO_PORT_IN_USE', 'STUDIO_DECODER_MISSING']) {
    const { hub, children } = fixture();
    const session = hub.createSession(source());
    const waiting = fakeResponse();
    session.subscribe(waiting, {});
    await tick();
    if (expected === 'STUDIO_PORT_IN_USE') {
      children[0].stderr.write('bind failed: Address already in use');
      children[0].finish();
    } else children[0].emit('error', Object.assign(new Error(), { code: 'ENOENT' }));
    assert.equal(waiting.headers['x-bambu-camera-code'], expected);
    assert.equal(waiting.chunks.length, 0);
    session.close();
  }
});

test('revocation rejects late frames and replacement waits until the decoder exits', async () => {
  let allowed = true;
  const { hub, children } = fixture({ closeOnKill: false });
  const first = hub.createSession(source('revision-a', () => allowed));
  const oldView = fakeResponse();
  first.subscribe(oldView, {});
  await tick();
  assert.equal(children.length, 1);
  allowed = false;
  children[0].stdout.write(jpegA);
  assert.equal(oldView.destroyed, true);
  assert.equal(hasFrame(oldView, jpegA), false);
  first.close();
  const current = hub.createSession(source('revision-b'));
  const view = fakeResponse();
  current.subscribe(view, {});
  await tick();
  assert.equal(children.length, 1);
  children[0].stdout.write(jpegA);
  children[0].finish();
  await tick();
  assert.equal(children.length, 2);
  assert.equal(view.status, undefined);
  children[1].stdout.write(jpegB);
  assert.ok(hasFrame(view, jpegB));
  current.close();
  children[1].finish();
});

test('a slow HTTP client drops without stalling the other subscriber', async () => {
  const { hub, children } = fixture();
  const session = hub.createSession(source());
  const wall = fakeResponse();
  const slow = fakeResponse();
  slow.slow = true;
  session.subscribe(wall, {});
  session.subscribe(slow, {});
  await tick();
  children[0].stdout.write(jpegA);
  children[0].stdout.write(jpegB);
  assert.equal(slow.destroyed, true);
  assert.ok(hasFrame(wall, jpegB));
  session.close();
});

test('accepts one exact bounded local launch name and otherwise returns an empty intent', () => {
  const { parseStudioStartupPrinterName } = studio();
  assert.equal(parseStudioStartupPrinterName(['--show-inactive', '--studio-camera-printer=工作间 H2D']), '工作间 H2D');
  assert.equal(parseStudioStartupPrinterName(['--studio-camera-printer= Mixed case ']), ' Mixed case ');
  for (const input of [
    [], ['--Studio-camera-printer=H2D'], ['--studio-camera-printer', 'H2D'], ['--studio-camera-printer='],
    ['--studio-camera-printer=  '], ['--studio-camera-printer=first', '--studio-camera-printer=first'],
    ['--studio-camera-printer=H2D', '--studio-camera-printer'],
    ['--', '--studio-camera-printer=H2D'],
    ['--studio-camera-printer=H2D\nother'], ['--studio-camera-printer=H2D\u0085other'],
    ['--studio-camera-printer=H2D\u202Eother'], ['--studio-camera-printer=' + 'a'.repeat(97)],
  ]) assert.equal(parseStudioStartupPrinterName(input), '');
});

test('limits actual JPEG arrivals by the monotonic clock without filtering identical images or replaying frames', async () => {
  const { hub, children, timers, advance } = fixture({ minPublishIntervalMs: 200 });
  const session = hub.createSession(source());
  const view = fakeResponse();
  session.subscribe(view, {});
  await tick();
  const { stdout } = children[0];
  stdout.write(jpegA);
  for (let i = 0; i < 3; i += 1) {
    advance(50);
    stdout.write(jpegB);
  }
  assert.equal(view.chunks.length, 1, 'no extra frame was published inside the 200 ms window');
  advance(50);
  stdout.write(jpegA);
  assert.equal(view.chunks.length, 2);
  assert.ok(view.chunks.every((bytes) => bytes.includes(jpegA)), 'a newly decoded identical image still counts');
  advance(100);
  timers.fire(100);
  assert.equal(view.writableEnded, true);
  assert.equal(view.chunks.length, 2, 'silence does not generate a frame');
  session.close();
});
