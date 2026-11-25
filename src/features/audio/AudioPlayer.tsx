/**
 * Production-quality AudioPlayer component for IELTS Listening Studio.
 * Includes scrubber progress bar, volume controls, speed selector,
 * and tabular-nums formatted timestamps.
 */

import React, { useState, useRef, useSyncExternalStore } from 'react';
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
import { createPlaybackClock } from './playbackClock';

const PLAYBACK_RATES: PlaybackRate[] = [0.75, 1.0, 1.25, 1.5];
const idleClock = createPlaybackClock();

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

  // Derive source availability
  const activeSource = src || playback?.audioSource || metadata?.sourceUrl || null;
  const hasAudioSource = Boolean(activeSource);

  // Playback state
  const isPlaying = playback ? playback.isPlaying : false;
  const clock = playback?.clock ?? idleClock;
  const currentTimeMs = useSyncExternalStore(clock.subscribe, clock.getTimeMs);
  const durationMs =
    playback && playback.durationMs > 0
      ? playback.durationMs
      : metadata?.durationMs || 0;
  const playbackRate = playback ? playback.playbackRate : 1.0;
  const volume = playback ? playback.volume : 1.0;
  const isMuted = playback ? playback.isMuted : false;
  const isBuffering = playback ? playback.isBuffering : false;
  const playbackError = playback?.error || null;

  const handlePlayPause = () => {
    if (playback && hasAudioSource) {
      playback.togglePlay();
      onPlayPause?.(!isPlaying);
    }
  };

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
    const position = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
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
    if (playback) {
      if (!isMuted) {
        previousVolumeRef.current = volume > 0 ? volume : 1.0;
        playback.toggleMute();
      } else {
        playback.toggleMute();
        // Restore previous volume if muted at 0
        if (previousVolumeRef.current > 0) {
          playback.setVolume(previousVolumeRef.current);
        }
      }
    }
  };

  const handleJump = (deltaMs: number) => {
    if (playback) {
      playback.jump(deltaMs);
    }
  };

  const progressPercent = durationMs > 0 ? Math.min(100, (currentTimeMs / durationMs) * 100) : 0;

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
            <span className="audio-scrub-progress" style={{ transform: `scaleX(${progressPercent / 100})` }} />
            <span className="audio-scrub-thumb" style={{ transform: `translateX(${progressPercent}%)` }} />
            <input
              type="range"
              min={0}
              max={durationMs || 100}
              value={currentTimeMs}
              disabled={!hasAudioSource}
              onChange={handleScrubChange}
              aria-label="Audio playback scrubber"
              aria-valuetext={formatTime(currentTimeMs, showMilliseconds)}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
            />
          </div>
        </div>
        <button
          type="button"
          onClick={() => setShowMilliseconds((prev) => !prev)}
          title="Toggle millisecond precision"
          aria-pressed={showMilliseconds}
          className="audio-time"
        >
          {formatTime(currentTimeMs, showMilliseconds)}
          <span className="mx-1 opacity-60">/</span>
          {formatTime(durationMs, showMilliseconds)}
        </button>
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
          title={isMuted ? 'Unmute' : 'Mute'}
          aria-label={isMuted ? 'Unmute' : 'Mute'}
          data-muted={isMuted || volume === 0}
          className="audio-deck-control"
        >
          {isMuted || volume === 0 ? (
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
