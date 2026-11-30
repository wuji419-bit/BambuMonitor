import { normalizeCloudPrinter, retireMqttJob } from './printerSync.js';

export const MQTT_RECONNECT_PERIOD_MS = 5000;
export const MQTT_RECONNECT_GRACE_MS = 45000;

function getConnectionSource(printer, mode) {
  if (mode === 'local' || mode === 'cloud') return mode;
  return printer.connectionMode ?? printer.statusSource ?? 'local';
}

function getConnectionLabel(source) {
  if (source === 'cloud') return '云端状态连接';
  return source === 'local' ? '本地连接' : '状态连接';
}

export function applyMqttReconnectingState(printer = {}) {
  const source = getConnectionSource(printer);
  return {
    ...retireMqttJob(normalizeCloudPrinter(printer)),
    connectionState: 'reconnecting',
    statusSource: source,
    connectionMode: source,
    errorMsg: `${getConnectionLabel(source)}中断，正在自动重连...`,
  };
}

export function applyMqttConnectedState(printer = {}, mode) {
  const source = getConnectionSource(printer, mode);
  const next = normalizeCloudPrinter(printer);
  return {
    ...next,
    status: next.jobStatus || 'connected',
    connectionState: 'online',
    statusSource: source,
    connectionMode: source,
    errorMsg: '',
  };
}

export function applyMqttDisconnectedState(printer = {}) {
  const source = getConnectionSource(printer);
  const next = retireMqttJob(normalizeCloudPrinter(printer));
  return {
    ...next,
    status: next.jobStatus || 'disconnected',
    connectionState: 'offline',
    statusSource: source,
    connectionMode: source,
    errorMsg: `${getConnectionLabel(source)}中断，自动重连失败，请检查网络或点击重连`,
  };
}

export function isReusableMqttConnectionStatus(status) {
  return !['error', 'disconnected'].includes(status);
}
