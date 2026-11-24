/**
 * Production-quality AudioPlayer component for IELTS Listening Studio.
 * Figma Web × Subtle Lofree design system with single signature terracotta accent #E05A3A.
 * Includes scrubber progress bar, volume controls, speed selector,
 * and tabular-nums formatted timestamps.
 */

import React, { useState, useRef } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  Volume1,
  VolumeX,
  Clock,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import type { AudioPlayerProps, PlaybackRate } from './types';
import { formatTime } from './api';

const PLAYBACK_RATES: PlaybackRate[] = [0.75, 1.0, 1.25, 1.5];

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
  const currentTimeMs = playback ? playback.currentTimeMs : 0;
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
    <div
      data-testid="audio-player"
      className={`flex flex-col gap-2.5 rounded-lg border border-[#E4E0D8] bg-white p-3.5 shadow-xs select-none ${className}`}
    >
      {/* Persistent Inline Playback Error */}
      {playbackError && (
        <div className="flex items-center gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-2.5 text-[12px] text-[#C93B2B]">
          <AlertCircle className="h-4 w-4 shrink-0 text-[#C93B2B]" />
          <span className="truncate">{playbackError}</span>
        </div>
      )}

      {/* Accessible Scrubber Progress Bar */}
      <div
        className="relative flex flex-col group py-1"
        onMouseEnter={() => setIsHoveringScrubber(true)}
        onMouseLeave={() => setIsHoveringScrubber(false)}
        onMouseMove={handleScrubberMouseMove}
      >
        {/* Scrubber Tooltip */}
        {isHoveringScrubber && durationMs > 0 && (
          <div
            className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-[#1D1C1A] px-1.5 py-0.5 text-[11px] tabular-nums font-medium text-white shadow-md z-20"
            style={{
              left: `${Math.max(4, Math.min(96, (hoverTimeMs / durationMs) * 100))}%`,
            }}
          >
            {formatTime(hoverTimeMs, true)}
          </div>
        )}

        <div className="relative flex items-center w-full h-3">
          {/* Progress Track Background */}
          <div className="absolute inset-x-0 h-1.5 rounded-full bg-[#ECE9E2] overflow-hidden pointer-events-none">
            <div
              className="h-full bg-[#E05A3A] transition-[width] duration-75 ease-out rounded-full"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          {/* Interactive Range Input */}
          <input
            type="range"
            min={0}
            max={durationMs || 100}
            value={currentTimeMs}
            disabled={!hasAudioSource}
            onChange={handleScrubChange}
            aria-label="Audio playback scrubber"
            className="absolute inset-0 h-full w-full opacity-0 cursor-pointer disabled:cursor-not-allowed z-10"
          />

          {/* Scrub Thumb Indicator */}
          <div
            className="absolute h-3.5 w-3.5 rounded-full bg-[#E05A3A] border-2 border-white shadow-xs pointer-events-none transition-transform duration-75 -translate-x-1/2"
            style={{ left: `${progressPercent}%` }}
          />
        </div>
      </div>

      {/* Player Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        {/* Left: Transport Buttons */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleJump(-5000)}
            disabled={!hasAudioSource}
            title="Rewind 5 seconds"
            aria-label="Rewind 5 seconds"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] transition-all disabled:opacity-40"
          >
            <RotateCcw className="h-4 w-4 stroke-[1.75]" />
          </button>

          <button
            type="button"
            onClick={handlePlayPause}
            disabled={!hasAudioSource}
            title={isPlaying ? 'Pause audio' : 'Play audio'}
            aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[#1D1C1A] text-white shadow-[0_2px_0_0_#00000040] hover:bg-[#2E2C29] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] focus-visible:ring-offset-2 transition-all disabled:opacity-40"
          >
            {isBuffering ? (
              <Loader2 className="h-4 w-4 animate-spin stroke-[1.75]" />
            ) : isPlaying ? (
              <Pause className="h-4 w-4 fill-white stroke-[1.75]" />
            ) : (
              <Play className="h-4 w-4 fill-white stroke-[1.75] translate-x-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => handleJump(5000)}
            disabled={!hasAudioSource}
            title="Fast forward 5 seconds"
            aria-label="Fast forward 5 seconds"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] transition-all disabled:opacity-40"
          >
            <RotateCw className="h-4 w-4 stroke-[1.75]" />
          </button>

          {/* Formatted Timestamps with tabular-nums */}
          <button
            type="button"
            onClick={() => setShowMilliseconds((prev) => !prev)}
            title="Click to toggle millisecond resolution"
            className="ml-1.5 flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-[#1D1C1A] hover:bg-[#FAF8F5] focus-visible:ring-2 focus-visible:ring-[#E05A3A] transition-colors"
          >
            <Clock className="h-3.5 w-3.5 text-[#8A847A] stroke-[1.75]" />
            <span className="tabular-nums font-medium text-[#1D1C1A]">
              {formatTime(currentTimeMs, showMilliseconds)}
            </span>
            <span className="text-[#D8D3C8]">/</span>
            <span className="tabular-nums text-[#8A847A]">
              {formatTime(durationMs, showMilliseconds)}
            </span>
          </button>
        </div>

        {/* Center: Playback Speed Selector */}
        <div className="flex items-center rounded-lg border border-[#DFDBD2] bg-[#ECE9E2] p-0.5 text-xs">
          {PLAYBACK_RATES.map((rate) => (
            <button
              key={rate}
              type="button"
              onClick={() => handleRateSelect(rate)}
              disabled={!hasAudioSource}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                playbackRate === rate
                  ? 'bg-white text-[#1D1C1A] shadow-[0_1px_0_0_#D5D0C5] font-semibold'
                  : 'text-[#8A847A] hover:text-[#1D1C1A]'
              } disabled:opacity-40`}
            >
              {rate}×
            </button>
          ))}
        </div>

        {/* Right: Volume Control */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleMuteToggle}
            disabled={!hasAudioSource}
            title={isMuted ? 'Unmute' : 'Mute'}
            aria-label={isMuted ? 'Unmute' : 'Mute'}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] transition-all disabled:opacity-40"
          >
            {isMuted || volume === 0 ? (
              <VolumeX className="h-4 w-4 text-[#C93B2B] stroke-[1.75]" />
            ) : volume < 0.5 ? (
              <Volume1 className="h-4 w-4 stroke-[1.75]" />
            ) : (
              <Volume2 className="h-4 w-4 stroke-[1.75]" />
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
            className="h-1.5 w-16 cursor-pointer appearance-none rounded-lg bg-[#ECE9E2] accent-[#E05A3A] disabled:opacity-40"
          />
        </div>
      </div>
    </div>
  );
};
