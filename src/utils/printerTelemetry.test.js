import test from 'node:test';
import assert from 'node:assert/strict';

import { projectPublicDeviceEvent } from '../../server/public-device.js';
import { mergeRuntimeDevice } from '../services/runtime.js';
import { reconcilePrinterInventory } from './deviceInventory.js';
import { getPrinterActivityChange, getPrinterPresentation } from './printerPresentation.js';

import { applyMqttConnectedState, applyMqttDisconnectedState } from './mqttConnectionState.js';
import {
  applyPrinterTelemetry,
  formatPrinterRemainingTime,
  refreshPrinterRemainingTime,
} from './printerTelemetry.js';

const NOW = 1_700_000_000_000;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function assertNoNaN(value) {
  if (typeof value === 'number') {
    assert.equal(Number.isNaN(value), false);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) assertNoNaN(child);
}

function createPrinter(overrides = {}) {
  return {
    dev_id: 'SERIAL_A',
    status: 'printing',
    jobStatus: 'printing',
    connectionState: 'reconnecting',
    progress: 10,
    timeLeft: '45m',
    layer: '1/10',
    temperature: { nozzle: 200, bed: 60, chamber: 35 },
    fan: 30,
    speed: 100,
    filename: 'old.3mf',
    ams: {
      activeAmsIndex: 0,
      activeTrayIndex: 1,
      units: [{ index: 0, trays: [{ id: 1, name: 'PLA' }] }],
    },
    untouched: { keep: true },
    ...overrides,
  };
}

test('applies wrapped print telemetry without mutating prior nested state', () => {
  const previous = createPrinter();
  const snapshot = structuredClone(previous);
  deepFreeze(previous);

  const next = applyPrinterTelemetry(previous, {
    print: {
      mc_percent: 100,
      gcode_state: 'RUNNING',
      mc_remaining_time: 125,
      layer_num: 12,
      total_layer_num: 200,
      nozzle_temper: 219.6,
      bed_temper: 59.5,
      chamber_temper: 37.4,
      cooling_fan_speed: 127.5,
      spd_lvl: 4,
      subtask_name: 'C:\\jobs\\part.3mf',
    },
  }, { now: NOW });

  assert.notEqual(next, previous);
  assert.notEqual(next.temperature, previous.temperature);
  assert.equal(next.ams, previous.ams);
  assert.equal(next.untouched, previous.untouched);
  assert.deepEqual(previous, snapshot);
  assert.deepEqual(next.temperature, { nozzle: 220, bed: 60, chamber: 37 });
  assert.equal(next.connectionState, 'online');
  assert.equal(next.lastTelemetryAt, NOW);
  assert.equal(next.status, 'printing');
  assert.equal(next.jobStatus, 'printing');
  assert.equal(next.progress, 100);
  assert.equal(next.timeLeft, '2h 5m');
  assert.equal(next.remainingMinutesRaw, 125);
  assert.equal(next.remainingUpdatedAt, NOW);
  assert.equal(next.remainingStatus, 'printing');
  assert.equal(next.layer, '12/200');
  assert.equal(next.fan, 50);
  assert.equal(next.speed, 166);
  assert.equal(next.filename, 'part.3mf');
});

test('keeps the previous identity when repeated telemetry changes nothing rendered', () => {
  const payload = {
    print: { mc_percent: 50, gcode_state: 'RUNNING', layer_num: 12, total_layer_num: 200 },
  };
  const first = applyPrinterTelemetry(createPrinter(), payload, { now: NOW });
  assert.equal(first.connectionState, 'online');

  const repeat = applyPrinterTelemetry(first, structuredClone(payload), { now: NOW + 1000 });
  assert.equal(repeat, first);

  const changed = applyPrinterTelemetry(first, {
    print: { mc_percent: 51, gcode_state: 'RUNNING', layer_num: 12, total_layer_num: 200 },
  }, { now: NOW + 2000 });
  assert.notEqual(changed, first);
  assert.equal(changed.progress, 51);
  assert.equal(changed.jobStatusObservedAt, NOW);
});

test('a command reply cannot bring a disconnected printer online or refresh a job', () => {
  const previous = createPrinter({ connectionState: 'offline', lastTelemetryAt: NOW - 100 });
  for (const reply of [{}, { pushing: { command: 'pushall' } }, { print: { command: 'pause', result: 'SUCCESS' } }]) {
    assert.equal(applyPrinterTelemetry(previous, reply, { now: NOW }), previous);
  }
});

