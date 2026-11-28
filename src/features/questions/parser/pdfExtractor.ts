/**
 * Stage A — PDF Extractor using pdfjs-dist.
 * Dynamically imports pdfjs-dist so headless Node tests never fail on browser-only
 * worker URLs, and groups PDF text items by Y-coordinate with column & bold inference.
 */

import {
  normalizeTextRaw,
  type DocBlock,
  type DocParagraphBlock,
  type DocRun,
  type ExtractedDocument,
} from './irTypes.ts';

interface PdfTextItemLike {
  str: string;
  transform?: number[];
  width?: number;
  height?: number;
  fontName?: string;
  hasEOL?: boolean;
}

interface PositionedItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  bold: boolean;
  italic: boolean;
}

const BOLD_FONT_RE = /bold|black|heavy|semibold|demi|medi/i;
const ITALIC_FONT_RE = /italic|oblique/i;

function groupPageItemsIntoBlocks(rawItems: PdfTextItemLike[]): DocBlock[] {
  const positioned: PositionedItem[] = [];

  for (const item of rawItems) {
    if (typeof item.str !== 'string') continue;
    const normalized = normalizeTextRaw(item.str);
    if (!normalized.trim()) continue;

    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 12, 0, 0];
    const x = transform[4] ?? 0;
    const y = transform[5] ?? 0;
    const height =
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : Math.abs(transform[3] ?? 12) || 12;
    const width =
      typeof item.width === 'number' && item.width >= 0
        ? item.width
        : normalized.length * height * 0.5;
    const fontName = item.fontName ?? '';

    positioned.push({
      text: normalized,
      x,
      y,
      width,
      height,
      bold: BOLD_FONT_RE.test(fontName),
      italic: ITALIC_FONT_RE.test(fontName),
    });
  }

  if (positioned.length === 0) return [];

  // Sort top-to-bottom (higher Y first in PDF coordinates), then left-to-right
  positioned.sort((a, b) => {
    if (Math.abs(a.y - b.y) > 2) return b.y - a.y;
    return a.x - b.x;
  });

  // Cluster items into visual lines by Y-tolerance
  const lines: { y: number; height: number; items: PositionedItem[] }[] = [];
  for (const item of positioned) {
    const match = lines.find(
      (line) => Math.abs(line.y - item.y) <= Math.max(4, Math.max(line.height, item.height) * 0.45),
    );
    if (match) {
      match.items.push(item);
      match.height = Math.max(match.height, item.height);
    } else {
      lines.push({ y: item.y, height: item.height, items: [item] });
    }
  }

  lines.sort((a, b) => b.y - a.y);

  const blocks: DocBlock[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    const runs: DocRun[] = [];

    for (let i = 0; i < line.items.length; i++) {
      const cur = line.items[i];
      if (i > 0) {
        const prev = line.items[i - 1];
        const gap = cur.x - (prev.x + prev.width);
        const avgCharWidth = Math.max(
          3.5,
          prev.width / Math.max(1, prev.text.length),
        );
        if (gap > avgCharWidth * 2.5) {
          runs.push({ text: '\t', isTab: true });
        } else if (gap > avgCharWidth * 0.35 && !prev.text.endsWith(' ') && !cur.text.startsWith(' ')) {
          runs.push({ text: ' ' });
        }
      }
      runs.push({
        text: cur.text,
        bold: cur.bold || undefined,
        italic: cur.italic || undefined,
      });
    }

    const joined = runs
      .map((r) => (r.isTab ? '   ' : r.text))
      .join('')
      .replace(/[ ]{2,}/g, ' ')
      .trim();

    if (!joined) continue;

    const bulletMatch = joined.match(/^([•▪◦●○\-*])\s+(.*)$/);
    if (bulletMatch) {
      const strippedText = bulletMatch[2].trim();
      const para: DocParagraphBlock = {
        kind: 'paragraph',
        runs: [{ text: strippedText }],
        text: strippedText,
        isListItem: true,
        listOrdered: false,
        listMarker: '•',
        indentLevel: 0,
      };
      blocks.push(para);
    } else {
      blocks.push({
        kind: 'paragraph',
        runs,
        text: joined,
        indentLevel: 0,
      });
    }
  }

  return blocks;
}

export async function extractPdfBlocks(bytes: Uint8Array): Promise<ExtractedDocument> {
  const warnings: string[] = [];
  try {
    const pdfjsLib = await import('pdfjs-dist');
    if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      const { default: workerSrc } = await import('pdfjs-dist/build/pdf.worker.mjs?url');
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
    }
    const loadingTask = pdfjsLib.getDocument({
      data: bytes.slice(),
      useSystemFonts: true,
      disableFontFace: true,
    });

    const doc = await loadingTask.promise;
    const allBlocks: DocBlock[] = [];

    try {
      for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
        const page = await doc.getPage(pageNum);
        const textContent = await page.getTextContent();
        const pageBlocks = groupPageItemsIntoBlocks(
          textContent.items as PdfTextItemLike[],
        );
        allBlocks.push(...pageBlocks);
      }
    } finally {
      await doc.cleanup().catch(() => {});
      await loadingTask.destroy().catch(() => {});
    }

    return {
      blocks: allBlocks,
      assets: {},
      warnings,
      sourceFormat: 'pdf',
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`PDF extraction fallback: ${msg}`);
    return {
      blocks: [],
      assets: {},
      warnings,
      sourceFormat: 'pdf',
    };
  }
}
