import test from 'node:test';
import assert from 'node:assert/strict';

import * as presentation from './printerPresentation.js';
import { applyPrinterTelemetry } from './printerTelemetry.js';
import { applyMqttReconnectingState } from './mqttConnectionState.js';
import { normalizeCloudPrinter } from './printerSync.js';
import { projectPublicDevice } from '../../server/public-device.js';

const now = Date.UTC(2026, 10, 19, 8, 0);
const report = {
  dev_id: 'QA_H2D',
  name: 'H2D',
  connectionState: 'online',
  connectionMode: 'local',
  jobStatus: 'printing',
  jobStatusSource: 'mqtt',
  lastTelemetryAt: now,
  progress: '7',
  remainingMinutesRaw: '403',
  remainingUpdatedAt: now,
  remainingStatus: 'printing',
  filename: 'part.3mf',
  layer: '10/200',
};
const view = (overrides = {}, at = now) => presentation.getPrinterPresentation({ ...report, ...overrides }, at);
const motion = (previous, current) => presentation.getPrinterActivityChange(previous?.motion, current.motion);

test('retired MQTT jobs stay archival even after a handshake and a fresh temperature report', () => {
  const retired = view({ jobStatusSource: null, lastJobStatus: 'printing', temperature: { bed: 61 } });
  assert.equal(retired.connectionLabel, '在线');
  assert.equal(retired.job, '');
  assert.equal(retired.jobLabel, '上次状态：打印中');
  assert.equal(retired.progress, null);
  assert.equal(retired.archivedProgress, 7);
  assert.equal(retired.estimate, null);
  assert.equal(view({ jobStatus: '', lastJobStatus: 'printing' }).job, '');
  assert.equal(view({ jobStatus: '', filename: 'old.3mf', temperature: { bed: 62 } }).job, '');
});

test('a current cloud job can run while MQTT connects, with no invented measurement', () => {
  const cloud = view({ jobStatusSource: 'cloud', connectionState: 'connecting', cloudOnline: true, ip: null });
  assert.equal(cloud.connectionLabel, '连接中');
  assert.equal(cloud.job, 'printing');
  assert.equal(cloud.jobLabel, '云端状态：打印中');
  assert.equal(cloud.progress, null);
  assert.equal(cloud.estimate, null);
  assert.equal(view({ jobStatusSource: 'cloud', connectionState: 'offline', cloudOnline: false }).job, '');
});

test('retains zero as a reading and discards missing, boolean and out-of-range percentages', () => {
  for (const progress of [0, '0']) assert.equal(view({ progress }).progress, 0);
  for (const progress of [null, undefined, '', ' ', false, true, [], Infinity, -1, 101]) {
    assert.equal(view({ progress }).progress, null);
  }
  assert.equal(view({ progress: 0, jobStatusSource: undefined, lastTelemetryAt: undefined }).progress, null);
});

test('selects the earliest fresh numeric ETA, using elapsed time and counting unknown estimates', () => {
  const printers = [
    view(),
    view({ dev_id: 'QA_SHORT', name: 'Short', remainingMinutesRaw: 6, remainingUpdatedAt: now - 4 * 60000 }),
    view({ dev_id: 'QA_STALE', remainingUpdatedAt: now - 11 * 60000 }),
    view({ dev_id: 'QA_NO_ETA', remainingMinutesRaw: ' ' }),
    view({ dev_id: 'QA_OFF', connectionState: 'reconnecting', remainingMinutesRaw: 1 }),
    view({ dev_id: 'QA_RETIRED', jobStatusSource: null, remainingMinutesRaw: 1 }),
    view({ dev_id: 'QA_PAUSE', jobStatus: 'paused', remainingMinutesRaw: 1 }),
  ];
  const { earliest, missingEstimates, ...counts } = presentation.summarizePrinterPresentation(printers);
  assert.equal(earliest.name, 'Short');
  assert.equal(earliest.estimate.minutes, 2);
  assert.equal(missingEstimates, 2);
  assert.deepEqual(counts, { total: 7, online: 6, printing: 4, reconnecting: 1, attention: 2 });
  assert.equal(printers.filter((item) => item.needsAttention).length, counts.attention);
  assert.equal(view().estimate.minutes, 403);
  assert.equal(view({ remainingUpdatedAt: now + 120000 }).estimate, null);
  assert.equal(view({ remainingUpdatedAt: now + 10000 }).estimate, null);
  assert.equal(view({ remainingUpdatedAt: now - 2 * 60000, remainingMinutesRaw: 1 }).estimate, null);
  assert.equal(view({ remainingStatus: 'paused' }).estimate, null);
  assert.equal(view({ remainingMinutesRaw: 0 }).estimate.minutes, 0);
});

