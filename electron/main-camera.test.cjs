const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { runInNewContext } = require('node:vm');

function harness(managedEndpoints, studioFixture) {
  const filename = join(__dirname, 'main.cjs');
  const requireMain = createRequire(filename);
  const ipc = new Map();
  const fixturePage = studioFixture?.packaged
    ? pathToFileURL(join(__dirname, '../dist/index.html')).href : 'http://localhost:5173/';
  const frame = { url: fixturePage.replace('/dist/', '/%64ist/') };
  const webContents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send() {} });
  const sender = { sender: studioFixture ? webContents : {}, senderFrame: frame };
  const fixtureWindow = { webContents, isDestroyed: () => false };
  const streams = [];
  let finishListening;
  let serve;
  let emitAccounts;
  const server = Object.assign(new EventEmitter(), {
    listen(_port, _host, ready) { finishListening = ready; },
    address() { return { port: 12345 }; },
  });

  class Chamber extends EventEmitter {
    constructor({ host }) {
      super();
      this.host = host;
      streams.push(this);
    }
    start() {}
    stop() { this.stopped = true; }
    frame(jpeg) {
      this.lastFrame = jpeg;
      this.lastFrameAt = Date.now();
      this.frameCount = (this.frameCount || 0) + 1;
      this.emit('frame', jpeg);
    }
  }

  const modules = {
    electron: { app: { on() {}, getPath() { return 'test-only'; }, isPackaged: Boolean(studioFixture?.packaged) }, ipcMain: { handle: (name, fn) => ipc.set(name, fn), on() {} } },
    http: { createServer: (handler) => { serve = handler; return server; } },
    './safe-console.cjs': { installSafeConsole() {} },
    './single-instance.cjs': { enforceSingleInstance() { return false; } },
    './account-ipc.cjs': {
      registerAccountIpc({ emit }) { emitAccounts = emit; },
      resolveManagedCameraPayload: managedEndpoints
        ? require('./account-ipc.cjs').resolveManagedCameraPayload : (_runtime, payload) => payload,
    },
    './account-store.cjs': { createAccountStore: () => ({}) },
    './device-credential-store.cjs': { createDeviceCredentialStore: () => ({}) },
    './account-runtime.cjs': { createAccountRuntime: () => ({
      hasManagedDevice: (serialNumber) => managedEndpoints.has(serialNumber),
      getStudioCameraOwnerIds: (serialNumber) => (
        managedEndpoints.has(serialNumber) && studioFixture?.accountStatus !== 'invalid' ? ['account'] : []
      ),
      resolveCameraPayload({ serialNumber }) {
        const ip = managedEndpoints.get(serialNumber);
        return ip ? { serialNumber, ip, accessCode: 'fixture', model: 'P1S' } : null;
      },
    }) },
    './camera-stream.cjs': { ...require('./camera-stream.cjs'), ChamberImageStream: Chamber },
    ...(studioFixture ? { './studio-camera-source.cjs': {
      ...require('./studio-camera-source.cjs'),
      STUDIO_HEADER: 'X-Bambu-Camera-Session',
      STUDIO_INITIAL_TIMEOUT_MS: 75000,
      readStudioSdp: async () => {
        if (studioFixture.error) throw Object.assign(new Error('Studio fixture missing'), { code: studioFixture.error });
        return 'fixture';
      },
      findStudioDecoder: async () => 'fixture',
      createStudioCameraHub: () => ({
        createSession(input) {
          const responseSet = new Set();
          const session = {
            input, subscriptions: 0,
            subscribe(res, headers) {
              this.subscriptions += 1;
              responseSet.add(res);
              res.writeHead(200, headers);
            },
            close() {
              this.closed = true;
              for (const res of responseSet) res.destroy();
              responseSet.clear();
            },
          };
          studioFixture.sessions.push(session);
          return session;
        },
      }),
    } } : {}),
  };
  runInNewContext(readFileSync(filename, 'utf8') + (studioFixture
    ? '\nmainWindow = fixtureWindow; studioWindowPage = fixturePage;'
    : ''), {
    require: (name) => modules[name] || requireMain(name),
    __dirname, URL, Buffer, console, process: studioFixture
      ? new Proxy(process, { get(target, key) {
        if (key === 'platform') return studioFixture.platform || 'win32';
        if (key === 'argv') return ['BambuMonitor.exe', ...(studioFixture.argv || [])];
        return target[key];
      } })
      : process,
    setTimeout, clearTimeout, fixtureWindow, fixturePage,
  }, { filename });

  function invoke(name, payload) { return ipc.get('camera-' + name)(sender, payload); }
  function request(url, { method = 'GET', headers = {} } = {}) {
    const req = Object.assign(new EventEmitter(), {
      method, url, headers: { host: '127.0.0.1:12345', ...headers }, socket: { remoteAddress: '127.0.0.1' },
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      write() { return true; },
      end(body) { this.body = body; this.writableEnded = true; this.emit('close'); },
      destroy() { this.destroyed = true; this.emit('close'); },
    });
    serve(req, res);
    return res;
  }
  return {
    start(operationId, ip = '192.0.2.10') {
      return invoke('start', { serialNumber: 'FIXTURE', operationId, ip, accessCode: 'fixture', model: 'P1S' });
    },
    startManaged(serialNumber, operationId, ip) { return invoke('start', { serialNumber, operationId, ip }); },
    startStudio(serialNumber, operationId, trusted = true) {
      return ipc.get('camera-start')(trusted ? sender : { sender: {}, senderFrame: frame }, {
        serialNumber, operationId, source: 'bambu-studio', ip: '192.0.2.8', accessCode: 'ignored',
      });
    },
    takeStartupStudioIntent(trusted = true) {
      return ipc.get('camera-take-startup-printer')(trusted ? sender : { sender: {}, senderFrame: frame });
    },
    navigate(details = { isMainFrame: true, isSameDocument: false }) { webContents.emit('did-start-navigation', details); },
    stopStudio(serialNumber, operationId) { return invoke('stop', { serialNumber, operationId }); },
    listenIfNeeded() { finishListening?.(); },
    refresh() { emitAccounts('accounts-changed', {}); },
    stop(operationId) { return invoke('stop', { serialNumber: 'FIXTURE', operationId }); },
    stopAll() { return invoke('stop-all'); },
    listen() { finishListening(); },
    request,
    streams,
  };
}

