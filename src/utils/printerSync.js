export const normalizeSerial = (value) => String(value || '')
  .trim()
  .replace(/^uuid:/i, '')
  .replace(/::.*$/, '')
  .replace(/[^A-Za-z0-9_-]/g, '')
  .toUpperCase();

export const normalizeName = (value) => String(value || '')
  .trim()
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

export function hasDifferentPrinterAccounts(current, next) {
  return Array.isArray(current.accountIds) && current.accountIds.length > 0 && Array.isArray(next.accountIds)
    && !current.accountIds.some((id) => next.accountIds.includes(id));
}

const CLOUD_JOBS = new Map([
  ['RUNNING', 'printing'], ['PRINTING', 'printing'],
  ['PAUSE', 'paused'], ['PAUSED', 'paused'],
  ['PREPARE', 'preparing'], ['PREPARING', 'preparing'],
  ['FINISH', 'finished'], ['FINISHED', 'finished'], ['SUCCESS', 'finished'],
  ['FAILED', 'error'], ['ERROR', 'error'], ['IDLE', 'idle'], ['DRYING', 'drying'],
]);
const JOB_STATUSES = new Set(CLOUD_JOBS.values());
const ACTIVE_JOB_STATUSES = new Set(['printing', 'preparing', 'paused', 'drying']);

function cloudJob(value) {
  return typeof value === 'string' ? CLOUD_JOBS.get(value.trim().toUpperCase()) || '' : '';
}

export function getCloudJobStatus(printer = {}) {
  return cloudJob(printer?.printStatus) || cloudJob(printer?.print_status);
}

export function mapCloudPrintStatus(printStatus, hasIp, online) {
  const job = cloudJob(printStatus);
  if (job) return job;
  if (!hasIp && online === false) return 'cloud_offline';
  return hasIp ? 'connecting' : 'cloud_overview';
}

function knownJob(printer) {
  if (JOB_STATUSES.has(printer.jobStatus)) return printer.jobStatus;
  // Older connection failures also used status: 'error' without a job report.
  return printer.status !== 'error' && JOB_STATUSES.has(printer.status) ? printer.status : '';
}

function getMqttJobStatus(printer) {
  const job = knownJob(printer);
  if (printer.jobStatusSource !== undefined) return printer.jobStatusSource === 'mqtt' ? job : '';
  if (!job || job === 'idle' || job === getCloudJobStatus(printer)) return '';
  // Old snapshots have no provenance. A temperature timestamp alone also occurs
  // on the former synthetic idle/0 baseline.
  const hasJobTelemetry = inventoryProgress(printer) > 0 || printer.layer || printer.filename
    || Number.isFinite(printer.remainingMinutesRaw);
  return Number.isFinite(printer.lastTelemetryAt) && hasJobTelemetry ? job : '';
}

export function isActivePrinterJob(job) {
  return ACTIVE_JOB_STATUSES.has(job);
}

function clearJobStatusObservation(printer) {
  if (Object.hasOwn(printer, 'jobStatusObservedAt')) printer.jobStatusObservedAt = null;
}

export function clearJobMetricObservations(printer) {
  // Updates merge into the UI's previous record. Null revokes evidence
  // explicitly, while an absent field preserves legacy records.
  clearJobStatusObservation(printer);
  if (Object.hasOwn(printer, 'progressObservedAt') || printer.progress != null) printer.progressObservedAt = null;
  if (Object.hasOwn(printer, 'remainingObservedAt') || printer.remainingMinutesRaw != null || printer.remainingUpdatedAt != null) {
    printer.remainingObservedAt = null;
  }
}

export function retireMqttJob(printer) {
  const job = getMqttJobStatus(printer);
  // The next explicit MQTT job report sets the source again. A successful
  // handshake or a temperature delta can only confirm the transport.
  const retired = job ? { ...printer, jobStatus: job, lastJobStatus: job, jobStatusSource: null } : { ...printer };
  clearJobMetricObservations(retired);
  return retired;
}

function inventoryProgress(printer) {
  const value = printer.progress;
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const progress = Number(value);
  if (!Number.isFinite(progress) || progress < 0 || progress > 100) return null;
  if (progress === 0 && printer.jobStatusSource === undefined) {
    const legacyPlaceholder = printer.jobStatus === 'idle' || ['connecting', 'cloud_overview', 'cloud_offline'].includes(printer.jobStatus);
    if (legacyPlaceholder || !Number.isFinite(printer.lastTelemetryAt)) return null;
  }
  return progress;
}

export function normalizeCloudPrinter(printer = {}) {
  if (['connecting', 'offline', 'error', 'reconnecting'].includes(printer.connectionState)) printer = retireMqttJob(printer);
  const mqttJob = getMqttJobStatus(printer);
  const lastJob = JOB_STATUSES.has(printer.lastJobStatus) ? printer.lastJobStatus : '';
  const priorJob = knownJob(printer);
  const rememberedJob = printer.jobStatusSource === null ? lastJob || priorJob : '';
  const cloudStatus = getCloudJobStatus(printer);
  const legacyJob = priorJob === 'idle' && !printer.jobStatusSource ? '' : priorJob;
  const jobStatus = mqttJob || rememberedJob || cloudStatus || legacyJob || lastJob;
  const online = printer.online ?? printer.cloudOnline;
  const transportStatus = printer.status && !JOB_STATUSES.has(printer.status) ? printer.status : '';
  const next = {
    ...printer,
    jobStatus,
    status: jobStatus || transportStatus || mapCloudPrintStatus('', printer.ip || printer.hasLocalAddress, online),
    progress: inventoryProgress(printer),
  };
  if (online !== undefined) next.cloudOnline = online;
  if (mqttJob) next.jobStatusSource = 'mqtt';
  else if (printer.jobStatusSource === null) next.jobStatusSource = null;
  else if (cloudStatus || (jobStatus && printer.jobStatusSource === 'cloud')) next.jobStatusSource = 'cloud';
  else delete next.jobStatusSource;
  if (printer.jobStatusSource !== 'mqtt' || !isActivePrinterJob(jobStatus)) clearJobStatusObservation(next);
  return next;
}

