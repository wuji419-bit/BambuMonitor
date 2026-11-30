const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { buildMqttConnectionOptions } = require('./mqtt-options.cjs');
const { createMqttConnectionManager } = require('./mqtt-connection-manager.cjs');

class FakeMqttClient extends EventEmitter {
  constructor() {
    super();
    this.subscribeCalls = [];
    this.subscribeCallbacks = [];
    this.publishCalls = [];
    this.endCalls = [];
  }

  subscribe(topic, callback) {
    this.subscribeCalls.push(topic);
    this.subscribeCallbacks.push(callback);
  }

  completeSubscribe(error = null, granted, packet) {
    const callback = this.subscribeCallbacks.shift();
    assert.ok(callback, 'expected a pending subscribe callback');
    callback(error, granted, packet);
  }

  publish(topic, payload, options) {
    this.publishCalls.push({ topic, payload, options });
  }

  end(...args) {
    this.endCalls.push(args);
  }
}

function createManualTimers() {
  let nextId = 1;
  let now = 0;
  const scheduled = new Map();
  const findTimer = (delay) => {
    const timer = Array.from(scheduled.values()).find((candidate) => candidate.delay === delay);
    assert.ok(timer, `expected a ${delay}ms timer`);
    return timer;
  };

  return {
    setTimeout(callback, delay) {
      const handle = {
        id: nextId++,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true;
        },
      };
      scheduled.set(handle.id, { callback, delay, handle, due: now + delay });
      return handle;
    },
    clearTimeout(handle) {
      if (handle) scheduled.delete(handle.id);
    },
    count(delay) {
      return Array.from(scheduled.values())
        .filter((timer) => delay === undefined || timer.delay === delay)
        .length;
    },
    runOne(delay) {
      const timer = findTimer(delay);
      scheduled.delete(timer.handle.id);
      timer.callback();
    },
    callbackFor(delay) {
      return findTimer(delay).callback;
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = Array.from(scheduled.values()).sort((a, b) => a.due - b.due)[0];
        if (!next || next.due > until) break;
        now = next.due;
        scheduled.delete(next.handle.id);
        next.callback();
      }
      now = until;
    },
    runAll(delay) {
      const timers = Array.from(scheduled.values())
        .filter((timer) => delay === undefined || timer.delay === delay);
      for (const timer of timers) {
        scheduled.delete(timer.handle.id);
        timer.callback();
      }
    },
  };
}

function createHarness({
  buildConnectionOptions = buildMqttConnectionOptions,
  connectTimeoutMs = 15000,
  reconnectGraceMs = 45000,
} = {}) {
  const clients = [];
  const connectionCalls = [];
  const events = [];
  const logs = [];
  const timers = createManualTimers();
  const logger = {};

  for (const level of ['debug', 'info', 'warn', 'error']) {
    logger[level] = (...args) => logs.push({ level, args });
  }

  const manager = createMqttConnectionManager({
    connectImpl(url, options) {
      const client = new FakeMqttClient();
      clients.push(client);
      connectionCalls.push({ url, options, client });
      return client;
    },
    buildConnectionOptions,
    emit: (event, payload) => events.push({ event, payload }),
    logger,
    connectTimeoutMs,
    reconnectGraceMs,
    timers,
  });

  return {
    clients,
    connectionCalls,
    events,
    logs,
    manager,
    timers,
  };
}

