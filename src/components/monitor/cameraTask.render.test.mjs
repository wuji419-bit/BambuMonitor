import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { presentPrintersForDisplay } from '../../utils/printerPresentation.js';

const now = 1_800_000_000_000;
let server;
let Wall;

before(async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  server = await createServer({ root, optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  ({ default: Wall } = await server.ssrLoadModule('/src/components/monitor/CameraWorkspace.jsx'));
});
after(async () => { await server?.close(); });

const makePrinter = (dev_id, options = {}) => ({
  dev_id, name: 'A2L', jobStatus: 'printing', jobStatusSource: 'mqtt', connectionState: 'online',
  lastTelemetryAt: now, remainingObservedAt: now, progressObservedAt: now, ...options,
});
const render = (props) => renderToStaticMarkup(React.createElement(Wall, props));
const card = (html, key) => html.match(new RegExp(`<section[^>]*data-camera-card="${key}"[\\s\\S]*?</section>`))?.[0] ?? '';

test('camera task readings follow their device through a reorder despite the same camera names', () => {
  const first = makePrinter('first', { progress: 0, remainingMinutesRaw: 0 });
  const second = makePrinter('second', { remainingMinutesRaw: 403 });
  const devices = presentPrintersForDisplay([first, second], now);
  const html = render({ devices: [...devices].reverse() });
  assert.ok(html.indexOf('data-camera-card="second"') < html.indexOf('data-camera-card="first"'));
  assert.match(card(html, 'first'), /打印中 0%/);
  assert.match(card(html, 'first'), /剩余 0 分/);
  assert.match(card(html, 'first'), /role="progressbar"[^>]*aria-label="A2L 任务进度"[^>]*aria-valuenow="0"/);
  assert.match(card(html, 'second'), /进度待上报/);
  assert.match(card(html, 'second'), /剩余 6 小时 43 分/);
  assert.doesNotMatch(card(html, 'second'), /role="progressbar"/);
});

test('camera task readings expire and keep paused, archived, and complete reports distinct', () => {
  const active = makePrinter('active', { progress: 37, remainingMinutesRaw: 403 });
  const paused = makePrinter('paused', { jobStatus: 'paused', progress: 45, remainingMinutesRaw: 403 });
  const offline = makePrinter('offline', { connectionState: 'offline', progress: 99, remainingMinutesRaw: 403 });
  const finished = makePrinter('finished', { jobStatus: 'finished', progress: 97 });
  const devices = presentPrintersForDisplay([active, paused, offline, finished], now + 10 * 60_000 + 1);
  const html = render({ devices });
  assert.match(card(html, 'active'), /打印中 37%/);
  assert.match(card(html, 'active'), /剩余时间待上报/);
  assert.match(card(html, 'paused'), /已暂停 45%/);
  assert.doesNotMatch(card(html, 'paused'), /剩余/);
  assert.match(card(html, 'offline'), /连接中断 · 上次状态：打印中/);
  assert.doesNotMatch(card(html, 'offline'), /剩余|aria-valuenow/);
  assert.match(card(html, 'finished'), /已完成/);
  assert.doesNotMatch(card(html, 'finished'), /100%<|aria-valuenow/);
});

test('printers-only callers retain order and show task readings after the original camera metadata', () => {
  const idle = makePrinter('idle', { jobStatus: 'idle' });
  const active = { dev_id: 'active', name: 'A2L', status: 'printing', progress: 37 };
  const cloud = makePrinter('cloud', { jobStatusSource: 'cloud', connectionState: 'connecting', cloudOnline: true });
  const html = render({ printers: [idle, active, cloud] });
  assert.ok(html.indexOf('data-camera-card="idle"') < html.indexOf('data-camera-card="active"'));
  assert.match(card(html, 'idle'), /设备空闲/);
  assert.match(card(html, 'active'), /camera-card__name[\s\S]*?camera-freshness[\s\S]*?打印中 37%/);
  assert.match(card(html, 'cloud'), /云端状态：打印中 · 进度待上报/);
  assert.match(card(html, 'cloud'), /剩余时间待上报/);
});
