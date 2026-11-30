/**
 * Stages B, C, D — Deterministic IELTS Structural Analyzer.
 * Transforms format-agnostic DocBlock[] into a canonical ParsedTest AST covering
 * all 11 IELTS question types with zero-data-loss reconciliation.
 */

import {
  normalizeInlineSpaces,
  normalizeTextRaw,
  type DocBlock,
  type DocParagraphBlock,
  type DocRun,
  type ExtractedDocument,
} from './irTypes.ts';
import type {
  ContentBlock,
  InlineSegment,
  ListItemBlock,
  OptionItem,
  ParseDiagnostics,
  ParsedTest,
  QuestionGroup,
  QuestionItem,
  QuestionType,
  TableCellBlock,
  TestSection,
  WordLimitRule,
} from './types.ts';

// ---------------------------------------------------------------------------
// Regex Constants & Helpers
// ---------------------------------------------------------------------------

const SECTION_HEADER_RE =
  /^(PART|SECTION)\s*([1-4]|ONE|TWO|THREE|FOUR)\b(?:\s*([:\-–—.])\s*(.*)|\s+(.*))?$/i;

const BARE_PAGE_NUMBER_RE = /^(?:[-–—]\s*)?(\d{1,3})(?:\s*[-–—])?$/;

const GROUP_RANGE_HEADER_RE =
  /^(?:Questions?|Câu)\s+(\d{1,2})\s*(?:[-–—~]|to|and|&|,)\s*(\d{1,2})\b(?:\s*[:.\-–—])?\s*$/i;

const GROUP_SINGLE_HEADER_RE = /^(?:Question|Câu)\s+(\d{1,2})\b(?:\s*[:.\-–—])?\s*$/i;

const NOISE_LINE_PATTERNS: RegExp[] = [
  /^Read\s+the\s+text\s+and\s+answer\s+questions?\s+\d+/i,
  /^\+\s*\d+$/,
  /^Page\s+\d+(?:\s+of\s+\d+)?$/i,
  /^TURN\s+OVER\.?$/i,
  /^BLANK\s+PAGE\.?$/i,
  /^©\s*(?:British\s+Council|Cambridge|UCLES|IDP)/i,
  /^(?:https?:\/\/|www\.)\S+$/i,
];

const EXAMPLE_LINE_RE = /^(?:Example|e\.g\.)\b\s*[:\-–—]?/i;

const NUMBER_WORD_MAP: Record<string, number> = {
  ONE: 1,
  TWO: 2,
  THREE: 3,
  FOUR: 4,
  FIVE: 5,
  SIX: 6,
};

const ARROW_ONLY_RE = /^[↓⬇▼▽→⇨➜➤➔]+$|^[-=]+>$/;
const CHECKBOX_PREFIX_RE = /^\s*(?:\[\s*[xX✓✔]?\s*\]|[☐☑□■])\s+/;
const PUNCTUATED_OPTION_RE = /^\s*\(?([A-J])\)?[.):\-–]\s+(.+)$/;
const BOLD_LETTER_OPTION_RE = /^\s*([A-J])\s+(.+)$/;

const INLINE_MULTI_OPTION_RE = /(?:^|\s{2,}|\t)\(?([A-J])\)?[.)]\s+/g;

const UNIT_SUFFIX_WORDS = new Set([
  'km',
  'm',
  'cm',
  'mm',
  'miles',
  'mile',
  'kg',
  'g',
  'pounds',
  'pound',
  'dollars',
  'dollar',
  'euros',
  'euro',
  'percent',
  'minutes',
  'minute',
  'mins',
  'hours',
  'hour',
  'hrs',
  'seconds',
  'years',
  'year',
  'months',
  'days',
  'weeks',
  'am',
  'pm',
  'a.m.',
  'p.m.',
  'am.',
  'pm.',
]);

function parseSectionNumber(token: string): number {
  const upper = token.toUpperCase();
  if (upper === 'ONE' || upper === '1') return 1;
  if (upper === 'TWO' || upper === '2') return 2;
  if (upper === 'THREE' || upper === '3') return 3;
  if (upper === 'FOUR' || upper === '4') return 4;
  return 1;
}

function parseWordOrDigitCount(token: string): number {
  const upper = token.toUpperCase();
  if (upper in NUMBER_WORD_MAP) return NUMBER_WORD_MAP[upper];
  const n = Number(token);
  return Number.isFinite(n) ? n : 1;
}

function isNoiseParagraph(p: DocParagraphBlock): boolean {
  const trimmed = p.text.trim();
  if (!trimmed) return true;
  return NOISE_LINE_PATTERNS.some((re) => re.test(trimmed));
}

function isAllBold(p: DocParagraphBlock): boolean {
  const nonEmpty = p.runs.filter((r) => !r.isLineBreak && !r.isTab && r.text.trim().length > 0);
  return nonEmpty.length > 0 && nonEmpty.every((r) => Boolean(r.bold));
}

function isAllItalic(p: DocParagraphBlock): boolean {
  const nonEmpty = p.runs.filter((r) => !r.isLineBreak && !r.isTab && r.text.trim().length > 0);
  return nonEmpty.length > 0 && nonEmpty.every((r) => Boolean(r.italic));
}

function isCaptionParagraph(p: DocParagraphBlock): boolean {
  const t = p.text.trim();
  if (!t) return false;
  // Parenthesized italic caption (e.g. Vietnamese map description "(Sơ đồ mặt bằng gồm... 18, 19, 20)")
  if (t.startsWith('(') && t.endsWith(')') && (isAllItalic(p) || /sơ đồ|bản đồ|map|plan|diagram|figure/i.test(t))) {
    return true;
  }
  if (/^(?:Figure|Fig\.|Map|Plan|Diagram|Sơ đồ|Hình)\s*\d*\s*[:\-–—]/i.test(t) && isAllItalic(p)) {
    return true;
  }
  return false;
}

function parseGroupHeader(text: string): { rangeStart: number; rangeEnd: number } | null {
  const trimmed = text.trim();
  const rangeMatch = trimmed.match(GROUP_RANGE_HEADER_RE);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (start >= 1 && end >= start && end <= 60) {
      return { rangeStart: start, rangeEnd: end };
    }
  }
  const singleMatch = trimmed.match(GROUP_SINGLE_HEADER_RE);
  if (singleMatch) {
    const q = Number(singleMatch[1]);
    if (q >= 1 && q <= 60) {
      return { rangeStart: q, rangeEnd: q };
    }
  }
  return null;
}

export function extractWordLimitRule(instructions: string[]): WordLimitRule | undefined {
  const joined = instructions.join(' ');

  let m = joined.match(/\b(ONE\s+WORD\s+AND\/OR\s+A\s+NUMBER)\b/i);
  if (m) {
    return { rawText: m[1].toUpperCase(), maxWords: 1, allowNumber: true, maxNumbers: 1 };
  }

  m = joined.match(/\b(ONE\s+WORD\s+OR\s+A\s+NUMBER)\b/i);
  if (m) {
    return {
      rawText: m[1].toUpperCase(),
      maxWords: 1,
      allowNumber: true,
      maxNumbers: 1,
      exclusiveWordOrNumber: true,
    };
  }

  m = joined.match(/\b(ONE\s+WORD\s+ONLY)\b/i);
  if (m) {
    return { rawText: m[1].toUpperCase(), maxWords: 1, allowNumber: false };
  }

  m = joined.match(
    /\b(NO\s+MORE\s+THAN\s+(ONE|TWO|THREE|FOUR|FIVE|\d+)\s+WORDS?\s+AND\/OR\s+A\s+NUMBER)\b/i,
  );
  if (m) {
    return {
      rawText: m[1].toUpperCase(),
      maxWords: parseWordOrDigitCount(m[2]),
      allowNumber: true,
      maxNumbers: 1,
    };
  }

  m = joined.match(
    /\b(NO\s+MORE\s+THAN\s+(ONE|TWO|THREE|FOUR|FIVE|\d+)\s+WORDS?\s+OR\s+A\s+NUMBER)\b/i,
  );
  if (m) {
    return {
      rawText: m[1].toUpperCase(),
      maxWords: parseWordOrDigitCount(m[2]),
      allowNumber: true,
      maxNumbers: 1,
      exclusiveWordOrNumber: true,
    };
  }

  m = joined.match(
    /\b(NO\s+MORE\s+THAN\s+(ONE|TWO|THREE|FOUR|FIVE|\d+)\s+WORDS?(?:\s+ONLY)?)\b/i,
  );
  if (m) {
    return {
      rawText: m[1].toUpperCase(),
      maxWords: parseWordOrDigitCount(m[2]),
      allowNumber: false,
    };
  }

  m = joined.match(/\b((?:A|ONE)\s+NUMBER\s+ONLY)\b/i);
  if (m) {
    return {
      rawText: m[1].toUpperCase(),
      maxWords: 0,
      allowNumber: true,
      maxNumbers: 1,
      numberOnly: true,
    };
  }

  return undefined;
}