async function connectReady(harness, payload) {
  const pending = harness.manager.connect(payload);
  const client = harness.clients.at(-1);
  assert.ok(client, 'expected connectImpl to create a client');
  client.emit('connect');
  client.completeSubscribe();
  return { client, result: await pending };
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

const reportPrinter = { serialNumber: 'SERIAL_REPORT', ip: '192.0.2.1', accessCode: 'test-code' };
const reportTopic = 'device/SERIAL_REPORT/report';
const requestTopic = 'device/SERIAL_REPORT/request';

function deliver(client, payload, topic = reportTopic) {
  client.emit('message', topic, Buffer.from(JSON.stringify(payload)));
}

test('getGcodeJobStatus normalizes recognized firmware states to monitor job statuses', async () => {
  const { getGcodeJobStatus } = await import('./print-report.js');
  const cases = [
    [' running ', 'printing'], ['PAUSE', 'paused'], ['paused', 'paused'], ['IDLE', 'idle'],
    ['FINISH', 'finished'], ['FINISHED', 'finished'], ['FAILED', 'error'],
    ['PREPARE', 'preparing'], ['PREPARING', 'preparing'], ['SLICING', 'preparing'],
  ];
  for (const [value, expected] of cases) assert.equal(getGcodeJobStatus(value), expected);
  for (const value of ['UNKNOWN', '', ' ', 'new-firmware-state', null, 1, {}, []]) {
    assert.equal(getGcodeJobStatus(value), null);
  }
});

test('getPrintReport returns the original consumable print object in either wire format', async () => {
  const { getPrintReport } = await import('./print-report.js');
  for (const report of [
    { command: 'push_status', sequence_id: '2', gcode_state: 'RUNNING', model_extension: true },
    { gcode_state: 'SLICING' }, { gcode_state: 'UNKNOWN', nozzle_temper: 20 },
    { mc_percent: 0 }, { layer_num: '0', total_layer_num: 12 },
    { nozzle_temper: '21.5' }, { bed_temper: 0 }, { chamber_temper: 30 },
    { cooling_fan_speed: 0 }, { spd_lvl: '2' }, { gcode_file: '/jobs/part.3mf' },
    { subtask_name: 'part' }, { ams: { ams: [] } }, { ams: null },
    ...['mc_remaining_time', 'remaining_time', 'remain_time', 'print_remaining_time', 'left_time']
      .map((field) => ({ [field]: '0' })),
  ]) {
    Object.freeze(report);
    assert.equal(getPrintReport(report), report);
    assert.equal(getPrintReport({ print: report }), report);
  }
});

test('getPrintReport ignores empty, unusable, request and command acknowledgement payloads', async () => {
  const { getPrintReport } = await import('./print-report.js');
  for (const report of [
    null, [], '', {}, { gcode_state: 'UNKNOWN' }, { gcode_state: '  ' }, { gcode_state: 1 }, { gcode_state: {} },
    { nozzle_temper: null }, { bed_temper: false }, { mc_percent: ' ' }, { layer_num: {} },
    { spd_lvl: [] }, { mc_remaining_time: -1 }, { gcode_file: '' }, { ams: {} },
    { device: { extruder: { info: [] } } }, { unknown_model_field: 1 },
    { command: 'push_status', sequence_id: '1', msg: 1 },
    { command: 'pushall', sequence_id: '0' },
    { command: 'project_file', result: 'success', subtask_name: 'part', gcode_file: 'part.3mf' },
    { command: 'print_speed', spd_lvl: 2 }, { result: 'fail', gcode_file: 'part.3mf' },
  ]) {
    assert.equal(getPrintReport(report), null, JSON.stringify(report));
    assert.equal(getPrintReport({ print: report }), null, JSON.stringify(report));
  }
  assert.equal(getPrintReport({ print: null, mc_percent: 5 }), null);
  assert.equal(getPrintReport({ pushing: { command: 'pushall' } }), null);
});

test('SUBACK refusal rejects even without an error and never requests a snapshot', async () => {
  for (const [grants, packet] of [
    [[{ topic: reportTopic, qos: 128 }]],
    [[], { granted: [128] }],
    [[{ topic: reportTopic, qos: 135 }]],
    [[{ topic: 'device/OTHER/report', qos: 0 }]],
  ]) {
    const { manager, clients, events, timers } = createHarness();
    const pending = manager.connect(reportPrinter);
    const [client] = clients;
    client.emit('connect');
    client.completeSubscribe(null, grants, packet);
    await assert.rejects(pending, /subscription failed/i);
    assert.deepEqual(events, []);
    assert.equal(client.publishCalls.length, 0);
    assert.equal(manager.size, 0);
    assert.equal(timers.count(), 0);
  }
});

test('accepts granted QoS 0 through 2 and compatible callbacks with no grants', async () => {
  for (const grants of [undefined, [], ...[0, 1, 2].map((qos) => [{ topic: reportTopic, qos }])]) {
    const { manager, clients, events } = createHarness();
    const pending = manager.connect(reportPrinter);
    const [client] = clients;
    client.emit('connect');
    client.completeSubscribe(null, grants);
    assert.equal((await pending).success, true);
    assert.deepEqual(events.map(({ event }) => event), ['connected']);
    assert.deepEqual(client.subscribeCalls, [reportTopic]);
    assert.deepEqual(client.publishCalls[0].options, { qos: 1 });
  }
});

test('only the current subscription can accept reports and decide readiness on reconnect', async () => {
  const { manager, clients, events, timers } = createHarness();
  const pending = manager.connect(reportPrinter);
  const [client] = clients;
  client.emit('connect');
  const obsolete = client.subscribeCallbacks.shift();
  deliver(client, { print: { gcode_state: 'RUNNING' } });
  client.emit('offline');
  deliver(client, { print: { gcode_state: 'PAUSE' } });
  client.emit('connect');
  obsolete(null, [{ topic: reportTopic, qos: 0 }]);
  assert.deepEqual(events.map(({ event }) => event), ['reconnecting']);
  assert.equal(client.publishCalls.length, 0);
  await assertPending(pending);

  client.completeSubscribe(null, []);
  await pending;
  obsolete(null, [{ topic: reportTopic, qos: 128 }]);
  assert.equal((await manager.connect(reportPrinter)).reused, true);
  client.emit('close');
  client.emit('connect');
  deliver(client, { print: { gcode_state: 'RUNNING' } });
  client.completeSubscribe(null, [{ topic: reportTopic, qos: 128 }]);
  deliver(client, { print: { gcode_state: 'RUNNING' } });
  timers.runOne(45000);
  assert.deepEqual(events.map(({ event }) => event), [
    'reconnecting', 'connected', 'reconnecting', 'disconnected',
  ]);
  assert.equal(client.publishCalls.length, 1);
  assert.equal(timers.count(), 0);
});

test('releases the latest early task and delta in arrival order only after their SUBACK', async () => {
  const { manager, clients, events, timers } = createHarness();
  const pending = manager.connect(reportPrinter);
  const [client] = clients;
  client.emit('connect');
  const task = { print: { command: 'push_status', gcode_state: 'RUNNING' } };
  const delta = { nozzle_temper: 210 };
  deliver(client, task);
  for (let temp = 201; temp < 210; temp++) deliver(client, { nozzle_temper: temp });
  deliver(client, { gcode_state: 'UNKNOWN', nozzle_temper: 200 });
  deliver(client, delta);
  deliver(client, { print: { command: 'stop', gcode_state: 'FINISH' } });
  assert.deepEqual(events, []);
  client.completeSubscribe(null, [{ topic: reportTopic, qos: 0 }]);
  await pending;
  assert.deepEqual(events.map(({ event }) => event), ['connected', 'message', 'message']);
  assert.deepEqual(events.slice(1).map(({ payload }) => payload.payload), [task, delta]);
  timers.advance(15000);
  assert.equal(client.publishCalls.length, 1);
  assert.equal(timers.count(300000), 1);
});

test('forwards only consumable reports on the exact subscribed serial topic', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, reportPrinter);
  const wrapped = { print: { command: 'push_status', gcode_state: 'RUNNING' } };
  const flat = { mc_percent: 0 };
  for (const topic of ['report', 'device/OTHER/report', requestTopic, '', 'device/SERIAL_REPORT/report/more']) {
    deliver(client, wrapped, topic);
  }
  for (const payload of [
    null, {}, { print: {} }, { pushing: { command: 'pushall' } },
    { print: { command: 'project_file', result: 'success', gcode_file: 'part.3mf' } },
  ]) deliver(client, payload);
  deliver(client, wrapped);
  deliver(client, flat);
  assert.deepEqual(harness.events.filter(({ event }) => event === 'message').map(({ payload }) => payload), [
    { serialNumber: reportPrinter.serialNumber, payload: wrapped },
    { serialNumber: reportPrinter.serialNumber, payload: flat },
  ]);
});

