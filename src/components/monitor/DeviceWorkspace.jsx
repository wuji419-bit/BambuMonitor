import { useId, useState } from 'react';
import { AlertCircle, Clock3 } from 'lucide-react';
import { formatEstimate } from '../../utils/printerPresentation';
import { DeviceName } from './DeviceActivity';
import DeviceCard from './DeviceCard';

export function DeviceSummary({ summary, attentionOnly, onToggleAttention, controlsId, compact = false }) {
  const { total, online, printing, attention, earliest, missingEstimates } = summary;
  const metrics = [['总设备', total], ['在线', online], ['打印中', printing]];
  return (
    <div className={`device-overview${compact ? ' device-overview--compact' : ''}`}>
      <div className="device-summary" aria-label="设备统计">
        {metrics.map(([label, value]) => (
          <span className="device-summary__metric" key={label}><small>{label}</small><strong>{value}</strong></span>
        ))}
        <button className="device-summary__metric device-summary__attention" type="button"
          aria-controls={controlsId} aria-pressed={attentionOnly} onClick={onToggleAttention}>
          <small>需关注</small><strong>{attention}</strong>
        </button>
      </div>
      {printing > 0 ? (
        <div className="device-forecast" aria-label="完工估时">
          {earliest ? <span className="device-forecast__soonest">
            <Clock3 size={14} aria-hidden="true" />
            <span>预计最先完成</span>
            <DeviceName name={earliest.name} abbreviation={earliest.abbreviation} />
            <b>{formatEstimate(earliest.estimate.minutes, compact)}</b>
          </span> : null}
          {missingEstimates ? <span className="device-forecast__missing">{missingEstimates} 台打印设备缺少估时</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function DeviceListEmpty({ attentionOnly }) {
  return <div className="device-empty" role="status">
    {attentionOnly ? <><AlertCircle size={16} aria-hidden="true" />当前没有需关注的设备</> : '正在同步设备并等待上报…'}
  </div>;
}

const DEVICE_GROUPS = [
  ['attention', '需关注'],
  ['current', '当前任务'],
  ['quiet', '其他设备'],
];

export default function DeviceWorkspace({ devices, summary, cloudOverviewCount, renderAction, showRawAddress }) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  const gridId = useId();
  const groups = { attention: [], current: [], quiet: [] };
  devices.forEach((device, index) => {
    const { activity } = device;
    const group = activity.needsAttention ? 'attention'
      : ['printing', 'preparing', 'drying'].includes(activity.job) ? 'current' : 'quiet';
    const feature = group !== 'current' ? undefined
      : Number.isFinite(activity.progress) ? 'measured'
        : activity.job === 'printing' ? 'pending' : 'active';
    groups[group].push({ ...device, feature, index });
  });
  const { current } = groups;
  const measured = current.filter(({ feature }) => feature === 'measured');
  groups.current = [...measured, ...current.filter(({ feature }) => feature !== 'measured')];
  let currentLayout = 'multiple';
  if (current.length === 1) currentLayout = 'single';
  if (current.length === 2) {
    currentLayout = measured.length === 1 && current.some(({ feature }) => feature === 'pending') ? 'featured' : 'pair';
  }

  // Keep cards keyed in one list so moving between groups preserves job animation state.
  const cards = DEVICE_GROUPS.flatMap(([group, label]) => {
    if (!groups[group].length || (attentionOnly && group !== 'attention')) return [];
    return [
      <h2 className="device-grid__heading" key={group}>{label}</h2>,
      ...groups[group].map(({ printer, activity, feature, index }) => (
        <DeviceCard key={activity.key || index} group={group} feature={feature} printer={printer} activity={activity}
          renderAction={renderAction} showRawAddress={showRawAddress} />
      )),
    ];
  });

  return (
    <section className="device-workspace" aria-label="设备工作区">
      <DeviceSummary summary={summary} attentionOnly={attentionOnly} controlsId={gridId}
        onToggleAttention={() => setAttentionOnly((selected) => !selected)} />
      {cloudOverviewCount > 0 ? (
        <p className="device-cloud-notice">{cloudOverviewCount} 台通过云端同步 · 本地 IP 用于摄像头和局域网直连</p>
      ) : null}
      <div className="device-grid" id={gridId} data-testid="device-grid" data-current-layout={currentLayout}>
        {cards.length ? cards : <DeviceListEmpty attentionOnly={attentionOnly} />}
      </div>
    </section>
  );
}
