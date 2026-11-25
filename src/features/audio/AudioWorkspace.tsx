/**
 * Audio import, file management, and transcription controls.
 */

import React, { useState } from 'react';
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
  className = '',
}) => {
  const [isReplacingAudio, setIsReplacingAudio] = useState<boolean>(false);

  const handleImportSuccess = (newMeta: AudioMetadata, sourceUrl: string) => {
    setIsReplacingAudio(false);
    onAudioImported(newMeta, sourceUrl);
  };

  const handleStartReplace = () => {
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
          />
        </div>
      ) : (
        <AudioFileCard
          metadata={metadata}
          transcriptionState={transcriptionState}
          transcriptionError={transcriptionError}
          hasTranscript={hasTranscript}
          onTranscribeClick={onTranscribeClick}
          onReplaceAudio={handleStartReplace}
          onRemoveAudio={onRemoveAudio}
        />
      )}
    </div>
  );
};
