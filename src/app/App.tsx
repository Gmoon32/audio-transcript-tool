import { memo, useState, useCallback, useEffect, useRef, useMemo } from 'react';
import './App.css';
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import {
  ArrowLeftRight,
  AudioLines,
  GripVertical,
  FileText,
  TextAlignStart,
} from '../ui/icons';
import {
  AudioPlayer,
  AudioWorkspace,
  useAudioPlayback,
  type AudioMetadata,
  type TranscriptionActionState,
} from '../features/audio';
import {
  TranscriptRenderer,
  TranscriptionProgress,
  startTranscription,
  getTranscriptionStatus,
  cancelTranscription,
  getTranscript,
  getFullScript,
  getTimeline,
  type Transcript,
  type FullScriptResponse,
  type TimelineResponse,
} from '../features/transcript';
import { QuestionPanel, type DocumentMetadata } from '../features/questions';
import {
  SessionSwitcher,
  ModelMonitorPopover,
  createBlankSession,
  listLearningSessions,
  saveLearningSession,
  deleteLearningSession,
  getSavedActiveSessionId,
  saveActiveSessionId,
  isValidUuid,
  type IeltsPart,
  type LearningSession,
} from '../features/sessions';

const DRAFT_WORKSPACE_KEY = '__draft__';
const SPLIT_STORAGE_KEY = 'ielts_listening_split_percent_v2';
const SWAP_STORAGE_KEY = 'ielts_listening_swapped_v2';
const MIN_SPLIT_PERCENT = 28;
const MAX_SPLIT_PERCENT = 72;
const DEFAULT_SPLIT_PERCENT = 50;

const MemoQuestionPanel = memo(QuestionPanel);
const MemoSessionSwitcher = memo(SessionSwitcher);
const MemoModelMonitorPopover = memo(ModelMonitorPopover);

interface SessionWorkspaceCache {
  audioMetadata: AudioMetadata | null;
  audioSourceUrl: string | null;
  transcript: Transcript | null;
  fullScript: FullScriptResponse | null;
  timeline: TimelineResponse | null;
  transcriptionState: TranscriptionActionState;
  transcriptionError: string | null;
  revision: number;
}

interface ActiveJobContext {
  jobId: string;
  workspaceKey: string;
  sessionId: string;
  reqSeq: number;
  audioId: string;
}

function clampSplitPercent(value: number): number {
  return Math.max(
    MIN_SPLIT_PERCENT,
    Math.min(MAX_SPLIT_PERCENT, Math.round(value * 10) / 10),
  );
}

