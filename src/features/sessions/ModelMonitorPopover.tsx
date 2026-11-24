import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Cpu,
  Brain,
  Languages,
  Database,
  RefreshCw,
  Power,
  Zap,
  ChevronDown,
  AlertCircle,
  Info,
} from 'lucide-react';
import { isTauri } from '@tauri-apps/api/core';
import {
  fetchModelStatus,
  preloadTranslation,
  unloadTranscription,
  unloadTranslation,
  type HonestModelStatus,
} from './api';

interface ModelMonitorPopoverProps {
  className?: string;
}

export const ModelMonitorPopover: React.FC<ModelMonitorPopoverProps> = ({
  className = '',
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [status, setStatus] = useState<HonestModelStatus>({
    whisperLoaded: false,
    translationLoaded: false,
    whisperModel: null,
    translationModel: null,
    runtimeAvailable: isTauri(),
  });
  const [busyAction, setBusyAction] = useState<
    null | 'refresh' | 'preload-trans' | 'unload-trans' | 'unload-whisper'
  >(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const refreshStatus = useCallback(async () => {
    setBusyAction((prev) => prev || 'refresh');
    setErrorMsg(null);
    try {
      const next = await fetchModelStatus();
      setStatus(next);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to inspect model status',
      );
    } finally {
      setBusyAction(null);
    }
  }, []);

  useEffect(() => {
    fetchModelStatus()
      .then((next) => setStatus(next))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (isOpen) {
      refreshStatus();
    }
  }, [isOpen, refreshStatus]);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const handleUnloadWhisper = async () => {
    if (!status.runtimeAvailable) return;
    setBusyAction('unload-whisper');
    setErrorMsg(null);
    try {
      await unloadTranscription();
      await refreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to unload Whisper model',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePreloadTranslation = async () => {
    if (!status.runtimeAvailable) return;
    setBusyAction('preload-trans');
    setErrorMsg(null);
    try {
      await preloadTranslation();
      await refreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to load OPUS-MT model',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnloadTranslation = async () => {
    if (!status.runtimeAvailable) return;
    setBusyAction('unload-trans');
    setErrorMsg(null);
    try {
      await unloadTranslation();
      await refreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to unload OPUS-MT model',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const loadedCount =
    (status.whisperLoaded ? 1 : 0) + (status.translationLoaded ? 1 : 0);

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        data-testid="model-monitor-btn"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label="Inspect offline AI model status"
        title="Inspect local Whisper ASR & OPUS-MT model RAM usage"
        className="flex h-8 items-center gap-1.5 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2.5 text-[13px] font-medium text-[#1D1C1A] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none transition-all cursor-pointer"
      >
        <span
          className={`h-2 w-2 rounded-full shrink-0 ${
            !status.runtimeAvailable
              ? 'bg-[#B8B1A6]'
              : loadedCount > 0
                ? 'bg-[#1F7A5A]'
                : 'bg-[#B8B1A6]'
          }`}
        />
        <Cpu className="h-4 w-4 text-[#5C5852]" strokeWidth={1.75} />
        <span className="hidden sm:inline">Models</span>
        <span className="text-[12px] text-[#8A847A] tabular-nums">
          {status.runtimeAvailable ? `${loadedCount}/2 loaded` : 'Browser Preview'}
        </span>
        <ChevronDown
          className={`hidden sm:block h-3.5 w-3.5 text-[#8A847A] transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {isOpen && (
        <div
          data-testid="model-monitor-popover"
          className="absolute right-0 top-full mt-1.5 w-80 rounded-xl border border-[#E4E0D8] bg-[#FFFFFF] p-3 shadow-lg z-50 space-y-2.5"
          role="dialog"
          aria-label="Offline Model Status"
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-[#E4E0D8] pb-2">
            <div>
              <h3 className="text-[13px] font-semibold text-[#1D1C1A]">
                Offline Model Status
              </h3>
              <p className="text-[12px] text-[#8A847A]">
                Manage local ASR &amp; translation memory
              </p>
            </div>
            <button
              type="button"
              onClick={refreshStatus}
              disabled={!status.runtimeAvailable || busyAction !== null}
              aria-label="Refresh model status"
              title={
                status.runtimeAvailable
                  ? 'Refresh model RAM status'
                  : 'Requires Tauri desktop runtime'
              }
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  busyAction === 'refresh' ? 'animate-spin' : ''
                }`}
                strokeWidth={1.75}
              />
            </button>
          </div>

          {!status.runtimeAvailable && (
            <div className="flex items-start gap-2 rounded-lg border border-[#E4E0D8] bg-[#FAF8F5] p-2.5 text-[12px] leading-relaxed text-[#5C5852]">
              <Info
                className="h-4 w-4 shrink-0 text-[#E05A3A] mt-0.5"
                strokeWidth={1.75}
              />
              <span>
                Run <code>npm run dev</code> and use the desktop window to access
                Whisper transcription and OPUS-MT translation.
              </span>
            </div>
          )}

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-[#F3C2BC] bg-[#FDF2F1] p-2 text-[12px] text-[#C93B2B]">
              <AlertCircle
                className="h-4 w-4 shrink-0 mt-0.5"
                strokeWidth={1.75}
              />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Whisper ASR Row */}
          <div className="rounded-lg border border-[#E4E0D8] bg-[#FAF8F5]/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#ECE9E2] text-[#5C5852]">
                  <Brain className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[#1D1C1A]">
                      Whisper ASR
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        !status.runtimeAvailable
                          ? 'bg-[#ECE9E2] text-[#5C5852]'
                          : status.whisperLoaded
                            ? 'bg-[#E7F5EF] text-[#1F7A5A]'
                            : 'bg-[#ECE9E2] text-[#5C5852]'
                      }`}
                    >
                      {!status.runtimeAvailable
                        ? 'Desktop only'
                        : status.whisperLoaded
                          ? 'Loaded'
                          : 'Idle'}
                    </span>
                  </div>
                  {status.runtimeAvailable && (
                    <p className="truncate text-[12px] text-[#8A847A]">
                      {status.whisperModel || 'Loads during transcription'}
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={handleUnloadWhisper}
                disabled={
                  !status.runtimeAvailable ||
                  !status.whisperLoaded ||
                  busyAction !== null
                }
                title={
                  !status.runtimeAvailable
                    ? 'Requires Tauri desktop runtime'
                    : 'Free Whisper model memory from RAM'
                }
                className="flex h-7 items-center gap-1 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2 text-[12px] font-medium text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
              >
                <Power className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>
                  {busyAction === 'unload-whisper' ? 'Unloading…' : 'Unload'}
                </span>
              </button>
            </div>
          </div>

          {/* OPUS-MT Translation Row */}
          <div className="rounded-lg border border-[#E4E0D8] bg-[#FAF8F5]/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#ECE9E2] text-[#5C5852]">
                  <Languages className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[#1D1C1A]">
                      OPUS-MT EN-VI
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        !status.runtimeAvailable
                          ? 'bg-[#ECE9E2] text-[#5C5852]'
                          : status.translationLoaded
                            ? 'bg-[#E7F5EF] text-[#1F7A5A]'
                            : 'bg-[#ECE9E2] text-[#5C5852]'
                      }`}
                    >
                      {!status.runtimeAvailable
                        ? 'Desktop only'
                        : status.translationLoaded
                          ? 'Loaded'
                          : 'Idle'}
                    </span>
                  </div>
                  {status.runtimeAvailable && (
                    <p className="truncate text-[12px] text-[#8A847A]">
                      {status.translationModel || 'Not loaded'}
                    </p>
                  )}
                </div>
              </div>

              {status.translationLoaded ? (
                <button
                  type="button"
                  onClick={handleUnloadTranslation}
                  disabled={!status.runtimeAvailable || busyAction !== null}
                  title="Free OPUS-MT ONNX session from RAM"
                  className="flex h-7 items-center gap-1 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2 text-[12px] font-medium text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
                >
                  <Power className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>
                    {busyAction === 'unload-trans' ? 'Unloading…' : 'Unload'}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handlePreloadTranslation}
                  disabled={!status.runtimeAvailable || busyAction !== null}
                  title={
                    !status.runtimeAvailable
                      ? 'Requires Tauri desktop runtime'
                      : 'Load OPUS-MT INT8 model into RAM'
                  }
                  className="flex h-7 items-center gap-1 rounded-lg border border-[#F7CFC3] bg-[#FEF2EE] px-2 text-[12px] font-medium text-[#C94B2D] shadow-[0_1.5px_0_0_#F7CFC3] hover:bg-[#FDE7DF] active:translate-y-[1px] active:shadow-none disabled:border-[#D8D3C8] disabled:bg-[#FDFCFA] disabled:text-[#8A847A] disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
                >
                  <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>
                    {busyAction === 'preload-trans' ? 'Loading…' : 'Preload'}
                  </span>
                </button>
              )}
            </div>
          </div>

          {status.runtimeAvailable && (
            <div className="flex items-center gap-1.5 border-t border-[#E4E0D8] pt-2 text-[12px] text-[#8A847A]">
              <Database className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>SQLite Local Storage</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
