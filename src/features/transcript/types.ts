/**
 * TypeScript definitions for Transcript Workspace (Mode 1 Full Script, Mode 2 Timeline, ASR, Alignment).
 * Matches speaking-core and Tauri IPC contract (API_CONTRACT.md).
 */

export interface Word {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  confidence: number;
  isUserEdited: boolean;
  punctuatedText?: string | null;
}

export interface Sentence {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  words: Word[];
}

export interface SilenceInterval {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface Transcript {
  id: string;
  sessionId?: string | null;
  audioFileId?: string | null;
  audioSha256?: string | null;
  fullText: string;
  sentences: Sentence[];
  words: Word[];
  silences: SilenceInterval[];
  version: number;
  mode: 'raw_asr' | 'user_corrected';
  createdAt: string;
  updatedAt: string;
}

export interface FullScriptSentencePayload {
  index: number;
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  wordCount: number;
}

export interface FullScriptResponse {
  transcriptId: string;
  fullText: string;
  sentences: FullScriptSentencePayload[];
  totalDurationMs: number;
}

export interface TimelineWordPayload {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  confidence: number;
  punctuatedText?: string | null;
}

export interface TimelineBlockPayload {
  blockIndex: number;
  formattedTime: string; // e.g. "[00:00 - 00:04]"
  startMs: number;
  endMs: number;
  text: string;
  words: TimelineWordPayload[];
  isSilence: boolean;
}

export interface TimelineResponse {
  transcriptId: string;
  blocks: TimelineBlockPayload[];
  totalDurationMs: number;
}

export interface CurrentWordPayload {
  index: number;
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  confidence: number;
  status: string; // "UserEdited" | "AcousticAligned"
  punctuatedText?: string | null;
}

export interface CurrentSentencePayload {
  index: number;
  id: string;
  text: string;
  startMs: number;
  endMs: number;
}

export interface WordAtTimeResponse {
  timeMs: number;
  isSilence: boolean;
  currentWord?: CurrentWordPayload | null;
  currentSentence?: CurrentSentencePayload | null;
  currentSegmentIndex?: number | null;
  nextWordStartMs?: number | null;
}

export type ExportFormat = 'srt' | 'vtt' | 'txt' | 'json';

export interface ExportTranscriptResponse {
  success: boolean;
  format: ExportFormat;
  outputPath?: string | null;
  bytesWritten: number;
  content?: string | null;
}

export interface StartTranscriptionOptions {
  model?: string;
  language?: string;
  temperature?: number;
  enableDtw?: boolean;
  spokenMode?: string;
}

export interface StartTranscriptionResponse {
  jobId: string;
  status: string;
  isCached: boolean;
  transcriptId?: string | null;
}

export interface TranscriptionStatusResponse {
  jobId: string;
  status: string; // "Queued" | "Running" | "Completed" | "Failed" | "Cancelled"
  progress: number; // 0.0 to 1.0
  stage: string;
  message?: string | null;
  transcriptId?: string | null;
  error?: string | null;
  updatedAt: string;
}

export interface TranscriptionProgressPayload {
  jobId: string;
  progress: number;
  stage: string;
  message?: string | null;
  updatedAt: string;
}

export interface TranscriptionStateChangedPayload {
  jobId: string;
  state: 'Queued' | 'Running' | 'Completed' | 'Failed' | 'Cancelled' | { Failed: { error: string } } | string;
  timestamp: string;
}

export type TranscriptViewMode = 'script' | 'timeline';
