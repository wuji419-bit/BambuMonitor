import { clearJobMetricObservations, hasDifferentPrinterAccounts, normalizeCloudPrinter, normalizeSerial } from './printerSync.js';

const LIVE_FIELDS = [
  'status', 'jobStatus', 'jobStatusSource', 'lastJobStatus', 'connectionState', 'connectionMode',
  'statusSource', 'errorMsg', 'temperature', 'progress', 'timeLeft', 'fan', 'speed', 'layer',
  'filename', 'ams', 'remainingMinutesRaw', 'remainingUpdatedAt', 'remainingStatus', 'lastTelemetryAt',
  'progressObservedAt', 'remainingObservedAt', 'jobStatusObservedAt', 'jobGeneration',
];

function getInventoryKeys(printer = {}) {
  return [printer.cloudId, printer.dev_id, printer.id]
    .map(normalizeSerial)
    .filter(Boolean);
}

function findCurrentPrinter(currentPrinters, syncedPrinter) {
  const syncedKeys = new Set(getInventoryKeys(syncedPrinter));
  return currentPrinters.find((printer) => (
    getInventoryKeys(printer).some((key) => syncedKeys.has(key))
  ));
}

function normalizeInventoryState(printer) {
  return ['printStatus', 'print_status', 'status', 'jobStatus', 'lastJobStatus', 'online', 'cloudOnline'].some((key) => Object.hasOwn(printer, key))
    ? normalizeCloudPrinter(printer) : { ...printer };
}

export function reconcilePrinterInventory(currentPrinters = [], syncedPrinters = []) {
  return syncedPrinters.map((inventory) => {
    const synced = normalizeInventoryState(inventory);
    delete synced.jobStatusObservedAt;
    const match = findCurrentPrinter(currentPrinters, synced);
    if (!match || hasDifferentPrinterAccounts(match, synced)) return synced;

    const current = normalizeInventoryState(match);
    const merged = { ...current, ...synced };
    for (const field of LIVE_FIELDS) {
      if (current[field] !== undefined) merged[field] = current[field];
    }
    for (const field of ['dev_id', 'cloudId', 'name', 'model', 'modelCode', 'accessCode', 'ip']) {
      if (!synced[field] && current[field]) merged[field] = current[field];
    }
    if (Object.hasOwn(synced, 'displayName') && !Object.hasOwn(synced, 'baseName')) delete merged.baseName;
    if (!synced.ip && (Object.hasOwn(synced, 'cameraEndpointRevision') || synced.hasLocalAddress === false)) delete merged.ip;
    if (Object.hasOwn(synced, 'print_status') && !Object.hasOwn(synced, 'printStatus')) delete merged.printStatus;
    if (Object.hasOwn(synced, 'printStatus') && !Object.hasOwn(synced, 'print_status')) delete merged.print_status;

    if (synced.jobStatus && current.jobStatusSource !== 'mqtt'
      && (synced.jobStatusSource !== null || !current.jobStatus)) {
      if (synced.jobStatus !== current.jobStatus) clearJobMetricObservations(merged);
      merged.status = synced.jobStatus;
      merged.jobStatus = synced.jobStatus;
      if (synced.jobStatusSource !== undefined) merged.jobStatusSource = synced.jobStatusSource;
      else delete merged.jobStatusSource;
      const previousJobEnded = ['finished', 'error'].includes(current.jobStatus)
        || (current.jobStatus === 'idle' && current.jobStatusSource === null);
      if (previousJobEnded && ['preparing', 'printing', 'paused', 'drying'].includes(synced.jobStatus)) {
        merged.progress = synced.progress ?? null;
        merged.filename = synced.filename || '';
        merged.layer = synced.layer || '';
        merged.timeLeft = synced.timeLeft || '--';
        delete merged.remainingMinutesRaw;
        delete merged.remainingUpdatedAt;
        delete merged.remainingStatus;
      }
    }
    const currentSerial = normalizeSerial(current.dev_id);
    const syncedSerial = normalizeSerial(synced.dev_id);
    if (currentSerial && syncedSerial && currentSerial !== syncedSerial) clearJobMetricObservations(merged);
    return merged;
  });
}

export function getRemovedPrinterIds(currentPrinters = [], syncedPrinters = []) {
  const syncedKeys = new Set(syncedPrinters.flatMap(getInventoryKeys));
  return currentPrinters
    .filter((printer) => !getInventoryKeys(printer).some((key) => syncedKeys.has(key)))
    .map((printer) => printer.dev_id)
    .filter(Boolean);
}
