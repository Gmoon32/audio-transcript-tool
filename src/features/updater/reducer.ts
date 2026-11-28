import { createInitialProgress } from './progress.ts';
import { shouldSuppressAutoCheckVersion } from './storage.ts';
import {
  DEFAULT_RELEASES_URL,
  FALLBACK_APP_VERSION,
  type CheckOrigin,
  type DownloadProgress,
  type UpdateChannel,
  type UpdateMetadata,
  type UpdaterError,
  type UpdaterPreferences,
  type UpdaterRuntimeInfo,
  type UpdaterState,
} from './types.ts';

export type UpdaterAction =
  | { type: 'RUNTIME_INFO_LOADED'; info: UpdaterRuntimeInfo }
  | { type: 'CHECK_START'; origin: CheckOrigin }
  | { type: 'CHECK_NO_UPDATE'; requestSeq: number; checkedAt: string }
  | { type: 'CHECK_FOUND'; requestSeq: number; update: UpdateMetadata; checkedAt: string }
  | { type: 'CHECK_ERROR'; requestSeq: number; error: UpdaterError }
  | {
      type: 'DOWNLOAD_START';
      downloadId: string;
      startedAt: number;
      contentLength?: number | null;
    }
  | { type: 'DOWNLOAD_PROGRESS'; downloadId: string; progress: DownloadProgress }
  | { type: 'DOWNLOAD_COMPLETE'; downloadId: string }
  | { type: 'DOWNLOAD_CANCEL'; downloadId?: string }
  | { type: 'DOWNLOAD_ERROR'; downloadId?: string; error: UpdaterError }
  | { type: 'INSTALL_START' }
  | { type: 'INSTALL_ERROR'; error: UpdaterError }
  | { type: 'SKIP_VERSION' }
  | { type: 'REMIND_LATER'; snoozedUntil: string }
  | { type: 'SET_AUTO_CHECK'; enabled: boolean }
  | { type: 'SET_CHANNEL'; channel: UpdateChannel };

export function createInitialUpdaterState(
  preferences: UpdaterPreferences,
  runtime?: Partial<UpdaterRuntimeInfo>,
): UpdaterState {
  return {
    status: 'idle',
    runtimeAvailable: runtime?.enabled ?? false,
    unsupportedReason: runtime?.unsupportedReason ?? null,
    supportsInAppInstall: runtime?.supportsInAppInstall ?? false,
    manualDownloadUrl: runtime?.manualDownloadUrl ?? DEFAULT_RELEASES_URL,
    currentVersion: runtime?.currentVersion ?? FALLBACK_APP_VERSION,
    update: null,
    activeDownloadId: null,
    progress: null,
    error: null,
    preferences: { ...preferences },
    requestSeq: 0,
    bannerDismissedForSession: false,
    lastCheckOrigin: null,
    wasSkippedOnAutoCheck: false,
  };
}