test('task provenance starts with a reported state and survives temperature-only deltas', () => {
  const initial = { status: 'connecting', jobStatus: '', progress: null };
  const warm = applyPrinterTelemetry(initial, { print: { nozzle_temper: 214 } }, { now: NOW });
  assert.equal(warm.jobStatus, '');
  assert.equal(warm.jobStatusSource, undefined);

  const printing = applyPrinterTelemetry(warm, { print: { gcode_state: 'RUNNING' } }, { now: NOW + 1 });
  assert.equal(printing.jobStatus, 'printing');
  assert.equal(printing.jobStatusSource, 'mqtt');
  assert.equal(printing.progress, null);

  const delta = applyPrinterTelemetry(printing, { print: { bed_temper: 60 } }, { now: NOW + 2 });
  assert.equal(delta.jobStatus, 'printing');
  assert.equal(delta.jobStatusSource, 'mqtt');
});

test('long runs of identical reports still advance telemetry freshness', () => {
  const report = { print: { gcode_state: 'RUNNING', mc_percent: 34 } };
  const first = applyPrinterTelemetry(createPrinter(), report, { now: NOW });
  const later = applyPrinterTelemetry(first, report, { now: NOW + 60000 });
  assert.equal(later.lastTelemetryAt, NOW + 60000);
  assert.equal(later.jobStatusObservedAt, NOW + 60000);
  assert.equal(first.lastTelemetryAt, NOW);
});

test('a new RUNNING report without job details cannot inherit a completed drying file or its progress', () => {
  const done = createPrinter({ status: 'finished', jobStatus: 'finished', progress: 100, filename: 'filament_drying.gcode' });
  const next = applyPrinterTelemetry(done, { print: { gcode_state: 'RUNNING' } }, { now: NOW });
  assert.equal(next.jobStatus, 'printing');
  assert.equal(next.filename, '');
  assert.equal(next.progress, null);
  assert.equal(next.layer, '');
  assert.equal(next.timeLeft, '--');
});

test('an unknown task code in a valid temperature update preserves the last confirmed task', () => {
  const previous = createPrinter({ jobStatusSource: 'mqtt' });
  const next = applyPrinterTelemetry(previous, { print: { gcode_state: 'UNKNOWN', nozzle_temper: 220 } }, { now: NOW });
  assert.equal(next.temperature.nozzle, 220);
  assert.equal(next.jobStatus, 'printing');
});

test('handles direct telemetry, keeps a measured zero, and maps filament drying', () => {
  const next = applyPrinterTelemetry(createPrinter(), {
    mc_percent: '0',
    gcode_state: 'RUNNING',
    gcode_file: '/cache/filament_drying.gcode',
    remaining_time: 2.2,
  }, { now: NOW });

  assert.equal(next.progress, 0);
  assert.equal(next.status, 'drying');
  assert.equal(next.jobStatus, 'drying');
  assert.equal(next.filename, 'filament_drying.gcode');
  assert.equal(next.timeLeft, '3m');
});

test('accepts every current remaining-time candidate with the injected clock', () => {
  const candidates = [
    'mc_remaining_time',
    'remaining_time',
    'remain_time',
    'print_remaining_time',
    'left_time',
  ];

  for (const key of candidates) {
    const next = applyPrinterTelemetry(createPrinter(), { [key]: '61.2' }, { now: NOW });
    assert.equal(next.remainingMinutesRaw, 61.2, key);
    assert.equal(next.remainingUpdatedAt, NOW, key);
    assert.equal(next.remainingStatus, 'printing', key);
    assert.equal(next.timeLeft, '1h 2m', key);
  }
});

test('clears remaining values for finished, idle, error, and disconnected states', () => {
  const cases = [
    { previousStatus: 'printing', telemetry: { gcode_state: 'FINISH' }, expected: 'finished' },
    { previousStatus: 'printing', telemetry: { gcode_state: 'IDLE' }, expected: 'idle' },
    { previousStatus: 'printing', telemetry: { gcode_state: 'FAILED' }, expected: 'error' },
    { previousStatus: 'disconnected', telemetry: {}, expected: 'disconnected' },
  ];

  for (const { previousStatus, telemetry, expected } of cases) {
    const next = applyPrinterTelemetry(createPrinter({
      status: previousStatus,
      remainingMinutesRaw: 45,
      remainingUpdatedAt: NOW - 60000,
      remainingStatus: previousStatus,
    }), {
      ...telemetry,
      left_time: 30,
    }, { now: NOW });

    assert.equal(next.status, expected);
    assert.equal(next.timeLeft, '--');
    assert.equal('remainingMinutesRaw' in next, false);
    assert.equal('remainingUpdatedAt' in next, false);
    assert.equal('remainingStatus' in next, false);
  }
});