test('reports device telemetry age independently from job provenance and rejects distant future clocks', () => {
  const old = view({ connectionState: 'offline', lastTelemetryAt: now - 26 * 60000 });
  assert.equal(old.connectionLabel, '连接中断');
  assert.equal(old.lastReport.age, '26 分钟前');
  assert.equal(old.jobLabel, '上次状态：打印中');
  assert.equal(view({ lastTelemetryAt: now + 60001 }).lastReport.age, '设备上报时间待校准');
  assert.equal(view({ lastTelemetryAt: now - 5000 }).lastReport.age, '5 秒前');
  assert.equal(view({ lastTelemetryAt: ' ' }).lastReport, null);
});

test('animates fresh forward changes and completed transitions for the same device and source', () => {
  const seven = view();
  const eight = view({ progress: 8, lastTelemetryAt: now + 1000 }, now + 1000);
  assert.equal(motion(undefined, seven), null);
  assert.equal(motion(seven, eight)?.type, 'advance');
  assert.equal(motion(seven, view({ name: 'Renamed', progress: 8, lastTelemetryAt: now + 1000 }))?.type, 'advance');
  assert.equal(motion(seven, view({ temperature: { bed: 61 }, lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(seven, view({ dev_id: 'QA_OTHER', progress: 8, lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(seven, view({ connectionMode: 'cloud', progress: 8, lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(seven, view({ filename: 'new.3mf', progress: 8, lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(seven, view({ layer: '1/200', progress: 8, lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(seven, view({ progress: 8, lastTelemetryAt: now - 1000 })), null);
  assert.equal(motion(seven, view({ progress: 8 })), null);
  assert.equal(motion(seven, view({ progress: 8, connectionState: 'offline', lastTelemetryAt: now + 1000 })), null);
  assert.equal(motion(view({ connectionState: 'reconnecting' }), eight), null);
  assert.equal(motion(view({ jobStatusSource: null }), eight), null);
  assert.equal(motion(view({ progress: null }), eight), null);
  assert.equal(motion(view({ jobStatus: 'preparing' }), eight), null);
  const complete = view({ jobStatus: 'finished', layer: '0/200', progress: 100, lastTelemetryAt: now + 2000 }, now + 2000);
  assert.equal(motion(eight, complete)?.type, 'complete');
  assert.equal(motion(complete, complete), null);
  assert.equal(motion(complete, view({ progress: 9, lastTelemetryAt: now + 3000 }, now + 3000)), null);
});

test('cloud-confirmed job gains real MQTT metrics through the existing telemetry adapter', () => {
  const inventory = normalizeCloudPrinter({
    dev_id: report.dev_id, printStatus: 'RUNNING', cloudOnline: true, connectionMode: 'cloud',
    connectionState: 'connecting', progress: 22, remainingMinutesRaw: 6, remainingUpdatedAt: now,
  });
  const push = (printer, print, timestamp) => applyPrinterTelemetry(printer, { print }, { now: timestamp });
  const present = (printer) => {
    const desktop = presentation.getPrinterPresentation(printer, now + 10_000);
    const nas = presentation.getPrinterPresentation(projectPublicDevice(printer), now + 10_000);
    assert.deepEqual([nas.job, nas.progress, nas.estimate], [desktop.job, desktop.progress, desktop.estimate]);
    assert.equal(nas.motion.progressTimestamp, desktop.motion.progressTimestamp);
    return desktop;
  };
  const warm = push(inventory, { bed_temper: 60 }, now + 1000);
  assert.equal(present(warm).progress, null);
  assert.equal(present(warm).estimate, null);
  const measured = push(warm, { mc_percent: '7', mc_remaining_time: 403 }, now + 2000);
  assert.equal(present(measured).jobLabel, '云端状态：打印中');
  assert.equal(present(measured).progress, 7);
  assert.equal(present(measured).estimate.minutes, 403);
  const tempOnly = push(measured, { bed_temper: 62 }, now + 3000);
  assert.equal(motion(present(measured), present(tempOnly)), null);
  const next = push(tempOnly, { mc_percent: 8 }, now + 4000);
  assert.equal(motion(present(tempOnly), present(next))?.type, 'advance');
  const contradictoryObservation = { ...next, progress: 9, lastTelemetryAt: now + 5000 };
  assert.equal(motion(present(next), present(contradictoryObservation)), null);
  const restarted = applyMqttReconnectingState(next);
  const warmAgain = push(restarted, { bed_temper: 65 }, now + 6000);
  assert.equal(present(warmAgain).progress, null);
  assert.equal(present(warmAgain).estimate, null);
  const backfilled = push(warmAgain, { mc_percent: '0' }, now + 7000);
  assert.equal(motion(present(warmAgain), present(backfilled)), null);
  assert.equal(present(backfilled).progress, 0);
  const recovered = push(backfilled, { mc_percent: 1, mc_remaining_time: 402 }, now + 8000);
  assert.equal(present(recovered).estimate.minutes, 402);
  assert.equal(motion(present(backfilled), present(recovered))?.type, 'advance');
});

test('an explicit revocation takes precedence over cached numeric fields even for MQTT jobs', () => {
  const archived = view({ progressObservedAt: null, remainingObservedAt: null });
  assert.equal(archived.job, 'printing');
  assert.equal(archived.progress, null);
  assert.equal(archived.estimate, null);
  assert.equal(view({ progressObservedAt: now + 120000, remainingObservedAt: now + 120000 }).progress, null);
  assert.equal(view({ progressObservedAt: now, remainingObservedAt: now, remainingUpdatedAt: undefined }).estimate.minutes, 403);
});
test('a changed MQTT task identity rebases motion even with the same filename and no layer update', () => {
  const read = (device) => presentation.getPrinterPresentation(device, now + 3000);
  for (const identityField of ['task_id', 'subtask_id']) {
    const push = (device, id, progress, at) => applyPrinterTelemetry(device, {
      print: { gcode_state: 'RUNNING', gcode_file: 'part.3mf', [identityField]: id, mc_percent: progress },
    }, { now: at });
    const seven = push({ dev_id: report.dev_id, connectionMode: 'local' }, '101', 7, now);
    const nextTask = push(seven, '102', 8, now + 1000);
    const sameTask = push(nextTask, '102', 9, now + 2000);

    for (const project of [(device) => device, projectPublicDevice]) {
      const previous = read(project(seven));
      const next = read(project(nextTask));
      const advance = read(project(sameTask));
      assert.equal(previous.taskName, next.taskName);
      assert.ok(Number.isSafeInteger(previous.motion.jobGeneration));
      assert.notEqual(previous.motion.jobGeneration, next.motion.jobGeneration);
      assert.equal(next.motion.jobGeneration, advance.motion.jobGeneration);
      assert.equal(presentation.continuesPrinterActivity(previous.motion, next.motion), false);
      assert.equal(previous.progress, 7);
      assert.equal(next.progress, 8);
      assert.equal(motion(previous, next), null, identityField);
      assert.deepEqual(motion(next, advance), { type: 'advance', from: 8 });
    }

    const publicDevice = projectPublicDevice(nextTask);
    assert.equal(Object.hasOwn(publicDevice, 'mqttTaskId'), false);
    assert.equal(Object.hasOwn(publicDevice, 'mqttSubtaskId'), false);
  }
});

test('pending toolpath requires newly observed MQTT job status for the same running task', () => {
  const pending = (overrides = {}) => view({
    progress: null, jobGeneration: 1, jobStatusObservedAt: now, ...overrides,
  }, now + 10_000);
  const previous = pending();
  const timestamp = now + 1000;
  const next = pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: timestamp });
  assert.equal(next.motion.jobStatusTimestamp, timestamp);
  assert.deepEqual(motion(previous, next), { type: 'trace' });
  const idle = pending({ jobStatus: 'idle', jobGeneration: undefined, jobStatusObservedAt: undefined });
  assert.deepEqual(motion(idle, next), { type: 'trace' });
  assert.equal(motion(next, next), null);
  assert.equal(motion(next, pending({ lastTelemetryAt: now + 2000, jobStatusObservedAt: timestamp })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: undefined })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: timestamp + 1 })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: String(timestamp) })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: now - 1, jobStatusObservedAt: now - 1 })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: timestamp, jobGeneration: 2 })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: timestamp, progress: 0 })), null);
  assert.equal(motion(previous, pending({ lastTelemetryAt: timestamp, jobStatusObservedAt: timestamp, jobStatusSource: 'cloud' })), null);
  assert.equal(motion(pending({ connectionState: 'reconnecting' }), next), null);
  assert.equal(motion(pending({ jobStatusSource: null }), next), null);
  assert.equal(motion(pending({ connectionMode: 'cloud' }), next), null);
  assert.equal(motion(undefined, next), null);
});

test('a newer transport receipt cannot lower the observed job-status timestamp or replay it', () => {
  const waiting = (receipt, observation, changes = {}) => view({
    progress: null, jobGeneration: 1, lastTelemetryAt: receipt,
    jobStatusObservedAt: observation, ...changes,
  }, now + 10_000);
  const first = waiting(now, now);
  const verified = waiting(now + 1000, now + 1000);
  const stale = waiting(now + 1500, now);
  const replay = waiting(now + 2000, now + 1000);
  const fresh = waiting(now + 3000, now + 3000);

  assert.deepEqual(motion(first, verified), { type: 'trace' });
  assert.equal(presentation.isOldPrinterActivity(verified.motion, stale.motion), true);
  assert.equal(motion(verified, stale), null);
  assert.equal(presentation.isOldPrinterActivity(verified.motion, replay.motion), false);
  assert.equal(motion(verified, replay), null);
  assert.deepEqual(motion(replay, fresh), { type: 'trace' });
  assert.equal(presentation.isOldPrinterActivity(verified.motion, waiting(now + 1500, now, { jobGeneration: 2 }).motion), false);
  assert.equal(presentation.isOldPrinterActivity(verified.motion, waiting(now + 1500, now, { connectionMode: 'cloud' }).motion), false);
});

test('desktop and NAS trace a second verified MQTT observation after a cloud-known pending job', () => {
  const initial = normalizeCloudPrinter({
    dev_id: 'QA_PENDING', printStatus: 'RUNNING', cloudOnline: true, connectionMode: 'cloud', connectionState: 'connecting',
  });
  const push = (device, print, offset) => applyPrinterTelemetry(device, { print }, { now: now + offset });
  const warmed = push(initial, { bed_temper: 50 }, 1000);
  const baseline = push(warmed, { gcode_state: 'RUNNING' }, 2000);
  const temperature = push(baseline, { bed_temper: 54 }, 3000);
  const duplicate = push(temperature, { gcode_state: 'RUNNING' }, 4000);
  const verified = push(duplicate, { gcode_state: 'RUNNING' }, 18000);

  for (const project of [(device) => device, projectPublicDevice]) {
    const present = (device) => presentation.getPrinterPresentation(project(device), now + 20_000);
    const first = present(baseline);
    const second = present(verified);
    assert.equal(first.progress, null);
    assert.equal(second.progress, null);
    assert.ok(Number.isSafeInteger(first.motion.jobGeneration));
    assert.equal(second.motion.jobGeneration, first.motion.jobGeneration);
    assert.equal(motion(present(warmed), first), null);
    assert.equal(motion(first, present(temperature)), null);
    assert.equal(motion(present(temperature), present(duplicate)), null);
    assert.deepEqual(motion(present(duplicate), second), { type: 'trace' });
    assert.equal(motion(second, second), null);
  }
});

test('passage of time cannot replay a job observation that arrived ahead of the browser clock', () => {
  const pending = { ...report, progress: null, jobGeneration: 1 };
  const previous = presentation.getPrinterPresentation(pending, now);
  for (const skew of [1000, 90_000]) {
    const device = { ...pending, lastTelemetryAt: now + skew, jobStatusObservedAt: now + skew };
    const initial = presentation.getPrinterPresentation(device, now);
    const tick = presentation.getPrinterPresentation(device, now + skew + 1000);
    assert.equal(initial.motion.jobStatusTimestamp, null);
    assert.equal(motion(previous, initial), null);
    assert.equal(motion(initial, tick), null);
  }
});
test('a first observed generation rebases motion while legacy snapshots still animate', () => {
  const legacy = view();
  const first = view({ jobGeneration: 1, progress: 8, lastTelemetryAt: now + 1000 });
  assert.equal(motion(legacy, first), null);
  assert.equal(motion(legacy, view({ progress: 8, lastTelemetryAt: now + 1000 }))?.type, 'advance');
  const finished = view({ jobGeneration: 1, jobStatus: 'finished', lastTelemetryAt: now + 2000 });
  assert.equal(motion(first, finished)?.type, 'complete');
  const differentJob = view({ jobGeneration: 2, jobStatus: 'finished', lastTelemetryAt: now + 2000 });
  assert.equal(motion(first, differentJob), null);
});
test('future NAS reports and estimates stay out of the forecast until the browser reaches their time', () => {
  const future = { ...report, dev_id: 'QA_FUTURE', lastTelemetryAt: now + 45_000,
    remainingObservedAt: now + 45_000, remainingMinutesRaw: 1 };
  const timely = presentation.getPrinterPresentation(report, now);
  const skewed = presentation.getPrinterPresentation(projectPublicDevice(future), now);
  assert.equal(skewed.clockUncertain, true);
  assert.equal(skewed.lastReport.age, '设备上报时间待校准');
  assert.equal(skewed.estimate, null);
  assert.equal(presentation.summarizePrinterPresentation([skewed, timely]).earliest.name, timely.name);
  assert.equal(view({ lastTelemetryAt: now + 45_000 }).estimate, null);
  assert.equal(view({ remainingUpdatedAt: now + 45_000 }).clockUncertain, true);
  const comparable = presentation.getPrinterPresentation(future, now + 46_000);
  assert.equal(comparable.clockUncertain, false);
  assert.equal(comparable.lastReport.age, '1 秒前');
  assert.equal(comparable.estimate.minutes, 1);
});

test('duplicate name abbreviations distinguish short serials and matching tails without depending on sort order', () => {
  const data = [
    { dev_id: 'X1', name: '共享设备' },
    { dev_id: 'Y2', name: '共享设备' },
    { dev_id: 'PUBLICSERIALATAIL', name: '共享设备' },
    { dev_id: 'PUBLICSERIALBTAIL', name: '共享设备' },
    { dev_id: 'PUBLICSERIALCU789', name: '共享设备' },
    { dev_id: 'LONELYDEVICEABCD', name: '单独设备' },
  ];
  const identify = (printers) => Object.fromEntries(presentation.presentPrintersForDisplay(printers, now)
    .map(({ printer, activity }) => [printer.dev_id, activity.displayName]));
  const ids = identify(data);
  assert.equal(new Set(Object.values(ids)).size, data.length);
  assert.equal(ids.LONELYDEVICEABCD, '单独设备');
  assert.match(ids.PUBLICSERIALCU789, /…U789$/);
  for (const printer of data.slice(0, -1)) {
    assert.ok(!ids[printer.dev_id].endsWith(printer.dev_id));
    assert.ok(ids[printer.dev_id].startsWith('共享设备 '));
  }
  assert.deepEqual(identify([...data].reverse().map((printer, i) => ({
    ...printer, connectionState: i % 2 ? 'offline' : 'online',
  }))), ids);
});