function isInstructionLine(p: DocParagraphBlock, rangeStart: number, rangeEnd: number): boolean {
  if (p.isListItem) return false;
  const text = p.text.trim();
  if (!text) return false;
  if (EXAMPLE_LINE_RE.test(text)) return false;
  if (/^Options\s*:?$/i.test(text)) return false;
  if (isCaptionParagraph(p)) return false;

  // Never treat a numbered question stem (e.g. "21 What..." or "25-26 Which TWO...") as instruction
  const stemMatch = text.match(/^(\d{1,2})(?:\s*[-–—&]\s*\d{1,2})?\b/);
  if (stemMatch) {
    const num = Number(stemMatch[1]);
    if (num >= rangeStart && num <= rangeEnd) return false;
  }

  // Never treat a line with an inline blank as an instruction
  if (/\[\s*\d{1,2}\s*\]|【\s*\d{1,2}\s*】|\(\s*\d{1,2}\s*\)\s*[._…—–-]{2,}/.test(text)) {
    return false;
  }

  // Word limit line
  if (extractWordLimitRule([text])) return true;

  // Standard IELTS instruction verbs & boilerplate
  if (
    /^(?:Complete|Write|Choose|Label|Answer|Do\s+the\s+following|Match|Select|Classify|Look\s+at|Read\s+the\s+following|You\s+may\s+(?:use|choose)\s+any\s+letter|NB\b|In\s+boxes\s+\d+|What\s+(?:comment|opinion|does\s+the\s+speaker)|Which\s+(?:opinion|comment|person|feature|aspect|section|statement))/i.test(
      text,
    )
  ) {
    return true;
  }

  if (/\b(?:TRUE|FALSE|YES|NO)\b.*\bNOT\s+GIVEN\b/i.test(text)) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Inline Blank Parsing (Stage C)
// ---------------------------------------------------------------------------

interface BlankDetection {
  questionNumber: number;
  prefixHint?: string;
  suffixHint?: string;
}

interface SegmentParseResult {
  segments: InlineSegment[];
  blanks: BlankDetection[];
}

function isNumberInRange(n: number, rangeStart: number, rangeEnd: number): boolean {
  return n >= rangeStart && n <= rangeEnd;
}

function isValidStandaloneBlankNumber(
  num: number,
  rangeStart: number,
  rangeEnd: number,
  afterContext: string,
  beforeContext: string,
): boolean {
  if (!isNumberInRange(num, rangeStart, rangeEnd)) return false;
  // Guard against times/decimals/percentages/years/currencies like "$15", "11.30", "15%", "1998"
  if (/^\.\d/.test(afterContext)) return false;
  if (/^:\d/.test(afterContext)) return false;
  if (/^\s*(?:%|percent\b|a\.?m\.?|p\.?m\.?)/i.test(afterContext) && !/^[._…_-]{2,}/.test(afterContext)) {
    return false;
  }
  if (/[£$€]\s*$/.test(beforeContext) && !/^\s*[._…_-]{2,}/.test(afterContext)) {
    return false;
  }
  return true;
}

/**
 * Parse inline runs of a paragraph into InlineSegment[] with structured `{ kind: 'blank' }` nodes.
 */
function parseRunsWithBlanks(
  runs: DocRun[],
  rangeStart: number,
  rangeEnd: number,
  usedQuestions: Set<number>,
  allowUnnumberedFallback = false,
  allowSoloNumberBlank = true,
): SegmentParseResult {
  // Flatten into styled character ranges so blanks split cleanly even when formatted across run boundaries
  interface FlatChunk {
    text: string;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    isLineBreak?: boolean;
  }

  const chunks: FlatChunk[] = [];
  for (const run of runs) {
    if (run.isLineBreak) {
      chunks.push({ text: '\n', isLineBreak: true });
    } else if (run.isTabLeader) {
      chunks.push({ text: ' _____ ' });
    } else if (run.isTab) {
      chunks.push({ text: ' ' });
    } else if (run.text.length > 0) {
      chunks.push({
        text: run.text,
        bold: run.bold,
        italic: run.italic,
        underline: run.underline,
      });
    }
  }

  const fullText = chunks.map((c) => c.text).join('');
  if (!fullText.trim()) {
    return { segments: [], blanks: [] };
  }

  interface MatchSpan {
    start: number;
    end: number;
    questionNumber: number;
  }

  const matches: MatchSpan[] = [];
  const occupied = (s: number, e: number) =>
    matches.some((m) => Math.max(m.start, s) < Math.min(m.end, e));

  const tryAdd = (start: number, end: number, qNum: number) => {
    if (!isNumberInRange(qNum, rangeStart, rangeEnd)) return;
    if (occupied(start, end)) return;
    matches.push({ start, end, questionNumber: qNum });
  };

  // Pattern 1: Bracketed blanks: `[ 1 ]`, `[1]......`, `【 11 】`, `(11) ____`
  const p1 =
    /(?:\[\s*(\d{1,2})\s*\]|【\s*(\d{1,2})\s*】)(?:\s*(?:[._…·—–-]{2,}|…+))?|\(\s*(\d{1,2})\s*\)\s*(?:[._…·—–_-]{2,}|…+)/g;
  for (const m of fullText.matchAll(p1)) {
    const qNum = Number(m[1] ?? m[2] ?? m[3]);
    tryAdd(m.index!, m.index! + m[0].length, qNum);
  }

  // Pattern 3 (checked before Pattern 2 so wrapping blanks aren't half-matched): `____(11)____`, `.... 11 ....`
  const p3 = /(?:[._…_-]{2,}|…+)\s*\(?(\d{1,2})\)?\s*(?:[._…_-]{2,}|…+)/g;
  for (const m of fullText.matchAll(p3)) {
    const qNum = Number(m[1]);
    tryAdd(m.index!, m.index! + m[0].length, qNum);
  }

  // Pattern 2: Number + blank rule / dots / ellipsis / tab-leader: `11 _____`, `11. ......`, `18 ……`
  const p2 = /(?<!\d)(\d{1,2})[.)]?\s*(?:_{3,}|\.{3,}|…{2,}|—{2,}|–{2,}|-{3,}|[._…·—–_-]{4,})/g;
  for (const m of fullText.matchAll(p2)) {
    const qNum = Number(m[1]);
    const before = fullText.slice(0, m.index!);
    const after = fullText.slice(m.index! + m[0].length);
    if (isValidStandaloneBlankNumber(qNum, rangeStart, rangeEnd, after, before)) {
      tryAdd(m.index!, m.index! + m[0].length, qNum);
    }
  }

  // Pattern 4: Entire cell/line is solely a number like `11` or `11.`
  if (allowSoloNumberBlank && matches.length === 0) {
    const solo = fullText.trim().match(/^(\d{1,2})\.?$/);
    if (solo) {
      const qNum = Number(solo[1]);
      if (isNumberInRange(qNum, rangeStart, rangeEnd) && !usedQuestions.has(qNum)) {
        const idx = fullText.indexOf(solo[0]);
        tryAdd(idx, idx + solo[0].length, qNum);
      }
    }
  }

  // Pattern 5: Unnumbered blank fallback (`_____`, `......`, `……`) sequentially assigned
  if (allowUnnumberedFallback && matches.length === 0) {
    const p5 = /_{4,}|\.{4,}|…{2,}/g;
    for (const m of fullText.matchAll(p5)) {
      let nextQ: number | undefined;
      for (let q = rangeStart; q <= rangeEnd; q++) {
        if (!usedQuestions.has(q) && !matches.some((x) => x.questionNumber === q)) {
          nextQ = q;
          break;
        }
      }
      if (nextQ !== undefined) {
        tryAdd(m.index!, m.index! + m[0].length, nextQ);
      }
    }
  }

  matches.sort((a, b) => a.start - b.start);

  // Build style-preserving InlineSegment[] by slicing chunks around match spans
  const rawSegments: InlineSegment[] = [];
  const blanks: BlankDetection[] = [];

  // Map each character index to its chunk styling
  const emitSlice = (sliceStart: number, sliceEnd: number) => {
    if (sliceEnd <= sliceStart) return;
    let cursor = 0;
    for (const ch of chunks) {
      const chStart = cursor;
      const chEnd = cursor + ch.text.length;
      cursor = chEnd;
      const overlapStart = Math.max(chStart, sliceStart);
      const overlapEnd = Math.min(chEnd, sliceEnd);
      if (overlapEnd <= overlapStart) continue;

      if (ch.isLineBreak) {
        rawSegments.push({ kind: 'linebreak' });
        continue;
      }

      const sub = ch.text.slice(overlapStart - chStart, overlapEnd - chStart);
      if (!sub) continue;

      const prev = rawSegments[rawSegments.length - 1];
      if (
        prev &&
        prev.kind === 'text' &&
        Boolean(prev.bold) === Boolean(ch.bold) &&
        Boolean(prev.italic) === Boolean(ch.italic) &&
        Boolean(prev.underline) === Boolean(ch.underline)
      ) {
        prev.text += sub;
      } else {
        rawSegments.push({
          kind: 'text',
          text: sub,
          bold: ch.bold || undefined,
          italic: ch.italic || undefined,
          underline: ch.underline || undefined,
        });
      }
    }
  };

  let pos = 0;
  for (const m of matches) {
    emitSlice(pos, m.start);
    const blankNode: Extract<InlineSegment, { kind: 'blank' }> = {
      kind: 'blank',
      questionNumber: m.questionNumber,
    };
    rawSegments.push(blankNode);
    blanks.push({ questionNumber: m.questionNumber });
    usedQuestions.add(m.questionNumber);
    pos = m.end;
  }
  emitSlice(pos, fullText.length);

  // Post-process segments around blanks:
  // 1. Detect currency prefixHint (`$`, `£`, `€`) right before blank and avoid double-rendering it.
  // 2. Detect `%` suffixHint right after blank (remove duplicate `%` from text) and unit words for grader hint.
  // 3. Clean stray space before trailing punctuation right after a blank (`[ 14 ] .` -> `[14].`).
  let blankCursor = 0;
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg.kind !== 'blank') continue;
    const detection = blanks[blankCursor++];

    // Look backward for currency symbol prefix
    for (let p = i - 1; p >= 0; p--) {
      const prev = rawSegments[p];
      if (prev.kind === 'linebreak') break;
      if (prev.kind === 'text') {
        const curMatch = prev.text.match(/([£$€¥])\s*$/);
        if (curMatch) {
          seg.prefixHint = curMatch[1];
          detection.prefixHint = curMatch[1];
          prev.text = prev.text.slice(0, prev.text.length - curMatch[0].length);
        }
        break;
      }
    }

    // Look forward for `%` suffix or unit word or stray space before punctuation
    for (let n = i + 1; n < rawSegments.length; n++) {
      const next = rawSegments[n];
      if (next.kind === 'linebreak') break;
      if (next.kind === 'text') {
        // Clean stray space before sentence punctuation: " ." -> "."
        next.text = next.text.replace(/^\s+([.,;:!?])/, '$1');

        const pctMatch = next.text.match(/^\s*(%)/);
        if (pctMatch) {
          seg.suffixHint = '%';
          detection.suffixHint = '%';
          next.text = next.text.slice(pctMatch[0].length);
        } else {
          const wordMatch = next.text.match(/^\s*([a-zA-Z.]+)/);
          if (wordMatch && UNIT_SUFFIX_WORDS.has(wordMatch[1].toLowerCase())) {
            detection.suffixHint = wordMatch[1];
          }
        }
        break;
      }
    }
  }

  // Trim outer edges cleanly while keeping single spaces adjacent to inline blanks
  const cleaned: InlineSegment[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg.kind !== 'text') {
      cleaned.push(seg);
      continue;
    }
    let text = seg.text.replace(/[ \t]+/g, ' ');
    if (i === 0) text = text.replace(/^\s+/, '');
    if (i === rawSegments.length - 1) text = text.replace(/\s+$/, '');
    if (text.length > 0) {
      cleaned.push({ ...seg, text });
    }
  }

  return { segments: cleaned, blanks };
}

