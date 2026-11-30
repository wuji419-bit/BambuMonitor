import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCameraAddressLabel, buildCameraCardPresentation, cameraFitReducer, cameraRetryLabel,
  cameraStartupPresentationState, formatCameraReceiptAge, nextCameraFit, shouldClearCameraZoom,
} from './cameraPresentation.js';

test('stale camera presentation reports elapsed frame age instead of ready', () => {
  const presentation = buildCameraCardPresentation({ imageState: { status: 'stale', lastFrameAt: 1000 }, now: 7000 });
  assert.equal(presentation.label, '画面中断');
  assert.match(presentation.message, /6 秒/);
  assert.equal(presentation.showRetry, true);
});

test('presents ready custom and automatic cameras truthfully', () => {
  const imageState = { status: 'ready' };
  const custom = buildCameraCardPresentation({ imageState, customUrl: 'http://camera' });
  assert.equal(custom.label, '自定义画面');
  assert.equal(custom.freshness, '更新情况未知');
  const image = buildCameraCardPresentation({ imageState });
  assert.equal(image.label, '有画面');
  assert.equal(image.freshness, '更新情况未知');
});

test('identifies a displayed snapshot even when a custom source was configured', () => {
  const snapshot = buildCameraCardPresentation({ imageState: { status: 'ready' }, isSnapshot: true, customUrl: 'http://camera' });
  assert.equal(snapshot.label, '快照');
  assert.equal(snapshot.freshness, undefined);
});

test('only an observed managed stream claims frames are updating', () => {
  const ready = buildCameraCardPresentation({ imageState: { status: 'ready' }, isMjpeg: true });
  assert.equal(ready.label, '画面更新中');
  assert.equal(ready.freshness, undefined);
  assert.equal(buildCameraCardPresentation({ imageState: { status: 'stale' }, isMjpeg: true }).label, '画面中断');
});

test('a backward wall clock cannot turn a stale timestamp into a fresh receipt', () => {
  const presentation = buildCameraCardPresentation({ imageState: { status: 'stale', lastFrameAt: 7000 }, now: 1000 });
  assert.equal(presentation.label, '画面中断');
  assert.doesNotMatch(presentation.message, /0 秒|刚刚/);
});

test('only a known receipt gets a localized age', () => {
  assert.equal(formatCameraReceiptAge(null, 500), '');
  assert.equal(formatCameraReceiptAge(500, 100), '');
  assert.equal(formatCameraReceiptAge(0, 500), '不到 1 秒前');
  assert.equal(formatCameraReceiptAge(500, 7300), '6 秒前');
  assert.equal(formatCameraReceiptAge(500, 120_500), '2 分钟前');
  assert.equal(formatCameraReceiptAge(500, 7_200_500), '2 小时前');
});

test('a new view uses startup feedback without inheriting another view’s observations', () => {
  assert.equal(cameraStartupPresentationState({ status: 'ready' }), undefined);
  assert.equal(cameraStartupPresentationState({ status: 'error', observedByMedia: true }), undefined);
  assert.equal(cameraStartupPresentationState({ status: 'stale', observedByMedia: true, lastFrameAt: 2000 }), undefined);
  assert.equal(cameraStartupPresentationState({ status: 'stale', lastFrameAt: 2000 })?.lastFrameAt, undefined);
  const startup = { status: 'error', message: '需要本地 IP 和访问码' };
  assert.equal(cameraStartupPresentationState(startup), startup);
});

test('presents pending, manual, error, and no-IP states', () => {
  assert.equal(buildCameraCardPresentation({ stream: { pending: true }, hasIp: true }).label, '连接中');
  assert.equal(buildCameraCardPresentation({ imageState: { status: 'manual', message: '请配置' }, hasIp: true }).label, '需配置');
  assert.deepEqual(buildCameraCardPresentation({ imageState: { status: 'error', message: '失败' }, hasIp: true }), { label: '无画面', message: '失败', showRetry: true });
  assert.equal(buildCameraCardPresentation({}).message, '需要本地 IP 才能自动打开');
});

test('presents preview cameras without offering a retry', () => {
  assert.deepEqual(buildCameraCardPresentation({
    imageState: { status: 'preview', message: '演示模式不连接真实摄像头' },
  }), {
    label: '演示',
    message: '演示模式不连接真实摄像头',
    showRetry: false,
  });
});

test('builds printer-specific retry labels', () => {
  assert.equal(cameraRetryLabel({ name: 'A1 mini' }), '重试 A1 mini 摄像头');
  assert.equal(cameraRetryLabel({}), '重试 未命名打印机 摄像头');
});

test('toggles fit and resets unknown values to contain', () => {
  assert.equal(nextCameraFit('contain'), 'cover');
  assert.equal(nextCameraFit('cover'), 'contain');
  assert.equal(nextCameraFit('unexpected'), 'contain');
});

test('preserves fit for the same camera and resets it for a new camera', () => {
  const cameraA = { imageKey: 'camera-a', fit: 'cover' };
  assert.equal(cameraFitReducer(cameraA, { type: 'sync', imageKey: 'camera-a' }), cameraA);
  assert.deepEqual(cameraFitReducer(cameraA, { type: 'sync', imageKey: 'camera-b' }), { imageKey: 'camera-b', fit: 'contain' });
});

test('camera fit reducer toggles contain and cover', () => {
  assert.deepEqual(cameraFitReducer({ imageKey: 'camera-a', fit: 'contain' }, { type: 'toggle' }), { imageKey: 'camera-a', fit: 'cover' });
  assert.deepEqual(cameraFitReducer({ imageKey: 'camera-a', fit: 'cover' }, { type: 'toggle' }), { imageKey: 'camera-a', fit: 'contain' });
});

test('clears selected zoom when key or printer is missing', () => {
  assert.equal(shouldClearCameraZoom({ selectedKey: '', printer: null, zoomState: null }), false);
  assert.equal(shouldClearCameraZoom({ selectedKey: 'camera-a', printer: null, zoomState: null }), true);
});

test('clears selected zoom when its image becomes non-zoomable', () => {
  assert.equal(shouldClearCameraZoom({ selectedKey: 'camera-a', printer: {}, zoomState: { canZoom: false } }), true);
});

test('retains a valid selected zoom', () => {
  assert.equal(shouldClearCameraZoom({ selectedKey: 'camera-a', printer: {}, zoomState: { canZoom: true } }), false);
});

test('Web camera labels use local-address presence without rendering the raw IP', () => {
  const printer = { ip: '192.168.1.143', hasLocalAddress: true };
  const webLabel = buildCameraAddressLabel(printer, { showRawAddress: false });
  assert.equal(webLabel, '已配置本地地址');
  assert.equal(webLabel.includes(printer.ip), false);
  assert.equal(buildCameraAddressLabel(printer, { showRawAddress: true }), 'IP 192.168.1.143');
});
