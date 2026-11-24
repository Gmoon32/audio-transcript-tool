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
          ? 'bg-[#FDE7DF] text-[#7C2D12]'
          : isPast
            ? 'text-[#1D1C1A] hover:bg-[#F5F2EB]'
            : 'text-[#5C5852] hover:bg-[#F5F2EB]'
      } ${isLowConfidence && !isActive ? 'underline decoration-dotted decoration-[#8A847A]/60 underline-offset-3' : ''} ${
        isUserEdited ? 'border-b border-[#E05A3A]' : ''
      }`}
    >
      {word.text}{' '}
    </span>
  );
});

WordSpan.displayName = 'WordSpan';
