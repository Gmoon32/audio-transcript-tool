/**
 * Session persistence & Model RAM monitor API client.
 * Zero demo data: returns only real user-created sessions (`[]` when empty)
 * and honest model runtime state.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import * as translationApi from '../translation/api';
import type { ModelMemoryStatus } from '../translation';
import type { IeltsPart, LearningSession, SessionMetadata } from './types';

const STORAGE_SESSIONS_KEY = 'ielts_listening_sessions_v2';
const STORAGE_ACTIVE_ID_KEY = 'ielts_listening_active_session_v2';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return Boolean(value && UUID_REGEX.test(value));
}

export function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function createBlankSession(options?: {
  title?: string;
  part?: IeltsPart;
  topic?: string;
}): LearningSession {
  const now = new Date().toISOString();
  const part = options?.part || 'Part 1';
  const title = options?.title?.trim() || `${part} — Listening Session`;
  return {
    id: generateUuid(),
    title,
    audio_file_path: null,
    audio_hash: null,
    document_ids: [],
    transcript_id: null,
    status: 'created',
    created_at: now,
    updated_at: now,
    metadata: {
      part,
      topic: options?.topic || 'Listening Practice',
    },
  };
}

function normalizeSession(raw: unknown): LearningSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id ?? '');
  if (!isValidUuid(id)) return null;

  const rawMeta =
    obj.metadata && typeof obj.metadata === 'object'
      ? (obj.metadata as SessionMetadata)
      : {};

  // Exclude legacy seeded demo entries if any existed in older SQLite rows
  if (rawMeta.isDemo === true) {
    return null;
  }

  return {
    id,
    title: String(obj.title || 'Untitled Session'),
    audio_file_path:
      typeof obj.audio_file_path === 'string' ? obj.audio_file_path : null,
    audio_hash: typeof obj.audio_hash === 'string' ? obj.audio_hash : null,
    document_ids: Array.isArray(obj.document_ids)
      ? obj.document_ids.map(String).filter((d) => isValidUuid(d))
      : [],
    transcript_id:
      typeof obj.transcript_id === 'string' && isValidUuid(obj.transcript_id)
        ? obj.transcript_id
        : null,
    status: (typeof obj.status === 'string'
      ? obj.status
      : 'created') as LearningSession['status'],
    created_at:
      typeof obj.created_at === 'string'
        ? obj.created_at
        : new Date().toISOString(),
    updated_at:
      typeof obj.updated_at === 'string'
        ? obj.updated_at
        : new Date().toISOString(),
    metadata: {
      part: rawMeta.part || 'Part 1',
      topic: rawMeta.topic || 'Listening Practice',
      ...rawMeta,
    },
  };
}

function readLocalSessions(): LearningSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_SESSIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeSession)
      .filter((s): s is LearningSession => s !== null);
  } catch {
    return [];
  }
}

function writeLocalSessions(sessions: LearningSession[]): void {
  try {
    localStorage.setItem(STORAGE_SESSIONS_KEY, JSON.stringify(sessions));
  } catch (err) {
    console.warn('[Sessions] Failed to persist sessions to localStorage:', err);
  }
}

export function getSavedActiveSessionId(): string | null {
  try {
    const id = localStorage.getItem(STORAGE_ACTIVE_ID_KEY);
    return isValidUuid(id) ? id : null;
  } catch {
    return null;
  }
}

export function saveActiveSessionId(sessionId: string | null): void {
  try {
    if (!sessionId) {
      localStorage.removeItem(STORAGE_ACTIVE_ID_KEY);
    } else {
      localStorage.setItem(STORAGE_ACTIVE_ID_KEY, sessionId);
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Returns ONLY real persisted user sessions (`[]` on clean startup).
 */
export async function listLearningSessions(): Promise<LearningSession[]> {
  if (isTauri()) {
    try {
      const rawList = await invoke<unknown[]>('list_learning_sessions');
      const normalized = (rawList || [])
        .map(normalizeSession)
        .filter((s): s is LearningSession => s !== null);
      writeLocalSessions(normalized);
      return normalized;
    } catch (err) {
      console.warn('[Sessions] list_learning_sessions IPC failed:', err);
      return [];
    }
  }

  return readLocalSessions().sort(
    (a, b) =>
      new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
  );
}