function paragraphToPlainSegments(p: DocParagraphBlock): InlineSegment[] {
  const segs: InlineSegment[] = [];
  for (const r of p.runs) {
    if (r.isLineBreak) {
      segs.push({ kind: 'linebreak' });
      continue;
    }
    const text = (r.isTab ? ' ' : r.text).replace(/[ \t]+/g, ' ');
    if (!text) continue;
    const prev = segs[segs.length - 1];
    if (
      prev &&
      prev.kind === 'text' &&
      Boolean(prev.bold) === Boolean(r.bold) &&
      Boolean(prev.italic) === Boolean(r.italic) &&
      Boolean(prev.underline) === Boolean(r.underline)
    ) {
      prev.text += text;
    } else {
      segs.push({
        kind: 'text',
        text,
        bold: r.bold || undefined,
        italic: r.italic || undefined,
        underline: r.underline || undefined,
      });
    }
  }
  if (segs.length > 0 && segs[0].kind === 'text') {
    segs[0].text = segs[0].text.replace(/^\s+/, '');
  }
  const last = segs[segs.length - 1];
  if (last && last.kind === 'text') {
    last.text = last.text.replace(/\s+$/, '');
  }
  return segs.filter((s) => s.kind !== 'text' || s.text.length > 0);
}

// ---------------------------------------------------------------------------
// Option List & Choice Helpers
// ---------------------------------------------------------------------------

function extractInlineMultiOptions(text: string): OptionItem[] | null {
  const matches = Array.from(text.matchAll(INLINE_MULTI_OPTION_RE));
  if (matches.length < 2) return null;
  const options: OptionItem[] = [];
  for (let i = 0; i < matches.length; i++) {
    const label = matches[i][1].toUpperCase();
    const contentStart = matches[i].index! + matches[i][0].length;
    const contentEnd = i + 1 < matches.length ? matches[i + 1].index! : text.length;
    const optText = text.slice(contentStart, contentEnd).trim();
    if (optText) options.push({ label, text: optText });
  }
  return options.length >= 2 ? options : null;
}

function parseSingleOptionLine(
  p: DocParagraphBlock,
  allowUnpunctuatedSingleLetter: boolean,
): OptionItem | null {
  const text = p.text.trim();
  if (!text) return null;

  // Word auto-numbered upperLetter list (e.g. listMarker: "A.")
  if (p.isListItem && p.listOrdered && p.listMarker) {
    const lm = p.listMarker.match(/^\(?([A-J])\)?[.)]?$/);
    if (lm) {
      return { label: lm[1].toUpperCase(), text };
    }
  }

  // Punctuated option: `A. text`, `A) text`, `(A) text`, `A: text`, `A - text`
  const punct = text.match(PUNCTUATED_OPTION_RE);
  if (punct) {
    return { label: punct[1].toUpperCase(), text: punct[2].trim() };
  }

  // Bold single letter followed by space (e.g. `A music room` in TEST 11.docx)
  if (allowUnpunctuatedSingleLetter) {
    const firstNonEmptyRun = p.runs.find((r) => r.text.trim().length > 0);
    const boldMatch = text.match(BOLD_LETTER_OPTION_RE);
    if (boldMatch) {
      const letter = boldMatch[1];
      const firstRunTrim = firstNonEmptyRun?.text.trim() ?? '';
      const hasBoldSingleLetter =
        Boolean(firstNonEmptyRun?.bold) &&
        (firstRunTrim === letter || firstRunTrim.startsWith(`${letter} `));
      // Also allow when `letter` is NOT 'A' or 'I', OR when bold-styled / explicitly in option context
      if (hasBoldSingleLetter || (letter !== 'A' && letter !== 'I') || p.isListItem) {
        return { label: letter.toUpperCase(), text: boldMatch[2].trim() };
      }
    }
  }

  return null;
}

function indexToLetter(idx: number): string {
  return String.fromCharCode(65 + idx); // 0 -> 'A'
}

function generateLetterRangeOptions(startLetter: string, endLetter: string): OptionItem[] {
  const start = startLetter.toUpperCase().charCodeAt(0);
  const end = endLetter.toUpperCase().charCodeAt(0);
  if (start < 65 || end < start || end > 90) return [];
  const opts: OptionItem[] = [];
  for (let code = start; code <= end; code++) {
    opts.push({ label: String.fromCharCode(code), text: '' });
  }
  return opts;
}

function extractLetterRangeFromInstructions(instructions: string[]): [string, string] | null {
  const joined = instructions.join(' ');
  const m = joined.match(/\b([A-J])\s*(?:[-–—~]|to)\s*([A-J])\b/);
  if (!m) return null;
  if (m[1].charCodeAt(0) < m[2].charCodeAt(0)) {
    return [m[1], m[2]];
  }
  return null;
}

/**
 * Scan blocks for a contiguous shared option box/list (used by Matching, Map Labelling,
 * and Summary with Word Bank). Returns parsed OptionItem[], title, and consumed block indices.
 */
function findSharedOptionBlock(
  blocks: DocBlock[],
): { options: OptionItem[]; title?: string; consumedIndices: Set<number> } | null {
  const consumed = new Set<number>();

  // 1. Check for an inline multi-option line (e.g. `A. sunlight   B. moisture   C. roots   D. seeds`)
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== 'paragraph') continue;
    const inlineOpts = extractInlineMultiOptions(b.text);
    if (inlineOpts && inlineOpts.length >= 3) {
      consumed.add(i);
      return { options: inlineOpts, consumedIndices: consumed };
    }
  }

  // 2. Check for a bordered/boxed table whose cells are lettered options `A..J`
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== 'table') continue;
    const tableOpts: OptionItem[] = [];
    let tableTitle: string | undefined;
    for (const row of b.rows) {
      if (row.length === 1 && row[0].paragraphs.length >= 2) {
        for (const p of row[0].paragraphs) {
          const opt = parseSingleOptionLine(p, false);
          if (opt) tableOpts.push(opt);
          else if (!tableTitle && tableOpts.length === 0 && p.text.length < 60) {
            tableTitle = p.text;
          }
        }
      } else if (row.length === 2 && /^[A-J][.):]?$/.test(row[0].text.trim())) {
        tableOpts.push({
          label: row[0].text.trim().replace(/[.):]/g, '').toUpperCase(),
          text: row[1].text.trim(),
        });
      } else if (row.length === 1) {
        const opt = row[0].paragraphs[0]
          ? parseSingleOptionLine(row[0].paragraphs[0], false)
          : null;
        if (opt) tableOpts.push(opt);
        else if (!tableTitle && tableOpts.length === 0 && row[0].text.length < 60) {
          tableTitle = row[0].text;
        }
      }
    }
    if (tableOpts.length >= 3) {
      consumed.add(i);
      return { options: tableOpts, title: tableTitle, consumedIndices: consumed };
    }
  }

  // 3. Check for a contiguous run of paragraph option lines (with optional `Options:` / title header)
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== 'paragraph') continue;

    // Look ahead to see if this starts a sequence of >= 3 option lines
    const hasExplicitHeaderBefore =
      i > 0 &&
      blocks[i - 1].kind === 'paragraph' &&
      /^Options?\s*:?$/i.test((blocks[i - 1] as DocParagraphBlock).text.trim());

    const collected: { idx: number; opt: OptionItem }[] = [];
    let j = i;
    while (j < blocks.length) {
      const cur = blocks[j];
      if (cur.kind !== 'paragraph') break;
      const opt = parseSingleOptionLine(cur, true);
      if (!opt) break;
      // Ensure labels are strictly ascending (allows skipped letters like A,B,C,D,E,G,H in TEST 11!)
      const prev = collected[collected.length - 1];
      if (prev && opt.label.charCodeAt(0) <= prev.opt.label.charCodeAt(0)) break;
      collected.push({ idx: j, opt });
      j++;
    }

    if (collected.length >= 3 && collected[0].opt.label === 'A') {
      // Article guard: if first item started with unpunctuated "A " and wasn't bold/bullet/headed,
      // confirm at least 2nd item is 'B' (which it is if length >= 3 and ascending starting at A!)
      let title: string | undefined;
      if (i > 0 && blocks[i - 1].kind === 'paragraph') {
        const prevPara = blocks[i - 1] as DocParagraphBlock;
        const prevText = prevPara.text.trim();
        if (
          hasExplicitHeaderBefore ||
          (prevText.length <= 50 &&
            !prevPara.isListItem &&
            !/^\d{1,2}\b/.test(prevText) &&
            !EXAMPLE_LINE_RE.test(prevText) &&
            !isCaptionParagraph(prevPara))
        ) {
          title = prevText.replace(/:$/, '').trim();
          consumed.add(i - 1);
        }
      }
      for (const item of collected) consumed.add(item.idx);
      return {
        options: collected.map((c) => c.opt),
        title,
        consumedIndices: consumed,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Per-Type Group Builders
// ---------------------------------------------------------------------------

interface ParsedMcqSingleResult {
  questions: Extract<QuestionItem, { kind: 'mcq_single' }>[];
  consumedIndices: Set<number>;
}

function parseMcqSingleItems(
  blocks: DocBlock[],
  rangeStart: number,
  rangeEnd: number,
): ParsedMcqSingleResult {
  const questions: Extract<QuestionItem, { kind: 'mcq_single' }>[] = [];
  const consumedIndices = new Set<number>();

  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.kind !== 'paragraph') {
      i++;
      continue;
    }

    // Match numbered stem: `21 What do...` or `21. What do...` or `21) What do...`
    const stemMatch = b.text.match(/^(\d{1,2})(?:[.):\-–]|\s+)\s*(.+)$/);
    const autoNumMatch =
      !stemMatch && b.isListItem && b.listOrdered && b.listMarker
        ? b.listMarker.match(/^(\d{1,2})[.):]?$/)
        : null;

    const qNum = stemMatch ? Number(stemMatch[1]) : autoNumMatch ? Number(autoNumMatch[1]) : NaN;
    const stemText = stemMatch ? stemMatch[2].trim() : autoNumMatch ? b.text.trim() : '';

    if (Number.isFinite(qNum) && isNumberInRange(qNum, rangeStart, rangeEnd) && stemText) {
      const options: OptionItem[] = [];
      const optIndices: number[] = [];
      let j = i + 1;

      while (j < blocks.length) {
        const cand = blocks[j];
        if (cand.kind !== 'paragraph') break;

        // Stop if next numbered question stem begins
        const nextStem = cand.text.match(/^(\d{1,2})(?:[.):\-–]|\s+)\s*(.+)$/);
        if (nextStem && isNumberInRange(Number(nextStem[1]), rangeStart, rangeEnd) && !cand.isListItem) {
          break;
        }

        // Case A: Inline multi-option row (`A. train   B. bus   C. car`)
        const inlineOpts = extractInlineMultiOptions(cand.text);
        if (inlineOpts) {
          options.push(...inlineOpts);
          optIndices.push(j);
          j++;
          continue;
        }

        // Case B: Explicit lettered option (`A. ...`, `B) ...`, Word upperLetter list)
        const letterOpt = parseSingleOptionLine(cand, false);
        if (letterOpt) {
          options.push(letterOpt);
          optIndices.push(j);
          j++;
          continue;
        }

        // Case C: Unlettered bullet choice (TEST 11.docx Q21-24!)
        if (cand.isListItem && !cand.listOrdered) {
          const cleanText = cand.text.replace(CHECKBOX_PREFIX_RE, '').trim();
          if (cleanText) {
            options.push({ label: indexToLetter(options.length), text: cleanText });
            optIndices.push(j);
            j++;
            continue;
          }
        }

        break;
      }

      if (options.length >= 2) {
        questions.push({
          id: `q-${qNum}`,
          kind: 'mcq_single',
          questionNumbers: [qNum],
          questionNumber: qNum,
          promptText: stemText,
          options,
        });
        consumedIndices.add(i);
        for (const idx of optIndices) consumedIndices.add(idx);
        i = j;
        continue;
      }
    }
    i++;
  }

  return { questions, consumedIndices };
}