test('formats and refreshes live remaining time without unnecessary objects', () => {
  const printer = createPrinter({
    remainingMinutesRaw: 90,
    remainingUpdatedAt: NOW,
    timeLeft: '1h 30m',
  });

  assert.equal(formatPrinterRemainingTime(printer, NOW + (30 * 60000)), '1h 0m');
  assert.equal(formatPrinterRemainingTime({
    ...printer,
    status: 'paused',
  }, NOW + (30 * 60000)), '1h 30m');
  assert.equal(formatPrinterRemainingTime({ status: 'printing' }, NOW), '--');

  const refreshed = refreshPrinterRemainingTime(printer, NOW + (30 * 60000));
  assert.notEqual(refreshed, printer);
  assert.equal(refreshed.timeLeft, '1h 0m');
  assert.equal(printer.timeLeft, '1h 30m');
  assert.equal(refreshPrinterRemainingTime(refreshed, NOW + (30 * 60000)), refreshed);

  const withoutRemaining = createPrinter();
  assert.equal(refreshPrinterRemainingTime(withoutRemaining, NOW), withoutRemaining);
});

test('preserves omitted AMS state and clears it only for explicit null', () => {
  const previous = createPrinter();
  const ordinary = applyPrinterTelemetry(previous, { mc_percent: 20 }, { now: NOW });
  const cleared = applyPrinterTelemetry(previous, { ams: null }, { now: NOW });

  assert.equal(ordinary.ams, previous.ams);
  assert.equal(cleared.ams, null);
  assert.notEqual(cleared, previous);
});

test('parses AMS units, trays, and extruder-selected active tray like BambuClient', () => {
  const previous = createPrinter();
  deepFreeze(previous);
  const next = applyPrinterTelemetry(previous, {
    ams: {
      tray_now: 0,
      ams: [
        {
          id: '0',
          humidity: '4',
          humidity_raw: '52.5',
          temp: '24.6',
          tray: [
            {
              id: '2',
              remain: '87',
              tray_weight: '1000',
              tray_type: 'PLA',
              tray_color: 'FF00AAFF',
              tray_info_idx: 'GFA00',
              tray_sub_brands: 'Basic',
              tray_uuid: 'tray-0-2',
            },
          ],
        },
        {
          id: 1,
          humidity: 3,
          humidity_raw: 48,
          temp: 25,
          tray: [{ id: 2, remain: 50, tray_type: 'PETG' }],
        },
      ],
    },
    device: {
      extruder: {
        info: [{ id: '0', snow: 0x0102 }],
      },
    },
  }, { now: NOW });

  assert.notEqual(next.ams, previous.ams);
  assert.equal(next.ams.activeAmsIndex, 1);
  assert.equal(next.ams.activeTrayIndex, 2);
  assert.deepEqual(next.ams.units[0], {
    index: 0,
    humidityIndex: 4,
    humidityRaw: 52.5,
    temperature: 24.6,
    trays: [{
      id: 2,
      remain: 87,
      trayWeight: 1000,
      type: 'PLA',
      color: 'FF00AAFF',
      idx: 'GFA00',
      subBrand: 'Basic',
      name: 'PLA',
      trayUuid: 'tray-0-2',
    }],
    activeTray: {
      id: 2,
      remain: 87,
      trayWeight: 1000,
      type: 'PLA',
      color: 'FF00AAFF',
      idx: 'GFA00',
      subBrand: 'Basic',
      name: 'PLA',
      trayUuid: 'tray-0-2',
    },
  });
  assert.equal(next.ams.units[0].activeTray, next.ams.units[0].trays[0]);
  assert.equal(next.ams.units[1].activeTray, next.ams.units[1].trays[0]);
});

test('decodes every tray_now fallback sentinel exactly as before', () => {
  const cases = [
    { trayNow: 255, activeAmsIndex: null, activeTrayIndex: null },
    { trayNow: 254, activeAmsIndex: 255, activeTrayIndex: 0 },
    { trayNow: 83, activeAmsIndex: 83, activeTrayIndex: 0 },
    { trayNow: 6, activeAmsIndex: 1, activeTrayIndex: 2 },
  ];

  for (const expected of cases) {
    const next = applyPrinterTelemetry(createPrinter(), {
      ams: { ams: [], tray_now: expected.trayNow },
    }, { now: NOW });
    assert.equal(next.ams.activeAmsIndex, expected.activeAmsIndex);
    assert.equal(next.ams.activeTrayIndex, expected.activeTrayIndex);
  }
});

