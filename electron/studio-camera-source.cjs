const { spawn } = require('node:child_process');
const { open, realpath, stat } = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createJpegStreamParser } = require('./camera-stream.cjs');

const SDP_LIMIT = 16 * 1024;
const BOUNDARY = 'bambu-studio-camera';
const STUDIO_HEADER = 'X-Bambu-Camera-Session';
const STUDIO_STARTUP_FLAG = '--studio-camera-printer';
const STUDIO_FIRST_FRAME_MS = 65000;
const STUDIO_INITIAL_TIMEOUT_MS = 75000;
const MESSAGES = Object.freeze({
  STUDIO_TOOL_MISSING: '找不到 Studio 的直播工具文件。请在 Bambu Studio 中打开摄像头设置并按提示安装直播工具。',
  STUDIO_SDP_INVALID: 'Studio 直播工具文件无法读取或输出格式不受支持。请在 Studio 中检查直播工具。',
  STUDIO_DECODER_MISSING: '未找到 FFmpeg。请在 Windows 安装 FFmpeg，将其加入 PATH，然后重新启动 BambuMonitor。',
  STUDIO_PORT_IN_USE: 'Studio 的本机视频端口已被占用。请关闭正在读取同一直播的 OBS 或其他播放器后重试。',
  STUDIO_NO_FRAMES: '没有收到 Studio 视频。请在 Studio 中确认选中了目标打印机，并已开启 Go Live。',
  STUDIO_STALE: 'Studio 画面已过期。请确认目标打印机仍在直播，然后重试。',
  STUDIO_DECODER_FAILED: '无法读取 Studio 视频。请检查 FFmpeg 与 Studio 的 Go Live，然后重试。',
  STUDIO_TOO_MANY_VIEWERS: '当前已有太多 Studio 视频视图。请关闭不用的视图后重试。',
});

function studioError(code) {
  return Object.assign(new Error(MESSAGES[code]), { code });
}

function studioStartupOptions(args) {
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  return options.filter((arg) => typeof arg === 'string'
    && (arg === STUDIO_STARTUP_FLAG || arg.startsWith(STUDIO_STARTUP_FLAG + '=')));
}

function hasStudioStartupPrinterFlag(args) {
  return studioStartupOptions(args).length > 0;
}

function parseStudioStartupPrinterName(args) {
  const matches = studioStartupOptions(args);
  const prefix = STUDIO_STARTUP_FLAG + '=';
  if (matches.length !== 1 || !matches[0].startsWith(prefix)) return '';
  const value = matches[0].slice(prefix.length);
  return value.length <= 96 && value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ? value : '';
}