test('backs off snapshot requests until the first usable task state despite partial telemetry', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, reportPrinter);
  for (const delay of [15000, 30000, 60000, 120000, 240000, 300000, 300000]) {
    const count = client.publishCalls.length;
    harness.timers.advance(delay - 1);
    deliver(client, { print: { nozzle_temper: 210, gcode_state: '  ' } });
    deliver(client, { print: { bed_temper: 55, gcode_state: {} } });
    deliver(client, { print: { bed_temper: 55, gcode_state: 'UNKNOWN' } });
    deliver(client, { print: { gcode_state: 'RUNNING' } }, 'device/OTHER/report');
    deliver(client, { print: { command: 'pause', result: 'success', gcode_state: 'PAUSE' } });
    assert.equal(client.publishCalls.length, count);
    harness.timers.advance(1);
    assert.equal(client.publishCalls.length, count + 1, `retry after ${delay}ms`);
    assert.equal(harness.timers.count(), 1);
  }
  for (const call of client.publishCalls) {
    assert.deepEqual(call, { topic: requestTopic, payload: client.publishCalls[0].payload, options: { qos: 1 } });
  }
});

test('normal deltas after a task state postpone the silence probe, ACKs and foreign reports do not', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, reportPrinter);
  harness.timers.advance(14000);
  deliver(client, { gcode_state: 'IDLE' });
  for (const delta of [{ nozzle_temper: 190 }, { mc_percent: 0 }, { bed_temper: 55 }]) {
    harness.timers.advance(299999);
    deliver(client, { print: delta });
    assert.equal(client.publishCalls.length, 1);
  }
  harness.timers.advance(299999);
  deliver(client, { print: { command: 'print_speed', result: 'success', spd_lvl: 2 } });
  deliver(client, { gcode_state: 'UNKNOWN' });
  deliver(client, { bed_temper: 55 }, 'device/OTHER/report');
  assert.equal(client.publishCalls.length, 1);
  harness.timers.advance(1);
  assert.equal(client.publishCalls.length, 2);
  harness.timers.advance(300000);
  assert.equal(client.publishCalls.length, 3);
  assert.ok(client.publishCalls.every(({ options }) => options.qos === 1));
});

