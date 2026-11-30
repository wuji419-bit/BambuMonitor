const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const filename = join(__dirname, 'main.cjs');
const requireMain = createRequire(filename);
const source = readFileSync(filename, 'utf8');

function launch(...args) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    getLoginItemSettings: () => ({ openAtLogin: false }),
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
  const actions = [];
  let window;
  let tray;

  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.visible = options.show !== false;
      this.alwaysOnTop = options.alwaysOnTop;
      this.webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} });
      window = this;
    }
    static fromWebContents(sender) { return sender === window.webContents ? window : null; }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; actions.push('show'); }
    showInactive() { this.visible = true; actions.push('showInactive'); }
    setAlwaysOnTop(flag) { this.alwaysOnTop = flag; actions.push('setAlwaysOnTop'); }
    moveTop() { actions.push('moveTop'); }
    focus() { actions.push('focus'); this.emit('focus'); }
    loadURL() {}
    setOpacity() {}
    getBounds() { return { x: 0, y: 0, width: 400, height: 580 }; }
    getContentSize() { return [400, 580]; }
    setMinimumSize() {}
    setContentSize() { actions.push('resize'); }
  }

  class Tray extends EventEmitter {
    constructor() { super(); tray = this; }
    setToolTip() {}
    setContextMenu(menu) { this.menu = menu; }
  }

  const display = { workAreaSize: { width: 1280, height: 800 } };
  const modules = {
    electron: {
      app, BrowserWindow, ipcMain, Tray,
      screen: { getPrimaryDisplay: () => display, getDisplayMatching: () => display },
      globalShortcut: { register() {} },
      Menu: { buildFromTemplate: (template) => template },
      nativeImage: { createFromPath() {} },
    },
    './safe-console.cjs': { installSafeConsole() {} },
    './account-ipc.cjs': { registerAccountIpc() {} },
  };

  runInNewContext(source, {
    require: (name) => modules[name] || requireMain(name),
    __dirname, console, process: { argv: ['BambuMonitor.exe', ...args], platform: 'win32', env: {} },
  }, { filename });
  app.emit('ready');

  return {
    app, actions, window, tray,
    rendererInitialize(flag = true) {
      const event = { sender: window.webContents };
      ipcMain.emit('toggle-always-on-top', event, flag);
      ipcMain.emit('resize-me', event, { width: 340, height: 260 });
    },
  };
}

test('upgrade from a visible window renders without activation and defers the pin preference', () => {
  const { window, tray, actions, rendererInitialize } = launch('--show-inactive');
  assert.equal(window.isVisible(), false);
  assert.equal(window.alwaysOnTop, false);
  rendererInitialize();
  window.emit('ready-to-show');
  rendererInitialize();
  assert.deepEqual(actions, ['resize', 'showInactive', 'resize']);
  assert.equal(window.isVisible(), true);
  assert.equal(tray.menu[0].label, '隐藏窗口');
  assert.equal(window.alwaysOnTop, false);

  window.emit('focus');
  assert.equal(window.alwaysOnTop, true);
});

test('upgrade to the tray stays hidden after renderer setup and can be opened from the tray', () => {
  const { window, tray, actions, rendererInitialize } = launch('--start-in-tray');
  window.emit('ready-to-show');
  rendererInitialize();
  assert.deepEqual(actions, ['resize']);
  assert.equal(window.isVisible(), false);
  assert.equal(tray.menu[0].label, '显示窗口');

  tray.emit('click');
  assert.equal(window.isVisible(), true);
  assert.equal(window.alwaysOnTop, true);
  assert.ok(actions.includes('focus'));
});

test('a normal second launch wakes an upgrade instance without reopening at ready-to-show', () => {
  const { app, window, actions } = launch('--show-inactive');
  app.emit('second-instance');
  window.emit('ready-to-show');
  assert.equal(window.isVisible(), true);
  assert.equal(window.alwaysOnTop, true);
  assert.ok(actions.includes('focus'));
  assert.ok(!actions.includes('showInactive'));
});

test('ordinary startup still shows and pins the main window', () => {
  const { window, actions } = launch();
  assert.equal(window.isVisible(), true);
  assert.equal(window.alwaysOnTop, true);
  assert.ok(actions.includes('focus'));
});

test('Studio launch uses show-inactive by default, honors tray mode, and never raises an existing instance', () => {
  const first = launch('--studio-camera-printer=H2D');
  assert.equal(first.window.isVisible(), false);
  first.window.emit('ready-to-show');
  assert.ok(first.actions.includes('showInactive'));
  assert.ok(!first.actions.includes('focus'));

  const tray = launch('--start-in-tray', '--studio-camera-printer=H2D');
  tray.window.emit('ready-to-show');
  assert.equal(tray.window.isVisible(), false);
  tray.app.emit('second-instance', {}, ['BambuMonitor.exe', '--show-inactive', '--studio-camera-printer=H2D']);
  assert.equal(tray.window.isVisible(), false);
  assert.ok(!tray.actions.includes('focus'));
});
