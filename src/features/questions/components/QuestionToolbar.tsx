import React from 'react';
import type { AnnotationType, DocumentFormat, ViewerMode } from '../types';

interface QuestionToolbarProps {
  format?: DocumentFormat;
  currentPage: number;
  numPages: number;
  zoom: number;
  mode: ViewerMode;
  onPageChange: (newPage: number) => void;
  onZoomChange: (newZoom: number) => void;
  onModeChange: (newMode: ViewerMode) => void;
  // Annotation specific
  activeAnnotationType?: AnnotationType;
  activeColor?: string;
  onAnnotationTypeChange?: (type: AnnotationType) => void;
  onColorChange?: (color: string) => void;
  onSaveAnnotations?: () => void;
  onClearAnnotations?: () => void;
  isSaving?: boolean;
  hasUnsavedChanges?: boolean;
}

const ANNOTATION_COLORS = [
  { name: 'Yellow', hex: '#fef08a' }, // yellow-200
  { name: 'Green', hex: '#bbf7d0' },  // green-200
  { name: 'Blue', hex: '#bae6fd' },   // sky-200
  { name: 'Coral', hex: '#fecdd3' },  // rose-200
  { name: 'Orange', hex: '#fed7aa' }, // orange-200
];

export const QuestionToolbar: React.FC<QuestionToolbarProps> = ({
  format,
  currentPage,
  numPages,
  zoom,
  mode,
  onPageChange,
  onZoomChange,
  onModeChange,
  activeAnnotationType = 'Highlight',
  activeColor = '#fef08a',
  onAnnotationTypeChange,
  onColorChange,
  onSaveAnnotations,
  onClearAnnotations,
  isSaving = false,
  hasUnsavedChanges = false,
}) => {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700">
      {/* Left: View Mode & Format Badge */}
      <div className="flex items-center gap-2">
        {format && (
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider ${
              format.toLowerCase() === 'pdf'
                ? 'bg-rose-100 text-rose-700 border border-rose-200'
                : format.toLowerCase() === 'docx'
                  ? 'bg-blue-100 text-blue-700 border border-blue-200'
                  : 'bg-emerald-100 text-emerald-700 border border-emerald-200'
            }`}
          >
            {format}
          </span>
        )}

        <div className="flex rounded-md border border-zinc-200 bg-white p-0.5 shadow-xs">
          <button
            type="button"
            onClick={() => onModeChange('view')}
            className={`rounded px-2 py-1 font-medium transition-colors ${
              mode === 'view'
                ? 'bg-zinc-800 text-white shadow-xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            Read
          </button>
          {format?.toLowerCase() === 'pdf' && (
            <button
              type="button"
              onClick={() => onModeChange('annotate')}
              className={`rounded px-2 py-1 font-medium transition-colors ${
                mode === 'annotate'
                  ? 'bg-zinc-800 text-white shadow-xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              Annotate
            </button>
          )}
          <button
            type="button"
            onClick={() => onModeChange('edit-prompt')}
            className={`rounded px-2 py-1 font-medium transition-colors ${
              mode === 'edit-prompt'
                ? 'bg-zinc-800 text-white shadow-xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            Cue Card
          </button>
        </div>
      </div>

      {/* Middle: Annotation Drawing Tools (only visible in annotate mode for PDF) */}
      {mode === 'annotate' && format?.toLowerCase() === 'pdf' && (
        <div className="flex items-center gap-2 bg-white px-2 py-1 rounded-md border border-zinc-200 shadow-xs">
          <span className="text-[11px] font-semibold text-zinc-500 uppercase">Tool:</span>
          {(['Highlight', 'Ink', 'Text'] as AnnotationType[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => onAnnotationTypeChange?.(t)}
              className={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
                activeAnnotationType === t
                  ? 'bg-amber-100 text-amber-900 border border-amber-300 font-semibold'
                  : 'text-zinc-600 hover:bg-zinc-100'
              }`}
            >
              {t === 'Highlight' ? 'Marker' : t === 'Ink' ? 'Pen' : 'Note'}
            </button>
          ))}

          {/* Color palette */}
          <div className="flex items-center gap-1 border-l border-zinc-200 pl-2">
            {ANNOTATION_COLORS.map((c) => (
              <button
                key={c.hex}
                type="button"
                title={c.name}
                onClick={() => onColorChange?.(c.hex)}
                style={{ backgroundColor: c.hex }}
                className={`h-4 w-4 rounded-full border transition-transform ${
                  activeColor === c.hex
                    ? 'scale-125 border-zinc-900 ring-1 ring-zinc-400'
                    : 'border-zinc-300 hover:scale-110'
                }`}
              />
            ))}
          </div>

          {onClearAnnotations && (
            <button
              type="button"
              onClick={onClearAnnotations}
              className="border-l border-zinc-200 pl-2 text-zinc-500 hover:text-red-600"
              title="Clear all page annotations"
            >
              Clear
            </button>
          )}

          {onSaveAnnotations && (
            <button
              type="button"
              onClick={onSaveAnnotations}
              disabled={isSaving}
              className={`ml-1 rounded px-2 py-0.5 font-semibold transition-colors ${
                hasUnsavedChanges
                  ? 'bg-amber-600 text-white hover:bg-amber-700 shadow-xs animate-pulse'
                  : 'bg-zinc-200 text-zinc-600 hover:bg-zinc-300'
              }`}
            >
              {isSaving ? 'Saving...' : hasUnsavedChanges ? 'Save Changes' : 'Saved'}
            </button>
          )}
        </div>
      )}

      {/* Right: Page Navigation & Zoom Controls */}
      <div className="flex items-center gap-2">
        {numPages > 1 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onPageChange(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
              className="rounded px-1.5 py-0.5 text-zinc-600 hover:bg-zinc-200 disabled:opacity-40"
              title="Previous Page"
            >
              ◀
            </button>
            <div className="flex items-center gap-1 font-mono text-[11px] text-zinc-600">
              <input
                type="number"
                min={1}
                max={numPages}
                value={currentPage}
                onChange={(e) => {
                  const val = parseInt(e.target.value, 10);
                  if (!isNaN(val) && val >= 1 && val <= numPages) {
                    onPageChange(val);
                  }
                }}
                className="w-8 rounded border border-zinc-300 bg-white px-1 py-0.5 text-center text-[11px] font-semibold text-zinc-800 focus:border-amber-500 focus:outline-none"
                title="Jump to Page"
              />
              <span>/ {numPages}</span>
            </div>
            <button
              type="button"
              onClick={() => onPageChange(Math.min(numPages, currentPage + 1))}
              disabled={currentPage >= numPages}
              className="rounded px-1.5 py-0.5 text-zinc-600 hover:bg-zinc-200 disabled:opacity-40"
              title="Next Page"
            >
              ▶
            </button>
          </div>
        )}

        {/* Zoom */}
        <div className="flex items-center gap-1 border-l border-zinc-200 pl-2">
          <button
            type="button"
            onClick={() => onZoomChange(Math.max(0.5, zoom - 0.15))}
            className="rounded px-1.5 py-0.5 font-bold hover:bg-zinc-200"
            title="Zoom Out"
          >
            -
          </button>
          <span className="w-10 text-center font-mono text-[11px] text-zinc-600">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => onZoomChange(Math.min(2.5, zoom + 0.15))}
            className="rounded px-1.5 py-0.5 font-bold hover:bg-zinc-200"
            title="Zoom In"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => onZoomChange(1.0)}
            className="rounded px-1 py-0.5 text-[10px] text-zinc-500 hover:text-zinc-800"
            title="Reset Zoom (100%)"
          >
            100%
          </button>
        </div>
      </div>
    </div>
  );
};
