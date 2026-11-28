import type {
  ContentBlock,
  FeedbackHint,
  GradeOptions,
  InlineSegment,
  ParsedTest,
  UserAnswerMap,
} from '../../parser';

export type ReviewFilterMode = 'all' | 'wrong' | 'unanswered' | 'correct';

export interface PersistedAnswerState {
  userAnswers: UserAnswerMap;
  rawAnswerKey: string;
  gradeOptions: Required<GradeOptions>;
}

export interface SessionUiState {
  isChecked: boolean;
  filterMode: ReviewFilterMode;
  showCorrectAnswers: boolean;
}

const DEFAULT_GRADE_OPTIONS: Required<GradeOptions> = {
  enforceWordLimit: true,
  ignoreArticles: false,
};

// Module-level caches so toggling between Read <-> Answer View is instant and lossless.
const parsedTestCache = new Map<string, ParsedTest>();
const sessionUiCache = new Map<string, SessionUiState>();

export function getDocumentStorageKey(documentId: string, fileHash?: string): string {
  const identity = fileHash && fileHash.trim().length > 0 ? fileHash.trim() : documentId;
  return `ielts-answer-view:${identity}`;
}

export function getParsedCacheKey(documentId: string, fileHash?: string): string {
  return `${documentId}::${fileHash || ''}`;
}

export function getCachedParsedTest(documentId: string, fileHash?: string): ParsedTest | undefined {
  return parsedTestCache.get(getParsedCacheKey(documentId, fileHash));
}

export function invalidateParsedTest(documentId: string, fileHash?: string): void {
  parsedTestCache.delete(getParsedCacheKey(documentId, fileHash));
}

export function setCachedParsedTest(
  documentId: string,
  fileHash: string | undefined,
  parsed: ParsedTest,
): void {
  const key = getParsedCacheKey(documentId, fileHash);
  // Keep cache bounded
  if (parsedTestCache.size >= 20 && !parsedTestCache.has(key)) {
    const oldestKey = parsedTestCache.keys().next().value;
    if (oldestKey !== undefined) {
      parsedTestCache.delete(oldestKey);
    }
  }
  parsedTestCache.set(key, parsed);
}

export function getCachedSessionUiState(storageKey: string): SessionUiState {
  return (
    sessionUiCache.get(storageKey) ?? {
      isChecked: false,
      filterMode: 'all',
      showCorrectAnswers: true,
    }
  );
}

export function setCachedSessionUiState(storageKey: string, state: SessionUiState): void {
  sessionUiCache.set(storageKey, state);
}

export function loadPersistedAnswerState(storageKey: string): PersistedAnswerState {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) {
      return {
        userAnswers: {},
        rawAnswerKey: '',
        gradeOptions: { ...DEFAULT_GRADE_OPTIONS },
      };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedAnswerState> | null;
    const normalizedAnswers: UserAnswerMap = {};
    if (parsed?.userAnswers && typeof parsed.userAnswers === 'object') {
      for (const [k, v] of Object.entries(parsed.userAnswers)) {
        const num = Number(k);
        if (Number.isInteger(num) && num > 0 && typeof v === 'string') {
          normalizedAnswers[num] = v;
        }
      }
    }
    return {
      userAnswers: normalizedAnswers,
      rawAnswerKey: typeof parsed?.rawAnswerKey === 'string' ? parsed.rawAnswerKey : '',
      gradeOptions: {
        enforceWordLimit:
          typeof parsed?.gradeOptions?.enforceWordLimit === 'boolean'
            ? parsed.gradeOptions.enforceWordLimit
            : DEFAULT_GRADE_OPTIONS.enforceWordLimit,
        ignoreArticles:
          typeof parsed?.gradeOptions?.ignoreArticles === 'boolean'
            ? parsed.gradeOptions.ignoreArticles
            : DEFAULT_GRADE_OPTIONS.ignoreArticles,
      },
    };
  } catch {
    return {
      userAnswers: {},
      rawAnswerKey: '',
      gradeOptions: { ...DEFAULT_GRADE_OPTIONS },
    };
  }
}

