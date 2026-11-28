import type { DownloadProgress } from './types.ts';

const MIN_SPEED_WINDOW_SECONDS = 0.25;

export interface ProgressSampleInput {
  downloadedBytes?: number | null;
  chunkLength?: number | null;
  contentLength?: number | null;
}

function normalizeContentLength(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.floor(value);
}

export function createInitialProgress(
  startedAt: number,
  contentLength: number | null = null,
): DownloadProgress {
  const normalizedLength = normalizeContentLength(contentLength);
  return {
    downloadedBytes: 0,
    contentLength: normalizedLength,
    percent: normalizedLength !== null ? 0 : null,
    bytesPerSecond: null,
    etaSeconds: null,
    startedAt,
    cancellable: true,
  };
}

export function computeDownloadProgress(
  previous: DownloadProgress,
  sample: ProgressSampleInput,
  nowMs: number = Date.now(),
): DownloadProgress {
  const chunkDelta =
    typeof sample.chunkLength === 'number' &&
    Number.isFinite(sample.chunkLength) &&
    sample.chunkLength > 0
      ? sample.chunkLength
      : 0;

  const rawDownloaded =
    typeof sample.downloadedBytes === 'number' &&
    Number.isFinite(sample.downloadedBytes) &&
    sample.downloadedBytes >= 0
      ? sample.downloadedBytes
      : previous.downloadedBytes + chunkDelta;

  const downloadedBytes = Math.max(0, Math.floor(rawDownloaded));

  const contentLength =
    sample.contentLength !== undefined
      ? normalizeContentLength(sample.contentLength)
      : previous.contentLength;

  const percent =
    contentLength !== null
      ? Math.max(0, Math.min(100, Math.round((downloadedBytes / contentLength) * 100)))
      : null;

  const elapsedSeconds = (nowMs - previous.startedAt) / 1000;
  const bytesPerSecond =
    elapsedSeconds >= MIN_SPEED_WINDOW_SECONDS && downloadedBytes > 0
      ? Math.round(downloadedBytes / elapsedSeconds)
      : null;

  let etaSeconds: number | null = null;
  if (contentLength !== null) {
    if (downloadedBytes >= contentLength) {
      etaSeconds = 0;
    } else if (bytesPerSecond !== null && bytesPerSecond > 0) {
      const remainingBytes = contentLength - downloadedBytes;
      etaSeconds = Math.max(0, Math.ceil(remainingBytes / bytesPerSecond));
    }
  }

  return {
    ...previous,
    downloadedBytes,
    contentLength,
    percent,
    bytesPerSecond,
    etaSeconds,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, exp);
  return exp === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[exp]}`;
}

export function formatSpeed(bytesPerSecond: number | null): string | null {
  if (bytesPerSecond === null || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return null;
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatEta(etaSeconds: number | null): string | null {
  if (etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return null;
  }
  const rounded = Math.ceil(etaSeconds);
  if (rounded <= 1) return '< 1s';
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
