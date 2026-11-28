/**
 * Official IELTS Answer Key Parser.
 * Supports pasted text (`1. đáp án 1 / 2. đáp án 2 / ... / N. Đáp án N`),
 * Markdown bullets/bold, multi-column lines, Q/Câu prefixes, paired/range lines,
 * forecast split multi-select pairs, slash alternatives, optional parentheses expansion,
 * and letter+explanation extraction.
 */

import { normalizeTextRaw } from './irTypes.ts';
import type {
  AnswerKeyEntry,
  OrderIndependentGroup,
  ParsedAnswerKey,
  ParsedTest,
} from './types.ts';

const HEADER_IGNORE_RE =
  /^(?:ANSWER\s*KEY|KEYS?|PART\s*[1-4]|SECTION\s*[1-4]|LISTENING|READING|Questions?\s+\d+\s*[-–—]\s*\d+|TEST\s+\d+|IELTS\b.*|[-=_*]{3,})\s*:?$/i;

const RANGE_LINE_RE =
  /^(?:Questions?|Q\.?|Câu)?\s*(\d{1,2})\s*(?:[-–—]|&|and|,)\s*(\d{1,2})\s*(?:[.):\-–](?!\d)|\s+(?:IN\s+(?:EITHER|ANY)\s+ORDER)\s*:?)\s*(.+)$/i;

