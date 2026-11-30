import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('the actual monitor header identifies the build version', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { default: MonitorShell } = await server.ssrLoadModule('/src/components/monitor/MonitorShell.jsx');
    const html = renderToStaticMarkup(React.createElement(MonitorShell, { mode: 'full', identityCopy: 'Test devices' }));
    assert.ok(html.includes(`BambuMonitor v${manifest.version}`), 'the visible header must distinguish the newly built version');
  } finally {
    await server.close();
  }
});

test('failed or stale snapshot cards keep their canvas and expose a usable retry control', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { default: CameraWorkspace } = await server.ssrLoadModule('/src/components/monitor/CameraWorkspace.jsx');
    for (const status of ['error', 'stale']) {
      const html = renderToStaticMarkup(React.createElement(CameraWorkspace, {
        printers: [{ dev_id: 'QA_CAMERA', name: 'Test camera', model: 'P1S' }],
        streams: { QA_CAMERA: { success: true, mode: 'chamber-image-mjpeg', snapshotUrl: '/frame' } },
        imageStates: { QA_CAMERA: { status, message: 'camera failed', lastFrameAt: 1000 } },
      }));
      assert.match(html, /<canvas/, `${status} canvas must remain mounted for recovery`);
      assert.match(html, /aria-label="重试 Test camera 摄像头"/, `${status} must expose the retry button instead of only a waiting label`);
    }
  } finally {
    await server.close();
  }
});

test('the actual monitor distinguishes a running job without a filename, unknown status and confirmed idle', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { default: PrinterWidget } = await server.ssrLoadModule('/src/components/PrinterWidget.jsx');
    const render = (properties) => {
      const printer = { dev_id: 'TEST', name: 'A2L02', model: 'A2L', ip: '192.0.2.94', connectionState: 'online', ...properties };
      const html = renderToStaticMarkup(React.createElement(PrinterWidget, { runtime: { kind: 'electron', capabilities: {} }, printers: [printer] }));
      return html.match(/<article class="device-card[\s\S]*?<\/article>/)?.[0] || '';
    };
    const unknown = render({});
    assert.match(unknown, /等待设备上报任务状态/);
    assert.doesNotMatch(unknown, /等待任务下发|闲置|aria-valuenow=/);
    const running = render({ status: 'printing', jobStatus: 'printing', progress: null });
    assert.match(running, /打印中/);
    assert.doesNotMatch(running, /等待任务下发|>0%|aria-valuenow=/);
    assert.match(render({ status: 'idle', jobStatus: 'idle' }), /设备空闲/);
    const cloud = render({ connectionMode: 'cloud', jobStatus: 'printing' });
    assert.match(cloud, /打印中/);
    assert.doesNotMatch(cloud, />0%/);
    assert.match(render({ jobStatus: 'printing', jobStatusSource: 'cloud' }), /云端状态：打印中/);
    assert.match(render({ jobStatus: 'printing', jobStatusSource: null, lastJobStatus: 'printing' }), /上次状态：打印中/);
  } finally {
    await server.close();
  }
});
