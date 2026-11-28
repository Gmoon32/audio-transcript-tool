import React, { useMemo } from 'react';
import {
  checkWordLimit,
  getQuestionTypeMeta,
  type ContentBlock,
  type MediaAsset,
  type OptionItem,
  type ParsedAnswerKey,
  type QuestionGradeResult,
  type QuestionGroup,
  type QuestionItem,
  type TestGradingResult,
  type UserAnswerMap,
  type WordLimitRule,
} from '../../parser';
import { InlineContentRenderer } from './InlineContentRenderer';
import {
  collectInlineBlankNumbers,
  getFeedbackHintMeta,
  type ReviewFilterMode,
} from './storage';

interface QuestionGroupCardProps {
  group: QuestionGroup;
  assets: Record<string, MediaAsset>;
  userAnswers: UserAnswerMap;
  gradingResult: TestGradingResult | null;
  answerKey: ParsedAnswerKey | null;
  filterMode: ReviewFilterMode;
  showCorrectAnswers: boolean;
  activeQuestionNumber: number | null;
  onAnswerChange: (questionNumber: number, value: string) => void;
  onMultiAnswerChange: (updates: Record<number, string>) => void;
  onQuestionFocus: (questionNumber: number) => void;
  onOpenImage: (asset: MediaAsset, caption?: string) => void;
}

function matchesFilter(
  questionNumbers: number[],
  gradingResult: TestGradingResult | null,
  filterMode: ReviewFilterMode,
): boolean {
  if (!gradingResult || filterMode === 'all') return true;
  return questionNumbers.some((qNum) => {
    const res = gradingResult.resultsByQuestion[qNum];
    if (!res) return false;
    if (filterMode === 'wrong') return res.status === 'incorrect';
    if (filterMode === 'unanswered') return res.status === 'unanswered';
    if (filterMode === 'correct') return res.status === 'correct';
    return true;
  });
}

function formatNumberWord(count: number): string {
  const words: Record<number, string> = {
    2: 'TWO',
    3: 'THREE',
    4: 'FOUR',
  };
  return words[count] ?? String(count);
}

function extractParagraphPlainText(block: ContentBlock): string {
  if (block.kind !== 'paragraph') return '';
  return block.segments
    .map((s) => (s.kind === 'text' ? s.text : ''))
    .join('')
    .trim();
}

const COMPLETION_GROUP_TYPES = new Set<QuestionGroup['type']>([
  'form_note_completion',
  'table_completion',
  'flowchart_completion',
  'sentence_summary_completion',
]);

