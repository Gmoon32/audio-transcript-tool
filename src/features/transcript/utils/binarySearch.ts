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

export interface WordLookupOptions {
  /** Max inter-word pause (ms) to bridge smoothly without highlight flicker (default: 280ms). */
  maxBridgeGapMs?: number;
  /** Visual onset lead-in (ms) before word.startMs to compensate for visual perception lag (default: 35ms). */
  onsetLeadMs?: number;
  /** Optional O(1) hint index from the previous animation frame. */
  hintIndex?: number;
}

export interface WordHighlightState {
  /** Index of the currently active word, or -1 during genuine pauses/silences. */
  activeIndex: number;
  /** Greatest word index strictly in the 'past' state (< activeIndex when active). */
  pastEndIndex: number;
}

function findLatestStartedIndex<T extends TimeInterval>(
  items: T[],
  timeMs: number,
  hintIndex?: number,
): number {
  const len = items.length;
  if (len === 0) return -1;

  // O(1) fast-path for sequential frame playback
  if (hintIndex !== undefined && hintIndex >= 0 && hintIndex < len) {
    if (
      items[hintIndex].startMs <= timeMs &&
      (hintIndex + 1 >= len || items[hintIndex + 1].startMs > timeMs)
    ) {
      return hintIndex;
    }
    const nextIdx = hintIndex + 1;
    if (
      nextIdx < len &&
      items[nextIdx].startMs <= timeMs &&
      (nextIdx + 1 >= len || items[nextIdx + 1].startMs > timeMs)
    ) {
      return nextIdx;
    }
  }

  let low = 0;
  let high = len - 1;
  let candidate = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (items[mid].startMs <= timeMs) {
      candidate = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return candidate;
}

/**
 * Computes active and past word indices with smooth micro-gap bridging,
 * slight visual onset lead-in, and genuine-silence preservation.
 */
export function findWordHighlightState<T extends TimeInterval>(
  words: T[],
  timeMs: number,
  options: WordLookupOptions = {},
): WordHighlightState {
  const len = words.length;
  if (len === 0 || timeMs < 0) {
    return { activeIndex: -1, pastEndIndex: -1 };
  }

  const maxBridgeGapMs = options.maxBridgeGapMs ?? 280;
  const onsetLeadMs = options.onsetLeadMs ?? 35;

  const latestIdx = findLatestStartedIndex(words, timeMs, options.hintIndex);

  if (latestIdx === -1) {
    if (words[0].startMs - timeMs <= onsetLeadMs) {
      return { activeIndex: 0, pastEndIndex: -1 };
    }
    return { activeIndex: -1, pastEndIndex: -1 };
  }

  const cur = words[latestIdx];
  const next = latestIdx + 1 < len ? words[latestIdx + 1] : null;

  // Directly inside word boundaries
  if (timeMs < cur.endMs) {
    return { activeIndex: latestIdx, pastEndIndex: latestIdx - 1 };
  }

  // Inside an inter-word gap or trailing after the final word
  const untilNextStart = next ? next.startMs - timeMs : Infinity;
  if (next && untilNextStart <= onsetLeadMs) {
    return { activeIndex: latestIdx + 1, pastEndIndex: latestIdx };
  }

  const gapDuration = next ? next.startMs - cur.endMs : Infinity;
  const sinceCurEnd = timeMs - cur.endMs;

  // Bridge short fluent speech gaps so highlights never strobe/flicker between words;
  // allow genuine silences (> maxBridgeGapMs) to unhighlight cleanly.
  if (next && gapDuration <= maxBridgeGapMs && sinceCurEnd <= maxBridgeGapMs) {
    return { activeIndex: latestIdx, pastEndIndex: latestIdx - 1 };
  }

  // Brief visibility floor for degenerate zero-duration words inside fluent speech
  if (cur.endMs <= cur.startMs && sinceCurEnd <= 80 && (!next || gapDuration <= maxBridgeGapMs)) {
    return { activeIndex: latestIdx, pastEndIndex: latestIdx - 1 };
  }

  return { activeIndex: -1, pastEndIndex: latestIdx };
}

/**
 * Returns the active word index using smooth micro-gap bridging and onset lead-in.
 */
export function findActiveWordIndex<T extends TimeInterval>(
  words: T[],
  timeMs: number,
  options?: WordLookupOptions,
): number {
  return findWordHighlightState(words, timeMs, options).activeIndex;
}

function resolveWordState(
  idx: number,
  activeIdx: number,
  pastEndIdx: number,
): 'active' | 'past' | 'upcoming' {
  if (idx === activeIdx) return 'active';
  if (idx <= pastEndIdx) return 'past';
  return 'upcoming';
}

/**
 * Applies minimal DOM `data-word-state` mutations between previous and next
 * highlight states so only changed words are touched (zero React re-renders).
 */
export function applyWordHighlightRange(
  domRefs: (HTMLElement | null)[],
  prevActiveIdx: number,
  prevPastEndIdx: number,
  nextActiveIdx: number,
  nextPastEndIdx: number,
): void {
  if (prevActiveIdx === nextActiveIdx && prevPastEndIdx === nextPastEndIdx) {
    return;
  }

  // Fast path: sequential step from prevActiveIdx to prevActiveIdx + 1
  if (
    prevActiveIdx >= 0 &&
    nextActiveIdx === prevActiveIdx + 1 &&
    nextPastEndIdx === prevActiveIdx
  ) {
    const prevEl = domRefs[prevActiveIdx];
    if (prevEl) prevEl.dataset.wordState = 'past';
    const nextEl = domRefs[nextActiveIdx];
    if (nextEl) nextEl.dataset.wordState = 'active';
    return;
  }

  if (prevActiveIdx >= 0 && prevActiveIdx !== nextActiveIdx) {
    const prevEl = domRefs[prevActiveIdx];
    if (prevEl) {
      prevEl.dataset.wordState = resolveWordState(prevActiveIdx, nextActiveIdx, nextPastEndIdx);
    }
  }

  const maxIdx = domRefs.length - 1;
  if (nextPastEndIdx > prevPastEndIdx) {
    const start = Math.max(0, prevPastEndIdx + 1);
    const end = Math.min(maxIdx, nextPastEndIdx);
    for (let i = start; i <= end; i++) {
      const el = domRefs[i];
      if (el) el.dataset.wordState = resolveWordState(i, nextActiveIdx, nextPastEndIdx);
    }
  } else if (nextPastEndIdx < prevPastEndIdx) {
    const start = Math.max(0, nextPastEndIdx + 1);
    const end = Math.min(maxIdx, prevPastEndIdx);
    for (let i = start; i <= end; i++) {
      const el = domRefs[i];
      if (el) el.dataset.wordState = resolveWordState(i, nextActiveIdx, nextPastEndIdx);
    }
  }

  if (nextActiveIdx >= 0 && nextActiveIdx <= maxIdx) {
    const nextEl = domRefs[nextActiveIdx];
    if (nextEl) nextEl.dataset.wordState = 'active';
  }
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
