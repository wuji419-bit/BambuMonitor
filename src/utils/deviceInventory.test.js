import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getRemovedPrinterIds,
  reconcilePrinterInventory,
} from './deviceInventory.js';

test('adds newly bound devices while preserving live telemetry', () => {
  const current = [{
    dev_id: 'A1_LOCAL_SERIAL',
    cloudId: 'A1_CLOUD_ID',
    name: 'Old A1 name',
    status: 'printing',
    progress: 47,
    temperature: { nozzle: 220, bed: 60 },
    ip: '192.168.1.10',
  }];
  const synced = [
    {
      dev_id: 'A1_LOCAL_SERIAL',
      cloudId: 'A1_CLOUD_ID',
      name: 'A1 mini',
      status: 'connecting',
      progress: 0,
      temperature: { nozzle: 0, bed: 0 },
      ip: '192.168.1.11',
    },
    {
      dev_id: 'P1_SERIAL',
      cloudId: 'P1_CLOUD_ID',
      name: 'P1S',
      status: 'connecting',
      progress: 0,
    },
  ];

  const next = reconcilePrinterInventory(current, synced);

  assert.equal(next.length, 2);
  assert.deepEqual(next[0], {
    ...current[0],
    jobStatus: 'printing',
    name: 'A1 mini',
    ip: '192.168.1.11',
  });
  assert.equal(next[1].name, 'P1S');
});

test('uses cloud id to preserve telemetry when local serial changes', () => {
  const next = reconcilePrinterInventory(
    [{ dev_id: 'OLD_SERIAL', cloudId: 'CLOUD_ID', status: 'printing', progress: 81 }],
    [{ dev_id: 'NEW_SERIAL', cloudId: 'CLOUD_ID', status: 'connecting', progress: 0 }],
  );

  assert.equal(next[0].dev_id, 'NEW_SERIAL');
  assert.equal(next[0].status, 'printing');
  assert.equal(next[0].progress, 81);
});

test('removes devices absent from the authoritative sync list', () => {
  const current = [
    { dev_id: 'KEEP', cloudId: 'KEEP' },
    { dev_id: 'REMOVE', cloudId: 'REMOVE' },
  ];
  const synced = [{ dev_id: 'KEEP', cloudId: 'KEEP' }];

  assert.deepEqual(reconcilePrinterInventory(current, synced), [synced[0]]);
  assert.deepEqual(getRemovedPrinterIds(current, synced), ['REMOVE']);
});

test('a newer cloud task and account metadata replace the old inventory after a temperature-only report', () => {
  const current = {
    dev_id: 'A', name: 'Old (Lab)', baseName: 'Old', displayName: 'Old (Lab)',
    accountIds: ['a', 'b'], accountLabels: ['Office', 'Lab'], hasLocalAddress: true,
    printStatus: 'RUNNING', status: 'printing', jobStatus: 'printing', jobStatusSource: 'cloud',
    connectionMode: 'local', connectionState: 'online', progress: null,
    temperature: { nozzle: 210 }, lastTelemetryAt: 10,
  };
  const [next] = reconcilePrinterInventory([current], [{
    dev_id: 'A', name: 'New', displayName: 'New', accountIds: ['a'], accountLabels: ['Office'],
    print_status: 'PAUSE', online: true, hasLocalAddress: false,
  }]);
  assert.equal(next.jobStatus, 'paused');
  assert.equal(next.status, 'paused');
  assert.equal(next.jobStatusSource, 'cloud');
  assert.equal(next.name, 'New');
  assert.equal(next.displayName, 'New');
  assert.ok(!next.baseName || next.baseName === 'New');
  assert.deepEqual(next.accountIds, ['a']);
  assert.deepEqual(next.accountLabels, ['Office']);
  assert.equal(next.hasLocalAddress, false);
  assert.equal(next.connectionMode, 'local');
  assert.equal(next.connectionState, 'online');
  assert.deepEqual(next.temperature, { nozzle: 210 });
  assert.equal(next.progress, null);
});

