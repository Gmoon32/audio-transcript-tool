export type UpdateChannel = 'stable' | 'beta';

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

export type CheckOrigin = 'auto' | 'manual';

export type UnsupportedRuntimeReason =
  | 'web-preview'
  | 'dev-build'
  | 'unconfigured'
  | 'unsupported-platform';

export interface UpdaterRuntimeInfo {
  currentVersion: string;
  enabled: boolean;
  unsupportedReason: UnsupportedRuntimeReason | null;
  supportsInAppInstall: boolean;
  manualDownloadUrl: string;
}

export interface UpdateMetadata {
  currentVersion: string;
  version: string;
  channel: UpdateChannel;
  pubDate: string | null;
  notes: string;
  releaseUrl: string;
}

export interface DownloadProgress {
  downloadedBytes: number;
  contentLength: number | null;
  percent: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
  startedAt: number;
  cancellable: boolean;
}

export type UpdaterErrorCode =
  | 'NETWORK_OFFLINE'
  | 'TIMEOUT'
  | 'SIGNATURE_INVALID'
  | 'CHECK_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'INSTALL_FAILED'
  | 'PRE_INSTALL_FLUSH_FAILED'
  | 'UNSUPPORTED_RUNTIME';

export interface UpdaterError {
  code: UpdaterErrorCode;
  message: string;
  retryStage: 'check' | 'download' | 'install';
  origin: CheckOrigin;
}

export interface UpdaterCommandErrorDetail {
  code: string;
  message: string;
  details?: unknown;
}

export interface UpdaterDownloadProgressEvent {
  downloadId: string;
  event: 'started' | 'progress' | 'finished' | 'cancelled' | 'failed';
  contentLength?: number | null;
  chunkLength?: number | null;
  downloadedBytes?: number | null;
  error?: UpdaterCommandErrorDetail | null;
}

export interface UpdaterPreferences {
  autoCheckEnabled: boolean;
  channel: UpdateChannel;
  skippedVersion: string | null;
  lastCheckedAt: string | null;
  snoozedUntil: string | null;
}

export interface UpdaterState {
  status: UpdaterStatus;
  runtimeAvailable: boolean;
  unsupportedReason: UnsupportedRuntimeReason | null;
  supportsInAppInstall: boolean;
  manualDownloadUrl: string;
  currentVersion: string;
  update: UpdateMetadata | null;
  activeDownloadId: string | null;
  progress: DownloadProgress | null;
  error: UpdaterError | null;
  preferences: UpdaterPreferences;
  requestSeq: number;
  bannerDismissedForSession: boolean;
  lastCheckOrigin: CheckOrigin | null;
  wasSkippedOnAutoCheck: boolean;
}

export type StudyActivityBlockerKind =
  | 'audio-playing'
  | 'transcription-active'
  | 'unattached-draft';

export interface StudyActivityBlocker {
  kind: StudyActivityBlockerKind;
  label: string;
  detail: string;
}

export interface StudyActivityInput {
  isPlaying: boolean;
  isTranscribing: boolean;
  hasUnattachedDraft: boolean;
}

export interface UpdaterTransport {
  isDesktopRuntime: () => boolean;
  getRuntimeInfo: () => Promise<UpdaterRuntimeInfo>;
  checkForUpdate: (channel: UpdateChannel) => Promise<UpdateMetadata | null>;
  downloadUpdate: (expectedVersion: string) => Promise<{ downloadId: string }>;
  cancelDownload: (downloadId: string) => Promise<void>;
  discardPendingUpdate: () => Promise<void>;
  installAndRelaunch: () => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  subscribeDownloadProgress: (
    listener: (event: UpdaterDownloadProgressEvent) => void,
  ) => Promise<() => void>;
}

export const FALLBACK_APP_VERSION = '0.1.0';
export const DEFAULT_RELEASES_URL =
  'https://github.com/Gmoon32/audio-transcript-tool/releases';
export const STARTUP_CHECK_DELAY_MS = 4000;
