import { getPrintTaskName, mapTelemetryStatus } from './printTaskStatus.js';
import { getGcodeJobStatus, getPrintReport, getPrintTaskId, getProgressPercent, getRemainingMinutes } from '../../core/print-report.js';
import { clearJobMetricObservations, isActivePrinterJob, retireMqttJob } from './printerSync.js';

const TERMINAL_STATUSES = new Set(['finished', 'idle', 'error', 'disconnected']);
const HEARTBEAT_UPDATE_MS = 15_000;
const SPEED_PERCENTAGES = { 1: 50, 2: 100, 3: 125, 4: 166 };

function toFiniteNumber(value) {
  try {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    return null;
  }
}

function formatMinutes(minutes) {
  const totalMinutes = Math.ceil(Number(minutes));
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '--';
  const hours = Math.floor(totalMinutes / 60);
  const remainder = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${remainder}m` : `${remainder}m`;
}

export function formatPrinterRemainingTime(printer, now = Date.now()) {
  const baseMinutes = toFiniteNumber(printer?.remainingMinutesRaw);
  if (baseMinutes === null || baseMinutes < 0) return '--';

  let liveMinutes = baseMinutes;
  if (printer?.status === 'printing') {
    const updatedAt = toFiniteNumber(printer.remainingUpdatedAt);
    if (updatedAt !== null && updatedAt > 0) {
      const elapsedMinutes = Math.max(0, (now - updatedAt) / 60000);
      liveMinutes = Math.max(0, baseMinutes - elapsedMinutes);
    }
  }

  return formatMinutes(liveMinutes);
}

export function refreshPrinterRemainingTime(printer, now = Date.now()) {
  if (!printer || !Number.isFinite(printer.remainingMinutesRaw)) return printer;
  const timeLeft = formatPrinterRemainingTime(printer, now);
  if (timeLeft === printer.timeLeft) return printer;
  return { ...printer, timeLeft };
}

function applyRemainingTime(printer, data, status, now) {
  const next = printer;
  const remainingMinutes = getRemainingMinutes(data);
  if (remainingMinutes !== null) {
    next.remainingMinutesRaw = remainingMinutes;
    next.remainingUpdatedAt = now;
    next.remainingStatus = status;
    if (isActivePrinterJob(status)) next.remainingObservedAt = now;
  }

  if (TERMINAL_STATUSES.has(status)) {
    next.timeLeft = '--';
    delete next.remainingMinutesRaw;
    delete next.remainingUpdatedAt;
    delete next.remainingStatus;
  } else {
    next.timeLeft = formatPrinterRemainingTime(next, now);
  }
}

function applyTemperature(printer, previous, data) {
  const updates = {};
  const fields = [
    ['nozzle_temper', 'nozzle'],
    ['bed_temper', 'bed'],
    ['chamber_temper', 'chamber'],
  ];

  for (const [source, target] of fields) {
    if (data[source] === undefined) continue;
    const value = toFiniteNumber(data[source]);
    if (value !== null) updates[target] = Math.round(value);
  }

  if (Object.keys(updates).length > 0) {
    printer.temperature = { ...(previous.temperature || {}), ...updates };
  }
}

function decodeActiveTray(data) {
  let activeAmsIndex = null;
  let activeTrayIndex = null;
  const extruderInfo = data.device?.extruder?.info;

  if (Array.isArray(extruderInfo)) {
    const nozzle0 = extruderInfo.find((entry) => (
      toFiniteNumber(entry?.id) === 0 && entry?.snow !== undefined
    ));
    const snow = toFiniteNumber(nozzle0?.snow);
    if (nozzle0 && snow !== null) {
      activeAmsIndex = snow >> 8;
      activeTrayIndex = snow & 0x3;
    }
  }

  if (activeAmsIndex === null && data.ams.tray_now !== undefined) {
    const trayNow = toFiniteNumber(data.ams.tray_now);
    if (trayNow === 255) {
      activeAmsIndex = null;
      activeTrayIndex = null;
    } else if (trayNow === 254) {
      activeAmsIndex = 255;
      activeTrayIndex = 0;
    } else if (trayNow !== null && trayNow >= 80) {
      activeAmsIndex = trayNow;
      activeTrayIndex = 0;
    } else if (trayNow !== null) {
      activeAmsIndex = trayNow >> 2;
      activeTrayIndex = trayNow & 0x3;
    }
  }

  return { activeAmsIndex, activeTrayIndex };
}

function parseTray(tray) {
  return {
    id: toFiniteNumber(tray?.id),
    remain: toFiniteNumber(tray?.remain),
    trayWeight: toFiniteNumber(tray?.tray_weight),
    type: tray?.tray_type || '',
    color: tray?.tray_color || '',
    idx: tray?.tray_info_idx || '',
    subBrand: tray?.tray_sub_brands || '',
    name: tray?.tray_type || '',
    trayUuid: tray?.tray_uuid || '',
  };
}

function parseAms(data) {
  const { activeAmsIndex, activeTrayIndex } = decodeActiveTray(data);
  const units = data.ams.ams.map((unit) => {
    const trays = Array.isArray(unit?.tray) ? unit.tray.map(parseTray) : [];
    const activeTray = activeTrayIndex === null
      ? null
      : trays.find((tray) => tray.id === activeTrayIndex) || null;

    return {
      index: toFiniteNumber(unit?.id),
      humidityIndex: toFiniteNumber(unit?.humidity),
      humidityRaw: toFiniteNumber(unit?.humidity_raw),
      temperature: toFiniteNumber(unit?.temp),
      trays,
      activeTray,
    };
  });

  return { activeAmsIndex, activeTrayIndex, units };
}

function readLayerNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return null;
  const layer = Number(value);
  return Number.isSafeInteger(layer) && layer >= 0 ? layer : null;
}

export function applyPrinterTelemetry(previous, payload, { now = Date.now() } = {}) {
  const data = getPrintReport(payload);
  if (!data) return previous;

  const clockMovedBackward = Number.isFinite(previous.lastTelemetryAt) && now < previous.lastTelemetryAt;
  if (previous.connectionState && previous.connectionState !== 'online') previous = retireMqttJob(previous);
  const next = {
    ...previous,
    connectionState: 'online',
    lastTelemetryAt: now,
  };
  // Revoke the observation so a later temperature heartbeat cannot make it
  // current again as the wall clock catches up.
  if (clockMovedBackward && Object.hasOwn(next, 'jobStatusObservedAt')) next.jobStatusObservedAt = null;
  let nextStatus = previous.status ?? previous.jobStatus;

  const reportedStatus = getGcodeJobStatus(data.gcode_state);
  const taskName = [data.subtask_name, data.gcode_file].find((value) => typeof value === 'string' && value.trim());
  const filename = taskName ? getPrintTaskName({ gcode_file: taskName }) : '';
  const priorJob = previous.jobStatus || previous.status;
  const progress = getProgressPercent(data.mc_percent);
  const taskId = getPrintTaskId(data.task_id);
  const subtaskId = getPrintTaskId(data.subtask_id);
  const changesIdentity = (taskId && previous.mqttTaskId && taskId !== previous.mqttTaskId)
    || (subtaskId && previous.mqttSubtaskId && subtaskId !== previous.mqttSubtaskId);
  const currentLayer = readLayerNumber(data.layer_num);
  const priorLayer = typeof previous.layer === 'string' ? readLayerNumber(previous.layer.split('/')[0]) : null;
  // A return to the first layer from an established print can identify a
  // repeat of the same file. Layer zero needs a matching progress reading.
  const restartsLayers = priorJob === 'printing' && (reportedStatus === null || reportedStatus === 'printing')
    && priorLayer >= 3 && (currentLayer === 1 || (currentLayer === 0 && progress === 0));

  const startsTask = isActivePrinterJob(reportedStatus)
    && (previous.jobStatusSource === null || !isActivePrinterJob(priorJob)
      || (reportedStatus === 'preparing' && priorJob !== 'preparing'));
  const changesTaskName = filename && previous.filename && filename !== previous.filename;
  const generation = previous.jobGeneration;
  const hasGeneration = Number.isSafeInteger(generation) && generation > 0;
  if (startsTask || (previous.jobStatusSource !== null && (changesIdentity || restartsLayers || changesTaskName))) {
    // This generation identifies the local job boundary without exposing MQTT IDs.
    next.jobGeneration = hasGeneration && generation < Number.MAX_SAFE_INTEGER ? generation + 1 : 1;
    clearJobMetricObservations(next);
    next.filename = '';
    next.progress = null;
    next.layer = '';
    delete next.remainingMinutesRaw;
    delete next.remainingUpdatedAt;
    delete next.remainingStatus;
    delete next.mqttTaskId;
    delete next.mqttSubtaskId;
  } else if (isActivePrinterJob(reportedStatus) && !hasGeneration) {
    // An ongoing print can already have metrics from the cloud-known task.
    next.jobGeneration = 1;
  }

  if (reportedStatus) {
    nextStatus = mapTelemetryStatus({ gcode_state: data.gcode_state, gcode_file: filename }, next);
    next.status = nextStatus;
    next.jobStatus = nextStatus;
    next.jobStatusSource = 'mqtt';
    if (!isActivePrinterJob(nextStatus)) {
      clearJobMetricObservations(next);
    } else if (!clockMovedBackward && Number.isSafeInteger(now) && now > 0 && now <= 8.64e15
      && (!Number.isSafeInteger(next.jobStatusObservedAt) || previous.jobStatusSource !== 'mqtt'
        || nextStatus !== priorJob || now - next.jobStatusObservedAt >= HEARTBEAT_UPDATE_MS)) {
      // Use the last published job observation as the heartbeat, independently
      // of transport activity and changes to temperatures or measurements.
      next.jobStatusObservedAt = now;
    }
  }
  if (next.jobStatusSource !== null) {
    if (isActivePrinterJob(nextStatus)) {
      if (taskId !== null) next.mqttTaskId = taskId;
      if (subtaskId !== null) next.mqttSubtaskId = subtaskId;
    }
    if (progress !== null) {
      if (isActivePrinterJob(nextStatus) && (progress !== next.progress || !Number.isFinite(next.progressObservedAt))) {
        next.progressObservedAt = now;
      }
      next.progress = progress;
    }
    applyRemainingTime(next, data, nextStatus, now);
  }

  if (data.layer_num !== undefined) {
    const totalLayer = readLayerNumber(data.total_layer_num);
    next.layer = `${currentLayer === null ? '?' : currentLayer}`
      + `/${totalLayer ?? '?'}`;
  }

  applyTemperature(next, previous, data);

  if (data.cooling_fan_speed !== undefined) {
    const fan = toFiniteNumber(data.cooling_fan_speed);
    if (fan !== null) next.fan = Math.round((fan / 255) * 100);
  }
  if (data.spd_lvl !== undefined) {
    next.speed = SPEED_PERCENTAGES[data.spd_lvl] || 100;
  }
  if (filename && next.jobStatusSource !== null) next.filename = filename;

  if (data.ams && Array.isArray(data.ams.ams)) {
    next.ams = parseAms(data);
  } else if (data.ams === null) {
    next.ams = null;
  }

  // Coalesce identical reports while still advancing the last-seen time on a quiet print.
  const elapsed = now - previous.lastTelemetryAt;
  if (previous.connectionState === 'online' && elapsed >= 0 && elapsed < HEARTBEAT_UPDATE_MS
    && sameRenderedTelemetry(previous, next)) {
    return previous;
  }

  return next;
}

function sameRenderedTelemetry(previous, next) {
  const { lastTelemetryAt: _prevAt, ...prevRest } = previous;
  const { lastTelemetryAt: _nextAt, ...nextRest } = next;
  try {
    return JSON.stringify(prevRest) === JSON.stringify(nextRest);
  } catch {
    return false;
  }
}
