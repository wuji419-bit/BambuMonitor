import { useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Pin, PinOff } from 'lucide-react';
import { createMiniPage } from '../../utils/miniLayout';
import { miniSurfaceDragStyle, noDragRegionStyle } from '../../utils/windowDragRegions';
import DeviceActivity, { DeviceConnection, DeviceLastReport, DeviceName } from './DeviceActivity';

export default function MiniMonitor({
  devices,
  pageIndex,
  onPageCountChange,
  isAlwaysOnTop,
  isLocked,
  isNativeWindow,
  onToggleTop,
  onReturnFull,
}) {
  const stripRef = useRef(null);
  const [stripWidth, setStripWidth] = useState(0);

  useEffect(() => {
    const node = stripRef.current;
    if (!node) return undefined;
    const update = (width) => setStripWidth(Math.floor(width));
    update(node.getBoundingClientRect().width);
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const page = useMemo(
    () => createMiniPage(devices, stripWidth, pageIndex),
    [pageIndex, devices, stripWidth],
  );

  useEffect(() => {
    onPageCountChange(page.pageCount);
  }, [onPageCountChange, page.pageCount]);

  return <section
    className="mini-monitor"
    aria-label="超迷你监控"
    data-native={isNativeWindow}
    style={miniSurfaceDragStyle({ isLocked, isNativeWindow })}
  >
    <div className="mini-device-strip" ref={stripRef} style={{ '--mini-capacity': page.capacity }}>
      {page.devices.length > 0 ? page.devices.map(({ activity }, index) => (
        <article className="mini-device" key={activity.key || index} data-tone={activity.tone}
          data-connection={activity.connection} aria-label={activity.displayName}>
          <div className="mini-primary">
            <DeviceName name={activity.name} abbreviation={activity.abbreviation} />
            <DeviceConnection activity={activity} />
          </div>
          <div className="mini-status">
            <DeviceActivity activity={activity} mode="mini" pageScope={`${page.capacity}-${page.pageIndex}-${stripWidth}`} />
            {activity.clockUncertain || activity.archived || (activity.needsAttention && activity.connection !== 'online')
              ? <DeviceLastReport activity={activity} /> : null}
          </div>
        </article>
      )) : <div className="mini-empty">暂无设备</div>}
    </div>
    <div className="mini-actions" style={noDragRegionStyle()}>
      {isNativeWindow ? <button
        type="button"
        aria-label={isAlwaysOnTop ? '取消置顶' : '窗口置顶'}
        title={isAlwaysOnTop ? '取消置顶' : '窗口置顶'}
        aria-pressed={isAlwaysOnTop}
        onClick={onToggleTop}
      >
        {isAlwaysOnTop ? <PinOff size={14} /> : <Pin size={14} />}
      </button> : null}
      <button type="button" aria-label="返回完整模式" title="返回完整模式" onClick={onReturnFull}>
        <Maximize2 size={14} />
      </button>
    </div>
  </section>;
}
