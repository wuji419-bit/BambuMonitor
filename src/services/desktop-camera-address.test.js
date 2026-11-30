import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCameraStartPayload } from './camera.js';
import { prepareDesktopInventory } from './runtime.js';
import { reconcilePrinterInventory } from '../utils/deviceInventory.js';
import * as cameraStartup from '../utils/cameraStartup.js';

const require = createRequire(import.meta.url);
const { createAccountRuntime } = require('../../electron/account-runtime.cjs');
const { createDeviceCredentialStore } = require('../../electron/device-credential-store.cjs');
const {
  ACCOUNT_IPC_CHANNELS, registerAccountIpc, resolveManagedCameraPayload,
} = require('../../electron/account-ipc.cjs');
const { projectPublicDeviceValue } = require('../../core/device-aggregation.cjs');

const serial = 'A2L-FIXTURE';
const other = 'A2L-OTHER';
const oldIp = '192.0.2.10';
const discoveredIp = '192.0.2.11';
const manualIp = '192.0.2.12';
const invalidAddress = '192.0.2.999';
const unboundIp = '192.0.2.13';
const otherIp = '192.0.2.14';
const desktop = { kind: 'electron', accounts: {} };

test('managed address migration, camera restart and explicit manual update cross the desktop IPC boundary', async (t) => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'bambu-camera-address-'));
  t.after(() => rmSync(userDataPath, { recursive: true, force: true }));
  const protection = { protect: (value) => Buffer.from(value), unprotect: (value) => value.toString() };
  const openStore = () => createDeviceCredentialStore({ userDataPath, protection });
  const store = openStore();
  store.update(serial, { ip: oldIp });
  const account = { accountId: 'fixture-account', accountMasked: 'f***@example.test', username: 'fixture-user', label: 'fixture', savedAt: 1, updatedAt: 1 };
  let failAddressWrite = false;
  let addressWrites = 0;
  let scan = [];
  const handlers = new Map();
  const events = [];
  const retired = [];
  function startRuntime(deviceCredentialStore) {
    const runtime = createAccountRuntime({
      accountStore: { listAccounts: () => [account], getPrivateAccounts: () => [account] },
      deviceCredentialStore: {
        ...deviceCredentialStore,
        update(id, patch) {
          if (Object.hasOwn(patch, 'ip')) {
            addressWrites += 1;
            if (failAddressWrite) throw new Error('simulated disk error');
          }
          return deviceCredentialStore.update(id, patch);
        },
      },
      cloud: { listDevices: async () => ({
        success: true,
        devices: [serial, other].map((id) => ({ id, name: 'Same nickname', modelCode: 'N9', accessCode: 'fixture', online: true })),
      }) },
      scan: async () => scan,
    });
    registerAccountIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      getRuntime: () => runtime,
      reconcileConnections: async ({ disconnectSerials }) => retired.push(...disconnectSerials),
      emit: (_channel, snapshot) => events.push(snapshot),
    });
    return runtime;
  }
  const invoke = (channel, payload) => handlers.get(channel)?.({}, payload);
  const refresh = async () => (await invoke(ACCOUNT_IPC_CHANNELS.refresh)).snapshot;
  const item = (state) => state.devices.find(({ dev_id }) => dev_id === serial);
  const runtime = startRuntime(store);
  const legacy = await refresh();
  assert.equal(item(legacy).hasLocalAddress, true);
  assert.equal(resolveManagedCameraPayload(runtime, { serialNumber: serial }).ip, oldIp);
  assert.equal(store.get(serial).ip, oldIp);
  const legacyOther = prepareDesktopInventory(legacy.devices, { [other]: otherIp, samenickname: oldIp }).find(({ dev_id }) => dev_id === other);
  assert.equal(legacyOther.legacyCameraIp, otherIp);
  assert.equal(legacyOther.ip, undefined);
  const otherPayload = buildCameraStartPayload(desktop, { ...legacyOther, key: other });
  assert.equal(resolveManagedCameraPayload(runtime, otherPayload).ip, otherIp);
  assert.equal(store.get(other).ip, undefined);
  assert.equal(prepareDesktopInventory(legacy.devices, { samenickname: oldIp }).find(({ dev_id }) => dev_id === other).legacyCameraIp, '');

  scan = [{ serial, ip: discoveredIp }, { serial: other, ip: otherIp }, { serial: 'UNBOUND', ip: unboundIp }];
  failAddressWrite = true;
  const first = await refresh();
  assert.equal(store.get(serial).ip, oldIp);
  assert.equal(resolveManagedCameraPayload(runtime, { serialNumber: serial, legacyIp: oldIp }).ip, discoveredIp);
  assert.equal(store.get('UNBOUND'), null);
  assert.equal(typeof item(first).cameraEndpointRevision, 'string');
  assert.equal(Object.hasOwn(projectPublicDeviceValue(item(first)), 'cameraEndpointRevision'), false);
  const prepared = prepareDesktopInventory(first.devices.map((device) => ({ ...device, ip: oldIp })), { [serial]: oldIp });
  const previous = { ...prepared.find(({ dev_id }) => dev_id === serial), ip: oldIp, jobStatus: 'printing', jobStatusSource: 'mqtt', progress: 41 };
  const merged = reconcilePrinterInventory([previous], prepared).find(({ dev_id }) => dev_id === serial);
  assert.equal(merged.ip, undefined);
  assert.equal(merged.legacyCameraIp, '');
  assert.equal(merged.progress, 41);
  assert.equal(merged.jobStatus, 'printing');
  const payload = buildCameraStartPayload(desktop, { key: serial, ip: oldIp });
  assert.deepEqual(payload, { serialNumber: serial });
  assert.equal(resolveManagedCameraPayload(runtime, { ...payload, ip: oldIp }).ip, discoveredIp);
  assert.equal(store.get(serial).ip, oldIp);

  retired.length = 0;
  failAddressWrite = false;
  const same = await refresh();
  assert.equal(store.get(serial).ip, discoveredIp);
  assert.deepEqual(store.get(serial).retiredIps, [oldIp]);
  assert.equal(item(same).cameraEndpointRevision, item(first).cameraEndpointRevision);
  assert.deepEqual(retired, []);
  const writesAfterRecovery = addressWrites;
  await refresh();
  assert.equal(addressWrites, writesAfterRecovery);

  for (const target of [invalidAddress, otherIp]) {
    const failed = await invoke(ACCOUNT_IPC_CHANNELS.updateAddress, { serialNumber: serial, ip: target });
    assert.equal(failed.success, false);
    assert.equal(store.get(serial).ip, discoveredIp);
  }
  const updated = await invoke(ACCOUNT_IPC_CHANNELS.updateAddress, { serialNumber: serial, ip: manualIp });
  assert.equal(updated.success, true);
  assert.notEqual(item(updated.snapshot).cameraEndpointRevision, item(first).cameraEndpointRevision);
  assert.deepEqual(retired, [serial]);
  assert.notEqual(item(events.at(-1)).cameraEndpointRevision, item(first).cameraEndpointRevision);
  assert.equal(item(updated.snapshot).ip, undefined);
  const track = cameraStartup.createCameraWorkspaceLifecycle();
  track.activate();
  const toSources = (snapshot) => snapshot.devices.map(({ dev_id, cameraEndpointRevision }) => ({ key: dev_id, cameraEndpointRevision }));
  track.updateSources(toSources(first));
  const oldCamera = track.beginSource(serial).operation;
  const otherCamera = track.beginSource(other).operation;
  assert.equal(track.updateSources(toSources(same).map((source) => ({ ...source, name: 'Renamed label' }))).changed.length, 0);
  const change = track.updateSources(toSources(updated.snapshot));
  assert.deepEqual(change.changed.map(({ key }) => key), [serial]);
  assert.equal(track.isCurrent(oldCamera), false);
  assert.equal(track.isCurrent(otherCamera), true);
  const active = track.beginSource(serial).operation;
  const gateway = { start: async (request) => {
    const resolved = resolveManagedCameraPayload(runtime, request);
    return { revision: request.operationId, frameCount: resolved.ip === manualIp ? 1 : 0 };
  } };
  const resumed = await cameraStartup.startCameraOperation(gateway, active, payload);
  assert.equal(resumed.revision, active.operationId);
  assert.equal(resumed.frameCount, 1);

  // An absent scan leaves the last saved manual address available on restart.
  scan = [];
  const restarted = startRuntime(openStore());
  const afterRestart = await refresh();
  assert.equal(item(afterRestart).hasLocalAddress, true);
  assert.equal(resolveManagedCameraPayload(restarted, payload).ip, manualIp);
  assert.equal((await invoke(ACCOUNT_IPC_CHANNELS.updateAddress, { serialNumber: serial, ip: oldIp })).success, true);
  assert.equal(resolveManagedCameraPayload(restarted, payload).ip, oldIp);
  assert.equal((await invoke(ACCOUNT_IPC_CHANNELS.updateAddress, { serialNumber: serial, ip: manualIp })).success, true);

  // Two claims for a serial are ambiguous. A separate unambiguous claim by a
  // different printer invalidates the old target without sending it a code.
  scan = [{ serial, ip: discoveredIp }, { serial, ip: unboundIp }];
  await refresh();
  assert.equal(resolveManagedCameraPayload(restarted, payload).ip, manualIp);
  scan = [{ serial: other, ip: manualIp }];
  const moved = await refresh();
  assert.equal(item(moved).hasLocalAddress, false);
  assert.equal(openStore().get(serial).ip, undefined);
  assert.throws(() => resolveManagedCameraPayload(restarted, { ...payload, legacyIp: manualIp }), /No saved camera source/);
});
