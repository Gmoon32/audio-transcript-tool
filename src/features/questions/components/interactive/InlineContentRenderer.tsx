import React from 'react';
import {
  checkWordLimit,
  type AnswerKeyEntry,
  type ContentBlock,
  type InlineSegment,
  type MediaAsset,
  type OptionItem,
  type QuestionGradeResult,
  type TestGradingResult,
  type UserAnswerMap,
  type WordLimitRule,
} from '../../parser';
import { getFeedbackHintMeta } from './storage';

interface InlineContentRendererProps {
  blocks: ContentBlock[];
  assets: Record<string, MediaAsset>;
  userAnswers: UserAnswerMap;
  gradingResult: TestGradingResult | null;
  answerKeyEntries?: Record<number, AnswerKeyEntry>;
  showCorrectAnswers: boolean;
  wordLimit?: WordLimitRule;
  wordBankOptions?: OptionItem[];
  activeQuestionNumber?: number | null;
  isQuestionVisible?: (questionNumber: number) => boolean;
  onAnswerChange: (questionNumber: number, value: string) => void;
  onQuestionFocus?: (questionNumber: number) => void;
  onOpenImage?: (asset: MediaAsset, caption?: string) => void;
}

interface InlineBlankInputProps {
  questionNumber: number;
  prefixHint?: string;
  suffixHint?: string;
  value: string;
  grade?: QuestionGradeResult;
  explanation?: string;
  showCorrectAnswers: boolean;
  wordLimit?: WordLimitRule;
  wordBankOptions?: OptionItem[];
  isActive?: boolean;
  onChange: (value: string) => void;
  onFocus?: () => void;
}

