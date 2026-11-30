const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const dgram = require('node:dgram');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { createJpegStreamParser } = require('./camera-stream.cjs');
const { createStudioCameraHub, findStudioDecoder, studioDecoderArgs } = require('./studio-camera-source.cjs');

const enabled = process.platform === 'win32' && process.env.BAMBU_TEST_STUDIO_FFMPEG === '1';

async function bindLocal(port) {
  const socket = dgram.createSocket('udp4');
  socket.bind({ port, address: '127.0.0.1', exclusive: true });
  try { await once(socket, 'listening'); return socket; }
  catch (error) { socket.close(); throw error; }
}

const closeSocket = (socket) => new Promise((resolve) => socket.close(resolve));

async function syntheticPorts() {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const rtp = await bindLocal(0);
    const port = rtp.address().port;
    // Never allow this test to bind or send to Studio's production ports.
    if (port < 49152 || port % 2 || port === 65535) { await closeSocket(rtp); continue; }
    try {
      const rtcp = await bindLocal(port + 1);
      await Promise.all([closeSocket(rtp), closeSocket(rtcp)]);
      return port;
    } catch (error) {
      await closeSocket(rtp);
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No ephemeral loopback port pair available for synthesis');
}

function ownedUdpEndpoints(pid) {
  const command = '$issues = @(); Get-NetUDPEndpoint -OwningProcess ' + pid
    + ' -ErrorAction SilentlyContinue -ErrorVariable +issues | ForEach-Object { $_.LocalAddress + ":" + $_.LocalPort };'
    + ' if (@($issues | Where-Object { $_.FullyQualifiedErrorId -notlike "CmdletizationQuery_NotFound_OwningProcess,*" }).Count) { exit 1 }; exit 0';
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 6000,
  }).trim().split(/\r?\n/).filter(Boolean).sort();
}

function jpegSize(bytes) {
  for (let i = 2; i + 9 < bytes.length;) {
    if (bytes[i++] !== 0xff) break;
    while (bytes[i] === 0xff) i += 1;
    const marker = bytes[i++];
    const length = bytes.readUInt16BE(i);
    if (marker === 0xc0 || marker === 0xc2) return [bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3)];
    if (length < 2) break;
    i += length;
  }
  throw new Error('Invalid synthetic JPEG');
}