test('status pushes reject malformed metrics without replacing the last credible readings', () => {
  const report = (previous, print, now) => applyPrinterTelemetry(previous, { print: { command: 'push_status', ...print } }, { now });
  const initial = { connectionState: 'online', status: 'printing', jobStatus: 'printing', jobStatusSource: 'cloud', progress: null };
  const measured = report(initial, { mc_percent: '37', mc_remaining_time: 24 }, NOW);
  assert.equal(measured.jobStatusSource, 'cloud');
  assert.equal(measured.progress, 37);
  assert.equal(measured.remainingMinutesRaw, 24);

  for (const value of [-1, 101, ' ', '', true, false, [], {}, null, undefined, 'NaN', Infinity]) {
    const next = report(measured, {
      mc_percent: value, mc_remaining_time: value === 101 ? -1 : value, bed_temper: 64,
    }, NOW + 1000);
    assert.equal(next.progress, 37, String(value));
    assert.equal(next.progressObservedAt, NOW, String(value));
    assert.equal(next.remainingMinutesRaw, 24, String(value));
    assert.equal(next.remainingObservedAt, NOW, String(value));
    assert.equal(next.temperature.bed, 64);
  }

  const zero = report(measured, { mc_percent: ' 0 ', mc_remaining_time: false, remaining_time: 0 }, NOW + 2000);
  assert.equal(zero.progress, 0);
  assert.equal(zero.progressObservedAt, NOW + 2000);
  assert.equal(zero.remainingMinutesRaw, 0);
  assert.equal(zero.remainingObservedAt, NOW + 2000);
  assert.equal(zero.jobStatusSource, 'cloud');
});

test('an invalid measurement-only packet cannot restore an offline connection', () => {
  const offline = createPrinter({ connectionState: 'offline', jobStatusSource: null });
  for (const print of [
    { mc_percent: -1 }, { mc_percent: 101 }, { mc_percent: ' ' }, { mc_percent: true },
    { mc_remaining_time: false }, { remaining_time: -1 },
  ]) {
    assert.equal(applyPrinterTelemetry(offline, { print }, { now: NOW }), offline);
  }
});

test('the first explicit task cannot inherit measures received before any task was known', () => {
  const beforeTask = applyPrinterTelemetry({ connectionState: 'connecting', status: 'connecting', progress: null }, {
    print: { mc_percent: 32, mc_remaining_time: 9 },
  }, { now: NOW });
  assert.equal(beforeTask.progress, 32);
  const task = applyPrinterTelemetry(beforeTask, { print: { gcode_state: 'RUNNING' } }, { now: NOW + 1000 });
  assert.equal(task.jobStatusSource, 'mqtt');
  assert.equal(task.progress, null);
  assert.equal(task.remainingMinutesRaw, undefined);
});

test('a new task cannot reuse measurements from a previous task or subscription', () => {
  const report = (previous, print) => applyPrinterTelemetry(previous, { print }, { now: NOW });
  const measured = report(createPrinter({ connectionState: 'online' }), {
    gcode_state: 'RUNNING', gcode_file: 'part.3mf', mc_percent: 37, mc_remaining_time: 24,
  });
  const changedFile = report(measured, { gcode_state: 'RUNNING', gcode_file: 'other.3mf', bed_temper: 64 });
  assert.equal(changedFile.progress, null);
  assert.equal(changedFile.progressObservedAt, null);
  assert.equal(changedFile.remainingObservedAt, null);

  const offline = applyMqttDisconnectedState(measured);
  assert.equal(offline.progress, 37);
  assert.equal(offline.progressObservedAt, null);
  assert.equal(offline.remainingObservedAt, null);
  const warmed = report(applyMqttConnectedState(offline), { bed_temper: 64 });
  const unattributed = report(warmed, { mc_percent: 80, mc_remaining_time: 10 });
  assert.equal(unattributed.jobStatusSource, null);
  assert.equal(unattributed.progress, 37);
  assert.equal(unattributed.progressObservedAt, null);
  assert.equal(unattributed.remainingObservedAt, null);

  const resumed = report(unattributed, { gcode_state: 'RUNNING' });
  assert.equal(resumed.jobStatusSource, 'mqtt');
  assert.equal(resumed.progress, null);
  assert.equal(resumed.progressObservedAt, null);
  assert.equal(resumed.remainingObservedAt, null);
});

function rawReport(previous, print, now = NOW) {
  return applyPrinterTelemetry(previous, { print: { command: 'push_status', ...print } }, { now });
}

function wireUpdate(device) {
  return JSON.parse(JSON.stringify(projectPublicDeviceEvent({ type: 'device.updated', device }))).device;
}

