import type {
  FullScriptSentencePayload,
  Sentence,
  TimelineBlockPayload,
} from '../types';

export interface SearchWordHighlight {
  wordIndex: number;
  start: number;
  end: number;
}

export interface SearchMatch {
  id: string;
  itemIndex: number;
  occurrenceIndex: number;
  wordHighlights: SearchWordHighlight[];
  textStart: number;
  textEnd: number;
  startMs: number;
}

export interface WordHighlightRange {
  start: number;
  end: number;
  matchId: string;
  isActive: boolean;
  isAnchor: boolean;
}

export interface TextSegment {
  text: string;
  matchId: string | null;
  isActive: boolean;
  isAnchor: boolean;
}

interface MatchableWord {
  text: string;
  punctuatedText?: string | null;
  startMs: number;
}

interface MatchableItem {
  text: string;
  startMs: number;
  words?: MatchableWord[];
}

interface WordOffset {
  wordIndex: number;
  start: number;
  end: number;
  startMs: number;
  length: number;
}

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase();
}

function collectWordModeMatches(
  words: MatchableWord[],
  fallbackStartMs: number,
  itemIndex: number,
  idPrefix: 'script' | 'timeline',
  needle: string,
): SearchMatch[] {
  const displayTexts = words.map((word) => word.punctuatedText || word.text);
  const wordOffsets: WordOffset[] = [];
  let offsetCursor = 0;

  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const length = displayTexts[wordIndex].length;
    const start = offsetCursor;
    const end = start + length;
    wordOffsets.push({
      wordIndex,
      start,
      end,
      startMs: words[wordIndex].startMs,
      length,
    });
    offsetCursor = end + 1; // +1 for single-space join separator
  }

  const haystack = displayTexts.join(' ').toLowerCase();
  const matches: SearchMatch[] = [];
  let searchCursor = 0;
  let wordPtr = 0;
  let occurrenceIndex = 0;

  while (true) {
    const pos = haystack.indexOf(needle, searchCursor);
    if (pos === -1) break;

    const matchEnd = pos + needle.length;
    while (wordPtr < wordOffsets.length && wordOffsets[wordPtr].end <= pos) {
      wordPtr++;
    }

    const wordHighlights: SearchWordHighlight[] = [];
    for (let k = wordPtr; k < wordOffsets.length && wordOffsets[k].start < matchEnd; k++) {
      const w = wordOffsets[k];
      const start = Math.max(0, pos - w.start);
      const end = Math.min(w.length, matchEnd - w.start);
      if (end > start) {
        wordHighlights.push({ wordIndex: w.wordIndex, start, end });
      }
    }

    const startMs =
      wordHighlights.length > 0
        ? words[wordHighlights[0].wordIndex].startMs
        : fallbackStartMs;

    matches.push({
      id: `${idPrefix}-${itemIndex}-${occurrenceIndex}`,
      itemIndex,
      occurrenceIndex,
      wordHighlights,
      textStart: pos,
      textEnd: matchEnd,
      startMs,
    });

    occurrenceIndex++;
    searchCursor = matchEnd;
  }

  return matches;
}

function collectTextModeMatches(
  text: string,
  startMs: number,
  itemIndex: number,
  idPrefix: 'script' | 'timeline',
  needle: string,
): SearchMatch[] {
  const haystack = (text ?? '').toLowerCase();
  const matches: SearchMatch[] = [];
  let searchCursor = 0;
  let occurrenceIndex = 0;

  while (true) {
    const pos = haystack.indexOf(needle, searchCursor);
    if (pos === -1) break;

    const matchEnd = pos + needle.length;
    matches.push({
      id: `${idPrefix}-${itemIndex}-${occurrenceIndex}`,
      itemIndex,
      occurrenceIndex,
      wordHighlights: [],
      textStart: pos,
      textEnd: matchEnd,
      startMs,
    });

    occurrenceIndex++;
    searchCursor = matchEnd;
  }

  return matches;
}

function collectItemMatches(
  item: MatchableItem,
  itemIndex: number,
  idPrefix: 'script' | 'timeline',
  needle: string,
): SearchMatch[] {
  if ('words' in item && Array.isArray(item.words) && item.words.length > 0) {
    return collectWordModeMatches(item.words, item.startMs, itemIndex, idPrefix, needle);
  }
  return collectTextModeMatches(item.text, item.startMs, itemIndex, idPrefix, needle);
}