export async function saveLearningSession(
  session: LearningSession,
): Promise<void> {
  const safeSession: LearningSession = {
    ...session,
    id: isValidUuid(session.id) ? session.id : generateUuid(),
    document_ids: session.document_ids.filter((id) => isValidUuid(id)),
    transcript_id: isValidUuid(session.transcript_id)
      ? session.transcript_id
      : null,
    updated_at: new Date().toISOString(),
  };

  const current = readLocalSessions();
  const idx = current.findIndex((s) => s.id === safeSession.id);
  const next =
    idx >= 0
      ? current.map((s, i) => (i === idx ? safeSession : s))
      : [safeSession, ...current];
  writeLocalSessions(next);

  if (isTauri()) {
    await invoke<void>('save_learning_session', { session: safeSession });
  }
}

export async function deleteLearningSession(sessionId: string): Promise<void> {
  const remaining = readLocalSessions().filter((s) => s.id !== sessionId);
  writeLocalSessions(remaining);

  if (isTauri() && isValidUuid(sessionId)) {
    try {
      await invoke<void>('delete_learning_session', { sessionId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('NOT_FOUND') && !msg.includes('not found')) {
        throw err;
      }
    }
  }
}

// ============================================================================
// Model RAM Monitor Helpers (Honest Desktop Runtime State)
// ============================================================================

export interface HonestModelStatus extends ModelMemoryStatus {
  runtimeAvailable: boolean;
  modelsDir: string | null;
  whisperModelsFound: string[];
  translationAvailable: boolean;
}

export async function fetchModelStatus(): Promise<HonestModelStatus> {
  if (!isTauri()) {
    return {
      whisperLoaded: false,
      translationLoaded: false,
      whisperModel: null,
      translationModel: null,
      runtimeAvailable: false,
      modelsDir: null,
      whisperModelsFound: [],
      translationAvailable: false,
    };
  }

  const raw = (await translationApi.getModelStatus()) as unknown as Record<
    string,
    unknown
  >;
  const rawWhisperFound = raw?.whisperModelsFound ?? raw?.whisper_models_found;
  const rawModelsDir = raw?.modelsDir ?? raw?.models_dir;
  return {
    whisperLoaded: Boolean(raw?.whisperLoaded ?? raw?.whisper_loaded ?? false),
    translationLoaded: Boolean(
      raw?.translationLoaded ?? raw?.translation_loaded ?? false,
    ),
    whisperModel:
      (raw?.whisperModel ?? raw?.whisper_model ?? null) as string | null,
    translationModel:
      (raw?.translationModel ?? raw?.translation_model ?? null) as string | null,
    runtimeAvailable: raw?.runtimeAvailable !== false,
    modelsDir: typeof rawModelsDir === 'string' && rawModelsDir ? rawModelsDir : null,
    whisperModelsFound: Array.isArray(rawWhisperFound)
      ? rawWhisperFound.map(String)
      : [],
    translationAvailable: Boolean(
      raw?.translationAvailable ?? raw?.translation_available ?? false,
    ),
  };
}

export async function preloadTranslation(): Promise<boolean> {
  if (!isTauri()) {
    throw new Error(
      'Desktop runtime required to load offline OPUS-MT translation models.',
    );
  }
  return await translationApi.preloadTranslationModel();
}

export async function unloadTranslation(): Promise<boolean> {
  if (!isTauri()) {
    throw new Error(
      'Desktop runtime required to unload offline OPUS-MT translation models.',
    );
  }
  return await translationApi.unloadTranslationModel();
}

export async function unloadTranscription(): Promise<boolean> {
  if (!isTauri()) {
    throw new Error(
      'Desktop runtime required to unload offline Whisper transcription models.',
    );
  }
  const mod = translationApi as unknown as Record<string, unknown>;
  if (typeof mod.unloadTranscriptionModel === 'function') {
    return await (mod.unloadTranscriptionModel as () => Promise<boolean>)();
  }
  return await invoke<boolean>('unload_transcription_model');
}