test('only explicit MQTT job reports renew the observation on the job heartbeat', () => {
  const baseline = { connectionState: 'online', jobStatus: 'printing', jobStatusSource: 'cloud' };
  const warm = rawReport(baseline, { bed_temper: 60 }, NOW);
  assert.equal(Object.hasOwn(warm, 'jobStatusObservedAt'), false);
  const running = rawReport(warm, { gcode_state: 'RUNNING', bed_temper: 60 }, NOW + 1);
  assert.equal(running.jobStatusObservedAt, NOW + 1);
  assert.equal(running.progress, undefined);
  assert.equal(rawReport(running, { gcode_state: ' running ', sequence_id: '44' }, NOW + 1000), running);

  const refreshedTemperature = rawReport(running, { gcode_state: 'RUNNING', bed_temper: 61 }, NOW + 14000);
  assert.equal(refreshedTemperature.temperature.bed, 61);
  assert.equal(refreshedTemperature.jobStatusObservedAt, NOW + 1);
  const heartbeat = rawReport(refreshedTemperature, { bed_temper: 61 }, NOW + 29000);
  assert.equal(heartbeat.lastTelemetryAt, NOW + 29000);
  assert.equal(heartbeat.jobStatusObservedAt, NOW + 1);
  assert.equal(rawReport(heartbeat, { bed_temper: 61 }, NOW + 29001), heartbeat);

  for (const payload of [
    { print: { command: 'pause', result: 'SUCCESS', gcode_state: 'RUNNING' } },
    { print: { result: 'SUCCESS', gcode_state: 'RUNNING' } },
    { print: { command: 'push_status', result: 'SUCCESS' } },
  ]) {
    assert.equal(applyPrinterTelemetry(heartbeat, payload, { now: NOW + 29001 }), heartbeat);
  }
  const unknown = rawReport(heartbeat, { gcode_state: 'UNKNOWN', nozzle_temper: 200 }, NOW + 29001);
  assert.equal(unknown.jobStatusObservedAt, NOW + 1);
  const confirmed = rawReport(unknown, { gcode_state: 'RUNNING', sequence_id: '44' }, NOW + 29002);
  assert.equal(confirmed.jobStatusObservedAt, NOW + 29002);
  assert.equal(rawReport(confirmed, { gcode_state: 'RUNNING', sequence_id: '45' }, NOW + 29003), confirmed);
});

test('clock rollback keeps MQTT job and metric updates while revoking the previous observation', () => {
  const running = rawReport({ connectionState: 'online' }, {
    gcode_state: 'RUNNING', task_id: 'task', mc_percent: 31, mc_remaining_time: 5,
  });
  const warmed = rawReport(running, { bed_temper: 60 }, NOW + 2000);
  const paused = rawReport(warmed, {
    gcode_state: 'PAUSE', bed_temper: 62, mc_percent: 32, mc_remaining_time: 4,
  }, NOW - 1000);
  assert.equal(paused.jobStatus, 'paused');
  assert.equal(paused.lastTelemetryAt, NOW - 1000);
  assert.equal(paused.temperature.bed, 62);
  assert.equal(paused.progress, 32);
  assert.equal(paused.progressObservedAt, NOW - 1000);
  assert.equal(paused.remainingMinutesRaw, 4);
  assert.equal(paused.remainingObservedAt, NOW - 1000);
  assert.equal(paused.jobStatusObservedAt, null);

  const finished = rawReport(warmed, { gcode_state: 'FINISH', mc_percent: 100 }, NOW - 2000);
  assert.equal(finished.jobStatus, 'finished');
  assert.equal(finished.progress, 100);
  assert.equal(finished.jobStatusObservedAt, null);
  const restarted = rawReport(warmed, { gcode_state: 'RUNNING', task_id: 'next-task' }, NOW - 2000);
  assert.notEqual(restarted.jobGeneration, warmed.jobGeneration);
  assert.equal(restarted.progress, null);
  assert.equal(restarted.jobStatusObservedAt, null);

  const colder = rawReport(warmed, { bed_temper: 54 }, NOW - 2000);
  assert.equal(colder.temperature.bed, 54);
  assert.equal(colder.jobStatusObservedAt, null);
  const caughtUp = rawReport(colder, { bed_temper: 55 }, NOW + 3000);
  assert.equal(caughtUp.jobStatusObservedAt, null);
  const resumed = rawReport(paused, { gcode_state: 'RUNNING' }, NOW - 500);
  assert.equal(resumed.jobStatusObservedAt, NOW - 500);
  assert.equal(resumed.progressObservedAt, NOW - 1000);
  assert.equal(resumed.remainingObservedAt, NOW - 1000);
  assert.equal(refreshPrinterRemainingTime(resumed, NOW + 120000).jobStatusObservedAt, NOW - 500);
});