interface ParsedMcqMultiResult {
  questions: Extract<QuestionItem, { kind: 'mcq_multi' }>[];
  consumedIndices: Set<number>;
}

function parseMcqMultiItems(
  blocks: DocBlock[],
  rangeStart: number,
  rangeEnd: number,
  instructions: string[],
): ParsedMcqMultiResult {
  const questions: Extract<QuestionItem, { kind: 'mcq_multi' }>[] = [];
  const consumedIndices = new Set<number>();

  // Helper to collect consecutive options starting at index `startIdx`
  const collectOptionsFrom = (startIdx: number): { options: OptionItem[]; nextIdx: number; indices: number[] } => {
    const options: OptionItem[] = [];
    const indices: number[] = [];
    let j = startIdx;
    while (j < blocks.length) {
      const b = blocks[j];
      if (b.kind !== 'paragraph') break;

      // Stop if another sub-header `Questions 23 and 24` or paired stem `27-28 Which TWO...` starts
      if (parseGroupHeader(b.text)) break;
      if (/^(\d{1,2})\s*(?:[-–—&]|and)\s*(\d{1,2})\b/i.test(b.text) && !b.isListItem) break;

      const inlineOpts = extractInlineMultiOptions(b.text);
      if (inlineOpts) {
        options.push(...inlineOpts);
        indices.push(j);
        j++;
        continue;
      }

      const letterOpt = parseSingleOptionLine(b, false);
      if (letterOpt) {
        options.push(letterOpt);
        indices.push(j);
        j++;
        continue;
      }

      // Checkbox or bullet unlettered option (`[ ] Voice Identification`)
      if (CHECKBOX_PREFIX_RE.test(b.text) || (b.isListItem && !b.listOrdered)) {
        const stripped = b.text.replace(CHECKBOX_PREFIX_RE, '').trim();
        if (stripped) {
          const explicitLabel = stripped.match(/^([A-J])[.)]\s*(.+)$/);
          options.push({
            label: explicitLabel?.[1] ?? indexToLetter(options.length),
            text: explicitLabel?.[2].trim() ?? stripped,
          });
          indices.push(j);
          j++;
          continue;
        }
      }

      break;
    }
    return { options, nextIdx: j, indices };
  };

  let i = 0;
  let pendingSubRange: [number, number] | null = null;
  let pendingHeaderIdx: number | null = null;

  while (i < blocks.length) {
    const b = blocks[i];
    if (b.kind !== 'paragraph') {
      i++;
      continue;
    }

    // Check inner sub-group header like `Questions 21 and 22`
    const subHeader = parseGroupHeader(b.text);
    if (subHeader && subHeader.rangeStart >= rangeStart && subHeader.rangeEnd <= rangeEnd) {
      pendingSubRange = [subHeader.rangeStart, subHeader.rangeEnd];
      pendingHeaderIdx = i;
      i++;
      continue;
    }

    // Check paired stem like `25-26 Which TWO books...`
    const pairStem = b.text.match(/^(\d{1,2})\s*(?:[-–—&]|and)\s*(\d{1,2})(?:[.):\-–]|\s+)\s*(.+)$/i);
    if (pairStem) {
      const s = Number(pairStem[1]);
      const e = Number(pairStem[2]);
      if (s >= rangeStart && e <= rangeEnd && e >= s) {
        const { options, nextIdx, indices } = collectOptionsFrom(i + 1);
        if (options.length >= 2) {
          const qNums: number[] = [];
          for (let q = s; q <= e; q++) qNums.push(q);
          questions.push({
            id: `q-${s}-${e}`,
            kind: 'mcq_multi',
            questionNumbers: qNums,
            promptText: pairStem[3].trim(),
            options,
            selectCount: qNums.length,
          });
          consumedIndices.add(i);
          if (pendingHeaderIdx !== null) consumedIndices.add(pendingHeaderIdx);
          for (const idx of indices) consumedIndices.add(idx);
          pendingSubRange = null;
          pendingHeaderIdx = null;
          i = nextIdx;
          continue;
        }
      }
    }

    // Check stem directly following an inner `Questions 21 and 22` header (or sole multi-select group without prefix numbers on stem)
    const targetRange: [number, number] | null =
      pendingSubRange ?? (questions.length === 0 ? [rangeStart, rangeEnd] : null);

    if (targetRange && !CHECKBOX_PREFIX_RE.test(b.text) && !parseSingleOptionLine(b, false)) {
      const { options, nextIdx, indices } = collectOptionsFrom(i + 1);
      if (options.length >= 3) {
        const [s, e] = targetRange;
        const qNums: number[] = [];
        for (let q = s; q <= e; q++) qNums.push(q);
        questions.push({
          id: `q-${s}-${e}`,
          kind: 'mcq_multi',
          questionNumbers: qNums,
          promptText: b.text.trim(),
          options,
          selectCount: qNums.length,
        });
        consumedIndices.add(i);
        if (pendingHeaderIdx !== null) consumedIndices.add(pendingHeaderIdx);
        for (const idx of indices) consumedIndices.add(idx);
        pendingSubRange = null;
        pendingHeaderIdx = null;
        i = nextIdx;
        continue;
      }
    }

    // Edge case: options directly follow instructions with no prompt paragraph in body
    if (questions.length === 0) {
      const { options, nextIdx, indices } = collectOptionsFrom(i);
      if (options.length >= 3) {
        const qNums: number[] = [];
        for (let q = rangeStart; q <= rangeEnd; q++) qNums.push(q);
        const promptFallback =
          instructions.find((ins) => /\bWhich\b|\bWhat\b/i.test(ins)) ??
          `Choose ${qNums.length} correct answers`;
        questions.push({
          id: `q-${rangeStart}-${rangeEnd}`,
          kind: 'mcq_multi',
          questionNumbers: qNums,
          promptText: promptFallback,
          options,
          selectCount: qNums.length,
        });
        for (const idx of indices) consumedIndices.add(idx);
        i = nextIdx;
        continue;
      }
    }

    i++;
  }

  return { questions, consumedIndices };
}

function parseNumberedPromptLines(
  blocks: DocBlock[],
  rangeStart: number,
  rangeEnd: number,
  skipIndices: Set<number>,
): { items: { questionNumber: number; promptText: string; blockIdx: number }[] } {
  const items: { questionNumber: number; promptText: string; blockIdx: number }[] = [];
  const seen = new Set<number>();

  for (let i = 0; i < blocks.length; i++) {
    if (skipIndices.has(i)) continue;
    const b = blocks[i];
    if (b.kind !== 'paragraph') continue;
    if (isCaptionParagraph(b) || EXAMPLE_LINE_RE.test(b.text)) continue;

    // Match `18 ……`, `18. Cafe`, `18 Information desk`, `(18) ___`, or Word auto-numbered item
    const m = b.text.match(/^\(?(\d{1,2})\)?(?:[.):\-–]|\s+)\s*(.*)$/);
    const autoNum =
      !m && b.isListItem && b.listOrdered && b.listMarker
        ? b.listMarker.match(/^(\d{1,2})[.):]?$/)
        : null;

    const qNum = m ? Number(m[1]) : autoNum ? Number(autoNum[1]) : NaN;
    if (!Number.isFinite(qNum) || !isNumberInRange(qNum, rangeStart, rangeEnd) || seen.has(qNum)) {
      continue;
    }

    let prompt = (m ? m[2] : b.text).trim();
    // Strip trailing blank dots/ellipses/underscores (e.g. `18 ……` -> `""`, `18 Cafe ____` -> `"Cafe"`)
    prompt = prompt.replace(/(?:[._…·—–_-]{2,}|…+)\s*$/, '').trim();
    seen.add(qNum);
    items.push({ questionNumber: qNum, promptText: prompt, blockIdx: i });
  }

  return { items };
}

