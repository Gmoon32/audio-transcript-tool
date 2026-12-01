/**
 * Custom React hook for high-precision audio playback in IELTS Listening Studio.
 * Uses a monotonic performance.now() clock anchored to audio.currentTime for
 * smooth 60fps karaoke synchronization while keeping React UI updates decoupled.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { PlaybackRate, UseAudioPlaybackReturn } from './types';
import { createPlaybackClock } from './playbackClock.ts';

/**
 * Returns finite positive duration in whole milliseconds, or null for
 * non-finite (e.g. WKWebView `Infinity` / `NaN`) or non-positive durations.
 */
export function parseFinitePositiveDurationMs(durationSeconds: number): number | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  const durationMs = Math.round(durationSeconds * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  return durationMs;
}

/**
 * Applies `targetMs` to `audio.currentTime` only when `readyState >= 1`,
 * returning `null` if applied or `targetMs` if queued until `loadedmetadata`
 * (or if Safari throws `InvalidStateError`).
 */
export function applyOrQueueAudioSeek(
  audio: { readyState: number; currentTime: number },
  targetMs: number,
): number | null {
  const safeMs = Number.isFinite(targetMs) && targetMs > 0 ? targetMs : 0;
  if (audio.readyState < 1) {
    return safeMs;
  }
  try {
    audio.currentTime = safeMs / 1000;
    return null;
  } catch {
    return safeMs;
  }
}

/**
 * Formats an HTMLMediaElement `MediaError` into a user-friendly message,
 * mapping `MediaError.code` 1-4 when Safari/WKWebView leaves `message` empty.
 */
export function formatMediaErrorMessage(
  error: { code?: number; message?: string } | null | undefined,
): string {
  const rawMessage = typeof error?.message === 'string' ? error.message.trim() : '';
  if (rawMessage) {
    return rawMessage;
  }

  switch (error?.code) {
    case 1:
      return 'Audio loading was aborted.';
    case 2:
      return 'A network or file read error occurred while loading the audio.';
    case 3:
      return 'The audio file could not be decoded or may be corrupted.';
    case 4:
      return 'This audio format or source is not supported.';
    default:
      return 'Failed to load audio source.';
  }
}

/**
 * Maps `audio.play()` rejection errors, distinguishing `NotSupportedError` from
 * `NotAllowedError` and returning `null` when playback was cancelled by `AbortError`.
 */
export function formatPlayErrorMessage(err: unknown): string | null {
  const errObj =
    err && typeof err === 'object' ? (err as { name?: unknown; message?: unknown }) : null;
  const name = typeof errObj?.name === 'string' ? errObj.name : '';
  const message =
    err instanceof Error
      ? err.message.trim()
      : typeof errObj?.message === 'string'
        ? errObj.message.trim()
        : typeof err === 'string'
          ? err.trim()
          : '';

  if (name === 'AbortError') {
    return null;
  }
  if (name === 'NotSupportedError') {
    return 'This audio format or source is not supported for playback.';
  }
  if (name === 'NotAllowedError') {
    return 'Unable to play audio. User interaction may be required.';
  }
  return message || 'Unable to play audio.';
}

interface UseAudioPlaybackOptions {
  src?: string | null;
  initialDurationMs?: number;
  initialVolume?: number; // 0.0 to 1.0
  autoPlay?: boolean;
}

export type PlaybackTimeListener = (timeMs: number, isPlaying: boolean) => void;

interface ClockChannel {
  listeners: Set<PlaybackTimeListener>;
  getTimeMs: () => number;
  isPlaying: () => boolean;
}

interface ClockAnchor {
  baseAudioMs: number;
  basePerfMs: number;
  lastRawAudioMs: number;
  lastEmittedMs: number;
  rate: number;
  isAdvancing: boolean;
  hasAudioTickedSincePlay: boolean;
}

// Keyed by the stable React RefObject returned by useRef(null) inside useAudioPlayback
// so child components can subscribe immediately even before mount effects populate audioRef.current.
const clockChannelRegistry = new WeakMap<
  React.RefObject<HTMLAudioElement | null>,
  ClockChannel
>();

const HARD_DRIFT_SNAP_MS = 180;
const MAX_CLOCK_LEAD_MS = 320;
const INITIAL_START_LEAD_MS = 120;

/**
 * Subscribe to the 60fps interpolated playback clock without triggering React re-renders.
 * Immediately invokes the listener once with the current time and playing state.
 */