test('the first MQTT report establishes a generation for a cloud-known print', () => {
  const cloud = {
    dev_id: 'A2L02', connectionState: 'online', jobStatus: 'printing', status: 'printing', jobStatusSource: 'cloud',
  };
  const report = { gcode_state: 'RUNNING' };
  const first = rawReport(cloud, report);
  const second = rawReport(first, report, NOW + 16000);
  assert.ok(Number.isSafeInteger(first.jobGeneration) && first.jobGeneration > 0);
  assert.equal(first.jobStatusObservedAt, NOW);
  assert.equal(second.jobGeneration, first.jobGeneration);
  assert.equal(second.jobStatusObservedAt, NOW + 16000);
  assert.equal(second.progress, undefined);
  assert.equal(rawReport(first, report, NOW + 1000), first);
  const baseline = getPrinterPresentation(cloud, NOW).motion;
  const confirmed = getPrinterPresentation(wireUpdate(first), NOW).motion;
  const repeated = getPrinterPresentation(wireUpdate(second), NOW + 16000).motion;
  assert.equal(getPrinterActivityChange(baseline, confirmed), null);
  assert.deepEqual(getPrinterActivityChange(confirmed, repeated), { type: 'trace' });

  const measured = rawReport(cloud, { mc_percent: 32, mc_remaining_time: 9 }, NOW - 1000);
  for (const generation of [undefined, null, 0, '3', 3]) {
    const withMetrics = rawReport({ ...measured, jobGeneration: generation }, report);
    assert.equal(withMetrics.jobGeneration, generation === 3 ? generation : 1);
    assert.equal(withMetrics.progress, 32);
    assert.equal(withMetrics.progressObservedAt, NOW - 1000);
    assert.equal(withMetrics.remainingMinutesRaw, 9);
    assert.equal(withMetrics.remainingObservedAt, NOW - 1000);
  }
});

test('task boundaries and reconnects revoke observations until a new MQTT status arrives', () => {
  const running = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
    gcode_state: 'RUNNING', task_id: 'first-task',
  });
  const changed = rawReport(running, { task_id: 'second-task' }, NOW + 1);
  assert.equal(changed.jobStatusObservedAt, null);
  const newJob = rawReport(changed, { gcode_state: 'RUNNING' }, NOW + 2);
  assert.equal(newJob.jobStatusObservedAt, NOW + 2);
  const nextJob = rawReport(newJob, { gcode_state: 'RUNNING', task_id: 'third-task' }, NOW + 3);
  assert.equal(nextJob.jobStatusObservedAt, NOW + 3);
  const retired = applyMqttDisconnectedState(nextJob);
  const online = applyMqttConnectedState(retired);
  const warmed = rawReport(online, { bed_temper: 60 }, NOW + 4);
  for (const state of [retired, online, warmed]) assert.equal(state.jobStatusObservedAt, null);
  const confirmed = rawReport(warmed, { gcode_state: 'RUNNING' }, NOW + 5);
  assert.equal(confirmed.jobStatusObservedAt, NOW + 5);
  const finished = rawReport(confirmed, { gcode_state: 'FINISH' }, NOW + 6);
  assert.equal(finished.jobStatusObservedAt, null);
});

test('a NAS checkpoint preserves job evidence across partial updates and clears it on explicit revocation', () => {
  const running = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
    gcode_state: 'RUNNING', task_id: 'private-task', sequence_id: 'private-sequence',
  });
  const first = wireUpdate(running);
  assert.equal(first.jobStatusObservedAt, NOW);
  assert.doesNotMatch(JSON.stringify(first), /private-task|private-sequence|gcode_state|task_id|sequence_id/);

  const withProgress = mergeRuntimeDevice([first], { dev_id: 'FIXTURE', progress: null });
  const [withTemperature] = mergeRuntimeDevice(withProgress, { dev_id: 'FIXTURE', temperature: { bed: 60 } });
  assert.equal(withTemperature.jobStatusObservedAt, NOW);

  const changed = rawReport(running, { task_id: 'next-task' }, NOW + 1);
  const wire = wireUpdate(changed);
  assert.equal(wire.jobStatusObservedAt, null);
  const [merged] = mergeRuntimeDevice([withTemperature], wire);
  assert.equal(merged.jobStatusObservedAt, null);
  assert.equal(merged.jobStatus, 'printing');

  const repeat = rawReport(changed, { task_id: 'next-task' }, NOW + 2);
  assert.equal(repeat, changed);
  const [updated] = mergeRuntimeDevice([merged], wireUpdate(repeat));
  const [warmed] = mergeRuntimeDevice([updated], { dev_id: 'FIXTURE', temperature: { bed: 61 } });
  assert.equal(warmed.jobStatusObservedAt, null);
  const clearedMotion = getPrinterPresentation(merged, NOW + 1).motion;
  assert.equal(getPrinterActivityChange(clearedMotion, getPrinterPresentation(warmed, NOW + 2).motion), null);
});

