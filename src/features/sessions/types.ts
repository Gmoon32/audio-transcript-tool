/**
 * Type definitions for IELTS Listening Studio learning sessions.
 * Matches Rust `speaking_core::models::storage::LearningSession` (snake_case fields).
 */

export type IeltsPart = 'Part 1' | 'Part 2' | 'Part 3' | 'Part 4';

export type SessionStatus =
  | 'created'
  | 'transcribing'
  | 'transcribed'
  | 'completed'
  | 'archived';

export interface SessionMetadata {
  part?: IeltsPart;
  topic?: string;
  audioFileName?: string;
  audioDurationMs?: number;
  audioSampleRate?: number;
  audioChannels?: number;
  audioFileSizeBytes?: number;
  [key: string]: unknown;
}

/**
 * Mirrors Rust `LearningSession` struct 1:1 (snake_case JSON wire format).
 */
export interface LearningSession {
  id: string; // Valid UUID v4
  title: string;
  audio_file_path: string | null;
  audio_hash: string | null;
  document_ids: string[];
  transcript_id: string | null;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  metadata: SessionMetadata;
}