/**
 * Finds all non-overlapping case-insensitive matches across Full Script sentences.
 */
export function findScriptSearchMatches(
  sentences: (Sentence | FullScriptSentencePayload)[],
  query: string,
): SearchMatch[] {
  const needle = normalizeQuery(query);
  if (!needle || !sentences || sentences.length === 0) return [];

  const results: SearchMatch[] = [];
  for (let i = 0; i < sentences.length; i++) {
    results.push(...collectItemMatches(sentences[i], i, 'script', needle));
  }
  return results;
}

/**
 * Finds all non-overlapping case-insensitive matches across non-silence Timeline blocks.
 */
export function findTimelineSearchMatches(
  blocks: TimelineBlockPayload[],
  query: string,
): SearchMatch[] {
  const needle = normalizeQuery(query);
  if (!needle || !blocks || blocks.length === 0) return [];

  const results: SearchMatch[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.isSilence === true) continue;
    results.push(...collectItemMatches(block, i, 'timeline', needle));
  }
  return results;
}

/**
 * Steps the active search match index circularly in the given direction.
 * Returns -1 when total <= 0.
 */
export function stepSearchMatchIndex(
  currentIndex: number,
  total: number,
  direction: 'next' | 'prev',
): number {
  if (total <= 0) return -1;
  if (direction === 'next') {
    return currentIndex < 0 ? 0 : (currentIndex + 1) % total;
  }
  return currentIndex < 0 ? total - 1 : (currentIndex - 1 + total) % total;
}

/**
 * Groups an item's SearchMatch word highlights by wordIndex, sorted by start offset.
 */
export function buildItemWordHighlightMap(
  itemMatches: SearchMatch[],
  activeMatchId: string | null,
): Map<number, WordHighlightRange[]> {
  const map = new Map<number, WordHighlightRange[]>();

  for (const match of itemMatches) {
    const isActive = match.id === activeMatchId;
    for (let hi = 0; hi < match.wordHighlights.length; hi++) {
      const wh = match.wordHighlights[hi];
      let list = map.get(wh.wordIndex);
      if (!list) {
        list = [];
        map.set(wh.wordIndex, list);
      }
      list.push({
        start: wh.start,
        end: wh.end,
        matchId: match.id,
        isActive,
        isAnchor: hi === 0,
      });
    }
  }

  for (const list of map.values()) {
    if (list.length > 1) {
      list.sort((a, b) => a.start - b.start || a.end - b.end);
    }
  }

  return map;
}

/**
 * Splits text into plain and highlighted segments without dropping or duplicating characters.
 */
export function splitTextByHighlights(
  text: string,
  ranges: Array<{
    start: number;
    end: number;
    matchId: string;
    isActive: boolean;
    isAnchor?: boolean;
  }>,
): TextSegment[] {
  if (!text) return [];
  if (!ranges || ranges.length === 0) {
    return [{ text, matchId: null, isActive: false, isAnchor: false }];
  }

  const normalized = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end))
    .map((r) => ({
      start: Math.max(0, Math.min(text.length, Math.floor(r.start))),
      end: Math.max(0, Math.min(text.length, Math.floor(r.end))),
      matchId: r.matchId,
      isActive: r.isActive,
      isAnchor: Boolean(r.isAnchor),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (normalized.length === 0) {
    return [{ text, matchId: null, isActive: false, isAnchor: false }];
  }

  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const range of normalized) {
    if (range.start < cursor) continue; // Skip overlapping range defensively

    if (range.start > cursor) {
      segments.push({
        text: text.slice(cursor, range.start),
        matchId: null,
        isActive: false,
        isAnchor: false,
      });
    }

    segments.push({
      text: text.slice(range.start, range.end),
      matchId: range.matchId,
      isActive: range.isActive,
      isAnchor: range.isAnchor,
    });
    cursor = range.end;
  }

  if (cursor < text.length) {
    segments.push({
      text: text.slice(cursor),
      matchId: null,
      isActive: false,
      isAnchor: false,
    });
  }

  return segments;
}
