import {
  memo,
  useState,
  useCallback,
  useEffect,
  useRef,
  useMemo,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
} from 'react';
import './App.css';
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import {
  ArrowLeftRight,
  AudioLines,
  Ban,
  FileText,
  TextAlignStart,
  Upload,
} from '../ui/icons';
import {
  AudioPlayer,
  AudioWorkspace,
  extractWebAudioMetadata,
  importAudio,
  importAudioBytes,
  isAudioExtensionAllowed,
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
import {
  QuestionPanel,
  type DocumentMetadata,
  type QuestionPanelHandle,
} from '../features/questions';
import {
  EMPTY_NATIVE_DRAG_VISUAL,
  buildNativeDropPlan,
  getRelatedTargetPosition,
  hasFileTransfer,
  resolveNativeHoverState,
  stepDragEnterCounter,
  stepDragLeaveCounter,
  type NativeDragVisualState,
  type PanelBounds,
  type PanelDragState,
} from './fileDrop';
import {
  dispatchModalDragEnter,
  dispatchModalDragLeave,
  dispatchModalDragOver,
  dispatchModalDrop,
  hasActiveModalFileDropHandler,
} from './modalFileDrop';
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
import {
  useUpdater,
  UpdateStatusButton,
  UpdateBanner,
  UpdateDialog,
} from '../features/updater';
import { WorkspaceDivider, clampSplitPercent, DEFAULT_SPLIT_PERCENT } from './WorkspaceDivider';

const DRAFT_WORKSPACE_KEY = '__draft__';
const SPLIT_STORAGE_KEY = 'ielts_listening_split_percent_v2';
const SWAP_STORAGE_KEY = 'ielts_listening_swapped_v2';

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
  const [mobileTab, setMobileTab] = useState<'audio_transcript' | 'document'>(
    'audio_transcript',
  );

  // Active Transcription Job Context
  const [activeJob, setActiveJob] = useState<ActiveJobContext | null>(null);

  // Drag-and-drop state (native Tauri v2 webview events + full-panel HTML5 audio drops)
  const [nativeDragVisual, setNativeDragVisual] = useState<NativeDragVisualState>(
    EMPTY_NATIVE_DRAG_VISUAL,
  );
  const [html5AudioDragState, setHtml5AudioDragState] = useState<PanelDragState>('none');
  const [audioDropError, setAudioDropError] = useState<string | null>(null);
  const [isAudioDropImporting, setIsAudioDropImporting] = useState<boolean>(false);

  const activeRequestSeqRef = useRef<number>(0);
  const activeAudioIdRef = useRef<string | null>(null);
  const completedJobsRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<LearningSession[]>(sessions);
  sessionsRef.current = sessions;

  const activeJobRef = useRef<ActiveJobContext | null>(activeJob);
  activeJobRef.current = activeJob;

  const questionPanelSectionRef = useRef<HTMLElement | null>(null);
  const transcriptPanelSectionRef = useRef<HTMLElement | null>(null);
  const questionPanelRef = useRef<QuestionPanelHandle | null>(null);
  const nativeDragPathsRef = useRef<string[]>([]);
  const html5AudioDragCounterRef = useRef<number>(0);
  const audioDropImportingRef = useRef<boolean>(false);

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

  // Destructure stable action callbacks so MemoSessionSwitcher & workspace handlers
  // keep stable referential identity across playback state updates.
  const {
    pause: pausePlayback,
    reset: resetPlayback,
    loadAudio: loadPlaybackAudio,
    seek: seekPlayback,
  } = playback;

  // Persist splitPercent to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(SPLIT_STORAGE_KEY, String(splitPercent));
    } catch {
      // Ignore storage errors
    }
  }, [splitPercent]);

  // Persist swap preference to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(SWAP_STORAGE_KEY, String(isSwapped));
    } catch {
      // Ignore storage errors
    }
  }, [isSwapped]);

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
      pausePlayback();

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
    [currentSessionId, abortRunningJobIfAny, pausePlayback],
  );

  // Create a brand new user session
  const handleCreateBlankSession = useCallback(
    async (part: IeltsPart = 'Part 1') => {
      activeRequestSeqRef.current += 1;
      activeAudioIdRef.current = null;
      abortRunningJobIfAny();
      resetPlayback();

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
    [abortRunningJobIfAny, resetPlayback],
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
        resetPlayback();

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
    [currentSessionId, abortRunningJobIfAny, resetPlayback],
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

  // Prune removed document ID from active session JSON
  const handleDocumentRemoved = useCallback(
    (docId: string) => {
      if (!currentSessionId) return;
      updateAndSaveSession(currentSessionId, (s) => ({
        ...s,
        document_ids: s.document_ids.filter((id) => id !== docId),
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
      setAudioDropError(null);

      const targetKey = workspaceKey;
      const normalizedMeta: AudioMetadata = {
        ...newMeta,
        sourceUrl,
      };

      pausePlayback();
      loadPlaybackAudio(sourceUrl, normalizedMeta.durationMs);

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
      pausePlayback,
      loadPlaybackAudio,
      updateAndSaveSession,
    ],
  );

  // Remove active audio & reset transcript cleanly to empty state
  const handleRemoveAudio = useCallback(() => {
    activeRequestSeqRef.current += 1;
    activeAudioIdRef.current = null;
    abortRunningJobIfAny();
    setAudioDropError(null);
    resetPlayback();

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
  }, [workspaceKey, currentSessionId, abortRunningJobIfAny, resetPlayback, updateAndSaveSession]);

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

  const getPanelBounds = useCallback((): PanelBounds => {
    const docRect = questionPanelSectionRef.current?.getBoundingClientRect() ?? null;
    const audioRect = transcriptPanelSectionRef.current?.getBoundingClientRect() ?? null;
    return {
      document: docRect
        ? {
            left: docRect.left,
            top: docRect.top,
            right: docRect.right,
            bottom: docRect.bottom,
            width: docRect.width,
            height: docRect.height,
          }
        : null,
      audio: audioRect
        ? {
            left: audioRect.left,
            top: audioRect.top,
            right: audioRect.right,
            bottom: audioRect.bottom,
            width: audioRect.width,
            height: audioRect.height,
          }
        : null,
    };
  }, []);

  // Import an audio file dropped anywhere on #transcript-panel (HTML5 browser preview / fallback)
  const handleHtml5AudioFileImport = useCallback(
    async (file: File) => {
      if (audioDropImportingRef.current) return;
      audioDropImportingRef.current = true;
      setIsAudioDropImporting(true);
      setAudioDropError(null);
      try {
        if (!isAudioExtensionAllowed(file.name)) {
          const ext = file.name.split('.').pop()?.toLowerCase() || 'unknown';
          throw new Error(
            `Unsupported audio format (.${ext}). Please drop an MP3, WAV, M4A, OGG, FLAC, or AAC file.`,
          );
        }

        if (isTauri()) {
          const { metadata, sourceUrl } = await importAudioBytes(file);
          handleAudioImported(metadata, sourceUrl);
        } else {
          const { metadata, audioUrl } = await extractWebAudioMetadata(file);
          handleAudioImported(metadata, audioUrl);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to decode dropped audio file';
        setAudioDropError(msg);
      } finally {
        audioDropImportingRef.current = false;
        setIsAudioDropImporting(false);
      }
    },
    [handleAudioImported],
  );

  // Import an audio file by OS path from Tauri native onDragDropEvent (zero JS byte copy)
  const handleNativeAudioPathImport = useCallback(
    async (filePath: string): Promise<boolean> => {
      if (audioDropImportingRef.current) return false;
      audioDropImportingRef.current = true;
      setIsAudioDropImporting(true);
      setAudioDropError(null);
      try {
        const { metadata, sourceUrl } = await importAudio(filePath);
        handleAudioImported(metadata, sourceUrl);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to import dropped audio file';
        setAudioDropError(msg);
        return false;
      } finally {
        audioDropImportingRef.current = false;
        setIsAudioDropImporting(false);
      }
    },
    [handleAudioImported],
  );

  const handleNativeDropRef = useRef<
    (paths: string[], position: { x: number; y: number } | null) => Promise<void>
  >(async () => {});

  handleNativeDropRef.current = async (paths, position) => {
    const plan = buildNativeDropPlan(
      paths,
      position,
      window.devicePixelRatio || 1,
      getPanelBounds(),
    );

    const tasks: Promise<unknown>[] = [];

    if (plan.audioPath) {
      tasks.push(handleNativeAudioPathImport(plan.audioPath));
      if (plan.documentPaths.length === 0) {
        setMobileTab('audio_transcript');
      }
    }

    if (plan.documentPaths.length > 0 && questionPanelRef.current) {
      tasks.push(questionPanelRef.current.importPaths(plan.documentPaths));
      if (!plan.audioPath) {
        setMobileTab('document');
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }

    if (plan.errorMessage) {
      if (plan.errorTarget === 'audio') {
        setAudioDropError(plan.errorMessage);
      } else {
        questionPanelRef.current?.setExternalError(plan.errorMessage);
      }
    }
  };

  // Global window guard: prevents browser/WebView2 from navigating away when dropping outside zones
  useEffect(() => {
    const preventFileNavigation = (e: DragEvent) => {
      if (!hasFileTransfer(e.dataTransfer)) return;
      e.preventDefault();
    };
    const resetDragVisuals = () => {
      nativeDragPathsRef.current = [];
      html5AudioDragCounterRef.current = 0;
      setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
      setHtml5AudioDragState('none');
    };

    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    window.addEventListener('dragend', resetDragVisuals);
    window.addEventListener('blur', resetDragVisuals);

    return () => {
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
      window.removeEventListener('dragend', resetDragVisuals);
      window.removeEventListener('blur', resetDragVisuals);
    };
  }, []);

  // Native Tauri v2 OS file drag-and-drop listener (StrictMode-safe async cleanup)
  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    import('@tauri-apps/api/webview')
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((event) => {
          if (cancelled) return;
          const payload = event.payload;

          if (payload.type === 'enter') {
            nativeDragPathsRef.current = payload.paths || [];
            if (dispatchModalDragEnter(nativeDragPathsRef.current)) {
              setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
              return;
            }
            const next = resolveNativeHoverState(
              nativeDragPathsRef.current,
              payload.position,
              window.devicePixelRatio || 1,
              getPanelBounds(),
            );
            setNativeDragVisual(next);
          } else if (payload.type === 'over') {
            if (dispatchModalDragOver(nativeDragPathsRef.current)) {
              setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
              return;
            }
            // Tauri v2 'over' carries position only; reuse cached paths from 'enter'
            const next = resolveNativeHoverState(
              nativeDragPathsRef.current,
              payload.position,
              window.devicePixelRatio || 1,
              getPanelBounds(),
            );
            setNativeDragVisual((prev) =>
              prev.audio === next.audio &&
              prev.document === next.document &&
              prev.hoveredPane === next.hoveredPane
                ? prev
                : next,
            );
          } else if (payload.type === 'leave') {
            nativeDragPathsRef.current = [];
            setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
            if (dispatchModalDragLeave()) {
              return;
            }
          } else if (payload.type === 'drop') {
            const droppedPaths =
              payload.paths && payload.paths.length > 0
                ? payload.paths
                : nativeDragPathsRef.current;
            nativeDragPathsRef.current = [];
            setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
            if (dispatchModalDrop(droppedPaths)) {
              return;
            }
            void handleNativeDropRef.current(droppedPaths, payload.position);
          }
        }),
      )
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch((err) => {
        console.warn('[App] Failed to attach Tauri drag-drop listener:', err);
      });

    return () => {
      cancelled = true;
      nativeDragPathsRef.current = [];
      setNativeDragVisual(EMPTY_NATIVE_DRAG_VISUAL);
      if (unlisten) {
        unlisten();
      }
    };
  }, [getPanelBounds]);

  // Full-region HTML5 drag-and-drop handlers for #transcript-panel (covers empty + loaded AudioFileCard)
  const handleTranscriptPanelDragEnter = (e: ReactDragEvent<HTMLElement>) => {
    if (hasActiveModalFileDropHandler() || !hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    const relatedPosition = getRelatedTargetPosition(e.currentTarget, e.relatedTarget);
    html5AudioDragCounterRef.current = stepDragEnterCounter(
      html5AudioDragCounterRef.current,
      relatedPosition,
    );
    setHtml5AudioDragState('valid');
  };

  const handleTranscriptPanelDragOver = (e: ReactDragEvent<HTMLElement>) => {
    if (hasActiveModalFileDropHandler() || !hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = audioDropImportingRef.current ? 'none' : 'copy';
    if (html5AudioDragCounterRef.current === 0) {
      html5AudioDragCounterRef.current = 1;
    }
    if (html5AudioDragState === 'none') {
      setHtml5AudioDragState('valid');
    }
  };

  const handleTranscriptPanelDragLeave = (e: ReactDragEvent<HTMLElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    const relatedPosition = getRelatedTargetPosition(e.currentTarget, e.relatedTarget);
    html5AudioDragCounterRef.current = stepDragLeaveCounter(
      html5AudioDragCounterRef.current,
      relatedPosition,
    );
    if (html5AudioDragCounterRef.current === 0) {
      setHtml5AudioDragState('none');
    }
  };

  const handleTranscriptPanelDropCapture = () => {
    html5AudioDragCounterRef.current = 0;
    setHtml5AudioDragState('none');
  };

  const handleTranscriptPanelDrop = async (e: ReactDragEvent<HTMLElement>) => {
    if (hasActiveModalFileDropHandler() || !hasFileTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    html5AudioDragCounterRef.current = 0;
    setHtml5AudioDragState('none');

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    await handleHtml5AudioFileImport(files[0]);
  };

  const handleToggleSwap = () => {
    setIsSwapped((prev) => !prev);
  };

  const hasRealTranscript = Boolean(
    activeWorkspace.transcript && activeWorkspace.transcript.sentences.length > 0,
  );
  const hasAudio = Boolean(activeWorkspace.audioMetadata);
  const hasUnattachedDraft = activeWorkspace.audioMetadata !== null && currentSessionId === null;
  const isTranscribing =
    activeWorkspace.transcriptionState === 'transcribing' ||
    Boolean(activeJob);
  const effectiveAudioDragState: PanelDragState =
    nativeDragVisual.audio !== 'none' ? nativeDragVisual.audio : html5AudioDragState;

  const updater = useUpdater({
    isPlaying: playback.isPlaying,
    isTranscribing,
    hasUnattachedDraft,
    onPausePlayback: pausePlayback,
    onCancelTranscription: abortRunningJobIfAny,
  });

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

          <UpdateStatusButton updater={updater} />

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
        className="studio-workspace relative flex min-h-0 flex-1 md:grid"
        style={{ '--split-position': `${splitPercent}%` } as CSSProperties}
      >
        <section
          ref={questionPanelSectionRef}
          data-testid="panel-document"
          id="question-panel"
          style={{ order: isSwapped ? 1 : 3 }}
          aria-label="Question paper"
          className={`studio-panel studio-panel--folio flex-col min-w-0 min-h-0 overflow-hidden ${
            mobileTab === 'document' ? 'flex flex-1' : 'hidden md:flex'
          }`}
        >
          <MemoQuestionPanel
            ref={questionPanelRef}
            sessionId={currentSessionId}
            onDocumentImported={handleDocumentImported}
            onDocumentRemoved={handleDocumentRemoved}
            externalDragState={nativeDragVisual.document}
            className="h-full"
          />
        </section>

        <WorkspaceDivider percent={splitPercent} onResize={setSplitPercent} />

        <section
          ref={transcriptPanelSectionRef}
          data-testid="panel-audio-transcript"
          id="transcript-panel"
          onDragEnter={handleTranscriptPanelDragEnter}
          onDragOver={handleTranscriptPanelDragOver}
          onDragLeave={handleTranscriptPanelDragLeave}
          onDropCapture={handleTranscriptPanelDropCapture}
          onDrop={handleTranscriptPanelDrop}
          style={{ order: isSwapped ? 3 : 1 }}
          aria-label="Audio and transcript"
          className={`studio-panel studio-panel--notebook relative flex-col min-w-0 min-h-0 overflow-hidden ${
            mobileTab === 'audio_transcript'
              ? 'flex flex-1'
              : 'hidden md:flex'
          }`}
        >
          {effectiveAudioDragState !== 'none' && (
            <div
              data-testid="audio-drop-overlay"
              data-drag-state={effectiveAudioDragState}
              className={`pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center p-6 ${
                effectiveAudioDragState === 'invalid'
                  ? 'border-2 border-dashed border-[#C93B2B] bg-[#FEF2F2]/95'
                  : 'border-2 border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]/92'
              }`}
            >
              {effectiveAudioDragState === 'invalid' ? (
                <div className="max-w-xs space-y-2 text-center">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B] shadow-2xs">
                    <Ban className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <p className="text-[15px] font-semibold text-[var(--text-primary)]">
                    Unsupported or unsafe file
                  </p>
                  <p className="text-[13px] text-[#C93B2B]">
                    Drop an MP3, WAV, M4A, OGG, FLAC, or AAC audio file.
                  </p>
                </div>
              ) : (
                <div className="max-w-xs space-y-2 text-center">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-2xs">
                    <Upload className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <p className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {hasAudio ? 'Drop audio to replace track' : 'Drop audio file to import'}
                  </p>
                  <p className="text-[13px] text-[var(--text-secondary)]">
                    Supports MP3, WAV, M4A, OGG, FLAC and AAC
                  </p>
                </div>
              )}
            </div>
          )}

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
                externalDropError={audioDropError}
                onDismissExternalDropError={() => setAudioDropError(null)}
                isExternalImporting={isAudioDropImporting}
                externalDragging={effectiveAudioDragState === 'valid'}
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
              audioRef={playback.audioRef}
              isPlaying={playback.isPlaying}
              hasAudio={hasAudio}
              isTranscribing={isTranscribing}
              onSeek={seekPlayback}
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

      <UpdateBanner updater={updater} />
      <UpdateDialog updater={updater} />
    </div>
  );
}

export default App;