const mergeTelemetryNumber = (nextValue, previousValue, fallback = 0) => {
  if (nextValue !== undefined && nextValue !== null && Number.isFinite(Number(nextValue))) {
    return Number(nextValue);
  }
  if (previousValue !== undefined && previousValue !== null && Number.isFinite(Number(previousValue))) {
    return Number(previousValue);
  }
  return fallback;
};

const mergeTemperature = (previous = {}, next = {}) => ({
  nozzle: mergeTelemetryNumber(next.nozzle, previous.nozzle),
  bed: mergeTelemetryNumber(next.bed, previous.bed),
  chamber: mergeTelemetryNumber(next.chamber, previous.chamber),
});

export function mergePrinterState(previous = {}, next = {}) {
  if (hasDifferentPrinterAccounts(previous, next)) previous = {};
  const merged = {
    ...previous,
    ...next,
    temperature: mergeTemperature(previous.temperature, next.temperature),
    model: next.model && next.model !== 'Unknown' ? next.model : previous.model,
    modelCode: next.modelCode || previous.modelCode,
    accessCode: next.accessCode || previous.accessCode,
  };
  if (next.connectionState && !knownJob(next) && !getCloudJobStatus(next)) {
    const prior = normalizeCloudPrinter(previous);
    if (prior.jobStatus) {
      const held = next.connectionState === 'online' ? prior : retireMqttJob(prior);
      merged.jobStatus = held.jobStatus;
      merged.status = held.jobStatus;
      merged.jobStatusSource = held.jobStatusSource;
      if (held.lastJobStatus) merged.lastJobStatus = held.lastJobStatus;
      merged.progress = next.progress ?? held.progress;
    }
  }
  if (next.connectionState && next.connectionState !== 'online') clearJobMetricObservations(merged);
  const mergedJob = knownJob(merged);
  const changedJobContext = mergedJob !== knownJob(previous) || merged.jobGeneration !== previous.jobGeneration
    || (previous.connectionMode && merged.connectionMode !== previous.connectionMode);
  if (merged.jobStatusSource !== 'mqtt' || !isActivePrinterJob(mergedJob)
    || (changedJobContext && !Object.hasOwn(next, 'jobStatusObservedAt'))) {
    clearJobStatusObservation(merged);
  }
  return merged;
}

export function buildDeviceSyncSnapshot({ cloudDevices = [], scannedPrinters = [], cachedIps = {} } = {}) {
  const nextCachedIps = { ...cachedIps };
  const scannedBySerial = new Map();
  const scannedByName = new Map();

  scannedPrinters.forEach((printer) => {
    const serialKey = normalizeSerial(printer.serial);
    const nameKey = normalizeName(printer.name);
    if (serialKey) scannedBySerial.set(serialKey, printer);
    if (nameKey && !scannedByName.has(nameKey)) scannedByName.set(nameKey, printer);
  });

  const devicesWithIp = cloudDevices.map((device) => {
    const cloudId = String(device.id || device.dev_id || '');
    const serialKey = normalizeSerial(cloudId);
    const nameKey = normalizeName(device.name);
    const scanned = scannedBySerial.get(serialKey) || scannedByName.get(nameKey);
    const scannedSerial = normalizeSerial(scanned?.serial);
    const mqttSerial = scannedSerial || serialKey || cloudId;
    const cachedIp = nextCachedIps[cloudId] || nextCachedIps[mqttSerial] || nextCachedIps[serialKey] || nextCachedIps[nameKey];
    const ip = scanned?.ip || cachedIp || null;

    if (ip) {
      if (cloudId) nextCachedIps[cloudId] = ip;
      if (mqttSerial) nextCachedIps[mqttSerial] = ip;
      if (serialKey) nextCachedIps[serialKey] = ip;
      if (nameKey) nextCachedIps[nameKey] = ip;
    }

    return {
      ...device,
      mqttSerial,
      ip,
      localMatchSource: scanned?.ip ? 'scan' : (ip ? 'cache' : ''),
    };
  });

  return {
    cachedIps: nextCachedIps,
    devicesWithIp,
    initialPrinters: devicesWithIp.map((device) => normalizeCloudPrinter({
      dev_id: device.mqttSerial,
      cloudId: device.id || device.dev_id,
      name: device.name,
      model: device.model,
      modelCode: device.modelCode,
      ip: device.ip,
      accessCode: device.accessCode,
      printStatus: getCloudJobStatus(device),
      connectionState: device.online === false ? 'offline' : 'connecting',
      statusSource: 'cloud',
      connectionMode: 'cloud',
      cloudOnline: device.online,
      timeLeft: '--',
      temperature: { nozzle: 0, bed: 0, chamber: 0 },
      fan: 0,
      speed: 100,
      layer: '',
      filename: '',
      errorMsg: '',
    })),
  };
}