export function savePersistedAnswerState(storageKey: string, state: PersistedAnswerState): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Ignore storage quota / privacy mode errors gracefully
  }
}

export function getAllQuestionNumbers(parsedTest: ParsedTest): number[] {
  const seen = new Set<number>();
  const ordered: number[] = [];

  for (const section of parsedTest.sections) {
    for (const group of section.groups) {
      for (const q of group.questions) {
        for (const num of q.questionNumbers) {
          if (!seen.has(num)) {
            seen.add(num);
            ordered.push(num);
          }
        }
      }
    }
  }

  if (ordered.length === 0 && parsedTest.diagnostics.expectedQuestionNumbers.length > 0) {
    for (const num of parsedTest.diagnostics.expectedQuestionNumbers) {
      if (!seen.has(num)) {
        seen.add(num);
        ordered.push(num);
      }
    }
  }

  return ordered.sort((a, b) => a - b);
}

function collectBlanksFromSegments(segments: InlineSegment[], target: Set<number>): void {
  for (const seg of segments) {
    if (seg.kind === 'blank') {
      target.add(seg.questionNumber);
    }
  }
}

export function collectInlineBlankNumbers(blocks: ContentBlock[]): Set<number> {
  const result = new Set<number>();
  for (const block of blocks) {
    switch (block.kind) {
      case 'paragraph':
        collectBlanksFromSegments(block.segments, result);
        break;
      case 'list':
        for (const item of block.items) {
          collectBlanksFromSegments(item.segments, result);
        }
        break;
      case 'table':
        for (const row of block.rows) {
          for (const cell of row) {
            if (cell.paragraphs && cell.paragraphs.length > 0) {
              for (const p of cell.paragraphs) {
                collectBlanksFromSegments(p, result);
              }
            } else {
              collectBlanksFromSegments(cell.segments, result);
            }
          }
        }
        break;
      case 'flowchart':
        for (const step of block.steps) {
          collectBlanksFromSegments(step.segments, result);
        }
        break;
      default:
        break;
    }
  }
  return result;
}

export interface FeedbackHintMeta {
  label: string;
  classes: string;
  tooltip: string;
}

export function getFeedbackHintMeta(hint?: FeedbackHint): FeedbackHintMeta | null {
  switch (hint) {
    case 'uk_us_spelling_match':
      return {
        label: 'UK/US ✓',
        classes: 'bg-emerald-100 text-emerald-800 border-emerald-200',
        tooltip: 'Accepted as UK/US spelling equivalent under official IELTS rules',
      };
    case 'number_date_time_equivalent':
      return {
        label: 'Format ✓',
        classes: 'bg-emerald-100 text-emerald-800 border-emerald-200',
        tooltip: 'Accepted as an equivalent number, date, currency, or time format',
      };
    case 'unordered_group_match':
      return {
        label: 'Any Order ✓',
        classes: 'bg-emerald-100 text-emerald-800 border-emerald-200',
        tooltip: 'Matched within order-independent multi-select answer group',
      };
    case 'word_limit_exceeded':
      return {
        label: 'Word Limit',
        classes: 'bg-rose-100 text-rose-800 border-rose-200',
        tooltip: 'Exceeds the stated word/number limit for this section',
      };
    case 'plural_mismatch':
      return {
        label: 'Plural?',
        classes: 'bg-amber-100 text-amber-900 border-amber-300',
        tooltip: 'Singular/plural mismatch — check whether the answer needs -s/-es',
      };
    case 'spelling_typo':
      return {
        label: 'Typo?',
        classes: 'bg-amber-100 text-amber-900 border-amber-300',
        tooltip: 'Close match — off by one character (spelling error)',
      };
    case 'article_mismatch':
      return {
        label: 'Article',
        classes: 'bg-amber-100 text-amber-900 border-amber-300',
        tooltip: 'Extra or missing article (a / an / the)',
      };
    case 'duplicate_multi_select':
      return {
        label: 'Duplicate',
        classes: 'bg-rose-100 text-rose-800 border-rose-200',
        tooltip: 'Same letter entered more than once in a multi-select pair',
      };
    default:
      return null;
  }
}
