import React, { memo, useRef, useEffect, useMemo, useCallback } from 'react';
import type { FullScriptSentencePayload, Sentence, TimelineWordPayload, Word } from '../types';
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
  applyWordHighlightRange,
  findWordHighlightState,
  type TimeInterval,
} from '../utils/binarySearch';
import { useSmoothAutoScroll } from '../utils/smoothAutoScroll';
import { useTranscriptTextSelection } from '../utils/useTranscriptTextSelection';
import { subscribeAudioPlaybackTime } from '../../audio/useAudioPlayback';

export interface FullScriptViewProps {
  sentences: (Sentence | FullScriptSentencePayload)[];
  words?: Word[];
  activeSentenceIndex?: number;
  activeWordIndex?: number;
  currentTimeMs?: number;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  isPlaying?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  onSentenceClick?: (sentence: Sentence | FullScriptSentencePayload) => void;
  onTranslateSentence?: (sentenceText: string) => void;
  onTranslateWord?: (word: Word | TimelineWordPayload) => void;
  onTextSelection?: (selectedText: string, range: Range) => void;
  autoScroll?: boolean;
  searchMatches?: SearchMatch[];
  activeSearchMatchId?: string | null;
}

interface SentenceEntry {
  sent: Sentence | FullScriptSentencePayload;
  sentIdx: number;
  sentenceWords: Word[];
  flatStartIndex: number;
}

interface SentenceGroup {
  entries: SentenceEntry[];
}

