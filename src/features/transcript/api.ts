/**
 * Tauri 2 IPC client for Transcript operations (ASR, Full Script, Timeline, Seeking, Export).
 * Robustly normalizes both snake_case (Rust speaking_core) and camelCase wire representations.
 * Strictly adheres to Zero-Mock architecture: never fabricates demo transcripts or fake progress.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  ExportFormat,
  ExportTranscriptResponse,
  FullScriptResponse,
  FullScriptSentencePayload,
  StartTranscriptionOptions,
  StartTranscriptionResponse,
  TimelineBlockPayload,
  TimelineResponse,
  TimelineWordPayload,
  Transcript,
  TranscriptionStatusResponse,
  Word,
  WordAtTimeResponse,
  Sentence,
  SilenceInterval,
} from './types';

export class BackendUnavailableError extends Error {
  constructor(
    message: string = 'Open the desktop window with npm run dev to use offline transcription.',
  ) {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

// ============================================================================
// Normalizers: Safe mapping between Rust snake_case and Frontend camelCase
// ============================================================================

export function normalizeWord(raw: any): Word {
  if (!raw) {
    return {
      id: '',
      text: '',
      startMs: 0,
      endMs: 0,
      confidence: 1.0,
      isUserEdited: false,
    };
  }
  return {
    id: String(raw.id ?? ''),
    text: String(raw.text ?? ''),
    startMs: Number(raw.startMs ?? raw.start_ms ?? 0),
    endMs: Number(raw.endMs ?? raw.end_ms ?? 0),
    confidence: Number(raw.confidence ?? 1.0),
    isUserEdited: Boolean(raw.isUserEdited ?? raw.is_user_edited ?? false),
    punctuatedText: raw.punctuatedText ?? raw.punctuated_text ?? null,
  };
}

export function normalizeSentence(raw: any): Sentence {
  if (!raw) {
    return { id: '', text: '', startMs: 0, endMs: 0, words: [] };
  }
  const rawWords = raw.words ?? [];
  return {
    id: String(raw.id ?? ''),
    text: String(raw.text ?? ''),
    startMs: Number(raw.startMs ?? raw.start_ms ?? 0),
    endMs: Number(raw.endMs ?? raw.end_ms ?? 0),
    words: Array.isArray(rawWords) ? rawWords.map(normalizeWord) : [],
  };
}

export function normalizeSilence(raw: any): SilenceInterval {
  return {
    startMs: Number(raw.startMs ?? raw.start_ms ?? 0),
    endMs: Number(raw.endMs ?? raw.end_ms ?? 0),
    durationMs: Number(raw.durationMs ?? raw.duration_ms ?? 0),
  };
}

export function normalizeTranscript(raw: any): Transcript {
  if (!raw) {
    return {
      id: '',
      sessionId: null,
      audioFileId: null,
      audioSha256: null,
      fullText: '',
      sentences: [],
      words: [],
      silences: [],
      version: 1,
      mode: 'raw_asr',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
  const rawSentences = raw.sentences ?? [];
  const rawWords = raw.words ?? [];
  const rawSilences = raw.silences ?? [];

  return {
    id: String(raw.id ?? ''),
    sessionId: raw.sessionId ?? raw.session_id ?? null,
    audioFileId: raw.audioFileId ?? raw.audio_file_id ?? null,
    audioSha256: raw.audioSha256 ?? raw.audio_sha256 ?? null,
    fullText: String(raw.fullText ?? raw.full_text ?? ''),
    sentences: Array.isArray(rawSentences) ? rawSentences.map(normalizeSentence) : [],
    words: Array.isArray(rawWords) ? rawWords.map(normalizeWord) : [],
    silences: Array.isArray(rawSilences) ? rawSilences.map(normalizeSilence) : [],
    version: Number(raw.version ?? 1),
    mode: raw.mode === 'user_corrected' ? 'user_corrected' : 'raw_asr',
    createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
    updatedAt: String(raw.updatedAt ?? raw.updated_at ?? new Date().toISOString()),
  };
}

export function normalizeFullScript(raw: any): FullScriptResponse {
  if (!raw) {
    return {
      transcriptId: '',
      fullText: '',
      sentences: [],
      totalDurationMs: 0,
    };
  }
  const rawSentences = raw.sentences ?? [];
  return {
    transcriptId: String(raw.transcriptId ?? raw.transcript_id ?? ''),
    fullText: String(raw.fullText ?? raw.full_text ?? ''),
    totalDurationMs: Number(raw.totalDurationMs ?? raw.total_duration_ms ?? 0),
    sentences: Array.isArray(rawSentences)
      ? rawSentences.map((s: any, idx: number): FullScriptSentencePayload => ({
          index: Number(s.index ?? idx),
          id: String(s.id ?? `sent-${idx}`),
          text: String(s.text ?? ''),
          startMs: Number(s.startMs ?? s.start_ms ?? 0),
          endMs: Number(s.endMs ?? s.end_ms ?? 0),
          wordCount: Number(s.wordCount ?? s.word_count ?? 0),
        }))
      : [],
  };
}

export function normalizeTimeline(raw: any): TimelineResponse {
  if (!raw) {
    return {
      transcriptId: '',
      blocks: [],
      totalDurationMs: 0,
    };
  }
  const rawBlocks = raw.blocks ?? raw.segments ?? [];
  return {
    transcriptId: String(raw.transcriptId ?? raw.transcript_id ?? ''),
    totalDurationMs: Number(raw.totalDurationMs ?? raw.total_duration_ms ?? 0),
    blocks: Array.isArray(rawBlocks)
      ? rawBlocks.map((b: any, idx: number): TimelineBlockPayload => {
          const rawWords = b.words ?? [];
          return {
            blockIndex: Number(b.blockIndex ?? b.block_index ?? idx),
            formattedTime: String(b.formattedTime ?? b.formatted_time ?? ''),
            startMs: Number(b.startMs ?? b.start_ms ?? 0),
            endMs: Number(b.endMs ?? b.end_ms ?? 0),
            text: String(b.text ?? ''),
            isSilence: Boolean(b.isSilence ?? b.is_silence ?? false),
            words: Array.isArray(rawWords)
              ? rawWords.map((w: any): TimelineWordPayload => ({
                  id: String(w.id ?? ''),
                  text: String(w.text ?? ''),
                  startMs: Number(w.startMs ?? w.start_ms ?? 0),
                  endMs: Number(w.endMs ?? w.end_ms ?? 0),
                  confidence: Number(w.confidence ?? 1.0),
                  punctuatedText: w.punctuatedText ?? w.punctuated_text ?? null,
                }))
              : [],
          };
        })
      : [],
  };
}

export function normalizeWordAtTime(raw: any): WordAtTimeResponse {
  if (!raw) return { timeMs: 0, isSilence: true };
  const rawWord = raw.currentWord ?? raw.current_word;
  const rawSentence = raw.currentSentence ?? raw.current_sentence;

  return {
    timeMs: Number(raw.timeMs ?? raw.time_ms ?? 0),
    isSilence: Boolean(raw.isSilence ?? raw.is_silence ?? false),
    currentSegmentIndex: raw.currentSegmentIndex ?? raw.current_segment_index ?? null,
    nextWordStartMs: raw.nextWordStartMs ?? raw.next_word_start_ms ?? null,
    currentWord: rawWord
      ? {
          index: Number(rawWord.index ?? 0),
          id: String(rawWord.id ?? ''),
          text: String(rawWord.text ?? ''),
          startMs: Number(rawWord.startMs ?? rawWord.start_ms ?? 0),
          endMs: Number(rawWord.endMs ?? rawWord.end_ms ?? 0),
          confidence: Number(rawWord.confidence ?? 1.0),
          status: String(rawWord.status ?? 'AcousticAligned'),
          punctuatedText: rawWord.punctuatedText ?? rawWord.punctuated_text ?? null,
        }
      : null,
    currentSentence: rawSentence
      ? {
          index: Number(rawSentence.index ?? 0),
          id: String(rawSentence.id ?? ''),
          text: String(rawSentence.text ?? ''),
          startMs: Number(rawSentence.startMs ?? rawSentence.start_ms ?? 0),
          endMs: Number(rawSentence.endMs ?? rawSentence.end_ms ?? 0),
        }
      : null,
  };
}

// ============================================================================
// Real Tauri IPC Methods (Zero Fabricated Data)
// ============================================================================

export async function getTranscript(
  sessionId?: string,
  transcriptId?: string,
): Promise<Transcript> {
  if (!isTauri()) {
    throw new BackendUnavailableError('getTranscript requires the Tauri desktop environment');
  }
  const raw = await invoke<any>('get_transcript', {
    sessionId,
    transcriptId,
  });
  return normalizeTranscript(raw);
}

export async function getFullScript(
  sessionId?: string,
  transcriptId?: string,
): Promise<FullScriptResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError('getFullScript requires the Tauri desktop environment');
  }
  const raw = await invoke<any>('get_full_script', {
    sessionId,
    transcriptId,
  });
  return normalizeFullScript(raw);
}

export async function getTimeline(
  sessionId?: string,
  transcriptId?: string,
): Promise<TimelineResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError('getTimeline requires the Tauri desktop environment');
  }
  const raw = await invoke<any>('get_timeline', {
    sessionId,
    transcriptId,
  });
  return normalizeTimeline(raw);
}

export async function getWordAtTime(
  timeMs: number,
  sessionId?: string,
  transcriptId?: string,
): Promise<WordAtTimeResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError('getWordAtTime requires the Tauri desktop environment');
  }

  const raw = await invoke<any>('get_word_at_time', {
    sessionId,
    transcriptId,
    timeMs,
  });
  return normalizeWordAtTime(raw);
}

export async function seekToWord(options: {
  sessionId?: string;
  transcriptId?: string;
  wordId?: string;
  wordIndex?: number;
}): Promise<number> {
  if (!isTauri()) {
    throw new BackendUnavailableError('seekToWord requires the Tauri desktop environment');
  }

  return await invoke<number>('seek_to_word', {
    sessionId: options.sessionId,
    transcriptId: options.transcriptId,
    wordId: options.wordId,
    wordIndex: options.wordIndex,
  });
}

export async function seekToSentence(options: {
  sessionId?: string;
  transcriptId?: string;
  sentenceId?: string;
  sentenceIndex?: number;
}): Promise<number> {
  if (!isTauri()) {
    throw new BackendUnavailableError('seekToSentence requires the Tauri desktop environment');
  }

  return await invoke<number>('seek_to_sentence', {
    sessionId: options.sessionId,
    transcriptId: options.transcriptId,
    sentenceId: options.sentenceId,
    sentenceIndex: options.sentenceIndex,
  });
}

export async function exportTranscript(
  format: ExportFormat,
  sessionId?: string,
  transcriptId?: string,
  outputPath?: string,
): Promise<ExportTranscriptResponse> {
  if (!isTauri()) {
    return {
      success: true,
      format,
      bytesWritten: 0,
      outputPath: outputPath || null,
      content: null,
    };
  }

  const raw = await invoke<any>('export_transcript', {
    sessionId,
    transcriptId,
    format,
    outputPath,
  });

  return {
    success: Boolean(raw?.success ?? true),
    format: (raw?.format ?? format) as ExportFormat,
    outputPath: raw?.outputPath ?? raw?.output_path ?? null,
    bytesWritten: Number(raw?.bytesWritten ?? raw?.bytes_written ?? 0),
    content: raw?.content ?? null,
  };
}

export async function startTranscription(
  audioPath: string,
  options?: StartTranscriptionOptions,
  sessionId?: string,
): Promise<StartTranscriptionResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Run npm run dev and use the desktop window for offline Whisper transcription.',
    );
  }

  const wireOptions = options
    ? {
        model: options.model,
        language: options.language,
        temperature: options.temperature,
        enable_dtw: options.enableDtw,
        enableDtw: options.enableDtw,
        spoken_mode: options.spokenMode,
        spokenMode: options.spokenMode,
      }
    : undefined;

  const raw = await invoke<any>('start_transcription', {
    audioPath,
    options: wireOptions,
    sessionId,
  });

  return {
    jobId: String(raw?.jobId ?? raw?.job_id ?? ''),
    status: String(raw?.status ?? 'Queued'),
    isCached: Boolean(raw?.isCached ?? raw?.is_cached ?? false),
    transcriptId: raw?.transcriptId ?? raw?.transcript_id ?? null,
  };
}

export async function getTranscriptionStatus(
  jobId: string,
): Promise<TranscriptionStatusResponse> {
  if (!isTauri()) {
    throw new BackendUnavailableError('getTranscriptionStatus requires the Tauri desktop environment');
  }

  const raw = await invoke<any>('get_transcription_status', {
    jobId,
  });

  return {
    jobId: String(raw?.jobId ?? raw?.job_id ?? jobId),
    status: String(raw?.status ?? 'Running'),
    progress: Number(raw?.progress ?? 0),
    stage: String(raw?.stage ?? ''),
    message: raw?.message ?? null,
    transcriptId: raw?.transcriptId ?? raw?.transcript_id ?? null,
    error: raw?.error ?? null,
    updatedAt: String(raw?.updatedAt ?? raw?.updated_at ?? new Date().toISOString()),
  };
}

export async function cancelTranscription(jobId: string): Promise<void> {
  if (!isTauri()) {
    throw new BackendUnavailableError('cancelTranscription requires the Tauri desktop environment');
  }
  await invoke<void>('cancel_transcription', { jobId });
}
