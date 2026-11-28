import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  Download,
  ExternalLink,
  Loader2,
  RotateCw,
  ShieldCheck,
  X,
} from '../../../ui/icons';
import { formatBytes, formatEta, formatSpeed } from '../progress';
import type { UseUpdaterReturn } from '../useUpdater';
import { ReleaseNotesView } from './ReleaseNotesView';

export interface UpdateDialogProps {
  updater: UseUpdaterReturn;
}

function formatPublishDate(pubDate: string | null): string | null {
  if (!pubDate) return null;
  const parsed = Date.parse(pubDate);
  if (Number.isNaN(parsed)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(parsed));
  } catch {
    return null;
  }
}

export const UpdateDialog: React.FC<UpdateDialogProps> = ({ updater }) => {
  const {
    state,
    blockers,
    isDialogOpen,
    closeDialog,
    checkForUpdates,
    startDownload,
    cancelDownload,
    installNow,
    skipCurrentVersion,
    remindLater,
    openReleaseUrl,
  } = updater;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const isInstalling = state.status === 'installing';

  // Manage focus entry, Tab focus trap, Escape dismissal, and focus restoration
  useEffect(() => {
    if (!isDialogOpen) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const container = dialogRef.current;
    if (container) {
      const focusable = container.querySelector<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      );
      (focusable ?? container).focus();
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!isInstalling) {
          e.preventDefault();
          closeDialog();
        }
        return;
      }

      if (e.key === 'Tab' && container) {
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [isDialogOpen, isInstalling, closeDialog]);

  if (!isDialogOpen || typeof document === 'undefined') {
    return null;
  }

  const update = state.update;
  const formattedDate = formatPublishDate(update?.pubDate ?? null);
  const progress = state.progress;
  const speedText = formatSpeed(progress?.bytesPerSecond ?? null);
  const etaText = formatEta(progress?.etaSeconds ?? null);

  const headingText =
    state.status === 'downloading'
      ? 'Downloading update'
      : state.status === 'ready'
        ? 'Ready to restart'
        : state.status === 'installing'
          ? 'Installing update'
          : state.status === 'error'
            ? 'Update issue'
            : 'Update available';

  const handleRetry = () => {
    const stage = state.error?.retryStage ?? 'check';
    if (stage === 'download' && update && state.supportsInAppInstall) {
      void startDownload({ autoInstallWhenReady: true });
    } else if (stage === 'install' && update && state.supportsInAppInstall) {
      void installNow();
    } else {
      void checkForUpdates();
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#311C1A]/35 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isInstalling) {
          closeDialog();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        tabIndex={-1}
        data-testid="update-dialog"
        className="flex w-[calc(100vw-2rem)] max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl outline-none"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-4">
          <div className="min-w-0 space-y-1.5">
            <h2
              id="update-dialog-title"
              className="font-[family-name:var(--font-heading)] text-[20px] font-bold tracking-tight text-[var(--text-primary)]"
            >
              {headingText}
            </h2>

            {update && (
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono font-semibold text-[var(--accent-hover)] tabular-nums">
                  v{update.currentVersion || state.currentVersion} → v{update.version}
                </span>

                {update.channel === 'beta' && (
                  <span className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] px-1.5 py-0.5 text-[11px] font-semibold text-[#B45309]">
                    Beta
                  </span>
                )}

                {formattedDate && (
                  <span className="text-[var(--text-muted)]">{formattedDate}</span>
                )}
              </div>
            )}

            <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#1F7A5A]">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span>
                {state.supportsInAppInstall
                  ? 'Verified signature · Your study sessions & models are preserved'
                  : 'Official GitHub Release · Manual download required for this build'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={closeDialog}
            disabled={isInstalling}
            aria-label="Close update dialog"
            title={isInstalling ? 'Installation in progress' : 'Close (Esc)'}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>

        {/* Release Notes Body */}
        {update && (
          <div className="max-h-[42vh] overflow-y-auto px-5 py-4">
            <ReleaseNotesView
              notes={update.notes}
              onOpenExternalUrl={(url) => void openReleaseUrl(url)}
            />
          </div>
        )}

        {/* Contextual Status / Progress / Safety Area */}
        <div className="space-y-3 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-5 py-4">
          {state.status === 'downloading' && progress && (
            <div className="space-y-2">
              <div className="relative h-2 overflow-hidden rounded-full bg-[var(--bg-tray)]">
                {progress.percent !== null ? (
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)] motion-safe:transition-[width] duration-150"
                    style={{ width: `${progress.percent}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 rounded-full bg-[var(--accent-primary)] animate-indeterminate" />
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                <span>
                  {formatBytes(progress.downloadedBytes)}
                  {progress.contentLength !== null
                    ? ` / ${formatBytes(progress.contentLength)}`
                    : ''}
                  {progress.percent !== null ? ` (${progress.percent}%)` : ''}
                </span>
                <span>
                  {[speedText, etaText ? `~${etaText} remaining` : null]
                    .filter(Boolean)
                    .join(' · ') || 'Downloading…'}
                </span>
              </div>
            </div>
          )}

          {state.status === 'ready' && (
            <div className="space-y-2.5">
              <div className="flex items-center gap-2 rounded-lg border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-2 text-[12px] font-medium text-[#1F7A5A]">
                <ShieldCheck className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span>Update downloaded and verified. Ready to restart and install.</span>
              </div>

              {blockers.length > 0 && (
                <div
                  role="alert"
                  className="space-y-1.5 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3 text-[12px] text-[#B45309]"
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                    <span>Active study session detected</span>
                  </div>
                  <ul className="list-disc space-y-1 pl-5 text-[12px] leading-snug">
                    {blockers.map((blocker) => (
                      <li key={blocker.kind}>
                        <span className="font-medium">{blocker.label}:</span> {blocker.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {state.status === 'installing' && (
            <div className="flex items-center gap-2.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3 text-[13px] font-medium text-[var(--accent-hover)]">
              <Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin" strokeWidth={1.75} />
              <span>
                Saving database and installing v{update?.version}… The app will restart automatically.
              </span>
            </div>
          )}

          {state.status === 'error' && state.error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[#F3C2BC] bg-[#FDF2F1] p-3 text-[12px] text-[#C93B2B]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span className="leading-relaxed">{state.error.message}</span>
            </div>
          )}

          {/* Footer Action Row */}
          {state.status === 'available' && update && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => void skipCurrentVersion()}
                className="text-[12px] font-medium text-[var(--text-muted)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline cursor-pointer"
              >
                Skip this version
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={remindLater}
                  className="studio-secondary-button rounded-lg px-3 py-1.5 text-[13px] font-medium"
                >
                  Remind me later
                </button>
                {state.supportsInAppInstall ? (
                  <button
                    type="button"
                    data-testid="update-download-btn"
                    onClick={() => void startDownload({ autoInstallWhenReady: true })}
                    className="studio-primary-button inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[13px] font-semibold"
                  >
                    <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>Download &amp; Install</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void openReleaseUrl(update.releaseUrl)}
                    className="studio-primary-button inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[13px] font-semibold"
                  >
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>Download manually from GitHub</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {state.status === 'downloading' && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => void cancelDownload()}
                className="studio-secondary-button rounded-lg px-3 py-1.5 text-[13px] font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={closeDialog}
                className="studio-primary-button rounded-lg px-3.5 py-1.5 text-[13px] font-semibold"
              >
                Continue in background
              </button>
            </div>
          )}

          {state.status === 'ready' && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={remindLater}
                className="studio-secondary-button rounded-lg px-3 py-1.5 text-[13px] font-medium"
              >
                Install Later
              </button>
              <button
                type="button"
                data-testid="update-restart-btn"
                onClick={() => void installNow()}
                className="studio-primary-button inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[13px] font-semibold"
              >
                <RotateCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>{blockers.length > 0 ? 'Stop Activity & Restart' : 'Restart Now'}</span>
              </button>
            </div>
          )}

          {state.status === 'error' && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => void openReleaseUrl(update?.releaseUrl)}
                className="studio-secondary-button inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium"
              >
                <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>Download manually from GitHub</span>
              </button>
              <button
                type="button"
                onClick={handleRetry}
                className="studio-primary-button rounded-lg px-3.5 py-1.5 text-[13px] font-semibold"
              >
                Retry
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