function normalizeStudioSdp(bytes) {
  const invalid = () => { throw studioError('STUDIO_SDP_INVALID'); };
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > SDP_LIMIT) invalid();
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  if (!/^[\x20-\x7e\r\n]+$/.test(text)) invalid();
  const fields = new Map();
  for (const line of text.trimEnd().split(/\r?\n/)) {
    const match = /^(v|o|s|c|t|m)=([^\r\n]+)$/.exec(line)
      || /^a=(rtpmap|fmtp|tool|rtcp):([^\r\n]+)$/.exec(line);
    if (!match || fields.has(match[1])) invalid();
    fields.set(match[1], match[2]);
  }
  if (fields.get('v') !== '0'
      || !/^-\s+\d+\s+\d+\s+IN IP4 127\.0\.0\.1$/.test(fields.get('o') || '')
      || !/^[\w .()-]{1,80}$/.test(fields.get('s') || '')
      || fields.get('c') !== 'IN IP4 127.0.0.1'
      || fields.get('t') !== '0 0'
      || fields.get('m') !== 'video 1234 RTP/AVP 96'
      || fields.get('rtpmap') !== '96 H264/90000'
      || (fields.has('tool') && fields.get('tool').length > 100)
      || (fields.has('rtcp') && !/^1235(?: IN IP4 127\.0\.0\.1)?$/.test(fields.get('rtcp')))) invalid();

  const fmtp = fields.get('fmtp');
  const params = new Map();
  if (fmtp !== undefined) {
    if (!fmtp.startsWith('96 ')) invalid();
    for (const raw of fmtp.slice(3).split(';')) {
      const part = /^(packetization-mode|sprop-parameter-sets|profile-level-id)=(.+)$/.exec(raw.trim());
      if (!part || params.has(part[1])) invalid();
      const [, key, value] = part;
      if (key === 'packetization-mode' && !/^[01]$/.test(value)) invalid();
      if (key === 'profile-level-id' && !/^[a-f\d]{6}$/i.test(value)) invalid();
      if (key === 'sprop-parameter-sets') {
        const sets = value.split(',');
        if (sets.length !== 2 || sets.some((set) => set.length > 2048
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(set)
          || Buffer.from(set, 'base64').toString('base64').replace(/=+$/, '') !== set.replace(/=+$/, ''))) invalid();
      }
      params.set(key, value);
    }
  }

  // Construct the decoder input, rather than asking FFmpeg to read the supplied file.
  return [
    'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=Bambu Studio local video',
    'c=IN IP4 127.0.0.1', 't=0 0', 'm=video 1234 RTP/AVP 96', 'a=rtpmap:96 H264/90000',
    ...(params.size ? ['a=fmtp:96 ' + [...params].map(([k, v]) => k + '=' + v).join('; ')] : []),
    '',
  ].join('\r\n');
}

function isLocalPath(value) {
  return path.isAbsolute(value) && (process.platform !== 'win32' || /^[A-Z]:[\\/]/i.test(value));
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function readStudioSdp(appDataPath) {
  let file;
  try {
    if (!isLocalPath(appDataPath)) throw studioError('STUDIO_SDP_INVALID');
    const root = await realpath(appDataPath);
    if (!isLocalPath(root)) throw studioError('STUDIO_SDP_INVALID');
    const expected = path.join(root, 'BambuStudio', 'cameratools', 'ffmpeg.sdp');
    if (!samePath(await realpath(expected), expected)) throw studioError('STUDIO_SDP_INVALID');
    const before = await stat(expected, { bigint: true });
    if (!before.isFile() || before.size > BigInt(SDP_LIMIT)) throw studioError('STUDIO_SDP_INVALID');
    file = await open(expected, 'r');
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.size !== before.size || actual.ino !== before.ino || actual.dev !== before.dev
        || !samePath(await realpath(expected), expected)) throw studioError('STUDIO_SDP_INVALID');
    const bytes = Buffer.alloc(SDP_LIMIT + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    return normalizeStudioSdp(bytes.subarray(0, count));
  } catch (error) {
    if (error.code === 'ENOENT') throw studioError('STUDIO_TOOL_MISSING');
    throw studioError('STUDIO_SDP_INVALID');
  } finally {
    await file?.close().catch(() => {});
  }
}

async function findStudioDecoder(envPath = process.env.PATH || '') {
  for (const entry of envPath.split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isLocalPath(directory)) continue;
    try {
      const executable = await realpath(path.join(directory, 'ffmpeg.exe'));
      if (isLocalPath(executable) && (await stat(executable)).isFile()) return executable;
    } catch {
      // PATH can contain unavailable or unrelated entries.
    }
  }
  throw studioError('STUDIO_DECODER_MISSING');
}

function studioDecoderArgs() {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'sdp', '-protocol_whitelist', 'pipe,udp,rtp',
    '-allowed_media_types', 'video', '-localaddr', '127.0.0.1',
    // Wall-clock packet timestamps let probing finish even when the sender's PTS stalls.
    // Keep probe packets buffered for decoding: discarding the first IDR would cost a GOP.
    '-listen_timeout', '65', '-use_wallclock_as_timestamps', '1',
    '-analyzeduration', '200000', '-probesize', '16384', '-max_pixels', '8294400',
    '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', "scale='min(960,iw)':-2,setpts=N/(25*TB)",
    '-fps_mode', 'passthrough', '-c:v', 'mjpeg', '-q:v', '6', '-threads', '2', '-f', 'image2pipe', 'pipe:1',
  ];
}

