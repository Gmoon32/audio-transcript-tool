import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  FileText,
  List,
  Search,
  Download,
  Compass,
  X,
  ChevronDown,
  Languages,
} from 'lucide-react';
import type {
  ExportFormat,
  FullScriptResponse,
  FullScriptSentencePayload,
  Sentence,
  TimelineResponse,
  TimelineWordPayload,
  Transcript,
  TranscriptViewMode,
  Word,
} from '../types';
import type { IdiomMatch } from '../../translation/types';
import { FullScriptView } from './FullScriptView';
import { TimelineView } from './TimelineView';
import { TranslationPopover } from '../../translation/components/TranslationPopover';
import {
  findActiveIndex,
  findActiveSentenceIndex,
} from '../utils/binarySearch';
import {
  exportTranscript,
  getFullScript,
  getTimeline,
  getTranscript,
} from '../api';

export interface TranscriptRendererProps {
  transcript?: Transcript | null;
  fullScript?: FullScriptResponse | null;
  timeline?: TimelineResponse | null;
  currentTimeMs: number;
  isPlaying?: boolean;
  hasAudio?: boolean;
  isTranscribing?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  sessionId?: string;
  className?: string;
}

// Subtitle timestamp formatter for SRT / VTT
function formatSubtitleTime(ms: number, isVtt: boolean = false): string {
  const totalSecs = Math.floor(ms / 1000);
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  const millis = ms % 1000;

  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(millis).padStart(3, '0');

  const sep = isVtt ? '.' : ',';
  return `${hh}:${mm}:${ss}${sep}${mmm}`;
}

// Generate formatted export content
function generateExportContent(
  transcript: Transcript,
  format: ExportFormat,
): { content: string; mimeType: string } {
  if (format === 'json') {
    return {
      content: JSON.stringify(transcript, null, 2),
      mimeType: 'application/json',
    };
  }

  if (format === 'txt') {
    const text = transcript.sentences.map((s) => s.text).join('\n\n');
    return {
      content: text || transcript.fullText,
      mimeType: 'text/plain',
    };
  }

  if (format === 'srt') {
    const blocks = transcript.sentences.map((s, idx) => {
      const start = formatSubtitleTime(s.startMs, false);
      const end = formatSubtitleTime(s.endMs, false);
      return `${idx + 1}\n${start} --> ${end}\n${s.text}\n`;
    });
    return {
      content: blocks.join('\n'),
      mimeType: 'application/x-subrip',
    };
  }

  if (format === 'vtt') {
    const blocks = transcript.sentences.map((s, idx) => {
      const start = formatSubtitleTime(s.startMs, true);
      const end = formatSubtitleTime(s.endMs, true);
      return `${idx + 1}\n${start} --> ${end}\n${s.text}\n`;
    });
    return {
      content: `WEBVTT\n\n${blocks.join('\n')}`,
      mimeType: 'text/vtt',
    };
  }

  return { content: transcript.fullText, mimeType: 'text/plain' };
}

