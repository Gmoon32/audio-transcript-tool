import { useEffect, useRef } from 'react';

type TextSelectionHandler = (text: string, range: Range) => void;

/**
 * Returns true only when the active browser text selection is non-empty and
 * intersects the provided container element (so selections inside adjacent
 * panels such as Question Paper never suppress transcript click-to-seek).
 */
export function hasTextSelectionInside(container: Element | null): boolean {
  if (!container || typeof window === 'undefined') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || sel.toString().trim().length === 0) {
    return false;
  }
  const anchorInside = sel.anchorNode !== null && container.contains(sel.anchorNode);
  const focusInside = sel.focusNode !== null && container.contains(sel.focusNode);
  return anchorInside || focusInside;
}

/**
 * Returns true if a mouse event should not start or complete drag-to-translate
 * text selection (non-primary buttons or macOS Ctrl+Click / Cmd+Click).
 */
export function shouldIgnoreSelectionMouseEvent(
  event: Pick<MouseEvent, 'button' | 'ctrlKey' | 'metaKey'>,
): boolean {
  return event.button !== 0 || Boolean(event.ctrlKey) || Boolean(event.metaKey);
}

/**
 * Returns true when `window.getSelection()` currently holds a non-collapsed
 * multi-word selection that contains or intersects `target` (e.g. so
 * right-click / Ctrl+Click inside a multi-word selection preserves it).
 */
export function hasMultiWordSelectionContaining(target: Element | null): boolean {
  if (!target || typeof window === 'undefined') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;

  const selectedText = sel.toString().trim();
  if (!selectedText || !/\s/.test(selectedText)) {
    return false;
  }

  if (typeof sel.containsNode === 'function') {
    return sel.containsNode(target, true);
  }

  const range = sel.getRangeAt(0);
  if (range && typeof range.intersectsNode === 'function') {
    return range.intersectsNode(target);
  }

  const anchorInside = sel.anchorNode !== null && target.contains(sel.anchorNode);
  const focusInside = sel.focusNode !== null && target.contains(sel.focusNode);
  return anchorInside || focusInside;
}

export function useTranscriptTextSelection(onSelect?: TextSelectionHandler) {
  const viewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !onSelect) return;

    let startedInView = false;

    const handleMouseDown = (event: MouseEvent) => {
      if (shouldIgnoreSelectionMouseEvent(event)) {
        startedInView = false;
        return;
      }
      startedInView = event.target instanceof Node && view.contains(event.target);
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (shouldIgnoreSelectionMouseEvent(event) || !startedInView) {
        startedInView = false;
        return;
      }
      startedInView = false;

      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed || !view.contains(selection.anchorNode)) return;

      const extendsOutsideView = !view.contains(selection.focusNode);
      let range = selection.getRangeAt(0);
      if (extendsOutsideView) {
        // A drag into the adjacent document can extend the native selection beyond the transcript.
        range = range.cloneRange();
        if (!view.contains(range.startContainer)) range.setStart(view, 0);
        if (!view.contains(range.endContainer)) range.setEnd(view, view.childNodes.length);
      }

      const text = (extendsOutsideView ? range.toString() : selection.toString()).trim();
      if (text) onSelect(text, range);
    };

    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('mouseup', handleMouseUp, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('mouseup', handleMouseUp, true);
    };
  }, [onSelect]);

  return viewRef;
}