const SINGLE_LINE_RE =
  /^(?:Questions?|Q\.?|Câu|#)?\s*[\[(]?(\d{1,2})[\])]?\s*(?:[.):\-–—]|\t+|\s{2,})\s*(.+)$/i;

const BARE_SPACE_LINE_RE = /^(\d{1,2})\s+(.+)$/;

const MULTI_COL_SPLIT_RE =
  /(?:\t| {2,})(?=(?:Questions?\s*|Q\.?\s*|Câu\s*|#)?[\[(]?\d{1,2}[\])]?\s*(?:[-–—&]\s*\d{1,2})?(?:[.):\-–](?!\d)|\t))/gi;

const IN_EITHER_ORDER_RE = /\(\s*in\s+(?:either|any)\s+order\s*\)|\bin\s+(?:either|any)\s+order\b/gi;

function cleanLinePrefix(line: string): string {
  let s = normalizeTextRaw(line).trim();
  // Strip Markdown list bullets (`- `, `* `, `• `)
  s = s.replace(/^[-*•]\s+/, '');
  // Strip Markdown bold/italic wrappers (`**1.**` -> `1.`, `**ans**` -> `ans`)
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
  return s.trim();
}

/**
 * Expand optional parentheses expressions like `(the) canteen`, `ticket(s)`, `(re)build`
 * into all 2^k combinations (capped at k <= 6 -> 64 variants).
 */
export function expandOptionalParentheses(expr: string): string[] {
  const trimmed = expr.trim();
  if (!trimmed.includes('(')) return [trimmed];

  const regex = /\(([^()]+)\)/g;
  const matches = Array.from(trimmed.matchAll(regex));
  if (matches.length === 0) return [trimmed];

  // Guard: cap at 6 optional groups to prevent exponential blowup
  const activeMatches = matches.slice(0, 6);
  const parts: { text: string; optional?: string }[] = [];
  let pos = 0;
  for (const m of activeMatches) {
    if (m.index! > pos) {
      parts.push({ text: trimmed.slice(pos, m.index!) });
    }
    parts.push({ text: '', optional: m[1] });
    pos = m.index! + m[0].length;
  }
  if (pos < trimmed.length) {
    parts.push({ text: trimmed.slice(pos) });
  }

  let combinations: string[] = [''];
  for (const part of parts) {
    if (part.optional !== undefined) {
      const next: string[] = [];
      for (const prefix of combinations) {
        // Include optional text FIRST (e.g. "the canteen", "tickets"), then omitted ("canteen", "ticket")
        next.push(prefix + part.optional);
        next.push(prefix);
      }
      combinations = next;
    } else {
      combinations = combinations.map((prefix) => prefix + part.text);
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of combinations) {
    const cleaned = c.replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
    if (cleaned && !seen.has(cleaned.toLowerCase())) {
      seen.add(cleaned.toLowerCase());
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Split slash / OR alternatives while preserving numeric dates & fractions (`14/05`, `1/2`).
 */
export function splitAnswerAlternatives(rawValue: string): string[] {
  const cleaned = rawValue.replace(IN_EITHER_ORDER_RE, '').trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/\s+\/\s+|\s+OR\s+|(?<!\d)\/(?!\d)/)
    .map((p) => p.trim())
    .filter(Boolean);

  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    for (const v of expandOptionalParentheses(part)) {
      const key = v.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        expanded.push(v);
      }
    }
  }
  return expanded;
}

function getLetterQuestionSet(parsedTest?: ParsedTest): Set<number> {
  const set = new Set<number>();
  if (!parsedTest) return set;
  for (const sec of parsedTest.sections) {
    for (const grp of sec.groups) {
      for (const q of grp.questions) {
        if (
          q.kind === 'mcq_single' ||
          q.kind === 'mcq_multi' ||
          q.kind === 'matching_item' ||
          (q.kind === 'map_label' && q.mode === 'letter_select')
        ) {
          for (const n of q.questionNumbers) set.add(n);
        }
      }
    }
  }
  return set;
}

function parseValueWithOptionalExplanation(
  rawValue: string,
  isLetterQuestion: boolean | undefined,
): { acceptedVariants: string[]; explanation?: string } {
  const trimmed = rawValue.replace(IN_EITHER_ORDER_RE, '').trim();

  // Check single-letter + explanation: `B (the museum)` or `B - the museum` or `B: the museum`
  const letterExplMatch = trimmed.match(/^([A-J])(?:\s*\(([^)]{2,})\)|\s*[-–—:]\s*(.+))$/i);
  if (letterExplMatch) {
    const letter = letterExplMatch[1].toUpperCase();
    const expl = (letterExplMatch[2] ?? letterExplMatch[3] ?? '').trim();
    if (isLetterQuestion ?? /^[A-J]$/.test(letterExplMatch[1])) {
      return {
        acceptedVariants: [letter],
        explanation: expl || undefined,
      };
    }
  }

  return {
    acceptedVariants: splitAnswerAlternatives(trimmed).map((variant) => {
      const isOptionLetter = /^[A-J]$/i.test(variant);
      return isLetterQuestion || (isLetterQuestion === undefined && isOptionLetter)
        ? variant.toUpperCase()
        : variant.toLowerCase();
    }),
  };
}

export function parseAnswerKey(input: string, parsedTest?: ParsedTest): ParsedAnswerKey {
  const entries: Record<number, AnswerKeyEntry> = {};
  const rangeGroups = new Map<string, OrderIndependentGroup>();
  const parseWarnings: string[] = [];
  const unparsedLines: { lineNumber: number; text: string }[] = [];

  const letterQuestions = getLetterQuestionSet(parsedTest);
  const isLetterQuestion = (n: number) => parsedTest ? letterQuestions.has(n) : undefined;
  const lines = normalizeTextRaw(input).split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineNumber = lineIdx + 1;
    const cleaned = cleanLinePrefix(lines[lineIdx]);
    if (!cleaned || HEADER_IGNORE_RE.test(cleaned)) continue;

    // Split horizontal multi-column answer key rows (`1. ans   11. ans   21. ans`)
    const segments = cleaned
      .split(MULTI_COL_SPLIT_RE)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const seg of segments) {
      if (!seg || HEADER_IGNORE_RE.test(seg)) continue;

      // 1. Paired / Range line (`25-26. B, D (in either order)`, `27 & 28: A / E`)
      const rangeMatch = seg.match(RANGE_LINE_RE);
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const end = Number(rangeMatch[2]);
        const rawVal = rangeMatch[3].trim();
        if (start >= 1 && end > start && end <= 60 && end - start <= 5) {
          const cleanedVal = rawVal.replace(IN_EITHER_ORDER_RE, '').trim();
          const tokens = cleanedVal
            .split(/\s*[,;]\s*|\s+\/\s+|(?<=[A-J])\/(?=[A-J])|\s+and\s+/i)
            .map((t) => t.trim())
            .filter(Boolean);

          const expectedLen = end - start + 1;
          const qNums: number[] = [];
          for (let q = start; q <= end; q++) qNums.push(q);

          if (tokens.length !== expectedLen) {
            parseWarnings.push(
              `Line ${lineNumber}: Range ${start}-${end} expects ${expectedLen} values, found ${tokens.length} ("${rawVal}")`,
            );
            continue;
          }

          // A range assigns consecutive slots. Explicit "any order" and detected
          // multi-select questions opt into unordered grading.
          const groupId = !parsedTest || seg.match(IN_EITHER_ORDER_RE)
            ? `group-${start}-${end}`
            : undefined;
          const parsedValues = qNums.map((n, i) =>
            parseValueWithOptionalExplanation(tokens[i], isLetterQuestion(n)),
          );
          if (groupId && parsedValues.every((value) => value.acceptedVariants.length > 0)) {
            rangeGroups.set(groupId, {
              id: groupId,
              questionNumbers: qNums,
              acceptedPool: parsedValues.map((value) => value.acceptedVariants),
            });
          }

          for (let k = 0; k < qNums.length; k++) {
            const qNum = qNums[k];
            entries[qNum] = {
              questionNumber: qNum,
              rawText: tokens[k],
              ...parsedValues[k],
              groupId,
            };
          }
          continue;
        }
      }

      // 2. Single-question line (`1. ans`, `1) ans`, `1: ans`, `Q5. B (the museum)`, `Câu 6: ...`)
      const singleMatch = seg.match(SINGLE_LINE_RE);
      if (singleMatch) {
        const qNum = Number(singleMatch[1]);
        const rawVal = singleMatch[2].trim();
        if (qNum >= 1 && qNum <= 60 && rawVal) {
          const { acceptedVariants, explanation } = parseValueWithOptionalExplanation(
            rawVal,
            isLetterQuestion(qNum),
          );
          if (entries[qNum]) {
            parseWarnings.push(`Line ${lineNumber}: Duplicate answer key entry for Q${qNum} (overwritten)`);
          }
          entries[qNum] = {
            questionNumber: qNum,
            rawText: rawVal,
            acceptedVariants,
            explanation,
          };
          continue;
        }
      }

      // 3. Lower-priority bare space fallback (`1 library`, when 1 <= n <= 40)
      const bareMatch = seg.match(BARE_SPACE_LINE_RE);
      if (bareMatch) {
        const qNum = Number(bareMatch[1]);
        const rawVal = bareMatch[2].trim();
        if (qNum >= 1 && qNum <= 40 && rawVal) {
          const { acceptedVariants, explanation } = parseValueWithOptionalExplanation(
            rawVal,
            isLetterQuestion(qNum),
          );
          entries[qNum] = {
            questionNumber: qNum,
            rawText: rawVal,
            acceptedVariants,
            explanation,
          };
          continue;
        }
      }

      unparsedLines.push({ lineNumber, text: seg });
    }
  }

  // An overwritten slot invalidates the old pool.
  const unorderedGroups = [...rangeGroups.values()].filter((group) =>
    group.questionNumbers.every((n) => entries[n]?.groupId === group.id),
  );
  const validGroupIds = new Set(unorderedGroups.map((group) => group.id));
  for (const entry of Object.values(entries)) {
    if (entry.groupId && !validGroupIds.has(entry.groupId)) delete entry.groupId;
  }

  // Post-pass: Reconcile forecast split multi-select pairs (e.g. `25. B/D` + `26. B/D`, or `25. B` + `26. D`)
  // whenever `parsedTest` identifies a multi-select question group!
  if (parsedTest) {
    const alreadyGrouped = new Set<number>(
      unorderedGroups.flatMap((g) => g.questionNumbers),
    );

    for (const sec of parsedTest.sections) {
      for (const grp of sec.groups) {
        for (const q of grp.questions) {
          if (q.kind !== 'mcq_multi' || q.questionNumbers.length < 2) continue;
          if (q.questionNumbers.some((n) => alreadyGrouped.has(n))) continue;

          const presentEntries = q.questionNumbers
            .map((n) => entries[n])
            .filter((e): e is AnswerKeyEntry => Boolean(e));
          if (presentEntries.length !== q.questionNumbers.length) continue;

          // Collect unique canonical option letters across all slots in this multi-select pair
          const uniqueLetters: string[] = [];
          const seenUpper = new Set<string>();
          for (const e of presentEntries) {
            for (const v of e.acceptedVariants) {
              const upper = v.trim().toUpperCase();
              if (upper && !seenUpper.has(upper)) {
                seenUpper.add(upper);
                uniqueLetters.push(upper);
              }
            }
          }

          if (uniqueLetters.length === q.questionNumbers.length) {
            const groupId = `group-${q.questionNumbers[0]}-${q.questionNumbers[q.questionNumbers.length - 1]}`;
            unorderedGroups.push({
              id: groupId,
              questionNumbers: [...q.questionNumbers],
              acceptedPool: uniqueLetters.map((l) => [l]),
            });
            for (const n of q.questionNumbers) {
              entries[n] = {
                ...entries[n],
                groupId,
              };
            }
          }
        }
      }
    }
  }

  return {
    rawInput: input,
    entries,
    unorderedGroups,
    parseWarnings,
    unparsedLines,
  };
}