export const TranscriptRenderer: React.FC<TranscriptRendererProps> = ({
  transcript: initialTranscript,
  fullScript: initialFullScript,
  timeline: initialTimeline,
  currentTimeMs,
  isPlaying: _isPlaying = false,
  hasAudio: _hasAudio = false,
  isTranscribing: _isTranscribing = false,
  onSeek,
  onWordClick,
  sessionId,
  className = '',
}) => {
  // Mode selection (Mode 1: Full Script, Mode 2: Timeline)
  const [viewMode, setViewMode] = useState<TranscriptViewMode>('script');

  // Internal state
  const [transcriptData, setTranscriptData] = useState<Transcript | null>(
    initialTranscript ?? null,
  );
  const [fullScriptData, setFullScriptData] = useState<FullScriptResponse | null>(
    initialFullScript ?? null,
  );
  const [timelineData, setTimelineData] = useState<TimelineResponse | null>(
    initialTimeline ?? null,
  );

  // Auto-scroll toggle
  const [autoScroll, setAutoScroll] = useState<boolean>(true);

  // Search in transcript
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);

  // Contextual Translation Popover state
  const [popoverText, setPopoverText] = useState<string | null>(null);
  const [isPopoverOpen, setIsPopoverOpen] = useState<boolean>(false);

  // Floating selection Translate action chip state
  const [selectionChip, setSelectionChip] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);

  // Export dropdown state
  const [isExportOpen, setIsExportOpen] = useState<boolean>(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const exportRef = useRef<HTMLDivElement | null>(null);

  // React to prop changes
  useEffect(() => {
    setTranscriptData(initialTranscript ?? null);
  }, [initialTranscript]);

  useEffect(() => {
    setFullScriptData(initialFullScript ?? null);
  }, [initialFullScript]);

  useEffect(() => {
    setTimelineData(initialTimeline ?? null);
  }, [initialTimeline]);

  // If props are undefined and sessionId provided, query backend safely
  useEffect(() => {
    if (initialTranscript === undefined && !transcriptData && sessionId) {
      getTranscript(sessionId)
        .then((data) => setTranscriptData(data))
        .catch(() => {});
    }
    if (initialFullScript === undefined && !fullScriptData && sessionId) {
      getFullScript(sessionId)
        .then((data) => setFullScriptData(data))
        .catch(() => {});
    }
    if (initialTimeline === undefined && !timelineData && sessionId) {
      getTimeline(sessionId)
        .then((data) => setTimelineData(data))
        .catch(() => {});
    }
  }, [sessionId, initialTranscript, initialFullScript, initialTimeline, transcriptData, fullScriptData, timelineData]);

  // Dismiss export dropdown on outside mousedown or Escape key
  useEffect(() => {
    if (!isExportOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) {
        setIsExportOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsExportOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isExportOpen]);

  // Dismiss selection chip when selection is cleared or on Escape key
  useEffect(() => {
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.toString().trim().length === 0) {
        setSelectionChip(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectionChip(null);
      }
    };
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Efficient O(log N) Binary Search for active word
  const wordsList = useMemo(() => {
    if (transcriptData?.words && transcriptData.words.length > 0) {
      return transcriptData.words;
    }
    if (transcriptData?.sentences) {
      return transcriptData.sentences.flatMap((s) => s.words);
    }
    return [];
  }, [transcriptData]);

  const activeWordIndex = useMemo(() => {
    return findActiveIndex(wordsList, currentTimeMs);
  }, [wordsList, currentTimeMs]);

  // Efficient O(log N) Binary Search for active sentence
  const sentencesList = useMemo<(Sentence | FullScriptSentencePayload)[]>(() => {
    if (transcriptData?.sentences && transcriptData.sentences.length > 0) {
      return transcriptData.sentences;
    }
    if (fullScriptData?.sentences) {
      return fullScriptData.sentences;
    }
    return [];
  }, [transcriptData, fullScriptData]);

  const activeSentenceIndex = useMemo(() => {
    return findActiveSentenceIndex(sentencesList, currentTimeMs);
  }, [sentencesList, currentTimeMs]);

  // Efficient O(log N) Binary Search for active timeline block
  const timelineBlocks = useMemo(() => {
    return timelineData?.blocks || [];
  }, [timelineData]);

  const activeBlockIndex = useMemo(() => {
    return findActiveIndex(timelineBlocks, currentTimeMs);
  }, [timelineBlocks, currentTimeMs]);

  // Search match statistics
  const searchMatchesCount = useMemo(() => {
    if (!searchQuery.trim()) return 0;
    const q = searchQuery.toLowerCase().trim();
    if (viewMode === 'script') {
      return sentencesList.filter((s) => s.text.toLowerCase().includes(q)).length;
    }
    return timelineBlocks.filter((b) => b.text.toLowerCase().includes(q)).length;
  }, [searchQuery, viewMode, sentencesList, timelineBlocks]);

  // Immediate popover triggers (from direct Translate buttons / context menu)
  const handleOpenTranslationPopover = useCallback((text: string) => {
    if (!text || text.trim().length === 0) return;
    setSelectionChip(null);
    setPopoverText(text.trim());
    setIsPopoverOpen(true);
  }, []);

  const handleWordTranslate = useCallback((word: Word | TimelineWordPayload) => {
    handleOpenTranslationPopover(word.text);
  }, [handleOpenTranslationPopover]);

  const handleSelectIdiom = useCallback((idiom: IdiomMatch) => {
    handleOpenTranslationPopover(idiom.phrase);
  }, [handleOpenTranslationPopover]);

  // Non-intrusive floating selection translate chip trigger
  const handleTextSelection = useCallback((text: string) => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !text || text.trim().length <= 1) {
      setSelectionChip(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionChip(null);
      return;
    }

    const chipWidth = 104;
    const left = Math.max(12, Math.min(window.innerWidth - chipWidth - 12, rect.left + rect.width / 2 - chipWidth / 2));
    const top = rect.top > 48 ? rect.top - 36 : rect.bottom + 8;

    setSelectionChip({
      text: text.trim(),
      top,
      left,
    });
  }, []);

  const handleChipClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (selectionChip) {
      setPopoverText(selectionChip.text);
      setIsPopoverOpen(true);
      setSelectionChip(null);
    }
  };

  // Real File Export with browser download trigger
  const handleExport = async (format: ExportFormat) => {
    setIsExportOpen(false);
    if (!transcriptData) {
      setExportNotice('No transcript data to export');
      setTimeout(() => setExportNotice(null), 3000);
      return;
    }

    try {
      // 1. Generate formatted content
      const { content, mimeType } = generateExportContent(transcriptData, format);

      // 2. Trigger actual browser file download via Blob & object URL
      const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
      const downloadUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `transcript_${transcriptData.sessionId || 'session'}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(downloadUrl);

      // 3. Optional IPC export invocation for native desktop file path persistence
      await exportTranscript(
        format,
        sessionId || transcriptData?.sessionId || undefined,
        transcriptData?.id,
      );

      setExportNotice(`Exported .${format.toUpperCase()} successfully`);
      setTimeout(() => setExportNotice(null), 3000);
    } catch (err) {
      console.error('Export failed:', err);
      setExportNotice('Export failed');
      setTimeout(() => setExportNotice(null), 3000);
    }
  };

  const hasContent = Boolean(
    transcriptData &&
      transcriptData.sentences &&
      transcriptData.sentences.length > 0,
  );

  return (
    <div className={`flex flex-col h-full bg-[#FFFFFF] select-none overflow-hidden ${className}`}>
      {/* Focused Toolbar: Render ONLY when real transcript has sentences */}
      {hasContent && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E0D8] bg-[#FFFFFF] px-3.5 py-2 text-xs">
          {/* Mode Selector Segmented Toggle: Subtle Lofree Recessed Tray */}
          <div className="flex items-center gap-1.5">
            <div className="flex rounded-lg border border-[#DFDBD2] bg-[#ECE9E2] p-0.5 shadow-2xs">
              <button
                type="button"
                onClick={() => setViewMode('script')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs whitespace-nowrap transition-all ${
                  viewMode === 'script'
                    ? 'bg-[#FFFFFF] text-[#1D1C1A] font-semibold shadow-[0_1px_0_0_#D5D0C5]'
                    : 'text-[#5C5852] hover:text-[#1D1C1A] font-medium'
                }`}
                aria-pressed={viewMode === 'script'}
              >
                <FileText className="h-3.5 w-3.5 text-[#5C5852]" strokeWidth={1.75} />
                <span>Full Script</span>
              </button>

              <button
                type="button"
                onClick={() => setViewMode('timeline')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs whitespace-nowrap transition-all ${
                  viewMode === 'timeline'
                    ? 'bg-[#FFFFFF] text-[#1D1C1A] font-semibold shadow-[0_1px_0_0_#D5D0C5]'
                    : 'text-[#5C5852] hover:text-[#1D1C1A] font-medium'
                }`}
                aria-pressed={viewMode === 'timeline'}
              >
                <List className="h-3.5 w-3.5 text-[#5C5852]" strokeWidth={1.75} />
                <span>Timeline</span>
              </button>
            </div>
          </div>

          {/* Action Tools: Search, Auto-scroll, Export */}
          <div className="flex items-center gap-1.5">
            {/* Search Input / Toggle */}
            {isSearchOpen ? (
              <div className="flex items-center rounded-lg border border-[#D8D3C8] bg-[#FFFFFF] px-2 py-0.5 text-xs shadow-2xs">
                <Search className="h-3.5 w-3.5 text-[#8A847A] mr-1.5 shrink-0" strokeWidth={1.75} />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Find in transcript..."
                  className="w-32 bg-transparent text-xs text-[#1D1C1A] placeholder-[#8A847A] focus:outline-hidden"
                  autoFocus
                />
                {searchQuery && (
                  <span className="text-[10px] text-[#8A847A] font-medium px-1">
                    {searchMatchesCount}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setIsSearchOpen(false);
                  }}
                  className="text-[#8A847A] hover:text-[#1D1C1A] ml-0.5"
                  aria-label="Close search"
                >
                  <X className="h-3 w-3" strokeWidth={1.75} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setIsSearchOpen(true)}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none transition-all"
                title="Search transcript text"
                aria-label="Search transcript"
              >
                <Search className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            )}

            {/* Auto-scroll Lock Toggle */}
            <button
              type="button"
              onClick={() => setAutoScroll((prev) => !prev)}
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs whitespace-nowrap transition-all ${
                autoScroll
                  ? 'bg-[#FEF2EE] border-[#F7CFC3] text-[#C94B2D] font-medium shadow-[0_1.5px_0_0_#F7CFC3]'
                  : 'border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none'
              }`}
              title={autoScroll ? 'Auto-scroll is on' : 'Auto-scroll is paused'}
              aria-pressed={autoScroll}
            >
              <Compass className={`h-3.5 w-3.5 ${autoScroll ? 'text-[#C94B2D]' : 'text-[#8A847A]'}`} strokeWidth={1.75} />
              <span>Auto-scroll</span>
            </button>

            {/* Export Dropdown */}
            <div ref={exportRef} className="relative">
              <button
                type="button"
                onClick={() => setIsExportOpen((prev) => !prev)}
                className="flex items-center gap-1.5 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2.5 py-1 text-xs font-medium text-[#1D1C1A] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none whitespace-nowrap transition-all"
                aria-expanded={isExportOpen}
                aria-haspopup="true"
              >
                <Download className="h-3.5 w-3.5 text-[#5C5852]" strokeWidth={1.75} />
                <span>Export</span>
                <ChevronDown className="h-3 w-3 text-[#8A847A]" strokeWidth={1.75} />
              </button>

              {isExportOpen && (
                <div className="absolute right-0 top-full z-30 mt-1 w-44 rounded-lg border border-[#E4E0D8] bg-[#FFFFFF] py-1 shadow-lg text-xs animate-in fade-in zoom-in-95 duration-100">
                  <div className="px-3 py-1 font-semibold text-[10px] uppercase tracking-wider text-[#8A847A] border-b border-[#FAF8F5]">
                    Export Format
                  </div>
                  <button
                    type="button"
                    onClick={() => handleExport('srt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[#FAF8F5] text-[#1D1C1A] text-left font-normal"
                  >
                    <span>Subtitles (.srt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('vtt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[#FAF8F5] text-[#1D1C1A] text-left font-normal"
                  >
                    <span>WebVTT (.vtt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('txt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[#FAF8F5] text-[#1D1C1A] text-left font-normal"
                  >
                    <span>Plain Text (.txt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('json')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[#FAF8F5] text-[#1D1C1A] text-left font-normal"
                  >
                    <span>JSON Alignment (.json)</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Export notification toast */}
      {exportNotice && (
        <div className="bg-[#1D1C1A] text-[#FAF8F5] text-xs px-4 py-1.5 flex items-center justify-between shadow-xs">
          <span>{exportNotice}</span>
          <button type="button" onClick={() => setExportNotice(null)} aria-label="Dismiss export notice">
            <X className="h-3 w-3" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* Main Transcript Body Container */}
      <div className="flex-1 overflow-y-auto p-4 scroll-smooth">
        {!hasContent ? (
          /* Clean Centered Empty State (Required string: "Your transcript will appear here after transcription.") */
          <div className="flex flex-col items-center justify-center h-full py-16 text-center space-y-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#E4E0D8] bg-[#FAF8F5] text-[#8A847A] shadow-[0_1.5px_0_0_#D8D3C8]">
              <FileText className="h-6 w-6 text-[#8A847A]" strokeWidth={1.75} />
            </div>
            <div className="space-y-1">
              <h4 className="text-sm font-semibold text-[#1D1C1A]">No transcript available</h4>
              <p className="text-xs text-[#5C5852] max-w-sm">
                Your transcript will appear here after transcription.
              </p>
              <p className="text-xs text-[#8A847A] max-w-sm pt-0.5">
                Import an audio file and select Transcribe Audio to generate an English transcript.
              </p>
            </div>
          </div>
        ) : viewMode === 'script' ? (
          <FullScriptView
            sentences={sentencesList}
            words={wordsList}
            activeSentenceIndex={activeSentenceIndex}
            activeWordIndex={activeWordIndex}
            currentTimeMs={currentTimeMs}
            onSeek={onSeek}
            onWordClick={onWordClick}
            onTranslateWord={handleWordTranslate}
            onTextSelection={handleTextSelection}
            autoScroll={autoScroll}
            searchQuery={searchQuery}
          />
        ) : (
          <TimelineView
            blocks={timelineBlocks}
            activeBlockIndex={activeBlockIndex}
            currentTimeMs={currentTimeMs}
            onSeek={onSeek}
            onWordClick={onWordClick}
            onTranslateBlock={handleOpenTranslationPopover}
            onTranslateWord={handleWordTranslate}
            onTextSelection={handleTextSelection}
            autoScroll={autoScroll}
            searchQuery={searchQuery}
          />
        )}
      </div>

      {/* Floating Translate Action Chip on Text Selection: Tactile Primary Keycap Pill */}
      {selectionChip && typeof document !== 'undefined' && createPortal(
        <button
          type="button"
          data-testid="selection-translate-trigger"
          onClick={handleChipClick}
          style={{
            position: 'fixed',
            top: `${selectionChip.top}px`,
            left: `${selectionChip.left}px`,
          }}
          className="z-50 inline-flex items-center gap-1.5 rounded-full border border-[#C94B2D] bg-[#E05A3A] px-2.5 py-1 text-xs font-medium text-white shadow-[0_2px_0_0_#A93C21] hover:bg-[#D14F30] active:translate-y-[1px] active:shadow-none transition-all animate-in fade-in zoom-in-95 duration-100 cursor-pointer"
          title="Translate selected text"
          aria-label="Translate selected text"
        >
          <Languages className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>Translate</span>
        </button>,
        document.body
      )}

      {/* Contextual Non-blocking Translation Popover */}
      {popoverText && (
        <TranslationPopover
          text={popoverText}
          isOpen={isPopoverOpen}
          onClose={() => {
            setIsPopoverOpen(false);
            setPopoverText(null);
          }}
          onSelectIdiom={handleSelectIdiom}
        />
      )}
    </div>
  );
};
