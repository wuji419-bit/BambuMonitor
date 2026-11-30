import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { presentPrintersForDisplay, summarizePrinterPresentation } from '../../utils/printerPresentation.js';

test('full, compact and Mini expose the same measured job, freshness and archived readings', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const h = React.createElement;
  const now = Date.UTC(2026, 10, 19, 8);
  const printer = {
    dev_id: 'QA_MEASURED',
    name: '同名前缀测试H2D01',
    connectionState: 'online',
    jobStatus: 'printing',
    jobStatusSource: 'mqtt',
    lastTelemetryAt: now,
    remainingUpdatedAt: now,
    remainingMinutesRaw: 403,
    progress: 0,
    ip: '192.0.2.12',
    temperature: { bed: 70 },
  };
  const archived = {
    ...printer, dev_id: 'QA_ARCHIVED', name: '同名前缀测试H2D02', jobStatusSource: null,
    lastJobStatus: 'printing', lastTelemetryAt: now - 10_000, progress: 48,
  };
  const cloud = {
    ...printer, dev_id: 'QA_CLOUD', name: 'Cloud job', connectionState: 'connecting',
    jobStatusSource: 'cloud', cloudOnline: true,
  };
  const connecting = { dev_id: 'QA_CONNECTING', name: 'Quiet printer', connectionState: 'connecting' };
  const devices = presentPrintersForDisplay([connecting, printer, archived, cloud], now);
  const summary = summarizePrinterPresentation(devices.map(({ activity }) => activity));
  const props = { devices, summary, showRawAddress: false, renderAction: () => null };
  try {
    const { default: Full } = await server.ssrLoadModule('/src/components/monitor/DeviceWorkspace.jsx');
    const { default: Compact } = await server.ssrLoadModule('/src/components/monitor/CompactMonitor.jsx');
    const { default: Mini } = await server.ssrLoadModule('/src/components/monitor/MiniMonitor.jsx');
    const { default: Activity } = await server.ssrLoadModule('/src/components/monitor/DeviceActivity.jsx');
    for (const [mode, html] of [
      ['full', renderToStaticMarkup(h(Full, props))],
      ['compact', renderToStaticMarkup(h(Compact, props))],
      ['mini', devices.map((_, pageIndex) => (
        renderToStaticMarkup(h(Mini, { ...props, isNativeWindow: false, pageIndex }))
      )).join('')],
    ]) {
      assert.match(html, /aria-valuenow="0"/, mode);
      assert.equal(html.match(/role="progressbar"/g)?.length, 1, mode);
      assert.match(html, /class="device-activity__value" aria-hidden="true"/, mode);
      assert.match(html, /同名前缀测试H2D<\/span><b>01<\/b>/, mode);
      assert.match(html, /同名前缀测试H2D<\/span><b>02<\/b>/, mode);
      assert.match(html, /上次状态：打印中 · 48%/, mode);
      assert.match(html, /设备上报 · 10 秒前/, mode);
      assert.match(html, /云端状态：打印中/, mode);
      assert.match(html, /进度待上报/, mode);
      assert.match(html, /class="activity-rail__ticks"/, mode);
      assert.match(html, /class="activity-rail__edge"/, mode);
      assert.match(html, /class="device-printing-illustration" aria-hidden="true"/, mode);
      assert.match(html, /class="device-printing-illustration__wall"/, mode);
      assert.match(html, /class="device-printing-illustration__trace"/, mode);
      assert.doesNotMatch(html, /192\.0\.2\.12/, mode);
      if (mode !== 'mini') {
        assert.match(html, /aria-label="设备详情 同名前缀测试H2D01"/, mode);
        assert.match(html, /1 台打印设备缺少估时/);
        assert.match(html, /预计最先完成/);
        assert.match(html, /已配置本地地址/);
        assert.match(html, /70°C/);
      }
      if (mode === 'full') {
        assert.match(html, /class="activity-rail__scale"[^>]*><span>0<\/span>.*<span>100%<\/span>/);
        const groups = [...html.matchAll(/data-printer-card[^>]+data-group="([^"]+)"/g)].map((match) => match[1]);
        assert.deepEqual(groups, ['current', 'current', 'quiet', 'quiet']);
      }
    }

    const [pending, measured] = presentPrintersForDisplay([cloud, { ...printer, progress: 100, remainingMinutesRaw: undefined }], now);
    const endpoints = renderToStaticMarkup(h(Activity, { activity: measured.activity }));
    assert.match(endpoints, /--activity-position:100%/);
    assert.match(endpoints, /aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"/);
    assert.doesNotMatch(endpoints, /device-activity__estimate/);

    const illustrations = renderToStaticMarkup(h('div', null, ['full', 'compact', 'mini'].map((mode) => (
      h(Activity, { key: mode, activity: pending.activity, mode })
    ))));
    const pathIds = Array.from(illustrations.matchAll(/<path id="([^"]+)" pathLength="1000"/g), ([, id]) => id);
    const references = Array.from(illustrations.matchAll(/<use class="device-printing-illustration__base" href="#([^"]+)"/g), ([, id]) => id);
    assert.equal(new Set(pathIds).size, 3);
    assert.deepEqual(references, pathIds);
    assert.doesNotMatch(illustrations, /role="progressbar"|aria-valuenow=/);
  } finally {
    await server.close();
  }
});
