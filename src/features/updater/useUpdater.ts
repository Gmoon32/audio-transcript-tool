import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { evaluateStudyActivityBlockers } from './activityGuard.ts';
import { createTauriUpdaterTransport } from './api.ts';
import { createUpdaterController, type UpdaterController } from './controller.ts';
import { isBannerSnoozed } from './storage.ts';
import {
  STARTUP_CHECK_DELAY_MS,
  type StudyActivityBlocker,
  type UpdaterState,
  type UpdaterTransport,
} from './types.ts';

export interface UseUpdaterOptions {
  isPlaying: boolean;
  isTranscribing: boolean;
  hasUnattachedDraft: boolean;
  onPausePlayback: () => void | Promise<void>;
  onCancelTranscription: () => void | Promise<void>;
  transport?: UpdaterTransport;
}

export interface UseUpdaterReturn {
  state: UpdaterState;
  blockers: StudyActivityBlocker[];
  shouldShowBanner: boolean;
  isDialogOpen: boolean;
  openDialog: () => void;
  closeDialog: () => void;
  checkForUpdates: () => Promise<void>;
  startDownload: (options?: { autoInstallWhenReady?: boolean }) => Promise<void>;
  cancelDownload: () => Promise<void>;
  installNow: () => Promise<void>;
  skipCurrentVersion: () => Promise<void>;
  remindLater: () => void;
  setAutoCheckEnabled: (enabled: boolean) => void;
  openReleaseUrl: (url?: string) => Promise<void>;
}

export function useUpdater({
  isPlaying,
  isTranscribing,
  hasUnattachedDraft,
  onPausePlayback,
  onCancelTranscription,
  transport,
}: UseUpdaterOptions): UseUpdaterReturn {
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const activityRef = useRef({ isPlaying, isTranscribing, hasUnattachedDraft });
  activityRef.current = { isPlaying, isTranscribing, hasUnattachedDraft };

  const dialogOpenRef = useRef(isDialogOpen);
  dialogOpenRef.current = isDialogOpen;

  const pauseRef = useRef(onPausePlayback);
  pauseRef.current = onPausePlayback;

  const cancelTranscriptionRef = useRef(onCancelTranscription);
  cancelTranscriptionRef.current = onCancelTranscription;

  const [controller] = useState<UpdaterController>(() =>
    createUpdaterController({
      transport: transport ?? createTauriUpdaterTransport(),
      getActivity: () => activityRef.current,
      isDialogOpen: () => dialogOpenRef.current,
      pausePlayback: () => pauseRef.current(),
      cancelTranscription: () => cancelTranscriptionRef.current(),
    }),
  );

  const state = useSyncExternalStore(controller.subscribe, controller.getState);

  useEffect(() => {
    let cancelled = false;
    let startupTimer: ReturnType<typeof setTimeout> | null = null;

    void controller.initialize().then(() => {
      if (cancelled) return;
      startupTimer = setTimeout(() => {
        if (!cancelled) {
          void controller.runStartupAutoCheck();
        }
      }, STARTUP_CHECK_DELAY_MS);
    });

    return () => {
      cancelled = true;
      if (startupTimer !== null) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      controller.disconnect();
    };
  }, [controller]);

  const blockers = useMemo(
    () =>
      evaluateStudyActivityBlockers({
        isPlaying,
        isTranscribing,
        hasUnattachedDraft,
      }),
    [isPlaying, isTranscribing, hasUnattachedDraft],
  );

  const shouldShowBanner = useMemo(() => {
    if (state.status !== 'available' || !state.update) return false;
    if (state.wasSkippedOnAutoCheck) return false;
    if (state.bannerDismissedForSession) return false;
    if (isDialogOpen) return false;
    if (isPlaying || isTranscribing) return false;
    if (isBannerSnoozed(state.preferences.snoozedUntil)) return false;
    return true;
  }, [
    state.status,
    state.update,
    state.wasSkippedOnAutoCheck,
    state.bannerDismissedForSession,
    state.preferences.snoozedUntil,
    isDialogOpen,
    isPlaying,
    isTranscribing,
  ]);

  const openDialog = useCallback(() => {
    setIsDialogOpen(true);
  }, []);

  const closeDialog = useCallback(() => {
    if (controller.getState().status === 'installing') return;
    setIsDialogOpen(false);
  }, [controller]);

  const checkForUpdates = useCallback(
    () => controller.checkForUpdates('manual'),
    [controller],
  );

  const startDownload = useCallback(
    (opts?: { autoInstallWhenReady?: boolean }) => controller.startDownload(opts),
    [controller],
  );

  const cancelDownload = useCallback(() => controller.cancelDownload(), [controller]);
  const installNow = useCallback(() => controller.installNow(), [controller]);

  const skipCurrentVersion = useCallback(async () => {
    await controller.skipCurrentVersion();
    setIsDialogOpen(false);
  }, [controller]);

  const remindLater = useCallback(() => {
    controller.remindLater();
    setIsDialogOpen(false);
  }, [controller]);

  const setAutoCheckEnabled = useCallback(
    (enabled: boolean) => controller.setAutoCheckEnabled(enabled),
    [controller],
  );

  const openReleaseUrl = useCallback(
    (url?: string) => controller.openReleaseUrl(url),
    [controller],
  );

  return {
    state,
    blockers,
    shouldShowBanner,
    isDialogOpen,
    openDialog,
    closeDialog,
    checkForUpdates,
    startDownload,
    cancelDownload,
    installNow,
    skipCurrentVersion,
    remindLater,
    setAutoCheckEnabled,
    openReleaseUrl,
  };
}
