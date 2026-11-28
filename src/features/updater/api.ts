/**
 * Tauri 2 IPC UpdaterTransport adapter for IELTS Listening Studio.
 *
 * Commands (Rust `src-tauri/src/commands/updater.rs`):
 * - `get_updater_runtime_info()`
 * - `check_for_update({ channel })`
 * - `download_update({ expectedVersion })`
 * - `cancel_update_download({ downloadId })`
 * - `discard_pending_update()`
 * - `install_update_and_relaunch()`
 * - `open_external_url({ url })`
 *
 * Event:
 * - `updater://download-progress`
 *
 * Guarded by `isTauri()` so browser preview (`npm run dev:web`) performs zero
 * IPC or network calls.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isSafeHttpsUrl } from './releaseNotes.ts';
import {
  DEFAULT_RELEASES_URL,
  FALLBACK_APP_VERSION,
  type CheckOrigin,
  type UnsupportedRuntimeReason,
  type UpdateChannel,
  type UpdateMetadata,
  type UpdaterCommandErrorDetail,
  type UpdaterDownloadProgressEvent,
  type UpdaterError,
  type UpdaterErrorCode,
  type UpdaterRuntimeInfo,
  type UpdaterTransport,
} from './types.ts';

export const EVENT_UPDATER_DOWNLOAD_PROGRESS = 'updater://download-progress';

const KNOWN_ERROR_CODES = new Set<UpdaterErrorCode>([
  'NETWORK_OFFLINE',
  'TIMEOUT',
  'SIGNATURE_INVALID',
  'CHECK_FAILED',
  'DOWNLOAD_FAILED',
  'INSTALL_FAILED',
  'PRE_INSTALL_FLUSH_FAILED',
  'UNSUPPORTED_RUNTIME',
]);

const KNOWN_UNSUPPORTED_REASONS = new Set<UnsupportedRuntimeReason>([
  'web-preview',
  'dev-build',
  'unconfigured',
  'unsupported-platform',
]);

function extractCommandErrorDetail(raw: unknown): UpdaterCommandErrorDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  if (obj.error && typeof obj.error === 'object') {
    const inner = obj.error as Record<string, unknown>;
    if (typeof inner.code === 'string' && typeof inner.message === 'string') {
      return {
        code: inner.code,
        message: inner.message,
        details: inner.details,
      };
    }
  }

  if (typeof obj.code === 'string' && typeof obj.message === 'string') {
    return {
      code: obj.code,
      message: obj.message,
      details: obj.details,
    };
  }

  return null;
}

export function mapUpdaterError(
  raw: unknown,
  retryStage: 'check' | 'download' | 'install',
  origin: CheckOrigin = 'manual',
): UpdaterError {
  const detail = extractCommandErrorDetail(raw);
  const rawCode = detail?.code?.toUpperCase() ?? '';
  const rawMessage =
    detail?.message ||
    (raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : '');

  let code: UpdaterErrorCode;
  if (KNOWN_ERROR_CODES.has(rawCode as UpdaterErrorCode)) {
    code = rawCode as UpdaterErrorCode;
  } else {
    const lower = rawMessage.toLowerCase();
    if (lower.includes('signature') || lower.includes('minisign') || lower.includes('verify')) {
      code = 'SIGNATURE_INVALID';
    } else if (lower.includes('timeout') || lower.includes('timed out')) {
      code = 'TIMEOUT';
    } else if (
      lower.includes('offline') ||
      lower.includes('network') ||
      lower.includes('dns') ||
      lower.includes('connection')
    ) {
      code = 'NETWORK_OFFLINE';
    } else if (lower.includes('unsupported') || lower.includes('unconfigured')) {
      code = 'UNSUPPORTED_RUNTIME';
    } else if (retryStage === 'download') {
      code = 'DOWNLOAD_FAILED';
    } else if (retryStage === 'install') {
      code = 'INSTALL_FAILED';
    } else {
      code = 'CHECK_FAILED';
    }
  }

  let message: string;
  switch (code) {
    case 'NETWORK_OFFLINE':
      message = 'Unable to reach GitHub Releases. Check your internet connection and try again.';
      break;
    case 'TIMEOUT':
      message = 'The update server took too long to respond. Please try again.';
      break;
    case 'SIGNATURE_INVALID':
      message =
        'The downloaded update failed cryptographic signature verification and was discarded for your safety.';
      break;
    case 'PRE_INSTALL_FLUSH_FAILED':
      message =
        'Could not safely prepare your study workspace before restarting. Installation was aborted.';
      break;
    case 'UNSUPPORTED_RUNTIME':
      message =
        'In-app automatic updates are unavailable in this build. You can download updates manually from GitHub.';
      break;
    case 'DOWNLOAD_FAILED':
      message =
        rawMessage && rawMessage.length <= 180
          ? rawMessage
          : 'The update download was interrupted. Please try again or download manually from GitHub.';
      break;
    case 'INSTALL_FAILED':
      message =
        rawMessage && rawMessage.length <= 180
          ? rawMessage
          : 'Failed to install the update. Your study data is safe; please retry or install manually.';
      break;
    case 'CHECK_FAILED':
    default:
      message =
        rawMessage && rawMessage.length <= 180
          ? rawMessage
          : 'Could not check for updates right now. Please try again later.';
      break;
  }

  return {
    code,
    message,
    retryStage,
    origin,
  };
}

function normalizeRuntimeInfo(raw: unknown): UpdaterRuntimeInfo {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const currentVersion =
    typeof obj.currentVersion === 'string'
      ? obj.currentVersion
      : typeof obj.current_version === 'string'
        ? obj.current_version
        : FALLBACK_APP_VERSION;

  const rawReason = obj.unsupportedReason ?? obj.unsupported_reason ?? null;
  const unsupportedReason =
    typeof rawReason === 'string' &&
    KNOWN_UNSUPPORTED_REASONS.has(rawReason as UnsupportedRuntimeReason)
      ? (rawReason as UnsupportedRuntimeReason)
      : null;

  const rawUrl =
    typeof obj.manualDownloadUrl === 'string'
      ? obj.manualDownloadUrl
      : typeof obj.manual_download_url === 'string'
        ? obj.manual_download_url
        : DEFAULT_RELEASES_URL;

  return {
    currentVersion,
    enabled: Boolean(obj.enabled),
    unsupportedReason,
    supportsInAppInstall: Boolean(obj.supportsInAppInstall ?? obj.supports_in_app_install ?? false),
    manualDownloadUrl: isSafeHttpsUrl(rawUrl) ? rawUrl : DEFAULT_RELEASES_URL,
  };
}

function normalizeUpdateMetadata(
  raw: unknown,
  fallbackChannel: UpdateChannel,
): UpdateMetadata | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!version) return null;

  const currentVersion =
    typeof obj.currentVersion === 'string'
      ? obj.currentVersion
      : typeof obj.current_version === 'string'
        ? obj.current_version
        : FALLBACK_APP_VERSION;

  const channel: UpdateChannel =
    obj.channel === 'beta' || obj.channel === 'stable' ? obj.channel : fallbackChannel;

  const pubDate =
    typeof obj.pubDate === 'string'
      ? obj.pubDate
      : typeof obj.pub_date === 'string'
        ? obj.pub_date
        : null;

  const notes = typeof obj.notes === 'string' ? obj.notes : '';

  const rawReleaseUrl =
    typeof obj.releaseUrl === 'string'
      ? obj.releaseUrl
      : typeof obj.release_url === 'string'
        ? obj.release_url
        : DEFAULT_RELEASES_URL;

  return {
    currentVersion,
    version,
    channel,
    pubDate,
    notes,
    releaseUrl: isSafeHttpsUrl(rawReleaseUrl) ? rawReleaseUrl : DEFAULT_RELEASES_URL,
  };
}

function normalizeDownloadEvent(raw: unknown): UpdaterDownloadProgressEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const downloadId =
    typeof obj.downloadId === 'string'
      ? obj.downloadId
      : typeof obj.download_id === 'string'
        ? obj.download_id
        : '';
  const event = obj.event;
  if (
    !downloadId ||
    (event !== 'started' &&
      event !== 'progress' &&
      event !== 'finished' &&
      event !== 'cancelled' &&
      event !== 'failed')
  ) {
    return null;
  }

  const contentLengthRaw = obj.contentLength ?? obj.content_length;
  const chunkLengthRaw = obj.chunkLength ?? obj.chunk_length;
  const downloadedBytesRaw = obj.downloadedBytes ?? obj.downloaded_bytes;

  const errorDetail =
    obj.error && typeof obj.error === 'object'
      ? extractCommandErrorDetail(obj.error)
      : typeof obj.error === 'string'
        ? { code: 'DOWNLOAD_FAILED', message: obj.error }
        : null;

  return {
    downloadId,
    event,
    contentLength: typeof contentLengthRaw === 'number' ? contentLengthRaw : null,
    chunkLength: typeof chunkLengthRaw === 'number' ? chunkLengthRaw : null,
    downloadedBytes: typeof downloadedBytesRaw === 'number' ? downloadedBytesRaw : null,
    error: errorDetail,
  };
}

export function createTauriUpdaterTransport(): UpdaterTransport {
  return {
    isDesktopRuntime: () => isTauri(),

    async getRuntimeInfo(): Promise<UpdaterRuntimeInfo> {
      if (!isTauri()) {
        return {
          currentVersion: FALLBACK_APP_VERSION,
          enabled: false,
          unsupportedReason: 'web-preview',
          supportsInAppInstall: false,
          manualDownloadUrl: DEFAULT_RELEASES_URL,
        };
      }
      const raw = await invoke<unknown>('get_updater_runtime_info');
      return normalizeRuntimeInfo(raw);
    },

    async checkForUpdate(channel: UpdateChannel): Promise<UpdateMetadata | null> {
      if (!isTauri()) return null;
      const raw = await invoke<unknown>('check_for_update', { channel });
      return normalizeUpdateMetadata(raw, channel);
    },

    async downloadUpdate(expectedVersion: string): Promise<{ downloadId: string }> {
      if (!isTauri()) {
        throw { code: 'UNSUPPORTED_RUNTIME', message: 'Desktop runtime required.' };
      }
      const raw = await invoke<{ downloadId?: string; download_id?: string }>('download_update', {
        expectedVersion,
      });
      const downloadId = raw?.downloadId ?? raw?.download_id ?? '';
      if (!downloadId) {
        throw { code: 'DOWNLOAD_FAILED', message: 'Updater did not return a download ID.' };
      }
      return { downloadId };
    },

    async cancelDownload(downloadId: string): Promise<void> {
      if (!isTauri()) return;
      await invoke<void>('cancel_update_download', { downloadId });
    },

    async discardPendingUpdate(): Promise<void> {
      if (!isTauri()) return;
      await invoke<void>('discard_pending_update');
    },

    async installAndRelaunch(): Promise<void> {
      if (!isTauri()) {
        throw { code: 'UNSUPPORTED_RUNTIME', message: 'Desktop runtime required.' };
      }
      await invoke<void>('install_update_and_relaunch');
    },

    async openExternalUrl(url: string): Promise<void> {
      const targetUrl = isSafeHttpsUrl(url) ? url : DEFAULT_RELEASES_URL;
      if (!isTauri()) {
        if (typeof window !== 'undefined') {
          window.open(targetUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }
      await invoke<void>('open_external_url', { url: targetUrl });
    },

    async subscribeDownloadProgress(
      listener: (event: UpdaterDownloadProgressEvent) => void,
    ): Promise<() => void> {
      if (!isTauri()) {
        return () => {};
      }
      const unlisten = await listen<unknown>(EVENT_UPDATER_DOWNLOAD_PROGRESS, (evt) => {
        const normalized = normalizeDownloadEvent(evt.payload);
        if (normalized) {
          listener(normalized);
        }
      });
      return unlisten;
    },
  };
}
