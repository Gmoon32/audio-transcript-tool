/**
 * Stage A — Plain Text (.txt) Extractor.
 * Normalizes Unicode NFC, detects bullet lists, pipe-delimited tables, and
 * consecutive tab-aligned multi-column tables into DocBlock[].
 */

import {
  normalizeTextRaw,
  type DocBlock,
  type DocParagraphBlock,
  type DocTableBlock,
  type DocTableCell,
  type ExtractedDocument,
} from './irTypes.ts';

const PIPE_SEPARATOR_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;
const BULLET_LINE_RE = /^(\s*)([•▪◦●○\-*])\s+(.*)$/;

function parsePipeCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

function makeCell(text: string, isHeader = false): DocTableCell {
  const clean = text.trim();
  const paragraphs: DocParagraphBlock[] = clean
    ? [
        {
          kind: 'paragraph',
          runs: [{ text: clean, bold: isHeader || undefined }],
          text: clean,
          indentLevel: 0,
        },
      ]
    : [];
  return {
    paragraphs,
    text: clean,
    colSpan: 1,
    rowSpan: 1,
    isHeader: isHeader || undefined,
    imageIds: [],
  };
}

function isPipeRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = parsePipeCells(trimmed);
  return cells.length >= 2;
}

function splitTabRow(line: string): string[] {
  return line.split(/\t+/).map((s) => s.trim());
}

export function extractTextBlocks(rawText: string): ExtractedDocument {
  const normalized = normalizeTextRaw(rawText);
  const rawLines = normalized.split(/\r?\n/);
  const blocks: DocBlock[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Pipe-delimited Markdown / ASCII table (requires >= 2 consecutive pipe rows)
    if (isPipeRow(line)) {
      const tableLines: string[] = [];
      let j = i;
      while (j < rawLines.length && isPipeRow(rawLines[j])) {
        tableLines.push(rawLines[j]);
        j++;
      }

      const dataLines = tableLines.filter((l) => !PIPE_SEPARATOR_RE.test(l));
      if (dataLines.length >= 2) {
        const hasHeaderSep = tableLines.length >= 2 && PIPE_SEPARATOR_RE.test(tableLines[1]);
        const rows = dataLines.map((rowLine, idx) =>
          parsePipeCells(rowLine).map((cellText) => makeCell(cellText, hasHeaderSep && idx === 0)),
        );
        const table: DocTableBlock = { kind: 'table', rows, hasBorders: true };
        blocks.push(table);
        i = j;
        continue;
      }
    }

    // 2. Tab-aligned table (>= 2 consecutive non-empty lines with >= 2 tab columns)
    if (line.includes('\t')) {
      const candidateLines: string[][] = [];
      let j = i;
      while (j < rawLines.length && rawLines[j].trim() && rawLines[j].includes('\t')) {
        const cols = splitTabRow(rawLines[j]);
        if (cols.length < 2) break;
        candidateLines.push(cols);
        j++;
      }

      // Only treat as a table when >= 2 rows share multi-column layout and aren't just "A.\tOption" lists
      const looksLikeOptionList = candidateLines.every(
        (cols) => cols.length === 2 && /^[A-J][.):]?$/.test(cols[0]),
      );
      if (candidateLines.length >= 2 && !looksLikeOptionList) {
        const maxCols = Math.max(...candidateLines.map((r) => r.length));
        const rows = candidateLines.map((cols) => {
          const padded = [...cols];
          while (padded.length < maxCols) padded.push('');
          return padded.map((cellText) => makeCell(cellText));
        });
        blocks.push({ kind: 'table', rows, hasBorders: true });
        i = j;
        continue;
      }
    }

    // 3. Bullet line
    const bulletMatch = line.match(BULLET_LINE_RE);
    if (bulletMatch) {
      const indentSpaces = bulletMatch[1].replace(/\t/g, '  ').length;
      const content = bulletMatch[3].replace(/[ \t]+/g, ' ').trim();
      if (content) {
        blocks.push({
          kind: 'paragraph',
          runs: [{ text: content }],
          text: content,
          isListItem: true,
          listOrdered: false,
          listMarker: '•',
          indentLevel: Math.min(4, Math.floor(indentSpaces / 2)),
        });
      }
      i++;
      continue;
    }

    // 4. Regular paragraph line
    const leadingSpaces = (line.match(/^(\s*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
    // Preserve column spacing so the analyzer can split inline answer choices.
    const text = line.trim();
    if (text) {
      blocks.push({
        kind: 'paragraph',
        runs: [{ text }],
        text,
        indentLevel: Math.min(4, Math.floor(leadingSpaces / 2)),
      });
    }
    i++;
  }

  return {
    blocks,
    assets: {},
    warnings: [],
    sourceFormat: 'txt',
  };
}
