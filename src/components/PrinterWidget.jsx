import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import MonitorShell from './monitor/MonitorShell';
import DeviceWorkspace from './monitor/DeviceWorkspace';
import CompactMonitor from './monitor/CompactMonitor';
import MiniMonitor from './monitor/MiniMonitor';
import CameraWorkspace from './monitor/CameraWorkspace';
import CameraZoom from './monitor/CameraZoom';
import SettingsSheet from './monitor/SettingsSheet';
import { electronEvents } from '../services/electron';
import {
  buildCameraStartPayload,
  buildPrinterCameraSource,
  buildServerCameraConfig,
  createDefaultCameraConfig,
  getCameraConfig,
  getCustomCameraUrl,
  getPrinterCameraKey,
  hasStudioCameraSupport,
  mergeCameraConfig,
  saveCameraConfig,
  STUDIO_CAMERA_SOURCE,
  takeStudioStartupPrinterName,
} from '../services/camera';
import { buildCameraZoomState } from '../utils/cameraZoom';
import { shouldClearCameraZoom } from '../utils/cameraPresentation';
import { mapWithConcurrency } from '../utils/asyncPool';
import { hasCloudStatus, hasPrinterLocalAddress, shouldPromptForPrinterIp } from '../utils/printerIpPrompt';
import {
  getWindowModeConfig,
  normalizeSavedWindowSize,
  readWindowSizeMap,
  updateWindowSizeMap,
  WINDOW_SIZE_STORAGE_KEY,
} from '../utils/windowModes';
import {
  getPrinterConnectionState,
  presentPrintersForDisplay,
  summarizePrinterPresentation,
} from '../utils/printerPresentation';
import {
  shouldRestartCameraAfterImageError,
  usesCameraStartupTimeout,
} from '../utils/cameraFrame';
import {
  buildInitialCameraState,
  activateCameraWorkspace,
  cameraStartErrorState,
  cameraStartResultState,
  cleanupCameraWorkspace,
  createCameraWorkspaceLifecycle,
  createStudioStartupSelection,
  getCameraRetryDelay,
  getCurrentCameraState,
  isCameraSourceRetryable,
  scheduleCameraWallReveal,
  startCameraOperation,
  stopCameraOperation,
  stopCameraWorkspaceSources,
} from '../utils/cameraStartup';
import {
  buildIntegrationSnippet,
  buildServerNotificationConfig,
  createDefaultNotificationConfig,
  getNotificationConfig,
  getTestNotificationError,
  mergeNotificationConfig,
  saveNotificationConfig,
  sendTestNotification,
} from '../services/notifications';
import { isValidPrinterAddress, normalizePrinterAddress } from '../utils/printerAddress';
import { applySettingsTransaction, updateServerSettingsWhenReady } from '../utils/settingsTransaction';
import { getPreviewViewMode, shouldLoadServerSettings } from '../utils/previewMode';
import { legacySurfaceDragStyle } from '../utils/windowDragRegions';

const interactive = {
  WebkitAppRegion: 'no-drag',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  cursor: 'pointer',
};

const VIEW_MODE_KEY = 'bambu_widget_view_mode';
const ALWAYS_ON_TOP_KEY = 'bambu_widget_always_on_top';
const OPACITY_KEY = 'bambu_widget_opacity';
const MINI_ROTATE_MS = 3000;
const DIALOG_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function getDialogFocusables(dialog) {
  if (!dialog) return [];
  return [...dialog.querySelectorAll(DIALOG_FOCUSABLE_SELECTOR)]
    .filter((element) => !element.closest('[inert]') && element.getClientRects().length > 0);
}

function isCloudOverview(printer) {
  return !hasPrinterLocalAddress(printer) && hasCloudStatus(printer);
}

