import { getCloudJobStatus, normalizeSerial } from './printerSync.js';

const JOB_LABELS = {
  printing: '打印中',
  preparing: '准备中',
  paused: '已暂停',
  finished: '已完成',
  error: '任务异常',
  idle: '设备空闲',
  drying: '烘干中',
};
const CONNECTION_LABELS = {
  connecting: '连接中',
  online: '在线',
  reconnecting: '正在重连',
  offline: '连接中断',
  error: '连接异常',
};
const INTERRUPTED = new Set(['reconnecting', 'offline', 'error']);
const MEASURED_JOBS = new Set(['printing', 'paused', 'drying']);
const MINUTE = 60_000;
// Allow for clock differences between the NAS and browser, and two MQTT
// snapshot intervals before dropping an unrefreshed estimate.
const CLOCK_TOLERANCE_MS = MINUTE;
const ESTIMATE_MAX_AGE_MS = 10 * MINUTE;
const REPORT_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function numberReading(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function reportTimestamp(value) {
  const timestamp = numberReading(value);
  return timestamp > 0 && timestamp <= 8.64e15 ? timestamp : null;
}

function reportedJob(printer) {
  if (Object.hasOwn(JOB_LABELS, printer.jobStatus)) return printer.jobStatus;
  const transportError = printer.status === 'error' && INTERRUPTED.has(printer.connectionState);
  if (!transportError && Object.hasOwn(JOB_LABELS, printer.status)) return printer.status;
  return '';
}

// The notification boundary historically reads the last known status as well.
// UI consumers use the presentation below to distinguish current and archived.
export function getPrinterJobStatus(printer = {}) {
  return reportedJob(printer) || (Object.hasOwn(JOB_LABELS, printer.lastJobStatus) ? printer.lastJobStatus : '');
}

export function getPrinterConnectionState(printer = {}) {
  if (Object.hasOwn(CONNECTION_LABELS, printer.connectionState)) return printer.connectionState;
  if ((printer.cloudOnline ?? printer.online) === false) return 'offline';
  if (['offline', 'disconnected', 'cloud_offline'].includes(printer.status)) return 'offline';
  if (Object.hasOwn(CONNECTION_LABELS, printer.status)) return printer.status;

  return printer.status || (printer.cloudOnline ?? printer.online) === true ? 'online' : 'connecting';
}

function reportAge(timestamp, now) {
  if (timestamp === null) return null;
  const ageMs = now - timestamp;
  if (ageMs < 0) return { age: '设备上报时间待校准' };
  const seconds = Math.floor(ageMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const age = days ? `${days} 天前` : hours ? `${hours} 小时前`
    : minutes ? `${minutes} 分钟前` : seconds ? `${seconds} 秒前` : '刚刚';
  const date = new Date(timestamp);
  return { age, receivedAt: date.toISOString(), title: REPORT_TIME_FORMAT.format(date) };
}

function metricObservation(value, telemetryAt, now) {
  const observedAt = reportTimestamp(value);
  return observedAt !== null && telemetryAt !== null && observedAt <= telemetryAt
    && observedAt <= now + CLOCK_TOLERANCE_MS ? observedAt : null;
}

function estimateTimestamp(printer, job, connection, allowLegacyMetrics) {
  if (connection !== 'online' || job !== 'printing' || (printer.remainingStatus && printer.remainingStatus !== job)) return null;
  return reportTimestamp(printer.remainingObservedAt === undefined && allowLegacyMetrics
    ? printer.remainingUpdatedAt
    : printer.remainingObservedAt);
}

function getEstimate(rawValue, reportedAt, now) {
  const raw = numberReading(rawValue);
  if (reportedAt === null || raw === null || raw < 0) return null;

  const age = now - reportedAt;
  if (age < 0 || age > ESTIMATE_MAX_AGE_MS) return null;
  const remainingMs = raw * MINUTE - age;
  if (!Number.isFinite(remainingMs) || (raw > 0 && remainingMs <= 0) || (raw === 0 && age >= MINUTE)) return null;
  return { remainingMs: Math.max(remainingMs, 0), minutes: Math.max(0, Math.ceil(remainingMs / MINUTE)) };
}

export function formatEstimate(minutes, compact = false) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (compact) return hours ? `${hours}h ${String(remainder).padStart(2, '0')}m` : `${remainder}m`;
  return hours ? `${hours} 小时 ${remainder} 分` : `${remainder} 分`;
}

export function getPrinterPresentation(printer = {}, now = Date.now()) {
  const connection = getPrinterConnectionState(printer);
  const retired = printer.jobStatusSource === null;
  const cloudJob = getCloudJobStatus(printer);
  const ambiguousError = connection === 'error' && printer.status === 'error' && !Object.hasOwn(JOB_LABELS, printer.jobStatus);
  const directJob = ambiguousError ? '' : reportedJob(printer);
  const legacySource = cloudJob && (!directJob || directJob === cloudJob) ? 'cloud' : 'legacy';
  const source = retired ? 'archived' : (printer.jobStatusSource ?? legacySource);
  const cloudCurrent = source === 'cloud' && connection === 'connecting' && (printer.cloudOnline ?? printer.online) === true;
  const current = !retired && (connection === 'online' || cloudCurrent);
  const reported = directJob || cloudJob;
  const remembered = Object.hasOwn(JOB_LABELS, printer.lastJobStatus) ? printer.lastJobStatus : '';
  const job = current ? reported : '';
  const archivedJob = job ? '' : (retired ? remembered || reported : reported || remembered);
  const archived = Boolean(archivedJob);
  const jobLabel = job
    ? `${source === 'cloud' ? '云端状态：' : ''}${JOB_LABELS[job]}`
    : archived ? `上次状态：${JOB_LABELS[archivedJob]}` : '等待设备上报任务状态';
  const connectionMode = printer.connectionMode || printer.statusSource;
  const telemetryAt = reportTimestamp(printer.lastTelemetryAt);
  const rawProgress = numberReading(printer.progress);
  const recentReceipt = telemetryAt !== null && telemetryAt <= now + CLOCK_TOLERANCE_MS ? telemetryAt : null;
  const allowLegacyMetrics = source !== 'cloud';
  const estimateAt = estimateTimestamp(printer, job, connection, allowLegacyMetrics);
  const clockUncertain = telemetryAt > now || estimateAt > now;
  const canUseEstimate = !clockUncertain
    && (printer.remainingObservedAt === undefined || (telemetryAt !== null && estimateAt <= telemetryAt));
  const progressObservedAt = metricObservation(printer.progressObservedAt, telemetryAt, now);
  const jobStatusObservedAt = source === 'mqtt' && connection === 'online'
    && Number.isSafeInteger(printer.jobStatusObservedAt) && printer.jobStatusObservedAt <= now
    ? metricObservation(printer.jobStatusObservedAt, telemetryAt, now)
    : null;
  const hasMetricEvidence = progressObservedAt !== null || (allowLegacyMetrics && printer.progressObservedAt === undefined);
  const hasProgress = rawProgress !== null && rawProgress >= 0 && rawProgress <= 100
    && (rawProgress !== 0 || source === 'mqtt' || progressObservedAt !== null || telemetryAt !== null);
  const progress = MEASURED_JOBS.has(job) && connection === 'online' && hasProgress && hasMetricEvidence ? rawProgress : null;
  const archivedProgress = MEASURED_JOBS.has(archivedJob) && source !== 'cloud' && hasProgress ? rawProgress : null;
  const name = String(printer.name || '').trim() || '未命名设备';
  const key = normalizeSerial(printer.dev_id || printer.serialNumber || printer.id || printer.cloudId);
  const filename = typeof printer.filename === 'string' ? printer.filename.trim() : '';
  const layers = typeof printer.layer === 'string' ? printer.layer.split('/').map(numberReading) : [];
  const needsAttention = INTERRUPTED.has(connection) || job === 'paused' || job === 'error';
  const tone = INTERRUPTED.has(connection) ? 'warning' : ({
    printing: 'active', preparing: 'active', paused: 'warning', drying: 'warning', error: 'critical', finished: 'complete',
  }[job] || 'quiet');

  return {
    key,
    name,
    displayName: name,
    model: String(printer.model || printer.modelCode || printer.productName || printer.printerType || '机型未知').trim(),
    connection,
    connectionLabel: CONNECTION_LABELS[connection],
    job,
    jobLabel,
    archived,
    archivedProgress,
    taskName: job && job !== 'idle' && source !== 'cloud' ? filename : '',
    progress,
    estimate: canUseEstimate ? getEstimate(printer.remainingMinutesRaw, estimateAt, now) : null,
    clockUncertain,
    lastReport: reportAge(telemetryAt, now),
    needsAttention,
    tone,
    motion: {
      key,
      connection,
      job,
      progress,
      // Keep the receipt identity stable even if the browser clock catches up later.
      timestamp: current ? telemetryAt : null,
      timelyReport: recentReceipt !== null,
      progressTimestamp: progress === null ? null : (progressObservedAt ?? recentReceipt),
      jobStatusTimestamp: jobStatusObservedAt,
      jobGeneration: Number.isSafeInteger(printer.jobGeneration) && printer.jobGeneration > 0
        ? printer.jobGeneration
        : null,
      source: [source, connectionMode, connectionMode === 'local' ? printer.ip : ''],
      owners: Array.isArray(printer.accountIds) ? printer.accountIds : [],
      filename,
      layer: layers[0] ?? null,
      totalLayers: layers[1] ?? null,
    },
  };
}

export function summarizePrinterPresentation(activities = []) {
  const summary = {
    total: activities.length, online: 0, printing: 0, reconnecting: 0, attention: 0,
    earliest: null, missingEstimates: 0,
  };
  for (const activity of activities) {
    if (activity.connection === 'online') summary.online += 1;
    if (activity.connection === 'reconnecting') summary.reconnecting += 1;
    if (activity.needsAttention) summary.attention += 1;
    if (activity.job !== 'printing') continue;

    summary.printing += 1;
    if (!activity.estimate) summary.missingEstimates += 1;
    else if (!summary.earliest || activity.estimate.remainingMs < summary.earliest.estimate.remainingMs) {
      summary.earliest = activity;
    }
  }
  return summary;
}

export function getPrinterSummary(printers = [], now = Date.now()) {
  const { earliest: _earliest, missingEstimates: _missingEstimates, ...counts } =
    summarizePrinterPresentation(printers.map((printer) => getPrinterPresentation(printer, now)));
  return counts;
}

function getDisplayPriority({ connection, job }) {
  if (['offline', 'error'].includes(connection)) return 0;
  if (['paused', 'error'].includes(job)) return 1;
  if (['reconnecting', 'connecting'].includes(connection) && !job) return 2;
  if (['printing', 'drying', 'preparing'].includes(job)) return 3;
  if (job === 'finished') return 5;
  return 4;
}

function publicSerial(printer) {
  return normalizeSerial(printer.dev_id) || normalizeSerial(printer.serialNumber);
}

function shortSerialCode(serial) {
  let hash = 2166136261;
  for (const character of serial) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return hash >>> 0;
}

function disambiguateNames(devices) {
  const byName = new Map();
  for (const device of devices) {
    const { name } = device.activity;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(device);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const serials = [...new Set(group.map(({ printer }) => publicSerial(printer)).filter(Boolean))].sort();
    const tailCounts = new Map();
    for (const serial of serials) {
      const tail = serial.slice(-4);
      tailCounts.set(tail, (tailCounts.get(tail) || 0) + 1);
    }
    const codes = new Map();
    const usedCodes = new Set();
    for (const serial of serials) {
      const tail = serial.slice(-4);
      if (serial.length >= 9 && tailCounts.get(tail) === 1) {
        codes.set(serial, `…${tail}`);
        continue;
      }

      // A derived code keeps short serials private and distinguishes matching tails.
      let number = shortSerialCode(serial);
      let code;
      do {
        code = `#${(number++).toString(36).toUpperCase().padStart(5, '0').slice(-5)}`;
      } while (usedCodes.has(code));
      usedCodes.add(code);
      codes.set(serial, code);
    }
    for (const { printer, activity } of group) {
      const abbreviation = codes.get(publicSerial(printer));
      if (!abbreviation) continue;
      activity.abbreviation = abbreviation;
      activity.displayName = `${activity.name} ${abbreviation}`;
    }
  }
}

export function presentPrintersForDisplay(printers = [], now = Date.now()) {
  const devices = printers.map((printer) => ({ printer, activity: getPrinterPresentation(printer, now) }));
  disambiguateNames(devices);
  return devices.sort((left, right) => getDisplayPriority(left.activity) - getDisplayPriority(right.activity));
}

export function sortPrintersForDisplay(printers = []) {
  return presentPrintersForDisplay(printers).map(({ printer }) => printer);
}

function samePrinterTransport(previous, next) {
  return Boolean(previous?.key && previous.key === next.key
    && previous.connection === 'online' && next.connection === 'online'
    && previous.source[1] === next.source[1] && previous.source[2] === next.source[2]
    && (!previous.owners.length || !next.owners.length || previous.owners.some((owner) => next.owners.includes(owner))));
}

function samePrinterReportSource(previous, next) {
  return samePrinterTransport(previous, next) && previous.source[0] === next.source[0];
}

export function isOldPrinterActivity(previous, next) {
  if (!samePrinterReportSource(previous, next)) return false;
  if (previous.timestamp !== null && next.timestamp !== null && next.timestamp < previous.timestamp) return true;
  return samePrinterJob(previous, next)
    && ((previous.progressTimestamp !== null && next.progressTimestamp !== null
      && next.progressTimestamp < previous.progressTimestamp)
      || (previous.jobStatusTimestamp != null && next.jobStatusTimestamp != null
        && next.jobStatusTimestamp < previous.jobStatusTimestamp));
}

function samePrinterJob(previous, next) {
  // A known generation boundary, including the first observation of one,
  // establishes a new baseline. Legacy snapshots both carry null here.
  return samePrinterReportSource(previous, next)
    && previous.jobGeneration === next.jobGeneration && previous.filename === next.filename;
}

export function continuesPrinterActivity(previous, next) {
  return samePrinterJob(previous, next)
    && (previous.totalLayers === null || next.totalLayers === null || previous.totalLayers === next.totalLayers)
    && (previous.layer === null || next.layer === null || next.layer >= previous.layer);
}

function hasNewPendingPrintObservation(previous, next) {
  if (next.job !== 'printing' || next.progress !== null || next.jobStatusTimestamp == null
    || next.jobStatusTimestamp <= (previous.timestamp ?? 0)
    || next.jobStatusTimestamp <= (previous.jobStatusTimestamp ?? 0)) return false;

  if (previous.job === 'printing') {
    return previous.progress === null && next.jobGeneration !== null && continuesPrinterActivity(previous, next);
  }
  if (previous.job === 'preparing' || previous.job === 'paused') {
    return next.jobGeneration !== null && continuesPrinterActivity(previous, next);
  }
  // A first verified task after a quiet online state may have a new generation.
  return previous.source[0] !== 'archived' && previous.job !== 'drying' && next.jobGeneration !== null;
}

export function getPrinterActivityChange(previous, next) {
  if (!samePrinterTransport(previous, next) || next.timelyReport === false || isOldPrinterActivity(previous, next)) return null;
  if (hasNewPendingPrintObservation(previous, next)) return { type: 'trace' };

  if (!samePrinterJob(previous, next)
    || previous.timestamp === null || next.timestamp === null || next.timestamp <= previous.timestamp) return null;

  if (next.job === 'finished' && ['printing', 'paused', 'preparing', 'drying'].includes(previous.job)) {
    return { type: 'complete' };
  }
  if (previous.job === 'printing' && next.job === 'printing' && continuesPrinterActivity(previous, next)
    && previous.progressTimestamp !== null && next.progressTimestamp !== null && next.progressTimestamp > previous.progressTimestamp
    && previous.progress !== null && next.progress !== null
    && next.progress > previous.progress) {
    return { type: 'advance', from: previous.progress };
  }
  return null;
}