function buildContentBlocksFromIR(
  blocks: DocBlock[],
  rangeStart: number,
  rangeEnd: number,
  parseBlanks: boolean,
  skipIndices?: Set<number>,
): {
  contentBlocks: ContentBlock[];
  blanks: BlankDetection[];
} {
  const contentBlocks: ContentBlock[] = [];
  const allBlanks: BlankDetection[] = [];
  const usedQuestions = new Set<number>();

  let currentList: { ordered: boolean; items: ListItemBlock[] } | null = null;
  const flushList = () => {
    if (currentList && currentList.items.length > 0) {
      contentBlocks.push({
        kind: 'list',
        ordered: currentList.ordered,
        items: currentList.items,
      });
    }
    currentList = null;
  };

  for (let i = 0; i < blocks.length; i++) {
    if (skipIndices?.has(i)) continue;
    const block = blocks[i];

    if (block.kind === 'image') {
      flushList();
      contentBlocks.push({
        kind: 'image',
        assetId: block.assetId,
        caption: undefined,
      });
      continue;
    }

    if (block.kind === 'table') {
      flushList();
      const rows: TableCellBlock[][] = block.rows.map((row) =>
        row.map((cell) => {
          const cellIsExample = EXAMPLE_LINE_RE.test(cell.text);
          const cellParagraphSegments: InlineSegment[][] = [];
          const combinedSegments: InlineSegment[] = [];

          for (let pIdx = 0; pIdx < cell.paragraphs.length; pIdx++) {
            const p = cell.paragraphs[pIdx];
            let segs: InlineSegment[];
            if (parseBlanks && !cellIsExample) {
              const res = parseRunsWithBlanks(p.runs, rangeStart, rangeEnd, usedQuestions, true);
              segs = res.segments;
              allBlanks.push(...res.blanks);
            } else {
              segs = paragraphToPlainSegments(p);
            }
            if (segs.length > 0) {
              cellParagraphSegments.push(segs);
              if (combinedSegments.length > 0) {
                combinedSegments.push({ kind: 'linebreak' });
              }
              combinedSegments.push(...segs);
            }
          }

          return {
            segments: combinedSegments,
            paragraphs: cellParagraphSegments.length > 1 ? cellParagraphSegments : undefined,
            colSpan: cell.colSpan > 1 ? cell.colSpan : undefined,
            rowSpan: cell.rowSpan > 1 ? cell.rowSpan : undefined,
            isHeader: cell.isHeader || undefined,
            isExample: cellIsExample || undefined,
            imageIds: cell.imageIds.length > 0 ? cell.imageIds : undefined,
          };
        }),
      );
      contentBlocks.push({
        kind: 'table',
        rows,
        hasBorders: block.hasBorders,
      });
      continue;
    }

    // Paragraph block
    const isExample = EXAMPLE_LINE_RE.test(block.text);
    const isCaption = isCaptionParagraph(block);

    // Attach caption to the most recent image block if one exists in this group
    if (isCaption) {
      const lastImage = [...contentBlocks].reverse().find((cb) => cb.kind === 'image');
      if (lastImage && lastImage.kind === 'image' && !lastImage.caption) {
        lastImage.caption = block.text.trim();
        continue;
      }
    }

    let segments: InlineSegment[];
    let hasBlank = false;
    if (parseBlanks && !isExample && !isCaption) {
      const res = parseRunsWithBlanks(block.runs, rangeStart, rangeEnd, usedQuestions, false, false);
      segments = res.segments;
      hasBlank = res.blanks.length > 0;
      allBlanks.push(...res.blanks);
    } else {
      segments = paragraphToPlainSegments(block);
    }

    if (segments.length === 0) continue;

    // List item -> group into ContentBlock { kind: 'list' }
    if (block.isListItem) {
      const ordered = Boolean(block.listOrdered);
      if (!currentList || currentList.ordered !== ordered) {
        flushList();
        currentList = { ordered, items: [] };
      }
      currentList.items.push({
        marker: block.listMarker,
        indentLevel: block.indentLevel,
        segments,
        isExample: isExample || undefined,
      });
      continue;
    }

    flushList();

    // Standalone bold subheading (e.g. "Spring Down Junior School", "Dormancy", "Hibernation")
    const trimmed = block.text.trim();
    const isSubheading =
      !isExample &&
      !isCaption &&
      !hasBlank &&
      !block.boxed &&
      trimmed.length <= 85 &&
      !/[:?!.]$/.test(trimmed) &&
      (isAllBold(block) ||
        block.outlineLevel !== undefined ||
        /^Heading/i.test(block.styleName ?? ''));

    if (isSubheading) {
      contentBlocks.push({
        kind: 'heading',
        level: 3,
        text: trimmed,
      });
      continue;
    }

    contentBlocks.push({
      kind: 'paragraph',
      segments,
      indentLevel: block.indentLevel > 0 ? block.indentLevel : undefined,
      isExample: isExample || undefined,
      boxed: block.boxed || undefined,
    });
  }

  flushList();

  // Second pass: if completion group still has unnumbered blanks (e.g. bare `_____`) and missing questions
  if (parseBlanks && allBlanks.length < rangeEnd - rangeStart + 1) {
    // Check for unnumbered blanks inside paragraphs/lists
    for (const cb of contentBlocks) {
      if (cb.kind === 'paragraph' && !cb.isExample) {
        const flatText = cb.segments.map((s) => (s.kind === 'text' ? s.text : '')).join('');
        if (/_{4,}|\.{4,}|…{2,}/.test(flatText) && !cb.segments.some((s) => s.kind === 'blank')) {
          const fakeRuns: DocRun[] = cb.segments
            .filter((s): s is Extract<InlineSegment, { kind: 'text' }> => s.kind === 'text')
            .map((s) => ({
              text: s.text,
              bold: s.bold,
              italic: s.italic,
              underline: s.underline,
            }));
          const res = parseRunsWithBlanks(fakeRuns, rangeStart, rangeEnd, usedQuestions, true);
          if (res.blanks.length > 0) {
            cb.segments = res.segments;
            allBlanks.push(...res.blanks);
          }
        }
      } else if (cb.kind === 'list') {
        for (const item of cb.items) {
          if (item.isExample) continue;
          const flatText = item.segments.map((s) => (s.kind === 'text' ? s.text : '')).join('');
          if (/_{4,}|\.{4,}|…{2,}/.test(flatText) && !item.segments.some((s) => s.kind === 'blank')) {
            const fakeRuns: DocRun[] = item.segments
              .filter((s): s is Extract<InlineSegment, { kind: 'text' }> => s.kind === 'text')
              .map((s) => ({
                text: s.text,
                bold: s.bold,
                italic: s.italic,
                underline: s.underline,
              }));
            const res = parseRunsWithBlanks(fakeRuns, rangeStart, rangeEnd, usedQuestions, true);
            if (res.blanks.length > 0) {
              item.segments = res.segments;
              allBlanks.push(...res.blanks);
            }
          }
        }
      }
    }
  }

  return { contentBlocks, blanks: allBlanks };
}

function buildFlowchartContentBlocks(
  blocks: DocBlock[],
  rangeStart: number,
  rangeEnd: number,
): {
  contentBlocks: ContentBlock[];
  blanks: BlankDetection[];
} {
  const steps: { segments: InlineSegment[]; boxed?: boolean }[] = [];
  const otherBlocks: ContentBlock[] = [];
  const allBlanks: BlankDetection[] = [];
  const usedQuestions = new Set<number>();

  for (const b of blocks) {
    if (b.kind === 'image') {
      otherBlocks.push({ kind: 'image', assetId: b.assetId });
      continue;
    }
    if (b.kind === 'paragraph') {
      const t = b.text.trim();
      if (ARROW_ONLY_RE.test(t)) continue; // Arrow connector is rendered structurally by flowchart steps
      const res = parseRunsWithBlanks(b.runs, rangeStart, rangeEnd, usedQuestions, true);
      if (res.blanks.length > 0) {
        allBlanks.push(...res.blanks);
      }
      if (res.segments.length > 0) {
        // Standalone bold title before first step
        if (steps.length === 0 && res.blanks.length === 0 && isAllBold(b) && t.length <= 70) {
          otherBlocks.push({ kind: 'heading', level: 3, text: t });
        } else {
          steps.push({ segments: res.segments, boxed: b.boxed || true });
        }
      }
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        const joinedRuns = row.flatMap((c) => c.paragraphs.flatMap((p) => p.runs));
        const joinedText = row.map((c) => c.text).join(' ').trim();
        if (!joinedText || ARROW_ONLY_RE.test(joinedText)) continue;
        const res = parseRunsWithBlanks(joinedRuns, rangeStart, rangeEnd, usedQuestions, true);
        if (res.blanks.length > 0) allBlanks.push(...res.blanks);
        if (res.segments.length > 0) {
          steps.push({ segments: res.segments, boxed: true });
        }
      }
    }
  }

  const contentBlocks: ContentBlock[] = [...otherBlocks];
  if (steps.length > 0) {
    contentBlocks.push({ kind: 'flowchart', steps });
  }
  return { contentBlocks, blanks: allBlanks };
}

// ---------------------------------------------------------------------------
// Classification & Group Builder (Stage C + Stage D)
// ---------------------------------------------------------------------------

interface RawGroup {
  headerText: string;
  rangeStart: number;
  rangeEnd: number;
  blocks: DocBlock[];
}

