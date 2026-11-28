import type { StudyActivityBlocker, StudyActivityInput } from './types.ts';

/**
 * Evaluates active study conditions that should pause or prompt before restarting
 * the desktop application to install an update.
 * Phase 1 uses direct boolean guards (YAGNI).
 */
export function evaluateStudyActivityBlockers(
  activity: StudyActivityInput,
): StudyActivityBlocker[] {
  const blockers: StudyActivityBlocker[] = [];

  if (activity.isPlaying) {
    blockers.push({
      kind: 'audio-playing',
      label: 'Audio playback is active',
      detail: 'Playback will be paused before the app restarts.',
    });
  }

  if (activity.isTranscribing) {
    blockers.push({
      kind: 'transcription-active',
      label: 'Whisper transcription is running',
      detail: 'The active transcription job will be cancelled before installing.',
    });
  }

  if (activity.hasUnattachedDraft) {
    blockers.push({
      kind: 'unattached-draft',
      label: 'Unsaved draft audio is open',
      detail: 'Your current audio file is not yet attached to a saved study session.',
    });
  }

  return blockers;
}

export interface PreInstallSequenceOptions {
  isPlaying: boolean;
  isTranscribing: boolean;
  pausePlayback: () => void | Promise<void>;
  cancelTranscription: () => void | Promise<void>;
  installAndRelaunch: () => Promise<void>;
}

/**
 * Executes the strictly ordered pre-install teardown sequence:
 * 1. Pause active audio playback
 * 2. Cancel active Whisper transcription job
 * 3. Invoke Rust atomic teardown + install + relaunch
 *
 * If any pre-install step throws, installation is aborted before touching the installer.
 */
export async function runPreInstallSequence(
  options: PreInstallSequenceOptions,
): Promise<void> {
  if (options.isPlaying) {
    await options.pausePlayback();
  }
  if (options.isTranscribing) {
    await options.cancelTranscription();
  }
  await options.installAndRelaunch();
}
