import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  extractAnswerKeyTextFromDocx,
  parseAnswerKey,
  type ParsedTest,
} from '../../parser';
import { getAllQuestionNumbers } from './storage';

interface AnswerKeyModalProps {
  parsedTest: ParsedTest;
  initialRawText: string;
  checkAfterApply?: boolean;
  onApply: (rawText: string, shouldCheckNow: boolean) => void;
  onClear: () => void;
  onClose: () => void;
}

const SAMPLE_PLACEHOLDER = `1. đáp án 1
2. đáp án 2
3. đáp án 3
...
18. B
19. G
20. E
25-26. B, D
40. Đáp án 40`;

export const AnswerKeyModal: React.FC<AnswerKeyModalProps> = ({
  parsedTest,
  initialRawText,
  checkAfterApply = false,
  onApply,
  onClear,
  onClose,
}) => {
  const [draftText, setDraftText] = useState<string>(initialRawText);
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isReadingFile, setIsReadingFile] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [showPreviewTable, setShowPreviewTable] = useState<boolean>(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const readingFileRef = useRef(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const expectedNumbers = useMemo(() => getAllQuestionNumbers(parsedTest), [parsedTest]);
  const expectedSet = useMemo(() => new Set(expectedNumbers), [expectedNumbers]);

  const parsedPreview = useMemo(() => {
    return parseAnswerKey(draftText, parsedTest);
  }, [draftText, parsedTest]);

  const sortedEntries = useMemo(() => {
    return Object.values(parsedPreview.entries).sort(
      (a, b) => a.questionNumber - b.questionNumber,
    );
  }, [parsedPreview.entries]);

  const missingNumbers = useMemo(() => {
    return expectedNumbers.filter((n) => !parsedPreview.entries[n]?.acceptedVariants.length);
  }, [expectedNumbers, parsedPreview.entries]);
  const matchedCount = expectedNumbers.length - missingNumbers.length;

  const extraCount = useMemo(() => {
    if (expectedSet.size === 0) return 0;
    return sortedEntries.filter((e) => !expectedSet.has(e.questionNumber)).length;
  }, [expectedSet, sortedEntries]);

  const processKeyFile = async (file: File) => {
    if (readingFileRef.current) return;
    setUploadError(null);
    const lower = file.name.toLowerCase();
    const isDocx = lower.endsWith('.docx');
    const isText = lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.text');

    if (!isDocx && !isText) {
      setUploadError('Please upload a .txt, .md, or .docx answer key file.');
      return;
    }

    readingFileRef.current = true;
    setIsReadingFile(true);
    try {
      let extracted = '';
      if (isDocx) {
        const buf = await file.arrayBuffer();
        extracted = await extractAnswerKeyTextFromDocx(new Uint8Array(buf));
      } else {
        extracted = await file.text();
      }

      if (!extracted.trim()) {
        setUploadError(`"${file.name}" did not contain readable text.`);
      } else {
        setDraftText(extracted);
        setUploadedFilename(file.name);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setUploadError(`Could not read "${file.name}": ${msg}`);
    } finally {
      readingFileRef.current = false;
      setIsReadingFile(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processKeyFile(file);
    e.target.value = '';
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await processKeyFile(file);
    }
  };

  const handleClearClick = () => {
    setDraftText('');
    setUploadedFilename(null);
    setUploadError(null);
    onClear();
  };

  const totalExpected = expectedNumbers.length;
  const allMatched = totalExpected > 0 && matchedCount === totalExpected;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="answer-key-modal-title"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-studio-ink/60 backdrop-blur-xs p-3 sm:p-6 select-text"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-studio-line bg-studio-paper shadow-2xl"
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-studio-line bg-studio-subtle px-5 py-3.5">
          <div>
            <h2 id="answer-key-modal-title" className="font-studio-heading text-base font-bold text-studio-ink">
              Import or Paste Answer Key
            </h2>
            <p className="mt-0.5 text-xs text-studio-muted">
              Supports <code className="font-mono text-studio-secondary">1. đáp án 1</code>, ranges{' '}
              <code className="font-mono text-studio-secondary">25-26. B, D</code>, alternatives{' '}
              <code className="font-mono text-studio-secondary">canteen / cafeteria</code>, and optional{' '}
              <code className="font-mono text-studio-secondary">(the) park</code>.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-2 py-1 text-xs font-semibold text-studio-muted hover:bg-studio-tray hover:text-studio-ink"
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {checkAfterApply && (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              <span className="font-bold text-amber-600 shrink-0">Ready to grade:</span>
              <span>
                Upload or paste the answer key below, then click{' '}
                <strong>Apply &amp; Check Answers</strong> to calculate your score and IELTS Band.
              </span>
            </div>
          )}

          {/* File Upload Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border-2 border-dashed px-4 py-3 transition-colors ${
              isDragging
                ? 'border-studio-accent bg-studio-accent-soft'
                : 'border-studio-line bg-studio-subtle/60 hover:border-studio-edge'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.md,.text,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={handleFileChange}
              className="hidden"
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-studio-ink">
                {isReadingFile
                  ? 'Extracting answer key...'
                  : uploadedFilename
                    ? `Loaded: ${uploadedFilename}`
                    : 'Upload answer key file (.txt, .md, or .docx)'}
              </p>
              <p className="text-[11px] text-studio-muted">
                Drag and drop a file here, or pick one from your computer
              </p>
            </div>
            <button
              type="button"
              disabled={isReadingFile}
              onClick={() => fileInputRef.current?.click()}
              className="rounded-md border border-studio-edge bg-studio-paper px-3 py-1.5 text-xs font-semibold text-studio-ink shadow-xs hover:bg-studio-subtle disabled:opacity-50"
            >
              {isReadingFile ? 'Reading...' : 'Choose File'}
            </button>
          </div>

          {uploadError && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              {uploadError}
            </div>
          )}

          {/* Direct Paste Textarea */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                htmlFor="answer-key-textarea"
                className="text-xs font-semibold text-studio-secondary"
              >
                Answer Key Text
              </label>
              {draftText.trim().length > 0 && (
                <button
                  type="button"
                  disabled={isReadingFile}
                  onClick={() => {
                    setDraftText('');
                    setUploadedFilename(null);
                  }}
                  className="text-[11px] font-medium text-studio-muted hover:text-rose-600"
                >
                  Clear text
                </button>
              )}
            </div>
            <textarea
              id="answer-key-textarea"
              value={draftText}
              readOnly={isReadingFile}
              onChange={(e) => setDraftText(e.target.value)}
              rows={8}
              placeholder={SAMPLE_PLACEHOLDER}
              spellCheck={false}
              className="w-full resize-y rounded-lg border border-studio-edge bg-studio-paper p-3 font-mono text-xs leading-relaxed text-studio-ink placeholder:text-studio-muted focus:border-studio-accent focus:outline-none focus:ring-2 focus:ring-studio-accent/20"
            />
          </div>

          {/* Live Instant Parse Preview */}
          <div className="rounded-lg border border-studio-line bg-studio-subtle/70 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-studio-line bg-studio-paper px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-studio-ink">Live Parse Preview</span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold border ${
                    allMatched
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : matchedCount > 0
                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                        : 'bg-studio-canvas text-studio-secondary border-studio-line'
                  }`}
                >
                  {totalExpected > 0
                    ? `${matchedCount} / ${totalExpected} questions matched`
                    : `${sortedEntries.length} answers parsed`}
                </span>
                {extraCount > 0 && (
                  <span className="rounded-full bg-studio-canvas px-2 py-0.5 text-[11px] font-medium text-studio-secondary border border-studio-line">
                    +{extraCount} extra
                  </span>
                )}
              </div>

              {sortedEntries.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowPreviewTable((v) => !v)}
                  className="text-[11px] font-semibold text-studio-secondary hover:text-studio-ink"
                >
                  {showPreviewTable ? 'Hide table' : 'Show table'}
                </button>
              )}
            </div>

            {/* Missing questions hint */}
            {draftText.trim().length > 0 &&
              missingNumbers.length > 0 &&
              missingNumbers.length <= 15 && (
                <div className="border-b border-studio-line bg-amber-50/50 px-3.5 py-1.5 text-[11px] text-amber-800">
                  <span className="font-semibold">Missing keys for Q:</span>{' '}
                  <span className="font-mono">{missingNumbers.join(', ')}</span>
                </div>
              )}

            {/* Warnings & Unparsed Lines */}
            {(parsedPreview.parseWarnings.length > 0 ||
              parsedPreview.unparsedLines.length > 0) && (
              <div className="border-b border-studio-line bg-rose-50/60 px-3.5 py-2 space-y-1 text-[11px] text-rose-800">
                {parsedPreview.parseWarnings.map((w, idx) => (
                  <p key={`w-${idx}`}>• {w}</p>
                ))}
                {parsedPreview.unparsedLines.length > 0 && (
                  <div>
                    <p className="font-semibold">
                      Unparsed lines ({parsedPreview.unparsedLines.length}):
                    </p>
                    <ul className="mt-0.5 max-h-20 overflow-y-auto font-mono text-[10px] text-rose-700 space-y-0.5">
                      {parsedPreview.unparsedLines.slice(0, 8).map((u) => (
                        <li key={`u-${u.lineNumber}`} className="truncate">
                          Line {u.lineNumber}: {u.text}
                        </li>
                      ))}
                      {parsedPreview.unparsedLines.length > 8 && (
                        <li>...and {parsedPreview.unparsedLines.length - 8} more</li>
                      )}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* Parsed Entries Table */}
            {sortedEntries.length === 0 ? (
              <div className="px-4 py-5 text-center text-xs text-studio-muted">
                Paste or upload an answer key above to see matched answers here instantly.
              </div>
            ) : (
              showPreviewTable && (
                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="sticky top-0 bg-studio-canvas text-[11px] uppercase tracking-wider text-studio-muted">
                      <tr>
                        <th className="px-3 py-1.5 font-semibold w-14">Q#</th>
                        <th className="px-3 py-1.5 font-semibold">Accepted Answer(s)</th>
                        <th className="px-3 py-1.5 font-semibold w-28">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200/80 bg-studio-paper">
                      {sortedEntries.map((entry) => {
                        const inDocument = expectedSet.has(entry.questionNumber);
                        const isMatched = inDocument && entry.acceptedVariants.length > 0;
                        return (
                          <tr key={entry.questionNumber} className="hover:bg-studio-subtle">
                            <td className="px-3 py-1.5 font-mono font-bold text-studio-secondary">
                              {entry.questionNumber}
                            </td>
                            <td className="px-3 py-1.5 text-studio-ink">
                              <span className="font-medium">
                                {entry.acceptedVariants.join(' / ') || entry.rawText}
                              </span>
                              {entry.acceptedVariants.length > 1 && (
                                <span className="ml-1.5 rounded bg-studio-canvas px-1.5 py-0.5 text-[10px] text-studio-secondary">
                                  {entry.acceptedVariants.length} variants
                                </span>
                              )}
                              {entry.groupId && (
                                <span className="ml-1.5 rounded bg-purple-50 px-1.5 py-0.5 text-[10px] font-semibold text-purple-700 border border-purple-200">
                                  any order
                                </span>
                              )}
                              {entry.explanation && (
                                <span className="ml-1.5 text-[11px] text-studio-muted italic">
                                  ({entry.explanation})
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-1.5">
                              {isMatched ? (
                                <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 border border-emerald-200">
                                  Matched
                                </span>
                              ) : (
                                <span className="inline-flex items-center rounded-full bg-studio-canvas px-2 py-0.5 text-[10px] font-medium text-studio-muted">
                                  {inDocument ? 'No answer' : 'Extra'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-studio-line bg-studio-subtle px-5 py-3">
          <div>
            {initialRawText.trim().length > 0 && (
              <button
                type="button"
                disabled={isReadingFile}
                onClick={handleClearClick}
                className="rounded-md px-3 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 transition-colors"
              >
                Clear Key
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-studio-edge bg-studio-paper px-3.5 py-1.5 text-xs font-semibold text-studio-secondary hover:bg-studio-subtle transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isReadingFile || matchedCount === 0}
              onClick={() => onApply(draftText, checkAfterApply)}
              className="rounded-md bg-studio-accent px-4 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-studio-accent-hover disabled:bg-studio-line disabled:text-studio-muted"
            >
              {checkAfterApply ? 'Apply & Check Answers' : 'Apply Answer Key'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