test('offline, close and reconnect invalidate even a queued snapshot callback across subscriptions', async () => {
  for (const event of ['offline', 'close', 'reconnect']) {
    const harness = createHarness();
    const { client } = await connectReady(harness, reportPrinter);
    deliver(client, { gcode_state: 'RUNNING' });
    const stale = harness.timers.callbackFor(300000);
    client.emit(event);
    assert.equal(harness.timers.count(300000), 0);
    stale();
    assert.equal(client.publishCalls.length, 1);
    client.emit('connect');
    client.completeSubscribe(null, []);
    stale();
    assert.equal(client.publishCalls.length, 2);
    assert.equal(harness.timers.count(), 1);
    harness.timers.advance(15000);
    assert.equal(client.publishCalls.length, 3);
  }
});

test('a queued grace callback from an earlier outage cannot disconnect a newer subscription', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, reportPrinter);
  client.emit('close');
  const stale = harness.timers.callbackFor(45000);
  client.emit('connect');
  client.completeSubscribe();
  client.emit('offline');
  stale();
  assert.equal(harness.events.some(({ event }) => event === 'disconnected'), false);
  harness.timers.runOne(45000);
  assert.equal(harness.events.filter(({ event }) => event === 'disconnected').length, 1);
});

test('replacing, disconnecting and shutting down cancel outstanding per-printer snapshots', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, reportPrinter);
  const afterReplacement = harness.timers.callbackFor(15000);
  const replacement = await connectReady(harness, { ...reportPrinter, ip: '192.0.2.2' });
  afterReplacement();
  assert.equal(client.publishCalls.length, 1);
  assert.equal(harness.timers.count(), 1);
  const afterDisconnect = harness.timers.callbackFor(15000);
  const other = await connectReady(harness, { ...reportPrinter, serialNumber: 'OTHER' });
  await harness.manager.disconnect(reportPrinter.serialNumber);
  afterDisconnect();
  assert.equal(replacement.client.publishCalls.length, 1);
  assert.equal(harness.timers.count(), 1);
  harness.timers.advance(15000);
  assert.equal(other.client.publishCalls.length, 2);
  const afterShutdown = harness.timers.callbackFor(30000);
  await harness.manager.shutdown();
  afterShutdown();
  assert.equal(other.client.publishCalls.length, 2);
  assert.equal(harness.timers.count(), 0);
});

test('reuses one client for the same serial and effective connection fingerprint', async () => {
  const harness = createHarness();
  const payload = {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'local-secret',
  };

  const firstPending = harness.manager.connect(payload);
  const firstClient = harness.clients[0];
  const secondPending = harness.manager.connect({ ...payload });
  assert.equal(harness.clients.length, 1);
  firstClient.emit('connect');
  firstClient.completeSubscribe();
  const [first, second] = await Promise.all([firstPending, secondPending]);

  assert.deepEqual(first, {
    success: true,
    serialNumber: 'SERIAL_A',
    reused: false,
  });
  assert.deepEqual(second, {
    success: true,
    serialNumber: 'SERIAL_A',
    reused: true,
  });
  assert.equal(harness.clients.length, 1);
  assert.equal(harness.manager.size, 1);
  assert.equal(harness.manager.has('SERIAL_A'), true);
  assert.deepEqual(harness.connectionCalls[0].options, {
    username: 'bblp',
    password: 'local-secret',
    rejectUnauthorized: false,
    connectTimeout: 15000,
    reconnectPeriod: 5000,
    resubscribe: false,
  });
  assert.deepEqual(firstClient.subscribeCalls, ['device/SERIAL_A/report']);
  assert.equal(firstClient.publishCalls.length, 1);
  assert.equal(firstClient.publishCalls[0].topic, 'device/SERIAL_A/request');
  assert.deepEqual(firstClient.publishCalls[0].options, { qos: 1 });
  assert.deepEqual(JSON.parse(firstClient.publishCalls[0].payload), {
    pushing: {
      sequence_id: '0',
      command: 'pushall',
    },
  });
});

