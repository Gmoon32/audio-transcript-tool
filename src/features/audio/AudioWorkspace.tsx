/**
 * Audio import, file management, and transcription controls.
 */

import React, { useEffect, useState } from 'react';
import { AlertCircle, Loader2, X } from '../../ui/icons';
import { AudioDropzone } from './AudioDropzone';
import { AudioFileCard } from './AudioFileCard';
import type { AudioWorkspaceProps, AudioMetadata } from './types';

export const AudioWorkspace: React.FC<AudioWorkspaceProps> = ({
  metadata,
  transcriptionState,
  transcriptionError,
  hasTranscript = false,
  onAudioImported,
  onRemoveAudio,
  onTranscribeClick,
  externalDropError = null,
  onDismissExternalDropError,
  isExternalImporting = false,
  externalDragging = false,
  className = '',
}) => {
  const [isReplacingAudio, setIsReplacingAudio] = useState<boolean>(false);

  // Exit replace mode cleanly whenever a new audio track arrives via drop or import
  useEffect(() => {
    setIsReplacingAudio(false);
  }, [metadata?.id]);

  const handleImportSuccess = (newMeta: AudioMetadata, sourceUrl: string) => {
    setIsReplacingAudio(false);
    onDismissExternalDropError?.();
    onAudioImported(newMeta, sourceUrl);
  };

  const handleStartReplace = () => {
    onDismissExternalDropError?.();
    setIsReplacingAudio(true);
  };

  const handleCancelReplace = () => {
    setIsReplacingAudio(false);
  };

  return (
    <div
      data-testid="audio-workspace"
      className={`flex flex-col gap-3 ${className}`}
    >
      {externalDropError && (
        <div
          role="alert"
          data-testid="audio-drop-error"
          className="flex items-start justify-between gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-3 text-[13px] text-[#C93B2B]"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#C93B2B]" />
            <span className="break-words">{externalDropError}</span>
          </div>
          {onDismissExternalDropError && (
            <button
              type="button"
              onClick={onDismissExternalDropError}
              aria-label="Dismiss audio drop error"
              title="Dismiss error"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B] transition-colors hover:bg-[#FEE2E2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          )}
        </div>
      )}

      {/* 1. Empty State or Active Replacing State */}
      {!metadata || isReplacingAudio ? (
        <div className="flex flex-col gap-2">
          {isReplacingAudio && (
            <div className="flex items-center justify-between pb-1">
              <span className="text-[13px] font-medium text-[var(--text-primary)]">Replace Audio File</span>
              <button
                type="button"
                onClick={handleCancelReplace}
                className="text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
              >
                Cancel replace
              </button>
            </div>
          )}
          <AudioDropzone
            onAudioImported={handleImportSuccess}
            isReplacing={isReplacingAudio}
            isExternalImporting={isExternalImporting}
            externalDragging={externalDragging}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {isExternalImporting && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-[12px] font-medium text-[var(--accent-hover)]"
            >
              <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />
              <span>Loading dropped audio track…</span>
            </div>
          )}
          <AudioFileCard
            metadata={metadata}
            transcriptionState={transcriptionState}
            transcriptionError={transcriptionError}
            hasTranscript={hasTranscript}
            onTranscribeClick={onTranscribeClick}
            onReplaceAudio={handleStartReplace}
            onRemoveAudio={onRemoveAudio}
          />
        </div>
      )}
    </div>
  );
};
