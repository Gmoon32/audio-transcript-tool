/**
 * Production-quality AudioPlayer component for IELTS Listening Studio.
 * Includes scrubber progress bar, volume controls, speed selector,
 * and tabular-nums formatted timestamps.
 *
 * 60fps scrubber DOM updates (progress bar, thumb, range value) mutate refs
 * directly inside clock.subscribe so AudioPlayer does not re-render per frame.
 */

import React, { memo, useState, useRef, useEffect, useCallback } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  Volume1,
  VolumeX,
  Loader2,
  AlertCircle,
} from '../../ui/icons';
import type { AudioPlayerProps, PlaybackRate } from './types';
import { formatTime } from './api';
import { createPlaybackClock, type PlaybackClock } from './playbackClock';

const PLAYBACK_RATES: PlaybackRate[] = [0.75, 1.0, 1.25, 1.5];
const idleClock = createPlaybackClock();

interface AudioTimeReadoutProps {
  clock: PlaybackClock;
  durationMs: number;
  showMilliseconds: boolean;
  onToggleMilliseconds: () => void;
}

const AudioTimeReadout: React.FC<AudioTimeReadoutProps> = memo(
  ({ clock, durationMs, showMilliseconds, onToggleMilliseconds }) => {
    const [formattedCurrentTime, setFormattedCurrentTime] = useState<string>(() =>
      formatTime(clock.getTimeMs(), showMilliseconds),
    );

    useEffect(() => {
      const sync = () => {
        const next = formatTime(clock.getTimeMs(), showMilliseconds);
        setFormattedCurrentTime((prev) => (prev === next ? prev : next));
      };
      sync();
      return clock.subscribe(sync);
    }, [clock, showMilliseconds]);

    return (
      <button
        type="button"
        onClick={onToggleMilliseconds}
        title="Toggle millisecond precision"
        aria-pressed={showMilliseconds}
        className="audio-time"
        data-playback-shortcut
      >
        {formattedCurrentTime}
        <span className="mx-1 opacity-60">/</span>
        {formatTime(durationMs, showMilliseconds)}
      </button>
    );
  },
);