test('same-file task changes publish a new generation with the first higher progress reading', () => {
  const report = { gcode_state: 'RUNNING', gcode_file: 'repeat.3mf' };
  const running = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
    ...report, task_id: 'fixture-task-a', mc_percent: 7,
  });
  const prior = wireUpdate(running);
  const packet = { ...report, task_id: 'fixture-task-b', mc_percent: 8 };
  const replacement = rawReport(running, packet, NOW + 1000);
  const current = wireUpdate(replacement);
  const [merged] = mergeRuntimeDevice([prior], current);
  assert.equal(prior.progress, 7);
  assert.equal(merged.progress, 8);
  assert.equal(merged.filename, prior.filename);
  assert.equal(merged.layer || '', '');
  assert.ok(Number.isSafeInteger(prior.jobGeneration) && prior.jobGeneration > 0);
  assert.ok(Number.isSafeInteger(merged.jobGeneration) && merged.jobGeneration > 0);
  assert.notEqual(merged.jobGeneration, prior.jobGeneration);
  assert.doesNotMatch(JSON.stringify([prior, current]), /fixture-task-|mqttTaskId|task_id/);

  const oldMotion = getPrinterPresentation(prior, NOW).motion;
  const newMotion = getPrinterPresentation(merged, NOW + 1000).motion;
  assert.equal(getPrinterActivityChange(oldMotion, newMotion), null);
  assert.equal(rawReport(replacement, packet, NOW + 2000), replacement);
  const heartbeat = rawReport(replacement, packet, NOW + 16000);
  assert.equal(wireUpdate(heartbeat).jobGeneration, merged.jobGeneration);

  const [refreshed] = reconcilePrinterInventory([heartbeat], [{
    dev_id: 'FIXTURE', name: 'Renamed', printStatus: 'RUNNING', jobGeneration: prior.jobGeneration,
  }]);
  assert.equal(refreshed.jobGeneration, merged.jobGeneration);
  const advanced = rawReport(refreshed, { ...packet, mc_percent: 9 }, NOW + 17000);
  const progressUpdate = wireUpdate(advanced);
  assert.equal(progressUpdate.jobGeneration, merged.jobGeneration);
  assert.deepEqual(getPrinterActivityChange(newMotion, getPrinterPresentation(progressUpdate, NOW + 17000).motion), {
    type: 'advance', from: 8,
  });
  const finished = rawReport(advanced, { ...packet, gcode_state: 'FINISH', mc_percent: 100 }, NOW + 18000);
  assert.equal(wireUpdate(finished).jobGeneration, merged.jobGeneration);
});

test('same-name layer restart clears old ETA before applying the new job readings', () => {
  const filename = 'repeat.3mf';
  const running = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
    gcode_state: 'RUNNING', gcode_file: filename, mc_percent: 78, layer_num: 78, total_layer_num: 100,
    mc_remaining_time: 20,
  });
  const first = wireUpdate(running);
  assert.equal(getPrinterPresentation(first, NOW).estimate.minutes, 20);

  const early = rawReport(running, {
    gcode_state: 'RUNNING', gcode_file: filename, mc_percent: 0, layer_num: 1, total_layer_num: 100,
  }, NOW + 1000);
  const delta = wireUpdate(early);
  assert.equal(delta.progress, 0);
  assert.equal(delta.progressObservedAt, NOW + 1000);
  assert.equal(delta.layer, '1/100');
  assert.equal(delta.remainingObservedAt, null);
  assert.equal(Object.hasOwn(delta, 'remainingMinutesRaw'), false);
  const [merged] = mergeRuntimeDevice([first], delta);
  const display = getPrinterPresentation(merged, NOW + 1000);
  assert.equal(display.progress, 0);
  assert.equal(display.estimate, null);

  const layerOnly = wireUpdate(rawReport(running, { layer_num: 1 }, NOW + 2000));
  assert.equal(layerOnly.progress, null);
  assert.equal(layerOnly.jobStatusObservedAt, null);
  assert.equal(layerOnly.progressObservedAt, null);
  assert.equal(layerOnly.remainingObservedAt, null);
  const layerDisplay = getPrinterPresentation(layerOnly, NOW + 2000);
  assert.equal(layerDisplay.progress, null);
  assert.equal(layerDisplay.estimate, null);
});

