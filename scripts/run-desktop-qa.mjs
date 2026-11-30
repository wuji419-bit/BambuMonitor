import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, createServer as createViteServer } from 'vite';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import electronPath from 'electron';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';

const root = fileURLToPath(new URL('../', import.meta.url));
const activity = process.argv.includes('--activity');
let cameraMode = 'error';
let cameraFrame = 'first';
let cameraRequests = 0;
let cameraAborts = 0;
const pendingCameraFrames = new Set();
const cameraSamples = {
  first: readFileSync(new URL('../build/icon.png', import.meta.url)),
  second: readFileSync(new URL('../public/tray-icon.png', import.meta.url)),
};
function respondWithCameraFrame(res) {
  const ready = cameraMode === 'ready';
  res.writeHead(ready ? 200 : 503, {
    'Content-Type': 'image/png', 'Cache-Control': 'no-store',
    ...(ready ? { 'X-Bambu-Frame-Id': cameraFrame } : {}),
  });
  res.end(ready ? cameraSamples[cameraFrame] : Buffer.alloc(0));
}
const cameraMiddleware = (req, res, next) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/__qa/camera-control') {
    const mode = url.searchParams.get('mode');
    const frame = url.searchParams.get('frame');
    if (['ready', 'error', 'hold'].includes(mode)) cameraMode = mode;
    if (Object.hasOwn(cameraSamples, frame)) cameraFrame = frame;
    if (cameraMode !== 'hold') {
      for (const pending of pendingCameraFrames) respondWithCameraFrame(pending);
      pendingCameraFrames.clear();
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ requests: cameraRequests, aborted: cameraAborts, pending: pendingCameraFrames.size }));
  } else if (url.pathname === '/__qa/camera-frame') {
    cameraRequests += 1;
    if (cameraMode !== 'hold') return respondWithCameraFrame(res);
    pendingCameraFrames.add(res);
    res.once('close', () => {
      if (pendingCameraFrames.delete(res) && !res.writableEnded) cameraAborts += 1;
    });
  } else next();
};
// The activity run exercises the public Web transport without using the project's
// normal Vite API proxy or starting the NAS server with an account configuration.
const webSockets = activity ? new WebSocketServer({ noServer: true }) : null;
let webDevices = [];
async function createActivityServer() {
  const bundle = await build({ root, build: { write: false } });
  const assets = new Map(bundle.output.map((entry) => [
    `/${entry.fileName}`, entry.type === 'chunk' ? entry.code : entry.source,
  ]));
  assets.set('/', String(assets.get('/index.html')).replace('<head>', '<head><script src="/scripts/monitor-activity-probe.js"></script>'));
  assets.set('/scripts/monitor-activity-probe.js', readFileSync(new URL('./monitor-activity-probe.js', import.meta.url)));
  assets.set('/tray-icon.png', readFileSync(new URL('../public/tray-icon.png', import.meta.url)));
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
  const httpServer = createHttpServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/__qa/camera-frame') return respondWithCameraFrame(res);
    if (path === '/__qa/camera-control') return cameraMiddleware(req, res);
    const send = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: status === 200, data }));
    };
    if (path === '/api/session') return send({ authenticated: true, accountMasked: 'QA' });
    if (path === '/api/devices') return send({ devices: webDevices });
    if (path === '/api/settings') return send({});
    if (path === '/__qa/web' && req.method === 'POST') {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { devices, event } = JSON.parse(Buffer.concat(chunks));
        if (Array.isArray(devices)) webDevices = devices;
        if (event) {
          for (const socket of webSockets.clients) socket.send(JSON.stringify(event));
        }
        return send({ clients: webSockets.clients.size });
      } catch {
        return send({}, 400);
      }
    }
    if (!assets.has(path)) return send({}, 404);
    const socket = `ws://127.0.0.1:${httpServer.address().port}`;
    res.writeHead(200, {
      'Content-Type': types[path.slice(path.lastIndexOf('.'))] || 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${socket}; img-src 'self' data: blob:; worker-src 'self' blob:`,
    });
    res.end(assets.get(path));
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url !== '/api/ws') return socket.destroy();
    webSockets.handleUpgrade(req, socket, head, () => {});
  });
  return {
    httpServer,
    bundleId: bundle.output.filter((entry) => entry.type === 'chunk' || entry.fileName.endsWith('.css')).map((entry) => entry.fileName).join(', '),
    async listen() { httpServer.listen(0, '127.0.0.1'); await once(httpServer, 'listening'); },
    async close() { httpServer.close(); await once(httpServer, 'close'); },
  };
}
const server = activity ? await createActivityServer() : await createViteServer({
  root,
  cacheDir: 'node_modules/.vite-desktop-qa',
  server: { host: '127.0.0.1', port: 0, open: false },
  plugins: [{ name: 'background-qa-camera', configureServer(host) { host.middlewares.use(cameraMiddleware); } }],
});
try {
  await server.listen();
  const { port } = server.httpServer.address();
  const scale = process.argv.find(argument => argument.startsWith('--scale='))?.split('=')[1];
  const phase = process.argv.find(argument => argument.startsWith('--phase='))?.split('=')[1] || 'working-tree';
  if (activity && !/^[a-z0-9-]+$/i.test(phase)) throw new Error('Use letters, numbers or hyphens in the QA phase');
  const explicitOutput = process.argv.find(argument => argument.startsWith('--output='))?.slice('--output='.length);
  const activityOutput = activity && (explicitOutput
    ? resolve(explicitOutput)
    : mkdtempSync(join(tmpdir(), `bambumonitor-activity-${phase}-`)));
  if (activity && explicitOutput) mkdirSync(activityOutput, { recursive: true });
  const qaUrl = `http://127.0.0.1:${port}/${activity ? '' : 'scripts/desktop-qa.html?mode=mini&devices=30'}`;
  if (activity && !(await fetch(qaUrl)).ok) throw new Error('The loopback QA fixture did not serve the App');
  const env = {
    ...process.env,
    BAMBUMONITOR_QA_URL: qaUrl,
    BAMBUMONITOR_QA_ASSERT: process.argv.includes('--inspect') ? '0' : '1',
    ...(activity ? {
      BAMBUMONITOR_QA_OUTPUT: activityOutput,
      BAMBUMONITOR_QA_PHASE: phase,
      BAMBUMONITOR_QA_DPI: String(Math.round(100 * Number(scale || '1'))),
      BAMBUMONITOR_QA_BUNDLE: server.bundleId,
      BAMBUMONITOR_QA_SCREENSHOTS: process.argv.includes('--no-screenshots') ? '0' : '1',
      BAMBUMONITOR_QA_PREVIEW: process.argv.includes('--preview-scene') ? '1' : '0',
      BAMBUMONITOR_QA_SHORT_NAMES: process.argv.includes('--short-names') ? '1' : '0',
      BAMBUMONITOR_QA_DATA_ONLY: process.argv.includes('--data-only') ? '1' : '0',
    } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const entry = activity ? 'scripts/monitor-activity-qa.cjs' : 'scripts/desktop-qa.cjs';
  const child = spawn(electronPath, [...(scale ? [`--force-device-scale-factor=${scale}`] : []), entry, '--background'], {
    cwd: root, env, windowsHide: true, stdio: 'inherit',
  });
  const watchdog = setTimeout(() => child.kill(), activity ? 90000 : 60000);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    clearTimeout(watchdog);
  }
} finally {
  for (const socket of webSockets?.clients ?? []) socket.terminate();
  webSockets?.close();
  await server.close();
}