test('a confirmed MQTT task and real zero survive an inventory refresh', () => {
  const [next] = reconcilePrinterInventory([{
    dev_id: 'A', jobStatus: 'preparing', status: 'preparing', jobStatusSource: 'mqtt',
    progress: 0, filename: 'fixture.3mf', connectionMode: 'cloud', connectionState: 'online',
  }], [{ dev_id: 'A', name: 'Updated', printStatus: 'IDLE' }]);
  assert.equal(next.jobStatus, 'preparing');
  assert.equal(next.jobStatusSource, 'mqtt');
  assert.equal(next.progress, 0);
  assert.equal(next.filename, 'fixture.3mf');
  assert.equal(next.name, 'Updated');
});

test('an older snapshot already marked connecting accepts a newly reported cloud task', () => {
  const [next] = reconcilePrinterInventory([{
    dev_id: 'A', connectionState: 'connecting', jobStatus: 'finished', jobStatusSource: 'mqtt', progress: 100,
  }], [{ dev_id: 'A', printStatus: 'RUNNING' }]);
  assert.equal(next.jobStatus, 'printing');
  assert.equal(next.progress, null);
});

test('a disjoint account inventory cannot inherit the old task or private connection details', () => {
  const [next] = reconcilePrinterInventory([{
    dev_id: 'A', accountIds: ['old'], jobStatus: 'printing', jobStatusSource: 'mqtt',
    filename: 'old-file.3mf', progress: 47, accessCode: 'old-code', ip: '192.0.2.1',
  }], [{ dev_id: 'A', accountIds: ['new'], accountLabels: [], print_status: 'IDLE' }]);
  assert.deepEqual(next.accountIds, ['new']);
  assert.equal(next.jobStatus, 'idle');
  assert.equal(next.progress, null);
  assert.ok(!next.filename && !next.accessCode && !next.ip);
});

test('older status-only records retain corroborated live jobs and migrate empty connecting baselines', () => {
  const [reported, empty] = reconcilePrinterInventory(
    [{ dev_id: 'A', status: 'printing', progress: 48, lastTelemetryAt: 25 }],
    [{ dev_id: 'A', printStatus: 'IDLE' }, { dev_id: 'B', status: 'connecting', progress: 0 }],
  );
  assert.equal(reported.jobStatus, 'printing');
  assert.equal(reported.progress, 48);
  assert.equal(empty.jobStatus, '');
  assert.equal(empty.progress, null);
});

test('a percent-only report on an idle cloud baseline keeps its measured zero when cloud confirms printing', () => {
  const [next] = reconcilePrinterInventory([{
    dev_id: 'A', status: 'idle', jobStatus: 'idle', jobStatusSource: 'cloud',
    printStatus: 'IDLE', connectionState: 'online', lastTelemetryAt: 23, progress: 0,
  }], [{ dev_id: 'A', print_status: 'RUNNING' }]);
  assert.equal(next.jobStatus, 'printing');
  assert.equal(next.progress, 0);
});

test('inventory preserves an observation only for the current printer and its overlapping accounts', () => {
  const current = {
    dev_id: 'LOCAL', cloudId: 'CLOUD', accountIds: ['a', 'b'], connectionState: 'online',
    jobStatus: 'printing', jobStatusSource: 'mqtt', jobStatusObservedAt: 10,
  };
  const inventory = { dev_id: 'LOCAL', cloudId: 'CLOUD', printStatus: 'RUNNING', jobStatusObservedAt: 20 };
  const reconcile = (synced) => reconcilePrinterInventory([current], [synced])[0];
  assert.equal(reconcile({ ...inventory, accountIds: ['b'] }).jobStatusObservedAt, 10);
  assert.equal(reconcile({ ...inventory, dev_id: 'OTHER' }).jobStatusObservedAt, null);
  assert.equal(Object.hasOwn(reconcile({ ...inventory, accountIds: ['c'] }), 'jobStatusObservedAt'), false);
  assert.equal(Object.hasOwn(reconcilePrinterInventory([], [inventory])[0], 'jobStatusObservedAt'), false);
  const legacy = { ...current };
  delete legacy.jobStatusObservedAt;
  const [refreshed] = reconcilePrinterInventory([legacy], [inventory]);
  assert.equal(Object.hasOwn(refreshed, 'jobStatusObservedAt'), false);
});