export const FullScriptView: React.FC<FullScriptViewProps> = memo(({
  sentences,
  currentTimeMs = 0,
  audioRef,
  scrollContainerRef,
  onSeek,
  onWordClick,
  onSentenceClick,
  onTranslateWord,
  onTextSelection,
  autoScroll = true,
  searchMatches = [],
  activeSearchMatchId = null,
}) => {
  const wordDomRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const prevActiveIdxRef = useRef<number>(-1);
  const prevPastEndIdxRef = useRef<number>(-1);
  const lastTimeRef = useRef<number>(-1);
  const viewRef = useTranscriptTextSelection(onTextSelection);
  const effectiveScrollRef = scrollContainerRef ?? viewRef;

  const { ensureElementVisible, resetManualPause } = useSmoothAutoScroll({
    containerRef: effectiveScrollRef,
    enabled: autoScroll,
  });

  const registerWordRef = useCallback((idx: number, el: HTMLSpanElement | null) => {
    wordDomRefs.current[idx] = el;
  }, []);

  // Pre-group search highlights by sentence index for O(1) lookup per sentence/word
  const highlightsBySentence = useMemo(() => {
    const grouped = groupSearchMatchesByItem(searchMatches);
    const map = new Map<
      number,
      {
        wordMap: Map<number, WordHighlightRange[]>;
        textRanges: HighlightRangeInput[];
      }
    >();
    grouped.forEach((itemMatches, itemIndex) => {
      map.set(itemIndex, {
        wordMap: buildItemWordHighlightMap(itemMatches, activeSearchMatchId),
        textRanges: buildFallbackHighlightRanges(itemMatches, activeSearchMatchId),
      });
    });
    return map;
  }, [searchMatches, activeSearchMatchId]);
  // Group sentences into natural reading paragraphs (~4 sentences or >1500ms acoustic pause)
  // and build a 1:1 flat word/fallback timeline aligned with DOM refs.
  const { paragraphs, flatItems } = useMemo<{
    paragraphs: SentenceGroup[];
    flatItems: TimeInterval[];
  }>(() => {
    if (!sentences || sentences.length === 0) {
      return { paragraphs: [], flatItems: [] };
    }

    const groups: SentenceGroup[] = [];
    const items: TimeInterval[] = [];
    let currentEntries: SentenceEntry[] = [];

    sentences.forEach((sent, idx) => {
      const hasWords = 'words' in sent && Array.isArray(sent.words);
      const sentenceWords: Word[] = hasWords ? (sent as Sentence).words : [];
      const flatStartIndex = items.length;

      if (sentenceWords.length > 0) {
        for (const w of sentenceWords) {
          items.push({ startMs: w.startMs, endMs: w.endMs });
        }
      } else {
        items.push({ startMs: sent.startMs, endMs: sent.endMs });
      }

      const entry: SentenceEntry = {
        sent,
        sentIdx: idx,
        sentenceWords,
        flatStartIndex,
      };

      if (currentEntries.length === 0) {
        currentEntries.push(entry);
        return;
      }

      const prev = sentences[idx - 1];
      const pauseDuration = sent.startMs - prev.endMs;
      const shouldBreak = currentEntries.length >= 4 || pauseDuration >= 1500;

      if (shouldBreak) {
        groups.push({ entries: currentEntries });
        currentEntries = [entry];
      } else {
        currentEntries.push(entry);
      }
    });

    if (currentEntries.length > 0) {
      groups.push({ entries: currentEntries });
    }

    return { paragraphs: groups, flatItems: items };
  }, [sentences]);

  const applyTimeUpdate = useCallback(
    (timeMs: number) => {
      const prevTime = lastTimeRef.current;
      const isJump = prevTime >= 0 && Math.abs(timeMs - prevTime) >= 1000;
      lastTimeRef.current = timeMs;

      const { activeIndex, pastEndIndex } = findWordHighlightState(flatItems, timeMs, {
        hintIndex: prevActiveIdxRef.current,
      });

      const prevActive = prevActiveIdxRef.current;
      const prevPastEnd = prevPastEndIdxRef.current;

      applyWordHighlightRange(
        wordDomRefs.current,
        prevActive,
        prevPastEnd,
        activeIndex,
        pastEndIndex,
      );

      prevActiveIdxRef.current = activeIndex;
      prevPastEndIdxRef.current = pastEndIndex;

      if (activeIndex >= 0 && (activeIndex !== prevActive || isJump)) {
        if (isJump) {
          resetManualPause();
        }
        ensureElementVisible(wordDomRefs.current[activeIndex], { force: isJump });
      }
    },
    [ensureElementVisible, flatItems, resetManualPause],
  );

  // Reset cached DOM highlight indices when transcript structure changes
  useEffect(() => {
    wordDomRefs.current.length = flatItems.length;
    prevActiveIdxRef.current = -1;
    prevPastEndIdxRef.current = -1;
    lastTimeRef.current = -1;
  }, [flatItems]);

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

  // Immediately bring current active word into view when auto-scroll is toggled back ON
  useEffect(() => {
    if (!autoScroll) return;
    const activeIdx = prevActiveIdxRef.current;
    if (activeIdx >= 0) {
      ensureElementVisible(wordDomRefs.current[activeIdx], { force: true });
    }
  }, [autoScroll, ensureElementVisible]);

  return (
    <div
      ref={viewRef}
      data-transcript-content="true"
      className="max-w-[70ch] mx-auto space-y-6 font-sans text-[16px] leading-[1.8] text-[var(--text-primary)] select-text py-2"
    >
      {paragraphs.map((para, paraIdx) => (
        <p
          key={`para-${paraIdx}`}
          className="transcript-paragraph text-justify [text-align-last:left]"
        >
          {para.entries.map(({ sent, sentIdx, sentenceWords, flatStartIndex }) => {
            const sentHighlights = highlightsBySentence.get(sentIdx);

            return (
              <span
                key={sent.id || sentIdx}
                data-sentence-id={sent.id || sentIdx}
                data-sentence-text={sent.text}
                onClick={() => {
                  if (onSentenceClick) onSentenceClick(sent);
                }}
                className="transition-colors duration-100"
              >
                {sentenceWords.length > 0 ? (
                  sentenceWords.map((word, wIdx) => (
                    <WordSpan
                      key={word.id}
                      word={word}
                      wordIndex={flatStartIndex + wIdx}
                      registerWordRef={registerWordRef}
                      onSeek={onSeek}
                      onWordClick={onWordClick}
                      onTranslateWord={onTranslateWord}
                      searchHighlights={sentHighlights?.wordMap.get(wIdx)}
                    />
                  ))
                ) : (
                  /* Missing word timestamps fallback: highlight active sentence cleanly without layout shift */
                  <span
                    ref={(el) => registerWordRef(flatStartIndex, el)}
                    role="button"
                    tabIndex={0}
                    data-playback-shortcut
                    data-word-state="upcoming"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSeek(sent.startMs);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.click();
                    }}
                    className="karaoke-word cursor-pointer px-1 py-0.5 rounded-[3px]"
                  >
                    <HighlightedText text={sent.text} highlights={sentHighlights?.textRanges} />{' '}
                  </span>
                )}
              </span>
            );
          })}
        </p>
      ))}
    </div>
  );
});

FullScriptView.displayName = 'FullScriptView';
