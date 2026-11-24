/**
 * AudioDropzone component for IELTS Listening Studio.
 * Figma Web × Subtle Lofree design system with single signature terracotta accent #E05A3A.
 * Displays empty state with drag-and-drop zone and native/browser file picker.
 */

import React, { useState, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { Upload, FileAudio, Loader2, AlertCircle } from 'lucide-react';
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

  // Process a local File object from browser or drag-and-drop
  const handleProcessFile = async (file: File) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      if (!isAudioExtensionAllowed(file.name)) {
        const ext = file.name.split('.').pop()?.toLowerCase() || 'unknown';
        throw new Error(
          `Unsupported audio format (.${ext}). Please select an MP3, WAV, or M4A file.`,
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
                extensions: ['mp3', 'wav', 'm4a', 'ogg', 'flac'],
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
  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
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
      className={`flex flex-col gap-3 rounded-lg border border-[#E4E0D8] bg-white p-5 shadow-xs ${className}`}
    >
      {/* Hidden browser file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mp3,.wav,.m4a,audio/mp3,audio/wav,audio/x-m4a,audio/*"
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
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-8 text-center transition-all ${
          isDragging
            ? 'border-[#E05A3A] bg-[#FEF2EE]'
            : 'border-[#E4E0D8] bg-[#FAF8F5] hover:bg-[#F7F4EE] hover:border-[#D8D3C8]'
        }`}
      >
        <div className="flex h-11 w-11 items-center justify-center rounded-full bg-white shadow-xs border border-[#E4E0D8] text-[#5C5852]">
          {isProcessing ? (
            <Loader2 className="h-5 w-5 animate-spin text-[#E05A3A]" />
          ) : (
            <FileAudio className="h-5 w-5 stroke-[1.75]" />
          )}
        </div>

        <div className="flex flex-col gap-1">
          <h3 className="text-[15px] font-semibold text-[#1D1C1A]">
            {isProcessing
              ? 'Reading audio metadata...'
              : isReplacing
                ? 'Replace current audio track'
                : 'No audio imported yet'}
          </h3>
          <p className="text-[13px] text-[#8A847A]">
            Drop an audio file here or browse your device to get started.
          </p>
        </div>

        <button
          type="button"
          data-testid="import-audio-btn"
          disabled={isProcessing}
          onClick={handleOpenFileDialog}
          className="mt-1 flex h-9 items-center gap-2 rounded-lg border border-[#C94B2D] bg-[#E05A3A] px-4 text-[13px] font-medium text-white shadow-[0_2px_0_0_#A93C21] hover:bg-[#D14F30] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] focus-visible:ring-offset-2 transition-all disabled:opacity-50"
        >
          <Upload className="h-4 w-4 stroke-[1.75]" />
          <span>Import Audio</span>
        </button>

        <span className="text-[12px] text-[#8A847A]">
          Supports MP3, WAV and M4A
        </span>
      </div>
    </div>
  );
};
