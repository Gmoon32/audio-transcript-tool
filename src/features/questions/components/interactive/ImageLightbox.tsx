import React, { useEffect, useState } from 'react';

interface ImageLightboxProps {
  url: string;
  altText?: string;
  caption?: string;
  onClose: () => void;
}

export type LightboxShortcutAction = 'close' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | null;

export interface LightboxKeyEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target?: unknown;
}

function isEditableElementLike(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  const ceAttr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (ceAttr !== null && ceAttr.toLowerCase() !== 'false') return true;
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select')) return true;
    const closestEditable = el.closest('[contenteditable]') as
      | { getAttribute?: (name: string) => string | null }
      | null;
    if (closestEditable) {
      const val = closestEditable.getAttribute?.('contenteditable');
      if (val !== 'false') return true;
    }
  }
  return false;
}

export function resolveLightboxShortcutAction(e: LightboxKeyEventLike): LightboxShortcutAction {
  if (e.defaultPrevented || e.isComposing || e.altKey) {
    return null;
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
  if (isEditableElementLike(e.target) || isEditableElementLike(activeElement)) {
    return null;
  }

  const hasPrimaryModifier = Boolean(e.metaKey || e.ctrlKey);
  if (e.key === 'Escape' && !hasPrimaryModifier) {
    return 'close';
  }
  if (e.key === '+' || e.key === '=') {
    return 'zoom-in';
  }
  if (e.key === '-' || (hasPrimaryModifier && e.key === '_')) {
    return 'zoom-out';
  }
  if (e.key === '0') {
    return 'zoom-reset';
  }
  return null;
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
      const action = resolveLightboxShortcutAction(e);
      if (!action) return;

      if (e.metaKey || e.ctrlKey || action === 'close') {
        e.preventDefault();
      }

      if (action === 'close') {
        onClose();
      } else if (action === 'zoom-in') {
        setScale((prev) => Math.min(2.5, Number((prev + 0.25).toFixed(2))));
      } else if (action === 'zoom-out') {
        setScale((prev) => Math.max(0.75, Number((prev - 0.25).toFixed(2))));
      } else if (action === 'zoom-reset') {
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
