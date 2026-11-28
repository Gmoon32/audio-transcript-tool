import React from 'react';
import type { TestGradingResult } from '../../parser';
import type { ReviewFilterMode } from './storage';

interface ScoreSummaryBannerProps {
  result: TestGradingResult;
  filterMode: ReviewFilterMode;
  showCorrectAnswers: boolean;
  onFilterChange: (mode: ReviewFilterMode) => void;
  onToggleShowCorrectAnswers: () => void;
  onRetryWrongOnly: () => void;
  onJumpToSection: (sectionIndex: number) => void;
}

export const ScoreSummaryBanner: React.FC<ScoreSummaryBannerProps> = ({
  result,
  filterMode,
  showCorrectAnswers,
  onFilterChange,
  onToggleShowCorrectAnswers,
  onRetryWrongOnly,
  onJumpToSection,
}) => {
  const displayBand = result.isScaledEstimate ? result.estimatedBand : result.bandScore;
  const wrongOrUnansweredCount = result.incorrectCount + result.unansweredCount;

  const accuracyTone =
    result.accuracyPercent >= 80
      ? 'text-emerald-700'
      : result.accuracyPercent >= 60
        ? 'text-amber-700'
        : 'text-rose-700';

  const barTone =
    result.accuracyPercent >= 80
      ? 'bg-emerald-500'
      : result.accuracyPercent >= 60
        ? 'bg-amber-500'
        : 'bg-rose-500';

  const filterButtons: { mode: ReviewFilterMode; label: string; count: number }[] = [
    { mode: 'all', label: 'All', count: result.totalQuestions },
    { mode: 'wrong', label: 'Wrong', count: result.incorrectCount },
    { mode: 'unanswered', label: 'Unanswered', count: result.unansweredCount },
    { mode: 'correct', label: 'Correct', count: result.correctCount },
  ];

  return (
    <div className="rounded-xl border border-studio-line bg-studio-paper shadow-xs overflow-hidden">
      {/* Top Score Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-studio-subtle/90 px-4 py-3 border-b border-studio-line">
        <div className="flex items-center gap-3.5">
          {/* Band Score Card */}
          <div
            className="flex flex-col items-center justify-center rounded-lg bg-studio-accent px-3 py-1.5 text-white min-w-[78px] shadow-xs"
            title={
              result.isScaledEstimate
                ? `Estimated Band scaled from ${result.gradedQuestions} graded questions to 40`
                : 'Official IELTS Listening Band Score conversion (out of 40)'
            }
          >
            <span className="text-[9px] font-semibold uppercase tracking-wider text-amber-300">
              {result.isScaledEstimate ? 'Est. Band' : 'IELTS Band'}
            </span>
            <span className="font-mono text-lg font-extrabold leading-tight">
              {displayBand !== null ? displayBand.toFixed(1) : '—'}
            </span>
          </div>

          {/* Raw Score & Progress */}
          <div className="space-y-1">
            <div className="flex items-baseline gap-2">
              <span className="text-base font-extrabold text-studio-ink font-mono">
                {result.correctCount} / {result.gradedQuestions}
              </span>
              <span className={`text-xs font-bold ${accuracyTone}`}>
                {Math.round(result.accuracyPercent)}%
              </span>
              {result.gradedQuestions < result.totalQuestions && (
                <span className="text-[11px] text-studio-muted">
                  ({result.totalQuestions - result.gradedQuestions} without key)
                </span>
              )}
            </div>

            <div className="h-1.5 w-36 sm:w-44 overflow-hidden rounded-full bg-studio-tray">
              <div
                className={`h-full rounded-full transition-all duration-300 ${barTone}`}
                style={{ width: `${Math.min(100, Math.max(0, result.accuracyPercent))}%` }}
              />
            </div>
          </div>
        </div>

        {/* Right Quick Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleShowCorrectAnswers}
            className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors ${
              showCorrectAnswers
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                : 'border-studio-edge bg-studio-paper text-studio-secondary hover:bg-studio-subtle'
            }`}
          >
            {showCorrectAnswers ? 'Hide Answers' : 'Show Answers'}
          </button>

          {wrongOrUnansweredCount > 0 && (
            <button
              type="button"
              onClick={onRetryWrongOnly}
              className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 transition-colors"
              title="Clear incorrect and unanswered questions so you can retry only what you missed"
            >
              Retry Wrong Only ({wrongOrUnansweredCount})
            </button>
          )}
        </div>
      </div>

      {/* Section Breakdown + Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 text-xs">
        {/* Per-Section Breakdown */}
        {result.sections.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {result.sections.map((sec) => {
              const allRight = sec.graded > 0 && sec.correct === sec.graded;
              return (
                <button
                  key={sec.sectionIndex}
                  type="button"
                  onClick={() => onJumpToSection(sec.sectionIndex)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    allRight
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                      : 'border-studio-line bg-studio-subtle text-studio-secondary hover:bg-studio-canvas'
                  }`}
                  title={`Jump to ${sec.title}`}
                >
                  <span className="font-semibold">{sec.title}:</span>{' '}
                  <span className="font-mono">
                    {sec.correct}/{sec.graded || sec.totalQuestions}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Filter Pills */}
        <div className="flex items-center gap-1 rounded-md border border-studio-line bg-studio-subtle p-0.5">
          {filterButtons.map((btn) => {
            const active = filterMode === btn.mode;
            return (
              <button
                key={btn.mode}
                type="button"
                onClick={() => onFilterChange(btn.mode)}
                className={`rounded px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                  active
                    ? 'bg-studio-accent text-white shadow-xs'
                    : 'text-studio-secondary hover:bg-studio-tray/60 hover:text-studio-ink'
                }`}
              >
                {btn.label}{' '}
                <span className={`font-mono ${active ? 'text-studio-canvas' : 'text-studio-muted'}`}>
                  {btn.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
