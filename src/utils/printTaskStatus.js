import { getGcodeJobStatus } from '../../core/print-report.js';

const DRYING_PATTERNS = [
  /filament[_\s-]*dry/i,
  /drying/i,
  /dry[_\s-]*filament/i,
  /烘干/,
  /干燥/,
];

export function isFilamentDryingTask(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  return DRYING_PATTERNS.some((pattern) => pattern.test(text));
}

export function getPrintTaskName(data = {}, printer = {}) {
  const rawName = data.subtask_name || data.gcode_file || printer.filename || '';
  const parts = String(rawName).split(/[\\/]/);
  return parts[parts.length - 1] || String(rawName);
}

export function mapTelemetryStatus(data = {}, printer = {}) {
  const jobStatus = getGcodeJobStatus(data.gcode_state);
  const taskName = getPrintTaskName(data, printer);

  if (jobStatus === 'printing' && isFilamentDryingTask(taskName)) {
    return 'drying';
  }

  return jobStatus;
}
