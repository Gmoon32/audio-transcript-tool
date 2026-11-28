/**
 * Public entry point for the offline IELTS Document Parser & Grading Engine.
 * Zero browser-only top-level dependencies: runs identically in Browser/Tauri and Node 26.
 */

export type {
  AnalyzeDocumentInput,
  AnswerKeyEntry,
  BandScoreResult,
  BaseQuestion,
  ContentBlock,
  FeedbackHint,
  GradeOptions,
  GradeStatus,
  InlineSegment,
  ListItemBlock,
  MediaAsset,
  OptionItem,
  OrderIndependentGroup,
  ParseDiagnostics,
  ParsedAnswerKey,
  ParsedTest,
  ParsedTestMetadata,
  QuestionGradeResult,
  QuestionGroup,
  QuestionItem,
  QuestionType,
  QuestionTypeMeta,
  SectionScoreSummary,
  TableCellBlock,
  TestGradingResult,
  TestSection,
  UserAnswerMap,
  WordLimitCheckResult,
  WordLimitRule,
} from './types.ts';

import type {
  AnalyzeDocumentInput,
  ParsedTest,
  QuestionType,
  QuestionTypeMeta,
} from './types.ts';
import { extractDocxBlocks, extractAnswerKeyTextFromDocx } from './docxExtractor.ts';
import { extractTextBlocks } from './textExtractor.ts';
import { extractPdfBlocks } from './pdfExtractor.ts';
import { analyzeExtractedDocument } from './ieltsAnalyzer.ts';
import { parseAnswerKey } from './answerKeyParser.ts';
import {
  calculateListeningBand,
  checkWordLimit,
  gradeTest,
} from './answerChecker.ts';

export {
  extractAnswerKeyTextFromDocx,
  parseAnswerKey,
  gradeTest,
  checkWordLimit,
  calculateListeningBand,
};

const QUESTION_TYPE_META: Record<QuestionType, QuestionTypeMeta> = {
  form_note_completion: {
    type: 'form_note_completion',
    label: 'Form / Note Completion',
    shortLabel: 'Note Completion',
    viLabel: 'Điền vào ghi chú / biểu mẫu',
    colorTone: 'sky',
  },
  table_completion: {
    type: 'table_completion',
    label: 'Table Completion',
    shortLabel: 'Table',
    viLabel: 'Điền vào bảng',
    colorTone: 'indigo',
  },
  flowchart_completion: {
    type: 'flowchart_completion',
    label: 'Flow-chart Completion',
    shortLabel: 'Flow-chart',
    viLabel: 'Điền vào sơ đồ quy trình',
    colorTone: 'cyan',
  },
  sentence_summary_completion: {
    type: 'sentence_summary_completion',
    label: 'Sentence / Summary Completion',
    shortLabel: 'Sentence Completion',
    viLabel: 'Hoàn thành câu / đoạn tóm tắt',
    colorTone: 'blue',
  },
  short_answer: {
    type: 'short_answer',
    label: 'Short Answer',
    shortLabel: 'Short Answer',
    viLabel: 'Trả lời ngắn',
    colorTone: 'teal',
  },
  multiple_choice_single: {
    type: 'multiple_choice_single',
    label: 'Multiple Choice',
    shortLabel: 'MCQ',
    viLabel: 'Trắc nghiệm 1 đáp án',
    colorTone: 'violet',
  },
  multiple_choice_multi: {
    type: 'multiple_choice_multi',
    label: 'Multiple Choice (Multi-Select)',
    shortLabel: 'Multi-Select',
    viLabel: 'Chọn nhiều đáp án',
    colorTone: 'purple',
  },
  matching: {
    type: 'matching',
    label: 'Matching',
    shortLabel: 'Matching',
    viLabel: 'Nối thông tin',
    colorTone: 'amber',
  },
  map_diagram_labelling: {
    type: 'map_diagram_labelling',
    label: 'Map / Diagram Labelling',
    shortLabel: 'Map Labelling',
    viLabel: 'Gắn nhãn bản đồ / sơ đồ',
    colorTone: 'emerald',
  },
  true_false_ng: {
    type: 'true_false_ng',
    label: 'True / False / Not Given',
    shortLabel: 'T/F/NG',
    viLabel: 'Đúng / Sai / Không đề cập',
    colorTone: 'rose',
  },
  unknown_fallback: {
    type: 'unknown_fallback',
    label: 'General Questions',
    shortLabel: 'General',
    viLabel: 'Câu hỏi tổng hợp',
    colorTone: 'zinc',
  },
};

export function getQuestionTypeMeta(type: QuestionType): QuestionTypeMeta {
  return QUESTION_TYPE_META[type] ?? QUESTION_TYPE_META.unknown_fallback;
}

/**
 * Analyze a DOCX, PDF, or TXT IELTS document into a canonical ParsedTest AST.
 */
export async function analyzeDocument(input: AnalyzeDocumentInput): Promise<ParsedTest> {
  const { format, bytes, text, documentId, fileHash, filename } = input;

  if (format === 'docx') {
    if (!bytes) {
      throw new Error('analyzeDocument requires `bytes` (Uint8Array) when format is "docx".');
    }
    const extracted = await extractDocxBlocks(bytes);
    return analyzeExtractedDocument(extracted, { documentId, fileHash, filename });
  }

  if (format === 'pdf') {
    if (!bytes) {
      throw new Error('analyzeDocument requires `bytes` (Uint8Array) when format is "pdf".');
    }
    const extracted = await extractPdfBlocks(bytes);
    return analyzeExtractedDocument(extracted, { documentId, fileHash, filename });
  }

  // TXT
  let resolvedText = text ?? '';
  if (!resolvedText && bytes) {
    resolvedText = new TextDecoder('utf-8').decode(bytes);
  }
  const extracted = extractTextBlocks(resolvedText);
  return analyzeExtractedDocument(extracted, { documentId, fileHash, filename });
}