test('task identity changes reset measurements and missing or sentinel IDs preserve continuity', () => {
  for (const field of ['task_id', 'subtask_id']) {
    const established = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
      gcode_state: 'RUNNING', gcode_file: 'repeat.3mf', [field]: '17',
      mc_percent: 78, layer_num: 78, total_layer_num: 100, mc_remaining_time: 20,
    });
    let current = established;
    for (const [index, rawId] of [undefined, null, false, '', '0', 0, -1, '-1', 'unknown', '00000000-0000-0000-0000-000000000000', 17].entries()) {
      current = rawReport(current, { [field]: rawId, bed_temper: 58, layer_num: 79 }, NOW + (index + 1) * 1000);
      const kept = getPrinterPresentation(wireUpdate(current), NOW + (index + 1) * 1000);
      assert.equal(kept.progress, 78);
      assert.equal(kept.estimate.minutes, 20);
    }

    const identified = wireUpdate(rawReport(current, { [field]: '18' }, NOW + 14000));
    assert.equal(identified.progressObservedAt, null);
    assert.equal(identified.remainingObservedAt, null);
    assert.equal(Object.hasOwn(identified, 'mqttTaskId'), false);
    assert.equal(Object.hasOwn(identified, 'mqttSubtaskId'), false);
    const display = getPrinterPresentation(identified, NOW + 14000);
    assert.equal(display.progress, null);
    assert.equal(display.estimate, null);
  }
});

test('temperature, a repeated layer, and pause-resume leave same-task measurements intact', () => {
  const running = rawReport({ dev_id: 'FIXTURE', connectionState: 'online' }, {
    gcode_state: 'RUNNING', mc_percent: 78, layer_num: 78, total_layer_num: 100, mc_remaining_time: 20,
  });
  const warmed = rawReport(running, { nozzle_temper: 214 }, NOW + 1000);
  const repeated = rawReport(warmed, { layer_num: 78, total_layer_num: 100 }, NOW + 2000);
  const paused = rawReport(repeated, { gcode_state: 'PAUSE' }, NOW + 3000);
  const resumed = rawReport(paused, { gcode_state: 'RUNNING', layer_num: 1 }, NOW + 4000);
  const device = wireUpdate(resumed);
  assert.equal(device.progressObservedAt, NOW);
  assert.equal(device.remainingObservedAt, NOW);
  const display = getPrinterPresentation(device, NOW + 4000);
  assert.equal(display.progress, 78);
  assert.equal(display.estimate.minutes, 20);
});

test('legacy measurements matching the cloud fallback stay revoked after a bare MQTT RUNNING report', () => {
  const legacy = {
    dev_id: 'FIXTURE', connectionState: 'online', jobStatus: 'printing', status: 'printing', print_status: 'RUNNING',
    progress: 78, layer: '78/100', filename: 'repeat.3mf', remainingMinutesRaw: 20,
    remainingUpdatedAt: NOW, remainingStatus: 'printing', lastTelemetryAt: NOW,
  };
  const offline = applyMqttDisconnectedState(legacy);
  const reconnected = applyMqttConnectedState(offline);
  const warmed = rawReport(reconnected, { nozzle_temper: 217 }, NOW + 1000);
  const bare = wireUpdate(rawReport(warmed, { gcode_state: 'RUNNING' }, NOW + 2000));
  assert.equal(bare.connectionState, 'online');
  assert.equal(bare.jobStatusSource, 'mqtt');
  const display = getPrinterPresentation(bare, NOW + 2000);
  assert.equal(display.job, 'printing');
  assert.equal(display.progress, null);
  assert.equal(display.estimate, null);
  for (const state of [offline, reconnected, warmed, bare]) {
    assert.equal(state.progressObservedAt, null);
    assert.equal(state.remainingObservedAt, null);
  }
});

test('malformed numeric telemetry never introduces NaN into public state', () => {
  const next = applyPrinterTelemetry(createPrinter(), {
    mc_percent: 'not-progress',
    mc_remaining_time: 'not-time',
    layer_num: 'not-layer',
    total_layer_num: 'not-total',
    nozzle_temper: 'not-nozzle',
    bed_temper: {},
    chamber_temper: undefined,
    cooling_fan_speed: 'not-fan',
    spd_lvl: 'not-speed',
    ams: {
      tray_now: 'not-tray',
      ams: [{
        id: 'not-unit',
        humidity: 'not-humidity',
        humidity_raw: {},
        temp: 'not-temp',
        tray: [{
          id: 'not-id',
          remain: 'not-remain',
          tray_weight: 'not-weight',
        }],
      }],
    },
  }, { now: NOW });

  assert.equal(next.progress, 10);
  assert.equal(next.temperature.nozzle, 200);
  assert.equal(next.temperature.bed, 60);
  assert.equal(next.fan, 30);
  assert.equal(next.layer, '?/?');
  assert.equal(next.ams.units[0].index, null);
  assert.equal(next.ams.units[0].trays[0].id, null);
  assert.equal(next.ams.units[0].trays[0].remain, null);
  assert.equal(next.ams.units[0].trays[0].trayWeight, null);
  assertNoNaN(next);
});
