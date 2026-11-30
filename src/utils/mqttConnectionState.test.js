import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyMqttConnectedState,
  applyMqttDisconnectedState,
  applyMqttReconnectingState,
  isReusableMqttConnectionStatus,
  MQTT_RECONNECT_GRACE_MS,
  MQTT_RECONNECT_PERIOD_MS,
} from './mqttConnectionState.js';

test('keeps live telemetry while marking a local printer as reconnecting', () => {
  const printer = {
    dev_id: 'P1SC_SERIAL',
    status: 'printing',
    progress: 42,
    timeLeft: '1h 20m',
    temperature: { nozzle: 240, bed: 70 },
    errorMsg: '',
  };

  const next = applyMqttReconnectingState(printer);

  assert.equal(next.status, 'printing');
  assert.equal(next.connectionState, 'reconnecting');
  assert.equal(next.statusSource, 'local');
  assert.equal(next.connectionMode, 'local');
  assert.equal(next.progress, 42);
  assert.equal(next.timeLeft, '1h 20m');
  assert.deepEqual(next.temperature, { nozzle: 240, bed: 70 });
  assert.match(next.errorMsg, /本地连接/);
  assert.match(next.errorMsg, /自动重连/);
});

test('clears reconnect copy when MQTT is connected again', () => {
  const next = applyMqttConnectedState({
    status: 'connecting',
    connectionState: 'reconnecting',
    errorMsg: '本地连接中断，正在自动重连...',
  });

  assert.equal(next.status, 'connected');
  assert.equal(next.connectionState, 'online');
  assert.equal(next.statusSource, 'local');
  assert.equal(next.errorMsg, '');
});

test('marks a local printer disconnected only after reconnect grace expires', () => {
  const next = applyMqttDisconnectedState({
    status: 'printing',
    connectionState: 'reconnecting',
    progress: 19,
    errorMsg: '本地连接中断，正在自动重连...',
  });

  assert.equal(next.status, 'printing');
  assert.equal(next.connectionState, 'offline');
  assert.equal(next.statusSource, 'local');
  assert.equal(next.progress, 19);
  assert.match(next.errorMsg, /本地连接/);
  assert.match(next.errorMsg, /自动重连失败/);
});

test('keeps cloud source while marking cloud MQTT reconnecting', () => {
  const next = applyMqttReconnectingState({
    status: 'printing',
    statusSource: 'cloud',
    connectionMode: 'cloud',
    progress: 55,
  });

  assert.equal(next.status, 'printing');
  assert.equal(next.connectionState, 'reconnecting');
  assert.equal(next.statusSource, 'cloud');
  assert.equal(next.connectionMode, 'cloud');
  assert.equal(next.progress, 55);
  assert.match(next.errorMsg, /云端状态连接/);
});

test('keeps cloud source when cloud MQTT disconnects', () => {
  const next = applyMqttDisconnectedState({
    status: 'paused',
    statusSource: 'cloud',
    connectionMode: 'cloud',
  });

  assert.equal(next.status, 'paused');
  assert.equal(next.connectionState, 'offline');
  assert.equal(next.statusSource, 'cloud');
  assert.equal(next.connectionMode, 'cloud');
  assert.match(next.errorMsg, /云端状态连接/);
});

test('uses a nonzero reconnect period and a longer disconnect grace window', () => {
  assert.ok(MQTT_RECONNECT_PERIOD_MS > 0);
  assert.ok(MQTT_RECONNECT_GRACE_MS > MQTT_RECONNECT_PERIOD_MS);
});

test('treats connecting and live statuses as reusable connection attempts', () => {
  assert.equal(isReusableMqttConnectionStatus('connecting'), true);
  assert.equal(isReusableMqttConnectionStatus('connected'), true);
  assert.equal(isReusableMqttConnectionStatus('printing'), true);
  assert.equal(isReusableMqttConnectionStatus('disconnected'), false);
  assert.equal(isReusableMqttConnectionStatus('error'), false);
});

test('connection events recover an explicit cloud task from older snapshots on the actual LAN route', () => {
  const previous = {
    status: 'connecting', jobStatus: 'cloud_overview', print_status: 'RUNNING',
    connectionMode: 'local', statusSource: 'cloud', progress: null,
  };
  for (const update of [applyMqttReconnectingState, applyMqttDisconnectedState, applyMqttConnectedState]) {
    const next = update(previous);
    assert.equal(next.jobStatus, 'printing');
    assert.equal(next.status, 'printing');
    assert.equal(next.jobStatusSource, 'cloud');
    assert.equal(next.statusSource, 'local');
    assert.equal(next.progress, null);
  }
});

test('a legacy last known job survives a reconnect when the inventory carries no task', () => {
  const next = applyMqttConnectedState({ status: 'disconnected', lastJobStatus: 'paused', progress: 25 });
  assert.equal(next.jobStatus, 'paused');
  assert.equal(next.progress, 25);
});
