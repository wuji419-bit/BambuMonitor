import { ChevronDown } from 'lucide-react';
import { hasCloudStatus, hasPrinterLocalAddress } from '../../utils/printerIpPrompt';
import { DeviceLastReport } from './DeviceActivity';

function temperatureCopy(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return '';
  const temperature = Number(value);
  // Older inventory snapshots use zero as their initial temperature placeholder.
  return Number.isFinite(temperature) && temperature !== 0 ? `${Math.round(temperature)}°C` : '';
}

function trayColor(tray) {
  const raw = String(tray?.color || '').replace(/^#/, '').trim();
  return /^[\da-f]{6}(?:[\da-f]{2})?$/i.test(raw) ? `#${raw.slice(0, 6)}` : '#617184';
}

function trayRemaining(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? number : null;
}

export default function DeviceDetails({ printer, activity, showRawAddress, showLastReport = true, includeDiagnostics = false }) {
  const localAddress = hasPrinterLocalAddress(printer);
  const address = showRawAddress && printer.ip ? printer.ip
    : localAddress ? '已配置本地地址'
      : hasCloudStatus(printer) ? '未配置 · 用于摄像头或局域网直连' : '等待配置';
  const units = Array.isArray(printer.ams?.units) ? printer.ams.units : [];
  const active = units.find((unit) => unit.index === printer.ams.activeAmsIndex) || units[0];
  const humidity = active?.humidityRaw > 0 ? `湿度 ${active.humidityRaw}%`
    : active?.humidityIndex > 0 ? `湿度等级 ${active.humidityIndex}` : '';
  const activeRemaining = trayRemaining(active?.activeTray?.remain);
  const activeWeight = Number(active?.activeTray?.trayWeight);
  const trays = units.flatMap((unit, index) => (Array.isArray(unit?.trays) ? unit.trays : []).map((tray, slot) => ({
    color: trayColor(tray), remain: trayRemaining(tray?.remain), unit: unit.index ?? index, slot: tray?.id ?? slot, type: tray?.type,
  }))).slice(0, 8);
  const showAms = Boolean(trays.length || humidity || activeRemaining !== null);
  const temperatures = [['喷嘴', printer.temperature?.nozzle], ['热床', printer.temperature?.bed], ['腔温', printer.temperature?.chamber]];
  const legacyRemaining = typeof printer.timeLeft === 'string' && /^(?:\d+\s*(?:h|m|小时|分(?:钟)?)\s*)+$/u.test(printer.timeLeft.trim())
    && printer.remainingUpdatedAt == null && (activity.job === 'printing' || activity.job === 'paused' || activity.archived)
    ? printer.timeLeft.trim()
    : '';
  const telemetryIsArchived = activity.connection !== 'online';

  return (
    <details className="device-details">
      <summary aria-label={`设备详情 ${activity.displayName}`}>设备详情 <ChevronDown size={13} aria-hidden="true" /></summary>
      <div className="device-details__body">
        <dl className="device-details__facts">
          {includeDiagnostics && activity.taskName ? <div><dt>任务文件</dt><dd>{activity.taskName}</dd></div> : null}
          <div><dt>机型</dt><dd>{activity.model}</dd></div>
          <div><dt>局域网 IP</dt><dd>{address}</dd></div>
          {temperatures.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{temperatureCopy(value) || '待上报'}</dd></div>)}
          {activity.job === 'printing' && !activity.estimate && !legacyRemaining ? <div><dt>剩余估时</dt><dd>待上报</dd></div> : null}
          {legacyRemaining ? <div><dt>上次剩余（无时间戳）</dt><dd>{legacyRemaining}</dd></div> : null}
          {printer.layer && activity.job ? <div><dt>打印层</dt><dd>{printer.layer}</dd></div> : null}
          {printer.speed > 0 && activity.job ? <div><dt>速度</dt><dd>{printer.speed}%</dd></div> : null}
        </dl>
        {showLastReport && (activity.lastReport || (includeDiagnostics && activity.needsAttention)) ? <DeviceLastReport activity={activity} /> : null}
        {includeDiagnostics && printer.errorMsg ? <p className="device-card__error">{printer.errorMsg}</p> : null}
        {telemetryIsArchived && activity.lastReport ? <span className="device-details__note">温度与耗材来自缓存</span> : null}
        {showAms ? <div className="device-details__ams">
          <span>{['AMS', humidity, activeRemaining === null ? '' : `使用中余量 ${activeRemaining}%${activeWeight > 0 ? `（${Math.round(activeRemaining * activeWeight / 100)}g）` : ''}`].filter(Boolean).join(' · ')}</span>
          <div className="device-card__trays" aria-label="AMS 耗材">
            {trays.map(({ color, remain, unit, slot, type }) => (
              <span className="device-tray" key={`${unit}-${slot}`} title={`AMS ${unit} · 槽位 ${slot}${type ? ` · ${type}` : ''} · ${remain === null ? '余量未知' : `剩余 ${remain}%`}`}>
                <i style={{ background: color }} aria-hidden="true" />{remain === null ? '—' : `${remain}%`}
              </span>
            ))}
          </div>
        </div> : null}
      </div>
    </details>
  );
}