function analyzeQuestionGroup(raw: RawGroup, groupIdx: number): QuestionGroup {
  const { rangeStart, rangeEnd, headerText } = raw;
  const instructions: string[] = [];
  const bodyBlocks: DocBlock[] = [];
  const warnings: string[] = [];
  const classificationReasons: string[] = [];

  // Extract instructions from leading blocks (allowing an image before instructions like TEST 11 Q18-20!)
  let scanningInstructions = true;
  for (const block of raw.blocks) {
    if (block.kind === 'image') {
      bodyBlocks.push(block);
      continue;
    }
    if (scanningInstructions && block.kind === 'paragraph') {
      if (isInstructionLine(block, rangeStart, rangeEnd)) {
        instructions.push(normalizeInlineSpaces(block.text));
        continue;
      }
      scanningInstructions = false;
    }
    bodyBlocks.push(block);
  }

  const instrJoined = instructions.join(' ');
  const wordLimit = extractWordLimitRule(instructions);
  const allowOptionReuse =
    /you\s+may\s+(?:use|choose)\s+any\s+letter\s+more\s+than\s+once/i.test(instrJoined) || undefined;

  const hasImage = bodyBlocks.some((b) => b.kind === 'image');
  const hasTableWithBlanks = bodyBlocks.some(
    (b) =>
      b.kind === 'table' &&
      b.rows.length >= 2 &&
      b.rows.some((r) => r.length >= 2) &&
      b.rows.some((r) =>
        r.some((c) => /\[\s*\d{1,2}\s*\]|\(\s*\d{1,2}\s*\)\s*[._…_-]{2,}|(?<!\d)\d{1,2}[.)]?\s*[._…_-]{3,}|[._…_-]{2,}\s*\d{1,2}\s*[._…_-]{2,}/.test(c.text)),
      ),
  );
  const hasArrowBlocks = bodyBlocks.some(
    (b) => b.kind === 'paragraph' && ARROW_ONLY_RE.test(b.text.trim()),
  );
  const hasCheckboxBullets = bodyBlocks.some(
    (b) => b.kind === 'paragraph' && CHECKBOX_PREFIX_RE.test(b.text),
  );
  const hasPairedStem = bodyBlocks.some(
    (b) =>
      b.kind === 'paragraph' &&
      (/^(\d{1,2})\s*(?:[-–—&]|and)\s*(\d{1,2})\b/i.test(b.text) ||
        parseGroupHeader(b.text) !== null),
  );

  const hasChooseMultiInstr =
    /Choose\s+(TWO|THREE|FOUR|[2-4])\s+(?:letters?|correct\s+answers?|answers?|options?)/i.test(
      instrJoined,
    );
  const hasNextToQuestions = /next\s+to\s+questions?\s+\d/i.test(instrJoined);
  const sharedOptScan = findSharedOptionBlock(bodyBlocks);
  const mcqSingleProbe = parseMcqSingleItems(bodyBlocks, rangeStart, rangeEnd);
  const expectedCount = Math.max(1, rangeEnd - rangeStart + 1);

  // Weighted Classification Priority (1..11 from #4 + #5)
  let type: QuestionType = 'unknown_fallback';
  let confidence = 0.5;
  let mapSubMode: 'letter_select' | 'word_completion' | undefined;

  // Priority 1: TRUE/FALSE/NOT GIVEN or YES/NO/NOT GIVEN
  if (/\b(TRUE|YES)\b.*\b(FALSE|NO)\b.*\bNOT\s+GIVEN\b/i.test(instrJoined)) {
    type = 'true_false_ng';
    confidence = 0.98;
    classificationReasons.push('Instruction specifies TRUE/FALSE or YES/NO/NOT GIVEN');
  }
  // Priority 2: Multiple Choice Multi-Select
  else if (
    (hasChooseMultiInstr && !hasNextToQuestions && !hasImage) ||
    (hasCheckboxBullets && !hasNextToQuestions) ||
    (hasPairedStem && (hasChooseMultiInstr || /Which\s+(?:TWO|THREE|FOUR)/i.test(bodyBlocks.map((b) => (b.kind === 'paragraph' ? b.text : '')).join(' '))))
  ) {
    type = 'multiple_choice_multi';
    confidence = 0.96;
    classificationReasons.push('Multi-select instruction or checkbox/paired stems detected');
  }
  // Priority 3: Map / Plan / Diagram Labelling
  else if (
    /\bLabel\s+the\s+(?:map|plan|floor\s*plan|diagram|chart|building|site)\b/i.test(instrJoined) ||
    (hasImage && (hasNextToQuestions || Boolean(sharedOptScan) || Boolean(wordLimit) || /\b(?:map|plan|diagram|chart)\b/i.test(instrJoined)))
  ) {
    type = 'map_diagram_labelling';
    confidence = 0.95;
    classificationReasons.push(
      hasImage
        ? 'Embedded map/diagram image paired with labelling slots'
        : 'Map/plan/diagram labelling instruction detected',
    );
    const hasLetterRange = extractLetterRangeFromInstructions(instructions) !== null;
    if (wordLimit && !sharedOptScan && !hasLetterRange) {
      mapSubMode = 'word_completion';
    } else {
      mapSubMode = 'letter_select';
    }
  }
  // Priority 4: Matching
  else if (
    sharedOptScan &&
    mcqSingleProbe.questions.length === 0 &&
    !/Complete\s+the\s+(?:sentences?|summary|notes?|form|table|flow[\s-]?chart)/i.test(instrJoined) &&
    (hasNextToQuestions ||
      extractLetterRangeFromInstructions(instructions) !== null ||
      /\bmatch\b|from\s+the\s+box|What\s+(?:comment|opinion|does\s+the\s+speaker)|Which\s+(?:opinion|comment|person|feature|aspect)/i.test(
        instrJoined,
      ))
  ) {
    type = 'matching';
    confidence = 0.93;
    classificationReasons.push('Shared option box with numbered matching prompts');
  }
  // Priority 5: Multiple Choice Single
  else if (
    mcqSingleProbe.questions.length >= Math.ceil(expectedCount * 0.6) ||
    (/Choose\s+the\s+correct\s+(?:letter|answer)\b/i.test(instrJoined) &&
      !hasNextToQuestions &&
      mcqSingleProbe.questions.length > 0)
  ) {
    type = 'multiple_choice_single';
    confidence = 0.95;
    classificationReasons.push(
      `Detected ${mcqSingleProbe.questions.length}/${expectedCount} MCQ stems with local options`,
    );
  }
  // Priority 6: Flow-chart Completion
  else if (
    /Complete\s+the\s+flow[\s-]?chart/i.test(instrJoined) ||
    (hasArrowBlocks && !sharedOptScan)
  ) {
    type = 'flowchart_completion';
    confidence = 0.93;
    classificationReasons.push('Flow-chart instruction or arrow-linked steps detected');
  }
  // Priority 7: Table Completion
  else if (
    /Complete\s+the\s+table/i.test(instrJoined) ||
    (hasTableWithBlanks && !/Complete\s+the\s+(?:notes?|form)/i.test(instrJoined))
  ) {
    type = 'table_completion';
    confidence = 0.94;
    classificationReasons.push('Multi-column table containing completion blanks');
  }
  // Priority 8: Short Answer
  else if (
    /Answer\s+the\s+questions?\s+below/i.test(instrJoined) ||
    (parseNumberedPromptLines(bodyBlocks, rangeStart, rangeEnd, new Set()).items.filter((it) =>
      it.promptText.endsWith('?'),
    ).length >= Math.ceil(expectedCount * 0.6) &&
      mcqSingleProbe.questions.length === 0)
  ) {
    type = 'short_answer';
    confidence = 0.9;
    classificationReasons.push('Short-answer instruction or interrogative numbered prompts');
  }
  // Priority 9: Sentence / Summary Completion
  else if (/Complete\s+the\s+(?:sentences?|summary)/i.test(instrJoined)) {
    type = 'sentence_summary_completion';
    confidence = 0.94;
    classificationReasons.push('Sentence/summary completion instruction');
  }
  // Priority 10: Form / Note Completion
  else if (
    /Complete\s+the\s+(?:notes?|form)/i.test(instrJoined) ||
    wordLimit !== undefined ||
    bodyBlocks.some(
      (b) =>
        b.kind === 'paragraph' &&
        /\[\s*\d{1,2}\s*\]|【\s*\d{1,2}\s*】|\(\s*\d{1,2}\s*\)\s*[._…_-]{2,}|(?<!\d)\d{1,2}[.)]?\s*[._…_-]{3,}/.test(
          b.text,
        ),
    )
  ) {
    type = 'form_note_completion';
    confidence = 0.92;
    classificationReasons.push('Note/form completion instruction, word limit, or inline blanks');
  } else {
    type = 'unknown_fallback';
    confidence = 0.35;
    classificationReasons.push('No high-confidence structural pattern matched; preserving raw blocks');
  }

  // Build questions & contentBlocks according to classified type
  let sharedOptions: OptionItem[] | undefined;
  let sharedOptionsTitle: string | undefined;
  let contentBlocks: ContentBlock[] = [];
  const questions: QuestionItem[] = [];

  switch (type) {
    case 'true_false_ng': {
      const variant = /\bYES\b.*\bNO\b/i.test(instrJoined) ? 'yes_no_ng' : 'true_false_ng';
      const parsed = parseNumberedPromptLines(bodyBlocks, rangeStart, rangeEnd, new Set());
      const consumed = new Set(parsed.items.map((x) => x.blockIdx));
      for (const item of parsed.items) {
        questions.push({
          id: `q-${item.questionNumber}`,
          kind: 'tfng',
          questionNumbers: [item.questionNumber],
          questionNumber: item.questionNumber,
          promptText: item.promptText,
          variant,
        });
      }
      contentBlocks = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, false, consumed)
        .contentBlocks;
      break;
    }

    case 'multiple_choice_multi': {
      const parsed = parseMcqMultiItems(bodyBlocks, rangeStart, rangeEnd, instructions);
      questions.push(...parsed.questions);
      contentBlocks = buildContentBlocksFromIR(
        bodyBlocks,
        rangeStart,
        rangeEnd,
        false,
        parsed.consumedIndices,
      ).contentBlocks;
      break;
    }

    case 'multiple_choice_single': {
      questions.push(...mcqSingleProbe.questions);
      contentBlocks = buildContentBlocksFromIR(
        bodyBlocks,
        rangeStart,
        rangeEnd,
        false,
        mcqSingleProbe.consumedIndices,
      ).contentBlocks;
      break;
    }

    case 'map_diagram_labelling': {
      const consumed = new Set<number>();
      if (sharedOptScan) {
        sharedOptions = sharedOptScan.options;
        sharedOptionsTitle = sharedOptScan.title;
        for (const idx of sharedOptScan.consumedIndices) consumed.add(idx);
      } else if (mapSubMode === 'letter_select') {
        const range = extractLetterRangeFromInstructions(instructions);
        if (range) {
          sharedOptions = generateLetterRangeOptions(range[0], range[1]);
        }
      }

      if (mapSubMode === 'word_completion') {
        const built = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, true, consumed);
        contentBlocks = built.contentBlocks;
        const seen = new Set<number>();
        for (const b of built.blanks) {
          if (seen.has(b.questionNumber)) continue;
          seen.add(b.questionNumber);
          questions.push({
            id: `q-${b.questionNumber}`,
            kind: 'map_label',
            questionNumbers: [b.questionNumber],
            questionNumber: b.questionNumber,
            promptText: '',
            mode: 'word_completion',
          });
        }
      } else {
        const parsedSlots = parseNumberedPromptLines(bodyBlocks, rangeStart, rangeEnd, consumed);
        for (const s of parsedSlots.items) {
          consumed.add(s.blockIdx);
          questions.push({
            id: `q-${s.questionNumber}`,
            kind: 'map_label',
            questionNumbers: [s.questionNumber],
            questionNumber: s.questionNumber,
            promptText: s.promptText,
            mode: 'letter_select',
          });
        }
        // Keep images, captions, and any remaining non-option context blocks
        contentBlocks = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, false, consumed)
          .contentBlocks;
      }
      break;
    }

    case 'matching': {
      const consumed = new Set<number>();
      if (sharedOptScan) {
        sharedOptions = sharedOptScan.options;
        sharedOptionsTitle = sharedOptScan.title;
        for (const idx of sharedOptScan.consumedIndices) consumed.add(idx);
      } else {
        const range = extractLetterRangeFromInstructions(instructions);
        if (range) sharedOptions = generateLetterRangeOptions(range[0], range[1]);
      }

      const parsedItems = parseNumberedPromptLines(bodyBlocks, rangeStart, rangeEnd, consumed);
      for (const it of parsedItems.items) {
        consumed.add(it.blockIdx);
        questions.push({
          id: `q-${it.questionNumber}`,
          kind: 'matching_item',
          questionNumbers: [it.questionNumber],
          questionNumber: it.questionNumber,
          promptText: it.promptText,
        });
      }
      contentBlocks = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, false, consumed)
        .contentBlocks;
      break;
    }

    case 'short_answer': {
      const parsedItems = parseNumberedPromptLines(bodyBlocks, rangeStart, rangeEnd, new Set());
      const consumed = new Set(parsedItems.items.map((x) => x.blockIdx));
      for (const it of parsedItems.items) {
        questions.push({
          id: `q-${it.questionNumber}`,
          kind: 'short_answer',
          questionNumbers: [it.questionNumber],
          questionNumber: it.questionNumber,
          promptText: it.promptText,
          wordLimit,
        });
      }
      contentBlocks = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, false, consumed)
        .contentBlocks;
      break;
    }

    case 'flowchart_completion': {
      const built = buildFlowchartContentBlocks(bodyBlocks, rangeStart, rangeEnd);
      contentBlocks = built.contentBlocks;
      const seen = new Set<number>();
      for (const b of built.blanks) {
        if (seen.has(b.questionNumber)) continue;
        seen.add(b.questionNumber);
        questions.push({
          id: `q-${b.questionNumber}`,
          kind: 'completion',
          questionNumbers: [b.questionNumber],
          questionNumber: b.questionNumber,
          prefixHint: b.prefixHint,
          suffixHint: b.suffixHint,
          wordLimit,
        });
      }
      break;
    }

    case 'sentence_summary_completion':
    case 'table_completion':
    case 'form_note_completion': {
      const consumed = new Set<number>();
      if (type === 'sentence_summary_completion' && sharedOptScan) {
        sharedOptions = sharedOptScan.options;
        sharedOptionsTitle = sharedOptScan.title;
        for (const idx of sharedOptScan.consumedIndices) consumed.add(idx);
      }

      const built = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, true, consumed);
      contentBlocks = [];
      if (sharedOptions && sharedOptions.length > 0) {
        contentBlocks.push({
          kind: 'option_box',
          title: sharedOptionsTitle,
          options: sharedOptions,
        });
      }
      contentBlocks.push(...built.contentBlocks);

      const seen = new Set<number>();
      for (const b of built.blanks) {
        if (seen.has(b.questionNumber)) continue;
        seen.add(b.questionNumber);
        questions.push({
          id: `q-${b.questionNumber}`,
          kind: 'completion',
          questionNumbers: [b.questionNumber],
          questionNumber: b.questionNumber,
          prefixHint: b.prefixHint,
          suffixHint: b.suffixHint,
          wordLimit,
        });
      }
      break;
    }

    case 'unknown_fallback': {
      const built = buildContentBlocksFromIR(bodyBlocks, rangeStart, rangeEnd, true);
      contentBlocks = built.contentBlocks;
      const seen = new Set<number>();
      for (const b of built.blanks) {
        if (seen.has(b.questionNumber)) continue;
        seen.add(b.questionNumber);
        questions.push({
          id: `q-${b.questionNumber}`,
          kind: 'completion',
          questionNumbers: [b.questionNumber],
          questionNumber: b.questionNumber,
          prefixHint: b.prefixHint,
          suffixHint: b.suffixHint,
          wordLimit,
        });
      }
      break;
    }
  }

  // Stage D — Zero-Data-Loss Reconciliation Pass for expected [rangeStart..rangeEnd]
  const coveredNumbers = new Set<number>();
  for (const q of questions) {
    for (const num of q.questionNumbers) coveredNumbers.add(num);
  }

  for (let q = rangeStart; q <= rangeEnd; q++) {
    if (!coveredNumbers.has(q)) {
      questions.push({
        id: `q-${q}`,
        kind: 'fallback',
        questionNumbers: [q],
        questionNumber: q,
        promptText: `Question ${q}`,
        reason: `Could not locate interactive slot for Question ${q} in "${headerText}"`,
        reconciled: true,
      });
      warnings.push(`Missing blank or prompt for Q${q} — fallback input added`);
    }
  }

  // Sort questions in ascending numerical order
  questions.sort((a, b) => (a.questionNumbers[0] ?? 0) - (b.questionNumbers[0] ?? 0));

  return {
    id: `group-${groupIdx + 1}-q${rangeStart}-${rangeEnd}`,
    rangeStart,
    rangeEnd,
    headerText,
    instructions,
    type,
    confidence,
    classificationReasons,
    wordLimit,
    sharedOptions,
    sharedOptionsTitle,
    allowOptionReuse,
    mapSubMode,
    contentBlocks,
    questions,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Top-Level Document Analyzer (Stages B + C + D)
// ---------------------------------------------------------------------------

interface RawSection {
  index: number;
  title: string;
  subtitle?: string;
  blocks: DocBlock[];
}

function cleanFilenameTitle(filename?: string): string {
  if (!filename) return 'IELTS Practice Test';
  return normalizeTextRaw(filename)
    .replace(/\.(docx|pdf|txt)$/i, '')
    .replace(/[_]+/g, ' ')
    .trim();
}

function detectAllQuestionNumbersInBlocks(blocks: DocBlock[]): number[] {
  const found = new Set<number>();
  const scanText = (text: string) => {
    for (const m of text.matchAll(/\[\s*(\d{1,2})\s*\]|\(\s*(\d{1,2})\s*\)\s*[._…_-]{2,}|^(\d{1,2})[.)]\s+/gm)) {
      const n = Number(m[1] ?? m[2] ?? m[3]);
      if (n >= 1 && n <= 40) found.add(n);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') scanText(b.text);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const c of row) scanText(c.text);
    }
  }
  return Array.from(found).sort((a, b) => a - b);
}

