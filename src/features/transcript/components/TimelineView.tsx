import React, { useRef, useEffect } from 'react';
import { Play, VolumeX, Timer, AlertTriangle, Clock, Languages } from 'lucide-react';
import type { TimelineBlockPayload, TimelineWordPayload } from '../types';
import { WordSpan } from './WordSpan';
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
  searchQuery = '',
}) => {
  const blockRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Smooth auto-scroll for active timeline block
  useEffect(() => {
    if (!autoScroll || activeBlockIndex < 0) return;
    const activeEl = blockRefs.current[activeBlockIndex];
    if (activeEl) {
      activeEl.scrollIntoView({
        behavior: 'smooth',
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
        const matchesSearch =
          searchQuery.trim().length > 0 &&
          block.text.toLowerCase().includes(searchQuery.toLowerCase().trim());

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
                  ? 'border-[#E05A3A] bg-[#FEF2EE]/60'
                  : 'border-[#E4E0D8] bg-[#FAF8F5] hover:bg-[#F5F2EB]'
              }`}
            >
              <div className="flex items-center gap-2">
                <div className="flex h-5 w-5 items-center justify-center rounded bg-[#ECE9E2] text-[#5C5852]">
                  {pauseInfo.severity === 'long' ? (
                    <AlertTriangle className="h-3 w-3 text-amber-600" strokeWidth={1.75} />
                  ) : pauseInfo.severity === 'hesitation' ? (
                    <Timer className="h-3 w-3 text-amber-500" strokeWidth={1.75} />
                  ) : (
                    <VolumeX className="h-3 w-3 text-[#5C5852]" strokeWidth={1.75} />
                  )}
                </div>

                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs text-[#5C5852] tabular-nums">
                    {formatRange(block.startMs, block.endMs)}
                  </span>
                  <span className="text-xs text-[#8A847A]">
                    {pauseInfo.label}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="rounded bg-[#ECE9E2] px-1.5 py-0.5 font-mono text-[11px] text-[#5C5852] tabular-nums border border-[#E4E0D8]">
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
            className={`group rounded-lg border p-3 transition-colors cursor-pointer ${
              isActive
                ? 'border-[#E4E0D8] border-l-4 border-l-[#E05A3A] bg-[#FEF2EE]/50 shadow-xs'
                : 'border-[#E4E0D8] bg-white hover:border-[#D8D3C8] hover:bg-[#FAF8F5]'
            } ${matchesSearch ? 'ring-2 ring-[#E05A3A] bg-[#FEF2EE]/70' : ''}`}
          >
            {/* Header bar: time range, block index, play seek, translate */}
            <div className="flex items-center justify-between text-xs text-[#8A847A] mb-2 border-b border-[#FAF8F5] pb-1.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(block.startMs);
                  }}
                  className={`flex h-5 w-5 items-center justify-center rounded transition-all ${
                    isActive
                      ? 'bg-[#E05A3A] text-white shadow-xs'
                      : 'border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none'
                  }`}
                  title={`Play from ${formatTimeMs(block.startMs, true)}`}
                  aria-label={`Play from ${formatTimeMs(block.startMs, true)}`}
                >
                  <Play className="h-2.5 w-2.5 fill-current ml-0.5" strokeWidth={1.75} />
                </button>

                <span className="font-mono text-xs font-medium text-[#1D1C1A] tabular-nums">
                  {formatRange(block.startMs, block.endMs)}
                </span>

                <span className="rounded bg-[#ECE9E2] px-1.5 py-0.5 font-mono text-[10px] text-[#5C5852] font-medium">
                  #{block.blockIndex + 1}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 font-mono text-[11px] text-[#8A847A] tabular-nums">
                  <Clock className="h-3 w-3 text-[#8A847A]" strokeWidth={1.75} />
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
                    className="opacity-80 group-hover:opacity-100 flex items-center gap-1 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2 py-0.5 text-[11px] font-medium text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#E05A3A] hover:border-[#F7CFC3] active:translate-y-[1px] active:shadow-none transition-all"
                  >
                    <Languages className="h-3 w-3 text-[#E05A3A]" strokeWidth={1.75} />
                    <span>Translate</span>
                  </button>
                )}
              </div>
            </div>

            {/* Word list or text fallback */}
            <div className="text-[14px] leading-relaxed text-[#1D1C1A]">
              {block.words && block.words.length > 0 ? (
                block.words.map((w) => {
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
                      ? 'bg-[#FDE7DF] text-[#7C2D12] font-medium'
                      : 'text-[#1D1C1A] hover:bg-[#F5F2EB]'
                  }`}
                >
                  {block.text}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};