test('offline same-fingerprint connect replaces the client and waits for subscription readiness', async () => {
  const harness = createHarness({ connectTimeoutMs: 1200 });
  const payload = {
    serialNumber: 'SERIAL_OFFLINE',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  };
  const { client: offlineClient } = await connectReady(harness, payload);
  harness.events.length = 0;

  offlineClient.emit('offline');
  const pending = harness.manager.connect({ ...payload });
  const replacement = harness.clients.at(-1);

  assert.equal(harness.clients.length, 2);
  assert.notEqual(replacement, offlineClient);
  assert.equal(offlineClient.endCalls.length, 1);
  assert.equal(harness.manager.size, 1);
  assert.equal(harness.timers.count(45000), 0);
  for (const event of ['connect', 'message', 'reconnect', 'offline', 'close']) {
    assert.equal(offlineClient.listenerCount(event), 0, `removed stale ${event} listener`);
  }
  await assertPending(pending);

  replacement.emit('connect');
  await assertPending(pending);
  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);

  replacement.completeSubscribe();
  assert.deepEqual(await pending, {
    success: true,
    serialNumber: 'SERIAL_OFFLINE',
    reused: false,
  });
  assert.deepEqual(harness.events.at(-1), {
    event: 'connected',
    payload: { serialNumber: 'SERIAL_OFFLINE' },
  });
  assert.equal(harness.timers.count(1200), 0);
  assert.equal(harness.timers.count(15000), 1);
});

test('close followed by same-fingerprint connect replaces only the closed client', async () => {
  const harness = createHarness();
  const payload = {
    serialNumber: 'SERIAL_CLOSE',
    ip: '192.168.1.21',
    accessCode: 'code-b',
  };
  const { client: closedClient } = await connectReady(harness, payload);
  harness.events.length = 0;

  closedClient.emit('close');
  const pending = harness.manager.connect(payload);
  const replacement = harness.clients.at(-1);

  assert.equal(harness.clients.length, 2);
  assert.notEqual(replacement, closedClient);
  assert.equal(closedClient.endCalls.length, 1);
  assert.equal(harness.manager.size, 1);
  replacement.emit('connect');
  await assertPending(pending);
  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);
  replacement.completeSubscribe();

  assert.deepEqual(await pending, {
    success: true,
    serialNumber: 'SERIAL_CLOSE',
    reused: false,
  });
  assert.equal(harness.manager.size, 1);
});

test('reconnect emits connected and becomes reusable only after subscription succeeds', async () => {
  const harness = createHarness();
  const payload = {
    serialNumber: 'SERIAL_RECONNECT',
    ip: '192.168.1.22',
    accessCode: 'code-c',
  };
  const { client } = await connectReady(harness, payload);
  harness.events.length = 0;

  client.emit('offline');
  client.emit('connect');

  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);
  assert.equal(harness.timers.count(45000), 1);
  client.completeSubscribe();
  assert.deepEqual(harness.events.at(-1), {
    event: 'connected',
    payload: { serialNumber: 'SERIAL_RECONNECT' },
  });
  assert.equal(harness.timers.count(45000), 0);

  assert.deepEqual(await harness.manager.connect({ ...payload }), {
    success: true,
    serialNumber: 'SERIAL_RECONNECT',
    reused: true,
  });
  assert.equal(harness.clients.length, 1);
});