function readViewer(url) {
  let req, finished;
  const firstThree = new Promise((resolve, reject) => {
    req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Unexpected HTTP status ' + res.statusCode + ' ' + res.headers['x-bambu-camera-code']));
        return;
      }
      const frames = [];
      const parse = createJpegStreamParser({ onFrame(frame) {
        if (frames.length < 3) frames.push({ frame, receivedAt: new Date(), size: jpegSize(frame) });
        if (frames.length === 3) resolve(frames);
      } });
      res.on('data', parse);
      res.once('end', () => {
        if (frames.length < 3) reject(new Error('MJPEG stream ended after ' + frames.length + ' frames'));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    finished = once(req, 'close').catch(() => {});
  });
  return { req, firstThree, finished };
}

test('actual FFmpeg serves repeated RTP and decoder timestamps through one loopback reader before EOF', {
  skip: !enabled, timeout: 25000,
}, async (t) => {
  const ffmpeg = await findStudioDecoder();
  const port = await syntheticPorts();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'FFREPORT'));
  const receivers = [];
  let receiverClosed, publisher, publisherClosed, relay;
  let decoderErrors = '';
  const hub = createStudioCameraHub({
    firstFrameMs: 12000, staleMs: 1600,
    spawnDecoder() {
      const args = studioDecoderArgs();
      const filters = args.indexOf('-vf') + 1;
      // Force identical decoded-frame timestamps before the unchanged production
      // output filters. Rewriting RTP alone is undone by the input wall clock.
      args[filters] = 'setpts=0,' + args[filters];
      const child = spawn(ffmpeg, args, { windowsHide: true, env });
      child.stderr.on('data', (chunk) => { decoderErrors = (decoderErrors + chunk.toString()).slice(-2500); });
      receivers.push(child);
      receiverClosed = once(child, 'close');
      return child;
    },
  });

  // Keep the production decoder flags and hub; vary only the explicitly synthetic SDP fixture.
  const input = [
    'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=Synthetic', 'c=IN IP4 127.0.0.1', 't=0 0',
    'm=video ' + port + ' RTP/AVP 96', 'a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1', '',
  ].join('\r\n');
  const session = hub.createSession({
    revision: 'off-device-fixture', executable: ffmpeg, input, authorized: () => true,
  });
  const server = http.createServer((_req, res) => session.subscribe(res, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const wall = readViewer(url);
  const zoom = readViewer(url);
  const views = Promise.all([wall.firstThree, zoom.firstThree]);
  views.catch(() => {});
  t.after(async () => {
    session.close();
    wall.req.destroy();
    zoom.req.destroy();
    if (relay) await closeSocket(relay);
    if (publisher?.exitCode === null && !publisher.killed) publisher.kill();
    await Promise.allSettled([wall.finished, zoom.finished, receiverClosed, publisherClosed,
      new Promise((resolve) => server.close(resolve))]);
  });

  for (let i = 0; !receivers.length && i < 10; i += 1) await delay(15);
  assert.equal(receivers.length, 1);
  let sockets = [];
  for (let i = 0; !sockets.length && i < 3; i += 1) {
    await delay(150);
    sockets = ownedUdpEndpoints(receivers[0].pid);
  }
  assert.deepEqual(sockets, ['127.0.0.1:' + port, '127.0.0.1:' + (port + 1)]);
  // Keep H.264 bytes, packet order and marker boundaries intact; only freeze the
  // RTP media timestamp. The varying image must decode throughout the open feed.
  relay = await bindLocal(0);
  const relayPort = relay.address().port;
  assert.ok(relayPort >= 49152 && relayPort < 65535);
  let constantPts;
  let frameMarkers = 0;
  relay.on('message', (packet) => {
    if (packet.length < 12 || (packet[1] & 0x7f) !== 96) return;
    if (constantPts === undefined) constantPts = packet.readUInt32BE(4);
    packet.writeUInt32BE(constantPts, 4);
    if (packet[1] & 0x80) frameMarkers += 1;
    relay.send(packet, port, '127.0.0.1', () => {});
  });
  publisher = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-re', '-f', 'lavfi',
    '-i', 'testsrc2=size=160x96:rate=25', '-t', '12', '-an', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '300', '-sc_threshold', '0', '-payload_type', '96',
    '-f', 'rtp', 'rtp://127.0.0.1:' + relayPort,
  ], { windowsHide: true, stdio: 'ignore', env });
  publisherClosed = once(publisher, 'close');
  const [wallFrames, zoomFrames] = await views.catch((error) => {
    if (decoderErrors) t.diagnostic(decoderErrors.trim());
    throw error;
  });
  assert.equal(publisher.exitCode, null, 'all three frames arrive before the publisher exits');
  assert.ok(frameMarkers >= 3);
  assert.ok(wallFrames[2].receivedAt - wallFrames[0].receivedAt >= 300, 'frames arrive across multiple receive intervals');
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(wallFrames[i].size, [160, 96]);
    assert.deepEqual(wallFrames[i].frame, zoomFrames[i].frame);
  }
  assert.notDeepEqual(wallFrames[0].frame, wallFrames[1].frame);
  assert.notDeepEqual(wallFrames[1].frame, wallFrames[2].frame);
  assert.equal(receivers.length, 1);
  const decoder = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-xerror', '-f', 'image2pipe', '-c:v', 'mjpeg',
    '-i', 'pipe:0', '-f', 'null', '-',
  ], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env });
  const decoded = once(decoder, 'close');
  decoder.stdin.end(Buffer.concat(wallFrames.map(({ frame }) => frame)));
  assert.equal((await decoded)[0], 0);
  t.diagnostic(JSON.stringify(wallFrames.map(({ receivedAt, size }) => ({
    receivedAt: receivedAt.toISOString(), resolution: size.join('x'),
  }))));

  publisher.kill();
  await publisherClosed;
  await Promise.all([wall.finished, zoom.finished, receiverClosed]);
  assert.equal(receivers.length, 1);
  assert.deepEqual(ownedUdpEndpoints(receivers[0].pid), []);
  const response = await fetch(url);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-bambu-camera-code'), 'STUDIO_STALE');
  await response.text();
});
