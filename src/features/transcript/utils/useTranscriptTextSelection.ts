import { useEffect, useRef } from 'react';

type TextSelectionHandler = (text: string, range: Range) => void;

export function useTranscriptTextSelection(onSelect?: TextSelectionHandler) {
  const viewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !onSelect) return;

    let startedInView = false;

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button === 0) {
        startedInView = event.target instanceof Node && view.contains(event.target);
      }
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (event.button !== 0 || !startedInView) return;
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