AudioTimeReadout.displayName = 'AudioTimeReadout';

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
  src,
  metadata,
  playback,
  onSeek,
  onTimeUpdate,
  onPlayPause,
  className = '',
}) => {
  const [showMilliseconds, setShowMilliseconds] = useState<boolean>(false);
  const [isHoveringScrubber, setIsHoveringScrubber] = useState<boolean>(false);
  const [hoverTimeMs, setHoverTimeMs] = useState<number>(0);
  const previousVolumeRef = useRef<number>(1.0);
  const progressBarRef = useRef<HTMLSpanElement | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const rangeInputRef = useRef<HTMLInputElement | null>(null);
  const isScrubbingRef = useRef<boolean>(false);
  const stopScrubbingCleanupRef = useRef<(() => void) | null>(null);
  const showMillisecondsRef = useRef<boolean>(showMilliseconds);
  showMillisecondsRef.current = showMilliseconds;

  // Derive source availability
  const activeSource = src || playback?.audioSource || metadata?.sourceUrl || null;
  const hasAudioSource = Boolean(activeSource);

  // Playback state
  const isPlaying = playback ? playback.isPlaying : false;
  const clock = playback?.clock ?? idleClock;
  const durationMs =
    playback && playback.durationMs > 0
      ? playback.durationMs
      : metadata?.durationMs || 0;
  const playbackRate = playback ? playback.playbackRate : 1.0;
  const volume = playback ? playback.volume : 1.0;
  const isMuted = playback ? playback.isMuted : false;
  const effectivelyMuted = isMuted || volume === 0;
  const isBuffering = playback ? playback.isBuffering : false;
  const playbackError = playback?.error || null;

  // 60fps zero-re-render DOM sync for scrubber progress fill, thumb, and range input
  useEffect(() => {
    const syncScrubberDom = () => {
      const timeMs = clock.getTimeMs();
      const progressPercent =
        durationMs > 0 ? Math.max(0, Math.min(100, (timeMs / durationMs) * 100)) : 0;

      if (progressBarRef.current) {
        progressBarRef.current.style.transform = `scaleX(${progressPercent / 100})`;
      }
      if (thumbRef.current) {
        thumbRef.current.style.left = `${progressPercent}%`;
      }
      if (rangeInputRef.current) {
        if (!isScrubbingRef.current) {
          rangeInputRef.current.value = String(timeMs);
        }
        rangeInputRef.current.setAttribute(
          'aria-valuetext',
          formatTime(timeMs, showMillisecondsRef.current),
        );
      }
    };

    syncScrubberDom();
    return clock.subscribe(syncScrubberDom);
  }, [clock, durationMs, showMilliseconds]);

  useEffect(() => {
    return () => {
      stopScrubbingCleanupRef.current?.();
      stopScrubbingCleanupRef.current = null;
    };
  }, []);

  const stopScrubbing = useCallback(() => {
    stopScrubbingCleanupRef.current?.();
    stopScrubbingCleanupRef.current = null;
    if (!isScrubbingRef.current) return;
    isScrubbingRef.current = false;
    if (rangeInputRef.current) {
      rangeInputRef.current.value = String(clock.getTimeMs());
    }
  }, [clock]);

  const startScrubbing = useCallback(() => {
    if (isScrubbingRef.current) return;
    isScrubbingRef.current = true;

    const handleEnd = () => {
      stopScrubbing();
    };
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
    window.addEventListener('mouseup', handleEnd);
    window.addEventListener('touchend', handleEnd);
    window.addEventListener('touchcancel', handleEnd);
    window.addEventListener('blur', handleEnd);

    stopScrubbingCleanupRef.current = () => {
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
      window.removeEventListener('mouseup', handleEnd);
      window.removeEventListener('touchend', handleEnd);
      window.removeEventListener('touchcancel', handleEnd);
      window.removeEventListener('blur', handleEnd);
    };
  }, [stopScrubbing]);

  const togglePlay = playback?.togglePlay;
  const handlePlayPause = useCallback(() => {
    if (togglePlay && hasAudioSource) {
      void togglePlay();
      onPlayPause?.(!isPlaying);
    }
  }, [hasAudioSource, isPlaying, onPlayPause, togglePlay]);

  useEffect(() => {
    if (!hasAudioSource || !togglePlay) return;

    const handleSpace = (event: KeyboardEvent) => {
      if (
        event.key !== ' ' || event.defaultPrevented || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      ) {
        return;
      }

      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('dialog, [role="dialog"]')) return;
        const control = target.closest(
          'input, textarea, select, button, a[href], [contenteditable], [role="button"]',
        );
        if (control && !control.hasAttribute('data-playback-shortcut')) return;
      }

      event.preventDefault();
      if (!event.repeat) handlePlayPause();
    };

    window.addEventListener('keydown', handleSpace);
    return () => window.removeEventListener('keydown', handleSpace);
  }, [hasAudioSource, handlePlayPause, togglePlay]);

  const handleScrubChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newTime = Number(e.target.value);
    if (playback) {
      playback.seek(newTime);
    }
    onSeek?.(newTime);
    onTimeUpdate?.(newTime);
  };

  const handleScrubberMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const position =
      rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
    setHoverTimeMs(Math.round(position * durationMs));
  };

  const handleRateSelect = (rate: PlaybackRate) => {
    if (playback) {
      playback.setPlaybackRate(rate);
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const vol = Number(e.target.value);
    if (playback) {
      playback.setVolume(vol);
      if (vol > 0) {
        previousVolumeRef.current = vol;
      }
    }
  };

  const handleMuteToggle = () => {
    if (!playback) return;
    if (!effectivelyMuted) {
      previousVolumeRef.current = volume > 0 ? volume : 1.0;
      playback.toggleMute();
    } else if (volume === 0) {
      const restoreVol = previousVolumeRef.current > 0 ? previousVolumeRef.current : 1.0;
      playback.setVolume(restoreVol);
    } else {
      playback.toggleMute();
    }
  };

  const handleJump = (deltaMs: number) => {
    if (playback) {
      playback.jump(deltaMs);
    }
  };

  const handleToggleMilliseconds = () => {
    setShowMilliseconds((prev) => !prev);
  };

  const initialTimeMs = clock.getTimeMs();
  const initialPercent =
    durationMs > 0 ? Math.max(0, Math.min(100, (initialTimeMs / durationMs) * 100)) : 0;

  return (
    <div data-testid="audio-player" className={`audio-deck ${className}`}>
      {playbackError && (
        <div role="alert" className="audio-playback-error">
          <AlertCircle aria-hidden="true" size={16} />
          <span>{playbackError}</span>
        </div>
      )}

      <div className="audio-transport-controls">
        <button
          type="button"
          onClick={() => handleJump(-5000)}
          disabled={!hasAudioSource}
          title="Rewind 5 seconds"
          aria-label="Rewind 5 seconds"
          className="audio-deck-control"
        >
          <RotateCcw aria-hidden="true" size={21} strokeWidth={1.5} />
          <span className="audio-jump-count" aria-hidden="true">5</span>
        </button>
        <button
          type="button"
          onClick={handlePlayPause}
          disabled={!hasAudioSource}
          title={isPlaying ? 'Pause audio' : 'Play audio'}
          aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
          aria-keyshortcuts="Space"
          data-playing={isPlaying}
          className="audio-play-button"
        >
          {isBuffering ? (
            <Loader2 aria-hidden="true" size={19} className="motion-safe:animate-spin" />
          ) : isPlaying ? (
            <Pause aria-hidden="true" size={18} className="fill-current" />
          ) : (
            <Play aria-hidden="true" size={18} className="translate-x-px fill-current" />
          )}
        </button>
        <button
          type="button"
          onClick={() => handleJump(5000)}
          disabled={!hasAudioSource}
          title="Fast forward 5 seconds"
          aria-label="Fast forward 5 seconds"
          className="audio-deck-control"
        >
          <RotateCw aria-hidden="true" size={21} strokeWidth={1.5} />
          <span className="audio-jump-count" aria-hidden="true">5</span>
        </button>
      </div>

      <div className="audio-timeline">
        <div
          className="relative min-w-0 flex-1"
          onMouseEnter={() => setIsHoveringScrubber(true)}
          onMouseLeave={() => setIsHoveringScrubber(false)}
          onMouseMove={handleScrubberMouseMove}
        >
          {isHoveringScrubber && durationMs > 0 && (
            <div
              className="pointer-events-none absolute -top-7 z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] tabular-nums shadow-sm"
              style={{ left: `${Math.max(4, Math.min(96, (hoverTimeMs / durationMs) * 100))}%` }}
            >
              {formatTime(hoverTimeMs, true)}
            </div>
          )}
          <div className="audio-scrub-track">
            <span
              ref={progressBarRef}
              className="audio-scrub-progress"
              style={{ transform: `scaleX(${initialPercent / 100})` }}
            />
            <span
              ref={thumbRef}
              className="audio-scrub-thumb"
              style={{ left: `${initialPercent}%` }}
            />
            <input
              ref={rangeInputRef}
              type="range"
              min={0}
              max={durationMs || 100}
              defaultValue={initialTimeMs}
              disabled={!hasAudioSource}
              onPointerDown={startScrubbing}
              onMouseDown={startScrubbing}
              onTouchStart={startScrubbing}
              onPointerUp={stopScrubbing}
              onPointerCancel={stopScrubbing}
              onMouseUp={stopScrubbing}
              onTouchEnd={stopScrubbing}
              onBlur={stopScrubbing}
              onChange={handleScrubChange}
              data-playback-shortcut
              aria-label="Audio playback scrubber"
              aria-valuetext={formatTime(initialTimeMs, showMilliseconds)}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
            />
          </div>
        </div>
        <AudioTimeReadout
          clock={clock}
          durationMs={durationMs}
          showMilliseconds={showMilliseconds}
          onToggleMilliseconds={handleToggleMilliseconds}
        />
      </div>

      <div className="audio-settings">
        <select
          aria-label="Playback speed"
          className="audio-speed"
          value={playbackRate}
          disabled={!hasAudioSource}
          onChange={(event) => handleRateSelect(Number(event.currentTarget.value) as PlaybackRate)}
        >
          {PLAYBACK_RATES.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        <button
          type="button"
          onClick={handleMuteToggle}
          disabled={!hasAudioSource}
          title={effectivelyMuted ? 'Unmute' : 'Mute'}
          aria-label={effectivelyMuted ? 'Unmute' : 'Mute'}
          data-muted={effectivelyMuted}
          className="audio-deck-control"
        >
          {effectivelyMuted ? (
            <VolumeX aria-hidden="true" size={17} />
          ) : volume < 0.5 ? (
            <Volume1 aria-hidden="true" size={17} />
          ) : (
            <Volume2 aria-hidden="true" size={17} />
          )}
        </button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={isMuted ? 0 : volume}
          disabled={!hasAudioSource}
          onChange={handleVolumeChange}
          aria-label="Volume level"
          className="audio-volume"
        />
      </div>
    </div>
  );
};
