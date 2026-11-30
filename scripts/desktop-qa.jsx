import React, { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import PrinterWidget from '../src/components/PrinterWidget.jsx';
import CameraWorkspace from '../src/components/monitor/CameraWorkspace.jsx';
import { createElectronRuntime } from '../src/services/electron.js';
import '../src/index.css';

const count = Math.min(30, Math.max(1, Number(new URLSearchParams(location.search).get('devices')) || 30));
const printers = Array.from({ length: count }, (_, index) => ({
  dev_id: `QA_${index + 1}`, serialNumber: `QA_${index + 1}`,
  name: `模拟设备 ${String(index + 1).padStart(2, '0')}`, model: 'A1 mini',
  online: index % 5 !== 0, status: index % 5 === 0 ? 'offline' : 'printing',
  progress: (index * 7) % 100, timeLeft: '40 分钟', currentLayer: 20, totalLayers: 80,
}));
const runtime = createElectronRuntime();
const samples = [];
window.bambuQaSamples = samples;
const root = createRoot(document.getElementById('root'));
const render = (devices) => root.render(
  <Profiler id="monitor" onRender={(_id, phase, actualDuration) => samples.push({ phase, actualDuration })}>
    <PrinterWidget runtime={runtime} printers={devices} isPreviewMode onRefreshDevices={async () => {}} onUpdateIp={async () => {}} />
  </Profiler>,
);
window.bambuQaUpdate = (tick) => render(printers.map(printer => ({ ...printer, progress: (printer.progress + tick) % 100 })));
render(printers);

function CameraRecoveryHarness() {
  const [states, setStates] = useState({ QA_FRAME: { status: 'loading' } });
  return <div className="monitor-shell"><CameraWorkspace
    printers={[{ dev_id: 'QA_FRAME', name: 'QA camera', model: 'P1S' }]}
    streams={{ QA_FRAME: { success: true, mode: 'chamber-image-mjpeg', snapshotUrl: '/__qa/camera-frame' } }}
    imageStates={states}
    onImageStateChange={setStates}
    onRetry={() => { window.bambuQaCameraStats.parentRestarts += 1; }}
    onZoom={() => { window.bambuQaCameraStats.zooms += 1; }}
  /></div>;
}

window.bambuQaShowCamera = () => {
  // Simulate a visible camera card inside the always-hidden QA host only. The
  // production visibility-aware poller is separately tested with real timers.
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  window.IntersectionObserver = undefined;
  window.bambuQaCameraStats = { parentRestarts: 0, zooms: 0 };
  root.render(<CameraRecoveryHarness />);
};

window.bambuQaFocusCameraKey = (selector) => {
  const target = document.querySelector(selector);
  if (!(target instanceof HTMLElement)) return false;
  target.focus();
  if (document.activeElement !== target) return false;
  window.bambuQaCameraKey = null;
  target.addEventListener('keydown', (event) => setTimeout(() => {
    window.bambuQaCameraKey = { trusted: event.isTrusted, key: event.key, cancelled: event.defaultPrevented };
  }, 0), { once: true });
  return true;
};
