import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  analyzeDocument,
  gradeTest,
  parseAnswerKey,
  type GradeOptions,
  type MediaAsset,
  type ParsedTest,
  type UserAnswerMap,
} from '../../parser';
import type { DocumentFormat } from '../../types';
import { AnswerKeyModal } from './AnswerKeyModal';
import { ImageLightbox } from './ImageLightbox';
import { InlineContentRenderer } from './InlineContentRenderer';
import { QuestionGroupCard } from './QuestionGroupCard';
import { QuickNavigator } from './QuickNavigator';
import { ScoreSummaryBanner } from './ScoreSummaryBanner';
import {
  getAllQuestionNumbers,
  getCachedParsedTest,
  getCachedSessionUiState,
  getDocumentStorageKey,
  loadPersistedAnswerState,
  savePersistedAnswerState,
  setCachedParsedTest,
  setCachedSessionUiState,
  type ReviewFilterMode,
} from './storage';

export interface InteractiveQuestionViewProps {
  documentId: string;
  fileHash?: string;
  filename: string;
  format: DocumentFormat;
  bytes?: Uint8Array | null;
  text?: string;
  onSwitchToDocument?: () => void;
}

function normalizeFormat(format: DocumentFormat): 'docx' | 'pdf' | 'txt' {
  const lower = format.toLowerCase();
  if (lower === 'docx') return 'docx';
  if (lower === 'pdf') return 'pdf';
  return 'txt';
}