function readStoredSplitPercent(): number {
  try {
    const raw = localStorage.getItem(SPLIT_STORAGE_KEY);
    if (!raw) return DEFAULT_SPLIT_PERCENT;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return clampSplitPercent(parsed);
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_SPLIT_PERCENT;
}

function readStoredSwapped(): boolean {
  try {
    return localStorage.getItem(SWAP_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function createEmptyWorkspace(): SessionWorkspaceCache {
  return {
    audioMetadata: null,
    audioSourceUrl: null,
    transcript: null,
    fullScript: null,
    timeline: null,
    transcriptionState: 'idle',
    transcriptionError: null,
    revision: 1,
  };
}

function isMissingModelError(msg: string): boolean {
  const lower = msg.toLowerCase();
  if (lower.includes('model_not_found') || lower.includes('transcript_not_found')) {
    return true;
  }
  if (lower.includes('model')) {
    return true;
  }
  return lower.includes('not found') && !lower.includes('audio');
}

function buildRestoredAudioMetadata(
  session: LearningSession,
  sourceUrl: string | null,
): AudioMetadata | null {
  if (!session.audio_file_path) {
    return null;
  }
  const fileName =
    session.metadata?.audioFileName ||
    session.audio_file_path.split(/[/\\]/).pop() ||
    'Audio.wav';
  const ext = fileName.split('.').pop()?.toLowerCase() || 'wav';
  return {
    id: `audio-${session.id}`,
    fileName,
    format: ext,
    durationMs: session.metadata?.audioDurationMs || 0,
    sampleRate: session.metadata?.audioSampleRate || 16000,
    channels: session.metadata?.audioChannels || 1,
    fileSizeBytes: session.metadata?.audioFileSizeBytes || 0,
    sha256: session.audio_hash || '',
    createdAt: session.updated_at,
    filePath: session.audio_file_path,
    sourceUrl: sourceUrl || undefined,
  };
}

function createInitialWorkspaceForSession(
  session: LearningSession,
): SessionWorkspaceCache {
  const restoredUrl =
    isTauri() && session.audio_file_path
      ? convertFileSrc(session.audio_file_path)
      : null;
  const restoredMeta = buildRestoredAudioMetadata(session, restoredUrl);

  return {
    audioMetadata: restoredMeta,
    audioSourceUrl: restoredUrl,
    transcript: null,
    fullScript: null,
    timeline: null,
    transcriptionState: restoredMeta ? 'ready' : 'idle',
    transcriptionError: null,
    revision: 1,
  };
}

export function App() {
  // Zero demo data: starts genuinely empty when no real user sessions exist
  const [sessions, setSessions] = useState<LearningSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<
    Record<string, SessionWorkspaceCache>
  >(() => ({
    [DRAFT_WORKSPACE_KEY]: createEmptyWorkspace(),
  }));

  // Resizer & Panel Orientation State
  const [splitPercent, setSplitPercent] = useState<number>(
    readStoredSplitPercent,
  );
  const [isSwapped, setIsSwapped] = useState<boolean>(readStoredSwapped);
  const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const [mobileTab, setMobileTab] = useState<'audio_transcript' | 'document'>(
    'audio_transcript',
  );

  // Active Transcription Job Context
  const [activeJob, setActiveJob] = useState<ActiveJobContext | null>(null);

  const mainRef = useRef<HTMLElement | null>(null);
  const splitPointerId = useRef<number | null>(null);
  const activeRequestSeqRef = useRef<number>(0);
  const activeAudioIdRef = useRef<string | null>(null);
  const completedJobsRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<LearningSession[]>(sessions);
  sessionsRef.current = sessions;

  const activeJobRef = useRef<ActiveJobContext | null>(activeJob);
  activeJobRef.current = activeJob;

  const workspaceKey = currentSessionId ?? DRAFT_WORKSPACE_KEY;

  const currentSession = useMemo(
    () =>
      currentSessionId
        ? sessions.find((s) => s.id === currentSessionId) || null
        : null,
    [sessions, currentSessionId],
  );

  const activeWorkspace = useMemo(
    () => workspaces[workspaceKey] || createEmptyWorkspace(),
    [workspaces, workspaceKey],
  );

  const playback = useAudioPlayback({
    src: activeWorkspace.audioSourceUrl,
    initialDurationMs: activeWorkspace.audioMetadata?.durationMs || 0,
  });

  // Persist splitPercent to localStorage
  useEffect(() => {
    if (isDraggingSplit) return;
    try {
      localStorage.setItem(SPLIT_STORAGE_KEY, String(splitPercent));
    } catch {
      // Ignore storage errors
    }
  }, [isDraggingSplit, splitPercent]);

  // Persist swap preference to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(SWAP_STORAGE_KEY, String(isSwapped));
    } catch {
      // Ignore storage errors
    }
  }, [isSwapped]);

  // Track viewport breakpoint
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const update = () => setIsDesktop(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  // Load persisted real user sessions (returns [] on fresh startup)
  useEffect(() => {
    let cancelled = false;
    listLearningSessions().then((loaded) => {
      if (cancelled || loaded.length === 0) return;

      setSessions(loaded);
      const savedId = getSavedActiveSessionId();
      const target = loaded.find((s) => s.id === savedId) || loaded[0];

      setCurrentSessionId(target.id);
      setWorkspaces((prev) => prev[target.id]
        ? prev
        : { ...prev, [target.id]: createInitialWorkspaceForSession(target) });

      const restoredAudioId = target.audio_file_path
        ? `audio-${target.id}`
        : null;
      activeAudioIdRef.current = restoredAudioId;
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Hydrate persisted real transcript from SQLite in Tauri when switching to an already-transcribed session
  useEffect(() => {
    if (!isTauri() || !currentSession) return;
    if (
      activeWorkspace.transcript !== null ||
      (!currentSession.transcript_id &&
        currentSession.status !== 'transcribed' &&
        currentSession.status !== 'completed')
    ) {
      return;
    }

    let cancelled = false;
    const targetSessionId = currentSession.id;
    const targetTranscriptId = currentSession.transcript_id || undefined;
    const reqSeq = ++activeRequestSeqRef.current;

    Promise.all([
      getTranscript(targetSessionId, targetTranscriptId),
      getFullScript(targetSessionId, targetTranscriptId),
      getTimeline(targetSessionId, targetTranscriptId),
    ])
      .then(([tr, fs, tl]) => {
        if (cancelled || reqSeq !== activeRequestSeqRef.current) return;
        if (!tr || tr.sentences.length === 0) return;
        setWorkspaces((prev) => {
          const existing =
            prev[targetSessionId] ||
            createInitialWorkspaceForSession(currentSession);
          return {
            ...prev,
            [targetSessionId]: {
              ...existing,
              transcript: tr,
              fullScript: fs,
              timeline: tl,
              transcriptionState: 'completed',
              transcriptionError: null,
              revision: existing.revision + 1,
            },
          };
        });
      })
      .catch(() => {
        // Leave empty state honestly if no persisted transcript exists
      });

    return () => {
      cancelled = true;
    };
  }, [currentSession, activeWorkspace.transcript]);

  // Smooth global pointer tracking while resizing
  const updateSplitFromClientX = useCallback((clientX: number) => {
    const container = mainRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(clampSplitPercent(pct));
  }, []);

  useEffect(() => {
    if (!isDraggingSplit) return;

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    let frame: number | null = null;
    let pendingX: number | null = null;

    const applyPendingSplit = () => {
      frame = null;
      if (pendingX === null) return;
      updateSplitFromClientX(pendingX);
      pendingX = null;
    };

    const handleWindowPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== splitPointerId.current) return;
      pendingX = e.clientX;
      frame ??= requestAnimationFrame(applyPendingSplit);
    };
    const finishDrag = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      applyPendingSplit();
      splitPointerId.current = null;
      setIsDraggingSplit(false);
    };
    const handleWindowPointerUp = (e: PointerEvent) => {
      if (e.pointerId === splitPointerId.current) finishDrag();
    };

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    window.addEventListener('blur', finishDrag);

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      splitPointerId.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
      window.removeEventListener('blur', finishDrag);
    };
  }, [isDraggingSplit, updateSplitFromClientX]);

  // Cancel any in-flight backend transcription job safely
  const abortRunningJobIfAny = useCallback(() => {
    const running = activeJobRef.current;
    if (!running) return;
    setActiveJob(null);
    if (isTauri()) {
      cancelTranscription(running.jobId).catch(() => {});
    }
  }, []);

  // Persist session helper (uses sessionsRef synchronously to avoid React batching races)
  const updateAndSaveSession = useCallback(
    async (
      sessionId: string,
      updater: (prev: LearningSession) => LearningSession,
    ) => {
      const existing = sessionsRef.current.find((s) => s.id === sessionId);
      if (!existing) return;

      const updatedSession: LearningSession = {
        ...updater(existing),
        updated_at: new Date().toISOString(),
      };

      sessionsRef.current = sessionsRef.current.map((s) =>
        s.id === sessionId ? updatedSession : s,
      );
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? updatedSession : s)),
      );

      await saveLearningSession(updatedSession).catch((err) => {
        console.warn('[App] Failed to persist session:', err);
      });
    },
    [],
  );

  // Switch active session cleanly
  const handleSelectSession = useCallback(
    (targetId: string) => {
      const target = sessionsRef.current.find((s) => s.id === targetId);
      if (!target || target.id === currentSessionId) return;

      activeRequestSeqRef.current += 1;
      abortRunningJobIfAny();
      playback.pause();

      setCurrentSessionId(target.id);
      saveActiveSessionId(target.id);

      setWorkspaces((prev) => {
        const ws = prev[target.id] || createInitialWorkspaceForSession(target);
        activeAudioIdRef.current = ws.audioMetadata?.id ?? null;
        if (prev[target.id]) return prev;
        return {
          ...prev,
          [target.id]: ws,
        };
      });
    },
    [currentSessionId, abortRunningJobIfAny, playback],
  );

  // Create a brand new user session
  const handleCreateBlankSession = useCallback(
    async (part: IeltsPart = 'Part 1') => {
      activeRequestSeqRef.current += 1;
      activeAudioIdRef.current = null;
      abortRunningJobIfAny();
      playback.reset();

      const blank = createBlankSession({ part });
      const initialWs = createEmptyWorkspace();

      sessionsRef.current = [blank, ...sessionsRef.current];
      setSessions((prev) => [blank, ...prev]);
      setWorkspaces((prev) => ({ ...prev, [blank.id]: initialWs }));
      setCurrentSessionId(blank.id);
      saveActiveSessionId(blank.id);

      await saveLearningSession(blank).catch((err) => {
        console.warn('[App] Failed to save new session:', err);
      });
    },
    [abortRunningJobIfAny, playback],
  );

  // Rename session
  const handleRenameSession = useCallback(
    async (sessionId: string, newTitle: string) => {
      await updateAndSaveSession(sessionId, (s) => ({
        ...s,
        title: newTitle,
      }));
    },
    [updateAndSaveSession],
  );

  // Delete session (returns cleanly to empty workspace if last session is deleted)
  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
      const deletingActive = sessionId === currentSessionId;

      if (deletingActive) {
        activeRequestSeqRef.current += 1;
        abortRunningJobIfAny();
        playback.reset();

        const nextSession = remaining[0] ?? null;
        setCurrentSessionId(nextSession ? nextSession.id : null);
        saveActiveSessionId(nextSession ? nextSession.id : null);
        activeAudioIdRef.current = null;
      }

      sessionsRef.current = remaining;
      setSessions(remaining);
      setWorkspaces((prev) => {
        const copy = { ...prev };
        delete copy[sessionId];
        if (!copy[DRAFT_WORKSPACE_KEY]) {
          copy[DRAFT_WORKSPACE_KEY] = createEmptyWorkspace();
        }
        return copy;
      });

      await deleteLearningSession(sessionId).catch((err) => {
        console.warn('[App] Failed to delete session:', err);
      });
    },
    [currentSessionId, abortRunningJobIfAny, playback],
  );

  // Link imported document ID to active session when one exists
  const handleDocumentImported = useCallback(
    (doc: DocumentMetadata) => {
      if (!currentSessionId || !isValidUuid(doc.id)) return;
      updateAndSaveSession(currentSessionId, (s) => ({
        ...s,
        document_ids: s.document_ids.includes(doc.id)
          ? s.document_ids
          : [...s.document_ids, doc.id],
      }));
    },
    [currentSessionId, updateAndSaveSession],
  );

  // Handle newly imported or replaced audio (race-safe: cancels running job & clears stale transcript)
  const handleAudioImported = useCallback(
    (newMeta: AudioMetadata, sourceUrl: string) => {
      activeRequestSeqRef.current += 1;
      activeAudioIdRef.current = newMeta.id;
      abortRunningJobIfAny();

      const targetKey = workspaceKey;
      const normalizedMeta: AudioMetadata = {
        ...newMeta,
        sourceUrl,
      };

      playback.pause();
      playback.loadAudio(sourceUrl, normalizedMeta.durationMs);

      setWorkspaces((prev) => {
        const next: Record<string, SessionWorkspaceCache> = {};
        for (const [key, ws] of Object.entries(prev)) {
          if (
            key !== targetKey &&
            sourceUrl.startsWith('blob:') &&
            ws.audioSourceUrl?.startsWith('blob:') &&
            ws.audioSourceUrl !== sourceUrl
          ) {
            next[key] = {
              ...ws,
              audioSourceUrl: null,
              audioMetadata: ws.audioMetadata
                ? { ...ws.audioMetadata, sourceUrl: undefined }
                : null,
            };
          } else {
            next[key] = ws;
          }
        }
        const existing = next[targetKey] || createEmptyWorkspace();
        next[targetKey] = {
          audioMetadata: normalizedMeta,
          audioSourceUrl: sourceUrl,
          transcript: null,
          fullScript: null,
          timeline: null,
          transcriptionState: 'ready',
          transcriptionError: null,
          revision: existing.revision + 1,
        };
        return next;
      });

      if (currentSessionId) {
        updateAndSaveSession(currentSessionId, (s) => ({
          ...s,
          audio_file_path: normalizedMeta.filePath ?? null,
          audio_hash: normalizedMeta.sha256,
          transcript_id: null,
          status: 'created',
          metadata: {
            ...s.metadata,
            audioFileName: normalizedMeta.fileName,
            audioDurationMs: normalizedMeta.durationMs,
            audioSampleRate: normalizedMeta.sampleRate,
            audioChannels: normalizedMeta.channels,
            audioFileSizeBytes: normalizedMeta.fileSizeBytes,
          },
        }));
      }
    },
    [
      workspaceKey,
      currentSessionId,
      abortRunningJobIfAny,
      playback,
      updateAndSaveSession,
    ],
  );

  // Remove active audio & reset transcript cleanly to empty state
  const handleRemoveAudio = useCallback(() => {
    activeRequestSeqRef.current += 1;
    activeAudioIdRef.current = null;
    abortRunningJobIfAny();
    playback.reset();

    const targetKey = workspaceKey;
    setWorkspaces((prev) => {
      const existing = prev[targetKey] || createEmptyWorkspace();
      return {
        ...prev,
        [targetKey]: {
          ...createEmptyWorkspace(),
          revision: existing.revision + 1,
        },
      };
    });

    if (currentSessionId) {
      updateAndSaveSession(currentSessionId, (s) => {
        const nextMeta = { ...s.metadata };
        delete nextMeta.audioFileName;
        delete nextMeta.audioDurationMs;
        delete nextMeta.audioSampleRate;
        delete nextMeta.audioChannels;
        delete nextMeta.audioFileSizeBytes;
        return {
          ...s,
          audio_file_path: null,
          audio_hash: null,
          transcript_id: null,
          status: 'created',
          metadata: nextMeta,
        };
      });
    }
  }, [workspaceKey, currentSessionId, abortRunningJobIfAny, playback, updateAndSaveSession]);

  // Hydrate real completed transcript from Tauri backend (never fabricates success)
  const applyCompletedTranscript = useCallback(
    async (
      targetKey: string,
      targetSessionId: string,
      reqSeq: number,
      audioId: string,
      transcriptId?: string | null,
    ) => {
      try {
        const [rawTranscript, fullScript, timeline] = await Promise.all([
          getTranscript(targetSessionId, transcriptId || undefined),
          getFullScript(targetSessionId, transcriptId || undefined),
          getTimeline(targetSessionId, transcriptId || undefined),
        ]);

        // Discard stale completion if audio changed, cancelled, or session switched
        if (
          reqSeq !== activeRequestSeqRef.current ||
          audioId !== activeAudioIdRef.current
        ) {
          return;
        }

        if (!rawTranscript || rawTranscript.sentences.length === 0) {
          setWorkspaces((prev) => {
            const existing = prev[targetKey] || createEmptyWorkspace();
            return {
              ...prev,
              [targetKey]: {
                ...existing,
                transcript: null,
                fullScript: null,
                timeline: null,
                transcriptionState: 'missing-model',
                transcriptionError:
                  'Transcription completed without producing speech text. Verify a local Whisper model is installed in models/ and that the audio contains speech.',
              },
            };
          });
          return;
        }

        const transcript: Transcript = {
          ...rawTranscript,
          sessionId: targetSessionId,
        };

        setWorkspaces((prev) => {
          const existing = prev[targetKey] || createEmptyWorkspace();
          return {
            ...prev,
            [targetKey]: {
              ...existing,
              transcript,
              fullScript,
              timeline,
              transcriptionState: 'completed',
              transcriptionError: null,
              revision: existing.revision + 1,
            },
          };
        });

        await updateAndSaveSession(targetSessionId, (s) => ({
          ...s,
          status: 'transcribed',
          transcript_id: transcript.id,
        }));
      } catch (err) {
        if (
          reqSeq !== activeRequestSeqRef.current ||
          audioId !== activeAudioIdRef.current
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isTranscriptNotFound = msg
          .toUpperCase()
          .includes('TRANSCRIPT_NOT_FOUND');
        const isMissingModel = isMissingModelError(msg);

        setWorkspaces((prev) => {
          const existing = prev[targetKey] || createEmptyWorkspace();
          return {
            ...prev,
            [targetKey]: {
              ...existing,
              transcript: null,
              fullScript: null,
              timeline: null,
              transcriptionState: isMissingModel ? 'missing-model' : 'failed',
              transcriptionError: isTranscriptNotFound
                ? 'Whisper model is not configured or no persisted transcript was generated. Place ggml-base.en.bin (or ggml-tiny.en.bin) in models/ and retry.'
                : msg || 'Failed to load transcript.',
            },
          };
        });
      }
    },
    [updateAndSaveSession],
  );

  // Trigger real offline Whisper transcription (zero fake progress/results)
  const handleStartTranscription = useCallback(async () => {
    const meta = activeWorkspace.audioMetadata;
    if (!meta || !isTauri()) return;

    // Prevent double-click duplicate transcription jobs
    if (
      activeWorkspace.transcriptionState === 'transcribing' ||
      activeJobRef.current !== null
    ) {
      return;
    }

    const targetKey = workspaceKey;

    if (!meta.filePath) {
      setWorkspaces((prev) => {
        const existing = prev[targetKey] || createEmptyWorkspace();
        return {
          ...prev,
          [targetKey]: {
            ...existing,
            transcriptionState: 'failed',
            transcriptionError:
              'A local disk file path is required for offline Whisper transcription. Re-import this audio file using the file picker.',
          },
        };
      });
      return;
    }

    // Ensure a valid persisted session UUID exists in SQLite for this transcription
    let resolvedSessionId = currentSessionId;
    let resolvedKey = targetKey;

    if (!resolvedSessionId) {
      const cleanName = meta.fileName.replace(/\.[^.]+$/, '') || 'Listening Session';
      const created = createBlankSession({ title: cleanName, part: 'Part 1' });
      created.audio_file_path = meta.filePath;
      created.audio_hash = meta.sha256;
      created.metadata = {
        ...created.metadata,
        audioFileName: meta.fileName,
        audioDurationMs: meta.durationMs,
        audioSampleRate: meta.sampleRate,
        audioChannels: meta.channels,
        audioFileSizeBytes: meta.fileSizeBytes,
      };
      resolvedSessionId = created.id;
      resolvedKey = created.id;

      sessionsRef.current = [created, ...sessionsRef.current];
      setSessions((prev) => [created, ...prev]);
      setCurrentSessionId(created.id);
      saveActiveSessionId(created.id);

      setWorkspaces((prev) => ({
        ...prev,
        [created.id]: {
          ...(prev[targetKey] || createEmptyWorkspace()),
          transcriptionState: 'transcribing',
          transcriptionError: null,
        },
        [DRAFT_WORKSPACE_KEY]: createEmptyWorkspace(),
      }));

      await saveLearningSession(created).catch((err) => {
        console.warn('[App] Failed to create session before transcription:', err);
      });
    } else {
      setWorkspaces((prev) => {
        const existing = prev[resolvedKey] || createEmptyWorkspace();
        return {
          ...prev,
          [resolvedKey]: {
            ...existing,
            transcriptionState: 'transcribing',
            transcriptionError: null,
          },
        };
      });
    }

    const reqSeq = ++activeRequestSeqRef.current;
    const audioId = meta.id;
    activeAudioIdRef.current = audioId;

    try {
      const res = await startTranscription(
        meta.filePath,
        {
          model: 'base.en',
          language: 'en',
          enableDtw: true,
        },
        resolvedSessionId,
      );

      if (
        reqSeq !== activeRequestSeqRef.current ||
        audioId !== activeAudioIdRef.current
      ) {
        return;
      }

      if (res.isCached && res.transcriptId) {
        await applyCompletedTranscript(
          resolvedKey,
          resolvedSessionId,
          reqSeq,
          audioId,
          res.transcriptId,
        );
        return;
      }

      if (!res.jobId) {
        throw new Error('Backend did not return a transcription job ID.');
      }

      setActiveJob({
        jobId: res.jobId,
        workspaceKey: resolvedKey,
        sessionId: resolvedSessionId,
        reqSeq,
        audioId,
      });

      await updateAndSaveSession(resolvedSessionId, (s) => ({
        ...s,
        status: 'transcribing',
      }));
    } catch (err) {
      if (
        reqSeq !== activeRequestSeqRef.current ||
        audioId !== activeAudioIdRef.current
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isMissingModel = isMissingModelError(msg);

      setWorkspaces((prev) => {
        const existing = prev[resolvedKey] || createEmptyWorkspace();
        return {
          ...prev,
          [resolvedKey]: {
            ...existing,
            transcriptionState: isMissingModel ? 'missing-model' : 'failed',
            transcriptionError: msg || 'Failed to start transcription.',
          },
        };
      });
    }
  }, [
    activeWorkspace.audioMetadata,
    activeWorkspace.transcriptionState,
    workspaceKey,
    currentSessionId,
    applyCompletedTranscript,
    updateAndSaveSession,
  ]);

  const handleTranscriptionCompleted = useCallback(
    async (completedJobId: string) => {
      if (completedJobsRef.current.has(completedJobId)) return;
      completedJobsRef.current.add(completedJobId);

      const job = activeJobRef.current;
      setActiveJob(null);
      if (!job || job.jobId !== completedJobId) return;

      await applyCompletedTranscript(
        job.workspaceKey,
        job.sessionId,
        job.reqSeq,
        job.audioId,
      );
    },
    [applyCompletedTranscript],
  );

  const handleTranscriptionCancelled = useCallback(() => {
    const job = activeJobRef.current;
    setActiveJob(null);
    if (!job) return;
    if (
      job.reqSeq !== activeRequestSeqRef.current ||
      job.audioId !== activeAudioIdRef.current
    ) {
      return;
    }

    setWorkspaces((prev) => {
      const existing = prev[job.workspaceKey] || createEmptyWorkspace();
      return {
        ...prev,
        [job.workspaceKey]: {
          ...existing,
          transcriptionState: 'cancelled',
          transcriptionError: null,
        },
      };
    });

    updateAndSaveSession(job.sessionId, (s) => ({
      ...s,
      status: 'created',
    }));
  }, [updateAndSaveSession]);

  const handleTranscriptionError = useCallback(
    (errMsg: string) => {
      const job = activeJobRef.current;
      setActiveJob(null);
      if (!job) return;
      if (
        job.reqSeq !== activeRequestSeqRef.current ||
        job.audioId !== activeAudioIdRef.current
      ) {
        return;
      }

      const isMissingModel = isMissingModelError(errMsg);

      setWorkspaces((prev) => {
        const existing = prev[job.workspaceKey] || createEmptyWorkspace();
        return {
          ...prev,
          [job.workspaceKey]: {
            ...existing,
            transcriptionState: isMissingModel ? 'missing-model' : 'failed',
            transcriptionError: errMsg || 'Transcription job failed.',
          },
        };
      });

      updateAndSaveSession(job.sessionId, (s) => ({
        ...s,
        status: 'created',
      }));
    },
    [updateAndSaveSession],
  );

  // Real Tauri backup status poller (handles backends emitting only progress events)
  useEffect(() => {
    if (!activeJob || !isTauri()) return;
    const jobId = activeJob.jobId;

    const intervalId = window.setInterval(async () => {
      try {
        const status = await getTranscriptionStatus(jobId);
        if (status.status === 'Completed') {
          window.clearInterval(intervalId);
          handleTranscriptionCompleted(jobId);
        } else if (status.status === 'Cancelled') {
          window.clearInterval(intervalId);
          handleTranscriptionCancelled();
        } else if (status.status === 'Failed') {
          window.clearInterval(intervalId);
          handleTranscriptionError(status.error || 'Transcription failed');
        }
      } catch {
        // Ignore transient polling errors while live event listeners remain active
      }
    }, 550);

    return () => window.clearInterval(intervalId);
  }, [
    activeJob,
    handleTranscriptionCompleted,
    handleTranscriptionCancelled,
    handleTranscriptionError,
  ]);

  const handleResizerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || splitPointerId.current !== null) return;
    e.preventDefault();
    splitPointerId.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events fall back to window listeners
    }
    setIsDraggingSplit(true);
    updateSplitFromClientX(e.clientX);
  };

  const handleResizerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 5 : 2;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSplitPercent((prev) => clampSplitPercent(prev - step));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSplitPercent((prev) => clampSplitPercent(prev + step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setSplitPercent(MIN_SPLIT_PERCENT);
    } else if (e.key === 'End') {
      e.preventDefault();
      setSplitPercent(MAX_SPLIT_PERCENT);
    } else if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault();
      setSplitPercent(DEFAULT_SPLIT_PERCENT);
    }
  };

  const handleToggleSwap = () => {
    setIsDraggingSplit(false);
    setIsSwapped((prev) => !prev);
  };

  const audioIsVisualLeft = !isSwapped;
  const docIsVisualLeft = isSwapped;
  const leftPanelWidth = isDesktop
    ? `calc(${splitPercent}% - var(--split-gutter) / 2)`
    : undefined;
  const roundedSplit = Math.round(splitPercent);
  const hasRealTranscript = Boolean(
    activeWorkspace.transcript && activeWorkspace.transcript.sentences.length > 0,
  );
  const hasAudio = Boolean(activeWorkspace.audioMetadata);
  const isTranscribing =
    activeWorkspace.transcriptionState === 'transcribing' ||
    Boolean(activeJob);

  return (
    <div className="studio-shell flex h-dvh w-full flex-col overflow-hidden">
      <header className="studio-header safe-area-pt z-30 flex min-h-14 shrink-0 items-center justify-between gap-2 px-3 sm:min-h-16 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <span className="studio-mark" aria-hidden="true">
            <AudioLines size={19} strokeWidth={1.7} />
          </span>
          <h1 className="sr-only whitespace-nowrap font-[family-name:var(--font-heading)] text-[17px] font-bold tracking-tight sm:not-sr-only">
            IELTS Listening Studio
          </h1>
          <span className="mx-1 hidden h-5 w-px bg-[var(--border-subtle)] sm:block" aria-hidden="true" />
          <MemoSessionSwitcher
            sessions={sessions}
            activeSession={currentSession}
            onSelectSession={handleSelectSession}
            onCreateBlankSession={handleCreateBlankSession}
            onRenameSession={handleRenameSession}
            onDeleteSession={handleDeleteSession}
          />
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <MemoModelMonitorPopover />

          <button
            type="button"
            data-testid="swap-panels-btn"
            onClick={handleToggleSwap}
            aria-label="Swap left and right panels"
            title="Swap left and right panels"
            className="studio-toolbar-button hidden items-center gap-1.5 px-2.5 text-[13px] font-medium md:flex"
          >
            <ArrowLeftRight className="h-4 w-4" strokeWidth={1.75} />
            <span className="hidden lg:inline">Swap</span>
          </button>
        </div>
      </header>

      <nav aria-label="Study views" className="studio-view-switcher md:hidden">
        <button
          type="button"
          data-testid="mobile-tab-document"
          aria-controls="question-panel"
          aria-current={mobileTab === 'document' ? 'page' : undefined}
          onClick={() => setMobileTab('document')}
          className="mobile-workspace-tab"
        >
          <FileText aria-hidden="true" size={16} />
          Question paper
        </button>
        <button
          type="button"
          data-testid="mobile-tab-audio-transcript"
          aria-controls="transcript-panel"
          aria-current={mobileTab === 'audio_transcript' ? 'page' : undefined}
          onClick={() => setMobileTab('audio_transcript')}
          className="mobile-workspace-tab"
        >
          <TextAlignStart aria-hidden="true" size={16} />
          Transcript
        </button>
      </nav>
      <main
        ref={mainRef}
        className="studio-workspace relative flex min-h-0 flex-1 [--split-gutter:1.5rem]"
      >
        <section
          data-testid="panel-document"
          id="question-panel"
          style={{
            order: docIsVisualLeft ? 1 : 3,
            width: docIsVisualLeft ? leftPanelWidth : undefined,
          }}
          aria-label="Question paper"
          className={`studio-panel studio-panel--folio flex flex-col min-w-0 min-h-0 overflow-hidden ${
            isDraggingSplit ? 'pointer-events-none' : ''
          } ${mobileTab === 'document' ? 'flex-1 w-full' : 'hidden md:flex'} ${
            docIsVisualLeft
              ? 'md:flex-initial md:min-w-[280px]'
              : 'md:flex-1 md:min-w-[280px]'
          }`}
        >
          <MemoQuestionPanel
            sessionId={currentSessionId}
            isResizing={isDraggingSplit}
            onDocumentImported={handleDocumentImported}
            className="h-full"
          />
        </section>

        {/* Desktop panel divider */}
        <div
          data-testid="split-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize left and right panels"
          aria-valuenow={roundedSplit}
          aria-valuemin={MIN_SPLIT_PERCENT}
          aria-valuemax={MAX_SPLIT_PERCENT}
          tabIndex={0}
          style={{ order: 2 }}
          onPointerDown={handleResizerPointerDown}
          onDoubleClick={() => setSplitPercent(DEFAULT_SPLIT_PERCENT)}
          onKeyDown={handleResizerKeyDown}
          title="Drag to resize panels · Double-click to reset 50/50 · Use ArrowLeft/ArrowRight"
          className="resizer-rail group relative z-20 hidden w-(--split-gutter) shrink-0 cursor-col-resize touch-none select-none items-center justify-center md:flex"
        >
          {/* Floating % Indicator (only visible while actively dragging) */}
          {isDraggingSplit && (
            <div
              data-testid="split-percent-badge"
              className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-[var(--text-primary)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--bg-subtle)] tabular-nums shadow-sm z-30"
            >
              {roundedSplit}% / {100 - roundedSplit}%
            </div>
          )}

          <div
            className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex h-9 w-3.5 items-center justify-center rounded-full border transition-colors ${
              isDraggingSplit
                ? 'border-[var(--accent-hover)] bg-[var(--accent-primary)] text-white'
                : 'border-transparent text-[var(--text-muted)] group-hover:bg-[var(--bg-tray)] group-hover:text-[var(--accent-primary)]'
            }`}
          >
            <GripVertical className="h-3.5 w-3.5" strokeWidth={1.75} />
          </div>
        </div>

        <section
          data-testid="panel-audio-transcript"
          id="transcript-panel"
          style={{
            order: audioIsVisualLeft ? 1 : 3,
            width: audioIsVisualLeft ? leftPanelWidth : undefined,
          }}
          aria-label="Audio and transcript"
          className={`studio-panel studio-panel--notebook flex flex-col min-w-0 min-h-0 overflow-hidden ${
            isDraggingSplit ? 'pointer-events-none' : ''
          } ${
            mobileTab === 'audio_transcript'
              ? 'flex-1 w-full'
              : 'hidden md:flex'
          } ${
            audioIsVisualLeft
              ? 'md:flex-initial md:min-w-[280px]'
              : 'md:flex-1 md:min-w-[280px]'
          }`}
        >
          {/* Top Audio Workspace */}
          <div className="shrink-0">
            <div className="studio-panel-heading">
              <TextAlignStart aria-hidden="true" size={20} strokeWidth={1.75} />
              <h2>Transcript</h2>
            </div>
            <div className="studio-audio-inset">
              <AudioWorkspace
                key={workspaceKey}
                metadata={activeWorkspace.audioMetadata}
                transcriptionState={activeWorkspace.transcriptionState}
                transcriptionError={activeWorkspace.transcriptionError}
                hasTranscript={hasRealTranscript}
                onAudioImported={handleAudioImported}
                onRemoveAudio={handleRemoveAudio}
                onTranscribeClick={isTauri() ? handleStartTranscription : undefined}
              />
            </div>
          </div>

          {/* Real Tauri Transcription Progress (only while an actual job is running) */}
          {activeJob && isTauri() && (
            <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
              <TranscriptionProgress
                jobId={activeJob.jobId}
                onCompleted={handleTranscriptionCompleted}
                onCancelled={handleTranscriptionCancelled}
                onError={handleTranscriptionError}
              />
            </div>
          )}

          {/* Transcript Workspace */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <TranscriptRenderer
              key={`${workspaceKey}:${activeWorkspace.revision}`}
              transcript={activeWorkspace.transcript}
              fullScript={activeWorkspace.fullScript}
              timeline={activeWorkspace.timeline}
              playbackClock={playback.clock}
              audioRef={playback.audioRef}
              isPlaying={playback.isPlaying}
              hasAudio={hasAudio}
              isTranscribing={isTranscribing}
              onSeek={playback.seek}
              sessionId={currentSessionId ?? undefined}
              className="h-full"
            />
          </div>
        </section>
      </main>

      {activeWorkspace.audioMetadata && (
        <footer className="studio-transport" aria-label="Audio playback">
          <AudioPlayer
            key={workspaceKey}
            src={playback.audioSource || activeWorkspace.audioMetadata.sourceUrl}
            metadata={activeWorkspace.audioMetadata}
            playback={playback}
          />
        </footer>
      )}
    </div>
  );
}

export default App;
