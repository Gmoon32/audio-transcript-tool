import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  RotateCw,
} from '../../../ui/icons';
import { formatBytes, formatEta, formatSpeed } from '../progress';
import { formatRelativeCheckTime } from '../storage';
import type { UnsupportedRuntimeReason } from '../types';
import type { UseUpdaterReturn } from '../useUpdater';

export interface UpdateStatusButtonProps {
  updater: UseUpdaterReturn;
  className?: string;
}

function getUnsupportedNoticeCopy(reason: UnsupportedRuntimeReason | null): string {
  switch (reason) {
    case 'dev-build':
      return 'Automatic updates are disabled in local development builds.';
    case 'unconfigured':
      return 'This custom build does not have update signing configured. Official releases are available on GitHub.';
    case 'unsupported-platform':
      return 'In-app automatic updates are unavailable on this platform. Download releases from GitHub.';
    case 'web-preview':
    default:
      return 'Automatic updates are available in the desktop app. Run npm run dev to use the Tauri window.';
  }
}

export const UpdateStatusButton: React.FC<UpdateStatusButtonProps> = ({
  updater,
  className = '',
}) => {
  const {
    state,
    blockers,
    openDialog,
    checkForUpdates,
    startDownload,
    cancelDownload,
    installNow,
    remindLater,
    setAutoCheckEnabled,
    openReleaseUrl,
  } = updater;

  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const hasVisibleUpdate =
    state.status === 'available' && Boolean(state.update) && !state.wasSkippedOnAutoCheck;
  const isBusy =
    state.status === 'checking' ||
    state.status === 'downloading' ||
    state.status === 'installing';

  const progress = state.progress;
  const speedText = formatSpeed(progress?.bytesPerSecond ?? null);
  const etaText = formatEta(progress?.etaSeconds ?? null);

  let buttonToneClass = '';
  if (hasVisibleUpdate) {
    buttonToneClass =
      '!border-[var(--accent-border)] !bg-[var(--accent-soft)] !text-[var(--accent-hover)]';
  } else if (state.status === 'ready') {
    buttonToneClass = '!border-[#FDE68A] !bg-[#FFFBEB] !text-[#B45309]';
  }

  const handleOpenDetails = () => {
    setIsOpen(false);
    openDialog();
  };

  const handlePopoverRestart = () => {
    setIsOpen(false);
    if (blockers.length > 0) {
      openDialog();
    } else {
      void installNow();
    }
  };

  const handleRetryFromPopover = () => {
    const stage = state.error?.retryStage ?? 'check';
    if (stage === 'download' && state.update && state.supportsInAppInstall) {
      void startDownload({ autoInstallWhenReady: false });
    } else if (stage === 'install' && state.update && state.supportsInAppInstall) {
      handlePopoverRestart();
    } else {
      void checkForUpdates();
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        data-testid="update-status-btn"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label="App updates and version status"
        title={`IELTS Listening Studio v${state.currentVersion}`}
        className={`studio-toolbar-button relative flex items-center gap-1.5 px-2.5 text-[13px] font-medium ${buttonToneClass}`}
      >
        {state.status === 'checking' ? (
          <>
            <RefreshCw className="h-3.5 w-3.5 motion-safe:animate-spin" strokeWidth={1.75} />
            <span className="hidden lg:inline">Checking…</span>
          </>
        ) : state.status === 'downloading' ? (
          <>
            <Download className="h-3.5 w-3.5 text-[var(--accent-primary)]" strokeWidth={1.75} />
            <span className="font-mono text-[12px] tabular-nums">
              {progress?.percent !== null && progress?.percent !== undefined
                ? `${progress.percent}%`
                : 'Downloading…'}
            </span>
          </>
        ) : state.status === 'ready' ? (
          <>
            <RotateCw className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">Restart to update</span>
          </>
        ) : state.status === 'installing' ? (
          <>
            <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" strokeWidth={1.75} />
            <span className="hidden sm:inline">Updating…</span>
          </>
        ) : hasVisibleUpdate && state.update ? (
          <>
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]" />
            <ArrowUpCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span className="hidden font-mono text-[12px] tabular-nums lg:inline">
              Update · v{state.update.version}
            </span>
          </>
        ) : (
          <>
            {state.status === 'error' && state.error?.origin === 'manual' && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#C93B2B]" />
            )}
            <ArrowUpCircle className="h-3.5 w-3.5 text-[var(--text-secondary)]" strokeWidth={1.75} />
            <span className="hidden font-mono text-[12px] text-[var(--text-muted)] tabular-nums lg:inline">
              v{state.currentVersion}
            </span>
          </>
        )}

        <ChevronDown
          className={`hidden h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 sm:block ${
            isOpen ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />

        {state.status === 'downloading' && (
          <span className="update-hairline" aria-hidden="true">
            {progress?.percent !== null && progress?.percent !== undefined ? (
              <span
                className="update-hairline-fill"
                style={{ transform: `scaleX(${progress.percent / 100})` }}
              />
            ) : (
              <span className="block h-full w-1/3 rounded-full bg-[var(--accent-primary)] animate-indeterminate" />
            )}
          </span>
        )}
      </button>

      {isOpen && (
        <div
          data-testid="update-popover"
          role="dialog"
          aria-label="App Updates"
          className="absolute right-0 top-full z-50 mt-1.5 w-[calc(100vw-1.5rem)] max-w-80 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 shadow-lg"
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div>
              <div className="flex items-center gap-1.5">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  App Updates
                </h3>
                <span className="rounded bg-[var(--bg-tray)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                  v{state.currentVersion}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Last checked: {formatRelativeCheckTime(state.preferences.lastCheckedAt)}
              </p>
            </div>
          </div>

          {/* Primary Check Button */}
          <button
            type="button"
            data-testid="check-updates-btn"
            onClick={() => void checkForUpdates()}
            disabled={!state.runtimeAvailable || isBusy}
            className="studio-secondary-button flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${state.status === 'checking' ? 'motion-safe:animate-spin' : ''}`}
              strokeWidth={1.75}
            />
            <span>{state.status === 'checking' ? 'Checking for updates…' : 'Check for Updates'}</span>
          </button>

          {/* Runtime Unavailable Card */}
          {!state.runtimeAvailable && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              <div className="flex items-start gap-2">
                <Info
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]"
                  strokeWidth={1.75}
                />
                <span>{getUnsupportedNoticeCopy(state.unsupportedReason)}</span>
              </div>
              {state.unsupportedReason !== 'web-preview' && (
                <button
                  type="button"
                  onClick={() => void openReleaseUrl()}
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-primary)] hover:text-[var(--accent-hover)] hover:underline cursor-pointer"
                >
                  <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                  <span>GitHub Releases</span>
                </button>
              )}
            </div>
          )}

          {/* Up to Date Card */}
          {state.runtimeAvailable && state.status === 'up-to-date' && (
            <div className="flex items-center gap-2 rounded-lg border border-[#BBF7D0] bg-[#E7F5EF] px-2.5 py-2 text-[12px] font-medium text-[#1F7A5A]">
              <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span>You&apos;re up to date</span>
            </div>
          )}

          {/* Available Update Card */}
          {state.status === 'available' && state.update && (
            <div className="space-y-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)]/70 p-2.5">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="font-semibold text-[var(--text-primary)]">New version ready</span>
                <span className="font-mono text-[11px] font-semibold text-[var(--accent-hover)] tabular-nums">
                  v{state.currentVersion} → v{state.update.version}
                </span>
              </div>
              <button
                type="button"
                onClick={handleOpenDetails}
                className="studio-primary-button w-full rounded-lg px-3 py-1.5 text-[12px] font-semibold"
              >
                {state.supportsInAppInstall ? 'Review & Update' : 'Review & Download'}
              </button>
            </div>
          )}

          {/* Downloading Progress Card */}
          {state.status === 'downloading' && progress && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--text-primary)]">
                  Downloading v{state.update?.version}
                </span>
                <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                  {progress.percent !== null ? `${progress.percent}%` : '…'}
                </span>
              </div>
              <div className="relative h-1.5 overflow-hidden rounded-full bg-[var(--bg-tray)]">
                {progress.percent !== null ? (
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)] motion-safe:transition-[width] duration-150"
                    style={{ width: `${progress.percent}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 rounded-full bg-[var(--accent-primary)] animate-indeterminate" />
                )}
              </div>
              <div className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {formatBytes(progress.downloadedBytes)}
                {progress.contentLength !== null ? ` / ${formatBytes(progress.contentLength)}` : ''}
                {speedText ? ` · ${speedText}` : ''}
                {etaText ? ` · ~${etaText}` : ''}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleOpenDetails}
                  className="studio-secondary-button flex-1 rounded-lg px-2 py-1 text-[12px] font-medium"
                >
                  Details
                </button>
                <button
                  type="button"
                  onClick={() => void cancelDownload()}
                  className="studio-secondary-button flex-1 rounded-lg px-2 py-1 text-[12px] font-medium"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Ready to Restart Card */}
          {state.status === 'ready' && state.update && (
            <div className="space-y-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-2.5">
              <p className="text-[12px] font-semibold text-[#B45309]">
                v{state.update.version} downloaded and verified
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handlePopoverRestart}
                  className="studio-primary-button flex-1 rounded-lg px-2.5 py-1.5 text-[12px] font-semibold"
                >
                  Restart &amp; Install
                </button>
                <button
                  type="button"
                  onClick={() => {
                    remindLater();
                    setIsOpen(false);
                  }}
                  className="studio-secondary-button rounded-lg px-2.5 py-1.5 text-[12px] font-medium"
                >
                  Later
                </button>
              </div>
            </div>
          )}

          {/* Error Card */}
          {state.status === 'error' && state.error && (
            <div className="space-y-2 rounded-lg border border-[#F3C2BC] bg-[#FDF2F1] p-2.5 text-[12px] text-[#C93B2B]">
              <div className="flex items-start gap-1.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span className="leading-snug">{state.error.message}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRetryFromPopover}
                  className="rounded-lg border border-[#F3C2BC] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[#C93B2B] hover:bg-[#FEE2E2] cursor-pointer"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => void openReleaseUrl()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#C93B2B] hover:underline cursor-pointer"
                >
                  <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                  <span>GitHub Releases</span>
                </button>
              </div>
            </div>
          )}

          {/* Preferences (Phase 1 MVP: Auto-check switch; Beta toggle deferred to Phase 3) */}
          <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-2.5">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              Check automatically on startup
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={state.preferences.autoCheckEnabled}
              aria-label="Check automatically on startup"
              onClick={() => setAutoCheckEnabled(!state.preferences.autoCheckEnabled)}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                state.preferences.autoCheckEnabled
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-tray)]'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 rounded-full bg-[var(--paper-cream)] shadow-xs transition-transform ${
                  state.preferences.autoCheckEnabled ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
