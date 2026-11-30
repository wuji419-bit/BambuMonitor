import test from 'node:test';
import assert from 'node:assert/strict';

import { projectPublicDeviceEvent } from '../../server/public-device.js';
import { getPrinterPresentation } from './printerPresentation.js';

import { buildDeviceSyncSnapshot, mergePrinterState, normalizeCloudPrinter } from './printerSync.js';

test('keeps all cloud devices and restores local IP from normalized device-name cache', () => {
  const cloudDevices = [
    { id: 'A1_SERIAL', name: 'A1mini', accessCode: 'a1', online: true, printStatus: 'RUNNING' },
    { id: 'H2D_SERIAL', name: 'H2D', accessCode: 'h2d', online: true, printStatus: 'PAUSE' },
    { id: 'A2L01_SERIAL', name: 'A2L01', accessCode: 'a2-1', online: true, printStatus: 'PREPARE' },
    { id: 'A2L02_SERIAL', name: 'A2L02', accessCode: 'a2-2', online: true, printStatus: 'RUNNING' },
    { id: 'P1SC_SERIAL', name: 'P1SC', accessCode: 'p1', online: true, printStatus: 'RUNNING' },
  ];

  const snapshot = buildDeviceSyncSnapshot({
    cloudDevices,
    scannedPrinters: [],
    cachedIps: {
      a2l01: '192.0.2.201',
    },
  });

  assert.equal(snapshot.initialPrinters.length, 5);

  const a2l01 = snapshot.initialPrinters.find((printer) => printer.name === 'A2L01');
  assert.equal(a2l01.ip, '192.0.2.201');
  assert.equal(a2l01.statusSource, 'cloud');
  assert.equal(a2l01.connectionMode, 'cloud');
  assert.equal(a2l01.status, 'preparing');
  assert.equal(snapshot.cachedIps.A2L01_SERIAL, '192.0.2.201');
  assert.equal(snapshot.cachedIps.a2l01, '192.0.2.201');
});

test('reads the raw and normalized cloud task without assigning progress or a transport task', () => {
  const { initialPrinters } = buildDeviceSyncSnapshot({
    cloudDevices: [
      { dev_id: 'fixture_a', print_status: ' running ', online: false },
      { id: 'B', printStatus: 'PAUSE' },
      { id: 'C', printStatus: 'NOT_PRINTING', online: true },
      { id: 'D', online: true },
      { id: 'E', print_status: 'IDLE' },
      { id: 'F', printStatus: 'SUCCESS' },
      { id: 'G', print_status: 'ACTIVE' },
      { id: 'H', printStatus: '', print_status: 'RUNNING' },
    ],
    cachedIps: { D: '192.0.2.5' },
  });
  const [offline, paused, unknown, lan, idle, finished, active, mixed] = initialPrinters;
  assert.equal(offline.dev_id, 'FIXTURE_A');
  assert.equal(offline.jobStatus, 'printing');
  assert.equal(offline.jobStatusSource, 'cloud');
  assert.equal(offline.connectionState, 'offline');
  assert.equal(paused.jobStatus, 'paused');
  assert.equal(idle.jobStatus, 'idle');
  assert.equal(finished.jobStatus, 'finished');
  assert.equal(mixed.jobStatus, 'printing');
  for (const printer of [unknown, lan, active]) {
    assert.equal(printer.jobStatus, '');
    assert.ok(!printer.jobStatusSource);
  }
  assert.ok(initialPrinters.every((printer) => printer.progress === null));
});

test('legacy idle and zero placeholders remain unknown after only a temperature update', () => {
  const legacy = normalizeCloudPrinter({
    status: 'idle', jobStatus: 'idle', progress: 0, temperature: { bed: 61 }, lastTelemetryAt: 15,
  });
  assert.equal(legacy.jobStatus, '');
  assert.equal(legacy.progress, null);
  assert.equal(legacy.temperature.bed, 61);
  const reported = normalizeCloudPrinter({ jobStatus: 'idle', jobStatusSource: 'mqtt', progress: 0 });
  assert.equal(reported.jobStatus, 'idle');
  assert.equal(reported.progress, 0);
});

test('an explicit archived job survives normalization and public snapshots without lastJobStatus', () => {
  for (const inventory of [{}, { printStatus: 'FINISH' }]) {
    const legacy = { jobStatus: 'printing', jobStatusSource: null, connectionState: 'online', ...inventory };
    const device = normalizeCloudPrinter(legacy);
    const { devices: [projected] } = JSON.parse(JSON.stringify(projectPublicDeviceEvent({
      type: 'devices.snapshot', devices: [device],
    })));
    assert.equal(projected.jobStatus, 'printing');
    assert.equal(projected.jobStatusSource, null);
    const display = getPrinterPresentation(projected);
    assert.equal(display.job, '');
    assert.equal(display.archived, true);
    assert.equal(display.jobLabel, '上次状态：打印中');
  }
});

test('a connection-only renderer update retains the card task until a new job report arrives', () => {
  const card = { dev_id: 'A', print_status: 'RUNNING', jobStatus: 'printing', jobStatusSource: 'cloud', progress: 31 };
  const pending = mergePrinterState(card, {
    dev_id: 'A', status: 'connecting', jobStatus: '', connectionState: 'connecting', connectionMode: 'local', progress: null,
  });
  assert.equal(pending.jobStatus, 'printing');
  assert.equal(pending.status, 'printing');
  assert.equal(pending.progress, 31);
  assert.equal(pending.connectionMode, 'local');
  const newJob = mergePrinterState(pending, { status: 'preparing', jobStatus: 'preparing', jobStatusSource: 'mqtt', progress: null });
  assert.equal(newJob.jobStatus, 'preparing');
  assert.equal(newJob.progress, null);
});

test('the renderer cannot use a prior account as the fallback for a new owner of the same serial', () => {
  const next = mergePrinterState(
    { dev_id: 'A', accountIds: ['old'], jobStatus: 'printing', filename: 'old.3mf', accessCode: 'old-code', progress: 61 },
    { dev_id: 'A', accountIds: ['new'], connectionState: 'connecting', jobStatus: '', progress: null },
  );
  assert.equal(next.jobStatus, '');
  assert.ok(!next.filename && !next.accessCode);
  assert.equal(next.progress, null);
});

test('renderer merges revoke job observations after transport or provenance changes', () => {
  const running = {
    dev_id: 'A', accountIds: ['a', 'b'], connectionState: 'online', connectionMode: 'cloud',
    jobStatus: 'printing', jobStatusSource: 'mqtt', jobGeneration: 1, jobStatusObservedAt: 10,
  };
  const update = (next) => mergePrinterState(running, next);
  assert.equal(update({ temperature: { bed: 62 } }).jobStatusObservedAt, 10);
  assert.equal(update({ accountIds: ['b'] }).jobStatusObservedAt, 10);
  assert.equal(update({ connectionState: 'reconnecting' }).jobStatusObservedAt, null);
  assert.equal(update({ connectionState: 'online', connectionMode: 'local' }).jobStatusObservedAt, null);
  assert.equal(update({ jobStatus: 'printing', jobStatusSource: 'cloud' }).jobStatusObservedAt, null);
  assert.equal(update({ jobGeneration: 2 }).jobStatusObservedAt, null);
  assert.equal(update({ jobGeneration: 2, jobStatusObservedAt: 11 }).jobStatusObservedAt, 11);
  assert.equal(Object.hasOwn(update({ accountIds: ['c'] }), 'jobStatusObservedAt'), false);
});
