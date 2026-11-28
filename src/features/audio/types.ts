import type { PlaybackClock } from './playbackClock';

/**
 * Types and interfaces for the IELTS Listening Studio Audio Workspace.
 */

export type PlaybackRate = 0.75 | 1.0 | 1.25 | 1.5;

export type TranscriptionActionState =
  | 'idle'
  | 'ready'
  | 'transcribing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'missing-model';

export interface AudioMetadata {
  id: string;
  fileName: string;
  format: string;
  durationMs: number;
  sampleRate: number;
  channels: number;
  fileSizeBytes: number;
  sha256: string;
  createdAt: string;
  filePath?: string;
  sourceUrl?: string;
}

export interface AudioPlaybackState {
  isPlaying: boolean;
  currentTimeMs: number;
  durationMs: number;
  playbackRate: PlaybackRate;
  volume: number; // 0.0 to 1.0
  isMuted: boolean;
  isBuffering: boolean;
  isEnded: boolean;
  error: string | null;
  audioSource: string | null;
}

export interface UseAudioPlaybackReturn {
  // State
  isPlaying: boolean;
  clock: PlaybackClock;
  durationMs: number;
  playbackRate: PlaybackRate;
  volume: number;
  isMuted: boolean;
  isBuffering: boolean;
  isEnded: boolean;
  error: string | null;
  audioSource: string | null;

  // Actions
  play: () => Promise<void>;
  pause: () => void;
  togglePlay: () => Promise<void>;
  seek: (timeMs: number) => void;
  jump: (deltaMs: number) => void;
  setPlaybackRate: (rate: PlaybackRate) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  loadAudio: (src: string, initialDurationMs?: number) => void;
  reset: () => void;
  audioRef: React.RefObject<HTMLAudioElement | null>;
}

export interface AudioWorkspaceProps {
  metadata: AudioMetadata | null;
  transcriptionState: TranscriptionActionState;
  transcriptionError?: string | null;
  hasTranscript?: boolean;
  onAudioImported: (metadata: AudioMetadata, sourceUrl: string) => void;
  onRemoveAudio: () => void;
  onTranscribeClick?: () => void;
  externalDropError?: string | null;
  onDismissExternalDropError?: () => void;
  isExternalImporting?: boolean;
  externalDragging?: boolean;
  className?: string;
}

export interface AudioDropzoneProps {
  onAudioImported: (metadata: AudioMetadata, sourceUrl: string) => void;
  onError?: (errorMessage: string) => void;
  isExternalImporting?: boolean;
  externalDragging?: boolean;
  className?: string;
  isReplacing?: boolean;
}

export interface AudioFileCardProps {
  metadata: AudioMetadata;
  transcriptionState: TranscriptionActionState;
  transcriptionError?: string | null;
  hasTranscript?: boolean;
  onTranscribeClick?: () => void;
  onReplaceAudio: () => void;
  onRemoveAudio: () => void;
  className?: string;
}

export interface AudioPlayerProps {
  src?: string | null;
  metadata?: AudioMetadata | null;
  playback?: UseAudioPlaybackReturn;
  onSeek?: (timeMs: number) => void;
  onTimeUpdate?: (timeMs: number) => void;
  onPlayPause?: (isPlaying: boolean) => void;
  className?: string;
  compact?: boolean;
}