test('main rejects pending superseded starts and ignores a stale scoped stop', async (t) => {
  const camera = harness();
  t.after(() => camera.stopAll());
  const older = camera.start('old');
  const current = camera.start('new', '192.0.2.11');
  camera.listen();
  assert.equal((await older).success, false);
  const active = await current;
  assert.equal(active.success, true);
  await camera.stop('old');
  await camera.stop();
  const response = camera.request(active.snapshotUrl);
  assert.equal(camera.streams[0]?.host, '192.0.2.11');
  camera.streams[0].frame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(response.status, 200);
});

test('legacy camera callers can start, request the unversioned endpoint, and stop', async (t) => {
  const camera = harness();
  t.after(() => camera.stopAll());
  const pending = camera.start();
  camera.listen();
  const active = await pending;
  const url = new URL(active.snapshotUrl);
  url.search = '';
  const response = camera.request(url.href);
  camera.streams[0].frame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(response.status, 200);
  await camera.stop();
  assert.equal(camera.request(url.href).status, 404);
});

test('main cancels a pending start on timeout stop and on legacy stop-all', async (t) => {
  const camera = harness();
  t.after(() => camera.stopAll());
  const timedOut = camera.start('timed-out');
  await camera.stop('timed-out');
  const closed = camera.start('closed');
  await camera.stopAll();
  const reopened = camera.start('reopened');
  camera.listen();
  assert.equal((await timedOut).success, false);
  assert.equal((await closed).success, false);
  assert.equal((await reopened).success, true);
});

test('chamber HTTP pairs each snapshot with its revision and retires older endpoint generations', async (t) => {
  const camera = harness();
  t.after(() => camera.stopAll());
  const pending = camera.start('first');
  camera.listen();
  const first = await pending;
  const waiting = camera.request(first.snapshotUrl);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  camera.streams[0].frame(jpeg);
  const getId = (res) => res.headers['x-bambu-frame-id'];
  const receipt = getId(waiting);
  assert.ok(receipt);
  assert.match(waiting.headers['access-control-expose-headers'], /x-bambu-frame-id/i);
  assert.deepEqual(waiting.body, jpeg);
  assert.equal(getId(camera.request(first.snapshotUrl)), receipt);
  camera.streams[0].frame(Buffer.from(jpeg));
  const next = camera.request(first.snapshotUrl);
  assert.notEqual(getId(next), receipt);
  assert.deepEqual(next.body, jpeg);
  const oldStream = camera.request(first.url);
  assert.equal(oldStream.status, 200);
  const second = await camera.start('second');
  assert.equal(camera.request(first.snapshotUrl).status, 404);
  assert.equal(oldStream.destroyed, true);
  assert.equal(camera.streams[0].stopped, true);
  const waitingForReplacement = camera.request(second.snapshotUrl);
  camera.streams[1].frame(Buffer.from(jpeg));
  assert.notEqual(getId(waitingForReplacement), getId(next));
});

