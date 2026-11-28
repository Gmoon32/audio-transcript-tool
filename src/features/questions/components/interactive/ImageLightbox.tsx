import React, { useEffect, useState } from 'react';

interface ImageLightboxProps {
  url: string;
  altText?: string;
  caption?: string;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  url,
  altText,
  caption,
  onClose,
}) => {
  const [scale, setScale] = useState<number>(1);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === '+' || e.key === '=') {
        setScale((prev) => Math.min(2.5, Number((prev + 0.25).toFixed(2))));
      } else if (e.key === '-') {
        setScale((prev) => Math.max(0.75, Number((prev - 0.25).toFixed(2))));
      } else if (e.key === '0') {
        setScale(1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={altText || 'Expanded diagram preview'}
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col bg-studio-ink/85 backdrop-blur-xs p-4 sm:p-6"
    >
      {/* Top Bar */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="mx-auto mb-3 flex w-full max-w-5xl items-center justify-between gap-3 rounded-lg bg-studio-accent/90 px-4 py-2 text-xs text-studio-canvas border border-studio-secondary/80"
      >
        <div className="truncate font-medium text-zinc-100">
          {altText || 'Map / Diagram Preview'}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.75, Number((s - 0.25).toFixed(2))))}
            className="rounded bg-studio-accent-hover px-2 py-1 font-bold hover:bg-studio-secondary"
            title="Zoom Out (-)"
          >
            -
          </button>
          <span className="w-11 text-center font-mono text-[11px] text-studio-canvas">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.5, Number((s + 0.25).toFixed(2))))}
            className="rounded bg-studio-accent-hover px-2 py-1 font-bold hover:bg-studio-secondary"
            title="Zoom In (+)"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setScale(1)}
            className="rounded bg-studio-accent-hover px-2 py-1 text-[11px] hover:bg-studio-secondary"
            title="Reset Zoom (0)"
          >
            Fit
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ml-2 rounded bg-studio-secondary px-2.5 py-1 font-semibold text-white hover:bg-zinc-600"
          >
            Close (Esc)
          </button>
        </div>
      </div>

      {/* Image Canvas */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="mx-auto flex-1 w-full max-w-5xl overflow-auto rounded-lg bg-studio-paper/95 p-4 shadow-2xl"
      >
        <div className="flex min-h-full items-center justify-center">
          <img
            src={url}
            alt={altText || 'Diagram'}
            style={
              scale !== 1
                ? {
                    width: `${Math.round(scale * 100)}%`,
                    maxWidth: 'none',
                  }
                : undefined
            }
            className="max-w-full h-auto rounded object-contain transition-all duration-150"
          />
        </div>
      </div>

      {caption && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mx-auto mt-3 max-w-3xl rounded-md bg-studio-accent/90 px-4 py-2 text-center text-xs text-studio-canvas border border-studio-secondary/80 select-text"
        >
          {caption}
        </div>
      )}
    </div>
  );
};
