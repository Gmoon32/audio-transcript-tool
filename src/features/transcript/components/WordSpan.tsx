import React, { memo } from 'react';
import type { TimelineWordPayload, Word } from '../types';
import { formatTimeMs } from '../utils/binarySearch';

export interface WordSpanProps {
  word: Word | TimelineWordPayload;
  isActive: boolean;
  isPast?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  onTranslateWord?: (word: Word | TimelineWordPayload) => void;
  showConfidenceWarning?: boolean;
}

export const WordSpan: React.FC<WordSpanProps> = memo(({
  word,
  isActive,
  isPast = false,
  onSeek,
  onWordClick,
  onTranslateWord,
  showConfidenceWarning = false,
}) => {
  const handleClick = (e: React.MouseEvent) => {
    const sel = window.getSelection()?.toString().trim();
    if (sel && sel.length > 0) return;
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

  return (
    <span
      role="button"
      tabIndex={0}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick(e as unknown as React.MouseEvent);
        }
      }}
      title={`${formatTimeMs(word.startMs, true)} - ${formatTimeMs(word.endMs, true)} | Confidence: ${Math.round(word.confidence * 100)}%${isUserEdited ? ' (User Edited)' : ''}`}
      className={`group relative inline cursor-pointer px-[2px] -mx-[1px] py-0.5 rounded-[3px] transition-colors duration-75 select-text ${
        isActive
          ? 'bg-[var(--selection-bg)] text-[var(--selection-text)]'
          : isPast
            ? 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
      } ${isLowConfidence && !isActive ? 'underline decoration-dotted decoration-[var(--text-muted)]/60 underline-offset-3' : ''} ${
        isUserEdited ? 'border-b border-[var(--accent-primary)]' : ''
      }`}
    >
      {word.text}{' '}
    </span>
  );
});

WordSpan.displayName = 'WordSpan';
