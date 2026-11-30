const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  BAMBU_SEARCH_PACKET,
  GENERIC_SEARCH_PACKET,
  parseBambuDiscoveryMessage,
  scanBambuPrinters,
} = require('./lan-discovery.cjs');

function packet(lines) {
  return Buffer.from([...lines, '', ''].join('\r\n'));
}

function createManualTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  const api = {
    setTimeout(callback, delay = 0) {
      const id = nextId;
      nextId += 1;
      tasks.set(id, { callback, time: now + Number(delay) });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
  };

  function advanceTo(targetTime) {
    while (true) {
      const due = [...tasks.entries()]
        .filter(([, task]) => task.time <= targetTime)
        .sort((left, right) => left[1].time - right[1].time || left[0] - right[0])[0];
      if (!due) break;

      const [id, task] = due;
      tasks.delete(id);
      now = task.time;
      task.callback();
    }
    now = targetTime;
  }

  return {
    api,
    advanceTo,
    pendingCount: () => tasks.size,
  };
}

class FakeSocket extends EventEmitter {
  constructor(name, { deferBindCallbacks = false } = {}) {
    super();
    this.name = name;
    this.deferBindCallbacks = deferBindCallbacks;
    this.bindCalls = [];
    this.pendingBindCallbacks = [];
    this.sendCalls = [];
    this.broadcastValues = [];
    this.memberships = [];
    this.closeCount = 0;
    this.sendError = null;
  }

  bind(...args) {
    this.bindCalls.push(args);
    const callback = args.at(-1);
    if (typeof callback !== 'function') return;
    if (this.deferBindCallbacks) {
      this.pendingBindCallbacks.push(callback);
      return;
    }
    callback();
  }

  flushBindCallbacks() {
    const callbacks = this.pendingBindCallbacks.splice(0);
    for (const callback of callbacks) callback();
  }

  setBroadcast(value) {
    this.broadcastValues.push(value);
  }

  addMembership(group, address) {
    this.memberships.push([group, address]);
  }

  send(...args) {
    if (this.sendError) throw this.sendError;
    this.sendCalls.push(args);
  }

  close() {
    this.closeCount += 1;
  }
}

function createDgramHarness({ deferSearchBind = false, deferNotifyBind = false } = {}) {
  const listenSocket = new FakeSocket('listen');
  const searchSocket = new FakeSocket('search', {
    deferBindCallbacks: deferSearchBind,
  });
  const notifySocket = new FakeSocket('notify', { deferBindCallbacks: deferNotifyBind });
  const createCalls = [];
  const sockets = [listenSocket, searchSocket, notifySocket];
  return {
    listenSocket,
    searchSocket,
    notifySocket,
    createCalls,
    dgramImpl: {
      createSocket(options) {
        createCalls.push(options);
        return sockets.shift();
      },
    },
  };
}

test('parseBambuDiscoveryMessage parses serial, IP, name, and mapped model', () => {
  const message = packet([
    'HTTP/1.1 200 OK',
    'USN: uuid:01P00ABC::urn:bambulab-com:device:3dprinter:1',
    'DevModel.bambu.com: C12',
    'DevName.bambu.com: Workshop P1S',
  ]);

  assert.deepEqual(parseBambuDiscoveryMessage(message, { address: '192.168.1.50' }), {
    ip: '192.168.1.50',
    name: 'Workshop P1S',
    model: 'P1S',
    serial: '01P00ABC',
  });
});

test('parser supports USN token and Bambu serial header fallbacks', () => {
  const cases = [
    {
      label: 'USN token',
      line: 'USN: 01TOKEN_ABC::urn:bambulab-com:device:3dprinter:1',
      serial: '01TOKEN_ABC',
    },
    {
      label: 'DevSerialNumber',
      line: 'DevSerialNumber.bambu.com: 01DEV_SERIAL',
      serial: '01DEV_SERIAL',
    },
    {
      label: 'SerialNumber',
      line: 'SerialNumber.bambu.com: 01SERIAL_FALLBACK',
      serial: '01SERIAL_FALLBACK',
    },
  ];

  for (const entry of cases) {
    const message = packet([
      'HTTP/1.1 200 OK',
      'ST: urn:bambulab-com:device:3dprinter:1',
      entry.line,
      'DevName.bambu.com: Test Printer',
    ]);
    assert.equal(
      parseBambuDiscoveryMessage(message, { address: '192.168.1.60' }).serial,
      entry.serial,
      entry.label,
    );
  }
});

