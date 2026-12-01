import React, { memo, useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { isTauri } from '@tauri-apps/api/core';
import {
  FileText,
  List,
  Search,
  Download,
  Compass,
  X,
  ChevronUp,
  ChevronDown,
  Languages,
} from '../../../ui/icons';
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
  findScriptSearchMatches,
  findTimelineSearchMatches,
  stepSearchMatchIndex,
  type SearchMatch,
} from '../utils/searchMatches';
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
  currentTimeMs?: number;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
  hasAudio?: boolean;
  isTranscribing?: boolean;
  isPlaying?: boolean;
  onSeek: (timeMs: number) => void;
  onWordClick?: (word: Word | TimelineWordPayload) => void;
  sessionId?: string;
  className?: string;
}

export const SAFARI_DOWNLOAD_REVOKE_DELAY_MS = 10_000;

/**
 * Defers revoking a generated Blob download URL so Safari / WKWebView finishes
 * initiating the download stream before the object URL becomes invalid.
 */
export function scheduleObjectUrlRevoke(
  url: string,
  delayMs: number = SAFARI_DOWNLOAD_REVOKE_DELAY_MS,
): void {
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore URL revocation errors
    }
  }, delayMs);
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

export const TranscriptRenderer: React.FC<TranscriptRendererProps> = memo(({
  transcript: initialTranscript,
  fullScript: initialFullScript,
  timeline: initialTimeline,
  currentTimeMs = 0,
  audioRef,
  hasAudio = false,
  isTranscribing = false,
  isPlaying = false,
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
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(-1);
  const [jumpTick, setJumpTick] = useState<number>(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Contextual Translation Popover state
  const [popoverText, setPopoverText] = useState<string | null>(null);
  const [isPopoverOpen, setIsPopoverOpen] = useState<boolean>(false);

  // Floating selection Translate action chip state
  const [selectionChip, setSelectionChip] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);

  // Export dropdown & scroll container refs
  const [isExportOpen, setIsExportOpen] = useState<boolean>(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const exportRef = useRef<HTMLDivElement | null>(null);
  const exportNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const showExportNotice = useCallback((message: string) => {
    if (exportNoticeTimerRef.current !== null) {
      clearTimeout(exportNoticeTimerRef.current);
    }
    setExportNotice(message);
    exportNoticeTimerRef.current = setTimeout(() => {
      setExportNotice(null);
      exportNoticeTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (exportNoticeTimerRef.current !== null) {
        clearTimeout(exportNoticeTimerRef.current);
        exportNoticeTimerRef.current = null;
      }
    };
  }, []);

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

  // Dismiss selection chip when selection is cleared, scrolled, resized, or on Escape key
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

  useEffect(() => {
    if (!selectionChip) return;
    const container = scrollContainerRef.current;
    const dismiss = () => setSelectionChip(null);

    container?.addEventListener('scroll', dismiss, { passive: true });
    window.addEventListener('resize', dismiss, { passive: true });
    return () => {
      container?.removeEventListener('scroll', dismiss);
      window.removeEventListener('resize', dismiss);
    };
  }, [selectionChip]);

  const wordsList = useMemo(() => {
    if (transcriptData?.words && transcriptData.words.length > 0) {
      return transcriptData.words;
    }
    if (transcriptData?.sentences) {
      return transcriptData.sentences.flatMap((s) => s.words);
    }
    return [];
  }, [transcriptData]);

  const sentencesList = useMemo<(Sentence | FullScriptSentencePayload)[]>(() => {
    if (transcriptData?.sentences && transcriptData.sentences.length > 0) {
      return transcriptData.sentences;
    }
    if (fullScriptData?.sentences) {
      return fullScriptData.sentences;
    }
    return [];
  }, [transcriptData, fullScriptData]);

  const timelineBlocks = useMemo(() => {
    return timelineData?.blocks || [];
  }, [timelineData]);

  // Ordered search matches for the active transcript view
  const searchMatches = useMemo<SearchMatch[]>(() => {
    if (!searchQuery.trim()) return [];
    return viewMode === 'script'
      ? findScriptSearchMatches(sentencesList, searchQuery)
      : findTimelineSearchMatches(timelineBlocks, searchQuery);
  }, [searchQuery, viewMode, sentencesList, timelineBlocks]);

  const effectiveActiveMatchIndex =
    activeMatchIndex >= 0 && activeMatchIndex < searchMatches.length
      ? activeMatchIndex
      : -1;

  const activeMatchId =
    effectiveActiveMatchIndex >= 0 ? searchMatches[effectiveActiveMatchIndex].id : null;

  const handleSearchQueryChange = useCallback((value: string) => {
    setSearchQuery(value);
    setActiveMatchIndex(-1);
  }, []);

  const handleCloseSearch = useCallback(() => {
    setSearchQuery('');
    setActiveMatchIndex(-1);
    setIsSearchOpen(false);
  }, []);

  const handleNavigateMatch = useCallback(
    (direction: 'next' | 'prev') => {
      if (searchMatches.length === 0) return;
      const nextIdx = stepSearchMatchIndex(
        effectiveActiveMatchIndex,
        searchMatches.length,
        direction,
      );
      setActiveMatchIndex(nextIdx);
      setJumpTick((t) => t + 1);
    },
    [effectiveActiveMatchIndex, searchMatches.length],
  );

  const handleViewModeChange = useCallback(
    (nextMode: TranscriptViewMode) => {
      if (nextMode === viewMode) return;
      setViewMode(nextMode);
      if (searchQuery.trim() && effectiveActiveMatchIndex >= 0) {
        const nextMatches =
          nextMode === 'script'
            ? findScriptSearchMatches(sentencesList, searchQuery)
            : findTimelineSearchMatches(timelineBlocks, searchQuery);
        if (nextMatches.length > 0) {
          setActiveMatchIndex(0);
          setJumpTick((t) => t + 1);
        } else {
          setActiveMatchIndex(-1);
        }
      }
    },
    [viewMode, searchQuery, effectiveActiveMatchIndex, sentencesList, timelineBlocks],
  );

  const handleSearchInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      handleNavigateMatch(e.shiftKey ? 'prev' : 'next');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      handleCloseSearch();
    }
  };

  // Scroll the confirmed search match into view when navigating or switching view modes
  useEffect(() => {
    if (!activeMatchId || jumpTick <= 0) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(activeMatchId)
        : activeMatchId;
    const el = container.querySelector<HTMLElement>(`[data-search-match-id="${escapedId}"]`);
    if (!el) return;

    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = reduced ? 'auto' : 'smooth';

    el.scrollIntoView({ behavior, block: 'center', inline: 'nearest' });

    const rafId = window.requestAnimationFrame(() => {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const isOutside =
        elRect.top < containerRect.top ||
        elRect.bottom > containerRect.bottom ||
        elRect.left < containerRect.left ||
        elRect.right > containerRect.right;
      if (isOutside) {
        el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [activeMatchId, jumpTick, viewMode]);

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
  const handleTextSelection = useCallback((text: string, range: Range) => {
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionChip(null);
      return;
    }

    const chipWidth = 104;
    const left = Math.max(12, Math.min(window.innerWidth - chipWidth - 12, rect.left + rect.width / 2 - chipWidth / 2));
    const top = rect.top > 48 ? rect.top - 36 : rect.bottom + 8;

    setSelectionChip({
      text,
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

  // Real File Export with distinct desktop (Tauri) vs browser download paths
  const handleExport = async (format: ExportFormat) => {
    setIsExportOpen(false);
    if (!transcriptData) {
      showExportNotice('No transcript data to export');
      return;
    }

    const triggerBrowserDownload = (content: string, mimeType: string) => {
      const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
      const downloadUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `transcript_${transcriptData.sessionId || 'session'}.${format}`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      scheduleObjectUrlRevoke(downloadUrl);
    };

    try {
      if (isTauri()) {
        const defaultName = `transcript_${transcriptData.sessionId || 'session'}.${format}`;
        let selectedPath: string | null | undefined;
        let dialogAvailable = false;

        try {
          const dialog = await import('@tauri-apps/plugin-dialog');
          if (typeof dialog.save === 'function') {
            dialogAvailable = true;
            selectedPath = await dialog.save({
              defaultPath: defaultName,
              filters: [
                {
                  name: `${format.toUpperCase()} Transcript`,
                  extensions: [format],
                },
              ],
            });
          }
        } catch (dialogErr) {
          console.warn('[TranscriptRenderer] Native save dialog unavailable, using fallback:', dialogErr);
        }

        if (dialogAvailable) {
          if (!selectedPath) {
            return; // User cancelled native save dialog
          }
          await exportTranscript(
            format,
            sessionId || transcriptData.sessionId || undefined,
            transcriptData.id,
            selectedPath,
          );
          showExportNotice(`Exported .${format.toUpperCase()} successfully`);
          return;
        }

        // Fallback when native save dialog is unavailable in Tauri: prefer Rust formatted content if available
        let exportedContent: string | null = null;
        try {
          const res = await exportTranscript(
            format,
            sessionId || transcriptData.sessionId || undefined,
            transcriptData.id,
          );
          exportedContent = res.content ?? null;
        } catch {
          exportedContent = null;
        }
        const generated = generateExportContent(transcriptData, format);
        triggerBrowserDownload(exportedContent ?? generated.content, generated.mimeType);
        showExportNotice(`Exported .${format.toUpperCase()} successfully`);
        return;
      }

      // Browser preview export path (zero Tauri IPC calls)
      const { content, mimeType } = generateExportContent(transcriptData, format);
      triggerBrowserDownload(content, mimeType);
      showExportNotice(`Exported .${format.toUpperCase()} successfully`);
    } catch (err) {
      console.error('Export failed:', err);
      showExportNotice('Export failed');
    }
  };

  const hasContent = Boolean(
    transcriptData &&
      transcriptData.sentences &&
      transcriptData.sentences.length > 0,
  );

  return (
    <div className={`flex flex-col h-full bg-[var(--bg-surface)] overflow-hidden ${className}`}>
      {/* Focused Toolbar: Render ONLY when real transcript has sentences */}
      {hasContent && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs select-none">
          {/* Script and timeline views */}
          <div className="flex items-center gap-1.5">
            <div className="flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-tray)] p-0.5 shadow-2xs">
              <button
                type="button"
                onClick={() => handleViewModeChange('script')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs whitespace-nowrap motion-safe:transition-colors ${
                  viewMode === 'script'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium'
                }`}
                aria-pressed={viewMode === 'script'}
              >
                <FileText className="h-3.5 w-3.5 text-[var(--text-secondary)]" strokeWidth={1.75} />
                <span>Full Script</span>
              </button>

              <button
                type="button"
                onClick={() => handleViewModeChange('timeline')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs whitespace-nowrap motion-safe:transition-colors ${
                  viewMode === 'timeline'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium'
                }`}
                aria-pressed={viewMode === 'timeline'}
              >
                <List className="h-3.5 w-3.5 text-[var(--text-secondary)]" strokeWidth={1.75} />
                <span>Timeline</span>
              </button>
            </div>
          </div>

          {/* Action Tools: Search, Auto-scroll, Export */}
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {/* Search Input / Toggle */}
            {isSearchOpen ? (
              <div
                data-testid="transcript-search-bar"
                className="flex max-w-full items-center gap-0.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] pl-2 pr-1 py-0.5 text-xs shadow-2xs focus-within:border-[var(--accent-primary)] focus-within:ring-2 focus-within:ring-[var(--accent-primary)]/20"
              >
                <Search className="h-3.5 w-3.5 text-[var(--text-muted)] mr-1 shrink-0" strokeWidth={1.75} />
                <input
                  ref={searchInputRef}
                  data-testid="transcript-search-input"
                  type="text"
                  value={searchQuery}
                  onChange={(e) => handleSearchQueryChange(e.target.value)}
                  onKeyDown={handleSearchInputKeyDown}
                  placeholder="Find in transcript..."
                  aria-label="Find in transcript"
                  className="w-28 sm:w-36 min-w-0 bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-hidden focus-visible:outline-none"
                  autoFocus
                />
                {searchQuery.trim().length > 0 && (
                  <>
                    <span
                      data-testid="transcript-search-count"
                      title={
                        searchMatches.length > 0 && effectiveActiveMatchIndex < 0
                          ? 'Press Enter to jump to first match'
                          : undefined
                      }
                      className={`tabular-nums text-[11px] font-medium px-1.5 select-none whitespace-nowrap ${
                        searchMatches.length === 0 ? 'text-[#9A442C]' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {searchMatches.length === 0
                        ? '0/0'
                        : effectiveActiveMatchIndex < 0
                          ? `${searchMatches.length}`
                          : `${effectiveActiveMatchIndex + 1}/${searchMatches.length}`}
                    </span>
                    <span className="sr-only" aria-live="polite">
                      {searchMatches.length === 0
                        ? 'No matches found'
                        : effectiveActiveMatchIndex < 0
                          ? `${searchMatches.length} matches found. Press Enter to jump to first match.`
                          : `Match ${effectiveActiveMatchIndex + 1} of ${searchMatches.length}`}
                    </span>
                  </>
                )}
                <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-subtle)]" aria-hidden="true" />
                <button
                  type="button"
                  data-testid="transcript-search-prev"
                  onClick={() => handleNavigateMatch('prev')}
                  disabled={searchMatches.length === 0}
                  aria-label="Previous match"
                  title="Previous match (Shift+Enter)"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:pointer-events-none motion-safe:transition-colors"
                >
                  <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  data-testid="transcript-search-next"
                  onClick={() => handleNavigateMatch('next')}
                  disabled={searchMatches.length === 0}
                  aria-label="Next match"
                  title="Next match (Enter)"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:pointer-events-none motion-safe:transition-colors"
                >
                  <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  data-testid="transcript-search-close"
                  onClick={handleCloseSearch}
                  aria-label="Close search"
                  title="Close search (Esc)"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] motion-safe:transition-colors"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="transcript-search-open"
                onClick={() => setIsSearchOpen(true)}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-[1px] active:shadow-none motion-safe:transition-colors"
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
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs whitespace-nowrap motion-safe:transition-colors ${
                autoScroll
                  ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-hover)] font-medium'
                  : 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-[1px] active:shadow-none'
              }`}
              title={autoScroll ? 'Auto-scroll is on' : 'Auto-scroll is paused'}
              aria-pressed={autoScroll}
            >
              <Compass className={`h-3.5 w-3.5 ${autoScroll ? 'text-[var(--accent-hover)]' : 'text-[var(--text-muted)]'}`} strokeWidth={1.75} />
              <span>Auto-scroll</span>
            </button>

            {/* Export Dropdown */}
            <div ref={exportRef} className="relative">
              <button
                type="button"
                onClick={() => setIsExportOpen((prev) => !prev)}
                className="flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none whitespace-nowrap motion-safe:transition-colors"
                aria-expanded={isExportOpen}
                aria-haspopup="true"
              >
                <Download className="h-3.5 w-3.5 text-[var(--text-secondary)]" strokeWidth={1.75} />
                <span>Export</span>
                <ChevronDown className="h-3 w-3 text-[var(--text-muted)]" strokeWidth={1.75} />
              </button>

              {isExportOpen && (
                <div className="absolute right-0 top-full z-30 mt-1 w-44 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 shadow-lg text-xs duration-100">
                  <div className="px-3 py-1 font-semibold text-[10px] uppercase tracking-wider text-[var(--text-muted)] border-b border-[var(--bg-subtle)]">
                    Export Format
                  </div>
                  <button
                    type="button"
                    onClick={() => handleExport('srt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[var(--bg-subtle)] text-[var(--text-primary)] text-left font-normal"
                  >
                    <span>Subtitles (.srt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('vtt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[var(--bg-subtle)] text-[var(--text-primary)] text-left font-normal"
                  >
                    <span>WebVTT (.vtt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('txt')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[var(--bg-subtle)] text-[var(--text-primary)] text-left font-normal"
                  >
                    <span>Plain Text (.txt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('json')}
                    className="flex w-full items-center justify-between px-3 py-1.5 hover:bg-[var(--bg-subtle)] text-[var(--text-primary)] text-left font-normal"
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
        <div className="bg-[var(--text-primary)] text-[var(--bg-subtle)] text-xs px-4 py-1.5 flex items-center justify-between shadow-xs select-none">
          <span>{exportNotice}</span>
          <button type="button" onClick={() => setExportNotice(null)} aria-label="Dismiss export notice">
            <X className="h-3 w-3" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* Main Transcript Body Container */}
      <div
        ref={scrollContainerRef}
        className={`relative min-h-0 flex-1 overflow-y-auto ${hasContent ? 'p-4 select-text' : 'transcript-empty select-none'}`}
      >
        {!hasContent ? (
          <div className="transcript-placeholder">
            <List aria-hidden="true" size={20} strokeWidth={1.6} />
            <p>{isTranscribing
              ? 'Preparing your transcript…'
              : hasAudio
                ? 'Your transcript will appear here after transcription.'
                : 'Add an audio file to get started.'}</p>
          </div>
        ) : viewMode === 'script' ? (
          <FullScriptView
            sentences={sentencesList}
            words={wordsList}
            currentTimeMs={currentTimeMs}
            audioRef={audioRef}
            scrollContainerRef={scrollContainerRef}
            isPlaying={isPlaying}
            onSeek={onSeek}
            onWordClick={onWordClick}
            onTranslateWord={handleWordTranslate}
            onTextSelection={handleTextSelection}
            autoScroll={autoScroll}
            searchMatches={searchMatches}
            activeSearchMatchId={activeMatchId}
          />
        ) : (
          <TimelineView
            blocks={timelineBlocks}
            currentTimeMs={currentTimeMs}
            audioRef={audioRef}
            scrollContainerRef={scrollContainerRef}
            isPlaying={isPlaying}
            onSeek={onSeek}
            onWordClick={onWordClick}
            onTranslateBlock={handleOpenTranslationPopover}
            onTranslateWord={handleWordTranslate}
            onTextSelection={handleTextSelection}
            autoScroll={autoScroll}
            searchMatches={searchMatches}
            activeSearchMatchId={activeMatchId}
          />
        )}
      </div>

      {/* Floating Translate Action Chip on Text Selection: Tactile Primary Keycap Pill */}
      {selectionChip && typeof document !== 'undefined' && createPortal(
        <button
          type="button"
          data-testid="selection-translate-trigger"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleChipClick}
          style={{
            position: 'fixed',
            top: `${selectionChip.top}px`,
            left: `${selectionChip.left}px`,
          }}
          className="z-50 inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-hover)] bg-[var(--accent-primary)] px-2.5 py-1 text-xs font-medium text-white hover:bg-[var(--accent-hover)] active:translate-y-[1px] active:shadow-none motion-safe:transition-colors duration-100 cursor-pointer"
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
});

TranscriptRenderer.displayName = 'TranscriptRenderer';
