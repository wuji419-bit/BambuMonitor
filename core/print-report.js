const NUMERIC_FIELDS = [
  'layer_num', 'nozzle_temper', 'bed_temper', 'chamber_temper',
  'cooling_fan_speed', 'spd_lvl',
];
const REMAINING_TIME_FIELDS = [
  'mc_remaining_time', 'remaining_time', 'remain_time', 'print_remaining_time', 'left_time',
];
const GCODE_JOB_STATUSES = new Map([
  ['RUNNING', 'printing'],
  ['PAUSE', 'paused'], ['PAUSED', 'paused'],
  ['IDLE', 'idle'],
  ['FINISH', 'finished'], ['FINISHED', 'finished'],
  ['FAILED', 'error'],
  ['PREPARE', 'preparing'], ['PREPARING', 'preparing'], ['SLICING', 'preparing'],
]);

export function getGcodeJobStatus(value) {
  if (typeof value !== 'string') return null;
  return GCODE_JOB_STATUSES.get(value.trim().toUpperCase()) ?? null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function readFiniteReading(value) {
  if (typeof value !== 'number' && !hasText(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function getPrintTaskId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (!hasText(value)) return null;

  const id = value.trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id) || /^(?:0+(?:-0+)*|none|null|undefined|unknown)$/i.test(id)) return null;
  return id;
}

export function getProgressPercent(value) {
  const percent = readFiniteReading(value);
  return percent !== null && percent >= 0 && percent <= 100 ? percent : null;
}

export function getRemainingMinutes(report) {
  for (const field of REMAINING_TIME_FIELDS) {
    const minutes = readFiniteReading(report[field]);
    if (minutes !== null && minutes >= 0) return minutes;
  }
  return null;
}

// A command reply can echo a filename or speed. Only status pushes and legacy
// reports without a command can supply telemetry to the monitor.
export function getPrintReport(payload) {
  if (!isRecord(payload)) return null;
  const report = Object.hasOwn(payload, 'print') ? payload.print : payload;
  if (!isRecord(report)) return null;
  if (report.command !== undefined && report.command !== 'push_status') return null;
  if (report.command === undefined && Object.hasOwn(report, 'result')) return null;

  const usable = getGcodeJobStatus(report.gcode_state) !== null
    || hasText(report.subtask_name) || hasText(report.gcode_file)
    || getPrintTaskId(report.task_id) !== null || getPrintTaskId(report.subtask_id) !== null
    || getProgressPercent(report.mc_percent) !== null
    || NUMERIC_FIELDS.some((field) => readFiniteReading(report[field]) !== null)
    || getRemainingMinutes(report) !== null
    || report.ams === null || Array.isArray(report.ams?.ams);
  return usable ? report : null;
}
