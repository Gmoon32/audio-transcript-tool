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
} from '../../ui/icons';
import { isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  fetchModelStatus,
  preloadTranslation,
  unloadTranscription,
  unloadTranslation,
  type HonestModelStatus,
} from './api';
import { copyTextToClipboard } from '../../utils/clipboard';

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
    modelsDir: null,
    whisperModelsFound: [],
    translationAvailable: false,
  });
  const [busyAction, setBusyAction] = useState<
    null | 'refresh' | 'preload-trans' | 'unload-trans' | 'unload-whisper'
  >(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedModelsPath, setCopiedModelsPath] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const statusRequestRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const syncStatus = useCallback(async () => {
    const request = ++statusRequestRef.current;
    const next = await fetchModelStatus();
    if (request === statusRequestRef.current) setStatus(next);
  }, []);

  const refreshStatus = useCallback(async () => {
    setBusyAction((prev) => prev || 'refresh');
    setErrorMsg(null);
    try {
      await syncStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to inspect model status',
      );
    } finally {
      setBusyAction(null);
    }
  }, [syncStatus]);

  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    const update = () => {
      if (!disposed) void syncStatus().catch(() => {});
    };

    // Listen first, then read the current status in case preload already finished.
    listen('models://startup-preload-finished', update).then((stop) => {
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      update();
    }, update);

    return () => {
      disposed = true;
      statusRequestRef.current += 1;
      unlisten?.();
    };
  }, [syncStatus]);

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
        className="studio-toolbar-button flex items-center gap-1.5 px-2.5 text-[13px] font-medium"
      >
        <span
          className={`h-2 w-2 rounded-full shrink-0 ${
            !status.runtimeAvailable
              ? 'bg-[var(--text-muted)]'
              : loadedCount > 0
                ? 'bg-[#1F7A5A]'
                : 'bg-[var(--text-muted)]'
          }`}
        />
        <Cpu className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.75} />
        <span className="hidden max-[359px]:inline sm:inline">Models</span>
        <span className="hidden text-[12px] text-[var(--text-muted)] tabular-nums min-[360px]:inline">
          {status.runtimeAvailable ? `${loadedCount}/2 loaded` : 'Browser Preview'}
        </span>
        <ChevronDown
          className={`hidden sm:block h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {isOpen && (
        <div
          data-testid="model-monitor-popover"
          className="absolute right-0 top-full z-50 mt-1.5 w-[calc(100vw-1.5rem)] max-w-80 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 shadow-lg"
          role="dialog"
          aria-label="Offline Model Status"
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
            <div>
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                Offline Model Status
              </h3>
              <p className="text-[12px] text-[var(--text-muted)]">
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
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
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
            <div className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              <Info
                className="h-4 w-4 shrink-0 text-[var(--accent-primary)] mt-0.5"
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
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--bg-tray)] text-[var(--text-secondary)]">
                  <Brain className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      Whisper ASR
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        !status.runtimeAvailable
                          ? 'bg-[var(--bg-tray)] text-[var(--text-secondary)]'
                          : status.whisperLoaded
                            ? 'bg-[#E7F5EF] text-[#1F7A5A]'
                            : 'bg-[var(--bg-tray)] text-[var(--text-secondary)]'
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
                    <p className="truncate text-[12px] text-[var(--text-muted)]">
                      {status.whisperModel ||
                        (status.whisperModelsFound.length > 0
                          ? `Ready (${status.whisperModelsFound[0]})`
                          : 'Missing ggml-*.bin on disk')}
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
                className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
              >
                <Power className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>
                  {busyAction === 'unload-whisper' ? 'Unloading…' : 'Unload'}
                </span>
              </button>
            </div>
          </div>

          {/* OPUS-MT Translation Row */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--bg-tray)] text-[var(--text-secondary)]">
                  <Languages className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      OPUS-MT EN-VI
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        !status.runtimeAvailable
                          ? 'bg-[var(--bg-tray)] text-[var(--text-secondary)]'
                          : status.translationLoaded
                            ? 'bg-[#E7F5EF] text-[#1F7A5A]'
                            : 'bg-[var(--bg-tray)] text-[var(--text-secondary)]'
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
                    <p className="truncate text-[12px] text-[var(--text-muted)]">
                      {status.translationModel ||
                        (status.translationAvailable
                          ? 'Ready on disk (not loaded)'
                          : 'Missing opus-mt-en-vi/')}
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
                  className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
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
                  className="flex h-7 items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[12px] font-medium text-[var(--accent-hover)] hover:bg-[var(--selection-bg)] active:translate-y-[1px] active:shadow-none disabled:border-[var(--border-strong)] disabled:bg-[var(--bg-surface)] disabled:text-[var(--text-muted)] disabled:opacity-45 disabled:shadow-none disabled:cursor-not-allowed transition-all cursor-pointer"
                >
                  <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>
                    {busyAction === 'preload-trans' ? 'Loading…' : 'Preload'}
                  </span>
                </button>
              )}
            </div>
          </div>

          {status.runtimeAvailable &&
            (status.whisperModelsFound.length === 0 || !status.translationAvailable) && (
              <div className="space-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                <p className="font-medium text-[var(--text-primary)]">
                  Offline AI models setup required
                </p>
                <p>
                  Place{' '}
                  {status.whisperModelsFound.length === 0 && (
                    <code>ggml-tiny.en.bin</code>
                  )}
                  {status.whisperModelsFound.length === 0 && !status.translationAvailable && ' and '}
                  {!status.translationAvailable && <code>opus-mt-en-vi/</code>}
                  {' '}into your models folder, then click Refresh:
                </p>
                {status.modelsDir && (
                  <div className="flex items-center gap-1.5">
                    <code className="flex-1 truncate rounded bg-[var(--bg-tray)] px-1.5 py-0.5 text-[11px]">
                      {status.modelsDir}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void copyTextToClipboard(status.modelsDir ?? '').then((ok) => {
                          if (!ok) return;
                          setCopiedModelsPath(true);
                          if (copyTimerRef.current !== null) {
                            clearTimeout(copyTimerRef.current);
                          }
                          copyTimerRef.current = setTimeout(() => {
                            setCopiedModelsPath(false);
                            copyTimerRef.current = null;
                          }, 1800);
                        });
                      }}
                      className="shrink-0 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {copiedModelsPath ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
              </div>
            )}

          {status.runtimeAvailable && (
            <div className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2 text-[12px] text-[var(--text-muted)]">
              <Database className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>SQLite Local Storage</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