test('replacement subscription failure rejects without a false connected event', async () => {
  const harness = createHarness();
  const payload = {
    serialNumber: 'SERIAL_SUBSCRIBE_FAIL',
    ip: '192.168.1.23',
    accessCode: 'code-d',
  };
  const { client } = await connectReady(harness, payload);
  harness.events.length = 0;

  client.emit('offline');
  client.emit('connect');
  client.completeSubscribe(new Error('reconnect subscription refused'));
  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);

  const pending = harness.manager.connect(payload);
  const replacement = harness.clients.at(-1);
  replacement.emit('connect');
  replacement.completeSubscribe(new Error('subscription refused'));

  await assert.rejects(pending, /subscription failed/i);
  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(replacement.endCalls.length, 1);
});

test('replacement subscription timeout rejects without a false connected event', async () => {
  const harness = createHarness({ connectTimeoutMs: 1200 });
  const payload = {
    serialNumber: 'SERIAL_SUBSCRIBE_TIMEOUT',
    ip: '192.168.1.24',
    accessCode: 'code-e',
  };
  const { client } = await connectReady(harness, payload);
  harness.events.length = 0;

  client.emit('close');
  client.emit('connect');
  assert.equal(client.subscribeCallbacks.length, 1);

  const pending = harness.manager.connect(payload);
  const replacement = harness.clients.at(-1);
  replacement.emit('connect');
  await assertPending(pending);
  harness.timers.runOne(1200);

  await assert.rejects(pending, /timeout/i);
  assert.equal(harness.events.some(({ event }) => event === 'connected'), false);
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(replacement.endCalls.length, 1);
});

test('changed mode, IP, access code, token, or cloud username replaces only that serial', async () => {
  const harness = createHarness();
  const firstA = await connectReady(harness, {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  const printerB = await connectReady(harness, {
    serialNumber: 'SERIAL_B',
    ip: '192.168.1.30',
    accessCode: 'code-b',
  });
  const staleClients = [firstA.client];
  let previous = firstA.client;
  const replacements = [
    { serialNumber: 'SERIAL_A', ip: '192.168.1.21', accessCode: 'code-a' },
    { serialNumber: 'SERIAL_A', ip: '192.168.1.21', accessCode: 'code-c' },
    {
      serialNumber: 'SERIAL_A',
      mode: 'cloud',
      region: 'Global',
      authToken: 'cloud-token-a',
      username: 'u_cloud_a',
    },
    {
      serialNumber: 'SERIAL_A',
      mode: 'cloud',
      region: 'Global',
      authToken: 'cloud-token-b',
      username: 'u_cloud_a',
    },
    {
      serialNumber: 'SERIAL_A',
      mode: 'cloud',
      region: 'Global',
      authToken: 'cloud-token-b',
      username: 'u_cloud_b',
    },
  ];

  for (const replacement of replacements) {
    const next = await connectReady(harness, replacement);
    assert.equal(previous.endCalls.length, 1);
    assert.equal(printerB.client.endCalls.length, 0);
    assert.equal(harness.manager.size, 2);
    assert.equal(harness.manager.has('SERIAL_A'), true);
    assert.equal(harness.manager.has('SERIAL_B'), true);
    staleClients.push(previous);
    previous = next.client;
  }

  harness.events.length = 0;
  for (const stale of new Set(staleClients)) {
    stale.emit('message', 'device/SERIAL_A/report', Buffer.from('{"print":{"mc_percent":99}}'));
    stale.emit('reconnect');
    stale.emit('offline');
    stale.emit('close');
    stale.emit('connect');
  }
  assert.deepEqual(harness.events, []);

  previous.emit('message', 'device/SERIAL_A/report', Buffer.from('{"print":{"mc_percent":42}}'));
  assert.deepEqual(harness.events, [{
    event: 'message',
    payload: {
      serialNumber: 'SERIAL_A',
      payload: { print: { mc_percent: 42 } },
    },
  }]);
});

test('TLS verification fingerprint distinguishes undefined, false, and true effective values', async () => {
  const harness = createHarness({
    buildConnectionOptions(payload) {
      const options = {
        username: 'same-user',
        password: 'same-password',
      };
      if (Object.hasOwn(payload, 'rejectUnauthorized')) {
        options.rejectUnauthorized = payload.rejectUnauthorized;
      }
      return {
        serialNumber: payload.serialNumber,
        mode: 'custom',
        url: 'mqtts://same-host.test:8883',
        options,
      };
    },
  });

  const omitted = await connectReady(harness, { serialNumber: 'SERIAL_TLS' });
  assert.equal(harness.connectionCalls[0].options.rejectUnauthorized, undefined);

  const disabledPending = harness.manager.connect({
    serialNumber: 'SERIAL_TLS',
    rejectUnauthorized: false,
  });
  assert.equal(harness.clients.length, 2);
  const disabledClient = harness.clients[1];
  disabledClient.emit('connect');
  disabledClient.completeSubscribe();
  assert.deepEqual(await disabledPending, {
    success: true,
    serialNumber: 'SERIAL_TLS',
    reused: false,
  });
  assert.equal(omitted.client.endCalls.length, 1);
  assert.equal(harness.connectionCalls[1].options.rejectUnauthorized, false);

  assert.deepEqual(await harness.manager.connect({
    serialNumber: 'SERIAL_TLS',
    rejectUnauthorized: false,
  }), {
    success: true,
    serialNumber: 'SERIAL_TLS',
    reused: true,
  });
  assert.equal(harness.clients.length, 2);

  const enabledPending = harness.manager.connect({
    serialNumber: 'SERIAL_TLS',
    rejectUnauthorized: true,
  });
  assert.equal(harness.clients.length, 3);
  const enabledClient = harness.clients[2];
  enabledClient.emit('connect');
  enabledClient.completeSubscribe();
  assert.deepEqual(await enabledPending, {
    success: true,
    serialNumber: 'SERIAL_TLS',
    reused: false,
  });
  assert.equal(disabledClient.endCalls.length, 1);
  assert.equal(harness.connectionCalls[2].options.rejectUnauthorized, true);

  assert.deepEqual(await harness.manager.connect({
    serialNumber: 'SERIAL_TLS',
    rejectUnauthorized: true,
  }), {
    success: true,
    serialNumber: 'SERIAL_TLS',
    reused: true,
  });
  assert.equal(harness.clients.length, 3);
});

test('emits current renderer payload shapes and ignores malformed JSON', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });

  client.emit('message', 'device/SERIAL_A/report', Buffer.from('{"print":{"gcode_state":"RUNNING"}}'));
  assert.doesNotThrow(() => {
    client.emit('message', 'device/SERIAL_A/report', Buffer.from('{not-json'));
  });
  client.emit('reconnect');
  client.emit('offline');
  client.emit('close');
  harness.timers.runOne(45000);

  assert.deepEqual(harness.events, [
    { event: 'connected', payload: { serialNumber: 'SERIAL_A' } },
    {
      event: 'message',
      payload: {
        serialNumber: 'SERIAL_A',
        payload: { print: { gcode_state: 'RUNNING' } },
      },
    },
    { event: 'reconnecting', payload: { serialNumber: 'SERIAL_A' } },
    { event: 'reconnecting', payload: { serialNumber: 'SERIAL_A' } },
    { event: 'reconnecting', payload: { serialNumber: 'SERIAL_A' } },
    { event: 'disconnected', payload: { serialNumber: 'SERIAL_A' } },
  ]);
});