function spawnStudioDecoder(executable) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'FFREPORT'));
  return spawn(executable, studioDecoderArgs(), { windowsHide: true, env });
}

function writeStudioFailure(res, headers, code, status = 503) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    ...headers, 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8',
    'x-bambu-camera-code': code,
  });
  res.end(MESSAGES[code]);
}

function createStudioCameraHub({
  spawnDecoder = spawnStudioDecoder,
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  firstFrameMs = STUDIO_FIRST_FRAME_MS,
  staleMs = 8000,
  idleMs = 1000,
  minPublishIntervalMs = 200,
} = {}) {
  // The slot stays occupied until the child closes, even after an old session is revoked.
  let slot = null;
  let selected = null;

  function createSession({ revision, input, executable, authorized }) {
    selected?.close();
    const clients = new Map();
    let run = null;
    let firstTimer, idleTimer, staleTimer;
    let terminal, closed = false;
    let lastFrameAt = null;
    let frameCount = 0;

    const startTimer = (fn, ms) => {
      const timer = setTimer(fn, ms);
      timer?.unref?.();
      return timer;
    };
    function clearTimers() {
      clearTimer(firstTimer);
      clearTimer(idleTimer);
      clearTimer(staleTimer);
      firstTimer = idleTimer = staleTimer = null;
    }
    function stopRun() {
      const previous = run;
      run = null;
      lastFrameAt = null;
      if (!previous || previous.closing) return;
      previous.closing = true;
      try { previous.child.kill(); } catch { /* The already closing child still owns the slot. */ }
    }
    function close() {
      if (closed) return;
      closed = true;
      if (selected === api) selected = null;
      clearTimers();
      stopRun();
      const active = [...clients.keys()];
      clients.clear();
      for (const res of active) res.destroy();
    }
    function fail(code) {
      if (closed || terminal) return;
      terminal = code;
      clearTimers();
      stopRun();
      const active = [...clients];
      clients.clear();
      const status = code === 'STUDIO_PORT_IN_USE' ? 409 : 503;
      for (const [res, { headers }] of active) writeStudioFailure(res, headers, code, status);
    }
    function publish(jpeg, current) {
      if (run !== current || closed || terminal) return;
      if (!authorized()) { close(); return; }
      const arrivedAt = now();
      if (lastFrameAt !== null && arrivedAt - lastFrameAt >= staleMs) { fail('STUDIO_STALE'); return; }
      clearTimer(firstTimer);
      firstTimer = null;
      clearTimer(staleTimer);
      lastFrameAt = arrivedAt;
      staleTimer = startTimer(() => {
        staleTimer = null;
        if (clients.size) fail('STUDIO_STALE');
      }, staleMs);
      if (!clients.size || (current.publishedAt !== null
        && arrivedAt - current.publishedAt < minPublishIntervalMs)) return;
      current.publishedAt = arrivedAt;
      frameCount += 1;
      const part = Buffer.concat([
        Buffer.from('--' + BOUNDARY + '\r\nContent-Type: image/jpeg\r\nContent-Length: '
          + jpeg.length + '\r\nX-Bambu-Frame-Id: ' + frameCount + '\r\n\r\n'),
        jpeg, Buffer.from('\r\n'),
      ]);
      for (const [res, state] of clients) {
        if (res.destroyed || res.writableEnded) continue;
        if (state.blocked) {
          res.destroy();
          continue;
        }
        if (!res.headersSent) {
          res.writeHead(200, {
            ...state.headers,
            'cache-control': 'no-store, private',
            'content-type': 'multipart/x-mixed-replace; boundary=' + BOUNDARY,
            'x-bambu-source-id': revision,
            'x-content-type-options': 'nosniff',
          });
        }
        if (!res.write(part)) {
          state.blocked = true;
          res.once('drain', () => { state.blocked = false; });
        }
      }
    }

    function startRun() {
      if (closed || terminal || run || !clients.size) return;
      if (!authorized()) { close(); return; }
      // A previous generation (including an idle release) may still be shutting down.
      if (slot) return;
      let child;
      try { child = spawnDecoder(executable); } catch (error) {
        fail(error.code === 'ENOENT' ? 'STUDIO_DECODER_MISSING' : 'STUDIO_DECODER_FAILED');
        return;
      }
      const current = { child, closing: false, portInUse: false, publishedAt: null };
      run = slot = current;
      const parse = createJpegStreamParser({ onFrame: (jpeg) => publish(jpeg, current) });
      let diagnosticTail = '';
      child.stdout.on('data', (bytes) => { if (run === current) parse(bytes); });
      child.stderr.on('data', (bytes) => {
        // Classify relevant errors in memory; never log raw FFmpeg output.
        diagnosticTail = (diagnosticTail + bytes.toString()).slice(-2048);
        if (/bind failed|address already in use|only one usage of each socket address|WSAEADDRINUSE/i.test(diagnosticTail)) {
          current.portInUse = true;
        }
      });
      child.stdin.on('error', () => {}); // The child may exit before accepting SDP.
      child.once('error', (error) => {
        if (run === current) fail(error.code === 'ENOENT' ? 'STUDIO_DECODER_MISSING' : 'STUDIO_DECODER_FAILED');
      });
      child.once('close', () => {
        if (slot === current) slot = null;
        if (run === current) {
          run = null;
          if (current.portInUse) fail('STUDIO_PORT_IN_USE');
          else if (lastFrameAt !== null) fail('STUDIO_STALE');
          else fail('STUDIO_NO_FRAMES');
        }
        selected?.startRun();
      });
      child.stdin.end(input);
    }

    function subscribe(res, headers) {
      if (closed || !authorized()) { res.destroy(); close(); return; }
      if (terminal) {
        writeStudioFailure(res, headers, terminal, terminal === 'STUDIO_PORT_IN_USE' ? 409 : 503);
        return;
      }
      if (clients.size >= 4) {
        writeStudioFailure(res, headers, 'STUDIO_TOO_MANY_VIEWERS', 429);
        return;
      }
      clearTimer(idleTimer);
      idleTimer = null;
      clients.set(res, { headers, blocked: false });
      res.once('close', () => {
        clients.delete(res);
        if (clients.size || closed || terminal) return;
        clearTimers();
        idleTimer = startTimer(() => {
          idleTimer = null;
          if (!clients.size) {
            clearTimers();
            stopRun();
          }
        }, idleMs);
      });
      if (lastFrameAt === null && firstTimer == null) {
        firstTimer = startTimer(() => { firstTimer = null; fail('STUDIO_NO_FRAMES'); }, firstFrameMs);
      } else if (lastFrameAt !== null && staleTimer == null) {
        const remaining = staleMs - (now() - lastFrameAt);
        if (remaining <= 0) { fail('STUDIO_STALE'); return; }
        staleTimer = startTimer(() => { staleTimer = null; fail('STUDIO_STALE'); }, remaining);
      }
      startRun();
    }
    const api = { subscribe, close, startRun };
    selected = api;
    return api;
  }

  return { createSession };
}

module.exports = {
  STUDIO_HEADER, STUDIO_INITIAL_TIMEOUT_MS, hasStudioStartupPrinterFlag, parseStudioStartupPrinterName,
  normalizeStudioSdp, readStudioSdp, findStudioDecoder, studioDecoderArgs, createStudioCameraHub,
};
