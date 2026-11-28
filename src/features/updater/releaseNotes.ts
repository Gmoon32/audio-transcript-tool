/**
 * Pure zero-XSS Markdown-subset AST parser for release notes.
 * Never produces raw HTML; all raw HTML tags remain escaped literal text
 * rendered strictly through React text nodes, and links enforce an `https://` allowlist.
 */

export const MAX_RELEASE_NOTES_BYTES = 64 * 1024;

export type ReleaseNoteInline =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; label: string; href: string };

export type ReleaseNoteBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; children: ReleaseNoteInline[] }
  | { type: 'list'; items: ReleaseNoteInline[][] }
  | { type: 'paragraph'; children: ReleaseNoteInline[] };

/**
 * Strictly allows only `https://` URLs with a valid hostname.
 * Rejects `javascript:`, `data:`, `file:`, `http:`, relative paths, and obfuscated schemes.
 */
export function isSafeHttpsUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  // Reject control characters or embedded whitespace that can confuse parsers
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

const INLINE_TOKEN_RE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g;

export function parseInlineNodes(line: string): ReleaseNoteInline[] {
  const nodes: ReleaseNoteInline[] = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = nodes[nodes.length - 1];
    if (prev && prev.type === 'text') {
      prev.text += text;
    } else {
      nodes.push({ type: 'text', text });
    }
  };

  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      pushText(line.slice(lastIndex, match.index));
    }

    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push({ type: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      nodes.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('[')) {
      const splitIdx = token.indexOf('](');
      const label = splitIdx > 1 ? token.slice(1, splitIdx) : '';
      const rawHref = splitIdx > 1 ? token.slice(splitIdx + 2, -1).trim() : '';
      if (label && isSafeHttpsUrl(rawHref)) {
        nodes.push({ type: 'link', label, href: rawHref });
      } else {
        // Unsafe scheme (javascript:, data:, file:, http:) -> render harmless plain text
        pushText(label || token);
      }
    } else {
      pushText(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    pushText(line.slice(lastIndex));
  }

  return nodes;
}

export function parseReleaseNotes(raw: string | null | undefined): ReleaseNoteBlock[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }

  let normalized = raw.replace(/\r\n?/g, '\n');
  let truncated = false;
  if (normalized.length > MAX_RELEASE_NOTES_BYTES) {
    normalized = normalized.slice(0, MAX_RELEASE_NOTES_BYTES);
    truncated = true;
  }

  const lines = normalized.split('\n');
  const blocks: ReleaseNoteBlock[] = [];
  let paragraphLines: string[] = [];
  let listItems: ReleaseNoteInline[][] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const joined = paragraphLines.join(' ').trim();
    if (joined) {
      blocks.push({ type: 'paragraph', children: parseInlineNodes(joined) });
    }
    paragraphLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push({ type: 'list', items: listItems });
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushParagraph();
      flushList();
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({
        type: 'heading',
        level,
        children: parseInlineNodes(headingMatch[2].trim()),
      });
      continue;
    }

    const listMatch = /^[-*]\s+(.+)$/.exec(line);
    if (listMatch) {
      flushParagraph();
      listItems.push(parseInlineNodes(listMatch[1].trim()));
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();

  if (truncated) {
    blocks.push({
      type: 'paragraph',
      children: [{ type: 'text', text: '… (Release notes truncated for display.)' }],
    });
  }

  return blocks;
}
