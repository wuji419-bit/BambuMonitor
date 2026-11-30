import DeviceActivity, { DeviceConnection, DeviceLastReport, DeviceName } from './DeviceActivity';
import DeviceDetails from './DeviceDetails';

export default function DeviceCard({ printer, activity, renderAction, showRawAddress, group, feature }) {
  const { name, displayName, abbreviation, job, connection, tone, taskName, archived, needsAttention, clockUncertain } = activity;
  const showLastReport = clockUncertain || archived || (needsAttention && connection !== 'online');

  return (
    <article className="device-card" data-printer-card data-status={job || 'unknown'} data-connection={connection}
      data-tone={tone} data-attention={needsAttention} data-group={group} data-feature={feature} aria-label={displayName}>
      <header className="device-card__header">
        <DeviceName name={name} abbreviation={abbreviation} />
        <DeviceConnection activity={activity} />
      </header>
      <DeviceActivity activity={activity} mode={group === 'current' ? 'full' : 'compact'} />
      <div className="device-card__notes">
        {taskName ? <span className="device-task-name" title={taskName}>{taskName}</span> : null}
        {showLastReport ? <DeviceLastReport activity={activity} /> : null}
        {printer.errorMsg ? <p className="device-card__error">{printer.errorMsg}</p> : null}
      </div>
      <footer className="device-card__footer">
        <DeviceDetails printer={printer} activity={activity} showRawAddress={showRawAddress} showLastReport={!showLastReport} />
        <div className="device-card__action">{renderAction(printer, activity)}</div>
      </footer>
    </article>
  );
}
