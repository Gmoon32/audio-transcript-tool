import React, { memo, useCallback } from 'react';
import type { TimelineWordPayload, Word } from '../types';
import { formatTimeMs } from '../utils/binarySearch';
import {
  hasMultiWordSelectionContaining,
  hasTextSelectionInside,
} from '../utils/useTranscriptTextSelection';
import {
  splitTextByHighlights,
  type SearchMatch,
  type WordHighlightRange,
} from '../utils/searchMatches';

export interface HighlightRangeInput {
  start: number;
  end: number;
  matchId: string;
  isActive: boolean;
  isAnchor?: boolean;
}

/**
 * Groups search matches by their parent sentence or timeline block index for O(1) lookup.
 */
export function groupSearchMatchesByItem(
  matches: SearchMatch[],
): Map<number, SearchMatch[]> {
  const grouped = new Map<number, SearchMatch[]>();
  for (const match of matches) {
    const existing = grouped.get(match.itemIndex);
    if (existing) {
      existing.push(match);
    } else {
      grouped.set(match.itemIndex, [match]);
    }
  }
  return grouped;
}

/**
 * Builds fallback text highlight ranges for sentences or blocks without word-level timings.
 */
export function buildFallbackHighlightRanges(
  itemMatches: SearchMatch[],
  activeMatchId: string | null,
): HighlightRangeInput[] {
  return itemMatches.map((match) => ({
    start: match.textStart,
    end: match.textEnd,
    matchId: match.id,
    isActive: match.id === activeMatchId,
    isAnchor: true,
  }));
}

/**
 * Renders text with inline search match `<mark>` highlights without layout jitter.
 */
export const HighlightedText: React.FC<{
  text: string;
  highlights?: HighlightRangeInput[];
}> = ({ text, highlights }) => {
  if (!highlights || highlights.length === 0) {
    return <>{text}</>;
  }

  const segments = splitTextByHighlights(text, highlights);
  return (
    <>
      {segments.map((seg, idx) =>
        seg.matchId ? (
          <mark
            key={`${seg.matchId}-${idx}`}
            data-search-match-id={seg.isAnchor ? seg.matchId : undefined}
            data-search-active={seg.isActive ? 'true' : undefined}
            className={
              seg.isActive
                ? 'rounded-[3px] bg-[var(--accent-primary)] text-[var(--paper-cream)] px-[2px] ring-2 ring-[var(--accent-primary)]/30'
                : 'rounded-[3px] bg-[#F4D58D]/80 text-[var(--text-primary)] px-[1px]'
            }
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      )}
    </>
  );
};

function hasActiveTranscriptSelection(target: Element): boolean {
  const transcriptRoot = target.closest('[data-transcript-content]');
  return hasTextSelectionInside(transcriptRoot ?? target);
}

/**
 * Handles right-click / Ctrl+Click on a transcript word span.
 * Preserves any existing multi-word `window.getSelection()` containing `currentTarget`
 * instead of hijacking context menu or collapsing translation to the single word.
 */
export function handleWordContextMenuEvent(
  e: {
    currentTarget: Element;
    preventDefault: () => void;
    stopPropagation: () => void;
  },
  word: Word | TimelineWordPayload,
  onTranslateWord?: (word: Word | TimelineWordPayload) => void,
): boolean {
  if (!onTranslateWord) return false;
  if (hasMultiWordSelectionContaining(e.currentTarget)) {
    return false;
  }
  e.preventDefault();
  e.stopPropagation();
  onTranslateWord(word);
  return true;
}

export interface FallbackKaraokeSpanProps {
  text: string;
  startMs: number;
  spanIndex: number;
  registerWordRef: (index: number, el: HTMLSpanElement | null) => void;
  onSeek: (timeMs: number) => void;
  highlights?: HighlightRangeInput[];
  trailingSpace?: boolean;
}

/**
 * Selectable karaoke fallback span used when word-level timestamps are unavailable.
 */
export const FallbackKaraokeSpan: React.FC<FallbackKaraokeSpanProps> = memo(({
  text,
  startMs,
  spanIndex,
  registerWordRef,
  onSeek,
  highlights,
  trailingSpace = false,
}) => {
  const handleRef = useCallback(
    (el: HTMLSpanElement | null) => {
      registerWordRef(spanIndex, el);
    },
    [registerWordRef, spanIndex],
  );

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (hasActiveTranscriptSelection(e.currentTarget)) {
      return;
    }
    onSeek(startMs);
  };

  return (
    <span
      ref={handleRef}
      data-word-state="upcoming"
      onClick={handleClick}
      className="karaoke-word cursor-pointer px-1 py-0.5 rounded-[3px] select-text"
    >
      <HighlightedText text={text} highlights={highlights} />
      {trailingSpace ? ' ' : null}
    </span>
  );
});

FallbackKaraokeSpan.displayName = 'FallbackKaraokeSpan';

export interface WordSpanProps {
  word: Word | TimelineWordPayload;
  wordIndex?: number;
  registerWordRef?: (index: number, el: HTMLSpanElement | null) => void;
  isActive?: boolean;
  isPast?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  onTranslateWord?: (word: Word | TimelineWordPayload) => void;
  showConfidenceWarning?: boolean;
  searchHighlights?: WordHighlightRange[];
}

export const WordSpan: React.FC<WordSpanProps> = memo(({
  word,
  wordIndex,
  registerWordRef,
  isActive = false,
  isPast = false,
  onSeek,
  onWordClick,
  onTranslateWord,
  showConfidenceWarning = false,
  searchHighlights,
}) => {
  const handleRef = useCallback(
    (el: HTMLSpanElement | null) => {
      if (registerWordRef && wordIndex !== undefined) {
        registerWordRef(wordIndex, el);
      }
    },
    [registerWordRef, wordIndex],
  );

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (hasActiveTranscriptSelection(e.currentTarget)) {
      return;
    }
    onSeek(word.startMs);
    if (onWordClick) {
      onWordClick(word);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    handleWordContextMenuEvent(e, word, onTranslateWord);
  };

  const isLowConfidence = showConfidenceWarning && word.confidence < 0.70;
  const isUserEdited = 'isUserEdited' in word && Boolean(word.isUserEdited);
  const initialState = isActive ? 'active' : isPast ? 'past' : 'upcoming';
  const displayText =
    'punctuatedText' in word && word.punctuatedText ? word.punctuatedText : word.text;

  // Keep inline word spans non-focusable (no tabIndex / role="button") so Chromium/WebView2
  // allows native mouse-drag text selection across words for drag-to-translate.
  return (
    <span
      ref={handleRef}
      data-word-state={initialState}
      data-low-confidence={isLowConfidence ? 'true' : undefined}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      title={`${formatTimeMs(word.startMs, true)} - ${formatTimeMs(word.endMs, true)} | Confidence: ${Math.round(word.confidence * 100)}%${isUserEdited ? ' (User Edited)' : ''}`}
      className={`karaoke-word group relative inline cursor-pointer px-[2px] -mx-[1px] py-0.5 rounded-[3px] select-text ${
        isUserEdited ? 'border-b border-[var(--accent-primary)]' : ''
      }`}
    >
      <HighlightedText text={displayText} highlights={searchHighlights} />{' '}
    </span>
  );
});

WordSpan.displayName = 'WordSpan';
