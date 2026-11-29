import React, { memo, useRef, useEffect, useMemo, useCallback } from 'react';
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
import {
  analyzePause,
  applyWordHighlightRange,
  findActiveIndex,
  findWordHighlightState,
  formatTimeMs,
  type TimeInterval,
} from '../utils/binarySearch';
import { useSmoothAutoScroll } from '../utils/smoothAutoScroll';
import {
  hasTextSelectionInside,
  useTranscriptTextSelection,
} from '../utils/useTranscriptTextSelection';
import { subscribeAudioPlaybackTime } from '../../audio/useAudioPlayback';

export interface TimelineViewProps {
  blocks: TimelineBlockPayload[];
  activeBlockIndex?: number;
  currentTimeMs?: number;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  isPlaying?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: TimelineWordPayload) => void;
  onBlockClick?: (block: TimelineBlockPayload) => void;
  onTranslateBlock?: (blockText: string) => void;
  onTranslateWord?: (word: TimelineWordPayload) => void;
  onTextSelection?: (selectedText: string, range: Range) => void;
  autoScroll?: boolean;
  searchMatches?: SearchMatch[];
  activeSearchMatchId?: string | null;
}

export const TimelineView: React.FC<TimelineViewProps> = memo(({
  blocks,
  currentTimeMs = 0,
  audioRef,
  scrollContainerRef,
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
  const wordDomRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const prevBlockIdxRef = useRef<number>(-1);
  const prevWordActiveRef = useRef<number>(-1);
  const prevWordPastEndRef = useRef<number>(-1);
  const lastTimeRef = useRef<number>(-1);
  const viewRef = useTranscriptTextSelection(onTextSelection ?? onTranslateBlock);
  const effectiveScrollRef = scrollContainerRef ?? viewRef;

  const { ensureElementVisible, resetManualPause } = useSmoothAutoScroll({
    containerRef: effectiveScrollRef,
    enabled: autoScroll,
  });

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
  const registerWordRef = useCallback((idx: number, el: HTMLSpanElement | null) => {
    wordDomRefs.current[idx] = el;
  }, []);

  // Flatten timeline words/fallback blocks to align 1:1 with wordDomRefs
  const { flatWordItems, blockWordStartIndices } = useMemo<{
    flatWordItems: TimeInterval[];
    blockWordStartIndices: number[];
  }>(() => {
    const items: TimeInterval[] = [];
    const starts: number[] = [];

    for (const block of blocks) {
      starts.push(items.length);
      if (block.isSilence) {
        continue;
      }
      if (block.words && block.words.length > 0) {
        for (const w of block.words) {
          items.push({ startMs: w.startMs, endMs: w.endMs });
        }
      } else {
        items.push({ startMs: block.startMs, endMs: block.endMs });
      }
    }

    return { flatWordItems: items, blockWordStartIndices: starts };
  }, [blocks]);

  const applyTimeUpdate = useCallback(
    (timeMs: number) => {
      const prevTime = lastTimeRef.current;
      const isJump = prevTime >= 0 && Math.abs(timeMs - prevTime) >= 1000;
      lastTimeRef.current = timeMs;

      // 1. Update active block DOM attribute (O(1) fast-path or O(log N) binary search)
      const prevBlockIdx = prevBlockIdxRef.current;
      let nextBlockIdx = -1;
      if (
        prevBlockIdx >= 0 &&
        prevBlockIdx < blocks.length &&
        timeMs >= blocks[prevBlockIdx].startMs &&
        timeMs < blocks[prevBlockIdx].endMs
      ) {
        nextBlockIdx = prevBlockIdx;
      } else if (
        prevBlockIdx + 1 < blocks.length &&
        timeMs >= blocks[prevBlockIdx + 1].startMs &&
        timeMs < blocks[prevBlockIdx + 1].endMs
      ) {
        nextBlockIdx = prevBlockIdx + 1;
      } else {
        nextBlockIdx = findActiveIndex(blocks, timeMs);
      }

      if (nextBlockIdx !== prevBlockIdx) {
        if (prevBlockIdx >= 0) {
          const prevEl = blockRefs.current[prevBlockIdx];
          if (prevEl) prevEl.dataset.blockActive = 'false';
        }
        if (nextBlockIdx >= 0) {
          const nextEl = blockRefs.current[nextBlockIdx];
          if (nextEl) nextEl.dataset.blockActive = 'true';
        }
        prevBlockIdxRef.current = nextBlockIdx;
      }

      // 2. Update active/past word highlights without React re-renders
      const { activeIndex, pastEndIndex } = findWordHighlightState(flatWordItems, timeMs, {
        hintIndex: prevWordActiveRef.current,
      });

      const prevWordActive = prevWordActiveRef.current;
      const prevWordPastEnd = prevWordPastEndRef.current;

      applyWordHighlightRange(
        wordDomRefs.current,
        prevWordActive,
        prevWordPastEnd,
        activeIndex,
        pastEndIndex,
      );

      prevWordActiveRef.current = activeIndex;
      prevWordPastEndRef.current = pastEndIndex;

      // 3. Smooth dead-zoned scroll tracking
      const targetChanged = activeIndex >= 0
        ? activeIndex !== prevWordActive
        : nextBlockIdx >= 0 && nextBlockIdx !== prevBlockIdx;

      if (targetChanged || (isJump && (activeIndex >= 0 || nextBlockIdx >= 0))) {
        if (isJump) {
          resetManualPause();
        }
        const scrollTarget =
          activeIndex >= 0
            ? wordDomRefs.current[activeIndex]
            : nextBlockIdx >= 0
              ? blockRefs.current[nextBlockIdx]
              : null;
        ensureElementVisible(scrollTarget, { force: isJump });
      }
    },
    [blocks, ensureElementVisible, flatWordItems, resetManualPause],
  );

  // Reset cached DOM highlight indices when timeline blocks change
  useEffect(() => {
    blockRefs.current.length = blocks.length;
    wordDomRefs.current.length = flatWordItems.length;
    prevBlockIdxRef.current = -1;
    prevWordActiveRef.current = -1;
    prevWordPastEndRef.current = -1;
    lastTimeRef.current = -1;
  }, [blocks, flatWordItems]);

  // Subscribe to 60fps interpolated playback clock when audioRef is available
  useEffect(() => {
    if (!audioRef) return;
    return subscribeAudioPlaybackTime(audioRef, (timeMs) => {
      applyTimeUpdate(timeMs);
    });
  }, [audioRef, applyTimeUpdate]);

  // Fallback for standalone callers passing currentTimeMs directly without audioRef
  useEffect(() => {
    if (audioRef) return;
    applyTimeUpdate(currentTimeMs);
  }, [audioRef, currentTimeMs, applyTimeUpdate]);

  // Immediately bring current active word/block into view when auto-scroll is toggled back ON
  useEffect(() => {
    if (!autoScroll) return;
    const scrollTarget =
      prevWordActiveRef.current >= 0
        ? wordDomRefs.current[prevWordActiveRef.current]
        : prevBlockIdxRef.current >= 0
          ? blockRefs.current[prevBlockIdxRef.current]
          : null;
    if (scrollTarget) {
      ensureElementVisible(scrollTarget, { force: true });
    }
  }, [autoScroll, ensureElementVisible]);

  const formatRange = (startMs: number, endMs: number): string => {
    return `${formatTimeMs(startMs, true)}–${formatTimeMs(endMs, true)}`;
  };

  return (
    <div
      ref={viewRef}
      data-transcript-content="true"
      className="space-y-2 font-sans text-sm select-text py-1"
    >
      {blocks.map((block, idx) => {
        const durationMs = block.endMs - block.startMs;
        const durationSec = (durationMs / 1000).toFixed(1);
        const wordBaseIdx = blockWordStartIndices[idx] ?? 0;
        const blockHighlights = highlightsByBlock.get(idx);

        if (block.isSilence) {
          const pauseInfo = analyzePause(durationMs);

          return (
            <div
              key={`silence-${idx}-${block.startMs}`}
              ref={(el) => {
                blockRefs.current[idx] = el;
              }}
              data-block-active="false"
              onClick={() => onSeek(block.startMs)}
              className="timeline-silence flex items-center justify-between rounded-lg border border-dashed px-3 py-1.5 cursor-pointer"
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
            data-block-active="false"
            onClick={() => {
              if (hasTextSelectionInside(viewRef.current)) return;
              onSeek(block.startMs);
              if (onBlockClick) onBlockClick(block);
            }}
            className={`transcript-timeline-block timeline-block group rounded-lg border p-3 cursor-pointer ${
              blockHighlights?.hasActiveMatch ? 'border-[var(--accent-border)]' : ''
            }`}
          >
            {/* Header bar: time range, block index, play seek, translate */}
            <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mb-2 border-b border-[var(--bg-subtle)] pb-1.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-playback-shortcut
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(block.startMs);
                  }}
                  className="timeline-play-btn flex h-5 w-5 items-center justify-center rounded border active:translate-y-[1px] active:shadow-none motion-safe:transition-colors"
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
                block.words.map((w, wIdx) => (
                  <WordSpan
                    key={w.id}
                    word={w}
                    wordIndex={wordBaseIdx + wIdx}
                    registerWordRef={registerWordRef}
                    onSeek={onSeek}
                    onWordClick={onWordClick}
                    onTranslateWord={onTranslateWord}
                    searchHighlights={blockHighlights?.wordMap.get(wIdx)}
                  />
                ))
              ) : (
                <span
                  ref={(el) => registerWordRef(wordBaseIdx, el)}
                  role="button"
                  tabIndex={0}
                  data-playback-shortcut
                  data-word-state="upcoming"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(block.startMs);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.click();
                  }}
                  className="karaoke-word cursor-pointer px-1 py-0.5 rounded-[3px]"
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
});

TimelineView.displayName = 'TimelineView';
