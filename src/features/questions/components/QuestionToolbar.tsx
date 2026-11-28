import React from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Trash2,
  Upload,
  ZoomIn,
  ZoomOut,
} from '../../../ui/icons';
import type { DocumentMetadata } from '../types';

interface QuestionToolbarProps {
  documents: DocumentMetadata[];
  activeDoc: DocumentMetadata;
  answerView: boolean;
  onAnswerViewChange: (answerView: boolean) => void;
  onSelectDoc: (docId: string) => void;
  currentPage: number;
  numPages: number;
  zoom: number;
  onPageChange: (newPage: number) => void;
  onZoomChange: (newZoom: number) => void;
  onImportClick: () => void;
  onRemoveDoc: (docId: string) => void;
}

const KEYCAP_ICON_BTN =
  'flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] motion-safe:transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:translate-y-0';

export const QuestionToolbar: React.FC<QuestionToolbarProps> = ({
  documents,
  activeDoc,
  answerView,
  onAnswerViewChange,
  onSelectDoc,
  currentPage,
  numPages,
  zoom,
  onPageChange,
  onZoomChange,
  onImportClick,
  onRemoveDoc,
}) => {
  const formatLower = activeDoc.format.toLowerCase();
  const showPdfPagination = !answerView && formatLower === 'pdf' && numPages > 1;
  const hasMultipleDocs = documents.length > 1;

  return (
    <div className="question-toolbar shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
      {/* Dedicated Document Tab Strip when multiple documents are open */}
      {hasMultipleDocs && (
        <div
          role="tablist"
          aria-label="Open documents"
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-tray)]/55 px-3 py-1.5"
        >
          {documents.map((doc) => {
            const isActive = doc.id === activeDoc.id;
            return (
              <button
                key={doc.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectDoc(doc.id)}
                title={doc.originalFilename}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium motion-safe:transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                  isActive
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]/70 hover:text-[var(--text-primary)]'
                }`}
              >
                <FileText
                  className={`h-3.5 w-3.5 shrink-0 ${
                    isActive ? 'text-[var(--accent-primary)]' : 'text-[var(--text-muted)]'
                  }`}
                  strokeWidth={1.75}
                />
                <span className="max-w-[180px] truncate">{doc.originalFilename}</span>
                <span
                  className={`rounded px-1 py-0.5 text-[10px] font-semibold uppercase ${
                    isActive
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-hover)]'
                      : 'bg-[var(--border-subtle)]/60 text-[var(--text-secondary)]'
                  }`}
                >
                  {doc.format}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Primary Controls Row */}
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5">
        {/* Left: Filename + Format Tag */}
        <div className="question-toolbar-filename flex min-w-0 items-center gap-2">
          <FileText className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" strokeWidth={1.75} />
          <span
            className="truncate text-[14px] font-medium text-[var(--text-primary)]"
            title={activeDoc.originalFilename}
          >
            {activeDoc.originalFilename}
          </span>
          <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[11px] font-medium uppercase text-[var(--text-secondary)]">
            {activeDoc.format}
          </span>
        </div>

        {/* Right: Format-Relevant Controls ONLY */}
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1">
          <div
            role="group"
            aria-label="Document view"
            className="flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-tray)] p-0.5"
          >
            {['Read', 'Answer View'].map((label, index) => {
              const selected = answerView === (index === 1);
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onAnswerViewChange(index === 1)}
                  className={`rounded-md border px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                    selected
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-hover)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {showPdfPagination && (
            <div className="mr-1 flex items-center gap-1 border-r border-[var(--border-subtle)] pr-2">
              <button
                type="button"
                onClick={() => onPageChange(Math.max(1, currentPage - 1))}
                disabled={currentPage <= 1}
                aria-label="Previous page"
                title="Previous page"
                className={KEYCAP_ICON_BTN}
              >
                <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <span className="whitespace-nowrap px-1.5 text-[12px] font-medium tabular-nums text-[var(--text-secondary)]">
                Page {currentPage} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => onPageChange(Math.min(numPages, currentPage + 1))}
                disabled={currentPage >= numPages}
                aria-label="Next page"
                title="Next page"
                className={KEYCAP_ICON_BTN}
              >
                <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          )}

          {/* Zoom Controls (PDF, DOCX, TXT) */}
          {!answerView && <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onZoomChange(Math.max(0.5, Number((zoom - 0.15).toFixed(2))))}
              aria-label="Zoom out"
              title="Zoom out"
              className={KEYCAP_ICON_BTN}
            >
              <ZoomOut className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={() => onZoomChange(1.0)}
              aria-label="Reset zoom to 100%"
              title="Reset zoom (100%)"
              className="h-8 rounded-lg px-2 text-[12px] font-medium tabular-nums text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => onZoomChange(Math.min(2.5, Number((zoom + 0.15).toFixed(2))))}
              aria-label="Zoom in"
              title="Zoom in"
              className={KEYCAP_ICON_BTN}
            >
              <ZoomIn className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>}

          <div className="ml-1 flex items-center gap-1 border-l border-[var(--border-subtle)] pl-2">
            <button
              type="button"
              onClick={onImportClick}
              aria-label="Import document"
              title="Import document"
              data-testid="toolbar-import-document-btn"
              className={KEYCAP_ICON_BTN}
            >
              <Upload className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={() => onRemoveDoc(activeDoc.id)}
              aria-label="Remove document"
              title="Remove document"
              data-testid="remove-document-btn"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] motion-safe:transition-colors hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#C93B2B] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <Trash2 className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