const EXPLICIT_QUESTION_REF_RE =
  /\[\s*(\d{1,2})\s*\]|【\s*(\d{1,2})\s*】|\(\s*(\d{1,2})\s*\)\s*[._…_-]{2,}|(?<!\d)(\d{1,2})[.)]?\s*(?:_{3,}|\.{3,}|…{2,}|—{2,}|–{2,}|-{3,})|^(\d{1,2})(?:[.):\-–]|\s+)\s*\S/gm;

function isNestedGroupRange(
  hdr: { rangeStart: number; rangeEnd: number },
  parent: { rangeStart: number; rangeEnd: number } | null,
): boolean {
  return (
    parent !== null &&
    hdr.rangeStart >= parent.rangeStart &&
    hdr.rangeEnd <= parent.rangeEnd &&
    (hdr.rangeStart > parent.rangeStart || hdr.rangeEnd < parent.rangeEnd)
  );
}

function collectExplicitQuestionNumbersInBlock(block: DocBlock, out: Set<number>): void {
  const scanText = (text: string) => {
    EXPLICIT_QUESTION_REF_RE.lastIndex = 0;
    for (const m of text.matchAll(EXPLICIT_QUESTION_REF_RE)) {
      const n = Number(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]);
      if (n >= 1 && n <= 60) out.add(n);
    }
  };
  if (block.kind === 'paragraph') {
    scanText(block.text);
    if (block.isListItem && block.listOrdered && block.listMarker) {
      const lm = block.listMarker.match(/^(\d{1,2})[.):]?$/);
      if (lm) {
        const n = Number(lm[1]);
        if (n >= 1 && n <= 60) out.add(n);
      }
    }
  } else if (block.kind === 'table') {
    for (const row of block.rows) {
      for (const c of row) scanText(c.text);
    }
  }
}

function blockContainsQuestionInRange(
  block: DocBlock,
  rangeStart: number,
  rangeEnd: number,
): boolean {
  const found = new Set<number>();
  collectExplicitQuestionNumbersInBlock(block, found);
  for (const n of found) {
    if (n >= rangeStart && n <= rangeEnd) return true;
  }
  return false;
}

function findBarePageNoiseIndices(
  blocks: DocBlock[],
  sourceFormat: ExtractedDocument['sourceFormat'],
): Set<number> {
  const noiseIndices = new Set<number>();

  interface Candidate {
    idx: number;
    num: number;
    groupRange: { rangeStart: number; rangeEnd: number } | null;
  }

  const candidates: Candidate[] = [];
  const explicitQuestionNums = new Set<number>();
  let currentGroupRange: { rangeStart: number; rangeEnd: number } | null = null;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === 'paragraph') {
      const trimmed = b.text.trim();
      const hdr = parseGroupHeader(trimmed);
      if (hdr) {
        if (!isNestedGroupRange(hdr, currentGroupRange)) {
          currentGroupRange = hdr;
        }
        continue;
      }
      if (/^(?:PART|SECTION)\s*(?:[1-4]|ONE|TWO|THREE|FOUR)\s*$/i.test(trimmed)) {
        currentGroupRange = null;
        continue;
      }
      if (!b.isListItem && !b.boxed && !isNoiseParagraph(b)) {
        const m = trimmed.match(BARE_PAGE_NUMBER_RE);
        if (m) {
          const num = Number(m[1]);
          if (num >= 1 && num <= 200) {
            if (/^[-–—]|[-–—]$/.test(trimmed)) {
              noiseIndices.add(i);
              continue;
            }
            if (sourceFormat === 'pdf') {
              candidates.push({ idx: i, num, groupRange: currentGroupRange });
              continue;
            }
          }
        }
      }
    }
    collectExplicitQuestionNumbersInBlock(b, explicitQuestionNums);
  }

  if (candidates.length === 0) return noiseIndices;

  const isBoundaryBlock = (b: DocBlock | undefined): boolean => {
    if (!b || b.kind !== 'paragraph') return false;
    const t = b.text.trim();
    return (
      isNoiseParagraph(b) ||
      SECTION_HEADER_RE.test(t) ||
      parseGroupHeader(t) !== null
    );
  };

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const inGroupRange =
      c.groupRange !== null &&
      c.num >= c.groupRange.rangeStart &&
      c.num <= c.groupRange.rangeEnd;
    if (inGroupRange && !explicitQuestionNums.has(c.num)) continue;

    const prev = i > 0 ? candidates[i - 1] : null;
    const next = i + 1 < candidates.length ? candidates[i + 1] : null;
    const inPageSequence =
      (prev !== null && prev.num + 1 === c.num && c.idx - prev.idx >= 2) ||
      (next !== null && c.num + 1 === next.num && next.idx - c.idx >= 2);
    const atBoundary =
      isBoundaryBlock(blocks[c.idx - 1]) || isBoundaryBlock(blocks[c.idx + 1]);
    const alreadyDetectedQuestion = inGroupRange && explicitQuestionNums.has(c.num);

    if (inPageSequence || atBoundary || alreadyDetectedQuestion) {
      noiseIndices.add(c.idx);
    }
  }

  return noiseIndices;
}

function parseTopLevelSectionCandidate(
  blocks: DocBlock[],
  blockIdx: number,
  currentSection: RawSection | null,
  activeGroup: { rangeStart: number; rangeEnd: number } | null,
): { index: number; title: string; subtitle?: string } | null {
  const block = blocks[blockIdx];
  if (block.kind !== 'paragraph' || block.text.length > 90) return null;
  const trimmed = block.text.trim();
  const secMatch = trimmed.match(SECTION_HEADER_RE);
  if (!secMatch) return null;

  const keyword = secMatch[1];
  const numToken = secMatch[2];
  const sep = secMatch[3];
  const rest = (secMatch[4] ?? secMatch[5] ?? '').trim();
  const idx = parseSectionNumber(numToken);

  // Mixed-case `Part N <topic>` without separator punctuation (e.g. `Part 1 Essay`, `Part 2 Small-scale study`)
  // is an in-question topic subheading unless it introduces Questions/Listening/Reading.
  if (
    rest.length > 0 &&
    !sep &&
    keyword !== keyword.toUpperCase() &&
    !/^(?:Questions?|Listening|Reading)\b/i.test(rest)
  ) {
    return null;
  }

  if (currentSection !== null && rest.length > 0) {
    if (idx <= currentSection.index) {
      return null;
    }
    if (activeGroup !== null) {
      for (let j = blockIdx + 1; j < blocks.length; j++) {
        const upcoming = blocks[j];
        if (upcoming.kind === 'paragraph') {
          const upTrim = upcoming.text.trim();
          if (parseGroupHeader(upTrim)) break;
          if (/^(?:PART|SECTION)\s*(?:[1-4]|ONE|TWO|THREE|FOUR)\s*$/i.test(upTrim)) break;
        }
        if (blockContainsQuestionInRange(upcoming, activeGroup.rangeStart, activeGroup.rangeEnd)) {
          return null;
        }
      }
    }
  }

  return {
    index: idx,
    title: `${keyword.toUpperCase()} ${numToken.toUpperCase()}`,
    subtitle: rest || undefined,
  };
}

