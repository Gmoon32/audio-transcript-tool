/**
 * Custom React hook for high-precision audio playback in IELTS Listening Studio.
 * Provides millisecond-level time tracking via requestAnimationFrame for smooth
 * transcript karaoke word synchronization.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { PlaybackRate, UseAudioPlaybackReturn } from './types';

interface UseAudioPlaybackOptions {
  src?: string | null;
  initialDurationMs?: number;
  initialVolume?: number; // 0.0 to 1.0
  autoPlay?: boolean;
}

export function useAudioPlayback({
  src = null,
  initialDurationMs = 0,
  initialVolume = 1.0,
  autoPlay = false,
}: UseAudioPlaybackOptions = {}): UseAudioPlaybackReturn {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const lastTimeMsRef = useRef<number>(0);
  const previousBlobUrlRef = useRef<string | null>(null);
  const prevSrcPropRef = useRef<string | null | undefined>(src);

  const [audioSource, setAudioSource] = useState<string | null>(src);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeMs, setCurrentTimeMs] = useState<number>(0);
  const [durationMs, setDurationMs] = useState<number>(initialDurationMs);
  const [playbackRate, setPlaybackRateState] = useState<PlaybackRate>(1.0);
  const [volume, setVolumeState] = useState<number>(initialVolume);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isBuffering, setIsBuffering] = useState<boolean>(false);
  const [isEnded, setIsEnded] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Initialize HTMLAudioElement instance and listeners once on mount
  useEffect(() => {
    let audio = audioRef.current;
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audioRef.current = audio;
    }

    const onLoadedMetadata = () => {
      if (audio) {
        const dur = Math.round(audio.duration * 1000);
        if (dur && !isNaN(dur) && dur > 0) {
          setDurationMs(dur);
        }
        setIsBuffering(false);
        setError(null);
      }
    };

    const onDurationChange = () => {
      if (audio && audio.duration && !isNaN(audio.duration)) {
        setDurationMs(Math.round(audio.duration * 1000));
      }
    };

    const onPlay = () => {
      setIsPlaying(true);
      setIsEnded(false);
      setIsBuffering(false);
    };

    const onPause = () => {
      setIsPlaying(false);
      setIsBuffering(false);
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (audio) {
        setCurrentTimeMs(Math.round(audio.currentTime * 1000));
      }
    };

    const onEnded = () => {
      setIsPlaying(false);
      setIsEnded(true);
      setIsBuffering(false);
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (audio) {
        setCurrentTimeMs(Math.round(audio.duration * 1000) || 0);
      }
    };

    const onWaiting = () => {
      setIsBuffering(true);
    };

    const onPlaying = () => {
      setIsBuffering(false);
    };

    const onCanPlay = () => {
      setIsBuffering(false);
    };

    const onTimeUpdate = () => {
      if (audio && !audio.paused) {
        const ms = Math.round(audio.currentTime * 1000);
        if (ms !== lastTimeMsRef.current) {
          lastTimeMsRef.current = ms;
          setCurrentTimeMs(ms);
        }
      }
    };

    const onErrorEvent = () => {
      // Ignore error events if no active audio source attribute is loaded
      if (!audio?.getAttribute('src')) {
        return;
      }
      if (audio?.error) {
        console.warn('Audio playback error:', audio.error);
        setError(audio.error.message || 'Failed to load audio source');
      }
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
  }, []);

  // Synchronize volume and mute state to HTMLAudioElement without tearing down listeners
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = isMuted ? 0 : volume;
    }
  }, [isMuted, volume]);

  // Synchronize playbackRate state to HTMLAudioElement without tearing down listeners
  useEffect(() => {
    if (audioRef.current) {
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

  // High precision playback loop via requestAnimationFrame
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
      if (audio && !audio.paused) {
        const ms = Math.round(audio.currentTime * 1000);
        if (ms !== lastTimeMsRef.current) {
          lastTimeMsRef.current = ms;
          setCurrentTimeMs(ms);
        }
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [isPlaying]);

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
      setCurrentTimeMs(0);
      setIsPlaying(false);
      setIsBuffering(false);
      setError(null);
      return;
    }

    audio.src = audioSource;
    audio.load();
    setCurrentTimeMs(0);
    setIsEnded(false);
    setIsBuffering(false);
    setError(null);

    if (autoPlay) {
      audio.play().catch((err) => {
        console.warn('Autoplay prevented:', err);
      });
    }
  }, [audioSource, autoPlay]);

  // Handle src prop change from parent only when the prop itself changes
  useEffect(() => {
    if (src !== prevSrcPropRef.current) {
      prevSrcPropRef.current = src;
      if (src !== undefined) {
        setAudioSource(src);
      }
    }
  }, [src]);

  // Play audio
  const play = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !audio.src) return;
    try {
      setError(null);
      await audio.play();
      setIsPlaying(true);
      setIsBuffering(false);
    } catch (err) {
      console.warn('Failed to play audio:', err);
      setError('Unable to play audio. User interaction may be required.');
      setIsPlaying(false);
      setIsBuffering(false);
    }
  }, []);

  // Pause audio
  const pause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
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

  // Seek to exact millisecond
  const seek = useCallback(
    (timeMs: number) => {
      const audio = audioRef.current;
      const clampedMs = Math.max(0, Math.min(timeMs, durationMs || timeMs));
      lastTimeMsRef.current = clampedMs;
      setCurrentTimeMs(clampedMs);

      if (audio) {
        audio.currentTime = clampedMs / 1000;
      }
    },
    [durationMs],
  );

  // Jump relative milliseconds (e.g. -5000 or +5000)
  const jump = useCallback(
    (deltaMs: number) => {
      seek(currentTimeMs + deltaMs);
    },
    [currentTimeMs, seek],
  );

  // Set playback speed rate
  const setPlaybackRate = useCallback((rate: PlaybackRate) => {
    setPlaybackRateState(rate);
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  // Set volume (0.0 to 1.0)
  const setVolume = useCallback((newVolume: number) => {
    const clamped = Math.max(0, Math.min(1, newVolume));
    setVolumeState(clamped);
    if (clamped > 0 && isMuted) {
      setIsMuted(false);
    }
    if (audioRef.current) {
      audioRef.current.volume = clamped;
    }
  }, [isMuted]);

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

    setAudioSource(newSrc);
    if (initialDurMs > 0) {
      setDurationMs(initialDurMs);
    }
  }, []);

  // Reset audio playback state
  const reset = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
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
    setAudioSource(null);
    setIsPlaying(false);
    setIsBuffering(false);
    setCurrentTimeMs(0);
    setDurationMs(0);
    setIsEnded(false);
    setError(null);
  }, []);

  return {
    isPlaying,
    currentTimeMs,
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
  };
}
