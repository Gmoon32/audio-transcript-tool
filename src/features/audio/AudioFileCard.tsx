/**
 * AudioFileCard component for IELTS Listening Studio.
 * Displays loaded audio metadata, coherent transcription status badge,
 * primary Transcribe action button, and secondary Replace/Remove actions.
 */

import React, { useState } from 'react';
import {
  CassetteTape,
  Sparkles,
  Loader2,
  RotateCw,
  Upload,
  Trash2,
  AlertCircle,
  AlertTriangle,
} from '../../ui/icons';
import type { AudioFileCardProps } from './types';
import { formatTime, formatFileSize } from './api';

const TRANSCRIBE_BUTTON = 'studio-primary-button flex min-h-9 items-center gap-2 rounded-lg px-3 text-[13px] font-semibold';

export const AudioFileCard: React.FC<AudioFileCardProps> = ({
  metadata,
  transcriptionState,
  transcriptionError,
  hasTranscript = false,
  onTranscribeClick,
  onReplaceAudio,
  onRemoveAudio,
  className = '',
}) => {
  const [confirmingAction, setConfirmingAction] = useState<'replace' | 'remove' | null>(null);

  // Render status badge based on transcriptionState
  const renderStatusBadge = () => {
    switch (transcriptionState) {
      case 'transcribing':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-hover)]">
            <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-hover)]" />
            <span>Transcribing…</span>
          </span>
        );
      case 'completed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#BBF7D0] bg-[#F0FDF4] px-2.5 py-0.5 text-[11px] font-medium text-[#1F7A5A]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#1F7A5A]" />
            <span>Transcribed</span>
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 text-[11px] font-medium text-[#C93B2B]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#C93B2B]" />
            <span>Failed</span>
          </span>
        );
      case 'cancelled':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
            <span>Cancelled</span>
          </span>
        );
      case 'missing-model':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 text-[11px] font-medium text-[#B45309]">
            <AlertTriangle className="h-3 w-3 text-[#B45309]" />
            <span>Model unavailable</span>
          </span>
        );
      case 'ready':
      default:
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]" />
            <span>Ready to transcribe</span>
          </span>
        );
    }
  };

  // Render primary transcribe button based on transcriptionState
  const renderTranscribeButton = () => {
    switch (transcriptionState) {
      case 'transcribing':
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            disabled
            className={`${TRANSCRIBE_BUTTON} cursor-wait opacity-70`}
          >
            <Loader2 className="h-4 w-4 animate-spin stroke-[1.75]" />
            <span>Transcribing…</span>
          </button>
        );
      case 'completed':
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            onClick={onTranscribeClick}
            className="studio-secondary-button flex min-h-9 items-center gap-2 rounded-lg px-3 text-[13px] font-semibold"
          >
            <RotateCw className="h-4 w-4 text-[var(--text-secondary)] stroke-[1.75]" />
            <span>Re-transcribe</span>
          </button>
        );
      case 'failed':
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            onClick={onTranscribeClick}
            className={TRANSCRIBE_BUTTON}
          >
            <RotateCw className="h-4 w-4 stroke-[1.75]" />
            <span>Retry Transcription</span>
          </button>
        );
      case 'cancelled':
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            onClick={onTranscribeClick}
            className={TRANSCRIBE_BUTTON}
          >
            <Sparkles className="h-4 w-4 stroke-[1.75]" />
            <span>Restart Transcription</span>
          </button>
        );
      case 'missing-model':
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            onClick={onTranscribeClick}
            className={TRANSCRIBE_BUTTON}
          >
            <RotateCw className="h-4 w-4 stroke-[1.75]" />
            <span>Retry Transcription</span>
          </button>
        );
      case 'ready':
      default:
        return (
          <button
            type="button"
            data-testid="transcribe-audio-btn"
            onClick={onTranscribeClick}
            className={TRANSCRIBE_BUTTON}
          >
            <Sparkles className="h-4 w-4 stroke-[1.75]" />
            <span>Transcribe Audio</span>
          </button>
        );
    }
  };

  const handleTriggerReplace = () => {
    if (hasTranscript) {
      setConfirmingAction('replace');
    } else {
      onReplaceAudio();
    }
  };

  const handleTriggerRemove = () => {
    if (hasTranscript) {
      setConfirmingAction('remove');
    } else {
      onRemoveAudio();
    }
  };

  return (
    <div
      data-testid="audio-file-card"
      className={`audio-file-bay flex flex-col gap-2 px-3 py-2.5 ${className}`}
    >
      {/* File Information & Secondary Actions Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div className="audio-source-icon" aria-hidden="true">
            <CassetteTape className="h-[19px] w-[19px] stroke-[1.75]" />
          </div>
          <div className="flex flex-col min-w-0">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="truncate text-[14px] font-semibold text-[var(--text-primary)]" title={metadata.fileName}>
                {metadata.fileName}
              </span>
              {onTranscribeClick && renderStatusBadge()}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-muted)] font-normal">
              <span className="tabular-nums font-medium text-[var(--text-primary)]">
                {formatTime(metadata.durationMs)}
              </span>
              <span>•</span>
              <span>{metadata.format}</span>
              <span>•</span>
              <span>{metadata.sampleRate / 1000} kHz {metadata.channels === 2 ? 'Stereo' : 'Mono'}</span>
              <span>•</span>
              <span>{formatFileSize(metadata.fileSizeBytes)}</span>
            </div>
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {onTranscribeClick && renderTranscribeButton()}

          <button
            type="button"
            onClick={handleTriggerReplace}
            disabled={transcriptionState === 'transcribing'}
            aria-label="Replace audio"
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] transition-all disabled:opacity-40"
            title="Replace with another audio file"
          >
            <Upload className="h-3.5 w-3.5 stroke-[1.75]" />
            <span className="hidden sm:inline">Replace</span>
          </button>

          <button
            type="button"
            onClick={handleTriggerRemove}
            disabled={transcriptionState === 'transcribing'}
            aria-label="Remove audio"
            title="Remove audio"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#C93B2B] active:translate-y-[1px] active:shadow-none focus-visible:ring-2 focus-visible:ring-[#C93B2B] transition-all disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5 stroke-[1.75]" />
          </button>
        </div>
      </div>

      {/* Confirmation Banner for Replace / Remove if transcript exists */}
      {confirmingAction && (
        <div className="flex items-center justify-between rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[12px] text-[#B45309]">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {confirmingAction === 'replace'
                ? 'Replacing audio will discard the current transcript. Continue?'
                : 'Removing audio will delete the current transcript. Continue?'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmingAction(null)}
              className="rounded px-2 py-1 text-[11px] font-medium hover:bg-[#FEF3C7]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                if (confirmingAction === 'replace') {
                  onReplaceAudio();
                } else {
                  onRemoveAudio();
                }
                setConfirmingAction(null);
              }}
              className="rounded bg-[#C93B2B] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#A82D1F]"
            >
              {confirmingAction === 'replace' ? 'Replace' : 'Remove'}
            </button>
          </div>
        </div>
      )}

      {!onTranscribeClick && (
        <p className="text-[12px] text-[var(--text-secondary)]">
          Transcription is available in the desktop app.
        </p>
      )}

      {/* Persistent Error Banner */}
      {onTranscribeClick && transcriptionError && (
        <div className="flex items-start gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-2.5 text-[12px] text-[#C93B2B]">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-[#C93B2B]" />
          <div className="flex flex-col">
            <span className="font-medium">Transcription Error</span>
            <span className="text-[#A82D1F]">{transcriptionError}</span>
          </div>
        </div>
      )}

      {/* Missing model explanation */}
      {onTranscribeClick && transcriptionState === 'missing-model' && !transcriptionError && (
        <div className="flex items-start gap-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-2.5 text-[12px] text-[#B45309]">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>
            Whisper ASR model is not loaded. Please verify local model files or preload model via the Model Monitor.
          </span>
        </div>
      )}
    </div>
  );
};
