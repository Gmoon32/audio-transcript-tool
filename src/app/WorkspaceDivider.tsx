import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { GripVertical } from '../ui/icons';

const MIN_SPLIT_PERCENT = 28;
const MAX_SPLIT_PERCENT = 72;
export const DEFAULT_SPLIT_PERCENT = 50;

export function clampSplitPercent(value: number): number {
  return Math.max(MIN_SPLIT_PERCENT, Math.min(MAX_SPLIT_PERCENT, Math.round(value * 10) / 10));
}

interface WorkspaceDividerProps {
  percent: number;
  onResize: (percent: number) => void;
}

export function WorkspaceDivider({ percent, onResize }: WorkspaceDividerProps) {
  const previewRef = useRef<HTMLDivElement>(null);
  const badgeRef = useRef<HTMLDivElement>(null);
  const cancelDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cancelDragRef.current?.(), []);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || cancelDragRef.current) return;

    const rail = event.currentTarget;
    const workspace = rail.parentElement;
    const preview = previewRef.current;
    const badge = badgeRef.current;
    if (!workspace || !preview || !badge) return;

    const bounds = workspace.getBoundingClientRect();
    if (bounds.width <= 0) return;
    const railBounds = rail.getBoundingClientRect();
    const railCenter = railBounds.left + railBounds.width / 2;
    const minPanel = Number.parseFloat(getComputedStyle(workspace).getPropertyValue('--split-panel-min')) || 0;
    const minOffset = Math.max(bounds.width * MIN_SPLIT_PERCENT / 100, minPanel + railBounds.width / 2);
    const maxOffset = Math.min(bounds.width * MAX_SPLIT_PERCENT / 100, bounds.width - minPanel - railBounds.width / 2);
    if (minOffset > maxOffset) return;

    event.preventDefault();
    const pointerId = event.pointerId;
    const initialX = event.clientX;
    const grabOffset = initialX - railCenter;
    const { cursor, userSelect, webkitUserSelect } = document.body.style;
    let latestX = initialX;
    let frame: number | null = null;
    let displayedPercent = -1;
    let displayedOffset = railCenter - bounds.left;

    const getOffset = (clientX: number) =>
      Math.max(minOffset, Math.min(maxOffset, clientX - grabOffset - bounds.left));

    // Resize the grid directly. Keep React and the saved split out of pointer movement.
    const drawPreview = () => {
      frame = null;
      const offset = getOffset(latestX);
      if (offset !== displayedOffset) {
        displayedOffset = offset;
        workspace.style.setProperty('--split-preview-position', `${offset}px`);
      }
      const nextPercent = Math.round(offset / bounds.width * 100);
      if (nextPercent !== displayedPercent) {
        displayedPercent = nextPercent;
        badge.textContent = `${nextPercent}% / ${100 - nextPercent}%`;
      }
    };

    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      latestX = pointer.clientX;
      frame ??= requestAnimationFrame(drawPreview);
    };
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if (pointer.clientX !== initialX) {
        const next = clampSplitPercent(getOffset(pointer.clientX) / bounds.width * 100);
        // Commit the final width before removing the temporary grid position.
        flushSync(() => onResize(next));
      }
      cancel();
    };
    const cancelPointer = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) cancel();
    };
    const handleEscape = (key: globalThis.KeyboardEvent) => {
      if (key.key === 'Escape') {
        key.preventDefault();
        cancel();
      }
    };
    const cancel = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      cancelDragRef.current = null;
      preview.hidden = true;
      rail.removeAttribute('data-dragging');
      workspace.style.removeProperty('--split-preview-position');
      workspace.removeAttribute('data-split-resizing');
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
      document.body.style.webkitUserSelect = webkitUserSelect;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancelPointer);
      rail.removeEventListener('lostpointercapture', cancelPointer);
      window.removeEventListener('keydown', handleEscape);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('resize', cancel);
      if (rail.hasPointerCapture(pointerId)) rail.releasePointerCapture(pointerId);
    };

    cancelDragRef.current = cancel;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.body.style.webkitUserSelect = 'none';
    rail.setAttribute('data-dragging', '');
    workspace.setAttribute('data-split-resizing', '');
    drawPreview();
    preview.hidden = false;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', cancelPointer);
    rail.addEventListener('lostpointercapture', cancelPointer);
    window.addEventListener('keydown', handleEscape);
    window.addEventListener('blur', cancel);
    window.addEventListener('resize', cancel);
    try {
      rail.setPointerCapture(pointerId);
    } catch {
      // Keep the window listeners when capture is unavailable.
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (cancelDragRef.current || event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? 5 : 2;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = percent - step; break;
      case 'ArrowRight': next = percent + step; break;
      case 'Home': next = MIN_SPLIT_PERCENT; break;
      case 'End': next = MAX_SPLIT_PERCENT; break;
      case '0':
      case 'Enter': next = DEFAULT_SPLIT_PERCENT; break;
      default: return;
    }
    event.preventDefault();
    onResize(clampSplitPercent(next));
  };

  return (
    <div
      data-testid="split-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize left and right panels"
      aria-valuenow={Math.round(percent)}
      aria-valuemin={MIN_SPLIT_PERCENT}
      aria-valuemax={MAX_SPLIT_PERCENT}
      tabIndex={0}
      onPointerDown={startDrag}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onResize(DEFAULT_SPLIT_PERCENT)}
      title="Drag to resize · Double-click to reset · Use ArrowLeft/ArrowRight"
      className="resizer-rail group relative z-20 order-2 hidden w-(--split-gutter) shrink-0 cursor-col-resize touch-none select-none md:block"
    >
      <span className="workspace-divider-grip text-[var(--text-muted)] group-hover:bg-[var(--bg-tray)] group-hover:text-[var(--accent-primary)]">
        <GripVertical className="h-3.5 w-3.5" strokeWidth={1.75} />
      </span>
      <div ref={previewRef} className="workspace-divider-preview" aria-hidden="true" hidden>
        <div ref={badgeRef} data-testid="split-percent-badge" className="workspace-divider-badge" />
        <span className="workspace-divider-grip bg-[var(--accent-primary)] text-white">
          <GripVertical className="h-3.5 w-3.5" strokeWidth={1.75} />
        </span>
      </div>
    </div>
  );
}
