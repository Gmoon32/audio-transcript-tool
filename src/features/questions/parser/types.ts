/**
 * Canonical IELTS Question Document AST, Answer Key, and Grading Types.
 * Pure TypeScript definitions shared between the parser/grading engine and UI layer.
 */

export type QuestionType =
  | 'form_note_completion'
  | 'table_completion'
  | 'flowchart_completion'
  | 'sentence_summary_completion'
  | 'short_answer'
  | 'multiple_choice_single'
  | 'multiple_choice_multi'
  | 'matching'
  | 'map_diagram_labelling'
  | 'true_false_ng'
  | 'unknown_fallback';

export interface QuestionTypeMeta {
  type: QuestionType;
  label: string;
  shortLabel: string;
  viLabel: string;
  colorTone: string;
}

export interface MediaAsset {
  id: string;
  mimeType: string;
  url: string; // Base64 data: URL (portable across Browser/Tauri and Node)
  altText?: string;
  width?: number;
  height?: number;
  sourceRef?: string; // e.g. 'word/media/image1.png' or 'pdf-page-3'
}

export interface WordLimitRule {
  rawText: string; // e.g. "ONE WORD AND/OR A NUMBER"
  maxWords: number; // 0 if numberOnly
  allowNumber: boolean;
  maxNumbers?: number;
  numberOnly?: boolean;
  exclusiveWordOrNumber?: boolean;
}

export interface WordLimitCheckResult {
  valid: boolean;
  wordCount: number;
  numberCount: number;
  reason?:
    | 'too_many_words'
    | 'number_not_allowed'
    | 'too_many_numbers'
    | 'word_not_allowed'
    | 'exclusive_word_or_number';
  message?: string;
}

export interface OptionItem {
  label: string; // 'A'..'J' or 'TRUE'/'FALSE'/'NOT GIVEN'
  text: string; // Empty string allowed when option labels live on a map/diagram image
}

export type InlineSegment =
  | {
      kind: 'text';
      text: string;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
    }
  | {
      kind: 'blank';
      questionNumber: number;
      prefixHint?: string; // e.g. '$' or '£' printed directly before blank
      suffixHint?: string; // e.g. '%' or 'km' printed directly after blank
    }
  | { kind: 'linebreak' };

export interface TableCellBlock {
  segments: InlineSegment[];
  paragraphs?: InlineSegment[][];
  colSpan?: number;
  rowSpan?: number;
  isHeader?: boolean;
  isExample?: boolean;
  imageIds?: string[];
}

export interface ListItemBlock {
  marker?: string;
  indentLevel: number;
  segments: InlineSegment[];
  isExample?: boolean;
}

export type ContentBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | {
      kind: 'paragraph';
      segments: InlineSegment[];
      indentLevel?: number;
      isExample?: boolean;
      boxed?: boolean;
    }
  | {
      kind: 'list';
      ordered: boolean;
      items: ListItemBlock[];
    }
  | { kind: 'table'; rows: TableCellBlock[][]; hasBorders: boolean }
  | { kind: 'flowchart'; steps: { segments: InlineSegment[]; boxed?: boolean }[] }
  | { kind: 'image'; assetId: string; caption?: string }
  | { kind: 'option_box'; title?: string; options: OptionItem[] };

export interface BaseQuestion {
  id: string; // e.g. 'q-11' or 'q-25-26'
  questionNumbers: number[]; // length 1 normally; length 2..4 for multi-select
  promptSegments?: InlineSegment[];
  reconciled?: boolean; // true if synthesized by zero-drop reconciliation pass
}

export type QuestionItem =
  | (BaseQuestion & {
      kind: 'completion';
      questionNumber: number;
      prefixHint?: string;
      suffixHint?: string;
      wordLimit?: WordLimitRule;
    })
  | (BaseQuestion & {
      kind: 'short_answer';
      questionNumber: number;
      promptText: string;
      wordLimit?: WordLimitRule;
    })
  | (BaseQuestion & {
      kind: 'mcq_single';
      questionNumber: number;
      promptText: string;
      options: OptionItem[];
    })
  | (BaseQuestion & {
      kind: 'mcq_multi';
      promptText: string;
      options: OptionItem[];
      selectCount: number;
    })
  | (BaseQuestion & {
      kind: 'matching_item';
      questionNumber: number;
      promptText: string;
    })
  | (BaseQuestion & {
      kind: 'map_label';
      questionNumber: number;
      promptText: string;
      mode: 'letter_select' | 'word_completion';
    })
  | (BaseQuestion & {
      kind: 'tfng';
      questionNumber: number;
      promptText: string;
      variant: 'true_false_ng' | 'yes_no_ng';
    })
  | (BaseQuestion & {
      kind: 'fallback';
      questionNumber: number;
      promptText?: string;
      reason: string;
    });

