import { createElectronRuntime, isElectronEnvironment } from './electron.js';
import { createWebRuntime } from './web.js';
import { isValidPrinterAddress, normalizePrinterAddress } from '../utils/printerAddress.js';
import { hasDifferentPrinterAccounts, normalizeCloudPrinter } from '../utils/printerSync.js';

export function createRuntime({
  isElectron = isElectronEnvironment,
  createElectron = createElectronRuntime,
  createWeb = createWebRuntime,
} = {}) {
  return isElectron() ? createElectron() : createWeb();
}

let selectedRuntime;

export function getRuntime() {
  if (!selectedRuntime) selectedRuntime = createRuntime();
  return selectedRuntime;
}

export function replaceRuntimeSnapshot(_current, devices) {
  return Array.isArray(devices) ? devices.map(normalizeRuntimeDevice) : [];
}

// Desktop account snapshots describe bound devices. The NAS snapshot already
// contains the server's full telemetry and stays authoritative on the web path.
export function prepareDesktopInventory(devices, legacyIps = {}) {
  return replaceRuntimeSnapshot([], devices).map((device) => {
    delete device.ip;
    const legacyAddress = !device.hasLocalAddress && Object.hasOwn(legacyIps || {}, device.dev_id)
      ? normalizePrinterAddress(legacyIps[device.dev_id]) : '';
    return normalizeCloudPrinter({
      ...device,
      cameraEndpointRevision: device.cameraEndpointRevision || '',
      legacyCameraIp: isValidPrinterAddress(legacyAddress) ? legacyAddress : '',
      connectionState: device.connectionState || ((device.online ?? device.cloudOnline) === false ? 'offline' : 'connecting'),
      statusSource: device.statusSource || 'cloud',
    });
  });
}

function normalizeRuntimeDevice(device = {}) {
  const next = { ...device };
  const rawName = typeof next.name === 'string' ? next.name.trim() : '';
  const displayName = typeof next.displayName === 'string' ? next.displayName.trim() : '';
  if (rawName && displayName && displayName !== rawName) next.baseName = rawName;
  if (displayName) next.name = displayName;
  return next;
}

export function mergeRuntimeDevice(current, device) {
  if (!device?.dev_id) return current;
  const index = current.findIndex((item) => item.dev_id === device.dev_id);
  if (index < 0) return [...current, normalizeRuntimeDevice(device)];
  const next = [...current];
  const previous = current[index];
  const merged = normalizeRuntimeDevice({ ...previous, ...device });
  if (!Object.hasOwn(device, 'jobStatusObservedAt') && Object.hasOwn(previous, 'jobStatusObservedAt')) {
    const changedContext = merged.jobStatus !== previous.jobStatus || merged.jobGeneration !== previous.jobGeneration
      || merged.jobStatusSource !== previous.jobStatusSource || merged.connectionMode !== previous.connectionMode
      || merged.statusSource !== previous.statusSource || merged.connectionState !== previous.connectionState
      || hasDifferentPrinterAccounts(previous, device);
    if (changedContext) merged.jobStatusObservedAt = null;
  }
  next[index] = merged;
  return next;
}

export const runtime = getRuntime();