export function updaterReducer(
  state: UpdaterState,
  action: UpdaterAction,
): UpdaterState {
  switch (action.type) {
    case 'RUNTIME_INFO_LOADED': {
      return {
        ...state,
        currentVersion: action.info.currentVersion || state.currentVersion,
        runtimeAvailable: action.info.enabled,
        unsupportedReason: action.info.unsupportedReason,
        supportsInAppInstall: action.info.supportsInAppInstall,
        manualDownloadUrl: action.info.manualDownloadUrl || DEFAULT_RELEASES_URL,
      };
    }

    case 'CHECK_START': {
      if (state.status === 'downloading' || state.status === 'installing') {
        return state;
      }
      if (action.origin === 'auto' && (state.status === 'checking' || state.status === 'ready')) {
        return state;
      }
      return {
        ...state,
        status: 'checking',
        requestSeq: state.requestSeq + 1,
        lastCheckOrigin: action.origin,
        error: null,
      };
    }

    case 'CHECK_NO_UPDATE': {
      if (state.status !== 'checking' || action.requestSeq !== state.requestSeq) {
        return state;
      }
      return {
        ...state,
        status: 'up-to-date',
        update: null,
        activeDownloadId: null,
        progress: null,
        error: null,
        wasSkippedOnAutoCheck: false,
        preferences: {
          ...state.preferences,
          lastCheckedAt: action.checkedAt,
        },
      };
    }

    case 'CHECK_FOUND': {
      if (state.status !== 'checking' || action.requestSeq !== state.requestSeq) {
        return state;
      }
      const isAuto = state.lastCheckOrigin === 'auto';
      const wasSkipped =
        isAuto &&
        shouldSuppressAutoCheckVersion(
          action.update.version,
          state.preferences.skippedVersion,
        );
      return {
        ...state,
        status: 'available',
        update: action.update,
        activeDownloadId: null,
        progress: null,
        error: null,
        wasSkippedOnAutoCheck: wasSkipped,
        bannerDismissedForSession: isAuto ? state.bannerDismissedForSession : false,
        preferences: {
          ...state.preferences,
          lastCheckedAt: action.checkedAt,
        },
      };
    }

    case 'CHECK_ERROR': {
      if (state.status !== 'checking' || action.requestSeq !== state.requestSeq) {
        return state;
      }
      if (state.lastCheckOrigin === 'auto') {
        return {
          ...state,
          status: 'idle',
          error: null,
        };
      }
      return {
        ...state,
        status: 'error',
        error: {
          ...action.error,
          retryStage: 'check',
          origin: 'manual',
        },
      };
    }

    case 'DOWNLOAD_START': {
      if (
        !state.update ||
        (state.status !== 'available' &&
          !(state.status === 'error' && state.error?.retryStage === 'download'))
      ) {
        return state;
      }
      const nextSkipped =
        state.preferences.skippedVersion === state.update.version
          ? null
          : state.preferences.skippedVersion;
      return {
        ...state,
        status: 'downloading',
        activeDownloadId: action.downloadId,
        progress: createInitialProgress(action.startedAt, action.contentLength ?? null),
        error: null,
        wasSkippedOnAutoCheck: false,
        preferences: {
          ...state.preferences,
          skippedVersion: nextSkipped,
        },
      };
    }

    case 'DOWNLOAD_PROGRESS': {
      if (state.status !== 'downloading') {
        return state;
      }
      if (state.activeDownloadId && action.downloadId !== state.activeDownloadId) {
        return state;
      }
      return {
        ...state,
        progress: action.progress,
      };
    }

    case 'DOWNLOAD_COMPLETE': {
      if (state.status !== 'downloading') {
        return state;
      }
      if (state.activeDownloadId && action.downloadId !== state.activeDownloadId) {
        return state;
      }
      const finalDownloaded =
        state.progress?.contentLength ?? state.progress?.downloadedBytes ?? 0;
      return {
        ...state,
        status: 'ready',
        activeDownloadId: null,
        error: null,
        progress: state.progress
          ? {
              ...state.progress,
              downloadedBytes: Math.max(state.progress.downloadedBytes, finalDownloaded),
              percent: 100,
              etaSeconds: 0,
              cancellable: false,
            }
          : {
              downloadedBytes: 0,
              contentLength: null,
              percent: 100,
              bytesPerSecond: null,
              etaSeconds: 0,
              startedAt: Date.now(),
              cancellable: false,
            },
      };
    }

    case 'DOWNLOAD_CANCEL': {
      if (state.status !== 'downloading') {
        return state;
      }
      if (
        action.downloadId &&
        state.activeDownloadId &&
        action.downloadId !== state.activeDownloadId
      ) {
        return state;
      }
      return {
        ...state,
        status: state.update ? 'available' : 'idle',
        activeDownloadId: null,
        progress: null,
        error: null,
      };
    }

    case 'DOWNLOAD_ERROR': {
      if (state.status !== 'downloading') {
        return state;
      }
      if (
        action.downloadId &&
        state.activeDownloadId &&
        action.downloadId !== state.activeDownloadId
      ) {
        return state;
      }
      return {
        ...state,
        status: 'error',
        activeDownloadId: null,
        progress: null,
        error: {
          ...action.error,
          retryStage: 'download',
        },
      };
    }

    case 'INSTALL_START': {
      if (
        !state.update ||
        (state.status !== 'ready' &&
          !(state.status === 'error' && state.error?.retryStage === 'install'))
      ) {
        return state;
      }
      return {
        ...state,
        status: 'installing',
        error: null,
      };
    }

    case 'INSTALL_ERROR': {
      if (state.status !== 'installing') {
        return state;
      }
      return {
        ...state,
        status: 'error',
        error: {
          ...action.error,
          retryStage: 'install',
        },
      };
    }

    case 'SKIP_VERSION': {
      if (
        !state.update ||
        state.status === 'downloading' ||
        state.status === 'installing'
      ) {
        return state;
      }
      return {
        ...state,
        status: 'idle',
        update: null,
        activeDownloadId: null,
        progress: null,
        error: null,
        bannerDismissedForSession: true,
        wasSkippedOnAutoCheck: false,
        preferences: {
          ...state.preferences,
          skippedVersion: state.update.version,
        },
      };
    }

    case 'REMIND_LATER': {
      if (state.status !== 'available' && state.status !== 'ready') {
        return state;
      }
      return {
        ...state,
        bannerDismissedForSession: true,
        preferences: {
          ...state.preferences,
          snoozedUntil: action.snoozedUntil,
        },
      };
    }

    case 'SET_AUTO_CHECK': {
      return {
        ...state,
        preferences: {
          ...state.preferences,
          autoCheckEnabled: action.enabled,
        },
      };
    }

    case 'SET_CHANNEL': {
      if (state.status === 'downloading' || state.status === 'installing') {
        return state;
      }
      return {
        ...state,
        status: state.status === 'up-to-date' ? 'idle' : state.status,
        wasSkippedOnAutoCheck: false,
        preferences: {
          ...state.preferences,
          channel: action.channel,
          skippedVersion: null,
        },
      };
    }

    default:
      return state;
  }
}