const InlineBlankInput: React.FC<InlineBlankInputProps> = ({
  questionNumber,
  prefixHint,
  suffixHint,
  value,
  grade,
  explanation,
  showCorrectAnswers,
  wordLimit,
  wordBankOptions,
  isActive = false,
  onChange,
  onFocus,
}) => {
  const trimmed = value.trim();
  const limitCheck =
    !grade && wordLimit && trimmed.length > 0 ? checkWordLimit(trimmed, wordLimit) : null;
  const hasLiveLimitWarning = limitCheck !== null && !limitCheck.valid;
  const hintMeta = grade ? getFeedbackHintMeta(grade.hint) : null;

  const isCorrect = grade?.status === 'correct';
  const isWrong = grade?.status === 'incorrect' || grade?.status === 'unanswered';
  const isNoKey = grade?.status === 'no_key';

  let containerBorder = 'border-studio-edge bg-studio-paper focus-within:border-studio-accent focus-within:ring-2 focus-within:ring-studio-accent/20';
  let chipClass = 'bg-studio-canvas text-studio-secondary border-r border-studio-line';

  if (isCorrect) {
    containerBorder = 'border-emerald-400 bg-emerald-50/70 focus-within:ring-2 focus-within:ring-emerald-400/25';
    chipClass = 'bg-emerald-600 text-white border-r border-emerald-600';
  } else if (isWrong) {
    containerBorder = 'border-rose-400 bg-rose-50/70 focus-within:ring-2 focus-within:ring-rose-400/25';
    chipClass = 'bg-rose-600 text-white border-r border-rose-600';
  } else if (isNoKey) {
    containerBorder = 'border-dashed border-studio-edge bg-studio-subtle';
    chipClass = 'bg-studio-tray text-studio-secondary border-r border-studio-edge';
  } else if (hasLiveLimitWarning) {
    containerBorder = 'border-amber-500 bg-amber-50/70 focus-within:ring-2 focus-within:ring-amber-400/30';
    chipClass = 'bg-amber-500 text-white border-r border-amber-500';
  } else if (trimmed.length > 0) {
    containerBorder = 'border-amber-300 bg-amber-50/30 focus-within:border-studio-accent focus-within:ring-2 focus-within:ring-studio-accent/20';
    chipClass = 'bg-amber-100 text-amber-900 border-r border-amber-200';
  }

  const inputChWidth = Math.max(11, Math.min(26, Math.max(value.length + 3, 12)));
  const useSelect = Boolean(wordBankOptions && wordBankOptions.length > 0);

  return (
    <span
      id={`question-anchor-${questionNumber}`}
      className="inline-flex flex-wrap items-center gap-1 align-baseline mx-1 my-0.5 max-w-full"
    >
      <span
        className={`inline-flex items-center overflow-hidden rounded-md border transition-all max-w-full ${containerBorder} ${
          isActive ? 'ring-1 ring-studio-accent' : ''
        }`}
      >
        <span
          className={`px-1.5 py-0.5 font-mono text-[11px] font-bold leading-5 select-none ${chipClass}`}
        >
          {questionNumber}
        </span>

        {prefixHint && (
          <span className="pl-1.5 pr-0.5 text-xs font-semibold text-studio-secondary select-none">
            {prefixHint}
          </span>
        )}

        {useSelect && wordBankOptions ? (
          <select
            aria-label={`Question ${questionNumber}`}
            data-question-input={questionNumber}
            value={value}
            onFocus={onFocus}
            onChange={(e) => onChange(e.target.value)}
            className="bg-transparent px-1.5 py-0.5 text-xs font-semibold text-studio-ink focus:outline-none max-w-[160px]"
          >
            <option value="">—</option>
            {wordBankOptions.map((opt) => (
              <option key={opt.label} value={opt.label}>
                {opt.text ? `${opt.label} — ${opt.text}` : opt.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            aria-label={`Question ${questionNumber}`}
            data-question-input={questionNumber}
            value={value}
            onFocus={onFocus}
            onChange={(e) => onChange(e.target.value)}
            placeholder="..."
            autoComplete="off"
            spellCheck={false}
            style={{ width: `${inputChWidth}ch` }}
            className="min-w-[88px] max-w-[220px] bg-transparent px-2 py-0.5 text-[13px] font-medium text-studio-ink placeholder:text-studio-muted focus:outline-none"
          />
        )}

        {suffixHint && (
          <span className="pr-1.5 pl-0.5 text-xs font-semibold text-studio-secondary select-none">
            {suffixHint}
          </span>
        )}

        {isCorrect && (
          <span
            className="pr-1.5 text-xs font-bold text-emerald-700 select-none"
            title="Correct"
            aria-label="Correct"
          >
            ✓
          </span>
        )}
        {isWrong && (
          <span
            className="pr-1.5 text-xs font-bold text-rose-600 select-none"
            title={grade?.status === 'unanswered' ? 'Unanswered' : 'Incorrect'}
            aria-label={grade?.status === 'unanswered' ? 'Unanswered' : 'Incorrect'}
          >
            ✕
          </span>
        )}
      </span>

      {/* Live Word Limit Warning while typing */}
      {hasLiveLimitWarning && limitCheck && (
        <span
          className="inline-flex items-center rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900"
          title={limitCheck.message || 'Exceeds word limit'}
        >
          {limitCheck.message || `${limitCheck.wordCount} words`}
        </span>
      )}

      {/* Post-check Hint Pill */}
      {hintMeta && (
        <span
          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${hintMeta.classes}`}
          title={hintMeta.tooltip}
        >
          {hintMeta.label}
        </span>
      )}

      {/* Expected Answer Reveal */}
      {isWrong && showCorrectAnswers && grade?.expectedDisplay && (
        <span
          className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800"
          title={explanation ? `Answer: ${grade.expectedDisplay} (${explanation})` : undefined}
        >
          <span className="text-emerald-600">→</span>
          <span>{grade.expectedDisplay}</span>
        </span>
      )}
    </span>
  );
};

export const InlineContentRenderer: React.FC<InlineContentRendererProps> = ({
  blocks,
  assets,
  userAnswers,
  gradingResult,
  answerKeyEntries,
  showCorrectAnswers,
  wordLimit,
  wordBankOptions,
  activeQuestionNumber,
  isQuestionVisible,
  onAnswerChange,
  onQuestionFocus,
  onOpenImage,
}) => {
  const renderSegments = (segments: InlineSegment[], keyPrefix: string) => {
    return segments.map((seg, idx) => {
      const key = `${keyPrefix}-s-${idx}`;
      if (seg.kind === 'linebreak') {
        return <br key={key} />;
      }
      if (seg.kind === 'blank') {
        const qNum = seg.questionNumber;
        if (isQuestionVisible && !isQuestionVisible(qNum)) {
          return (
            <span key={key} className="mx-1 font-mono text-xs text-studio-muted">
              [{qNum}]
            </span>
          );
        }
        return (
          <InlineBlankInput
            key={key}
            questionNumber={qNum}
            prefixHint={seg.prefixHint}
            suffixHint={seg.suffixHint}
            value={userAnswers[qNum] ?? ''}
            grade={gradingResult?.resultsByQuestion[qNum]}
            explanation={answerKeyEntries?.[qNum]?.explanation}
            showCorrectAnswers={showCorrectAnswers}
            wordLimit={wordLimit}
            wordBankOptions={wordBankOptions}
            isActive={activeQuestionNumber === qNum}
            onChange={(val) => onAnswerChange(qNum, val)}
            onFocus={() => onQuestionFocus?.(qNum)}
          />
        );
      }

      const classes: string[] = [];
      if (seg.bold) classes.push('font-semibold text-studio-ink');
      if (seg.italic) classes.push('italic');
      if (seg.underline) classes.push('underline decoration-zinc-400 underline-offset-2');

      return classes.length > 0 ? (
        <span key={key} className={classes.join(' ')}>
          {seg.text}
        </span>
      ) : (
        <React.Fragment key={key}>{seg.text}</React.Fragment>
      );
    });
  };

  if (blocks.length === 0) return null;

  return (
    <div className="space-y-2.5 text-[13.5px] leading-relaxed text-studio-ink">
      {blocks.map((block, bIdx) => {
        const bKey = `blk-${bIdx}`;

        switch (block.kind) {
          case 'heading': {
            const headingStyle =
              block.level === 1
                ? 'text-base font-extrabold text-studio-ink pt-1'
                : block.level === 2
                  ? 'text-[15px] font-bold text-studio-ink pt-1'
                  : block.level === 3
                    ? 'text-[14px] font-bold text-studio-ink pt-1.5 border-b border-studio-line pb-0.5'
                    : 'text-[13.5px] font-bold text-studio-ink pt-1';
            return (
              <div key={bKey} className={headingStyle}>
                {block.text}
              </div>
            );
          }

          case 'paragraph': {
            const indentPx = block.indentLevel ? Math.min(block.indentLevel, 4) * 16 : 0;
            if (block.isExample) {
              return (
                <div
                  key={bKey}
                  style={indentPx > 0 ? { marginLeft: `${indentPx}px` } : undefined}
                  className="flex flex-wrap items-baseline gap-2 rounded-md border border-amber-200/80 bg-amber-50/50 px-3 py-1.5 text-[13px] text-studio-secondary"
                >
                  <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-900 shrink-0">
                    Example
                  </span>
                  <div className="min-w-0 flex-1 italic">
                    {renderSegments(block.segments, bKey)}
                  </div>
                </div>
              );
            }

            if (block.boxed) {
              return (
                <div
                  key={bKey}
                  style={indentPx > 0 ? { marginLeft: `${indentPx}px` } : undefined}
                  className="rounded-lg border border-studio-edge bg-studio-subtle px-3.5 py-2.5 text-[13.5px] text-studio-ink shadow-2xs"
                >
                  {renderSegments(block.segments, bKey)}
                </div>
              );
            }

            return (
              <p
                key={bKey}
                style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined}
                className="text-[13.5px] leading-relaxed text-studio-ink"
              >
                {renderSegments(block.segments, bKey)}
              </p>
            );
          }

          case 'list': {
            return (
              <ul key={bKey} className="space-y-1.5">
                {block.items.map((item, iIdx) => {
                  const indentPx = Math.min(item.indentLevel || 0, 4) * 18;
                  if (item.isExample) {
                    return (
                      <li
                        key={`${bKey}-li-${iIdx}`}
                        style={indentPx > 0 ? { marginLeft: `${indentPx}px` } : undefined}
                        className="flex flex-wrap items-baseline gap-2 rounded-md border border-amber-200/80 bg-amber-50/50 px-3 py-1.5 text-[13px] text-studio-secondary"
                      >
                        <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-900 shrink-0">
                          Example
                        </span>
                        <span className="italic">
                          {renderSegments(item.segments, `${bKey}-li-${iIdx}`)}
                        </span>
                      </li>
                    );
                  }

                  return (
                    <li
                      key={`${bKey}-li-${iIdx}`}
                      style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined}
                      className="flex items-start gap-2"
                    >
                      <span className="mt-0.5 shrink-0 font-semibold text-studio-muted select-none text-xs min-w-[14px]">
                        {block.ordered ? item.marker || `${iIdx + 1}.` : '•'}
                      </span>
                      <div className="min-w-0 flex-1 leading-relaxed">
                        {renderSegments(item.segments, `${bKey}-li-${iIdx}`)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            );
          }

          case 'table': {
            return (
              <div
                key={bKey}
                className="overflow-x-auto rounded-lg border border-studio-line bg-studio-paper"
              >
                <table className="w-full border-collapse text-left text-[13px]">
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`${bKey}-r-${rIdx}`}
                        className="border-b border-studio-line last:border-b-0"
                      >
                        {row.map((cell, cIdx) => {
                          const CellTag = cell.isHeader ? 'th' : 'td';
                          const cellClasses = cell.isHeader
                            ? 'bg-studio-canvas font-bold text-studio-ink'
                            : cell.isExample
                              ? 'bg-amber-50/50 italic text-studio-secondary'
                              : 'bg-studio-paper text-studio-ink';
                          return (
                            <CellTag
                              key={`${bKey}-r-${rIdx}-c-${cIdx}`}
                              colSpan={cell.colSpan && cell.colSpan > 1 ? cell.colSpan : undefined}
                              rowSpan={cell.rowSpan && cell.rowSpan > 1 ? cell.rowSpan : undefined}
                              className={`align-top px-3 py-2 ${
                                block.hasBorders
                                  ? 'border-r border-studio-line last:border-r-0'
                                  : ''
                              } ${cellClasses}`}
                            >
                              {cell.paragraphs && cell.paragraphs.length > 0 ? (
                                <div className="space-y-1">
                                  {cell.paragraphs.map((pSegs, pIdx) => (
                                    <div key={`${bKey}-r-${rIdx}-c-${cIdx}-p-${pIdx}`}>
                                      {renderSegments(
                                        pSegs,
                                        `${bKey}-r-${rIdx}-c-${cIdx}-p-${pIdx}`,
                                      )}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                renderSegments(cell.segments, `${bKey}-r-${rIdx}-c-${cIdx}`)
                              )}

                              {cell.imageIds && cell.imageIds.length > 0 && (
                                <div className="mt-2 space-y-2">
                                  {cell.imageIds.map((imgId) => {
                                    const asset = assets[imgId];
                                    if (!asset) return null;
                                    return (
                                      <button
                                        key={imgId}
                                        type="button"
                                        onClick={() => onOpenImage?.(asset)}
                                        className="block max-w-full overflow-hidden rounded border border-studio-line hover:border-amber-400 transition-colors"
                                      >
                                        <img
                                          src={asset.url}
                                          alt={asset.altText || 'Embedded table diagram'}
                                          className="max-h-48 w-auto object-contain"
                                        />
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </CellTag>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          case 'flowchart': {
            return (
              <div key={bKey} className="flex flex-col items-stretch space-y-1.5 py-1">
                {block.steps.map((step, sIdx) => (
                  <React.Fragment key={`${bKey}-step-${sIdx}`}>
                    <div
                      className={`rounded-lg px-3.5 py-2.5 text-[13.5px] leading-relaxed ${
                        step.boxed !== false
                          ? 'border border-studio-edge bg-studio-subtle/80 shadow-2xs'
                          : 'bg-studio-paper'
                      }`}
                    >
                      {renderSegments(step.segments, `${bKey}-step-${sIdx}`)}
                    </div>
                    {sIdx < block.steps.length - 1 && (
                      <div className="flex justify-center text-studio-muted font-bold text-sm select-none">
                        ↓
                      </div>
                    )}
                  </React.Fragment>
                ))}
              </div>
            );
          }

          case 'image': {
            const asset = assets[block.assetId];
            if (!asset) return null;
            return (
              <figure
                key={bKey}
                className="overflow-hidden rounded-lg border border-studio-line bg-studio-subtle/70 p-2.5"
              >
                <button
                  type="button"
                  onClick={() => onOpenImage?.(asset, block.caption)}
                  className="group relative block w-full overflow-hidden rounded bg-studio-paper border border-studio-line/80 focus:outline-none focus:ring-2 focus:ring-studio-accent"
                  title="Click to zoom diagram"
                >
                  <img
                    src={asset.url}
                    alt={asset.altText || block.caption || 'Question diagram'}
                    className="mx-auto max-h-[420px] w-full object-contain"
                  />
                  <span className="absolute bottom-2 right-2 rounded-md bg-studio-accent/80 px-2 py-1 text-[11px] font-semibold text-white opacity-85 group-hover:opacity-100 transition-opacity shadow-xs">
                    Click to zoom
                  </span>
                </button>
                {block.caption && (
                  <figcaption className="mt-2 px-1 text-xs italic text-studio-secondary leading-relaxed">
                    {block.caption}
                  </figcaption>
                )}
              </figure>
            );
          }

          case 'option_box': {
            if (!block.options || block.options.length === 0) return null;
            return (
              <div
                key={bKey}
                className="rounded-lg border border-studio-line bg-studio-subtle/80 p-3 space-y-2"
              >
                {block.title && (
                  <div className="text-xs font-bold uppercase tracking-wider text-studio-secondary">
                    {block.title}
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {block.options.map((opt) => (
                    <div
                      key={opt.label}
                      className="flex items-start gap-2 rounded-md bg-studio-paper border border-studio-line/80 px-2.5 py-1.5 text-xs"
                    >
                      <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded bg-studio-accent-hover px-1 font-mono text-[11px] font-bold text-white shrink-0">
                        {opt.label}
                      </span>
                      <span className="text-studio-ink leading-snug">{opt.text || opt.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          }

          default:
            return null;
        }
      })}
    </div>
  );
};
