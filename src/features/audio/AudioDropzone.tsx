/**
 * AudioDropzone component for IELTS Listening Studio.
 * Displays empty state with drag-and-drop zone and native/browser file picker.
 */

import React, { useEffect, useState, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { Upload, CassetteTape, Loader2, AlertCircle } from '../../ui/icons';
import {
  getRelatedTargetPosition,
  hasFileTransfer,
  stepDragEnterCounter,
  stepDragLeaveCounter,
} from '../../app/fileDrop';
import type { AudioDropzoneProps } from './types';
import {
  ALLOWED_AUDIO_EXTENSIONS,
  extractWebAudioMetadata,
  importAudio,
  importAudioBytes,
  isAudioExtensionAllowed,
} from './api';

const AUDIO_ACCEPT_ATTR = `${ALLOWED_AUDIO_EXTENSIONS.map((ext) => `.${ext}`).join(',')},audio/*`;

function getAudioErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  if (
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string' &&
    (err as { message: string }).message
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}

export const AudioDropzone: React.FC<AudioDropzoneProps> = ({
  onAudioImported,
  onError,
  isExternalImporting = false,
  externalDragging = false,
  className = '',
  isReplacing = false,
}) => {
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef<number>(0);
  const isProcessingRef = useRef<boolean>(false);

  const busy = isProcessing || isExternalImporting;
  isProcessingRef.current = busy;

  // Reset drag highlight cleanly if drag ends or window loses focus outside dropzone
  useEffect(() => {
    const resetDragState = () => {
      dragCounterRef.current = 0;
      setIsDragging(false);
    };
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    return () => {
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
    };
  }, []);

  // Process a local File object from browser picker or HTML5 drag-and-drop
  const handleProcessFile = async (file: File) => {
    if (isProcessingRef.current) return;
    isProcessingRef.current = true;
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
      const msg = getAudioErrorMessage(err, 'Failed to decode audio file');
      setErrorMessage(msg);
      onError?.(msg);
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  // Open file dialog (Tauri native dialog if available, else hidden <input type="file">)
  const handleOpenFileDialog = async () => {
    if (isProcessingRef.current) return;
    isProcessingRef.current = true;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      if (isTauri()) {
        let selected: string | string[] | null = null;
        let dialogSucceeded = false;
        try {
          const { open: openFileDialog } = await import('@tauri-apps/plugin-dialog');
          selected = await openFileDialog({
            multiple: false,
            directory: false,
            filters: [
              {
                name: 'Audio Files',
                extensions: [...ALLOWED_AUDIO_EXTENSIONS],
              },
            ],
          });
          dialogSucceeded = true;
        } catch (dialogErr) {
          console.warn('Tauri openFileDialog failed, falling back to browser picker:', dialogErr);
          fileInputRef.current?.click();
          return;
        }

        if (dialogSucceeded && selected && typeof selected === 'string') {
          const { metadata, sourceUrl } = await importAudio(selected);
          onAudioImported(metadata, sourceUrl);
        }
      } else {
        fileInputRef.current?.click();
      }
    } catch (err) {
      console.error('Audio import failed:', err);
      const msg = getAudioErrorMessage(err, 'Failed to import audio file');
      setErrorMessage(msg);
      onError?.(msg);
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  // Hardened HTML5 drag-and-drop handlers (ignore non-file drags, prevent child dragleave flicker)
  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    const relatedPosition = getRelatedTargetPosition(e.currentTarget, e.relatedTarget);
    dragCounterRef.current = stepDragEnterCounter(dragCounterRef.current, relatedPosition);
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = isProcessingRef.current ? 'none' : 'copy';
    if (dragCounterRef.current === 0) {
      dragCounterRef.current = 1;
    }
    if (!isDragging) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    const relatedPosition = getRelatedTargetPosition(e.currentTarget, e.relatedTarget);
    dragCounterRef.current = stepDragLeaveCounter(dragCounterRef.current, relatedPosition);
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);

    if (isProcessingRef.current) return;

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

  const effectiveDragging = isDragging || externalDragging;

  return (
    <div
      data-testid="audio-dropzone"
      className={`flex flex-col gap-2 ${className}`}
    >
      {/* Hidden browser file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept={AUDIO_ACCEPT_ATTR}
        onChange={handleFileInputChange}
        className="hidden"
        aria-label="Upload audio file"
      />

      {/* Persistent inline error notification */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-3 text-[13px] text-[#C93B2B]"
        >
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
        data-dragging={effectiveDragging}
        aria-busy={busy}
      >
        <div className="audio-drop-label">
          <span className="audio-source-icon" aria-hidden="true"><CassetteTape size={21} strokeWidth={1.65} /></span>
          <div className="min-w-0">
            <h3 className="audio-drop-title">
              {busy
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
          disabled={busy}
          onClick={handleOpenFileDialog}
          className="studio-primary-button audio-import-button"
        >
          {busy
            ? <Loader2 aria-hidden="true" size={16} className="motion-safe:animate-spin" />
            : <Upload aria-hidden="true" size={16} strokeWidth={1.75} />}
          Import audio
        </button>
      </div>
    </div>
  );
};
