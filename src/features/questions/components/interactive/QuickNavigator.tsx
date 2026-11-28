import React, { useId, useState } from 'react';
import type { TestGradingResult, UserAnswerMap } from '../../parser';

interface QuickNavigatorProps {
  questionNumbers: number[];
  userAnswers: UserAnswerMap;
  gradingResult: TestGradingResult | null;
  activeQuestionNumber: number | null;
  onJumpToQuestion: (questionNumber: number) => void;
}

export const QuickNavigator: React.FC<QuickNavigatorProps> = ({
  questionNumbers,
  userAnswers,
  gradingResult,
  activeQuestionNumber,
  onJumpToQuestion,
}) => {
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const gridId = useId();

  if (questionNumbers.length === 0) return null;

  const answeredCount = questionNumbers.filter(
    (num) => (userAnswers[num] ?? '').trim().length > 0,
  ).length;

  return (
    <nav aria-label="Question navigator" className="@container border-t border-studio-line bg-studio-subtle px-3.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex items-center gap-2 text-[11px] text-studio-secondary">
          <span className="font-bold uppercase tracking-wider text-studio-muted">
            Navigator
          </span>
          <span className="tabular-nums text-studio-secondary">
            {answeredCount} / {questionNumbers.length} answered
          </span>
        </div>

        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={gridId}
          onClick={() => setCollapsed((v) => !v)}
          className="rounded px-1.5 py-0.5 text-[11px] font-medium text-studio-muted hover:bg-studio-canvas hover:text-studio-ink"
        >
          {collapsed ? 'Show questions' : 'Collapse'}
        </button>
      </div>

      <div id={gridId} hidden={collapsed}>
        <div className="mt-1 grid max-h-36 grid-cols-10 gap-1 overflow-y-auto p-0.5 @min-[42rem]:grid-cols-20">
          {questionNumbers.map((qNum) => {
            const grade = gradingResult?.resultsByQuestion[qNum];
            const hasAnswer = (userAnswers[qNum] ?? '').trim().length > 0;
            const isActive = activeQuestionNumber === qNum;

            let toneClasses =
              'bg-studio-paper border-studio-line text-studio-secondary hover:border-studio-edge hover:text-studio-ink';
            let statusLabel = 'Unanswered';

            if (grade) {
              if (grade.status === 'correct') {
                toneClasses =
                  'bg-emerald-50 border-emerald-400 text-emerald-800 font-bold hover:bg-emerald-100';
                statusLabel = 'Correct';
              } else if (grade.status === 'incorrect') {
                toneClasses =
                  'bg-rose-50 border-rose-400 text-rose-800 font-bold hover:bg-rose-100';
                statusLabel = 'Incorrect';
              } else if (grade.status === 'unanswered') {
                toneClasses =
                  'bg-studio-paper border-dashed border-studio-edge text-studio-muted hover:bg-studio-hover';
                statusLabel = 'Unanswered (missed)';
              } else {
                toneClasses =
                  'bg-studio-canvas border-dashed border-studio-edge text-studio-muted';
                statusLabel = 'No answer key';
              }
            } else if (hasAnswer) {
              toneClasses =
                'bg-studio-accent-soft border-studio-accent-border text-studio-accent-hover font-bold hover:border-studio-accent';
              statusLabel = 'Answered';
            }

            return (
              <button
                key={qNum}
                type="button"
                onClick={() => onJumpToQuestion(qNum)}
                aria-current={isActive ? 'location' : undefined}
                aria-label={`Question ${qNum}, ${statusLabel}`}
                title={`Question ${qNum} — ${statusLabel}`}
                className={`h-7 min-w-0 rounded-md border text-xs tabular-nums transition-colors focus-visible:-outline-offset-2 ${toneClasses} ${
                  isActive ? 'ring-2 ring-inset ring-studio-accent font-bold' : ''
                }`}
              >
                {qNum}
              </button>
            );
          })}
        </div>
      </div>
    </nav>
  );
};
