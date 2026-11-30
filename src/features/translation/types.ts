/**
 * TypeScript definitions for Bilingual Translation & IELTS Idiom Detection Workspace.
 * Integrates with offline Marian OPUS-MT EN-VI (INT8) and speaking-core models.
 */

export interface TranslationOptions {
  model?: string;
  intraThreads?: number;
  maxTokens?: number;
  normalizeSpokenReductions?: boolean;
  adaptIeltsIdioms?: boolean;
  useCache?: boolean;
}

export interface IdiomMatch {
  phrase: string;
  ielts_meaning?: string;
  vietnamese_meaning?: string;
  ieltsMeaning?: string;
  vietnameseMeaning?: string;
}

export function getIdiomMeanings(idiom: IdiomMatch): {
  ieltsMeaning: string;
  vietnameseMeaning: string;
} {
  return {
    ieltsMeaning: idiom.ieltsMeaning || idiom.ielts_meaning || '',
    vietnameseMeaning: idiom.vietnameseMeaning || idiom.vietnamese_meaning || '',
  };
}

export interface TranslationResponse {
  originalText: string;
  normalizedText: string;
  translatedText: string;
  modelName: string;
  latencyMs: number;
  cached: boolean;
  idiomsDetected: IdiomMatch[];
}

export interface TranslatedSentence {
  sentenceIndex: number;
  startTime: number;
  endTime: number;
  originalText: string;
  translatedText: string;
  idioms: IdiomMatch[];
}

export interface TranscriptTranslationResponse {
  sessionId: string;
  totalSentences: number;
  cachedSentences: number;
  sentences: TranslatedSentence[];
  durationMs: number;
  createdAt: string;
}

export interface ModelMemoryStatus {
  whisperLoaded: boolean;
  translationLoaded: boolean;
  whisperModel?: string | null;
  translationModel?: string | null;
  runtimeAvailable?: boolean;
  modelsDir?: string | null;
  whisperModelsFound?: string[];
  translationAvailable?: boolean;
}
