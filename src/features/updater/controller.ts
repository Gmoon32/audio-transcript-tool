/**
 * Framework-agnostic Auto-Updater state controller.
 * Keeps all async orchestration, event handling, and pre-install sequencing
 * directly unit-testable with a fake UpdaterTransport under Node's test runner.
 */

import {
  evaluateStudyActivityBlockers,
  runPreInstallSequence,
} from './activityGuard.ts';
import { mapUpdaterError } from './api.ts';
import { computeDownloadProgress } from './progress.ts';
import {
  createInitialUpdaterState,
  updaterReducer,
  type UpdaterAction,
} from './reducer.ts';
import { isSafeHttpsUrl } from './releaseNotes.ts';
import {
  computeSnoozedUntil,
  loadUpdaterPreferences,
  saveUpdaterPreferences,
  shouldAutoCheck,
  type StorageLike,
} from './storage.ts';
import {
  DEFAULT_RELEASES_URL,
  type CheckOrigin,
  type StudyActivityInput,
  type UpdateChannel,
  type UpdaterDownloadProgressEvent,
  type UpdaterState,
  type UpdaterTransport,
} from './types.ts';

export interface UpdaterControllerOptions {
  transport: UpdaterTransport;
  storage?: StorageLike | null;
  now?: () => number;
  isOnline?: () => boolean;
  getActivity: () => StudyActivityInput;
  isDialogOpen?: () => boolean;
  pausePlayback: () => void | Promise<void>;
  cancelTranscription: () => void | Promise<void>;
}

export interface UpdaterController {
  getState: () => UpdaterState;
  subscribe: (listener: () => void) => () => void;
  initialize: () => Promise<void>;
  disconnect: () => void;
  runStartupAutoCheck: () => Promise<void>;
  checkForUpdates: (origin?: CheckOrigin) => Promise<void>;
  startDownload: (options?: { autoInstallWhenReady?: boolean }) => Promise<void>;
  cancelDownload: () => Promise<void>;
  installNow: () => Promise<void>;
  skipCurrentVersion: () => Promise<void>;
  remindLater: () => void;
  setAutoCheckEnabled: (enabled: boolean) => void;
  setChannel: (channel: UpdateChannel) => void;
  openReleaseUrl: (url?: string) => Promise<void>;
  dispose: () => void;
}

