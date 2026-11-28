/**
 * Stage A — DOCX (OOXML) Extractor.
 * Uses jszip + pure-TS xmlParser to extract ordered DocBlock[] (paragraphs, tables,
 * text boxes, and embedded images as portable base64 data: URLs) with full inline
 * formatting, Word auto-numbering resolution, tab leaders, and table spans.
 */

import JSZip from 'jszip';
import {
  findAll,
  findChild,
  findChildren,
  getAttr,
  getTextContent,
  parseXml,
  type XmlNode,
} from './xmlParser.ts';
import {
  guessImageMimeType,
  normalizeTextRaw,
  uint8ArrayToBase64,
  type DocBlock,
  type DocImageBlock,
  type DocParagraphBlock,
  type DocRun,
  type DocTableBlock,
  type DocTableCell,
  type ExtractedDocument,
} from './irTypes.ts';
import type { MediaAsset } from './types.ts';

interface NumberingLevelDef {
  numFmt: string;
  lvlText: string;
  start: number;
}

interface NumberingRegistry {
  abstractNums: Map<string, Map<number, NumberingLevelDef>>;
  numToAbstract: Map<string, string>;
  startOverrides: Map<string, Map<number, number>>;
  counters: Map<string, Map<number, number>>;
}

function toRoman(num: number): string {
  const pairs: [number, string][] = [
    [1000, 'M'],
    [900, 'CM'],
    [500, 'D'],
    [400, 'CD'],
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let n = Math.max(1, num);
  let out = '';
  for (const [val, sym] of pairs) {
    while (n >= val) {
      out += sym;
      n -= val;
    }
  }
  return out;
}

function toAlpha(num: number, upper: boolean): string {
  let n = Math.max(1, num);
  let out = '';
  while (n > 0) {
    n--;
    const code = (upper ? 65 : 97) + (n % 26);
    out = String.fromCharCode(code) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

function formatNumValue(val: number, fmt: string): string {
  switch (fmt) {
    case 'lowerLetter':
      return toAlpha(val, false);
    case 'upperLetter':
      return toAlpha(val, true);
    case 'lowerRoman':
      return toRoman(val).toLowerCase();
    case 'upperRoman':
      return toRoman(val);
    case 'decimalZero':
      return val < 10 ? `0${val}` : String(val);
    default:
      return String(val);
  }
}

function parseNumberingXml(xml: string | null): NumberingRegistry {
  const reg: NumberingRegistry = {
    abstractNums: new Map(),
    numToAbstract: new Map(),
    startOverrides: new Map(),
    counters: new Map(),
  };
  if (!xml) return reg;
  const root = parseXml(xml);
  if (!root) return reg;

  for (const abs of findChildren(root, 'abstractNum')) {
    const absId = getAttr(abs, 'abstractNumId');
    if (!absId) continue;
    const levels = new Map<number, NumberingLevelDef>();
    for (const lvl of findChildren(abs, 'lvl')) {
      const ilvl = Number(getAttr(lvl, 'ilvl') ?? '0');
      const numFmt = getAttr(findChild(lvl, 'numFmt'), 'val') ?? 'decimal';
      const lvlText = getAttr(findChild(lvl, 'lvlText'), 'val') ?? `%${ilvl + 1}.`;
      const start = Number(getAttr(findChild(lvl, 'start'), 'val') ?? '1');
      levels.set(ilvl, {
        numFmt,
        lvlText,
        start: Number.isFinite(start) ? start : 1,
      });
    }
    reg.abstractNums.set(absId, levels);
  }

  for (const numNode of findChildren(root, 'num')) {
    const numId = getAttr(numNode, 'numId');
    const absId = getAttr(findChild(numNode, 'abstractNumId'), 'val');
    if (!numId || !absId) continue;
    reg.numToAbstract.set(numId, absId);

    for (const override of findChildren(numNode, 'lvlOverride')) {
      const ilvl = Number(getAttr(override, 'ilvl') ?? '0');
      const startOverride = getAttr(findChild(override, 'startOverride'), 'val');
      if (startOverride !== undefined) {
        const parsed = Number(startOverride);
        if (Number.isFinite(parsed)) {
          let map = reg.startOverrides.get(numId);
          if (!map) {
            map = new Map();
            reg.startOverrides.set(numId, map);
          }
          map.set(ilvl, parsed);
        }
      }
    }
  }

  return reg;
}

function resolveListMarker(
  reg: NumberingRegistry,
  numId: string,
  ilvl: number,
): { ordered: boolean; marker: string } {
  const absId = reg.numToAbstract.get(numId);
  const levels = absId ? reg.abstractNums.get(absId) : undefined;
  const def = levels?.get(ilvl);
  if (!def) {
    return { ordered: false, marker: '•' };
  }
  if (def.numFmt === 'bullet' || def.numFmt === 'none') {
    return { ordered: false, marker: '•' };
  }

  let numCounters = reg.counters.get(numId);
  if (!numCounters) {
    numCounters = new Map();
    reg.counters.set(numId, numCounters);
  }

  // Reset deeper levels whenever a shallower level advances
  for (const existingLvl of Array.from(numCounters.keys())) {
    if (existingLvl > ilvl) {
      numCounters.delete(existingLvl);
    }
  }

  const prev = numCounters.get(ilvl);
  const overrideStart = reg.startOverrides.get(numId)?.get(ilvl);
  const nextVal = prev === undefined ? (overrideStart ?? def.start) : prev + 1;
  numCounters.set(ilvl, nextVal);

  let marker = def.lvlText.replace(/%(\d+)/g, (_, idxStr: string) => {
    const targetLvl = Number(idxStr) - 1;
    const lvlDef = levels?.get(targetLvl) ?? def;
    const val = numCounters!.get(targetLvl) ?? lvlDef.start;
    return formatNumValue(val, lvlDef.numFmt);
  });

  // Clean up any Symbol PUA bullets if a malformed doc uses one
  marker = marker.replace(/[\uF000-\uF0FF]/g, '•').trim();
  return { ordered: true, marker: marker || `${nextVal}.` };
}

function parseRelsXml(xml: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  const root = parseXml(xml);
  if (!root) return map;
  for (const rel of findChildren(root, 'Relationship')) {
    const id = getAttr(rel, 'Id');
    const target = getAttr(rel, 'Target');
    if (!id || !target) continue;
    let normalized = target.replace(/\\/g, '/');
    if (normalized.startsWith('/')) {
      normalized = normalized.slice(1);
    } else if (normalized.startsWith('../')) {
      normalized = normalized.replace(/^(\.\.\/)+/, '');
    } else if (!normalized.startsWith('word/')) {
      normalized = `word/${normalized}`;
    }
    map.set(id, normalized);
  }
  return map;
}

function isToggleOn(node: XmlNode | undefined): boolean {
  if (!node) return false;
  const val = getAttr(node, 'val');
  if (val === undefined) return true;
  const lower = val.toLowerCase();
  return lower !== '0' && lower !== 'false' && lower !== 'none';
}

function hasParagraphBorder(pPr: XmlNode | undefined): boolean {
  const pBdr = findChild(pPr, 'pBdr');
  if (!pBdr) return false;
  for (const side of ['top', 'bottom', 'left', 'right', 'bar', 'between']) {
    const el = findChild(pBdr, side);
    if (el) {
      const val = (getAttr(el, 'val') ?? '').toLowerCase();
      if (val && val !== 'none' && val !== 'nil') return true;
    }
  }
  return false;
}

function hasTabLeaderInParagraph(pPr: XmlNode | undefined): boolean {
  const tabs = findChild(pPr, 'tabs');
  if (!tabs) return false;
  for (const tab of findChildren(tabs, 'tab')) {
    const leader = (getAttr(tab, 'leader') ?? '').toLowerCase();
    if (leader === 'dot' || leader === 'underscore' || leader === 'heavy' || leader === 'hyphen') {
      return true;
    }
  }
  return false;
}

function hasTableBorders(tblPr: XmlNode | undefined): boolean {
  const tblBorders = findChild(tblPr, 'tblBorders');
  if (!tblBorders) return true; // Default assumption when unspecified
  let sawSide = false;
  for (const side of ['top', 'bottom', 'left', 'right', 'insideH', 'insideV']) {
    const el = findChild(tblBorders, side);
    if (el) {
      sawSide = true;
      const val = (getAttr(el, 'val') ?? '').toLowerCase();
      if (val && val !== 'none' && val !== 'nil') return true;
    }
  }
  return !sawSide;
}

interface ExtractContext {
  zip: JSZip;
  rels: Map<string, string>;
  numbering: NumberingRegistry;
  assets: Record<string, MediaAsset>;
  relToAssetId: Map<string, string>;
  assetCounter: number;
  warnings: string[];
}

async function resolveImageAsset(
  ctx: ExtractContext,
  relId: string,
  altText?: string,
  widthPx?: number,
  heightPx?: number,
): Promise<string | null> {
  const existing = ctx.relToAssetId.get(relId);
  if (existing) return existing;

  const targetPath = ctx.rels.get(relId);
  if (!targetPath) return null;

  const file =
    ctx.zip.file(targetPath) ??
    ctx.zip.file(targetPath.replace(/^word\//, '')) ??
    Object.values(ctx.zip.files).find(
      (f) => f.name.toLowerCase() === targetPath.toLowerCase(),
    );

  if (!file) {
    ctx.warnings.push(`Embedded image "${targetPath}" (${relId}) was not found in archive.`);
    return null;
  }

  const rawBytes = await file.async('uint8array');
  const mimeType = guessImageMimeType(targetPath);
  const base64 = uint8ArrayToBase64(rawBytes);

  ctx.assetCounter += 1;
  const assetId = `asset-${ctx.assetCounter}`;
  ctx.assets[assetId] = {
    id: assetId,
    mimeType,
    url: `data:${mimeType};base64,${base64}`,
    altText: altText?.trim() || undefined,
    width: widthPx,
    height: heightPx,
    sourceRef: targetPath,
  };
  ctx.relToAssetId.set(relId, assetId);
  return assetId;
}

interface ExtractedParagraphResult {
  paragraph: DocParagraphBlock | null;
  images: DocImageBlock[];
  textBoxBlocks: DocBlock[];
}

async function extractParagraph(
  pNode: XmlNode,
  ctx: ExtractContext,
  boxedOverride = false,
): Promise<ExtractedParagraphResult> {
  const pPr = findChild(pNode, 'pPr');
  const pStyle = getAttr(findChild(pPr, 'pStyle'), 'val');
  const outlineLvlAttr = getAttr(findChild(pPr, 'outlineLvl'), 'val');
  const outlineLevel =
    outlineLvlAttr !== undefined && Number.isFinite(Number(outlineLvlAttr))
      ? Number(outlineLvlAttr)
      : undefined;

  const hasLeader = hasTabLeaderInParagraph(pPr);
  const hasBorder = hasParagraphBorder(pPr);

  const numPr = findChild(pPr, 'numPr');
  const numId = getAttr(findChild(numPr, 'numId'), 'val');
  const ilvlAttr = getAttr(findChild(numPr, 'ilvl'), 'val');
  const ilvl = ilvlAttr !== undefined && Number.isFinite(Number(ilvlAttr)) ? Number(ilvlAttr) : 0;

  let isListItem = false;
  let listOrdered: boolean | undefined;
  let listMarker: string | undefined;
  let listNumId: string | undefined;
  if (numId && numId !== '0') {
    isListItem = true;
    listNumId = numId;
    const resolved = resolveListMarker(ctx.numbering, numId, ilvl);
    listOrdered = resolved.ordered;
    listMarker = resolved.marker;
  }

  const indNode = findChild(pPr, 'ind');
  const leftTwips = Number(getAttr(indNode, 'left') ?? '0');
  const indentLevel = isListItem
    ? ilvl
    : Number.isFinite(leftTwips) && leftTwips > 0
      ? Math.min(4, Math.floor(leftTwips / 720))
      : 0;

  const runs: DocRun[] = [];
  const images: DocImageBlock[] = [];
  const textBoxBlocks: DocBlock[] = [];

  async function processRunNode(runNode: XmlNode): Promise<void> {
    const rPr = findChild(runNode, 'rPr');
    const bold = isToggleOn(findChild(rPr, 'b'));
    const italic = isToggleOn(findChild(rPr, 'i'));
    const underline = isToggleOn(findChild(rPr, 'u'));

    for (const child of runNode.children) {
      const name = child.localName;
      if (name === 't' || name === 'delText') {
        if (name === 'delText') continue; // Skip deleted track changes
        const raw = normalizeTextRaw(getTextContent(child));
        if (raw.length > 0) {
          runs.push({
            text: raw,
            bold: bold || undefined,
            italic: italic || undefined,
            underline: underline || undefined,
          });
        }
      } else if (name === 'tab') {
        runs.push({
          text: hasLeader ? ' _____ ' : '\t',
          isTab: true,
          isTabLeader: hasLeader || undefined,
        });
      } else if (name === 'br' || name === 'cr') {
        const brType = getAttr(child, 'type');
        if (brType !== 'page') {
          runs.push({ text: '\n', isLineBreak: true });
        }
      } else if (name === 'drawing' || name === 'pict' || name === 'object') {
        // Extract embedded text boxes inside drawing/pict
        const txbxList = findAll(child, 'txbxContent');
        for (const txbx of txbxList) {
          const inner = await extractContainerBlocks(txbx, ctx, true);
          textBoxBlocks.push(...inner);
        }

        // Extract images (<a:blip r:embed="..."/> or <v:imagedata r:id="..."/>)
        const docPr = findAll(child, 'docPr')[0];
        const altText = getAttr(docPr, 'descr') ?? getAttr(docPr, 'name');
        const extent = findAll(child, 'extent')[0];
        const cx = Number(getAttr(extent, 'cx') ?? '');
        const cy = Number(getAttr(extent, 'cy') ?? '');
        const widthPx = Number.isFinite(cx) && cx > 0 ? Math.round(cx / 9525) : undefined;
        const heightPx = Number.isFinite(cy) && cy > 0 ? Math.round(cy / 9525) : undefined;

        const blips = findAll(child, 'blip');
        for (const blip of blips) {
          const relId = getAttr(blip, 'embed') ?? getAttr(blip, 'link');
          if (relId) {
            const assetId = await resolveImageAsset(ctx, relId, altText, widthPx, heightPx);
            if (assetId) {
              images.push({ kind: 'image', assetId, altText });
            }
          }
        }

        const vImages = findAll(child, 'imagedata');
        for (const vImg of vImages) {
          const relId = getAttr(vImg, 'id') ?? getAttr(vImg, 'relid');
          if (relId) {
            const assetId = await resolveImageAsset(ctx, relId, altText, widthPx, heightPx);
            if (assetId) {
              images.push({ kind: 'image', assetId, altText });
            }
          }
        }
      }
    }
  }

  async function walkParagraphChildren(container: XmlNode): Promise<void> {
    for (const child of container.children) {
      const name = child.localName;
      if (name === 'r') {
        await processRunNode(child);
      } else if (
        name === 'hyperlink' ||
        name === 'smartTag' ||
        name === 'ins' ||
        name === 'fldSimple' ||
        name === 'sdt' ||
        name === 'sdtContent'
      ) {
        await walkParagraphChildren(child);
      }
    }
  }

  await walkParagraphChildren(pNode);

  // Merge consecutive text runs with identical styling for cleaner IR
  const mergedRuns: DocRun[] = [];
  for (const run of runs) {
    const prev = mergedRuns[mergedRuns.length - 1];
    if (
      prev &&
      !prev.isLineBreak &&
      !prev.isTab &&
      !run.isLineBreak &&
      !run.isTab &&
      Boolean(prev.bold) === Boolean(run.bold) &&
      Boolean(prev.italic) === Boolean(run.italic) &&
      Boolean(prev.underline) === Boolean(run.underline)
    ) {
      prev.text += run.text;
    } else {
      mergedRuns.push({ ...run });
    }
  }

  const rawText = mergedRuns.map((r) => r.text).join('');
  const trimmedText = rawText.replace(/[ \t]+/g, ' ').trim();

  const paragraph: DocParagraphBlock | null =
    trimmedText.length > 0
      ? {
          kind: 'paragraph',
          runs: mergedRuns,
          text: trimmedText,
          outlineLevel,
          styleName: pStyle,
          isListItem: isListItem || undefined,
          listOrdered,
          listMarker,
          listNumId,
          indentLevel,
          hasBorder: hasBorder || undefined,
          boxed: boxedOverride || hasBorder || undefined,
        }
      : null;

  return { paragraph, images, textBoxBlocks };
}

async function extractTable(tblNode: XmlNode, ctx: ExtractContext): Promise<DocTableBlock> {
  const tblPr = findChild(tblNode, 'tblPr');
  const borders = hasTableBorders(tblPr);

  const trNodes = findChildren(tblNode, 'tr');
  const rows: DocTableCell[][] = [];
  // Track vertically merged anchor cells by logical grid column index
  const activeVMerge = new Map<number, DocTableCell>();

  for (let rowIdx = 0; rowIdx < trNodes.length; rowIdx++) {
    const tr = trNodes[rowIdx];
    const trPr = findChild(tr, 'trPr');
    const explicitHeader = Boolean(findChild(trPr, 'tblHeader'));

    const rowCells: DocTableCell[] = [];
    let gridCol = 0;

    for (const tc of findChildren(tr, 'tc')) {
      const tcPr = findChild(tc, 'tcPr');
      const gridSpanAttr = getAttr(findChild(tcPr, 'gridSpan'), 'val');
      const colSpan =
        gridSpanAttr !== undefined && Number(gridSpanAttr) > 1 ? Number(gridSpanAttr) : 1;

      const vMergeNode = findChild(tcPr, 'vMerge');
      const vMergeVal = vMergeNode ? (getAttr(vMergeNode, 'val') ?? 'continue') : undefined;

      if (vMergeNode && vMergeVal !== 'restart') {
        const anchor = activeVMerge.get(gridCol);
        if (anchor) {
          anchor.rowSpan += 1;
        }
        gridCol += colSpan;
        continue;
      }

      const cellParagraphs: DocParagraphBlock[] = [];
      const cellImageIds: string[] = [];

      for (const child of tc.children) {
        if (child.localName === 'p') {
          const res = await extractParagraph(child, ctx);
          if (res.paragraph) cellParagraphs.push(res.paragraph);
          for (const img of res.images) cellImageIds.push(img.assetId);
          for (const tb of res.textBoxBlocks) {
            if (tb.kind === 'paragraph') cellParagraphs.push(tb);
            else if (tb.kind === 'image') cellImageIds.push(tb.assetId);
          }
        } else if (child.localName === 'tbl') {
          // Flatten nested tables inside cells into paragraphs so no data is dropped
          const nested = await extractTable(child, ctx);
          for (const nRow of nested.rows) {
            const joined = nRow
              .map((c) => c.text)
              .filter(Boolean)
              .join(' | ');
            if (joined) {
              cellParagraphs.push({
                kind: 'paragraph',
                runs: [{ text: joined }],
                text: joined,
                indentLevel: 0,
              });
            }
          }
        }
      }

      const cellText = cellParagraphs.map((p) => p.text).join('\n').trim();
      const cell: DocTableCell = {
        paragraphs: cellParagraphs,
        text: cellText,
        colSpan,
        rowSpan: 1,
        isHeader: explicitHeader || undefined,
        imageIds: cellImageIds,
      };

      if (vMergeVal === 'restart') {
        for (let c = gridCol; c < gridCol + colSpan; c++) {
          activeVMerge.set(c, cell);
        }
      } else {
        for (let c = gridCol; c < gridCol + colSpan; c++) {
          activeVMerge.delete(c);
        }
      }

      rowCells.push(cell);
      gridCol += colSpan;
    }

    if (rowCells.length > 0) {
      rows.push(rowCells);
    }
  }

  // Heuristic header detection for row 0 when tblHeader isn't set
  if (rows.length >= 2) {
    const firstRow = rows[0];
    const nonEmpty = firstRow.filter((c) => c.text.length > 0);
    const allBoldNoBlanks =
      nonEmpty.length > 0 &&
      nonEmpty.every(
        (c) =>
          c.paragraphs.length > 0 &&
          c.paragraphs.every((p) => p.runs.length > 0 && p.runs.every((r) => r.bold || !r.text.trim())) &&
          !/\[\s*\d{1,2}\s*\]|[_…]{3,}/.test(c.text),
      );
    if (allBoldNoBlanks) {
      for (const c of firstRow) c.isHeader = true;
    }
  }

  return {
    kind: 'table',
    rows,
    hasBorders: borders,
  };
}

async function extractContainerBlocks(
  container: XmlNode,
  ctx: ExtractContext,
  boxedOverride = false,
): Promise<DocBlock[]> {
  const blocks: DocBlock[] = [];

  for (const child of container.children) {
    const name = child.localName;
    if (name === 'p') {
      const res = await extractParagraph(child, ctx, boxedOverride);
      if (res.paragraph) blocks.push(res.paragraph);
      for (const img of res.images) blocks.push(img);
      for (const tb of res.textBoxBlocks) blocks.push(tb);
    } else if (name === 'tbl') {
      const table = await extractTable(child, ctx);
      if (table.rows.length > 0) blocks.push(table);
    } else if (name === 'sdt') {
      const sdtContent = findChild(child, 'sdtContent');
      if (sdtContent) {
        const inner = await extractContainerBlocks(sdtContent, ctx, boxedOverride);
        blocks.push(...inner);
      }
    }
  }

  return blocks;
}

/**
 * Extract ordered DocBlock[] and base64 MediaAssets from a .docx Uint8Array.
 */
export async function extractDocxBlocks(bytes: Uint8Array): Promise<ExtractedDocument> {
  const zip = await JSZip.loadAsync(bytes);

  const docXmlFile = zip.file('word/document.xml');
  if (!docXmlFile) {
    throw new Error('Invalid DOCX archive: missing word/document.xml');
  }

  const [docXml, relsXml, numberingXml] = await Promise.all([
    docXmlFile.async('string'),
    zip.file('word/_rels/document.xml.rels')?.async('string') ?? Promise.resolve(null),
    zip.file('word/numbering.xml')?.async('string') ?? Promise.resolve(null),
  ]);

  const docRoot = parseXml(docXml);
  if (!docRoot) {
    throw new Error('Failed to parse word/document.xml');
  }
  const body = findChild(docRoot, 'body') ?? docRoot;

  const ctx: ExtractContext = {
    zip,
    rels: parseRelsXml(relsXml),
    numbering: parseNumberingXml(numberingXml),
    assets: {},
    relToAssetId: new Map(),
    assetCounter: 0,
    warnings: [],
  };

  const blocks = await extractContainerBlocks(body, ctx);

  return {
    blocks,
    assets: ctx.assets,
    warnings: ctx.warnings,
    sourceFormat: 'docx',
  };
}

/**
 * Extract plain line-oriented answer-key text from a .docx file (paragraphs + table rows).
 * Preserves Word auto-numbering prefixes and joins table columns with tabs so multi-column
 * answer key tables are parsed seamlessly by `parseAnswerKey`.
 */
export async function extractAnswerKeyTextFromDocx(bytes: Uint8Array): Promise<string> {
  const extracted = await extractDocxBlocks(bytes);
  const lines: string[] = [];

  for (const block of extracted.blocks) {
    if (block.kind === 'paragraph') {
      let line = block.text;
      if (
        block.isListItem &&
        block.listOrdered &&
        block.listMarker
      ) {
        line = `${block.listMarker} ${line}`;
      }
      if (line.trim()) lines.push(line.trim());
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        const parts = row
          .map((cell) => cell.text.replace(/\s*\n\s*/g, ' ').trim())
          .filter(Boolean);
        if (parts.length > 0) {
          lines.push(parts.join('\t'));
        }
      }
    }
  }

  return lines.join('\n');
}
