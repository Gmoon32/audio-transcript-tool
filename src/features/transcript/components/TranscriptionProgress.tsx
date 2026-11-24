import React, { useState, useEffect, useRef } from 'react';
import { Loader2, CheckCircle2, AlertCircle, Ban, X } from 'lucide-react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '@tauri-apps/api/core';
import type {
  TranscriptionProgressPayload,
  TranscriptionStateChangedPayload,
} from '../types';
import { cancelTranscription } from '../api';

export interface TranscriptionProgressProps {
  jobId?: string | null;
  onCompleted?: (jobId: string) => void;
  onCancelled?: () => void;
  onError?: (err: string) => void;
  className?: string;
}

export const TranscriptionProgress: React.FC<TranscriptionProgressProps> = ({
  jobId,
  onCompleted,
  onCancelled,
  onError,
  className = '',
}) => {
  const [progress, setProgress] = useState<number>(0);
  const [stage, setStage] = useState<string>('Initializing');
  const [message, setMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<'Running' | 'Completed' | 'Failed' | 'Cancelled'>('Running');
  const [isCancelling, setIsCancelling] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const completedRef = useRef(false);

  useEffect(() => {
    if (!jobId) return;

    completedRef.current = false;
    setProgress(0);
    setStage('Starting transcription...');
    setStatus('Running');
    setErrorText(null);
    setIsCancelling(false);

    let unlistenProgress: UnlistenFn | null = null;
    let unlistenProgressLegacy: UnlistenFn | null = null;
    let unlistenState: UnlistenFn | null = null;
    let unlistenStateLegacy: UnlistenFn | null = null;

    if (isTauri()) {
      listen<TranscriptionProgressPayload>('transcription://progress', (event) => {
        if (event.payload.jobId === jobId) {
          setProgress(Math.min(1.0, Math.max(0, event.payload.progress)));
          setStage(event.payload.stage);
          if (event.payload.message) setMessage(event.payload.message);
        }
      }).then((unlisten) => {
        unlistenProgress = unlisten;
      });

      listen<TranscriptionProgressPayload>('transcription-progress', (event) => {
        if (event.payload.jobId === jobId) {
          setProgress(Math.min(1.0, Math.max(0, event.payload.progress)));
          setStage(event.payload.stage);
          if (event.payload.message) setMessage(event.payload.message);
        }
      }).then((unlisten) => {
        unlistenProgressLegacy = unlisten;
      });

      listen<TranscriptionStateChangedPayload>('transcription://state-changed', (event) => {
        if (event.payload.jobId === jobId) {
          const rawState = event.payload.state;
          if (typeof rawState === 'string') {
            if (rawState === 'Completed') {
              setStatus('Completed');
              setProgress(1.0);
              if (!completedRef.current) {
                completedRef.current = true;
                if (onCompleted) onCompleted(jobId);
              }
            } else if (rawState === 'Cancelled') {
              setStatus('Cancelled');
              if (onCancelled) onCancelled();
            } else if (rawState === 'Failed') {
              setStatus('Failed');
              setErrorText('Transcription failed');
              if (onError) onError('Transcription failed');
            }
          } else if (typeof rawState === 'object' && rawState !== null && 'Failed' in rawState) {
            setStatus('Failed');
            const err = (rawState as { Failed: { error: string } }).Failed.error;
            setErrorText(err);
            if (onError) onError(err);
          }
        }
      }).then((unlisten) => {
        unlistenState = unlisten;
      });

      listen<TranscriptionStateChangedPayload>('transcription-state-changed', (event) => {
        if (event.payload.jobId === jobId) {
          const rawState = event.payload.state;
          if (typeof rawState === 'string' && rawState === 'Completed') {
            setStatus('Completed');
            setProgress(1.0);
            if (!completedRef.current) {
              completedRef.current = true;
              if (onCompleted) onCompleted(jobId);
            }
          }
        }
      }).then((unlisten) => {
        unlistenStateLegacy = unlisten;
      });
    }

    return () => {
      if (unlistenProgress) unlistenProgress();
      if (unlistenProgressLegacy) unlistenProgressLegacy();
      if (unlistenState) unlistenState();
      if (unlistenStateLegacy) unlistenStateLegacy();
    };
  }, [jobId, onCompleted, onCancelled, onError]);

  if (!jobId) return null;

  const handleCancel = async () => {
    setIsCancelling(true);
    try {
      await cancelTranscription(jobId);
      setStatus('Cancelled');
      if (onCancelled) onCancelled();
    } catch (err) {
      console.error('Failed to cancel transcription job', err);
    } finally {
      setIsCancelling(false);
    }
  };

  const hasNumericProgress = progress > 0;
  const percent = Math.round(progress * 100);

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-lg border border-[#E4E0D8] bg-[#FFFFFF] p-3.5 shadow-xs transition-all select-none ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#1D1C1A] text-[#FAF8F5] shadow-[0_1.5px_0_0_rgba(0,0,0,0.28)]">
            {status === 'Completed' ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400" strokeWidth={1.75} />
            ) : status === 'Failed' ? (
              <AlertCircle className="h-4 w-4 text-[#C93B2B]" strokeWidth={1.75} />
            ) : status === 'Cancelled' ? (
              <Ban className="h-4 w-4 text-[#8A847A]" strokeWidth={1.75} />
            ) : (
              <Loader2 className="h-4 w-4 animate-spin text-[#E05A3A]" strokeWidth={1.75} />
            )}
          </div>

          <div>
            <div className="flex items-center gap-2">
              <h4 className="text-xs font-semibold text-[#1D1C1A]">
                {status === 'Completed'
                  ? 'Transcription Finished'
                  : status === 'Cancelled'
                    ? 'Transcription Cancelled'
                    : status === 'Failed'
                      ? 'Transcription Failed'
                      : 'Transcribing Audio...'}
              </h4>
              {hasNumericProgress && status === 'Running' && (
                <span className="rounded bg-[#ECE9E2] px-1.5 py-0.2 font-mono text-[10px] text-[#5C5852] font-semibold tabular-nums border border-[#E4E0D8]">
                  {percent}%
                </span>
              )}
            </div>

            <p className="text-[11px] text-[#8A847A]">
              {stage}
              {message ? ` • ${message}` : ''}
            </p>
          </div>
        </div>

        {status === 'Running' && (
          <button
            type="button"
            onClick={handleCancel}
            disabled={isCancelling}
            className="flex items-center gap-1 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2 py-1 text-xs font-medium text-[#1D1C1A] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none transition-all disabled:opacity-40"
            title="Cancel running transcription job"
            aria-label="Cancel transcription"
          >
            <X className="h-3 w-3" strokeWidth={1.75} />
            <span>{isCancelling ? 'Cancelling...' : 'Cancel'}</span>
          </button>
        )}
      </div>

      {/* Progress Track: Real numeric progress bar or indeterminate CSS animation */}
      <div className="mt-2.5 overflow-hidden rounded-full bg-[#ECE9E2] h-1.5 relative">
        {hasNumericProgress || status !== 'Running' ? (
          <div
            className={`h-full transition-all duration-300 rounded-full ${
              status === 'Completed'
                ? 'bg-[#1F7A5A]'
                : status === 'Failed'
                  ? 'bg-[#C93B2B]'
                  : status === 'Cancelled'
                    ? 'bg-[#8A847A]'
                    : 'bg-[#E05A3A]'
            }`}
            style={{ width: `${status === 'Completed' ? 100 : percent}%` }}
          />
        ) : (
          /* Clean Indeterminate CSS Progress Bar */
          <div className="h-full bg-[#E05A3A] w-1/3 rounded-full animate-indeterminate" />
        )}
      </div>

      {errorText && (
        <div className="mt-2 text-xs text-[#C93B2B] bg-[#FEF2EE] p-2 rounded-lg border border-[#F7CFC3]">
          {errorText}
        </div>
      )}
    </div>
  );
};