export function createUpdaterController(
  options: UpdaterControllerOptions,
): UpdaterController {
  const {
    transport,
    storage,
    now = () => Date.now(),
    isOnline = () =>
      typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    getActivity,
    isDialogOpen = () => false,
    pausePlayback,
    cancelTranscription,
  } = options;

  const initialPrefs = loadUpdaterPreferences(storage);
  let state: UpdaterState = createInitialUpdaterState(initialPrefs);
  const listeners = new Set<() => void>();
  let unlistenProgress: (() => void) | null = null;
  let disposed = false;
  let runtimeLoaded = false;
  let connectionSeq = 0;
  let autoInstallWhenReady = false;
  let downloadStartInFlight = false;
  let bufferedEvents: UpdaterDownloadProgressEvent[] = [];

  const notify = () => {
    listeners.forEach((listener) => listener());
  };

  const dispatch = (action: UpdaterAction): UpdaterState => {
    const prevPrefs = state.preferences;
    const next = updaterReducer(state, action);
    if (next === state) return state;
    state = next;
    if (next.preferences !== prevPrefs) {
      saveUpdaterPreferences(next.preferences, storage);
    }
    notify();
    return state;
  };

  const handleProgressEvent = (event: UpdaterDownloadProgressEvent) => {
    if (disposed) return;

    // Buffer early events that arrive before downloadUpdate() resolves with downloadId
    if (downloadStartInFlight && !state.activeDownloadId) {
      bufferedEvents.push(event);
      return;
    }

    if (state.status !== 'downloading') return;
    if (state.activeDownloadId && event.downloadId !== state.activeDownloadId) {
      return;
    }

    switch (event.event) {
      case 'started': {
        const nextProgress = state.progress
          ? computeDownloadProgress(
              state.progress,
              {
                downloadedBytes: event.downloadedBytes ?? 0,
                contentLength: event.contentLength,
              },
              now(),
            )
          : null;
        if (nextProgress) {
          dispatch({
            type: 'DOWNLOAD_PROGRESS',
            downloadId: event.downloadId,
            progress: nextProgress,
          });
        }
        break;
      }

      case 'progress': {
        if (!state.progress) return;
        const nextProgress = computeDownloadProgress(
          state.progress,
          {
            downloadedBytes: event.downloadedBytes,
            chunkLength: event.chunkLength,
            contentLength:
              event.contentLength !== null && event.contentLength !== undefined
                ? event.contentLength
                : undefined,
          },
          now(),
        );
        dispatch({
          type: 'DOWNLOAD_PROGRESS',
          downloadId: event.downloadId,
          progress: nextProgress,
        });
        break;
      }

      case 'finished': {
        const shouldAutoInstall = autoInstallWhenReady;
        autoInstallWhenReady = false;
        dispatch({
          type: 'DOWNLOAD_COMPLETE',
          downloadId: event.downloadId,
        });
        if (
          shouldAutoInstall &&
          isDialogOpen() &&
          evaluateStudyActivityBlockers(getActivity()).length === 0
        ) {
          void installNow();
        }
        break;
      }

      case 'cancelled': {
        autoInstallWhenReady = false;
        dispatch({
          type: 'DOWNLOAD_CANCEL',
          downloadId: event.downloadId,
        });
        break;
      }

      case 'failed': {
        autoInstallWhenReady = false;
        dispatch({
          type: 'DOWNLOAD_ERROR',
          downloadId: event.downloadId,
          error: mapUpdaterError(event.error ?? 'Download failed', 'download', 'manual'),
        });
        break;
      }
    }
  };

  const disconnect = () => {
    connectionSeq += 1;
    if (unlistenProgress) {
      unlistenProgress();
      unlistenProgress = null;
    }
  };

  const initialize = async () => {
    if (disposed) return;
    const token = ++connectionSeq;

    if (!runtimeLoaded) {
      try {
        const info = await transport.getRuntimeInfo();
        if (disposed || token !== connectionSeq) return;
        runtimeLoaded = true;
        dispatch({ type: 'RUNTIME_INFO_LOADED', info });
      } catch {
        if (disposed || token !== connectionSeq) return;
        runtimeLoaded = true;
        dispatch({
          type: 'RUNTIME_INFO_LOADED',
          info: {
            currentVersion: state.currentVersion,
            enabled: false,
            unsupportedReason: transport.isDesktopRuntime()
              ? 'unconfigured'
              : 'web-preview',
            supportsInAppInstall: false,
            manualDownloadUrl: DEFAULT_RELEASES_URL,
          },
        });
      }
    }

    if (transport.isDesktopRuntime() && !unlistenProgress && !disposed && token === connectionSeq) {
      try {
        const stop = await transport.subscribeDownloadProgress(handleProgressEvent);
        if (disposed || token !== connectionSeq) {
          stop();
        } else {
          unlistenProgress = stop;
        }
      } catch {
        // Non-fatal; download commands will still surface errors cleanly
      }
    }
  };

  const checkForUpdates = async (origin: CheckOrigin = 'manual') => {
    if (disposed) return;
    if (!state.runtimeAvailable) return;
    if (origin === 'auto' && (!state.preferences.autoCheckEnabled || !isOnline())) {
      return;
    }

    const prevStatus = state.status;
    const prevSeq = state.requestSeq;
    const nextState = dispatch({ type: 'CHECK_START', origin });
    if (nextState.requestSeq === prevSeq) {
      return;
    }

    const requestSeq = nextState.requestSeq;
    const channel = nextState.preferences.channel;

    // If manually re-checking from ready state, free any staged installer bytes first
    if (origin === 'manual' && prevStatus === 'ready') {
      transport.discardPendingUpdate().catch(() => {});
    }

    try {
      const found = await transport.checkForUpdate(channel);
      if (disposed) return;
      const checkedAt = new Date(now()).toISOString();
      if (found) {
        dispatch({
          type: 'CHECK_FOUND',
          requestSeq,
          update: found,
          checkedAt,
        });
      } else {
        dispatch({
          type: 'CHECK_NO_UPDATE',
          requestSeq,
          checkedAt,
        });
      }
    } catch (err) {
      if (disposed) return;
      if (origin === 'auto') {
        console.debug('[Updater] Silent auto-check skipped/failed:', err);
      }
      dispatch({
        type: 'CHECK_ERROR',
        requestSeq,
        error: mapUpdaterError(err, 'check', origin),
      });
    }
  };

  const runStartupAutoCheck = async () => {
    if (disposed) return;
    if (!state.runtimeAvailable) return;
    if (!state.preferences.autoCheckEnabled) return;
    if (!isOnline()) return;
    if (!shouldAutoCheck(state.preferences.lastCheckedAt, now())) return;
    await checkForUpdates('auto');
  };

  const startDownload = async (downloadOpts?: { autoInstallWhenReady?: boolean }) => {
    if (disposed) return;
    const update = state.update;
    if (!update || !state.runtimeAvailable || !state.supportsInAppInstall) return;
    if (state.status === 'downloading' || state.status === 'installing') return;

    autoInstallWhenReady = Boolean(downloadOpts?.autoInstallWhenReady);
    downloadStartInFlight = true;
    bufferedEvents = [];

    try {
      const { downloadId } = await transport.downloadUpdate(update.version);
      downloadStartInFlight = false;
      if (disposed) {
        transport.cancelDownload(downloadId).catch(() => {});
        return;
      }

      dispatch({
        type: 'DOWNLOAD_START',
        downloadId,
        startedAt: now(),
        contentLength: null,
      });

      const queued = bufferedEvents;
      bufferedEvents = [];
      for (const evt of queued) {
        if (evt.downloadId === downloadId) {
          handleProgressEvent(evt);
        }
      }
    } catch (err) {
      downloadStartInFlight = false;
      bufferedEvents = [];
      autoInstallWhenReady = false;
      if (disposed) return;
      // Enter error(download) cleanly while preserving update metadata
      const mapped = mapUpdaterError(err, 'download', 'manual');
      state = {
        ...state,
        status: 'error',
        activeDownloadId: null,
        progress: null,
        error: mapped,
      };
      notify();
    }
  };

  const cancelDownload = async () => {
    if (disposed) return;
    const downloadId = state.activeDownloadId;
    autoInstallWhenReady = false;
    dispatch({ type: 'DOWNLOAD_CANCEL', downloadId: downloadId ?? undefined });
    if (downloadId) {
      await transport.cancelDownload(downloadId).catch(() => {});
    }
  };

  const installNow = async () => {
    if (disposed) return;
    if (!state.update || !state.supportsInAppInstall) return;
    if (
      state.status !== 'ready' &&
      !(state.status === 'error' && state.error?.retryStage === 'install')
    ) {
      return;
    }

    autoInstallWhenReady = false;
    dispatch({ type: 'INSTALL_START' });

    try {
      const activity = getActivity();
      await runPreInstallSequence({
        isPlaying: activity.isPlaying,
        isTranscribing: activity.isTranscribing,
        pausePlayback,
        cancelTranscription,
        installAndRelaunch: () => transport.installAndRelaunch(),
      });
    } catch (err) {
      if (disposed) return;
      dispatch({
        type: 'INSTALL_ERROR',
        error: mapUpdaterError(err, 'install', 'manual'),
      });
    }
  };

  const skipCurrentVersion = async () => {
    if (disposed) return;
    const prevUpdate = state.update;
    if (!prevUpdate) return;
    dispatch({ type: 'SKIP_VERSION' });
    await transport.discardPendingUpdate().catch(() => {});
  };

  const remindLater = () => {
    if (disposed) return;
    dispatch({
      type: 'REMIND_LATER',
      snoozedUntil: computeSnoozedUntil(now()),
    });
  };

  const setAutoCheckEnabled = (enabled: boolean) => {
    if (disposed) return;
    dispatch({ type: 'SET_AUTO_CHECK', enabled });
  };

  const setChannel = (channel: UpdateChannel) => {
    if (disposed) return;
    dispatch({ type: 'SET_CHANNEL', channel });
  };

  const openReleaseUrl = async (url?: string) => {
    const candidate = url ?? state.update?.releaseUrl ?? state.manualDownloadUrl;
    const safeUrl = isSafeHttpsUrl(candidate) ? candidate : DEFAULT_RELEASES_URL;
    await transport.openExternalUrl(safeUrl);
  };

  const dispose = () => {
    disposed = true;
    autoInstallWhenReady = false;
    bufferedEvents = [];
    disconnect();
    listeners.clear();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    initialize,
    disconnect,
    runStartupAutoCheck,
    checkForUpdates,
    startDownload,
    cancelDownload,
    installNow,
    skipCurrentVersion,
    remindLater,
    setAutoCheckEnabled,
    setChannel,
    openReleaseUrl,
    dispose,
  };
}