function countInlineBlanksInBlocks(contentBlocks: ContentBlock[]): Map<number, number> {
  const counts = new Map<number, number>();
  const recordSegments = (segments: InlineSegment[]) => {
    for (const seg of segments) {
      if (seg.kind === 'blank') {
        counts.set(seg.questionNumber, (counts.get(seg.questionNumber) ?? 0) + 1);
      }
    }
  };
  for (const cb of contentBlocks) {
    if (cb.kind === 'paragraph') {
      recordSegments(cb.segments);
    } else if (cb.kind === 'list') {
      for (const item of cb.items) recordSegments(item.segments);
    } else if (cb.kind === 'table') {
      for (const row of cb.rows) {
        for (const cell of row) {
          if (cell.paragraphs && cell.paragraphs.length > 0) {
            for (const pSegs of cell.paragraphs) recordSegments(pSegs);
          } else {
            recordSegments(cell.segments);
          }
        }
      }
    } else if (cb.kind === 'flowchart') {
      for (const step of cb.steps) recordSegments(step.segments);
    }
  }
  return counts;
}

export function analyzeExtractedDocument(
  extracted: ExtractedDocument,
  meta: { documentId?: string; fileHash?: string; filename?: string } = {},
): ParsedTest {
  const strippedNoiseLines: string[] = [];
  const filteredBlocks: DocBlock[] = [];
  const barePageNoiseIndices = findBarePageNoiseIndices(
    extracted.blocks,
    extracted.sourceFormat,
  );

  for (let i = 0; i < extracted.blocks.length; i++) {
    const b = extracted.blocks[i];
    if (
      b.kind === 'paragraph' &&
      (isNoiseParagraph(b) || barePageNoiseIndices.has(i))
    ) {
      if (b.text.trim()) strippedNoiseLines.push(b.text.trim());
      continue;
    }
    filteredBlocks.push(b);
  }

  // Stage B.1 — Split into RawSections (and capture preamble before Section 1)
  const rawPreamble: DocBlock[] = [];
  const rawSections: RawSection[] = [];
  let currentSection: RawSection | null = null;
  let activeGroup: { rangeStart: number; rangeEnd: number } | null = null;

  for (let i = 0; i < filteredBlocks.length; i++) {
    const block = filteredBlocks[i];
    const sectionCand = parseTopLevelSectionCandidate(
      filteredBlocks,
      i,
      currentSection,
      activeGroup,
    );
    if (sectionCand) {
      currentSection = {
        index: sectionCand.index,
        title: sectionCand.title,
        subtitle: sectionCand.subtitle,
        blocks: [],
      };
      rawSections.push(currentSection);
      activeGroup = null;
      continue;
    }
    if (block.kind === 'paragraph' && block.text.length <= 80) {
      const hdr = parseGroupHeader(block.text);
      if (hdr && !isNestedGroupRange(hdr, activeGroup)) {
        activeGroup = hdr;
      }
    }
    if (currentSection) {
      currentSection.blocks.push(block);
    } else {
      rawPreamble.push(block);
    }
  }

  // Extract document title from preamble or filename
  let title = cleanFilenameTitle(meta.filename);
  const preambleBlocks: ContentBlock[] = [];
  for (const b of rawPreamble) {
    if (
      b.kind === 'paragraph' &&
      /\bIELTS\b|\bLISTENING\b|\bREADING\b|\bTEST\s+\d+/i.test(b.text) &&
      b.text.length <= 100
    ) {
      title = b.text.trim();
    }
  }

  // If no explicit PART/SECTION headers were found, synthesize a Section 1 from preamble
  if (rawSections.length === 0) {
    rawSections.push({
      index: 1,
      title: 'SECTION 1',
      blocks: [...rawPreamble],
    });
  } else if (rawPreamble.length > 0) {
    preambleBlocks.push(...buildContentBlocksFromIR(rawPreamble, 1, 40, false).contentBlocks);
  }

  // Stage B.2 — Within each section, split into RawGroups
  const finalSections: TestSection[] = [];
  const usedSectionIndices = new Set<number>();
  const usedSectionIds = new Set<string>();
  let globalGroupCounter = 0;

  for (const rawSec of rawSections) {
    const secPreambleIR: DocBlock[] = [];
    const rawGroups: RawGroup[] = [];
    let currentGroup: RawGroup | null = null;

    for (const block of rawSec.blocks) {
      if (block.kind === 'paragraph' && block.text.length <= 80) {
        const hdr = parseGroupHeader(block.text);
        if (hdr) {
          // Check whether this is an inner sub-header (e.g. `Questions 21 and 22` inside `Questions 21-24`)
          if (isNestedGroupRange(hdr, currentGroup) && currentGroup) {
            currentGroup.blocks.push(block);
            continue;
          }

          currentGroup = {
            headerText: block.text.trim(),
            rangeStart: hdr.rangeStart,
            rangeEnd: hdr.rangeEnd,
            blocks: [],
          };
          rawGroups.push(currentGroup);
          continue;
        }
      }

      if (currentGroup) {
        currentGroup.blocks.push(block);
      } else {
        secPreambleIR.push(block);
      }
    }

    // If a section had content but zero `Questions X-Y` headers, synthesize one group
    if (rawGroups.length === 0 && secPreambleIR.length > 0) {
      const detectedNums = detectAllQuestionNumbersInBlocks(secPreambleIR);
      if (detectedNums.length > 0) {
        rawGroups.push({
          headerText:
            detectedNums.length === 1
              ? `Question ${detectedNums[0]}`
              : `Questions ${detectedNums[0]}–${detectedNums[detectedNums.length - 1]}`,
          rangeStart: detectedNums[0],
          rangeEnd: detectedNums[detectedNums.length - 1],
          blocks: [...secPreambleIR],
        });
        secPreambleIR.length = 0;
      }
    }

    // Extract section subtitle from short bold preamble heading (e.g. "Forensic Linguistics")
    let subtitle = rawSec.subtitle;
    if (!subtitle) {
      const firstHeading = secPreambleIR.find(
        (b): b is DocParagraphBlock =>
          b.kind === 'paragraph' && b.text.trim().length <= 80 && isAllBold(b),
      );
      if (firstHeading) {
        subtitle = firstHeading.text.trim();
      }
    }

    const sectionPreambleBlocks =
      secPreambleIR.length > 0
        ? buildContentBlocksFromIR(secPreambleIR, 1, 40, false).contentBlocks
        : [];

    const analyzedGroups: QuestionGroup[] = rawGroups.map((rg) =>
      analyzeQuestionGroup(rg, globalGroupCounter++),
    );

    let uniqueIndex = rawSec.index;
    while (usedSectionIndices.has(uniqueIndex)) {
      uniqueIndex += 1;
    }
    usedSectionIndices.add(uniqueIndex);

    let uniqueId = `section-${uniqueIndex}`;
    let idSuffix = 2;
    while (usedSectionIds.has(uniqueId)) {
      uniqueId = `section-${uniqueIndex}-${idSuffix++}`;
    }
    usedSectionIds.add(uniqueId);

    finalSections.push({
      id: uniqueId,
      index: uniqueIndex,
      title: rawSec.title,
      subtitle,
      preambleBlocks: sectionPreambleBlocks,
      groups: analyzedGroups,
    });
  }

  // If there was only 1 synthetic section containing groups spanning multiple standard IELTS ranges (1-10, 11-20, 21-30, 31-40),
  // keep it as-is if <= 10 questions or split cleanly into sections when standard 4-part ranges exist.
  let normalizedSections = finalSections;
  if (
    finalSections.length === 1 &&
    rawSections.length === 1 &&
    finalSections[0].groups.length >= 2
  ) {
    const bucketFor = (q: number) => Math.min(4, Math.floor((q - 1) / 10) + 1);
    const buckets = new Map<number, QuestionGroup[]>();
    for (const g of finalSections[0].groups) {
      const b = bucketFor(g.rangeStart);
      const list = buckets.get(b) ?? [];
      list.push(g);
      buckets.set(b, list);
    }
    if (buckets.size >= 2) {
      normalizedSections = Array.from(buckets.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([idx, groups], pos) => ({
          id: `section-${idx}`,
          index: idx,
          title: `SECTION ${idx}`,
          preambleBlocks: pos === 0 ? finalSections[0].preambleBlocks : [],
          groups,
        }));
    }
  }

  // Stage D — Compute Test-Wide Diagnostics
  const expectedSet = new Set<number>();
  const seenCounts = new Map<number, number>();
  const reconciledNumbers: number[] = [];
  const allWarnings = [...extracted.warnings];

  for (const sec of normalizedSections) {
    for (const grp of sec.groups) {
      for (let q = grp.rangeStart; q <= grp.rangeEnd; q++) {
        expectedSet.add(q);
      }
      const groupItemCounts = new Map<number, number>();
      for (const item of grp.questions) {
        for (const num of item.questionNumbers) {
          groupItemCounts.set(num, (groupItemCounts.get(num) ?? 0) + 1);
          if (item.reconciled) {
            reconciledNumbers.push(num);
          }
        }
      }
      const inlineBlankCounts = countInlineBlanksInBlocks(grp.contentBlocks);
      const groupNums = new Set<number>([
        ...groupItemCounts.keys(),
        ...inlineBlankCounts.keys(),
      ]);
      for (const num of groupNums) {
        const count = Math.max(
          groupItemCounts.get(num) ?? 0,
          inlineBlankCounts.get(num) ?? 0,
        );
        seenCounts.set(num, (seenCounts.get(num) ?? 0) + count);
      }
      for (const w of grp.warnings) {
        allWarnings.push(w);
      }
    }
  }

  const expectedQuestionNumbers = Array.from(expectedSet).sort((a, b) => a - b);
  const duplicateQuestionNumbers = Array.from(seenCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([num]) => num)
    .sort((a, b) => a - b);

  const diagnostics: ParseDiagnostics = {
    totalDetectedQuestions: seenCounts.size,
    expectedQuestionNumbers,
    reconciledQuestionNumbers: Array.from(new Set(reconciledNumbers)).sort((a, b) => a - b),
    duplicateQuestionNumbers,
    warnings: allWarnings,
    sourceFormat: extracted.sourceFormat,
    parsedAt: new Date().toISOString(),
  };

  return {
    documentId: meta.documentId ?? 'local-document',
    fileHash: meta.fileHash ?? '',
    title,
    preambleBlocks,
    sections: normalizedSections,
    assets: extracted.assets,
    diagnostics,
    metadata: {
      strippedNoiseLines: strippedNoiseLines.length > 0 ? strippedNoiseLines : undefined,
      filename: meta.filename,
    },
  };
}
