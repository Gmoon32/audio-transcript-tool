import React, { memo, useCallback } from 'react';
import type { TimelineWordPayload, Word } from '../types';
import { formatTimeMs } from '../utils/binarySearch';
import { hasTextSelectionInside } from '../utils/useTranscriptTextSelection';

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
    const transcriptRoot = e.currentTarget.closest('[data-transcript-content]');
    if (hasTextSelectionInside(transcriptRoot ?? e.currentTarget)) {
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    onSeek(word.startMs);
    if (onWordClick) {
      onWordClick(word);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (onTranslateWord) {
      e.preventDefault();
      e.stopPropagation();
      onTranslateWord(word);
    }
  };

  const isLowConfidence = showConfidenceWarning && word.confidence < 0.70;
  const isUserEdited = 'isUserEdited' in word && Boolean(word.isUserEdited);
  const initialState = isActive ? 'active' : isPast ? 'past' : 'upcoming';
  const displayText =
    'punctuatedText' in word && word.punctuatedText ? word.punctuatedText : word.text;

  return (
    <span
      ref={handleRef}
      role="button"
      tabIndex={0}
      data-word-state={initialState}
      data-low-confidence={isLowConfidence ? 'true' : undefined}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick(e as unknown as React.MouseEvent);
        }
      }}
      title={`${formatTimeMs(word.startMs, true)} - ${formatTimeMs(word.endMs, true)} | Confidence: ${Math.round(word.confidence * 100)}%${isUserEdited ? ' (User Edited)' : ''}`}
      className={`karaoke-word group relative inline cursor-pointer px-[2px] -mx-[1px] py-0.5 rounded-[3px] select-text ${
        isUserEdited ? 'border-b border-[var(--accent-primary)]' : ''
      }`}
    >
      {displayText}{' '}
    </span>
  );
});

WordSpan.displayName = 'WordSpan';
