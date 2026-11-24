/**
 * AudioWorkspace component for IELTS Listening Studio.
 * Clean, professional workspace displaying:
 * - Empty state with AudioDropzone when no audio is loaded.
 * - Loaded state with AudioFileCard (metadata, transcribe action, replace/remove)
 *   and compact AudioPlayer when audio is present.
 */

import React, { useState } from 'react';
import { AudioDropzone } from './AudioDropzone';
import { AudioFileCard } from './AudioFileCard';
import { AudioPlayer } from './AudioPlayer';
import type { AudioWorkspaceProps, AudioMetadata } from './types';

export const AudioWorkspace: React.FC<AudioWorkspaceProps> = ({
  metadata,
  playback,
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
              <span className="text-[13px] font-medium text-[#1D1C1A]">Replace Audio File</span>
              <button
                type="button"
                onClick={handleCancelReplace}
                className="text-[12px] font-medium text-[#5C5852] hover:text-[#1D1C1A] hover:underline"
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
        /* 2. Loaded State: File Card + Audio Player */
        <div className="flex flex-col gap-2.5">
          <AudioFileCard
            metadata={metadata}
            transcriptionState={transcriptionState}
            transcriptionError={transcriptionError}
            hasTranscript={hasTranscript}
            onTranscribeClick={onTranscribeClick}
            onReplaceAudio={handleStartReplace}
            onRemoveAudio={onRemoveAudio}
          />

          <AudioPlayer
            src={playback?.audioSource || metadata.sourceUrl}
            metadata={metadata}
            playback={playback}
          />
        </div>
      )}
    </div>
  );
};
