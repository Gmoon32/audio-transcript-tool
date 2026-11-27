import React, { useRef, useEffect, useMemo } from 'react';
import { Play, VolumeX, Timer, AlertTriangle, Clock, Languages } from '../../../ui/icons';
import type { TimelineBlockPayload, TimelineWordPayload } from '../types';
import {
  buildItemWordHighlightMap,
  type SearchMatch,
  type WordHighlightRange,
} from '../utils/searchMatches';
import {
  buildFallbackHighlightRanges,
  groupSearchMatchesByItem,
  HighlightedText,
  WordSpan,
  type HighlightRangeInput,
} from './WordSpan';
import { analyzePause, formatTimeMs } from '../utils/binarySearch';

export interface TimelineViewProps {
  blocks: TimelineBlockPayload[];
  activeBlockIndex: number;
  currentTimeMs: number;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: TimelineWordPayload) => void;
  onBlockClick?: (block: TimelineBlockPayload) => void;
  onTranslateBlock?: (blockText: string) => void;
  onTranslateWord?: (word: TimelineWordPayload) => void;
  onTextSelection?: (selectedText: string) => void;
  autoScroll?: boolean;
  searchQuery?: string;
  searchMatches?: SearchMatch[];
  activeSearchMatchId?: string | null;
}

export const TimelineView: React.FC<TimelineViewProps> = ({
  blocks,
  activeBlockIndex,
  currentTimeMs,
  onSeek,
  onWordClick,
  onBlockClick,
  onTranslateBlock,
  onTranslateWord,
  onTextSelection,
  autoScroll = true,
  searchMatches = [],
  activeSearchMatchId = null,
}) => {
  const blockRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Pre-group search highlights by block index for O(1) lookup per block/word
  const highlightsByBlock = useMemo(() => {
    const grouped = groupSearchMatchesByItem(searchMatches);
    const map = new Map<
      number,
      {
        wordMap: Map<number, WordHighlightRange[]>;
        textRanges: HighlightRangeInput[];
        hasActiveMatch: boolean;
      }
    >();
    grouped.forEach((itemMatches, itemIndex) => {
      map.set(itemIndex, {
        wordMap: buildItemWordHighlightMap(itemMatches, activeSearchMatchId),
        textRanges: buildFallbackHighlightRanges(itemMatches, activeSearchMatchId),
        hasActiveMatch: Boolean(
          activeSearchMatchId && itemMatches.some((m) => m.id === activeSearchMatchId),
        ),
      });
    });
    return map;
  }, [searchMatches, activeSearchMatchId]);

  // Smooth auto-scroll for active timeline block
  useEffect(() => {
    if (!autoScroll || activeBlockIndex < 0) return;
    const activeEl = blockRefs.current[activeBlockIndex];
    if (activeEl) {
      activeEl.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [activeBlockIndex, autoScroll]);

  // Handle free-form text selection for translation
  const handleMouseUp = () => {
    const selection = window.getSelection();
    if (!selection) return;
    const selectedText = selection.toString().trim();
    if (selectedText.length > 1) {
      if (onTextSelection) {
        onTextSelection(selectedText);
      } else if (onTranslateBlock) {
        onTranslateBlock(selectedText);
      }
    }
  };

  const formatRange = (startMs: number, endMs: number): string => {
    return `${formatTimeMs(startMs, true)}–${formatTimeMs(endMs, true)}`;
  };

  return (
    <div
      onMouseUp={handleMouseUp}
      className="space-y-2 font-sans text-sm select-text py-1"
    >
      {blocks.map((block, idx) => {
        const isActive = idx === activeBlockIndex;
        const durationMs = block.endMs - block.startMs;
        const durationSec = (durationMs / 1000).toFixed(1);
        const blockHighlights = highlightsByBlock.get(idx);

        if (block.isSilence) {
          const pauseInfo = analyzePause(durationMs);

          return (
            <div
              key={`silence-${idx}-${block.startMs}`}
              ref={(el) => {
                blockRefs.current[idx] = el;
              }}
              onClick={() => onSeek(block.startMs)}
              className={`flex items-center justify-between rounded-lg border border-dashed px-3 py-1.5 transition-colors cursor-pointer ${
                isActive
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)]/60'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <div className="flex items-center gap-2">
                <div className="flex h-5 w-5 items-center justify-center rounded bg-[var(--bg-tray)] text-[var(--text-secondary)]">
                  {pauseInfo.severity === 'long' ? (
                    <AlertTriangle className="h-3 w-3 text-amber-600" strokeWidth={1.75} />
                  ) : pauseInfo.severity === 'hesitation' ? (
                    <Timer className="h-3 w-3 text-amber-500" strokeWidth={1.75} />
                  ) : (
                    <VolumeX className="h-3 w-3 text-[var(--text-secondary)]" strokeWidth={1.75} />
                  )}
                </div>

                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs text-[var(--text-secondary)] tabular-nums">
                    {formatRange(block.startMs, block.endMs)}
                  </span>
                  <span className="text-xs text-[var(--text-muted)]">
                    {pauseInfo.label}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="rounded bg-[var(--bg-tray)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums border border-[var(--border-subtle)]">
                  {pauseInfo.durationSec}
                </span>
              </div>
            </div>
          );
        }

        return (
          <div
            key={`block-${idx}-${block.startMs}`}
            ref={(el) => {
              blockRefs.current[idx] = el;
            }}
            onClick={() => {
              onSeek(block.startMs);
              if (onBlockClick) onBlockClick(block);
            }}
            className={`transcript-timeline-block group rounded-lg border p-3 transition-colors cursor-pointer ${
              isActive
                ? 'border-[var(--border-subtle)] border-l-4 border-l-[var(--accent-primary)] bg-[var(--accent-soft)]/50 shadow-xs'
                : blockHighlights?.hasActiveMatch
                  ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]'
            }`}
          >
            {/* Header bar: time range, block index, play seek, translate */}
            <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mb-2 border-b border-[var(--bg-subtle)] pb-1.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(block.startMs);
                  }}
                  className={`flex h-5 w-5 items-center justify-center rounded motion-safe:transition-colors ${
                    isActive
                      ? 'bg-[var(--accent-primary)] text-white shadow-xs'
                      : 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-[1px] active:shadow-none'
                  }`}
                  title={`Play from ${formatTimeMs(block.startMs, true)}`}
                  aria-label={`Play from ${formatTimeMs(block.startMs, true)}`}
                >
                  <Play className="h-2.5 w-2.5 fill-current ml-0.5" strokeWidth={1.75} />
                </button>

                <span className="font-mono text-xs font-medium text-[var(--text-primary)] tabular-nums">
                  {formatRange(block.startMs, block.endMs)}
                </span>

                <span className="rounded bg-[var(--bg-tray)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] font-medium">
                  #{block.blockIndex + 1}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                  <Clock className="h-3 w-3 text-[var(--text-muted)]" strokeWidth={1.75} />
                  <span>{durationSec}s</span>
                </div>

                {onTranslateBlock && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onTranslateBlock(block.text);
                    }}
                    title="Translate block to Vietnamese"
                    className="opacity-80 group-hover:opacity-100 flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)] hover:border-[var(--accent-border)] active:translate-y-[1px] active:shadow-none motion-safe:transition-colors"
                  >
                    <Languages className="h-3 w-3 text-[var(--accent-primary)]" strokeWidth={1.75} />
                    <span>Translate</span>
                  </button>
                )}
              </div>
            </div>

            {/* Word list or text fallback */}
            <div className="text-[14px] leading-relaxed text-[var(--text-primary)]">
              {block.words && block.words.length > 0 ? (
                block.words.map((w, wordIdx) => {
                  const isWordActive =
                    currentTimeMs >= w.startMs && currentTimeMs < w.endMs;
                  const isWordPast = currentTimeMs >= w.endMs;

                  return (
                    <WordSpan
                      key={w.id}
                      word={w}
                      isActive={isWordActive}
                      isPast={isWordPast}
                      onSeek={onSeek}
                      onWordClick={onWordClick}
                      onTranslateWord={onTranslateWord}
                      searchHighlights={blockHighlights?.wordMap.get(wordIdx)}
                    />
                  );
                })
              ) : (
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(block.startMs);
                  }}
                  className={`cursor-pointer px-1 py-0.5 rounded-[3px] transition-colors ${
                    isActive
                      ? 'bg-[var(--selection-bg)] text-[var(--selection-text)] font-medium'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <HighlightedText text={block.text} highlights={blockHighlights?.textRanges} />
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};
