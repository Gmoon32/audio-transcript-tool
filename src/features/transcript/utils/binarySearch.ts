/**
 * High-performance binary search utilities for real-time audio transcript synchronization.
 * Operates at O(log N) to guarantee 60fps rendering without UI lag or layout jitter.
 */

export interface TimeInterval {
  startMs: number;
  endMs: number;
}

export const SENTENCE_HIGHLIGHT_TAIL_MS = 800;

export function findTimeBoundary(boundaries: number[], timeMs: number): number {
  let low = 0;
  let high = boundaries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (boundaries[mid] <= timeMs) low = mid + 1;
    else high = mid;
  }
  return boundaries[low - 1] ?? 0;
}

/**
 * Performs a binary search to find the index of the item that contains the specified timeMs.
 * Returns -1 if time falls into silence or outside the collection boundaries.
 */
export function findActiveIndex<T extends TimeInterval>(items: T[], timeMs: number): number {
  if (!items || items.length === 0) return -1;

  let low = 0;
  let high = items.length - 1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const item = items[mid];

    if (timeMs >= item.startMs && timeMs < item.endMs) {
      return mid;
    }

    if (timeMs < item.startMs) {
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  return -1;
}

/**
 * Finds the active sentence index. If time is in a small gap between sentences,
 * it returns the sentence that encompasses the time window or the nearest preceding sentence.
 */
export function findActiveSentenceIndex<T extends TimeInterval>(sentences: T[], timeMs: number): number {
  if (!sentences || sentences.length === 0) return -1;

  // Direct hit first
  const directIdx = findActiveIndex(sentences, timeMs);
  if (directIdx !== -1) return directIdx;

  // Fallback: If between sentences, check if timeMs is between sentence[i].endMs and sentence[i+1].startMs
  let low = 0;
  let high = sentences.length - 1;
  let candidate = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const s = sentences[mid];

    if (timeMs >= s.startMs) {
      candidate = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (candidate !== -1) {
    const s = sentences[candidate];
    // Keep active if within 800ms of end of sentence before the next one starts
    const nextStart = sentences[candidate + 1]?.startMs ?? Infinity;
    if (timeMs >= s.startMs && timeMs < Math.min(s.endMs + SENTENCE_HIGHLIGHT_TAIL_MS, nextStart)) {
      return candidate;
    }
  }

  return -1;
}

/**
 * Formats milliseconds into [mm:ss] or [mm:ss.ms] format.
 */
export function formatTimeMs(ms: number, includeMs: boolean = false): string {
  if (isNaN(ms) || ms < 0) ms = 0;
  const totalSecs = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSecs / 60);
  const seconds = totalSecs % 60;
  const paddedMin = String(minutes).padStart(2, '0');
  const paddedSec = String(seconds).padStart(2, '0');

  if (includeMs) {
    const millis = String(Math.floor(ms % 1000)).padStart(3, '0');
    return `${paddedMin}:${paddedSec}.${millis}`;
  }

  return `${paddedMin}:${paddedSec}`;
}

/**
 * Formats time interval [startMs, endMs] to standard acoustic display.
 */
export function formatTimeRange(startMs: number, endMs: number): string {
  return `[${formatTimeMs(startMs)} - ${formatTimeMs(endMs)}]`;
}

export type PauseSeverity = 'natural' | 'hesitation' | 'long';

export interface PauseAnalysis {
  durationSec: string;
  durationMs: number;
  severity: PauseSeverity;
  label: string;
}

/**
 * Analyzes acoustic silence/pause duration for IELTS Listening audio comprehension & pacing.
 */
export function analyzePause(durationMs: number): PauseAnalysis {
  const sec = (durationMs / 1000).toFixed(1);
  if (durationMs < 450) {
    return {
      durationSec: `${sec}s`,
      durationMs,
      severity: 'natural',
      label: 'Natural breath pause',
    };
  } else if (durationMs <= 1500) {
    return {
      durationSec: `${sec}s`,
      durationMs,
      severity: 'hesitation',
      label: 'Hesitation / Search pause',
    };
  } else {
    return {
      durationSec: `${sec}s`,
      durationMs,
      severity: 'long',
      label: 'Extended pause (Pacing alert)',
    };
  }
}
