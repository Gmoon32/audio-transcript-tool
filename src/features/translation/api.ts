/**
 * Tauri 2 IPC client for Bilingual Translation & IELTS Idiom Detection (Marian OPUS-MT EN-VI INT8).
 * Robustly normalizes both snake_case (Rust speaking_core) and camelCase wire representations.
 * Strictly adheres to Zero-Mock architecture: never fabricates fake translations or mock models.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  IdiomMatch,
  ModelMemoryStatus,
  TranscriptTranslationResponse,
  TranslatedSentence,
  TranslationOptions,
  TranslationResponse,
} from './types';
import { BackendUnavailableError } from '../transcript/api';

export { BackendUnavailableError };

// ============================================================================
// Normalizers: Safe mapping between Rust snake_case and Frontend camelCase
// ============================================================================

export function normalizeIdiom(raw: any): IdiomMatch {
  if (!raw) {
    return { phrase: '', ieltsMeaning: '', vietnameseMeaning: '' };
  }
  return {
    phrase: String(raw.phrase ?? ''),
    ielts_meaning: raw.ielts_meaning ?? raw.ieltsMeaning ?? '',
    vietnamese_meaning: raw.vietnamese_meaning ?? raw.vietnameseMeaning ?? '',
    ieltsMeaning: raw.ieltsMeaning ?? raw.ielts_meaning ?? '',
    vietnameseMeaning: raw.vietnameseMeaning ?? raw.vietnamese_meaning ?? '',
  };
}

export function normalizeTranslatedSentence(raw: any): TranslatedSentence {
  const rawIdioms = raw?.idioms ?? [];
  return {
    sentenceIndex: Number(raw?.sentenceIndex ?? raw?.sentence_index ?? 0),
    startTime: Number(raw?.startTime ?? raw?.start_time ?? 0),
    endTime: Number(raw?.endTime ?? raw?.end_time ?? 0),
    originalText: String(raw?.originalText ?? raw?.original_text ?? ''),
    translatedText: String(raw?.translatedText ?? raw?.translated_text ?? ''),
    idioms: Array.isArray(rawIdioms) ? rawIdioms.map(normalizeIdiom) : [],
  };
}

export function normalizeTranscriptTranslation(raw: any): TranscriptTranslationResponse {
  if (!raw) {
    return {
      sessionId: '',
      totalSentences: 0,
      cachedSentences: 0,
      durationMs: 0,
      createdAt: new Date().toISOString(),
      sentences: [],
    };
  }
  const rawSentences = raw.sentences ?? [];
  return {
    sessionId: String(raw.sessionId ?? raw.session_id ?? ''),
    totalSentences: Number(raw.totalSentences ?? raw.total_sentences ?? 0),
    cachedSentences: Number(raw.cachedSentences ?? raw.cached_sentences ?? 0),
    durationMs: Number(raw.durationMs ?? raw.duration_ms ?? 0),
    createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
    sentences: Array.isArray(rawSentences) ? rawSentences.map(normalizeTranslatedSentence) : [],
  };
}

export function normalizeTranslationResponse(raw: any): TranslationResponse {
  if (!raw) {
    return {
      originalText: '',
      normalizedText: '',
      translatedText: '',
      modelName: 'opus-mt-en-vi-int8',
      latencyMs: 0,
      cached: false,
      idiomsDetected: [],
    };
  }
  const rawIdioms = raw.idiomsDetected ?? raw.idioms_detected ?? [];
  return {
    originalText: String(raw.originalText ?? raw.original_text ?? ''),
    normalizedText: String(raw.normalizedText ?? raw.normalized_text ?? ''),
    translatedText: String(raw.translatedText ?? raw.translated_text ?? ''),
    modelName: String(raw.modelName ?? raw.model_name ?? 'opus-mt-en-vi-int8'),
    latencyMs: Number(raw.latencyMs ?? raw.latency_ms ?? 0),
    cached: Boolean(raw.cached ?? false),
    idiomsDetected: Array.isArray(rawIdioms) ? rawIdioms.map(normalizeIdiom) : [],
  };
}

export function normalizeModelMemoryStatus(raw: any): ModelMemoryStatus {
  if (!raw) {
    return {
      whisperLoaded: false,
      translationLoaded: false,
      whisperModel: null,
      translationModel: null,
      runtimeAvailable: true,
      modelsDir: null,
      whisperModelsFound: [],
      translationAvailable: false,
    };
  }
  const rawWhisperFound = raw.whisperModelsFound ?? raw.whisper_models_found;
  return {
    whisperLoaded: Boolean(raw.whisperLoaded ?? raw.whisper_loaded ?? false),
    translationLoaded: Boolean(raw.translationLoaded ?? raw.translation_loaded ?? false),
    whisperModel: raw.whisperModel ?? raw.whisper_model ?? null,
    translationModel: raw.translationModel ?? raw.translation_model ?? null,
    runtimeAvailable: true,
    modelsDir:
      typeof (raw.modelsDir ?? raw.models_dir) === 'string'
        ? String(raw.modelsDir ?? raw.models_dir)
        : null,
    whisperModelsFound: Array.isArray(rawWhisperFound)
      ? rawWhisperFound.map(String)
      : [],
    translationAvailable: Boolean(
      raw.translationAvailable ?? raw.translation_available ?? false,
    ),
  };
}

function mapOptionsToWire(options?: TranslationOptions): any {
  if (!options) return undefined;
  return {
    model: options.model,
    intra_threads: options.intraThreads,
    intraThreads: options.intraThreads,
    max_tokens: options.maxTokens,
    maxTokens: options.maxTokens,
    normalize_spoken_reductions: options.normalizeSpokenReductions,
    normalizeSpokenReductions: options.normalizeSpokenReductions,
    adapt_ielts_idioms: options.adaptIeltsIdioms,
    adaptIeltsIdioms: options.adaptIeltsIdioms,
    use_cache: options.useCache,
    useCache: options.useCache,
  };
}

// ============================================================================
// Real Tauri IPC Methods (Zero Fabricated Data)
// ============================================================================

// In-flight deduplication map keyed by (text, normalized options) so concurrent
// identical calls (e.g. React StrictMode double-effects) share one IPC request.
const inFlightTranslations = new Map<string, Promise<TranslationResponse>>();

function buildTranslationRequestKey(
  text: string,
  options?: TranslationOptions,
): string {
  if (!options) {
    return JSON.stringify([text, null]);
  }
  return JSON.stringify([
    text,
    {
      model: options.model ?? null,
      intraThreads: options.intraThreads ?? null,
      maxTokens: options.maxTokens ?? null,
      normalizeSpokenReductions: options.normalizeSpokenReductions ?? null,
      adaptIeltsIdioms: options.adaptIeltsIdioms ?? null,
      useCache: options.useCache ?? null,
    },
  ]);
}

export async function translateText(
  text: string,
  options?: TranslationOptions,
): Promise<TranslationResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Offline neural translation requires the Tauri desktop environment with Marian OPUS-MT models.',
    );
  }

  const requestKey = buildTranslationRequestKey(text, options);
  const existing = inFlightTranslations.get(requestKey);
  if (existing) {
    return existing;
  }

  const requestPromise = invoke<any>('translate_text', {
    text,
    options: mapOptionsToWire(options),
  })
    .then((raw) => normalizeTranslationResponse(raw))
    .finally(() => {
      if (inFlightTranslations.get(requestKey) === requestPromise) {
        inFlightTranslations.delete(requestKey);
      }
    });

  inFlightTranslations.set(requestKey, requestPromise);
  return requestPromise;
}

export async function translateTranscript(
  sessionId: string,
  options?: TranslationOptions,
): Promise<TranscriptTranslationResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Transcript translation requires the Tauri desktop environment.',
    );
  }

  const raw = await invoke<any>('translate_transcript', {
    sessionId,
    options: mapOptionsToWire(options),
  });
  return normalizeTranscriptTranslation(raw);
}

export async function getTranscriptTranslation(
  sessionId: string,
): Promise<TranscriptTranslationResponse | null> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Transcript translation requires the Tauri desktop environment.',
    );
  }

  const raw = await invoke<any>('get_transcript_translation', {
    sessionId,
  });
  if (!raw) return null;
  return normalizeTranscriptTranslation(raw);
}

export async function getModelStatus(): Promise<ModelMemoryStatus> {
  if (!isTauri()) {
    return {
      whisperLoaded: false,
      translationLoaded: false,
      whisperModel: null,
      translationModel: null,
      runtimeAvailable: false,
    };
  }

  const raw = await invoke<any>('get_model_status');
  return normalizeModelMemoryStatus(raw);
}

export async function preloadTranslationModel(): Promise<boolean> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Preloading translation models requires the Tauri desktop environment.',
    );
  }
  return await invoke<boolean>('preload_translation_model');
}

export async function unloadTranslationModel(): Promise<boolean> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Unloading translation models requires the Tauri desktop environment.',
    );
  }
  return await invoke<boolean>('unload_translation_model');
}

export async function clearTranslationCache(): Promise<number> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Clearing translation cache requires the Tauri desktop environment.',
    );
  }
  return await invoke<number>('clear_translation_cache');
}
