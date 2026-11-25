import React, { useRef, useEffect, useMemo } from 'react';
import type { FullScriptSentencePayload, Sentence, TimelineWordPayload, Word } from '../types';
import { WordSpan } from './WordSpan';

export interface FullScriptViewProps {
  sentences: (Sentence | FullScriptSentencePayload)[];
  words?: Word[];
  activeSentenceIndex: number;
  activeWordIndex: number;
  currentTimeMs: number;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  onSentenceClick?: (sentence: Sentence | FullScriptSentencePayload) => void;
  onTranslateSentence?: (sentenceText: string) => void;
  onTranslateWord?: (word: Word | TimelineWordPayload) => void;
  onTextSelection?: (selectedText: string) => void;
  autoScroll?: boolean;
  searchQuery?: string;
}

interface SentenceGroup {
  startIndex: number;
  sentences: (Sentence | FullScriptSentencePayload)[];
}

export const FullScriptView: React.FC<FullScriptViewProps> = ({
  sentences,
  activeSentenceIndex,
  activeWordIndex,
  currentTimeMs,
  onSeek,
  onWordClick,
  onSentenceClick,
  onTranslateWord,
  onTextSelection,
  autoScroll = true,
  searchQuery = '',
}) => {
  const sentenceRefs = useRef<(HTMLSpanElement | null)[]>([]);

  // Smooth auto-scroll that only scrolls if the active sentence is outside the container view
  useEffect(() => {
    if (!autoScroll || activeSentenceIndex < 0) return;
    const activeEl = sentenceRefs.current[activeSentenceIndex];
    if (activeEl) {
      activeEl.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [activeSentenceIndex, autoScroll]);

  // Group sentences into natural reading paragraphs (~4 sentences or >1500ms acoustic pause)
  const paragraphs = useMemo<SentenceGroup[]>(() => {
    if (!sentences || sentences.length === 0) return [];

    const result: SentenceGroup[] = [];
    let currentBatch: (Sentence | FullScriptSentencePayload)[] = [];
    let currentStartIndex = 0;

    sentences.forEach((sent, idx) => {
      if (currentBatch.length === 0) {
        currentBatch.push(sent);
        currentStartIndex = idx;
        return;
      }

      const prev = sentences[idx - 1];
      const pauseDuration = sent.startMs - prev.endMs;
      const shouldBreak = currentBatch.length >= 4 || pauseDuration >= 1500;

      if (shouldBreak) {
        result.push({
          startIndex: currentStartIndex,
          sentences: currentBatch,
        });
        currentBatch = [sent];
        currentStartIndex = idx;
      } else {
        currentBatch.push(sent);
      }
    });

    if (currentBatch.length > 0) {
      result.push({
        startIndex: currentStartIndex,
        sentences: currentBatch,
      });
    }

    return result;
  }, [sentences]);

  // Handle free-form text selection for contextual translation
  const handleMouseUp = () => {
    const selection = window.getSelection();
    if (!selection) return;
    const selectedText = selection.toString().trim();
    if (selectedText.length > 1 && onTextSelection) {
      onTextSelection(selectedText);
    }
  };

  // Global word pointer index tracker
  let wordCounter = 0;

  return (
    <div
      onMouseUp={handleMouseUp}
      className="max-w-[70ch] mx-auto space-y-6 font-sans text-[16px] leading-[1.8] text-[var(--text-primary)] select-text py-2"
    >
      {paragraphs.map((para, paraIdx) => (
        <p
          key={`para-${paraIdx}`}
          className="transcript-paragraph text-justify [text-align-last:left]"
        >
          {para.sentences.map((sent, relIdx) => {
            const sentIdx = para.startIndex + relIdx;
            const isActiveSentence = sentIdx === activeSentenceIndex;
            const hasWords = 'words' in sent && Array.isArray(sent.words);
            const sentenceWords: Word[] = hasWords ? (sent as Sentence).words : [];

            const matchesSearch =
              searchQuery.trim().length > 0 &&
              sent.text.toLowerCase().includes(searchQuery.toLowerCase().trim());

            return (
              <span
                key={sent.id || sentIdx}
                ref={(el) => {
                  sentenceRefs.current[sentIdx] = el;
                }}
                onClick={() => {
                  if (onSentenceClick) onSentenceClick(sent);
                }}
                className={`transition-colors duration-100 ${
                  matchesSearch ? 'bg-[var(--selection-bg)] text-[var(--selection-text)] rounded px-0.5' : ''
                }`}
              >
                {hasWords && sentenceWords.length > 0 ? (
                  sentenceWords.map((word) => {
                    const currentWordGlobalIndex = wordCounter++;
                    const isWordActive =
                      currentWordGlobalIndex === activeWordIndex ||
                      (currentTimeMs >= word.startMs && currentTimeMs < word.endMs);
                    const isWordPast = currentTimeMs >= word.endMs;

                    return (
                      <WordSpan
                        key={word.id}
                        word={word}
                        isActive={isWordActive}
                        isPast={isWordPast}
                        onSeek={onSeek}
                        onWordClick={onWordClick}
                        onTranslateWord={onTranslateWord}
                      />
                    );
                  })
                ) : (
                  /* Missing word timestamps fallback: highlight active sentence cleanly without layout shift */
                  <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSeek(sent.startMs);
                    }}
                    className={`cursor-pointer px-1 py-0.5 rounded-[3px] transition-colors duration-75 ${
                      isActiveSentence
                        ? 'bg-[var(--selection-bg)] text-[var(--selection-text)]'
                        : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {sent.text}{' '}
                  </span>
                )}
              </span>
            );
          })}
        </p>
      ))}
    </div>
  );
};