test('parser ignores M-SEARCH packets and unrelated SSDP responses', () => {
  const search = packet([
    'M-SEARCH * HTTP/1.1',
    'ST: urn:bambulab-com:device:3dprinter:1',
  ]);
  const unrelated = packet([
    'HTTP/1.1 200 OK',
    'USN: uuid:unrelated-device::urn:schemas-upnp-org:device:MediaServer:1',
    'ST: urn:schemas-upnp-org:device:MediaServer:1',
  ]);

  assert.equal(parseBambuDiscoveryMessage(search, { address: '192.168.1.2' }), null);
  assert.equal(parseBambuDiscoveryMessage(unrelated, { address: '192.168.1.3' }), null);
});

test('parser preserves every existing Bambu model mapping', () => {
  const mappings = {
    C12: 'P1S',
    C11: 'P1P',
    '3DPrinter-X1-Carbon': 'X1 Carbon',
    '3DPrinter-X1': 'X1',
    N2S: 'A1',
    N1: 'A1 Mini',
    O1D: 'H2D',
    O1: 'H2',
    'BL-P001': 'P1P',
    'BL-P002': 'P1S',
    'BL-A001': 'A1',
  };

  for (const [modelCode, modelName] of Object.entries(mappings)) {
    const message = packet([
      'HTTP/1.1 200 OK',
      'ST: urn:bambulab-com:device:3dprinter:1',
      `DevModel.bambu.com: ${modelCode}`,
    ]);
    assert.equal(
      parseBambuDiscoveryMessage(message, { address: '192.168.1.70' }).model,
      modelName,
      modelCode,
    );
  }
});

test('scan sends four rounds, deduplicates by serial then IP, and closes both sockets', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness();
  const logEntries = [];
  const scanPromise = scanBambuPrinters({
    dgramImpl: harness.dgramImpl,
    networkInterfaces: () => ({}),
    durationMs: 6000,
    timers: timers.api,
    logger: { info: (entry) => logEntries.push(entry) },
  });

  assert.deepEqual(harness.createCalls, [{ type: 'udp4', reuseAddr: true }, 'udp4']);
  assert.equal(harness.listenSocket.bindCalls[0][0], 2021);
  assert.deepEqual(harness.searchSocket.broadcastValues, [true]);
  assert.equal(harness.searchSocket.sendCalls.length, 6);

  timers.advanceTo(1499);
  assert.equal(harness.searchSocket.sendCalls.length, 6);
  timers.advanceTo(1500);
  assert.equal(harness.searchSocket.sendCalls.length, 12);
  timers.advanceTo(3000);
  assert.equal(harness.searchSocket.sendCalls.length, 18);
  timers.advanceTo(4500);
  assert.equal(harness.searchSocket.sendCalls.length, 24);

  const sentPorts = harness.searchSocket.sendCalls.map((call) => call[3]);
  assert.deepEqual(sentPorts.slice(0, 6), [1900, 1900, 2021, 2021, 1990, 1990]);
  assert.equal(harness.searchSocket.sendCalls[0][0].toString(), BAMBU_SEARCH_PACKET.toString());
  assert.equal(harness.searchSocket.sendCalls[1][0].toString(), GENERIC_SEARCH_PACKET.toString());

  harness.listenSocket.emit('message', packet([
    'HTTP/1.1 200 OK',
    'USN: uuid:SERIAL-A::urn:bambulab-com:device:3dprinter:1',
    'DevModel.bambu.com: C12',
    'DevName.bambu.com: First Address',
  ]), { address: '192.168.1.10' });
  harness.searchSocket.emit('message', packet([
    'HTTP/1.1 200 OK',
    'USN: uuid:SERIAL-A::urn:bambulab-com:device:3dprinter:1',
    'DevModel.bambu.com: C12',
    'DevName.bambu.com: Updated Address',
  ]), { address: '192.168.1.11' });
  harness.listenSocket.emit('message', packet([
    'HTTP/1.1 200 OK',
    'DevModel.bambu.com: N2S',
    'DevName.bambu.com: First Name',
  ]), { address: '192.168.1.20' });
  harness.searchSocket.emit('message', packet([
    'HTTP/1.1 200 OK',
    'DevModel.bambu.com: N2S',
    'DevName.bambu.com: Updated Name',
  ]), { address: '192.168.1.20' });

  timers.advanceTo(6000);
  assert.deepEqual(await scanPromise, [
    {
      ip: '192.168.1.11',
      name: 'Updated Address',
      model: 'P1S',
      serial: 'SERIAL-A',
    },
    {
      ip: '192.168.1.20',
      name: 'Updated Name',
      model: 'A1',
      serial: '',
    },
  ]);
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
  assert.ok(logEntries.some((entry) => entry.deviceCount === 2));
});