export interface QuestionGroup {
  id: string;
  rangeStart: number;
  rangeEnd: number;
  headerText: string; // e.g. "Questions 1–10"
  instructions: string[];
  type: QuestionType;
  confidence: number; // 0..1
  classificationReasons: string[];
  wordLimit?: WordLimitRule;
  sharedOptions?: OptionItem[]; // Matching box, Word bank, or Map letter choices
  sharedOptionsTitle?: string;
  allowOptionReuse?: boolean;
  mapSubMode?: 'letter_select' | 'word_completion';
  contentBlocks: ContentBlock[]; // Full preserved structure (with inline blanks for completion/table/flowchart)
  questions: QuestionItem[]; // Canonical interactive question descriptors
  warnings: string[];
}

export interface TestSection {
  id: string;
  index: number; // 1..4
  title: string; // e.g. "SECTION 1" or "PART 1"
  subtitle?: string;
  preambleBlocks: ContentBlock[];
  groups: QuestionGroup[];
}

export interface ParseDiagnostics {
  totalDetectedQuestions: number;
  expectedQuestionNumbers: number[];
  reconciledQuestionNumbers: number[];
  duplicateQuestionNumbers: number[];
  warnings: string[];
  sourceFormat: 'docx' | 'pdf' | 'txt';
  parsedAt: string;
}

export interface ParsedTestMetadata {
  strippedNoiseLines?: string[];
  filename?: string;
}

export interface ParsedTest {
  documentId: string;
  fileHash: string;
  title: string;
  preambleBlocks: ContentBlock[];
  sections: TestSection[];
  assets: Record<string, MediaAsset>;
  diagnostics: ParseDiagnostics;
  metadata?: ParsedTestMetadata;
}

export interface AnalyzeDocumentInput {
  documentId?: string;
  fileHash?: string;
  filename?: string;
  format: 'docx' | 'pdf' | 'txt';
  bytes?: Uint8Array;
  text?: string;
}

// --- Answer Key & Grading Types ---

export interface AnswerKeyEntry {
  questionNumber: number;
  rawText: string; // Original line value, e.g. "(the) canteen / cafeteria"
  acceptedVariants: string[]; // Expanded raw acceptable answers
  explanation?: string; // Extracted note e.g. from "B (the museum)"
  groupId?: string; // Shared ID if part of order-independent group
}

export interface OrderIndependentGroup {
  id: string;
  questionNumbers: number[]; // e.g. [25, 26]
  acceptedPool: string[][]; // Each item is a list of acceptable variants for one slot
}

export interface ParsedAnswerKey {
  rawInput: string;
  entries: Record<number, AnswerKeyEntry>;
  unorderedGroups: OrderIndependentGroup[];
  parseWarnings: string[];
  unparsedLines: { lineNumber: number; text: string }[];
}

/**
 * Flat map of questionNumber -> user's answer string.
 * Multi-select groups (e.g. [25, 26]) write sorted selections into keys 25 and 26.
 */
export type UserAnswerMap = Record<number, string>;

export interface GradeOptions {
  /** Official IELTS strict word limit enforcement (default: true). */
  enforceWordLimit?: boolean;
  /** Tolerate missing/extra leading articles "a/an/the" (default: false — official IELTS strict). */
  ignoreArticles?: boolean;
}

export type GradeStatus = 'correct' | 'incorrect' | 'unanswered' | 'no_key';

export type FeedbackHint =
  | 'exact_match'
  | 'variant_match'
  | 'uk_us_spelling_match'
  | 'number_date_time_equivalent'
  | 'unordered_group_match'
  | 'word_limit_exceeded'
  | 'plural_mismatch'
  | 'spelling_typo'
  | 'article_mismatch'
  | 'duplicate_multi_select';

export interface QuestionGradeResult {
  questionNumber: number;
  userAnswer: string;
  expectedDisplay: string;
  status: GradeStatus;
  score: 0 | 1;
  hint?: FeedbackHint;
  wordCount?: number;
  wordLimit?: WordLimitRule;
}

export interface SectionScoreSummary {
  sectionIndex: number;
  title: string;
  correct: number;
  graded: number;
  totalQuestions: number;
}

export interface BandScoreResult {
  bandScore: number | null;
  estimatedBand: number | null;
  isScaledEstimate: boolean;
}

export interface TestGradingResult {
  totalQuestions: number;
  gradedQuestions: number;
  correctCount: number;
  incorrectCount: number;
  unansweredCount: number;
  accuracyPercent: number;
  bandScore: number | null; // Authoritative band when gradedQuestions === 40
  estimatedBand: number | null; // Scaled estimate when gradedQuestions !== 40
  isScaledEstimate: boolean;
  sections: SectionScoreSummary[];
  resultsByQuestion: Record<number, QuestionGradeResult>;
}
