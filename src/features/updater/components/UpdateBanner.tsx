import React from 'react';
import { ArrowUpCircle, X } from '../../../ui/icons';
import type { UseUpdaterReturn } from '../useUpdater';

export interface UpdateBannerProps {
  updater: UseUpdaterReturn;
}

export const UpdateBanner: React.FC<UpdateBannerProps> = ({ updater }) => {
  const { state, shouldShowBanner, openDialog, remindLater } = updater;

  if (!shouldShowBanner || !state.update) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-banner"
      className="fixed top-[68px] right-4 z-40 flex max-w-sm items-center gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--paper-cream)] px-3.5 py-2.5 shadow-md"
    >
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
        <ArrowUpCircle className="h-4 w-4" strokeWidth={1.75} />
      </div>

      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
          Update <span className="font-mono tabular-nums">v{state.update.version}</span> available
        </p>
        <p className="text-[11px] text-[var(--text-muted)]">
          {state.supportsInAppInstall
            ? 'Signed release ready to review.'
            : 'New release available on GitHub.'}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={openDialog}
          className="studio-primary-button rounded-lg px-2.5 py-1 text-[12px] font-semibold"
        >
          Review
        </button>
        <button
          type="button"
          onClick={remindLater}
          aria-label="Remind me later"
          title="Remind me later"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
};