export const QuestionGroupCard: React.FC<QuestionGroupCardProps> = ({
  group,
  assets,
  userAnswers,
  gradingResult,
  answerKey,
  filterMode,
  showCorrectAnswers,
  activeQuestionNumber,
  onAnswerChange,
  onMultiAnswerChange,
  onQuestionFocus,
  onOpenImage,
}) => {
  const typeMeta = getQuestionTypeMeta(group.type);
  const inlineBlankNumbers = useMemo(
    () => collectInlineBlankNumbers(group.contentBlocks),
    [group.contentBlocks],
  );

  // Collect all question numbers in this group for group-level filtering
  const allGroupQuestionNumbers = useMemo(() => {
    const nums = new Set<number>();
    for (const q of group.questions) {
      for (const n of q.questionNumbers) nums.add(n);
    }
    for (const n of inlineBlankNumbers) nums.add(n);
    return Array.from(nums).sort((a, b) => a - b);
  }, [group.questions, inlineBlankNumbers]);

  const isCompletionGroup = COMPLETION_GROUP_TYPES.has(group.type);
  const hasOptionBoxInBlocks = group.contentBlocks.some((b) => b.kind === 'option_box');
  const sharedOptions = group.sharedOptions ?? [];
  const hasDescriptiveSharedOptions = sharedOptions.some((opt) => opt.text.trim().length > 0);

  // For structured non-completion groups (MCQ, Matching, Map, Short Answer, TFNG),
  // render context blocks (images, headings, tables, option_box, captions/examples)
  // while avoiding duplicating raw prompt lines already rendered inside interactive question cards.
  const structuredContextBlocks = useMemo(() => {
    if (isCompletionGroup || group.type === 'unknown_fallback') {
      return group.contentBlocks;
    }

    const promptNorms = new Set<string>();
    const structuredQNums = new Set<number>();
    for (const q of group.questions) {
      for (const n of q.questionNumbers) structuredQNums.add(n);
      if ('promptText' in q && q.promptText) {
        promptNorms.add(q.promptText.trim().toLowerCase());
      }
    }

    return group.contentBlocks.filter((block) => {
      if (
        block.kind === 'image' ||
        block.kind === 'heading' ||
        block.kind === 'table' ||
        block.kind === 'option_box' ||
        block.kind === 'flowchart'
      ) {
        return true;
      }
      if (block.kind === 'paragraph') {
        if (block.isExample || block.boxed) return true;
        // Avoid duplicating inline blanks already rendered by structured question cards
        const hasStructuredBlank = block.segments.some(
          (s) => s.kind === 'blank' && structuredQNums.has(s.questionNumber),
        );
        if (hasStructuredBlank) return false;

        const txt = extractParagraphPlainText(block);
        if (!txt) return false;
        const lower = txt.toLowerCase();
        // Skip bare "Options:" label when sharedOptions box already displays it
        if (
          sharedOptions.length > 0 &&
          !hasOptionBoxInBlocks &&
          /^options?\s*:?$/i.test(txt)
        ) {
          return false;
        }
        // Skip paragraphs that merely duplicate a structured question prompt
        if (promptNorms.has(lower)) return false;
        return true;
      }
      // For lists inside MCQ/Map/Matching, keep only example items or blanks not in structured questions
      if (block.kind === 'list') {
        return block.items.some(
          (item) =>
            item.isExample ||
            item.segments.some(
              (s) => s.kind === 'blank' && !structuredQNums.has(s.questionNumber),
            ),
        );
      }
      return true;
    });
  }, [
    group.contentBlocks,
    group.questions,
    group.type,
    hasOptionBoxInBlocks,
    isCompletionGroup,
    sharedOptions.length,
  ]);

  // Questions to render as explicit cards/rows below contentBlocks:
  // - For completion groups: only questions whose blanks were NOT rendered inline in contentBlocks (e.g. reconciled/fallback)
  // - For all other groups: all questions in group.questions (filtered by filterMode)
  const explicitQuestions = useMemo(() => {
    return group.questions.filter((q) => {
      if (isCompletionGroup) {
        const allRenderedInline =
          q.questionNumbers.length > 0 &&
          q.questionNumbers.every((n) => inlineBlankNumbers.has(n));
        if (allRenderedInline) return false;
      }
      return matchesFilter(q.questionNumbers, gradingResult, filterMode);
    });
  }, [group.questions, isCompletionGroup, inlineBlankNumbers, gradingResult, filterMode]);

  // Hide entire group if filtered and nothing matches (kept AFTER all hooks!)
  if (!matchesFilter(allGroupQuestionNumbers, gradingResult, filterMode)) {
    return null;
  }

  const useWordBankInInlineBlanks =
    group.type === 'sentence_summary_completion' && sharedOptions.length > 0;

  const renderStandaloneTextQuestion = (
    qNum: number,
    promptText: string | undefined,
    wordLimit: WordLimitRule | undefined,
    prefixHint?: string,
    suffixHint?: string,
    reconciledNote?: string,
  ) => {
    const value = userAnswers[qNum] ?? '';
    const grade = gradingResult?.resultsByQuestion[qNum];
    const hintMeta = grade ? getFeedbackHintMeta(grade.hint) : null;
    const limitCheck =
      !grade && wordLimit && value.trim().length > 0 ? checkWordLimit(value.trim(), wordLimit) : null;
    const isCorrect = grade?.status === 'correct';
    const isWrong = grade?.status === 'incorrect' || grade?.status === 'unanswered';
    const isActive = activeQuestionNumber === qNum;

    return (
      <div
        key={`q-${qNum}`}
        id={`question-anchor-${qNum}`}
        className={`rounded-lg border p-3 transition-colors ${
          isCorrect
            ? 'border-emerald-300 bg-emerald-50/40'
            : isWrong
              ? 'border-rose-300 bg-rose-50/40'
              : isActive
                ? 'border-amber-400 bg-amber-50/20 ring-1 ring-amber-400/40'
                : 'border-studio-line bg-studio-paper'
        }`}
      >
        <div className="flex items-start gap-2.5">
          <span
            className={`mt-0.5 inline-flex h-6 min-w-[26px] items-center justify-center rounded-md px-1.5 font-mono text-xs font-bold shrink-0 ${
              isCorrect
                ? 'bg-emerald-600 text-white'
                : isWrong
                  ? 'bg-rose-600 text-white'
                  : 'bg-studio-accent text-white'
            }`}
          >
            {qNum}
          </span>

          <div className="min-w-0 flex-1 space-y-2">
            {promptText && (
              <p className="text-[13.5px] font-medium text-studio-ink leading-snug">
                {promptText}
              </p>
            )}
            {reconciledNote && (
              <p className="text-[11px] text-studio-muted italic">{reconciledNote}</p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-1 min-w-[160px] items-center rounded-md border border-studio-edge bg-studio-paper px-2.5 py-1.5 focus-within:border-studio-accent focus-within:ring-2 focus-within:ring-studio-accent/20">
                {prefixHint && (
                  <span className="mr-1 text-xs font-semibold text-studio-muted">{prefixHint}</span>
                )}
                <input
                  type="text"
                  aria-label={`Question ${qNum}`}
                  data-question-input={qNum}
                  value={value}
                  onFocus={() => onQuestionFocus(qNum)}
                  onChange={(e) => onAnswerChange(qNum, e.target.value)}
                  placeholder="Type your answer..."
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full bg-transparent text-[13px] font-medium text-studio-ink placeholder:text-studio-muted focus:outline-none"
                />
                {suffixHint && (
                  <span className="ml-1 text-xs font-semibold text-studio-muted">{suffixHint}</span>
                )}
              </div>

              {limitCheck && !limitCheck.valid && (
                <span className="rounded border border-amber-300 bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                  {limitCheck.message || `${limitCheck.wordCount} words`}
                </span>
              )}

              {hintMeta && (
                <span
                  className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${hintMeta.classes}`}
                  title={hintMeta.tooltip}
                >
                  {hintMeta.label}
                </span>
              )}
            </div>

            {isWrong && showCorrectAnswers && grade?.expectedDisplay && (
              <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-800">
                <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-emerald-700">
                  Answer
                </span>
                <span>{grade.expectedDisplay}</span>
                {answerKey?.entries[qNum]?.explanation && (
                  <span className="font-normal text-studio-muted italic">
                    ({answerKey.entries[qNum].explanation})
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderLetterSelectRow = (
    qNum: number,
    promptText: string,
    options: OptionItem[],
  ) => {
    const value = (userAnswers[qNum] ?? '').trim().toUpperCase();
    const grade = gradingResult?.resultsByQuestion[qNum];
    const isCorrect = grade?.status === 'correct';
    const isWrong = grade?.status === 'incorrect' || grade?.status === 'unanswered';
    const isActive = activeQuestionNumber === qNum;
    const expectedKey = answerKey?.entries[qNum]?.acceptedVariants?.[0]?.trim().toUpperCase();
    const selectedOptionObj = options.find((o) => o.label.toUpperCase() === value);

    if (options.length === 0) {
      return renderStandaloneTextQuestion(qNum, promptText || `Question ${qNum}`, group.wordLimit);
    }

    return (
      <div
        key={`q-${qNum}`}
        id={`question-anchor-${qNum}`}
        className={`rounded-lg border p-3 transition-colors ${
          isCorrect
            ? 'border-emerald-300 bg-emerald-50/40'
            : isWrong
              ? 'border-rose-300 bg-rose-50/40'
              : isActive
                ? 'border-amber-400 bg-amber-50/20 ring-1 ring-amber-400/40'
                : 'border-studio-line bg-studio-paper'
        }`}
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <span
                className={`mt-0.5 inline-flex h-6 min-w-[26px] items-center justify-center rounded-md px-1.5 font-mono text-xs font-bold shrink-0 ${
                  isCorrect
                    ? 'bg-emerald-600 text-white'
                    : isWrong
                      ? 'bg-rose-600 text-white'
                      : 'bg-studio-accent text-white'
                }`}
              >
                {qNum}
              </span>
              <div className="min-w-0">
                <p className="text-[13.5px] font-medium text-studio-ink leading-snug">
                  {promptText || `Item ${qNum}`}
                </p>
                {selectedOptionObj?.text && (
                  <p className="mt-0.5 text-xs text-studio-muted">
                    Selected: <span className="font-semibold text-studio-secondary">{selectedOptionObj.label}</span> — {selectedOptionObj.text}
                  </p>
                )}
              </div>
            </div>

            {/* Compact Select Dropdown (especially handy when options have text labels) */}
            {hasDescriptiveSharedOptions && (
              <select
                aria-label={`Select answer for Question ${qNum}`}
                data-question-input={qNum}
                value={value}
                onFocus={() => onQuestionFocus(qNum)}
                onChange={(e) => onAnswerChange(qNum, e.target.value)}
                className="max-w-[190px] rounded-md border border-studio-edge bg-studio-paper px-2 py-1 text-xs font-semibold text-studio-ink focus:border-studio-accent focus:outline-none shrink-0"
              >
                <option value="">Choose...</option>
                {options.map((opt) => (
                  <option key={opt.label} value={opt.label}>
                    {opt.text ? `${opt.label} — ${opt.text}` : opt.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Clickable Letter Pills (strictly derived from parsed options) */}
          {options.length <= 12 && (
            <div className="flex flex-wrap items-center gap-1.5 pl-8">
              {options.map((opt, idx) => {
                const labelUpper = opt.label.toUpperCase();
                const isSelected = value === labelUpper;
                const isExpected =
                  Boolean(grade && showCorrectAnswers && expectedKey && expectedKey === labelUpper);

                let btnClasses =
                  'border-studio-line bg-studio-subtle text-studio-secondary hover:border-studio-edge hover:bg-studio-canvas';

                if (grade) {
                  if (isSelected && isCorrect) {
                    btnClasses = 'border-emerald-600 bg-emerald-600 text-white shadow-xs';
                  } else if (isSelected && isWrong) {
                    btnClasses = 'border-rose-600 bg-rose-600 text-white shadow-xs';
                  } else if (isExpected) {
                    btnClasses =
                      'border-emerald-500 bg-emerald-50 text-emerald-800 ring-1 ring-emerald-400';
                  }
                } else if (isSelected) {
                  btnClasses = 'border-studio-accent bg-studio-accent text-white shadow-xs';
                }

                return (
                  <button
                    key={opt.label}
                    type="button"
                    data-question-input={!hasDescriptiveSharedOptions && idx === 0 ? qNum : undefined}
                    onFocus={() => onQuestionFocus(qNum)}
                    onClick={() => onAnswerChange(qNum, isSelected ? '' : opt.label)}
                    title={opt.text ? `${opt.label}: ${opt.text}` : `Option ${opt.label}`}
                    className={`h-7 min-w-[30px] rounded-md border px-2 font-mono text-xs font-bold transition-all ${btnClasses}`}
                  >
                    {opt.label}
                  </button>
                );
              })}

              {isWrong && showCorrectAnswers && grade?.expectedDisplay && (
                <span className="ml-1 inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800">
                  <span>→ {grade.expectedDisplay}</span>
                  {answerKey?.entries[qNum]?.explanation && (
                    <span className="font-normal text-emerald-700">
                      ({answerKey.entries[qNum].explanation})
                    </span>
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderMcqSingle = (q: Extract<QuestionItem, { kind: 'mcq_single' }>) => {
    const qNum = q.questionNumber;
    const value = (userAnswers[qNum] ?? '').trim().toUpperCase();
    const grade = gradingResult?.resultsByQuestion[qNum];
    const isCorrect = grade?.status === 'correct';
    const isWrong = grade?.status === 'incorrect' || grade?.status === 'unanswered';
    const isActive = activeQuestionNumber === qNum;
    const expectedLetters = new Set(
      (answerKey?.entries[qNum]?.acceptedVariants ?? []).map((v) => v.trim().toUpperCase()),
    );

    return (
      <div
        key={q.id}
        id={`question-anchor-${qNum}`}
        className={`rounded-lg border p-3.5 transition-colors ${
          isCorrect
            ? 'border-emerald-300 bg-emerald-50/35'
            : isWrong
              ? 'border-rose-300 bg-rose-50/35'
              : isActive
                ? 'border-amber-400 bg-amber-50/15 ring-1 ring-amber-400/40'
                : 'border-studio-line bg-studio-paper'
        }`}
      >
        <div className="flex items-start gap-2.5">
          <span
            className={`mt-0.5 inline-flex h-6 min-w-[26px] items-center justify-center rounded-md px-1.5 font-mono text-xs font-bold shrink-0 ${
              isCorrect
                ? 'bg-emerald-600 text-white'
                : isWrong
                  ? 'bg-rose-600 text-white'
                  : 'bg-studio-accent text-white'
            }`}
          >
            {qNum}
          </span>
          <p className="text-[13.5px] font-semibold text-studio-ink leading-snug">
            {q.promptText}
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label={`Question ${qNum}`}
          className="mt-2.5 space-y-1.5 pl-8"
        >
          {q.options.map((opt, idx) => {
            const labelUpper = opt.label.toUpperCase();
            const isSelected = value === labelUpper;
            const isExpected = Boolean(grade && showCorrectAnswers && expectedLetters.has(labelUpper));

            let cardClasses =
              'border-studio-line bg-studio-subtle/60 hover:border-studio-edge hover:bg-studio-canvas/70 text-studio-ink';
            let badgeClasses = 'bg-studio-paper border border-studio-edge text-studio-secondary';

            if (grade) {
              if (isSelected && isCorrect) {
                cardClasses = 'border-emerald-400 bg-emerald-50 text-emerald-950 font-medium';
                badgeClasses = 'bg-emerald-600 border border-emerald-600 text-white';
              } else if (isSelected && isWrong) {
                cardClasses = 'border-rose-400 bg-rose-50 text-rose-950 font-medium';
                badgeClasses = 'bg-rose-600 border border-rose-600 text-white';
              } else if (isExpected) {
                cardClasses = 'border-emerald-400 border-dashed bg-emerald-50/60 text-emerald-950';
                badgeClasses = 'bg-emerald-100 border border-emerald-400 text-emerald-800';
              }
            } else if (isSelected) {
              cardClasses = 'border-studio-accent-border bg-studio-accent-soft text-studio-ink font-medium shadow-2xs';
              badgeClasses = 'bg-studio-accent border border-studio-accent text-white';
            }

            return (
              <button
                key={opt.label}
                type="button"
                role="radio"
                aria-checked={isSelected}
                data-question-input={idx === 0 ? qNum : undefined}
                onFocus={() => onQuestionFocus(qNum)}
                onClick={() => onAnswerChange(qNum, isSelected ? '' : opt.label)}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-all ${cardClasses}`}
              >
                <span
                  className={`mt-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px] font-bold shrink-0 ${badgeClasses}`}
                >
                  {opt.label}
                </span>
                <span className="flex-1 leading-snug">{opt.text}</span>
                {grade && isSelected && isCorrect && (
                  <span className="text-xs font-bold text-emerald-700 shrink-0">✓</span>
                )}
                {grade && isSelected && isWrong && (
                  <span className="text-xs font-bold text-rose-600 shrink-0">✕</span>
                )}
                {grade && !isSelected && isExpected && (
                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 shrink-0">
                    Correct
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {isWrong && showCorrectAnswers && grade?.expectedDisplay && (
          <div className="mt-2 pl-8 text-xs text-emerald-800 font-semibold">
            Expected: {grade.expectedDisplay}
            {answerKey?.entries[qNum]?.explanation && (
              <span className="ml-1 font-normal text-studio-muted italic">
                ({answerKey.entries[qNum].explanation})
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderMcqMulti = (q: Extract<QuestionItem, { kind: 'mcq_multi' }>) => {
    const qNums = q.questionNumbers;
    const rangeLabel =
      qNums.length > 1 ? `Q${qNums[0]}–${qNums[qNums.length - 1]}` : `Q${qNums[0] ?? ''}`;

    const selectedLetters = Array.from(
      new Set(
        qNums
          .map((n) => (userAnswers[n] ?? '').trim().toUpperCase())
          .filter(Boolean),
      ),
    );
    const atLimit = selectedLetters.length >= q.selectCount;

    const slotGrades = qNums
      .map((n) => gradingResult?.resultsByQuestion[n])
      .filter((g): g is QuestionGradeResult => Boolean(g));
    const isGraded = slotGrades.length > 0;
    const allCorrect = isGraded && slotGrades.every((g) => g.status === 'correct');
    const anyWrong =
      isGraded && slotGrades.some((g) => g.status === 'incorrect' || g.status === 'unanswered');

    // Derive expected letters set for option-level highlighting
    const expectedLetterSet = new Set<string>();
    const matchingUnorderedGroup = answerKey?.unorderedGroups.find((ug) =>
      ug.questionNumbers.some((n) => qNums.includes(n)),
    );
    if (matchingUnorderedGroup) {
      for (const variants of matchingUnorderedGroup.acceptedPool) {
        for (const v of variants) {
          const clean = v.trim().toUpperCase();
          if (clean) expectedLetterSet.add(clean);
        }
      }
    } else {
      for (const n of qNums) {
        const entry = answerKey?.entries[n];
        if (entry) {
          for (const v of entry.acceptedVariants) {
            const clean = v.trim().toUpperCase();
            if (clean) expectedLetterSet.add(clean);
          }
        }
      }
    }

    const handleToggleOption = (label: string) => {
      const upper = label.toUpperCase();
      let next: string[];
      if (selectedLetters.includes(upper)) {
        next = selectedLetters.filter((l) => l !== upper);
      } else {
        if (selectedLetters.length >= q.selectCount) {
          return;
        }
        next = [...selectedLetters, upper].sort();
      }
      const updates: Record<number, string> = {};
      qNums.forEach((n, idx) => {
        updates[n] = next[idx] ?? '';
      });
      onMultiAnswerChange(updates);
    };

    const isActive =
      activeQuestionNumber !== null && qNums.includes(activeQuestionNumber);

    return (
      <div
        key={q.id}
        id={`question-anchor-${qNums[0]}`}
        className={`rounded-lg border p-3.5 transition-colors ${
          allCorrect
            ? 'border-emerald-300 bg-emerald-50/35'
            : anyWrong
              ? 'border-rose-300 bg-rose-50/35'
              : isActive
                ? 'border-amber-400 bg-amber-50/15 ring-1 ring-amber-400/40'
                : 'border-studio-line bg-studio-paper'
        }`}
      >
        {/* Hidden anchor hooks for secondary question numbers (e.g. Q26 in Q25-26) */}
        {qNums.slice(1).map((n) => (
          <span key={n} id={`question-anchor-${n}`} className="sr-only" />
        ))}

        {/* Header Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md bg-studio-accent px-2 py-0.5 font-mono text-xs font-bold text-white">
              {rangeLabel}
            </span>
            <span className="rounded-full border border-purple-200 bg-purple-50 px-2 py-0.5 text-[11px] font-bold text-purple-800">
              Choose {formatNumberWord(q.selectCount)}
            </span>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                selectedLetters.length === q.selectCount
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : selectedLetters.length > 0
                    ? 'bg-amber-50 text-amber-800 border border-amber-200'
                    : 'bg-studio-canvas text-studio-muted'
              }`}
            >
              {selectedLetters.length}/{q.selectCount} selected
            </span>
          </div>

          {/* Per-slot grading chips */}
          {isGraded && (
            <div className="flex items-center gap-1">
              {qNums.map((n) => {
                const g = gradingResult?.resultsByQuestion[n];
                if (!g) return null;
                const ok = g.status === 'correct';
                return (
                  <span
                    key={n}
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                      ok
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                        : 'bg-rose-100 text-rose-800 border border-rose-300'
                    }`}
                  >
                    Q{n} {ok ? '✓' : '✕'}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {/* Prompt */}
        <p className="text-[13.5px] font-semibold text-studio-ink leading-snug">
          {q.promptText}
        </p>

        {/* Checkbox Option Cards */}
        <div
          role="group"
          aria-label={`Questions ${rangeLabel}`}
          className="mt-2.5 space-y-1.5"
        >
          {q.options.map((opt, idx) => {
            const upper = opt.label.toUpperCase();
            const isSelected = selectedLetters.includes(upper);
            const isExpected = isGraded && expectedLetterSet.has(upper);
            const disabledByLimit = !isSelected && atLimit;

            let cardClasses =
              'border-studio-line bg-studio-subtle/60 hover:border-studio-edge hover:bg-studio-canvas/70 text-studio-ink';
            let boxClasses = 'border-studio-edge bg-studio-paper text-studio-secondary';

            if (isGraded) {
              if (isSelected && isExpected) {
                cardClasses = 'border-emerald-400 bg-emerald-50 text-emerald-950 font-medium';
                boxClasses = 'border-emerald-600 bg-emerald-600 text-white';
              } else if (isSelected && !isExpected) {
                cardClasses = 'border-rose-400 bg-rose-50 text-rose-950 font-medium';
                boxClasses = 'border-rose-600 bg-rose-600 text-white';
              } else if (!isSelected && isExpected && showCorrectAnswers) {
                cardClasses = 'border-emerald-400 border-dashed bg-emerald-50/60 text-emerald-950';
                boxClasses = 'border-emerald-400 bg-emerald-100 text-emerald-800';
              }
            } else if (isSelected) {
              cardClasses = 'border-studio-accent-border bg-studio-accent-soft text-studio-ink font-medium shadow-2xs';
              boxClasses = 'border-studio-accent bg-studio-accent text-white';
            } else if (disabledByLimit) {
              cardClasses = 'border-studio-line/70 bg-studio-subtle/30 text-studio-muted cursor-not-allowed';
              boxClasses = 'border-studio-line bg-studio-canvas text-studio-muted';
            }

            return (
              <button
                key={opt.label}
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                aria-disabled={disabledByLimit}
                data-question-input={idx === 0 ? qNums[0] : undefined}
                onFocus={() => onQuestionFocus(qNums[0])}
                onClick={() => handleToggleOption(opt.label)}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-all ${cardClasses}`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex h-5 w-5 items-center justify-center rounded border font-mono text-[11px] font-bold shrink-0 ${boxClasses}`}
                >
                  {isSelected ? '✓' : ''}
                </span>
                <span className="flex-1 leading-snug">
                  <span className="mr-1.5 font-mono text-xs font-bold text-studio-muted">
                    {opt.label}.{' '}
                  </span>
                  {opt.text}
                </span>
                {isGraded && isSelected && isExpected && (
                  <span className="text-xs font-bold text-emerald-700 shrink-0">✓</span>
                )}
                {isGraded && isSelected && !isExpected && (
                  <span className="text-xs font-bold text-rose-600 shrink-0">✕</span>
                )}
                {isGraded && !isSelected && isExpected && showCorrectAnswers && (
                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 shrink-0">
                    Correct
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {!isGraded && atLimit && (
          <p className="mt-1.5 text-[11px] text-studio-muted">
            Selected {q.selectCount} answers. Uncheck an option first to change your selection.
          </p>
        )}

        {anyWrong && showCorrectAnswers && expectedLetterSet.size > 0 && (
          <div className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-emerald-800">
            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-emerald-700">
              Expected (any order)
            </span>
            <span className="font-mono">{Array.from(expectedLetterSet).sort().join(', ')}</span>
          </div>
        )}
      </div>
    );
  };

  const renderTfng = (q: Extract<QuestionItem, { kind: 'tfng' }>) => {
    const qNum = q.questionNumber;
    const value = (userAnswers[qNum] ?? '').trim().toUpperCase();
    const grade = gradingResult?.resultsByQuestion[qNum];
    const isCorrect = grade?.status === 'correct';
    const isWrong = grade?.status === 'incorrect' || grade?.status === 'unanswered';
    const isActive = activeQuestionNumber === qNum;
    const choices =
      q.variant === 'yes_no_ng'
        ? ['YES', 'NO', 'NOT GIVEN']
        : ['TRUE', 'FALSE', 'NOT GIVEN'];
    const expectedUpper = grade?.expectedDisplay?.trim().toUpperCase();

    return (
      <div
        key={q.id}
        id={`question-anchor-${qNum}`}
        className={`rounded-lg border p-3.5 transition-colors ${
          isCorrect
            ? 'border-emerald-300 bg-emerald-50/40'
            : isWrong
              ? 'border-rose-300 bg-rose-50/40'
              : isActive
                ? 'border-amber-400 bg-amber-50/20 ring-1 ring-amber-400/40'
                : 'border-studio-line bg-studio-paper'
        }`}
      >
        <div className="flex items-start gap-2.5">
          <span
            className={`mt-0.5 inline-flex h-6 min-w-[26px] items-center justify-center rounded-md px-1.5 font-mono text-xs font-bold shrink-0 ${
              isCorrect
                ? 'bg-emerald-600 text-white'
                : isWrong
                  ? 'bg-rose-600 text-white'
                  : 'bg-studio-accent text-white'
            }`}
          >
            {qNum}
          </span>
          <p className="text-[13.5px] font-medium text-studio-ink leading-snug">{q.promptText}</p>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 pl-8">
          {choices.map((choice, idx) => {
            const isSelected = value === choice;
            const isExpected = Boolean(grade && showCorrectAnswers && expectedUpper === choice);

            let btnClasses =
              'border-studio-line bg-studio-subtle text-studio-secondary hover:border-studio-edge hover:bg-studio-canvas';
            if (grade) {
              if (isSelected && isCorrect) {
                btnClasses = 'border-emerald-600 bg-emerald-600 text-white';
              } else if (isSelected && isWrong) {
                btnClasses = 'border-rose-600 bg-rose-600 text-white';
              } else if (isExpected) {
                btnClasses =
                  'border-emerald-500 bg-emerald-50 text-emerald-800 ring-1 ring-emerald-400';
              }
            } else if (isSelected) {
              btnClasses = 'border-studio-accent bg-studio-accent text-white';
            }

            return (
              <button
                key={choice}
                type="button"
                data-question-input={idx === 0 ? qNum : undefined}
                onFocus={() => onQuestionFocus(qNum)}
                onClick={() => onAnswerChange(qNum, isSelected ? '' : choice)}
                className={`rounded-md border px-3 py-1 text-xs font-bold tracking-wide transition-all ${btnClasses}`}
              >
                {choice}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const renderQuestionItem = (q: QuestionItem) => {
    switch (q.kind) {
      case 'mcq_single':
        return renderMcqSingle(q);
      case 'mcq_multi':
        return renderMcqMulti(q);
      case 'matching_item':
        return renderLetterSelectRow(q.questionNumber, q.promptText, sharedOptions);
      case 'map_label':
        if (q.mode === 'word_completion' || group.mapSubMode === 'word_completion') {
          return renderStandaloneTextQuestion(q.questionNumber, q.promptText, group.wordLimit);
        }
        return renderLetterSelectRow(q.questionNumber, q.promptText, sharedOptions);
      case 'short_answer':
        return renderStandaloneTextQuestion(
          q.questionNumber,
          q.promptText,
          q.wordLimit ?? group.wordLimit,
        );
      case 'tfng':
        return renderTfng(q);
      case 'completion':
        return renderStandaloneTextQuestion(
          q.questionNumber,
          undefined,
          q.wordLimit ?? group.wordLimit,
          q.prefixHint,
          q.suffixHint,
          q.reconciled ? 'Recovered question slot' : undefined,
        );
      case 'fallback':
        return renderStandaloneTextQuestion(
          q.questionNumber,
          q.promptText,
          group.wordLimit,
          undefined,
          undefined,
          q.reconciled ? `Auto-added input (${q.reason})` : q.reason,
        );
      default:
        return null;
    }
  };

  return (
    <article className="rounded-xl border border-studio-line/90 bg-studio-paper shadow-2xs overflow-hidden">
      {/* Group Header */}
      <div className="border-b border-studio-line bg-studio-subtle/80 px-4 py-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-extrabold text-studio-ink tracking-tight">
              {group.headerText || `Questions ${group.rangeStart}–${group.rangeEnd}`}
            </h3>

            {/* Auto-detected Question Type Badge */}
            <span
              className="inline-flex items-center rounded-full border border-studio-accent-border bg-studio-accent-soft px-2.5 py-0.5 text-[11px] font-semibold text-studio-accent-hover"
              title={`${typeMeta.label} (${typeMeta.viLabel}) — confidence ${Math.round(
                group.confidence * 100,
              )}%`}
            >
              {typeMeta.shortLabel}
            </span>

            {group.confidence < 0.65 && (
              <span
                className="rounded-full border border-studio-line bg-studio-paper px-2 py-0.5 text-[10px] font-medium text-studio-muted"
                title="Parser had lower confidence classifying this group; all source text is preserved."
              >
                Auto-detected
              </span>
            )}
          </div>

          {/* Word Limit Badge */}
          {group.wordLimit && group.instructions.length === 0 && (
            <span className="inline-flex items-center rounded-md border border-studio-line bg-studio-paper px-2 py-0.5 text-[11px] font-semibold text-studio-secondary">
              {group.wordLimit.rawText}
            </span>
          )}
        </div>

        {/* Group Instructions */}
        {group.instructions.length > 0 && (
          <div className="space-y-1 text-xs text-studio-secondary leading-relaxed">
            {group.instructions.map((line, idx) => (
              <p key={idx}>{line}</p>
            ))}
          </div>
        )}
      </div>

      {/* Group Body */}
      <div className="p-4 space-y-4">
        {/* Shared Options Box (if not already present as an option_box block inside contentBlocks) */}
        {sharedOptions.length > 0 && !hasOptionBoxInBlocks && (
          <div className="rounded-lg border border-studio-line bg-studio-subtle/80 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-studio-secondary">
                {group.sharedOptionsTitle || 'Options'}
              </span>
              {group.allowOptionReuse && (
                <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                  Letters may be used more than once
                </span>
              )}
            </div>

            {hasDescriptiveSharedOptions ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {sharedOptions.map((opt) => (
                  <div
                    key={opt.label}
                    className="flex items-start gap-2 rounded-md border border-studio-line/80 bg-studio-paper px-2.5 py-1.5 text-xs"
                  >
                    <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded bg-studio-accent-hover px-1 font-mono text-[11px] font-bold text-white shrink-0">
                      {opt.label}
                    </span>
                    <span className="text-studio-ink leading-snug">{opt.text}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-studio-muted mr-1">Available letters:</span>
                {sharedOptions.map((opt) => (
                  <span
                    key={opt.label}
                    className="inline-flex h-6 min-w-[24px] items-center justify-center rounded border border-studio-edge bg-studio-paper px-1.5 font-mono text-xs font-bold text-studio-ink"
                  >
                    {opt.label}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Preserved Content Blocks (headings, prose/lists/tables/flowcharts with inline blanks, maps/images, captions) */}
        {structuredContextBlocks.length > 0 && (
          <InlineContentRenderer
            blocks={structuredContextBlocks}
            assets={assets}
            userAnswers={userAnswers}
            gradingResult={gradingResult}
            answerKeyEntries={answerKey?.entries}
            showCorrectAnswers={showCorrectAnswers}
            wordLimit={group.wordLimit}
            wordBankOptions={useWordBankInInlineBlanks ? sharedOptions : undefined}
            activeQuestionNumber={activeQuestionNumber}
            isQuestionVisible={(n) => matchesFilter([n], gradingResult, filterMode)}
            onAnswerChange={onAnswerChange}
            onQuestionFocus={onQuestionFocus}
            onOpenImage={onOpenImage}
          />
        )}

        {/* Structured Interactive Questions (MCQ, Multi-Select, Map Slots, Matching, Short Answer, TFNG, or Reconciled Fallbacks) */}
        {explicitQuestions.length > 0 && (
          <div className="space-y-2.5">
            {isCompletionGroup && (
              <div className="text-[11px] font-semibold uppercase tracking-wider text-studio-muted pt-1">
                Additional Questions
              </div>
            )}
            {explicitQuestions.map((q) => renderQuestionItem(q))}
          </div>
        )}
      </div>
    </article>
  );
};