test('managed refresh retires only moved cameras and their replacements can read fresh frames', async (t) => {
  const endpoints = new Map([['MOVE-A', '192.0.2.10'], ['MOVE-B', '192.0.2.20'], ['STABLE', '192.0.2.30']]);
  const camera = harness(endpoints);
  t.after(() => camera.stopAll());
  const pending = [...endpoints.keys()].map((key) => camera.startManaged(key, key + '-first'));
  camera.listen();
  const first = await Promise.all(pending);
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  first.forEach((source, index) => {
    const initial = camera.request(source.snapshotUrl);
    camera.streams[index].frame(frame);
    assert.equal(initial.status, 200);
  });

  endpoints.set('MOVE-A', '192.0.2.11');
  endpoints.set('MOVE-B', '192.0.2.21');
  camera.refresh();
  assert.deepEqual(camera.streams.map(({ stopped }) => Boolean(stopped)), [true, true, false]);
  assert.equal(camera.request(first[0].snapshotUrl).status, 404);
  assert.equal(camera.request(first[1].snapshotUrl).status, 404);
  assert.equal(camera.request(first[2].snapshotUrl).status, 200);
  const replaced = await Promise.all([
    camera.startManaged('MOVE-A', 'moved-a', '192.0.2.10'),
    camera.startManaged('MOVE-B', 'moved-b', '192.0.2.20'),
  ]);
  assert.deepEqual(camera.streams.slice(3).map(({ host }) => host), []);
  replaced.forEach((source, index) => {
    const initial = camera.request(source.snapshotUrl);
    camera.streams[3 + index].frame(frame);
    assert.equal(initial.status, 200);
  });
  assert.deepEqual(camera.streams.slice(3).map(({ host }) => host), ['192.0.2.11', '192.0.2.21']);
  camera.refresh();
  assert.deepEqual(camera.streams.map(({ stopped }) => Boolean(stopped)), [true, true, false, false, false]);
});

function studioFixtureFor(...serialNumbers) {
  const options = { sessions: [] };
  const endpoints = new Map(serialNumbers.map((serial) => [serial, null]));
  const camera = harness(endpoints, options);
  async function start(serial = 'H2D', operation = 'studio-op', trusted = true) {
    const pending = camera.startStudio(serial, operation, trusted);
    await new Promise(setImmediate);
    camera.listenIfNeeded();
    return pending;
  }
  function fetchStudio(result, { url = result.url, method, headers = {} } = {}) {
    const requestHeaders = Object.fromEntries(Object.entries(result.requestHeaders).map(([k, v]) => [k.toLowerCase(), v]));
    return camera.request(url, { method, headers: { origin: 'http://localhost:5173', ...requestHeaders, ...headers } });
  }
  return { camera, options, endpoints, start, fetchStudio };
}

test('Studio requires the trusted main frame and a currently bound device without using its LAN credentials', async (t) => {
  const { camera, options, start, fetchStudio } = studioFixtureFor('H2D');
  t.after(() => camera.stopAll());
  assert.equal((await start('UNBOUND', 'op')).code, 'STUDIO_DEVICE_NOT_BOUND');
  assert.equal((await start('H2D', 'op', false)).code, 'STUDIO_NOT_AUTHORIZED');
  const result = await start();
  assert.equal(result.success, true);
  assert.equal(result.mode, 'studio-mjpeg');
  assert.equal(result.initialStatus, 'waiting');
  assert.equal(result.initialTimeoutMs, 75000);
  assert.equal(fetchStudio(result).status, 200);
  assert.equal(options.sessions[0].subscriptions, 1);
  assert.equal(camera.streams.length, 0);
});