export const InteractiveQuestionView: React.FC<InteractiveQuestionViewProps> = ({
  documentId,
  fileHash,
  filename,
  format,
  bytes,
  text,
  onSwitchToDocument,
}) => {
  const storageKey = useMemo(
    () => getDocumentStorageKey(documentId, fileHash),
    [documentId, fileHash],
  );
  const normalizedFormat = normalizeFormat(format);

  // Parsed AST state (instant hit from cache when switching Read <-> Answer View)
  const [parsedTest, setParsedTest] = useState<ParsedTest | null>(() =>
    getCachedParsedTest(documentId, fileHash) ?? null,
  );
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(
    () => !getCachedParsedTest(documentId, fileHash),
  );
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzeRetryCount, setAnalyzeRetryCount] = useState<number>(0);

  // Persisted answer & answer-key state
  const [userAnswers, setUserAnswers] = useState<UserAnswerMap>(
    () => loadPersistedAnswerState(storageKey).userAnswers,
  );
  const [rawAnswerKey, setRawAnswerKey] = useState<string>(
    () => loadPersistedAnswerState(storageKey).rawAnswerKey,
  );
  const [gradeOptions, setGradeOptions] = useState<Required<GradeOptions>>(
    () => loadPersistedAnswerState(storageKey).gradeOptions,
  );

  // Session UI state (preserved across Read <-> Answer View toggles)
  const [isChecked, setIsChecked] = useState<boolean>(
    () => getCachedSessionUiState(storageKey).isChecked,
  );
  const [filterMode, setFilterMode] = useState<ReviewFilterMode>(
    () => getCachedSessionUiState(storageKey).filterMode,
  );
  const [showCorrectAnswers, setShowCorrectAnswers] = useState<boolean>(
    () => getCachedSessionUiState(storageKey).showCorrectAnswers,
  );

  // Modals & Popovers
  const [isKeyModalOpen, setIsKeyModalOpen] = useState<boolean>(false);
  const [pendingCheckOnKeyApply, setPendingCheckOnKeyApply] = useState<boolean>(false);
  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [showOptionsPopover, setShowOptionsPopover] = useState<boolean>(false);
  const [confirmingRetake, setConfirmingRetake] = useState<boolean>(false);
  const [activeQuestionNumber, setActiveQuestionNumber] = useState<number | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<{
    asset: MediaAsset;
    caption?: string;
  } | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const optionsPopoverRef = useRef<HTMLDivElement>(null);

  // Persist answer & answer key changes to localStorage
  useEffect(() => {
    savePersistedAnswerState(storageKey, {
      userAnswers,
      rawAnswerKey,
      gradeOptions,
    });
  }, [storageKey, userAnswers, rawAnswerKey, gradeOptions]);

  // Persist session UI state in memory for seamless view toggling
  useEffect(() => {
    setCachedSessionUiState(storageKey, {
      isChecked,
      filterMode,
      showCorrectAnswers,
    });
  }, [storageKey, isChecked, filterMode, showCorrectAnswers]);

  // Close Grading Options popover on outside click
  useEffect(() => {
    if (!showOptionsPopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        optionsPopoverRef.current &&
        !optionsPopoverRef.current.contains(e.target as Node)
      ) {
        setShowOptionsPopover(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showOptionsPopover]);

  // Auto-analyze active document (memoized in parsedTestCache)
  useEffect(() => {
    const cached = getCachedParsedTest(documentId, fileHash);
    if (cached && analyzeRetryCount === 0) {
      setParsedTest(cached);
      setIsAnalyzing(false);
      setAnalyzeError(null);
      return;
    }

    // Wait until content payload is available
    if (normalizedFormat !== 'txt' && (!bytes || bytes.byteLength === 0)) {
      setParsedTest(null);
      setIsAnalyzing(true);
      return;
    }
    if (normalizedFormat === 'txt' && text === undefined && !bytes) {
      setParsedTest(null);
      setIsAnalyzing(true);
      return;
    }

    let cancelled = false;
    setParsedTest(null);
    setIsAnalyzing(true);
    setAnalyzeError(null);

    analyzeDocument({
      documentId,
      fileHash,
      filename,
      format: normalizedFormat,
      bytes: bytes ?? undefined,
      text: normalizedFormat === 'txt' ? text : undefined,
    })
      .then((parsed) => {
        if (cancelled) return;
        setCachedParsedTest(documentId, fileHash, parsed);
        setParsedTest(parsed);
        setIsAnalyzing(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[InteractiveQuestionView] Failed to analyze document:', err);
        setAnalyzeError(msg || 'Could not analyze this document.');
        setIsAnalyzing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [documentId, fileHash, filename, normalizedFormat, bytes, text, analyzeRetryCount]);

  const allQuestionNumbers = useMemo(
    () => (parsedTest ? getAllQuestionNumbers(parsedTest) : []),
    [parsedTest],
  );

  const parsedAnswerKey = useMemo(() => {
    if (!rawAnswerKey.trim()) return null;
    return parseAnswerKey(rawAnswerKey, parsedTest ?? undefined);
  }, [rawAnswerKey, parsedTest]);

  const matchedKeyCount = useMemo(() => {
    if (!parsedAnswerKey) return 0;
    return allQuestionNumbers.filter(
      (n) => (parsedAnswerKey.entries[n]?.acceptedVariants.length ?? 0) > 0,
    ).length;
  }, [parsedAnswerKey, allQuestionNumbers]);

  const hasAnswerKey = matchedKeyCount > 0;

  const gradingResult = useMemo(() => {
    if (!isChecked || !parsedTest || !parsedAnswerKey || !hasAnswerKey) return null;
    return gradeTest(parsedTest, parsedAnswerKey, userAnswers, gradeOptions);
  }, [isChecked, parsedTest, parsedAnswerKey, hasAnswerKey, userAnswers, gradeOptions]);

  const handleAnswerChange = useCallback((questionNumber: number, value: string) => {
    setUserAnswers((prev) => ({
      ...prev,
      [questionNumber]: value,
    }));
  }, []);

  const handleMultiAnswerChange = useCallback((updates: Record<number, string>) => {
    setUserAnswers((prev) => ({
      ...prev,
      ...updates,
    }));
  }, []);

  const handleOpenAnswerKeyModal = (checkAfter = false) => {
    setPendingCheckOnKeyApply(checkAfter);
    setIsKeyModalOpen(true);
  };

  const handleApplyAnswerKey = (newRawText: string, shouldCheckNow: boolean) => {
    setRawAnswerKey(newRawText);
    setIsKeyModalOpen(false);
    setPendingCheckOnKeyApply(false);
    if (shouldCheckNow && newRawText.trim().length > 0) {
      setIsChecked(true);
      setFilterMode('all');
      scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleClearAnswerKey = () => {
    setRawAnswerKey('');
    setIsChecked(false);
    setFilterMode('all');
  };

  const handleCheckAnswers = () => {
    if (!hasAnswerKey) {
      handleOpenAnswerKeyModal(true);
      return;
    }
    setIsChecked(true);
    setFilterMode('all');
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Auto-cancel two-click retake confirmation after 4 seconds
  useEffect(() => {
    if (!confirmingRetake) return;
    const timer = window.setTimeout(() => setConfirmingRetake(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmingRetake]);

  const handleRetake = () => {
    const hasTypedAnything = Object.values(userAnswers).some((v) => v.trim().length > 0);
    if (hasTypedAnything && !isChecked && !confirmingRetake) {
      setConfirmingRetake(true);
      return;
    }
    setConfirmingRetake(false);
    setUserAnswers({});
    setIsChecked(false);
    setFilterMode('all');
    setActiveQuestionNumber(null);
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleRetryWrongOnly = () => {
    if (!gradingResult) return;
    setUserAnswers((prev) => {
      const next: UserAnswerMap = { ...prev };
      for (const [qNumStr, res] of Object.entries(gradingResult.resultsByQuestion)) {
        const qNum = Number(qNumStr);
        if (res.status === 'incorrect' || res.status === 'unanswered') {
          next[qNum] = '';
        }
      }
      return next;
    });
    setIsChecked(false);
    setFilterMode('all');
  };

  const scrollToAnchor = useCallback((anchorId: string, align: 'center' | 'start') => {
    const feed = scrollContainerRef.current;
    const anchor = feed?.querySelector<HTMLElement>(`#${anchorId}`);
    if (!feed || !anchor) return;

    const feedBounds = feed.getBoundingClientRect();
    const anchorBounds = anchor.getBoundingClientRect();
    const inset = align === 'center' && anchorBounds.height < feed.clientHeight
      ? (feed.clientHeight - anchorBounds.height) / 2
      : 12;

    // Scroll the question list only. scrollIntoView can also move the surrounding panel.
    feed.scrollTo({
      top: feed.scrollTop + anchorBounds.top - feedBounds.top - inset,
      behavior: 'instant',
    });
  }, []);

  const handleJumpToQuestion = useCallback((questionNumber: number) => {
    setActiveQuestionNumber(questionNumber);
    // Ensure filtered view doesn't hide target question
    setFilterMode((currentFilter) => {
      if (currentFilter !== 'all') {
        const target = scrollContainerRef.current?.querySelector(`#question-anchor-${questionNumber}`);
        if (!target) return 'all';
      }
      return currentFilter;
    });

    requestAnimationFrame(() => {
      scrollToAnchor(`question-anchor-${questionNumber}`, 'center');
      const focusable = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-question-input="${questionNumber}"]`,
      );
      if (focusable) {
        focusable.focus({ preventScroll: true });
      }
    });
  }, [scrollToAnchor]);

  const handleJumpToSection = useCallback((sectionIndex: number) => {
    scrollToAnchor(`section-anchor-${sectionIndex}`, 'start');
  }, [scrollToAnchor]);

  const hasVisibleFilteredGroups = useMemo(() => {
    if (!gradingResult || filterMode === 'all') return true;
    return allQuestionNumbers.some((qNum) => {
      const res = gradingResult.resultsByQuestion[qNum];
      if (!res) return false;
      if (filterMode === 'wrong') return res.status === 'incorrect';
      if (filterMode === 'unanswered') return res.status === 'unanswered';
      if (filterMode === 'correct') return res.status === 'correct';
      return true;
    });
  }, [allQuestionNumbers, gradingResult, filterMode]);

  // Loading state
  if (isAnalyzing) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-studio-subtle p-8 text-center text-studio-secondary">
        <div className="mb-3 h-7 w-7 animate-spin rounded-full border-2 border-studio-edge border-t-studio-accent" />
        <p className="text-sm font-semibold text-studio-ink">Analyzing IELTS Document...</p>
        <p className="mt-1 text-xs text-studio-muted max-w-xs">
          Detecting sections, question types, inline blanks, options, and embedded diagrams from{' '}
          <span className="font-medium text-studio-secondary">{filename}</span>
        </p>
      </div>
    );
  }

  // Error state
  if (analyzeError || !parsedTest) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-studio-subtle p-6">
        <div className="max-w-md rounded-xl border border-rose-200 bg-studio-paper p-5 text-center shadow-xs space-y-3">
          <div className="text-sm font-bold text-rose-700">Could Not Analyze Document</div>
          <p className="text-xs text-studio-secondary leading-relaxed">
            {analyzeError || 'Unexpected parser error.'}
          </p>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setAnalyzeRetryCount((c) => c + 1)}
              className="rounded-md bg-studio-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-studio-accent-hover"
            >
              Retry Analysis
            </button>
            {onSwitchToDocument && (
              <button
                type="button"
                onClick={onSwitchToDocument}
                className="rounded-md border border-studio-edge bg-studio-paper px-3 py-1.5 text-xs font-semibold text-studio-secondary hover:bg-studio-subtle"
              >
                Back to Read View
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const warningCount =
    parsedTest.diagnostics.warnings.length +
    parsedTest.diagnostics.reconciledQuestionNumbers.length;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-clip bg-studio-canvas/80 select-text">
      {/* Sticky Header & Controls */}
      <div className="shrink-0 border-b border-studio-line bg-studio-paper shadow-2xs z-20">
        <div className="px-3.5 py-2.5 space-y-2">
          {/* Row 1: Title, Stats & Diagnostics */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <h2
                className="truncate font-studio-heading text-base font-bold tracking-tight text-studio-ink"
                title={parsedTest.title || filename}
              >
                {parsedTest.title || filename}
              </h2>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-studio-muted">
                <span className="font-semibold text-studio-secondary">
                  {allQuestionNumbers.length}{' '}
                  {allQuestionNumbers.length === 1 ? 'question' : 'questions'}
                </span>
                <span>•</span>
                <span>
                  {parsedTest.sections.length}{' '}
                  {parsedTest.sections.length === 1 ? 'section' : 'sections'}
                </span>
                {Object.keys(parsedTest.assets).length > 0 && (
                  <>
                    <span>•</span>
                    <span>
                      {Object.keys(parsedTest.assets).length}{' '}
                      {Object.keys(parsedTest.assets).length === 1 ? 'diagram' : 'diagrams'}
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Subtle Diagnostics Pill */}
            {warningCount > 0 && (
              <button
                type="button"
                onClick={() => setShowDiagnostics((v) => !v)}
                className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10.5px] font-semibold text-amber-800 hover:bg-amber-100 shrink-0"
                title="Inspect parser diagnostics and notes"
              >
                {warningCount} {warningCount === 1 ? 'note' : 'notes'} {showDiagnostics ? '▴' : '▾'}
              </button>
            )}
          </div>

          {/* Expandable Diagnostics Drawer */}
          {showDiagnostics && warningCount > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 space-y-1">
              {parsedTest.diagnostics.reconciledQuestionNumbers.length > 0 && (
                <p>
                  <span className="font-bold">Reconciled slots:</span> Q
                  {parsedTest.diagnostics.reconciledQuestionNumbers.join(', Q')}
                </p>
              )}
              {parsedTest.diagnostics.warnings.map((w, idx) => (
                <p key={idx}>• {w}</p>
              ))}
            </div>
          )}

          {/* Row 2: Action Controls */}
          <div className="relative flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Answer Key Button */}
              <button
                type="button"
                onClick={() => handleOpenAnswerKeyModal(false)}
                className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors ${
                  hasAnswerKey &&
                  allQuestionNumbers.length > 0 &&
                  matchedKeyCount === allQuestionNumbers.length
                    ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                    : hasAnswerKey
                      ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                      : 'border-studio-edge bg-studio-paper text-studio-ink hover:bg-studio-subtle'
                }`}
              >
                {hasAnswerKey
                  ? allQuestionNumbers.length > 0
                    ? `Key: ${matchedKeyCount}/${allQuestionNumbers.length}${
                        matchedKeyCount === allQuestionNumbers.length ? ' ✓' : ''
                      }`
                    : `Key: ${matchedKeyCount} ✓`
                  : 'Set Answer Key'}
              </button>

              {/* Check Answers Button */}
              <button
                type="button"
                disabled={allQuestionNumbers.length === 0}
                onClick={handleCheckAnswers}
                className="rounded-md bg-studio-accent px-3 py-1 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-studio-accent-hover disabled:bg-studio-line disabled:text-studio-muted"
              >
                {isChecked ? 'Checked ✓' : 'Check Answers'}
              </button>

              {/* Retake / Reset Button */}
              <button
                type="button"
                onClick={handleRetake}
                className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors ${
                  confirmingRetake
                    ? 'border-rose-400 bg-rose-600 text-white hover:bg-rose-700'
                    : 'border-studio-line bg-studio-paper text-studio-secondary hover:bg-studio-canvas hover:text-studio-ink'
                }`}
                title="Clear all answers and retake test"
              >
                {confirmingRetake ? 'Confirm Reset?' : 'Retake'}
              </button>
            </div>

            {/* Grading Options Popover */}
            <div ref={optionsPopoverRef} className="ml-auto">
              <button
                type="button"
                onClick={() => setShowOptionsPopover((v) => !v)}
                className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                  showOptionsPopover
                    ? 'border-studio-edge bg-studio-canvas text-studio-ink'
                    : 'border-studio-line bg-studio-subtle text-studio-secondary hover:bg-studio-canvas hover:text-studio-ink'
                }`}
                title="Configure official IELTS grading rules"
              >
                Rules ▾
              </button>

              {showOptionsPopover && (
                <div className="absolute top-full right-0 z-30 mt-1.5 w-64 max-w-full space-y-2.5 rounded-lg border border-studio-line bg-studio-paper p-3 text-xs shadow-lg">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-studio-muted">
                    Grading Rules
                  </div>

                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={gradeOptions.enforceWordLimit}
                      onChange={(e) =>
                        setGradeOptions((prev) => ({
                          ...prev,
                          enforceWordLimit: e.target.checked,
                        }))
                      }
                      className="mt-0.5 rounded border-studio-edge accent-studio-accent"
                    />
                    <span className="leading-snug">
                      <span className="block font-semibold text-studio-ink">
                        Strict word limit
                      </span>
                      <span className="text-[11px] text-studio-muted">
                        Official IELTS rule: answers exceeding the stated limit score 0.
                      </span>
                    </span>
                  </label>

                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={gradeOptions.ignoreArticles}
                      onChange={(e) =>
                        setGradeOptions((prev) => ({
                          ...prev,
                          ignoreArticles: e.target.checked,
                        }))
                      }
                      className="mt-0.5 rounded border-studio-edge accent-studio-accent"
                    />
                    <span className="leading-snug">
                      <span className="block font-semibold text-studio-ink">
                        Ignore leading articles
                      </span>
                      <span className="text-[11px] text-studio-muted">
                        Practice mode: tolerate extra or missing &ldquo;a / an / the&rdquo;.
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Sticky Quick Navigator */}
        <QuickNavigator
          questionNumbers={allQuestionNumbers}
          userAnswers={userAnswers}
          gradingResult={gradingResult}
          activeQuestionNumber={activeQuestionNumber}
          onJumpToQuestion={handleJumpToQuestion}
        />
      </div>

      {/* Main Scrollable Question Feed */}
      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-3.5 py-4">
        <div className="mx-auto max-w-3xl space-y-5">
          {/* Score & Band Summary Banner */}
          {gradingResult && (
            <ScoreSummaryBanner
              result={gradingResult}
              filterMode={filterMode}
              showCorrectAnswers={showCorrectAnswers}
              onFilterChange={setFilterMode}
              onToggleShowCorrectAnswers={() => setShowCorrectAnswers((v) => !v)}
              onRetryWrongOnly={handleRetryWrongOnly}
              onJumpToSection={handleJumpToSection}
            />
          )}

          {/* Document Preamble Blocks */}
          {parsedTest.preambleBlocks.length > 0 && (
            <div className="rounded-xl border border-studio-line bg-studio-paper p-4 shadow-2xs">
              <InlineContentRenderer
                blocks={parsedTest.preambleBlocks}
                assets={parsedTest.assets}
                userAnswers={userAnswers}
                gradingResult={gradingResult}
                answerKeyEntries={parsedAnswerKey?.entries}
                showCorrectAnswers={showCorrectAnswers}
                activeQuestionNumber={activeQuestionNumber}
                onAnswerChange={handleAnswerChange}
                onQuestionFocus={setActiveQuestionNumber}
                onOpenImage={(asset, caption) => setLightboxMedia({ asset, caption })}
              />
            </div>
          )}

          {/* Empty Questions Graceful State (e.g. Speaking Cue Card TXT) */}
          {allQuestionNumbers.length === 0 && (
            <div className="rounded-xl border border-studio-line bg-studio-paper p-6 text-center space-y-2.5 shadow-2xs">
              <p className="text-sm font-bold text-studio-ink">
                No Numbered IELTS Questions Detected
              </p>
              <p className="text-xs text-studio-muted max-w-md mx-auto leading-relaxed">
                This file does not appear to contain numbered Listening/Reading question groups
                (such as <code>Questions 1–10</code> with blanks or options). Import a test DOCX,
                PDF, or TXT to launch interactive practice.
              </p>
              {onSwitchToDocument && (
                <button
                  type="button"
                  onClick={onSwitchToDocument}
                  className="rounded-md border border-studio-edge bg-studio-subtle px-3 py-1.5 text-xs font-semibold text-studio-secondary hover:bg-studio-canvas"
                >
                  Return to Read View
                </button>
              )}
            </div>
          )}

          {/* Filtered Empty State */}
          {gradingResult && !hasVisibleFilteredGroups && (
            <div className="rounded-xl border border-studio-line bg-studio-paper p-6 text-center space-y-2.5 shadow-2xs">
              <p className="text-sm font-bold text-studio-ink">
                No questions match the &ldquo;{filterMode}&rdquo; filter
              </p>
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className="rounded-md bg-studio-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-studio-accent-hover"
              >
                Show All Questions
              </button>
            </div>
          )}

          {/* Sections & Question Groups */}
          {parsedTest.sections.map((section) => {
            // Skip entire section if filtered and none of its groups match
            const sectionHasMatch =
              !gradingResult ||
              filterMode === 'all' ||
              section.groups.some((g) =>
                g.questions.some((q) =>
                  q.questionNumbers.some((n) => {
                    const res = gradingResult.resultsByQuestion[n];
                    if (!res) return false;
                    if (filterMode === 'wrong') return res.status === 'incorrect';
                    if (filterMode === 'unanswered') return res.status === 'unanswered';
                    if (filterMode === 'correct') return res.status === 'correct';
                    return true;
                  }),
                ),
              );

            if (!sectionHasMatch) return null;

            const sectionScore = gradingResult?.sections.find(
              (s) => s.sectionIndex === section.index,
            );

            return (
              <section
                key={section.id}
                id={`section-anchor-${section.index}`}
                className="space-y-3"
              >
                {/* Section Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                  <div className="flex items-baseline gap-2">
                    <h3 className="text-xs font-extrabold uppercase tracking-wider text-studio-secondary">
                      {section.title}
                    </h3>
                    {section.subtitle && (
                      <span className="text-xs font-medium text-studio-muted">
                        — {section.subtitle}
                      </span>
                    )}
                  </div>

                  {sectionScore && (
                    <span className="rounded-full bg-studio-tray/80 px-2 py-0.5 font-mono text-[11px] font-bold text-studio-secondary">
                      {sectionScore.correct} / {sectionScore.graded || sectionScore.totalQuestions}
                    </span>
                  )}
                </div>

                {/* Section Preamble Blocks */}
                {section.preambleBlocks.length > 0 && (
                  <div className="rounded-lg border border-studio-line/80 bg-studio-paper px-4 py-3">
                    <InlineContentRenderer
                      blocks={section.preambleBlocks}
                      assets={parsedTest.assets}
                      userAnswers={userAnswers}
                      gradingResult={gradingResult}
                      answerKeyEntries={parsedAnswerKey?.entries}
                      showCorrectAnswers={showCorrectAnswers}
                      activeQuestionNumber={activeQuestionNumber}
                      onAnswerChange={handleAnswerChange}
                      onQuestionFocus={setActiveQuestionNumber}
                      onOpenImage={(asset, caption) => setLightboxMedia({ asset, caption })}
                    />
                  </div>
                )}

                {/* Question Group Cards */}
                <div className="space-y-3.5">
                  {section.groups.map((group) => (
                    <QuestionGroupCard
                      key={group.id}
                      group={group}
                      assets={parsedTest.assets}
                      userAnswers={userAnswers}
                      gradingResult={gradingResult}
                      answerKey={parsedAnswerKey}
                      filterMode={filterMode}
                      showCorrectAnswers={showCorrectAnswers}
                      activeQuestionNumber={activeQuestionNumber}
                      onAnswerChange={handleAnswerChange}
                      onMultiAnswerChange={handleMultiAnswerChange}
                      onQuestionFocus={setActiveQuestionNumber}
                      onOpenImage={(asset, caption) => setLightboxMedia({ asset, caption })}
                    />
                  ))}
                </div>
              </section>
            );
          })}

          {/* Convenient Footer CTA */}
          {allQuestionNumbers.length > 0 && (
            <div className="flex flex-wrap items-center justify-end gap-3 rounded-lg border border-studio-line bg-studio-paper px-4 py-3 shadow-xs">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRetake}
                  className="rounded-md border border-studio-edge bg-studio-paper px-3 py-1.5 text-xs font-semibold text-studio-secondary hover:bg-studio-subtle"
                >
                  Retake Test
                </button>
                <button
                  type="button"
                  onClick={handleCheckAnswers}
                  className="rounded-md bg-studio-accent px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-studio-accent-hover"
                >
                  {isChecked ? 'Scroll to Score' : 'Check Answers'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Answer Key Import / Paste Modal */}
      {isKeyModalOpen && (
        <AnswerKeyModal
          parsedTest={parsedTest}
          initialRawText={rawAnswerKey}
          checkAfterApply={pendingCheckOnKeyApply}
          onApply={handleApplyAnswerKey}
          onClear={handleClearAnswerKey}
          onClose={() => {
            setIsKeyModalOpen(false);
            setPendingCheckOnKeyApply(false);
          }}
        />
      )}

      {/* Diagram / Map Zoom Lightbox */}
      {lightboxMedia && (
        <ImageLightbox
          url={lightboxMedia.asset.url}
          altText={lightboxMedia.asset.altText}
          caption={lightboxMedia.caption}
          onClose={() => setLightboxMedia(null)}
        />
      )}
    </div>
  );
};