test('reconnect, offline, and close share one grace timer that reconnect cancels', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  harness.events.length = 0;

  client.emit('reconnect');
  client.emit('offline');
  client.emit('close');
  assert.equal(harness.timers.count(45000), 1);

  client.emit('connect');
  client.completeSubscribe();
  assert.equal(harness.timers.count(45000), 0);
  harness.timers.runAll(45000);
  assert.equal(harness.events.some(({ event }) => event === 'disconnected'), false);

  client.emit('close');
  assert.equal(harness.timers.count(45000), 1);
  harness.timers.runOne(45000);
  assert.equal(harness.events.at(-1).event, 'disconnected');
});

test('initial timeout settles once, removes the entry, clears timers, and closes the client', async () => {
  const harness = createHarness({ connectTimeoutMs: 1200 });
  const pending = harness.manager.connect({
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  const client = harness.clients[0];

  harness.timers.runOne(1200);
  await assert.rejects(pending, /timeout/i);
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(client.endCalls.length, 1);

  client.emit('error', new Error('late error'));
  client.emit('connect');
  assert.equal(client.endCalls.length, 1);
  assert.deepEqual(harness.events, []);
});

test('initial error settles once and performs the same complete cleanup', async () => {
  const harness = createHarness();
  const pending = harness.manager.connect({
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  const client = harness.clients[0];

  client.emit('error', new Error('broker refused connection'));
  await assert.rejects(pending, /MQTT/i);
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(client.endCalls.length, 1);

  client.emit('error', new Error('late error'));
  assert.equal(client.endCalls.length, 1);
  assert.deepEqual(harness.events, []);
});

test('disconnect closes one client, clears timers, and suppresses stale intentional events', async () => {
  const harness = createHarness();
  const { client } = await connectReady(harness, {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  client.emit('close');
  assert.equal(harness.timers.count(45000), 1);
  harness.events.length = 0;

  assert.deepEqual(await harness.manager.disconnect('SERIAL_A'), { success: true });
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(client.endCalls.length, 1);

  client.emit('reconnect');
  client.emit('offline');
  client.emit('close');
  client.emit('connect');
  assert.deepEqual(harness.events, []);
  assert.deepEqual(await harness.manager.disconnect('SERIAL_A'), { success: true });

  const pendingConnect = harness.manager.connect({
    serialNumber: 'SERIAL_PENDING',
    ip: '192.168.1.21',
    accessCode: 'code-pending',
  });
  const pendingOutcome = pendingConnect.catch((error) => error.message);
  const pendingClient = harness.clients.at(-1);
  assert.equal(harness.timers.count(15000), 1);
  assert.deepEqual(await harness.manager.disconnect('SERIAL_PENDING'), { success: true });
  assert.match(await pendingOutcome, /cancelled/i);
  assert.equal(harness.timers.count(), 0);
  assert.equal(pendingClient.endCalls.length, 1);
  assert.equal(harness.manager.size, 0);
});

test('shutdown clears connect and grace timers, closes all clients, and is idempotent', async () => {
  const harness = createHarness();
  const ready = await connectReady(harness, {
    serialNumber: 'SERIAL_A',
    ip: '192.168.1.20',
    accessCode: 'code-a',
  });
  ready.client.emit('close');

  const pendingConnect = harness.manager.connect({
    serialNumber: 'SERIAL_B',
    ip: '192.168.1.30',
    accessCode: 'code-b',
  });
  const pendingOutcome = pendingConnect.then(
    () => 'resolved',
    (error) => error.message,
  );
  const pendingClient = harness.clients.at(-1);
  assert.equal(harness.timers.count(), 2);
  harness.events.length = 0;

  assert.deepEqual(await harness.manager.shutdown(), { success: true });
  assert.match(await pendingOutcome, /cancelled/i);
  assert.equal(harness.manager.size, 0);
  assert.equal(harness.timers.count(), 0);
  assert.equal(ready.client.endCalls.length, 1);
  assert.equal(pendingClient.endCalls.length, 1);

  pendingClient.emit('reconnect');
  ready.client.emit('close');
  assert.deepEqual(harness.events, []);

  assert.deepEqual(await harness.manager.shutdown(), { success: true });
  assert.equal(ready.client.endCalls.length, 1);
  assert.equal(pendingClient.endCalls.length, 1);
});

test('events, logs, results, and failures never expose credentials or credential URLs', async () => {
  const buildConnectionOptions = (payload) => ({
    serialNumber: payload.serialNumber,
    mode: 'cloud',
    url: 'mqtts://url-user:url-password@example.test:8883',
    options: {
      username: payload.username,
      password: payload.authToken,
      rejectUnauthorized: true,
    },
  });
  const harness = createHarness({ buildConnectionOptions });
  const payload = {
    serialNumber: 'SERIAL_SECRET',
    username: 'u_secret',
    authToken: 'token-secret',
    accessCode: 'access-secret',
  };
  const success = await connectReady(harness, payload);
  assert.deepEqual(Object.keys(success.result).sort(), ['reused', 'serialNumber', 'success']);

  const failed = harness.manager.connect({ ...payload, authToken: 'password-secret' });
  const failedClient = harness.clients.at(-1);
  failedClient.emit('error', new Error(
    'failed mqtts://url-user:url-password@example.test:8883 token-secret access-secret password-secret',
  ));
  const failure = await failed.catch((error) => error);
  const configFailureHarness = createHarness({
    buildConnectionOptions(input) {
      throw new Error(
        `invalid ${input.authToken} ${input.accessCode} mqtts://url-user:url-password@example.test:8883`,
      );
    },
  });
  const configFailure = await configFailureHarness.manager.connect(payload)
    .catch((error) => error);
  const publicOutput = JSON.stringify({
    events: harness.events,
    logs: harness.logs,
    result: success.result,
    failure: failure.message,
    configFailure: configFailure.message,
  });

  for (const secret of [
    'url-password',
    'token-secret',
    'access-secret',
    'password-secret',
    'mqtts://url-user:url-password@example.test:8883',
  ]) {
    assert.equal(publicOutput.includes(secret), false, `leaked ${secret}`);
  }
});