test('Studio requires the exact source revision, origin, host and session header', async (t) => {
  const { camera, options, start, fetchStudio } = studioFixtureFor('H2D');
  t.after(() => camera.stopAll());
  const result = await start();
  const versionless = new URL(result.url);
  versionless.search = '';
  assert.equal(fetchStudio(result, { url: versionless.href }).status, 404);
  const wrong = new URL(result.url);
  wrong.searchParams.set('v', 'old-revision');
  assert.equal(fetchStudio(result, { url: wrong.href }).status, 404);
  assert.equal(fetchStudio(result, { headers: { 'x-bambu-camera-session': undefined } }).status, 404);
  assert.equal(fetchStudio(result, { headers: { 'x-bambu-camera-session': 'wrong-key' } }).status, 404);
  assert.equal(fetchStudio(result, { headers: { origin: 'https://example.invalid' } }).status, 404);
  assert.equal(fetchStudio(result, { headers: { host: 'local.example.invalid' } }).status, 404);
  const forgedLegacyUrl = new URL(result.url);
  forgedLegacyUrl.pathname = '/camera/H2D';
  assert.equal(fetchStudio(result, { url: forgedLegacyUrl.href }).status, 404);
  assert.equal(camera.request('/camera-debug').body.includes('studio-mjpeg'), false);
  const preflight = fetchStudio(result, { method: 'OPTIONS', headers: {
    'x-bambu-camera-session': undefined,
    'access-control-request-headers': 'x-bambu-camera-session',
    'access-control-request-method': 'GET',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(options.sessions[0].subscriptions, 0);
});

test('Studio prevents concurrent device binding and revokes sessions on scoped stop, navigation or account invalidation', async (t) => {
  const { camera, options, start, fetchStudio } = studioFixtureFor('H2D', 'OTHER');
  t.after(() => camera.stopAll());
  const first = await start('H2D', 'first');
  const firstView = fetchStudio(first);
  assert.equal((await camera.startStudio('OTHER', 'other')).code, 'STUDIO_SOURCE_IN_USE');
  await camera.stopStudio('H2D', 'wrong-operation');
  await camera.stopStudio('H2D');
  assert.equal(firstView.destroyed, undefined);
  await camera.stopStudio('H2D', 'first');
  assert.equal(firstView.destroyed, true);
  assert.equal(fetchStudio(first).status, 404);
  const second = await start('OTHER', 'second');
  const secondView = fetchStudio(second);
  camera.navigate({ isMainFrame: true, isSameDocument: true });
  assert.equal(secondView.destroyed, undefined);
  camera.navigate();
  assert.equal(secondView.destroyed, true);
  assert.equal(fetchStudio(second).status, 404);
  const third = await start('H2D', 'third');
  const thirdView = fetchStudio(third);
  options.accountStatus = 'invalid';
  camera.refresh();
  assert.equal(thirdView.destroyed, true);
  assert.equal(fetchStudio(third).status, 404);
});

test('Studio setup errors do not fall back to its printer LAN path', async (t) => {
  const { camera, options, start } = studioFixtureFor('H2D');
  t.after(() => camera.stopAll());
  options.error = 'STUDIO_TOOL_MISSING';
  assert.equal((await start()).code, 'STUDIO_TOOL_MISSING');
  assert.equal(options.sessions.length, 0);
  assert.equal(camera.streams.length, 0);
});

test('packaged Studio startup intent is read only once by the trusted main file page', () => {
  const camera = harness(new Map(), { sessions: [], packaged: true, argv: ['--studio-camera-printer=工作间 H2D'] });
  assert.equal(camera.takeStartupStudioIntent(false), '');
  assert.equal(camera.takeStartupStudioIntent(), '工作间 H2D');
  assert.equal(camera.takeStartupStudioIntent(), '');

  const ambiguous = harness(new Map(), { sessions: [], packaged: true, argv: [
    '--studio-camera-printer=first', '--studio-camera-printer=second',
  ] });
  assert.equal(ambiguous.takeStartupStudioIntent(), '');
  const development = harness(new Map(), { sessions: [], argv: ['--studio-camera-printer=H2D'] });
  assert.equal(development.takeStartupStudioIntent(), '');
  const otherPlatform = harness(new Map(), { sessions: [], packaged: true, platform: 'linux', argv: [
    '--studio-camera-printer=H2D',
  ] });
  assert.equal(otherPlatform.takeStartupStudioIntent(), '');
});

test('packaged Chromium GET may omit Origin but still requires the scoped session key', async (t) => {
  const fixture = { sessions: [], packaged: true };
  const camera = harness(new Map([['H2D', null]]), fixture);
  t.after(() => camera.stopAll());
  const pending = camera.startStudio('H2D', 'studio-op');
  await new Promise(setImmediate);
  camera.listenIfNeeded();
  const result = await pending;
  assert.equal(result.success, true);
  const headers = Object.fromEntries(Object.entries(result.requestHeaders).map(([key, value]) => [key.toLowerCase(), value]));
  assert.equal(camera.request(result.url).status, 404);
  assert.equal(camera.request(result.url, { headers: { ...headers, origin: 'https://example.invalid' } }).status, 404);
  assert.equal(camera.request(result.url, { headers }).status, 200);
  assert.equal(camera.request(result.url, { headers: { ...headers, origin: 'null' } }).status, 200);
  assert.equal(fixture.sessions[0].subscriptions, 2);
});
