/**
 * Stage A Intermediate Representation (IR) types and cross-format text utilities.
 * Shared internally by docxExtractor, textExtractor, pdfExtractor, and ieltsAnalyzer.
 */

import type { MediaAsset } from './types.ts';

export interface DocRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  isLineBreak?: boolean;
  isTab?: boolean;
  isTabLeader?: boolean;
}

export interface DocParagraphBlock {
  kind: 'paragraph';
  runs: DocRun[];
  text: string;
  outlineLevel?: number;
  styleName?: string;
  isListItem?: boolean;
  listOrdered?: boolean;
  listMarker?: string;
  listNumId?: string;
  indentLevel: number;
  hasBorder?: boolean;
  boxed?: boolean;
}

export interface DocTableCell {
  paragraphs: DocParagraphBlock[];
  text: string;
  colSpan: number;
  rowSpan: number;
  isHeader?: boolean;
  imageIds: string[];
}

export interface DocTableBlock {
  kind: 'table';
  rows: DocTableCell[][];
  hasBorders: boolean;
}

export interface DocImageBlock {
  kind: 'image';
  assetId: string;
  altText?: string;
}

export type DocBlock = DocParagraphBlock | DocTableBlock | DocImageBlock;

export interface ExtractedDocument {
  blocks: DocBlock[];
  assets: Record<string, MediaAsset>;
  warnings: string[];
  sourceFormat: 'docx' | 'pdf' | 'txt';
}

/**
 * Normalize Unicode to NFC, replace non-breaking spaces and fullwidth brackets,
 * and standardize smart quotes while keeping semantic dashes/ellipses recognizable.
 */
export function normalizeTextRaw(input: string): string {
  return input
    .normalize('NFC')
    .replace(/\u00A0/g, ' ')
    .replace(/\u200B|\u200C|\u200D|\uFEFF/g, '')
    .replace(/［/g, '[')
    .replace(/］/g, ']')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
}

/**
 * Clean up spacing inside a paragraph line while preserving meaningful structure.
 */
export function normalizeInlineSpaces(input: string): string {
  return normalizeTextRaw(input)
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([.,;:!?])(?!\.)/g, '$1')
    .trim();
}

/**
 * Cross-environment Uint8Array -> Base64 encoder (works in Browser, Tauri WebView, and Node 26
 * without relying on Node's global Buffer or crashing btoa with spread argument limits).
 */
const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let output = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    output += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    output += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    output += i + 1 < len ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    output += i + 2 < len ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }
  return output;
}

export function guessImageMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'application/octet-stream';
}
