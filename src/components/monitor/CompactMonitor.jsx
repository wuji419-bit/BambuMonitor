import { useId, useState } from 'react';
import DeviceActivity, { DeviceConnection, DeviceLastReport, DeviceName } from './DeviceActivity';
import DeviceDetails from './DeviceDetails';
import { DeviceListEmpty, DeviceSummary } from './DeviceWorkspace';

export default function CompactMonitor({ devices, summary, renderAction, showRawAddress }) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  const listId = useId();
  const attentionDevices = devices.filter(({ activity }) => activity.needsAttention);
  const visible = attentionOnly ? attentionDevices
    : [...attentionDevices, ...devices.filter(({ activity }) => !activity.needsAttention)];
  return (
    <section className="compact-monitor" aria-label="紧凑设备监控">
      <DeviceSummary summary={summary} attentionOnly={attentionOnly} controlsId={listId} compact
        onToggleAttention={() => setAttentionOnly((selected) => !selected)} />
      <div className="compact-list" id={listId} data-testid="compact-printer-list">
        {visible.length ? visible.map(({ printer, activity }, index) => {
          const { name, displayName, abbreviation, connection, job, tone, needsAttention, clockUncertain, archived } = activity;
          const showLastReport = clockUncertain || archived || (needsAttention && connection !== 'online');
          return (
            <article className="compact-row" key={activity.key || index} data-connection={connection}
              data-status={job || 'unknown'} data-attention={needsAttention} data-tone={tone} aria-label={displayName}>
              <div className="compact-row__identity">
                <DeviceName name={name} abbreviation={abbreviation} />
                <DeviceConnection activity={activity} />
              </div>
              <DeviceActivity activity={activity} mode="compact" />
              {showLastReport ? <DeviceLastReport activity={activity} /> : null}
              <footer className="compact-row__controls">
                <DeviceDetails printer={printer} activity={activity} showRawAddress={showRawAddress}
                  showLastReport={!showLastReport} includeDiagnostics />
                <div className="device-card__action">{renderAction(printer, activity)}</div>
              </footer>
            </article>
          );
        }) : <DeviceListEmpty attentionOnly={attentionOnly} />}
      </div>
    </section>
  );
}
