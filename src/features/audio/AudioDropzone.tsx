/**
 * AudioDropzone component for IELTS Listening Studio.
 * Displays empty state with drag-and-drop zone and native/browser file picker.
 */

import React, { useState, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { Upload, CassetteTape, Loader2, AlertCircle } from '../../ui/icons';
import type { AudioDropzoneProps } from './types';
import { extractWebAudioMetadata, importAudio, importAudioBytes, isAudioExtensionAllowed } from './api';

export const AudioDropzone: React.FC<AudioDropzoneProps> = ({
  onAudioImported,
  onError,
  className = '',
  isReplacing = false,
}) => {
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef<number>(0);

  // Process a local File object from browser or drag-and-drop
  const handleProcessFile = async (file: File) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      if (!isAudioExtensionAllowed(file.name)) {
        const ext = file.name.split('.').pop()?.toLowerCase() || 'unknown';
        throw new Error(
          `Unsupported audio format (.${ext}). Please select an MP3, WAV, M4A, OGG, FLAC, or AAC file.`,
        );
      }

      if (isTauri()) {
        const { metadata, sourceUrl } = await importAudioBytes(file);
        onAudioImported(metadata, sourceUrl);
      } else {
        const { metadata, audioUrl } = await extractWebAudioMetadata(file);
        onAudioImported(metadata, audioUrl);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to decode audio file';
      setErrorMessage(msg);
      onError?.(msg);
    } finally {
      setIsProcessing(false);
    }
  };

  // Open file dialog (Tauri native dialog if available, else hidden <input type="file">)
  const handleOpenFileDialog = async () => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      if (isTauri()) {
        try {
          const { open: openFileDialog } = await import('@tauri-apps/plugin-dialog');
          const selected = await openFileDialog({
            multiple: false,
            directory: false,
            filters: [
              {
                name: 'Audio Files',
                extensions: ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'],
              },
            ],
          });

          if (selected && typeof selected === 'string') {
            const { metadata, sourceUrl } = await importAudio(selected);
            onAudioImported(metadata, sourceUrl);
            return;
          }
        } catch (dialogErr) {
          console.warn('Tauri openFileDialog failed, falling back to browser picker:', dialogErr);
          fileInputRef.current?.click();
          return;
        }
      } else {
        fileInputRef.current?.click();
      }
    } catch (err) {
      console.error('File dialog failed:', err);
      const msg = err instanceof Error ? err.message : 'Failed to import audio file';
      setErrorMessage(msg);
      onError?.(msg);
    } finally {
      setIsProcessing(false);
    }
  };

  // Drag-and-drop event handlers
  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragging(false);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);

    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      await handleProcessFile(files[0]);
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      await handleProcessFile(files[0]);
    }
    // Reset file input value so re-selecting same file fires onChange
    e.target.value = '';
  };

  return (
    <div
      data-testid="audio-dropzone"
      className={`flex flex-col gap-2 ${className}`}
    >
      {/* Hidden browser file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mp3,.wav,.m4a,.ogg,.flac,.aac,audio/*"
        onChange={handleFileInputChange}
        className="hidden"
        aria-label="Upload audio file"
      />

      {/* Persistent inline error notification */}
      {errorMessage && (
        <div className="flex items-start gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-3 text-[13px] text-[#C93B2B]">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-[#C93B2B]" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Drop Target Area */}
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="audio-drop-target"
        data-dragging={isDragging}
        aria-busy={isProcessing}
      >
        <div className="audio-drop-label">
          <span className="audio-source-icon" aria-hidden="true"><CassetteTape size={21} strokeWidth={1.65} /></span>
          <div className="min-w-0">
            <h3 className="audio-drop-title">
              {isProcessing
                ? 'Reading audio…'
                : isReplacing
                  ? 'Choose a new track'
                  : 'Add a listening track'}
            </h3>
            <p className="audio-drop-hint">Drop an audio file here.</p>
          </div>
        </div>
        <button
          type="button"
          data-testid="import-audio-btn"
          disabled={isProcessing}
          onClick={handleOpenFileDialog}
          className="studio-primary-button audio-import-button"
        >
          {isProcessing
            ? <Loader2 aria-hidden="true" size={16} className="motion-safe:animate-spin" />
            : <Upload aria-hidden="true" size={16} strokeWidth={1.75} />}
          Import audio
        </button>
      </div>
    </div>
  );
};