test('scan closes both sockets and rejects when aborted', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness();
  const controller = new AbortController();
  const scanPromise = scanBambuPrinters({
    dgramImpl: harness.dgramImpl,
    networkInterfaces: () => ({}),
    durationMs: 6000,
    timers: timers.api,
    signal: controller.signal,
  });

  controller.abort();
  await assert.rejects(scanPromise, (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('scan rejects an already-aborted signal without creating sockets or timers', async () => {
  const timers = createManualTimers();
  const controller = new AbortController();
  let createCount = 0;
  controller.abort();

  await assert.rejects(
    scanBambuPrinters({
      dgramImpl: {
        createSocket() {
          createCount += 1;
          throw new Error('socket creation should not run');
        },
      },
      durationMs: 6000,
      timers: timers.api,
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      return true;
    },
  );
  assert.equal(createCount, 0);
  assert.equal(timers.pendingCount(), 0);
});

test('scan closes the first socket when creating the second socket fails', async () => {
  const timers = createManualTimers();
  const listenSocket = new FakeSocket('listen');
  const creationError = new Error('second socket failed');
  let createCount = 0;

  await assert.rejects(
    scanBambuPrinters({
      dgramImpl: {
        createSocket() {
          createCount += 1;
          if (createCount === 1) return listenSocket;
          throw creationError;
        },
      },
      durationMs: 6000,
      timers: timers.api,
    }),
    (error) => error === creationError,
  );
  assert.equal(createCount, 2);
  assert.equal(listenSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('abort before the asynchronous search bind callback cannot send or leak sockets', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness({ deferSearchBind: true });
  const controller = new AbortController();
  const scanPromise = scanBambuPrinters({
    dgramImpl: harness.dgramImpl,
    networkInterfaces: () => ({}),
    durationMs: 6000,
    timers: timers.api,
    signal: controller.signal,
  });

  assert.equal(harness.searchSocket.sendCalls.length, 0);
  controller.abort();
  await assert.rejects(scanPromise, (error) => error.name === 'AbortError');
  harness.searchSocket.flushBindCallbacks();

  assert.equal(harness.searchSocket.sendCalls.length, 0);
  assert.deepEqual(harness.searchSocket.broadcastValues, []);
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('socket error before the asynchronous search bind callback cannot send or leak sockets', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness({ deferSearchBind: true });
  const socketError = new Error('listen failed before search bind');
  const scanPromise = scanBambuPrinters({
    dgramImpl: harness.dgramImpl,
    networkInterfaces: () => ({}),
    durationMs: 6000,
    timers: timers.api,
  });

  assert.equal(harness.searchSocket.sendCalls.length, 0);
  harness.listenSocket.emit('error', socketError);
  await assert.rejects(scanPromise, (error) => error === socketError);
  harness.searchSocket.flushBindCallbacks();

  assert.equal(harness.searchSocket.sendCalls.length, 0);
  assert.deepEqual(harness.searchSocket.broadcastValues, []);
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('scan closes both sockets and rejects socket errors', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness();
  const scanPromise = scanBambuPrinters({
    dgramImpl: harness.dgramImpl,
    networkInterfaces: () => ({}),
    durationMs: 6000,
    timers: timers.api,
  });
  const socketError = new Error('listen failed');

  harness.listenSocket.emit('error', socketError);
  await assert.rejects(scanPromise, (error) => error === socketError);
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('scan closes both sockets when sending a search packet fails', async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness();
  harness.searchSocket.sendError = new Error('send failed');

  await assert.rejects(
    scanBambuPrinters({
      dgramImpl: harness.dgramImpl,
      networkInterfaces: () => ({}),
      durationMs: 6000,
      timers: timers.api,
    }),
    /send failed/,
  );
  assert.equal(harness.listenSocket.closeCount, 1);
  assert.equal(harness.searchSocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('scan leaves process globals untouched', { concurrency: false }, async () => {
  const timers = createManualTimers();
  const harness = createDgramHarness();
  const listenSentinel = { closeCount: 0, close() { this.closeCount += 1; } };
  const searchSentinel = { closeCount: 0, close() { this.closeCount += 1; } };
  const previousListen = Object.getOwnPropertyDescriptor(globalThis, 'listenSocket');
  const previousSearch = Object.getOwnPropertyDescriptor(globalThis, 'searchSocket');

  Object.defineProperty(globalThis, 'listenSocket', {
    configurable: true,
    writable: true,
    value: listenSentinel,
  });
  Object.defineProperty(globalThis, 'searchSocket', {
    configurable: true,
    writable: true,
    value: searchSentinel,
  });

  try {
    const scanPromise = scanBambuPrinters({
      dgramImpl: harness.dgramImpl,
      networkInterfaces: () => ({}),
      durationMs: 1,
      timers: timers.api,
    });
    timers.advanceTo(1);
    await scanPromise;

    assert.equal(globalThis.listenSocket, listenSentinel);
    assert.equal(globalThis.searchSocket, searchSentinel);
    assert.equal(listenSentinel.closeCount, 0);
    assert.equal(searchSentinel.closeCount, 0);
  } finally {
    if (previousListen) {
      Object.defineProperty(globalThis, 'listenSocket', previousListen);
    } else {
      delete globalThis.listenSocket;
    }
    if (previousSearch) {
      Object.defineProperty(globalThis, 'searchSocket', previousSearch);
    } else {
      delete globalThis.searchSocket;
    }
  }
});

const notifyPacket = packet([
  'NOTIFY * HTTP/1.1',
  'NT: urn:bambulab-com:device:3dprinter:1',
  'USN: uuid:SERIAL-NOTIFY::urn:bambulab-com:device:3dprinter:1',
]);

const networkInterfaces = () => ({
  Ethernet: [
    { family: 'IPv4', address: '192.0.2.10', internal: false },
    { family: 'IPv6', address: '2001:db8::1', internal: false },
  ],
  Other: [
    { family: 'IPv4', address: '192.0.2.10', internal: false },
    { family: 'IPv4', address: '198.51.100.10', internal: false },
  ],
  Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
});

test('scan receives multicast NOTIFY on UDP 1990 without dropping the UDP 2021 path', async () => {
  const timers = createManualTimers();
  const { dgramImpl, listenSocket, notifySocket } = createDgramHarness();
  const scan = scanBambuPrinters({
    dgramImpl,
    networkInterfaces,
    preserveAddressCandidates: true,
    timers: timers.api,
  });

  assert.equal(notifySocket.bindCalls[0]?.[0], 1990);
  assert.deepEqual(notifySocket.memberships, [
    ['239.255.255.250', '192.0.2.10'],
    ['239.255.255.250', '198.51.100.10'],
  ]);
  listenSocket.emit('message', notifyPacket, { address: '192.0.2.20' });
  notifySocket.emit('message', notifyPacket, { address: '192.0.2.21' });
  notifySocket.emit('message', notifyPacket, { address: '192.0.2.21' });

  timers.advanceTo(6000);
  assert.deepEqual((await scan).map(({ serial, ip }) => [serial, ip]), [
    ['SERIAL-NOTIFY', '192.0.2.20'],
    ['SERIAL-NOTIFY', '192.0.2.21'],
  ]);
  assert.equal(notifySocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('failure to join one interface still lets the UDP 1990 listener join another', async () => {
  const timers = createManualTimers();
  const { dgramImpl, notifySocket } = createDgramHarness();
  notifySocket.addMembership = (group, address) => {
    if (address === '192.0.2.10') throw new Error('interface disconnected');
    notifySocket.memberships.push([group, address]);
  };
  const scan = scanBambuPrinters({ dgramImpl, networkInterfaces, timers: timers.api });

  assert.deepEqual(notifySocket.memberships, [['239.255.255.250', '198.51.100.10']]);
  timers.advanceTo(6000);
  assert.deepEqual(await scan, []);
});

test('supplementary discovery bind failure preserves the original scan', async () => {
  const timers = createManualTimers();
  const { dgramImpl, listenSocket, notifySocket } = createDgramHarness({ deferNotifyBind: true });
  const scan = scanBambuPrinters({ dgramImpl, networkInterfaces, timers: timers.api });

  notifySocket.emit('error', new Error('UDP 1990 is unavailable'));
  assert.equal(notifySocket.closeCount, 1);
  listenSocket.emit('message', notifyPacket, { address: '192.0.2.20' });

  timers.advanceTo(6000);
  assert.equal((await scan)[0].ip, '192.0.2.20');
  assert.equal(notifySocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});

test('abort before the supplementary bind callback closes it without joining or leaving timers', async () => {
  const timers = createManualTimers();
  const { dgramImpl, notifySocket } = createDgramHarness({ deferNotifyBind: true });
  const controller = new AbortController();
  const scan = scanBambuPrinters({
    dgramImpl,
    networkInterfaces,
    signal: controller.signal,
    timers: timers.api,
  });

  controller.abort();
  await assert.rejects(scan, { name: 'AbortError' });
  notifySocket.flushBindCallbacks();
  assert.deepEqual(notifySocket.memberships, []);
  assert.equal(notifySocket.closeCount, 1);
  assert.equal(timers.pendingCount(), 0);
});