export function subscribeAudioPlaybackTime(
  audioRef: React.RefObject<HTMLAudioElement | null> | undefined,
  listener: PlaybackTimeListener,
): () => void {
  if (!audioRef) {
    return () => {};
  }
  const channel = clockChannelRegistry.get(audioRef);
  if (!channel) {
    return () => {};
  }
  channel.listeners.add(listener);
  listener(channel.getTimeMs(), channel.isPlaying());
  return () => {
    channel.listeners.delete(listener);
  };
}

/**
 * Read the instantaneous interpolated playback position in milliseconds.
 */
export function getAudioClockTimeMs(
  audioRef: React.RefObject<HTMLAudioElement | null> | undefined,
): number {
  if (!audioRef) return 0;
  return clockChannelRegistry.get(audioRef)?.getTimeMs() ?? 0;
}

export function useAudioPlayback({
  src = null,
  initialDurationMs = 0,
  initialVolume = 1.0,
  autoPlay = false,
}: UseAudioPlaybackOptions = {}): UseAudioPlaybackReturn {
  const safeInitialDurationMs =
    Number.isFinite(initialDurationMs) && initialDurationMs > 0 ? initialDurationMs : 0;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const lastClockNotifiedMsRef = useRef<number>(-1);
  const previousBlobUrlRef = useRef<string | null>(null);
  const prevSrcPropRef = useRef<string | null | undefined>(src);
  const durationMsRef = useRef<number>(safeInitialDurationMs);
  const playbackRateRef = useRef<PlaybackRate>(1.0);
  const pendingSeekMsRef = useRef<number | null>(null);
  const isPlayingRef = useRef<boolean>(false);
  const isBufferingRef = useRef<boolean>(false);

  const anchorRef = useRef<ClockAnchor>({
    baseAudioMs: 0,
    basePerfMs: 0,
    lastRawAudioMs: 0,
    lastEmittedMs: 0,
    rate: 1.0,
    isAdvancing: false,
    hasAudioTickedSincePlay: false,
  });

  const [audioSource, setAudioSource] = useState<string | null>(src);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [clock] = useState(createPlaybackClock);
  const [durationMs, setDurationMs] = useState<number>(safeInitialDurationMs);
  const [playbackRate, setPlaybackRateState] = useState<PlaybackRate>(1.0);
  const [volume, setVolumeState] = useState<number>(initialVolume);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isBuffering, setIsBuffering] = useState<boolean>(false);
  const [isEnded, setIsEnded] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const listenersRef = useRef<Set<PlaybackTimeListener>>(new Set());

  const clampTimeMs = useCallback((ms: number): number => {
    const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const dur = durationMsRef.current;
    if (Number.isFinite(dur) && dur > 0) {
      return Math.min(safeMs, dur);
    }
    return safeMs;
  }, []);

  const emitClock = useCallback(
    (timeMs: number, playing: boolean, force = false) => {
      if (!force && Math.abs(timeMs - lastClockNotifiedMsRef.current) < 0.5) {
        return;
      }
      lastClockNotifiedMsRef.current = timeMs;
      clock.setTimeMs(Math.round(timeMs));
      listenersRef.current.forEach((listener) => {
        listener(timeMs, playing);
      });
    },
    [clock],
  );

  const sampleClockMs = useCallback(
    (now = performance.now()): number => {
      const audio = audioRef.current;
      const anchor = anchorRef.current;

      if (!audio) {
        return anchor.lastEmittedMs;
      }

      if (audio.seeking) {
        return anchor.lastEmittedMs;
      }

      const rawAudioMs = Number.isFinite(audio.currentTime)
        ? clampTimeMs(audio.currentTime * 1000)
        : anchor.lastEmittedMs;
      const rate = audio.playbackRate || 1.0;

      if (audio.paused || isBufferingRef.current) {
        anchor.isAdvancing = false;
        anchor.baseAudioMs = rawAudioMs;
        anchor.basePerfMs = now;
        anchor.lastRawAudioMs = rawAudioMs;
        anchor.rate = rate;
        return anchor.lastEmittedMs;
      }

      const rawDelta = Math.abs(rawAudioMs - anchor.lastRawAudioMs);
      if (rawDelta >= 0.5) {
        anchor.hasAudioTickedSincePlay = true;
        anchor.lastRawAudioMs = rawAudioMs;

        const predicted = anchor.isAdvancing
          ? anchor.baseAudioMs + (now - anchor.basePerfMs) * anchor.rate
          : anchor.baseAudioMs;
        const drift = rawAudioMs - predicted;

        anchor.baseAudioMs = rawAudioMs;
        anchor.basePerfMs = now;
        anchor.rate = rate;

        if (Math.abs(drift) > HARD_DRIFT_SNAP_MS || rawAudioMs >= anchor.lastEmittedMs) {
          anchor.lastEmittedMs = rawAudioMs;
        }
      } else if (anchor.isAdvancing) {
        const elapsedMs = Math.max(0, now - anchor.basePerfMs);
        const maxLeadMs = anchor.hasAudioTickedSincePlay
          ? MAX_CLOCK_LEAD_MS
          : INITIAL_START_LEAD_MS;
        const rawInterpolated = anchor.baseAudioMs + Math.min(elapsedMs * rate, maxLeadMs * Math.max(1, rate));
        const clamped = clampTimeMs(rawInterpolated);
        if (clamped > anchor.lastEmittedMs) {
          anchor.lastEmittedMs = clamped;
        }
      }

      return anchor.lastEmittedMs;
    },
    [clampTimeMs],
  );

  // Synchronously bind the ClockChannel to audioRef before any child effects run
  if (!clockChannelRegistry.has(audioRef)) {
    clockChannelRegistry.set(audioRef, {
      listeners: listenersRef.current,
      getTimeMs: () => sampleClockMs(performance.now()),
      isPlaying: () => isPlayingRef.current,
    });
  }

  const resetAnchor = useCallback(
    (timeMs: number, advancing: boolean, hasTicked = false) => {
      const clamped = clampTimeMs(timeMs);
      const audio = audioRef.current;
      const now = performance.now();
      anchorRef.current = {
        baseAudioMs: clamped,
        basePerfMs: now,
        lastRawAudioMs: audio && !audio.seeking ? clampTimeMs(audio.currentTime * 1000) : clamped,
        lastEmittedMs: clamped,
        rate: audio?.playbackRate || 1.0,
        isAdvancing: advancing,
        hasAudioTickedSincePlay: hasTicked,
      };
      return clamped;
    },
    [clampTimeMs],
  );

  // Initialize HTMLAudioElement instance and listeners once on mount
  useEffect(() => {
    let audio = audioRef.current;
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audioRef.current = audio;
    }

    const onLoadedMetadata = () => {
      if (!audio) return;
      const dur = parseFinitePositiveDurationMs(audio.duration);
      if (dur !== null) {
        durationMsRef.current = dur;
        setDurationMs(dur);
      }

      const savedRate = playbackRateRef.current;
      audio.defaultPlaybackRate = savedRate;
      audio.playbackRate = savedRate;
      anchorRef.current.rate = savedRate;

      if (pendingSeekMsRef.current !== null) {
        const targetMs = clampTimeMs(pendingSeekMsRef.current);
        pendingSeekMsRef.current = applyOrQueueAudioSeek(audio, targetMs);
        if (pendingSeekMsRef.current === null) {
          const playingNow = !audio.paused && !isBufferingRef.current;
          const ms = resetAnchor(targetMs, playingNow, false);
          emitClock(ms, isPlayingRef.current, true);
        }
      }

      isBufferingRef.current = false;
      setIsBuffering(false);
      setError(null);
    };

    const onDurationChange = () => {
      if (!audio) return;
      const dur = parseFinitePositiveDurationMs(audio.duration);
      if (dur !== null) {
        durationMsRef.current = dur;
        setDurationMs(dur);
      }
    };

    const onPlay = () => {
      isPlayingRef.current = true;
      isBufferingRef.current = false;
      setIsPlaying(true);
      setIsEnded(false);
      setIsBuffering(false);
      const ms = resetAnchor(audio ? audio.currentTime * 1000 : 0, Boolean(audio && audio.readyState >= 3), false);
      emitClock(ms, true, true);
    };

    const onPause = () => {
      isPlayingRef.current = false;
      isBufferingRef.current = false;
      setIsPlaying(false);
      setIsBuffering(false);
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (audio) {
        const ms = resetAnchor(audio.currentTime * 1000, false, false);
        emitClock(ms, false, true);
      }
    };

    const onEnded = () => {
      isPlayingRef.current = false;
      isBufferingRef.current = false;
      pendingSeekMsRef.current = null;
      setIsPlaying(false);
      setIsEnded(true);
      setIsBuffering(false);
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (audio) {
        const finiteDur = parseFinitePositiveDurationMs(audio.duration);
        const endMs = finiteDur ?? (durationMsRef.current > 0 ? durationMsRef.current : 0);
        const ms = resetAnchor(endMs, false, false);
        emitClock(ms, false, true);
      }
    };

    const onWaiting = () => {
      isBufferingRef.current = true;
      setIsBuffering(true);
      anchorRef.current.isAdvancing = false;
    };

    const onPlaying = () => {
      isPlayingRef.current = true;
      isBufferingRef.current = false;
      setIsPlaying(true);
      setIsBuffering(false);
      if (audio) {
        const now = performance.now();
        const rawMs = clampTimeMs(audio.currentTime * 1000);
        const prev = anchorRef.current;
        // Re-anchor cleanly at playback start; keep monotonic if already slightly ahead
        anchorRef.current = {
          baseAudioMs: rawMs,
          basePerfMs: now,
          lastRawAudioMs: rawMs,
          lastEmittedMs: prev.hasAudioTickedSincePlay ? Math.max(prev.lastEmittedMs, rawMs) : rawMs,
          rate: audio.playbackRate || 1.0,
          isAdvancing: true,
          hasAudioTickedSincePlay: prev.hasAudioTickedSincePlay,
        };
        emitClock(anchorRef.current.lastEmittedMs, true, true);
      }
    };

    const onCanPlay = () => {
      isBufferingRef.current = false;
      setIsBuffering(false);
    };

    const onSeeked = () => {
      if (!audio) return;
      const ms = resetAnchor(
        audio.currentTime * 1000,
        !audio.paused && !isBufferingRef.current,
        false,
      );
      emitClock(ms, !audio.paused, true);
    };

    const onRateChange = () => {
      if (!audio) return;
      const currentMs = sampleClockMs(performance.now());
      anchorRef.current.baseAudioMs = currentMs;
      anchorRef.current.basePerfMs = performance.now();
      anchorRef.current.rate = audio.playbackRate || 1.0;
    };

    const onTimeUpdate = () => {
      if (audio && !audio.paused) {
        const ms = sampleClockMs(performance.now());
        emitClock(ms, true);
      }
    };

    const onErrorEvent = () => {
      // Ignore error events if no active audio source attribute is loaded
      if (!audio?.getAttribute('src')) {
        return;
      }
      if (audio?.error) {
        console.warn('Audio playback error:', audio.error);
        setError(formatMediaErrorMessage(audio.error));
      }
      pendingSeekMsRef.current = null;
      isBufferingRef.current = false;
      isPlayingRef.current = false;
      anchorRef.current.isAdvancing = false;
      setIsBuffering(false);
      setIsPlaying(false);
    };

    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('durationchange', onDurationChange);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('canplaythrough', onCanPlay);
    audio.addEventListener('seeked', onSeeked);
    audio.addEventListener('ratechange', onRateChange);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('error', onErrorEvent);

    return () => {
      audio?.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio?.removeEventListener('durationchange', onDurationChange);
      audio?.removeEventListener('play', onPlay);
      audio?.removeEventListener('pause', onPause);
      audio?.removeEventListener('ended', onEnded);
      audio?.removeEventListener('waiting', onWaiting);
      audio?.removeEventListener('playing', onPlaying);
      audio?.removeEventListener('canplay', onCanPlay);
      audio?.removeEventListener('canplaythrough', onCanPlay);
      audio?.removeEventListener('seeked', onSeeked);
      audio?.removeEventListener('ratechange', onRateChange);
      audio?.removeEventListener('timeupdate', onTimeUpdate);
      audio?.removeEventListener('error', onErrorEvent);

      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }

      audio?.pause();
      if (audio?.hasAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
    };
  }, [clampTimeMs, emitClock, resetAnchor, sampleClockMs]);

  // Synchronize volume and mute state to HTMLAudioElement without tearing down listeners
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = isMuted ? 0 : volume;
    }
  }, [isMuted, volume]);

  // Synchronize playbackRate state to HTMLAudioElement without tearing down listeners
  useEffect(() => {
    playbackRateRef.current = playbackRate;
    if (audioRef.current) {
      audioRef.current.defaultPlaybackRate = playbackRate;
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Clean up blob URLs on unmount
  useEffect(() => {
    return () => {
      if (previousBlobUrlRef.current && previousBlobUrlRef.current.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(previousBlobUrlRef.current);
        } catch {
          // ignore error
        }
      }
    };
  }, []);

  // High precision 60fps playback loop via requestAnimationFrame
  useEffect(() => {
    if (!isPlaying) {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      return;
    }

    const tick = () => {
      const audio = audioRef.current;
      if (!audio || !isPlayingRef.current) {
        rafIdRef.current = null;
        return;
      }
      if (!audio.paused && !audio.seeking && !isBufferingRef.current) {
        const ms = sampleClockMs(performance.now());
        emitClock(ms, true);
      }
      rafIdRef.current = requestAnimationFrame(tick);
    };

    rafIdRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [emitClock, isPlaying, sampleClockMs]);

  // Load new audio source when audioSource changes
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    if (!audioSource) {
      audio.pause();
      if (audio.hasAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
      pendingSeekMsRef.current = null;
      isPlayingRef.current = false;
      isBufferingRef.current = false;
      durationMsRef.current = 0;
      const ms = resetAnchor(0, false, false);
      emitClock(ms, false, true);
      setIsPlaying(false);
      setIsBuffering(false);
      setDurationMs(0);
      setError(null);
      return;
    }

    const savedRate = playbackRateRef.current;
    audio.src = audioSource;
    audio.defaultPlaybackRate = savedRate;
    audio.playbackRate = savedRate;
    audio.load();
    audio.defaultPlaybackRate = savedRate;
    audio.playbackRate = savedRate;
    isPlayingRef.current = false;
    isBufferingRef.current = false;
    const ms = resetAnchor(0, false, false);
    emitClock(ms, false, true);
    setIsEnded(false);
    setIsBuffering(false);
    setError(null);

    if (autoPlay) {
      audio.play().catch((err) => {
        console.warn('Autoplay prevented:', err);
      });
    }
  }, [audioSource, autoPlay, emitClock, resetAnchor]);

  // Handle src prop change from parent only when the prop itself changes
  useEffect(() => {
    const safePropDurationMs =
      Number.isFinite(initialDurationMs) && initialDurationMs > 0 ? initialDurationMs : 0;
    if (src !== prevSrcPropRef.current) {
      prevSrcPropRef.current = src;
      pendingSeekMsRef.current = null;
      if (src !== undefined) {
        setAudioSource(src);
      }
      const nextDuration = src ? safePropDurationMs : 0;
      durationMsRef.current = nextDuration;
      setDurationMs(nextDuration);
    } else if (src && durationMsRef.current === 0 && safePropDurationMs > 0) {
      durationMsRef.current = safePropDurationMs;
      setDurationMs(safePropDurationMs);
    }
  }, [src, initialDurationMs]);

  // Play audio
  const play = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !audio.src) return;
    try {
      setError(null);
      await audio.play();
      isPlayingRef.current = true;
      isBufferingRef.current = false;
      setIsPlaying(true);
      setIsBuffering(false);
    } catch (err) {
      console.warn('Failed to play audio:', err);
      const message = formatPlayErrorMessage(err);
      if (message !== null) {
        setError(message);
      }
      isPlayingRef.current = false;
      isBufferingRef.current = false;
      setIsPlaying(false);
      setIsBuffering(false);
    }
  }, []);

  // Pause audio
  const pause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    isPlayingRef.current = false;
    isBufferingRef.current = false;
    setIsPlaying(false);
    setIsBuffering(false);
  }, []);

  // Toggle play/pause
  const togglePlay = useCallback(async () => {
    if (isPlaying) {
      pause();
    } else {
      await play();
    }
  }, [isPlaying, pause, play]);

  // Seek to exact millisecond (updates high-precision clock and UI immediately)
  const seek = useCallback(
    (timeMs: number) => {
      const audio = audioRef.current;
      const clampedMs = clampTimeMs(timeMs);
      const advancing = Boolean(audio && !audio.paused && !isBufferingRef.current);

      if (audio) {
        pendingSeekMsRef.current = applyOrQueueAudioSeek(audio, clampedMs);
      } else {
        pendingSeekMsRef.current = null;
      }

      const now = performance.now();
      anchorRef.current = {
        baseAudioMs: clampedMs,
        basePerfMs: now,
        lastRawAudioMs: clampedMs,
        lastEmittedMs: clampedMs,
        rate: audio?.playbackRate || playbackRateRef.current || 1.0,
        isAdvancing: advancing,
        hasAudioTickedSincePlay: false,
      };

      emitClock(clampedMs, isPlayingRef.current, true);
    },
    [clampTimeMs, emitClock],
  );

  // Jump relative milliseconds using the live interpolated clock
  const jump = useCallback(
    (deltaMs: number) => {
      const liveMs = sampleClockMs(performance.now());
      seek(liveMs + deltaMs);
    },
    [sampleClockMs, seek],
  );

  // Set playback speed rate
  const setPlaybackRate = useCallback(
    (rate: PlaybackRate) => {
      const currentMs = sampleClockMs(performance.now());
      anchorRef.current.baseAudioMs = currentMs;
      anchorRef.current.basePerfMs = performance.now();
      anchorRef.current.rate = rate;
      playbackRateRef.current = rate;
      setPlaybackRateState(rate);
      if (audioRef.current) {
        audioRef.current.defaultPlaybackRate = rate;
        audioRef.current.playbackRate = rate;
      }
    },
    [sampleClockMs],
  );

  // Set volume (0.0 to 1.0)
  const setVolume = useCallback(
    (newVolume: number) => {
      const clamped = Math.max(0, Math.min(1, newVolume));
      setVolumeState(clamped);
      if (clamped > 0 && isMuted) {
        setIsMuted(false);
      }
      if (audioRef.current) {
        audioRef.current.volume = clamped;
      }
    },
    [isMuted],
  );

  // Toggle mute
  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (audioRef.current) {
        audioRef.current.volume = next ? 0 : volume;
      }
      return next;
    });
  }, [volume]);

  // Load new audio URL directly, safely managing previous blob URL
  const loadAudio = useCallback((newSrc: string, initialDurMs = 0) => {
    if (
      previousBlobUrlRef.current &&
      previousBlobUrlRef.current !== newSrc &&
      previousBlobUrlRef.current.startsWith('blob:')
    ) {
      try {
        URL.revokeObjectURL(previousBlobUrlRef.current);
      } catch {
        // ignore
      }
    }

    if (newSrc && newSrc.startsWith('blob:')) {
      previousBlobUrlRef.current = newSrc;
    } else {
      previousBlobUrlRef.current = null;
    }

    pendingSeekMsRef.current = null;
    setAudioSource(newSrc);
    const nextDuration = Number.isFinite(initialDurMs) && initialDurMs > 0 ? initialDurMs : 0;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
  }, []);

  // Reset audio playback state
  const reset = useCallback(() => {
    const audio = audioRef.current;
    pendingSeekMsRef.current = null;
    if (audio) {
      audio.pause();
      if (audio.readyState >= 1) {
        try {
          audio.currentTime = 0;
        } catch {
          // Ignore Safari InvalidStateError on unloaded/error element
        }
      }
      if (audio.hasAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
    }
    if (previousBlobUrlRef.current && previousBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(previousBlobUrlRef.current);
      } catch {
        // ignore
      }
      previousBlobUrlRef.current = null;
    }
    isPlayingRef.current = false;
    isBufferingRef.current = false;
    durationMsRef.current = 0;
    const ms = resetAnchor(0, false, false);
    emitClock(ms, false, true);
    setAudioSource(null);
    setIsPlaying(false);
    setIsBuffering(false);
    setDurationMs(0);
    setIsEnded(false);
    setError(null);
  }, [emitClock, resetAnchor]);

  return useMemo(
    () => ({
      isPlaying,
      clock,
      durationMs,
      playbackRate,
      volume,
      isMuted,
      isBuffering,
      isEnded,
      error,
      audioSource,
      play,
      pause,
      togglePlay,
      seek,
      jump,
      setPlaybackRate,
      setVolume,
      toggleMute,
      loadAudio,
      reset,
      audioRef,
    }),
    [
      isPlaying,
      clock,
      durationMs,
      playbackRate,
      volume,
      isMuted,
      isBuffering,
      isEnded,
      error,
      audioSource,
      play,
      pause,
      togglePlay,
      seek,
      jump,
      setPlaybackRate,
      setVolume,
      toggleMute,
      loadAudio,
      reset,
    ],
  );
}