function formatDeviceSyncTime(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return '尚未同步设备';
  return `设备同步于 ${new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

async function copyTextToClipboard(text) {
  if (navigator?.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  document.body.removeChild(textarea);

  if (!copied) {
    throw new Error('当前系统阻止了剪贴板写入');
  }
}

export default function PrinterWidget({
  runtime,
  printers,
  isPreviewMode = false,
  onUpdateIp,
  onReconnect,
  onRefreshDevices,
  isRefreshingDevices = false,
  lastDeviceSyncAt = 0,
  deviceSyncError = '',
  onSignOut,
  onAccountsEmpty,
}) {
  const capabilities = runtime?.capabilities || {};
  const isElectron = runtime?.kind === 'electron';
  const loadsServerSettings = shouldLoadServerSettings(capabilities, isPreviewMode);
  const [isLocked, setIsLocked] = useState(false);
  const [viewMode, setViewMode] = useState(() => (
    isPreviewMode
      ? getPreviewViewMode(window.location.search)
      : capabilities.nativeWindow
        ? (localStorage.getItem(VIEW_MODE_KEY) || 'full')
        : 'full'
  ));
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(() => (
    capabilities.nativeWindow && localStorage.getItem(ALWAYS_ON_TOP_KEY) !== 'false'
  ));
  const [windowOpacity, setWindowOpacityState] = useState(() => {
    if (!capabilities.nativeWindow) return 1;
    const stored = Number(localStorage.getItem(OPACITY_KEY));
    return Number.isFinite(stored) && stored >= 0.5 && stored <= 1 ? stored : 1;
  });
  const [miniPageIndex, setMiniPageIndex] = useState(0);
  const [miniPageCount, setMiniPageCount] = useState(1);
  const [ipDialog, setIpDialog] = useState(null);
  const [ipDialogError, setIpDialogError] = useState('');
  const [submittingIp, setSubmittingIp] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsReady, setSettingsReady] = useState(() => !loadsServerSettings);
  const [notificationConfig, setNotificationConfig] = useState(() => createDefaultNotificationConfig());
  const [notificationFeedback, setNotificationFeedback] = useState('');
  const [testingTargetId, setTestingTargetId] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [startupCameraRevealKey, setStartupCameraRevealKey] = useState('');
  const [cameraConfig, setCameraConfig] = useState(() => createDefaultCameraConfig());
  const [cameraStreams, setCameraStreams] = useState({});
  const [cameraImageStates, setCameraImageStates] = useState({});
  const [cameraZoomKey, setCameraZoomKey] = useState('');
  const [cameraFeedback, setCameraFeedback] = useState('');
  const [startupEnabled, setStartupEnabledState] = useState(false);
  const [startupFeedback, setStartupFeedback] = useState('');
  const cameraWallOpenRef = useRef(false);
  const cameraGridRef = useRef(null);
  const hasAutoOpenedCameraRef = useRef(false);
  const cameraRetryAttemptsRef = useRef({});
  const cameraRetryTimersRef = useRef({});
  const cameraZoomOriginKeyRef = useRef('');
  const restartCameraRef = useRef(null);
  const cameraLifecycleRef = useRef(null);
  if (!cameraLifecycleRef.current) cameraLifecycleRef.current = createCameraWorkspaceLifecycle();
  const studioStartupRef = useRef(null);
  if (!studioStartupRef.current) studioStartupRef.current = createStudioStartupSelection(takeStudioStartupPrinterName);
  const nativeModeRef = useRef(viewMode);
  const submittingIpRef = useRef(submittingIp);
  const settingsDialogRef = useRef(null);
  const ipDialogRef = useRef(null);

  const isCompact = viewMode === 'compact';
  const isMini = viewMode === 'mini';
  const studioCameraSupported = !isPreviewMode && hasStudioCameraSupport(runtime);
  const cameraSources = useMemo(() => printers.map((printer) => buildPrinterCameraSource(runtime, cameraConfig, printer, { preview: isPreviewMode }))
    .filter(({ key }) => key), [printers, runtime, cameraConfig, isPreviewMode]);
  const cameraSourceKey = JSON.stringify(cameraSources);
  const visibleCameras = Object.fromEntries(cameraSources.map((source) => [source.key,
    getCurrentCameraState(source, cameraStreams[source.key], cameraImageStates[source.key]),
  ]));
  const zoomPrinter = cameraZoomKey ? printers.find((printer) => getPrinterCameraKey(printer) === cameraZoomKey) : null;
  const zoomCamera = visibleCameras[cameraZoomKey];
  const zoomState = cameraZoomKey ? buildCameraZoomState({ key: cameraZoomKey, printer: zoomPrinter, ...zoomCamera, purpose: 'zoom' }) : null;
  const zoomClearNeeded = shouldClearCameraZoom({
    selectedKey: cameraZoomKey, printer: zoomPrinter, zoomState,
    keepOpen: zoomState?.isStudioSource || zoomCamera?.stream?.pending,
  });
  const isCameraZoomActive = Boolean(cameraZoomKey && !zoomClearNeeded);
  const nativeMode = isCameraZoomActive ? 'zoom' : (cameraOpen ? 'full' : viewMode);
  const activeDialog = ipDialog ? 'ip' : (settingsOpen ? 'settings' : '');
  const isFullPanel = !cameraOpen && !settingsOpen && !ipDialog && !isMini && !isCompact;
  const [presentationTick, advancePresentationTick] = useState(0);
  useEffect(() => {
    const clock = setInterval(() => advancePresentationTick((tick) => tick + 1), 15_000);
    return () => clearInterval(clock);
  }, []);
  // The tick refreshes countdowns, and new telemetry samples the clock when it renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const devices = useMemo(() => presentPrintersForDisplay(printers), [printers, presentationTick]);
  const displayPrinters = useMemo(() => devices.map(({ printer }) => printer), [devices]);
  const summary = summarizePrinterPresentation(devices.map(({ activity }) => activity));
  const onlineCount = summary.online;
  const reconnectingCount = summary.reconnecting;
  const cloudOverviewCount = displayPrinters.filter((printer) => isCloudOverview(printer)).length;
  const deviceSyncCopy = deviceSyncError
    ? `同步失败：${deviceSyncError}`
    : (isRefreshingDevices ? '正在同步设备...' : formatDeviceSyncTime(lastDeviceSyncAt));
  cameraWallOpenRef.current = cameraOpen;
  nativeModeRef.current = nativeMode;
  submittingIpRef.current = submittingIp;

  const updateCameraState = (key, nextState, operation) => {
    const isCurrent = () => cameraWallOpenRef.current && cameraLifecycleRef.current.isCurrent(operation);
    if (!isCurrent()) return;
    setCameraStreams((prev) => isCurrent() ? { ...prev, [key]: nextState.stream } : prev);
    setCameraImageStates((prev) => isCurrent() ? { ...prev, [key]: nextState.imageState } : prev);
  };

  const restartCameraSource = async (sourceOrKey) => {
    let sources = [];
    try {
      sources = JSON.parse(cameraSourceKey);
    } catch {
      sources = [];
    }
    const source = typeof sourceOrKey === 'string'
      ? sources.find((item) => item.key === sourceOrKey)
      : sourceOrKey;
    const lifecycle = cameraLifecycleRef.current;
    const generation = lifecycle.capture();
    if (!source?.key || generation === null || !cameraWallOpenRef.current || !lifecycle.isDesiredSource(source)) return;

    const initialState = buildInitialCameraState(source);
    if (!initialState) return;

    if (!initialState.shouldStart) {
      if (initialState.stream.mode === 'custom' && !/^(?:blob|data):/i.test(source.customUrl)) {
        const hashAt = source.customUrl.indexOf('#');
        const base = hashAt < 0 ? source.customUrl : source.customUrl.slice(0, hashAt);
        const hash = hashAt < 0 ? '' : source.customUrl.slice(hashAt);
        const separator = base.includes('?') ? '&' : '?';
        updateCameraState(source.key, {
          stream: { success: true, url: `${base}${separator}bambuRetry=${Date.now()}${hash}`, mode: 'custom' },
          imageState: { status: 'loading' },
        }, generation);
      } else {
        updateCameraState(source.key, initialState, generation);
      }
      return;
    }

    const { operation, previous } = lifecycle.beginSource(source.key);
    updateCameraState(source.key, initialState, operation);
    const stopped = stopCameraOperation(runtime.camera, previous);
    if (source.source === STUDIO_CAMERA_SOURCE && previous) {
      await stopped;
      if (!lifecycle.isCurrent(operation)) return;
    }
    try {
      const result = await startCameraOperation(
        runtime.camera, operation, buildCameraStartPayload(runtime, source),
        { label: source.name || source.key },
      );
      const state = cameraStartResultState(result, source);
      if (source.source === STUDIO_CAMERA_SOURCE && !state.stream.success) void stopCameraOperation(runtime.camera, operation);
      updateCameraState(source.key, state, operation);
    } catch (error) {
      updateCameraState(source.key, cameraStartErrorState(error, source), operation);
    }
  };

  useEffect(() => {
    restartCameraRef.current = restartCameraSource;
  });

  const clearCameraRetryTimer = useCallback((key) => {
    const timer = cameraRetryTimersRef.current[key];
    if (timer) window.clearTimeout(timer);
    delete cameraRetryTimersRef.current[key];
  }, []);

  const scheduleCameraRetry = useCallback((key) => {
    if (!key || cameraRetryTimersRef.current[key]) return;
    const attempt = cameraRetryAttemptsRef.current[key] || 0;
    const delay = getCameraRetryDelay(attempt);
    if (delay === null) return;

    cameraRetryAttemptsRef.current[key] = attempt + 1;
    cameraRetryTimersRef.current[key] = window.setTimeout(() => {
      delete cameraRetryTimersRef.current[key];
      restartCameraRef.current?.(key);
    }, delay);
  }, []);

  const retryCamera = useCallback((printer) => {
    const key = getPrinterCameraKey(printer);
    if (!key) return;
    clearCameraRetryTimer(key);
    cameraRetryAttemptsRef.current[key] = 0;
    restartCameraRef.current?.(key);
  }, [clearCameraRetryTimer]);

  const closeCameraZoom = useCallback(() => setCameraZoomKey(''), []);
  const openCameraZoom = useCallback((key) => {
    cameraZoomOriginKeyRef.current = key;
    setCameraZoomKey(key);
  }, []);

  const openCameraWorkspace = useCallback(() => {
    setViewMode('full');
    setCameraOpen(true);
  }, []);

  const persistWindowBounds = useCallback((bounds) => {
    const mode = nativeModeRef.current;
    const normalized = normalizeSavedWindowSize(mode, bounds);
    if (!normalized) return;
    const current = readWindowSizeMap(localStorage.getItem(WINDOW_SIZE_STORAGE_KEY));
    localStorage.setItem(
      WINDOW_SIZE_STORAGE_KEY,
      JSON.stringify(updateWindowSizeMap(current, mode, normalized)),
    );
  }, []);

  useEffect(() => {
    if (!capabilities.nativeWindow) return undefined;
    const offLock = electronEvents.onLockStatusChanged((locked) => setIsLocked(locked));
    const offTop = electronEvents.onAlwaysOnTopChanged((flag) => setIsAlwaysOnTop(Boolean(flag)));
    const offOpacity = electronEvents.onWindowOpacityChanged((opacity) => {
      const next = Number(opacity);
      if (Number.isFinite(next)) setWindowOpacityState(next);
    });
    return () => {
      offLock();
      offTop();
      offOpacity();
    };
  }, [capabilities.nativeWindow]);

  useEffect(() => {
    if (!['full', 'compact', 'mini'].includes(viewMode)) {
      setViewMode('full');
      return;
    }
    if (capabilities.nativeWindow) localStorage.setItem(VIEW_MODE_KEY, viewMode);
  }, [capabilities.nativeWindow, viewMode]);

  useEffect(() => {
    if (!capabilities.nativeWindow) return;
    localStorage.setItem(ALWAYS_ON_TOP_KEY, String(isAlwaysOnTop));
    runtime.window.setAlwaysOnTop(isAlwaysOnTop);
  }, [capabilities.nativeWindow, isAlwaysOnTop, runtime]);

  useEffect(() => {
    if (!capabilities.nativeWindow) return;
    localStorage.setItem(OPACITY_KEY, String(windowOpacity));
    runtime.window.setOpacity(windowOpacity);
  }, [capabilities.nativeWindow, runtime, windowOpacity]);

  useEffect(() => {
    setMiniPageIndex((current) => current % Math.max(1, miniPageCount));
    if (!isMini || miniPageCount <= 1) return undefined;
    const timer = setInterval(() => {
      setMiniPageIndex((current) => (current + 1) % miniPageCount);
    }, MINI_ROTATE_MS);
    return () => clearInterval(timer);
  }, [isMini, miniPageCount]);

  useEffect(() => {
    if (!loadsServerSettings) {
      setSettingsReady(true);
      setNotificationConfig(getNotificationConfig());
      const local = getCameraConfig();
      setCameraConfig(studioCameraSupported ? local : buildServerCameraConfig(local));
      return undefined;
    }

    let cancelled = false;
    setSettingsReady(false);
    setSettingsOpen(false);
    runtime.settings.get()
      .then((result) => {
        if (cancelled) return;
        if (!result?.success) throw new Error(result?.error || '读取设置失败');
        setCameraConfig((current) => buildServerCameraConfig(mergeCameraConfig(current, result.settings?.camera)));
        setNotificationConfig((current) => mergeNotificationConfig(current, result.settings?.notifications));
        setSettingsReady(true);
      })
      .catch((error) => {
        if (!cancelled) setNotificationFeedback(error?.message || '读取设置失败');
      });
    return () => { cancelled = true; };
  }, [loadsServerSettings, runtime, studioCameraSupported]);

  useEffect(() => {
    if (!capabilities.startup) return undefined;

    let cancelled = false;
    runtime.startup.getStartupEnabled()
      .then((result) => {
        if (!cancelled && result?.success) {
          setStartupEnabledState(Boolean(result.enabled));
        }
      })
      .catch((error) => {
        if (!cancelled) setStartupFeedback(error?.message || '读取开机启动状态失败');
      });

    return () => {
      cancelled = true;
    };
  }, [capabilities.startup, runtime]);

  useEffect(() => {
    if (!studioCameraSupported || !runtime?.accounts || !lastDeviceSyncAt || settingsOpen) return undefined;
    return studioStartupRef.current.run(printers, (studioPrinterKey, { openWorkspace }) => {
      const saved = getCameraConfig();
      if (saved.studioPrinterKey !== studioPrinterKey) {
        try {
          saveCameraConfig({ studioPrinterKey }, { studioBindingOnly: true });
        } catch {
          return; // Do not apply a startup selection that could not be persisted.
        }
      }
      setCameraConfig((current) => mergeCameraConfig(current, { studioPrinterKey }));
      if (saved.autoOpen) hasAutoOpenedCameraRef.current = true;
      // This changes the App page only, preserving the saved monitor layout and leaving focus alone.
      if (openWorkspace) {
        setStartupCameraRevealKey(studioPrinterKey);
        setCameraOpen(true);
      }
    });
  }, [lastDeviceSyncAt, printers, runtime, settingsOpen, studioCameraSupported]);

  useEffect(() => {
    if (!startupCameraRevealKey || !cameraOpen || isCameraZoomActive || !cameraGridRef.current) return undefined;
    return scheduleCameraWallReveal(cameraGridRef.current, startupCameraRevealKey, {
      onDone: () => setStartupCameraRevealKey(''),
    });
  }, [cameraOpen, isCameraZoomActive, startupCameraRevealKey]);

  useEffect(() => {
    if (!cameraConfig.autoOpen) {
      hasAutoOpenedCameraRef.current = false;
      return;
    }
    // Auto-open once per session on the first non-empty device list; later
    // inventory changes must not hijack a workspace the user switched away from.
    if (hasAutoOpenedCameraRef.current || printers.length === 0) return;
    hasAutoOpenedCameraRef.current = true;
    openCameraWorkspace();
  }, [cameraConfig.autoOpen, openCameraWorkspace, printers.length]);

  useEffect(() => {
    if (cameraOpen) return;
    closeCameraZoom();
  }, [cameraOpen, closeCameraZoom]);

  useEffect(() => {
    if (!zoomClearNeeded) return;
    closeCameraZoom();
  }, [zoomClearNeeded, closeCameraZoom]);

  useEffect(() => {
    if (isCameraZoomActive || !cameraOpen || !cameraZoomOriginKeyRef.current) return undefined;
    const originKey = cameraZoomOriginKeyRef.current;
    const frame = requestAnimationFrame(() => {
      const cards = document.querySelectorAll('[data-camera-card]');
      const card = [...cards].find((element) => element.getAttribute('data-camera-card') === originKey);
      const zoomButton = card?.querySelector('.camera-media__zoom');
      const grid = document.querySelector('[data-testid="camera-grid"]');
      const cameraTab = document.querySelector('[data-testid="camera-tab"]');
      const target = zoomButton instanceof HTMLElement
        ? zoomButton
        : grid instanceof HTMLElement
          ? grid
          : cameraTab instanceof HTMLElement
            ? cameraTab
            : document.querySelector('.monitor-actions button');
      if (target instanceof HTMLElement) target.focus();
      cameraZoomOriginKeyRef.current = '';
    });
    return () => cancelAnimationFrame(frame);
  }, [cameraOpen, isCameraZoomActive]);

  useEffect(() => {
    if (!isCameraZoomActive || activeDialog) return undefined;

    const closeOnEscape = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closeCameraZoom();
    };

    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [activeDialog, closeCameraZoom, isCameraZoomActive]);

  useEffect(() => {
    if (!activeDialog) return undefined;
    const dialog = activeDialog === 'ip' ? ipDialogRef.current : settingsDialogRef.current;
    if (!dialog) return undefined;

    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const shell = dialog.closest('.monitor-shell');
    const legacySurface = dialog.closest('.monitor-legacy-surface');
    const inertTargets = [
      shell?.querySelector('.monitor-appbar'),
      shell?.querySelector('.monitor-tabs'),
      ...[...(legacySurface?.children || [])]
        .filter((child) => !child.classList.contains('monitor-modal-backdrop')),
    ].filter(Boolean);
    const inertState = inertTargets.map((element) => ({
      element,
      wasInert: element.hasAttribute('inert'),
      ariaHidden: element.getAttribute('aria-hidden'),
    }));

    inertTargets.forEach((element) => {
      element.inert = true;
      element.setAttribute('inert', '');
      element.setAttribute('aria-hidden', 'true');
    });

    const focusFrame = requestAnimationFrame(() => {
      const target = dialog.querySelector('[autofocus]')
        || getDialogFocusables(dialog)[0]
        || dialog;
      target.focus();
    });

    const handleDialogKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (activeDialog === 'settings') {
          setSettingsOpen(false);
        } else if (!submittingIpRef.current) {
          setIpDialog(null);
          setIpDialogError('');
        }
        return;
      }
      if (event.key !== 'Tab') return;

      const focusables = getDialogFocusables(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleDialogKeyDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleDialogKeyDown);
      inertState.forEach(({ element, wasInert, ariaHidden }) => {
        element.inert = wasInert;
        if (wasInert) element.setAttribute('inert', '');
        else element.removeAttribute('inert');
        if (ariaHidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', ariaHidden);
      });
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [activeDialog]);

  useEffect(() => {
    const lifecycle = cameraLifecycleRef.current;
    if (!cameraOpen) {
      lifecycle.invalidate();
      return undefined;
    }
    activateCameraWorkspace({ lifecycle, cameraWallOpenRef });
    return () => { void stopCameraWorkspaceSources(lifecycle, runtime.camera); };
  }, [cameraOpen, runtime]);

  useEffect(() => () => {
    void cleanupCameraWorkspace({
      lifecycle: cameraLifecycleRef.current,
      cameraWallOpenRef,
      cameraRetryTimersRef,
      cameraRetryAttemptsRef,
      restartCameraRef,
      clearTimeoutImpl: window.clearTimeout.bind(window),
      camera: runtime.camera,
    });
  }, [runtime]);

  useEffect(() => {
    if (!cameraOpen) return;
    const lifecycle = cameraLifecycleRef.current;
    const generation = lifecycle.capture();
    if (generation === null) return;
    const sources = JSON.parse(cameraSourceKey).filter(({ key }) => key);
    const { changed, removed, retired } = lifecycle.updateSources(sources);
    if (!changed.length && !removed.length) return;

    for (const key of [...removed, ...changed.map((source) => source.key)]) {
      clearCameraRetryTimer(key);
      delete cameraRetryAttemptsRef.current[key];
    }
    setCameraFeedback('');
    const initialStreams = {};
    const initialImageStates = {};
    const startableSources = [];
    for (const source of changed) {
      const state = buildInitialCameraState(source);
      if (source.preview) {
        initialStreams[state.key] = { success: false, error: '演示模式不连接真实摄像头' };
        initialImageStates[state.key] = { status: 'preview', message: '演示模式不连接真实摄像头' };
      } else {
        initialStreams[state.key] = state.stream;
        initialImageStates[state.key] = state.imageState;
        if (state.shouldStart) startableSources.push(source);
      }
    }
    const applyChanges = (current, initial) => {
      const next = { ...current, ...initial };
      for (const key of removed) delete next[key];
      return next;
    };
    setCameraStreams((current) => applyChanges(current, initialStreams));
    setCameraImageStates((current) => applyChanges(current, initialImageStates));

    Promise.all(retired.map((operation) => stopCameraOperation(runtime.camera, operation)))
      .then(() => mapWithConcurrency(startableSources, 2, async (source) => {
        if (lifecycle.isCurrent(generation) && lifecycle.isDesiredSource(source)) {
          await restartCameraRef.current?.(source);
        }
      })).catch((error) => {
        if (lifecycle.isCurrent(generation)) setCameraFeedback(error?.message || '摄像头启动失败');
      });
  }, [cameraOpen, cameraSourceKey, clearCameraRetryTimer, runtime]);

  useEffect(() => {
    if (cameraOpen) return undefined;
    Object.values(cameraRetryTimersRef.current).forEach((timer) => window.clearTimeout(timer));
    cameraRetryTimersRef.current = {};
    cameraRetryAttemptsRef.current = {};
    setCameraStreams({});
    setCameraImageStates({});
    return undefined;
  }, [cameraOpen, runtime]);

  useEffect(() => {
    if (!cameraOpen) return undefined;

    const timers = Object.entries(cameraStreams)
      .filter(([, stream]) => usesCameraStartupTimeout(stream))
      .map(([key, stream]) => window.setTimeout(() => {
        setCameraImageStates((prev) => {
          if (prev[key]?.status === 'ready') return prev;
          return {
            ...prev,
            [key]: {
              status: 'error',
              message: stream.mode === 'custom'
                ? '自定义摄像头地址没有返回画面'
                : '自动摄像头没有返回画面，可在设置里填写 MJPEG 或快照 URL',
            },
          };
        });
      }, 8000));

    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [cameraOpen, cameraStreams]);

  useEffect(() => {
    if (!cameraOpen) return undefined;

    let sources = [];
    try {
      sources = JSON.parse(cameraSourceKey);
    } catch {
      sources = [];
    }
    const retryableKeys = new Set(sources
      .filter(isCameraSourceRetryable)
      .map((source) => source.key));

    Object.entries(cameraImageStates).forEach(([key, imageState]) => {
      if (imageState?.status === 'ready') {
        clearCameraRetryTimer(key);
        cameraRetryAttemptsRef.current[key] = 0;
      } else if (shouldRestartCameraAfterImageError(
        imageState,
        cameraStreams[key],
        retryableKeys.has(key),
      )) {
        scheduleCameraRetry(key);
      }
    });

    return undefined;
  }, [cameraImageStates, cameraOpen, cameraSourceKey, cameraStreams, clearCameraRetryTimer, scheduleCameraRetry]);

  useEffect(() => {
    if (!capabilities.nativeWindow) return undefined;
    const frameId = requestAnimationFrame(() => {
      const sizes = readWindowSizeMap(localStorage.getItem(WINDOW_SIZE_STORAGE_KEY));
      const config = getWindowModeConfig(nativeMode);
      const size = normalizeSavedWindowSize(nativeMode, sizes[nativeMode]) || config.defaultSize;
      runtime.window.setModeSize({
        ...size,
        minWidth: config.minSize.width,
        minHeight: config.minSize.height,
      });
    });
    return () => cancelAnimationFrame(frameId);
  }, [capabilities.nativeWindow, nativeMode, runtime]);

  useEffect(() => {
    if (!capabilities.nativeWindow) return undefined;
    const offBoundsChanged = electronEvents.onWindowBoundsChanged(persistWindowBounds);
    const offBoundsSaveRequest = electronEvents.onWindowBoundsSaveRequest(persistWindowBounds);
    return () => {
      offBoundsChanged();
      offBoundsSaveRequest();
    };
  }, [capabilities.nativeWindow, persistWindowBounds]);

  const openIpDialog = (printer, displayName) => {
    setIpDialog({ serial: printer.dev_id, name: displayName, value: printer.ip || '' });
    setIpDialogError('');
  };

  const closeIpDialog = () => {
    if (!submittingIp) {
      setIpDialog(null);
      setIpDialogError('');
    }
  };

  const submitIpDialog = async (event) => {
    event.preventDefault();
    if (!ipDialog) return;
    const value = normalizePrinterAddress(ipDialog.value);
    if (!isValidPrinterAddress(value)) {
      setIpDialogError('请输入有效的 IPv4、IPv6 或主机名，不要包含协议或端口');
      return;
    }
    setSubmittingIp(true);
    setIpDialogError('');
    try {
      const message = await onUpdateIp(ipDialog.serial, value);
      if (message) setIpDialogError(message);
      else setIpDialog(null);
    } catch (error) {
      setIpDialogError(error?.message || '连接失败，请检查 IP 或访问码');
    } finally {
      setSubmittingIp(false);
    }
  };

  const testNotificationTarget = async (target) => {
    setTestingTargetId(target.id);
    setNotificationFeedback('');
    try {
      const result = await sendTestNotification(target, runtime);
      const failure = getTestNotificationError(result, { web: runtime?.kind === 'web' });
      if (failure) {
        setNotificationFeedback(`${target.name} 测试失败：${failure}`);
      } else {
        setNotificationFeedback(`${target.name} 测试通知已发送`);
      }
    } catch (error) {
      setNotificationFeedback(`${target.name} 测试失败：${error?.message || '未知错误'}`);
    } finally {
      setTestingTargetId('');
    }
  };

  const copyIntegrationCode = async (target) => {
    try {
      await copyTextToClipboard(buildIntegrationSnippet(target));
      setNotificationFeedback(`${target.name} 接入代码已复制：发给那边 AI 运行后，把返回的 Webhook URL 填到这里`);
    } catch (error) {
      setNotificationFeedback(`复制失败：${error?.message || '请手动复制 docs/ai-webhook-connector.md'}`);
    }
  };

  const applySettingsDraft = async (draft) => {
    setNotificationFeedback('');
    setCameraFeedback('');
    const original = { isAlwaysOnTop, windowOpacity, startupEnabled, cameraConfig, notificationConfig };
    const next = {
      isAlwaysOnTop: Boolean(draft.isAlwaysOnTop),
      windowOpacity: Math.min(1, Math.max(0.5, Number(draft.windowOpacity) || 1)),
      startupEnabled: Boolean(draft.startupEnabled),
      cameraConfig: studioCameraSupported
        ? mergeCameraConfig(undefined, draft.cameraConfig)
        : buildServerCameraConfig(draft.cameraConfig),
      notificationConfig: draft.notificationConfig || createDefaultNotificationConfig(),
    };

    if (capabilities.serverSettings) {
      const result = await updateServerSettingsWhenReady({
        runtime,
        ready: settingsReady,
        settings: {
          camera: buildServerCameraConfig(next.cameraConfig),
          notifications: buildServerNotificationConfig(next.notificationConfig),
        },
      });
      if (!result?.success) throw new Error(result?.error || '保存设置失败');
      setCameraConfig((current) => buildServerCameraConfig(mergeCameraConfig(current, result.settings?.camera || next.cameraConfig)));
      setNotificationConfig((current) => mergeNotificationConfig(
        current,
        result.settings?.notifications || next.notificationConfig,
      ));
      if (next.cameraConfig.autoOpen) openCameraWorkspace();
      return;
    }

    const setStartup = async (enabled) => {
      const result = await runtime.startup.setStartupEnabled({ enabled });
      if (!result?.success) throw new Error(result?.error || '设置开机启动失败');
      setStartupEnabledState(Boolean(result.enabled));
    };
    if (next.cameraConfig.studioPrinterKey !== original.cameraConfig.studioPrinterKey) {
      studioStartupRef.current.bindingChanged();
    }
    await applySettingsTransaction({
      startupChanged: next.startupEnabled !== original.startupEnabled,
      applyStartup: () => setStartup(next.startupEnabled),
      commitLocal: () => {
        saveCameraConfig(next.cameraConfig);
        saveNotificationConfig(next.notificationConfig);
        setIsAlwaysOnTop(next.isAlwaysOnTop);
        setWindowOpacityState(next.windowOpacity);
        setCameraConfig(next.cameraConfig);
        setNotificationConfig(next.notificationConfig);
        if (next.cameraConfig.autoOpen) openCameraWorkspace();
      },
      rollbackStartup: () => setStartup(original.startupEnabled),
      rollbackLocal: () => {
        saveCameraConfig(original.cameraConfig);
        saveNotificationConfig(original.notificationConfig);
        setIsAlwaysOnTop(original.isAlwaysOnTop);
        setWindowOpacityState(original.windowOpacity);
        setCameraConfig(original.cameraConfig);
        setNotificationConfig(original.notificationConfig);
      },
    });
  };

  const toggleAlwaysOnTop = () => {
    setIsAlwaysOnTop((prev) => !prev);
  };

  const toggleMousePassthrough = () => {
    const nextLocked = !isLocked;
    setIsLocked(nextLocked);
    runtime.window.setIgnoreMouseEvents(nextLocked);
  };

  const changeViewMode = (mode) => {
    studioStartupRef.current.workspaceChanged();
    setStartupCameraRevealKey('');
    closeCameraZoom();
    setCameraOpen(false);
    setSettingsOpen(false);
    setIpDialog(null);
    setIpDialogError('');
    setViewMode(mode);
  };

  const changeWorkspaceTab = (tab) => {
    studioStartupRef.current.workspaceChanged();
    setStartupCameraRevealKey('');
    closeCameraZoom();
    setViewMode('full');
    if (tab === 'cameras') {
      openCameraWorkspace();
    } else {
      setCameraOpen(false);
    }
  };

  const resetCurrentWindowSize = () => {
    const storedMode = ['full', 'compact', 'mini'].includes(viewMode) ? viewMode : 'full';
    const mode = isCameraZoomActive ? 'zoom' : (cameraOpen ? 'full' : storedMode);
    const { defaultSize, minSize } = getWindowModeConfig(mode);
    const savedSizes = readWindowSizeMap(localStorage.getItem(WINDOW_SIZE_STORAGE_KEY));
    delete savedSizes[mode];
    localStorage.setItem(WINDOW_SIZE_STORAGE_KEY, JSON.stringify(savedSizes));
    runtime.window.setModeSize({
      ...defaultSize,
      minWidth: minSize.width,
      minHeight: minSize.height,
    });
  };

  const renderAction = (printer, activity) => {
    const needsIp = shouldPromptForPrinterIp(printer);
    const canEditIp = onUpdateIp && (needsIp || (isElectron && runtime.accounts));
    const canReconnect = !needsIp && ['offline', 'error'].includes(getPrinterConnectionState(printer))
      && (onReconnect || (onUpdateIp && printer.ip));
    const ipLabel = needsIp ? '填 IP' : '改 IP';
    if (!canEditIp && !canReconnect) return null;
    return (
      <>
        {canEditIp && (
          <button type="button" onClick={() => openIpDialog(printer, activity.displayName)} className="printer-action"
            aria-label={ipLabel + ' ' + activity.displayName}
            title="为此打印机设置局域网地址">
            {ipLabel}
          </button>
        )}
        {canReconnect && (
          <button
            type="button"
            className="printer-action"
            aria-label={'重连 ' + activity.displayName}
            onClick={() => {
              const attempt = onReconnect ? onReconnect(printer) : onUpdateIp(printer.dev_id, printer.ip);
              Promise.resolve(attempt).catch(() => {});
            }}
            title={printer.errorMsg || '重新连接打印机'}
          >
            <RefreshCw size={13} aria-hidden="true" />
            重连
          </button>
        )}
      </>
    );
  };

  const zoomCustomUrl = zoomPrinter && !zoomState?.isStudioSource ? getCustomCameraUrl(cameraConfig, zoomPrinter) : '';
  const renderCameraView = () => (
    <div className="camera-workspace">
      {cameraFeedback ? <div className="camera-feedback" role="status">{cameraFeedback}</div> : null}
      {isCameraZoomActive ? (
        <CameraZoom key={cameraZoomKey} zoomState={zoomState} stream={zoomCamera?.stream} imageKey={cameraZoomKey} imageState={zoomCamera?.imageState} customUrl={zoomCustomUrl} showRawAddress={isElectron} onClose={closeCameraZoom} onRetry={() => retryCamera(zoomPrinter)} onImageStateChange={setCameraImageStates} />
      ) : (
        <CameraWorkspace gridRef={cameraGridRef} devices={devices} streams={cameraStreams} imageStates={cameraImageStates} visibleCameras={visibleCameras} cameraConfig={cameraConfig} allowCustomUrls={isElectron} showRawAddress={isElectron} onRetry={retryCamera} onZoom={openCameraZoom} onImageStateChange={setCameraImageStates} />
      )}
    </div>
  );
  const shellMode = cameraOpen ? 'full' : viewMode;
  const identityCopy = printers.length > 0
    ? `${onlineCount}/${printers.length} 台在线${reconnectingCount > 0 ? ` · ${reconnectingCount} 台重连中` : ''}`
    : '正在同步设备';

  return (
    <MonitorShell
      mode={shellMode}
      activeTab={cameraOpen ? 'cameras' : 'devices'}
      identityCopy={identityCopy}
      syncCopy={deviceSyncCopy}
      isAlwaysOnTop={isAlwaysOnTop}
      isLocked={isLocked}
      capabilities={capabilities}
      settingsReady={settingsReady}
      onTabChange={changeWorkspaceTab}
      onRefresh={() => onRefreshDevices?.()}
      onToggleTop={toggleAlwaysOnTop}
      onOpenSettings={() => {
        if (!settingsReady) return;
        studioStartupRef.current.workspaceChanged();
        setStartupCameraRevealKey('');
        setSettingsOpen(true);
      }}
      onChangeMode={changeViewMode}
      onToggleLock={toggleMousePassthrough}
      onResetSize={resetCurrentWindowSize}
      onQuit={() => runtime.window?.quit()}
    >
      <div
        className="monitor-legacy-surface"
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          minWidth: 0,
          minHeight: 0,
          maxHeight: '100%',
          padding: isMini ? '2px 6px' : (isCompact ? '12px 14px' : '18px 18px 14px'),
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
          background: 'transparent',
          boxShadow: 'none',
          color: 'var(--text-hi)',
          cursor: 'default',
          ...legacySurfaceDragStyle({
            isMini,
            isLocked,
            isNativeWindow: Boolean(capabilities.nativeWindow),
          }),
          overflow: settingsOpen || ipDialog || isFullPanel || isMini ? 'hidden' : 'auto',
        }}
      >
      {cameraOpen ? renderCameraView() : isMini ? (
        <MiniMonitor
          devices={devices}
          pageIndex={miniPageIndex}
          onPageCountChange={setMiniPageCount}
          isAlwaysOnTop={isAlwaysOnTop}
          isLocked={isLocked}
          isNativeWindow={Boolean(capabilities.nativeWindow)}
          onToggleTop={toggleAlwaysOnTop}
          onReturnFull={() => changeViewMode('full')}
        />
      ) : isCompact ? (
        <CompactMonitor devices={devices} summary={summary} renderAction={renderAction} showRawAddress={isElectron} />
      ) : (
        <DeviceWorkspace
          devices={devices}
          summary={summary}
          cloudOverviewCount={cloudOverviewCount}
          renderAction={renderAction}
          showRawAddress={isElectron}
        />
      )}


      {settingsOpen ? (
        <SettingsSheet
          dialogRef={settingsDialogRef}
          runtime={isPreviewMode ? null : runtime}
          printers={displayPrinters}
          baseline={{ isAlwaysOnTop, windowOpacity, startupEnabled, cameraConfig, notificationConfig }}
          capabilities={capabilities}
          studioCameraSupported={studioCameraSupported}
          testingTargetId={testingTargetId}
          externalFeedback={notificationFeedback || startupFeedback || cameraFeedback}
          onClose={() => setSettingsOpen(false)}
          onSignOut={onSignOut}
          onAccountsChanged={() => onRefreshDevices?.()}
          onFinalAccountRemoved={onAccountsEmpty}
          onCopyIntegration={copyIntegrationCode}
          onTestNotification={testNotificationTarget}
          onSave={applySettingsDraft}
        />
      ) : null}

      {ipDialog ? (
        <div ref={ipDialogRef} className="monitor-modal-backdrop monitor-ip-backdrop" role="dialog" aria-modal="true" aria-label="设置打印机 IP" tabIndex={-1}>
          <form className="monitor-ip-dialog" onSubmit={submitIpDialog}>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-hi)' }}>设置打印机 IP</div>
            <div style={{ marginTop: 6, fontSize: 12, color: 'rgba(203,217,239,0.68)', lineHeight: 1.5 }}>
              {ipDialog.name || '当前设备'}
              <br />
              实时监控走打印机本地 MQTT，需要这台电脑能访问到打印机。
              <br />
              在外面使用时，请先通过 Tailscale、ZeroTier 或 VPN 连回同一网络，再填写对应 IP。
            </div>

            <input
              type="text"
              value={ipDialog.value}
              onChange={(event) => {
                setIpDialog((prev) => (prev ? { ...prev, value: event.target.value } : prev));
                if (ipDialogError) setIpDialogError('');
              }}
              placeholder="192.168.1.100 或 VPN/Tailscale IP"
              className="monitor-ip-dialog__input"
            />

            {ipDialogError ? (
              <div style={{ marginTop: 10, fontSize: 12, color: '#ffaeae', lineHeight: 1.5 }}>{ipDialogError}</div>
            ) : null}

            <div className="monitor-ip-dialog__actions">
              <button
                type="button"
                aria-label="取消设置打印机 IP"
                onClick={closeIpDialog}
                disabled={submittingIp}
                style={{ ...interactive, height: 36, padding: '0 14px', borderRadius: 10, color: 'rgba(229,239,255,0.8)', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.1)' }}
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submittingIp}
                style={{ ...interactive, height: 36, padding: '0 14px', borderRadius: 10, color: '#04121e', background: 'linear-gradient(135deg, #7ef0c4, #8bc3ff)', border: 'none', fontWeight: 700 }}
              >
                {submittingIp ? '连接中...' : '连接'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
      </div>
    </MonitorShell>
  );
}
