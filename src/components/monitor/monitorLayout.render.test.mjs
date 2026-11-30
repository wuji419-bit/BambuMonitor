import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('window mode controls are exposed only for native runtimes', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { default: MonitorShell } = await server.ssrLoadModule('/src/components/monitor/MonitorShell.jsx');
    const render = (mode, nativeWindow) => renderToStaticMarkup(React.createElement(MonitorShell, {
      mode, activeTab: 'devices', capabilities: { nativeWindow },
    }));
    for (const mode of ['full', 'compact']) {
      const html = render(mode, true);
      assert.match(html, /class="monitor-modes"[^>]*aria-label="窗口模式"/);
      assert.match(html, /aria-pressed="true"[^>]*>(?:总览|紧凑)<\/button>/);
      assert.match(html, />Mini<\/button>/);
    }
    const web = render('full', false);
    assert.doesNotMatch(web, /class="monitor-modes"|aria-label="窗口置顶"/);
    assert.match(web, /data-testid="camera-tab"/);
    assert.match(web, /aria-label="同步设备"/);
    assert.match(web, /aria-label="更多操作"/);
  } finally {
    await server.close();
  }
});

test('overview ranks attention before measured zero and pending cards without dropping devices', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { default: DeviceWorkspace } = await server.ssrLoadModule('/src/components/monitor/DeviceWorkspace.jsx');
    const { default: CompactMonitor } = await server.ssrLoadModule('/src/components/monitor/CompactMonitor.jsx');
    const { getPrinterPresentation, summarizePrinterPresentation } = await server.ssrLoadModule('/src/utils/printerPresentation.js');
    const now = Date.now();
    const fixtures = [
      { jobStatus: 'printing' },
      { jobStatus: 'idle' },
      { jobStatus: 'printing', progress: 0, progressObservedAt: now },
      { connectionState: 'offline' },
      { jobStatus: 'paused' },
    ];
    const devices = fixtures.map((fixture, index) => {
      const printer = {
        dev_id: `LAYOUT-${index}`, name: `Layout ${index}`, connectionState: 'online',
        lastTelemetryAt: now, jobStatusSource: 'mqtt', ...fixture,
      };
      return { printer, activity: getPrinterPresentation(printer, now) };
    });
    const render = (Component, list) => renderToStaticMarkup(React.createElement(Component, {
      devices: list, summary: summarizePrinterPresentation(list.map(({ activity }) => activity)), renderAction: () => null,
    }));
    const full = render(DeviceWorkspace, devices);
    const cards = [...full.matchAll(/<article [^>]*aria-label="Layout (\d+)"/g)].map((match) => Number(match[1]));
    assert.deepEqual(cards, [3, 4, 2, 0, 1]);
    assert.match(full, /class="device-grid"[^>]+data-current-layout="featured"/);
    assert.match(full, /data-feature="measured"[^>]*aria-label="Layout 2"/);
    assert.match(full, /aria-valuenow="0"/);
    assert.match(render(DeviceWorkspace, []), /正在同步设备并等待上报/);
    assert.match(render(DeviceWorkspace, [devices[2]]), /data-current-layout="single"/);
    const many = devices.concat(Array.from({ length: 25 }, (_, index) => {
      const activity = { ...devices[2].activity, key: `MORE-${index}`, displayName: `More ${index}` };
      return { printer: devices[2].printer, activity };
    }));
    assert.equal([...render(DeviceWorkspace, many).matchAll(/data-printer-card/g)].length, 30);
    const compact = render(CompactMonitor, devices);
    const rows = [...compact.matchAll(/<article [^>]*aria-label="Layout (\d+)"/g)].map((match) => Number(match[1]));
    assert.deepEqual(rows, [3, 4, 0, 1, 2]);
    assert.match(compact, /设备详情 Layout 3/);
  } finally {
    await server.close();
  }
});
