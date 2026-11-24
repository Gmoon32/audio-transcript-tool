import React from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Trash2,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { DocumentMetadata } from '../types';

interface QuestionToolbarProps {
  documents: DocumentMetadata[];
  activeDoc: DocumentMetadata;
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
  'flex h-8 w-8 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] transition-all hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:translate-y-0';

export const QuestionToolbar: React.FC<QuestionToolbarProps> = ({
  documents,
  activeDoc,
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
  const showPdfPagination = formatLower === 'pdf' && numPages > 1;
  const hasMultipleDocs = documents.length > 1;

  return (
    <div className="shrink-0 border-b border-[#E4E0D8] bg-[#FAF8F5]">
      {/* Dedicated Document Tab Strip when multiple documents are open */}
      {hasMultipleDocs && (
        <div
          role="tablist"
          aria-label="Open documents"
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b border-[#E4E0D8] bg-[#ECE9E2]/55 px-3 py-1.5"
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
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E05A3A] ${
                  isActive
                    ? 'border-[#D8D3C8] bg-[#FFFFFF] text-[#1D1C1A] shadow-[0_1px_0_0_#D8D3C8]'
                    : 'border-transparent text-[#5C5852] hover:bg-[#FFFFFF]/70 hover:text-[#1D1C1A]'
                }`}
              >
                <FileText
                  className={`h-3.5 w-3.5 shrink-0 ${
                    isActive ? 'text-[#E05A3A]' : 'text-[#8A847A]'
                  }`}
                  strokeWidth={1.75}
                />
                <span className="max-w-[180px] truncate">{doc.originalFilename}</span>
                <span
                  className={`rounded px-1 py-0.5 text-[10px] font-semibold uppercase ${
                    isActive
                      ? 'bg-[#FEF2EE] text-[#C94B2D]'
                      : 'bg-[#E4E0D8]/60 text-[#5C5852]'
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
      <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        {/* Left: Filename + Format Tag */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="h-4 w-4 shrink-0 text-[#5C5852]" strokeWidth={1.75} />
          <span
            className="truncate text-[14px] font-medium text-[#1D1C1A]"
            title={activeDoc.originalFilename}
          >
            {activeDoc.originalFilename}
          </span>
          <span className="shrink-0 rounded-md border border-[#E4E0D8] bg-[#F4F2ED] px-1.5 py-0.5 text-[11px] font-medium uppercase text-[#5C5852]">
            {activeDoc.format}
          </span>
        </div>

        {/* Right: Format-Relevant Controls ONLY */}
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {showPdfPagination && (
            <div className="mr-1 flex items-center gap-1 border-r border-[#E4E0D8] pr-2">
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
              <span className="whitespace-nowrap px-1.5 text-[12px] font-medium tabular-nums text-[#5C5852]">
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
          <div className="flex items-center gap-1">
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
              className="h-8 rounded-lg px-2 text-[12px] font-medium tabular-nums text-[#5C5852] transition-colors hover:bg-[#F5F2EB] hover:text-[#1D1C1A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E05A3A]"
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
          </div>

          <div className="ml-1 flex items-center gap-1 border-l border-[#E4E0D8] pl-2">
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
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] transition-all hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#C93B2B] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E05A3A]"
            >
              <Trash2 className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
