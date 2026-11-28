/**
 * Lightweight, zero-dependency pure-TypeScript OOXML/XML parser.
 * Runs identically in Browser/Tauri WebView and Node 26 without DOMParser.
 *
 * Key OOXML guarantees:
 * - Preserves namespaces (tag + localName), attributes, text order, CDATA, and XML entities.
 * - Unwraps <mc:AlternateContent> keeping ONLY <mc:Choice> (or <mc:Fallback> if no Choice)
 *   to prevent duplicated text from Word drawings and text boxes.
 */

export interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITY_REGEX = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

export function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(ENTITY_REGEX, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        let codePoint = NaN;
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          codePoint = parseInt(entity.slice(2), 16);
        } else if (entity.startsWith('#')) {
          codePoint = parseInt(entity.slice(1), 10);
        }
        if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
          try {
            return String.fromCodePoint(codePoint);
          } catch {
            return match;
          }
        }
        return match;
      }
    }
  });
}

function getLocalName(tag: string): string {
  const colonIdx = tag.indexOf(':');
  return colonIdx >= 0 ? tag.slice(colonIdx + 1) : tag;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }

    while (i < len && /\s/.test(raw[i])) i++;
    if (i < len && raw[i] === '=') {
      i++;
      while (i < len && /\s/.test(raw[i])) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i++];
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        const val = raw.slice(valStart, i);
        if (i < len && raw[i] === quote) i++;
        attrs[name] = decodeXmlEntities(val);
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(raw[i])) i++;
        attrs[name] = decodeXmlEntities(raw.slice(valStart, i));
      }
    } else {
      attrs[name] = '';
    }
  }
  return attrs;
}

function appendChildOrUnwrapAlternateContent(parent: XmlNode, node: XmlNode): void {
  if (node.localName === 'AlternateContent') {
    const choice = node.children.find((c) => c.localName === 'Choice');
    const selected = choice ?? node.children.find((c) => c.localName === 'Fallback');
    if (selected) {
      for (const child of selected.children) {
        parent.children.push(child);
      }
    }
    return;
  }
  parent.children.push(node);
}

/**
 * Parse an XML string into a root XmlNode, returning null if no root element exists.
 */
export function parseXml(xml: string): XmlNode | null {
  const syntheticRoot: XmlNode = {
    tag: '#document',
    localName: '#document',
    attrs: {},
    children: [],
    text: '',
  };

  const stack: XmlNode[] = [syntheticRoot];
  const len = xml.length;
  let i = 0;

  // Strip UTF-8 BOM if present
  if (xml.charCodeAt(0) === 0xfeff) i = 1;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      const trailing = xml.slice(i);
      if (trailing.length > 0 && stack.length > 1) {
        stack[stack.length - 1].children.push({
          tag: '#text',
          localName: '#text',
          attrs: {},
          children: [],
          text: decodeXmlEntities(trailing),
        });
      }
      break;
    }

    if (lt > i && stack.length > 1) {
      const textChunk = xml.slice(i, lt);
      stack[stack.length - 1].children.push({
        tag: '#text',
        localName: '#text',
        attrs: {},
        children: [],
        text: decodeXmlEntities(textChunk),
      });
    }

    // Comment: <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const data = end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      if (stack.length > 1) {
        stack[stack.length - 1].children.push({
          tag: '#text',
          localName: '#text',
          attrs: {},
          children: [],
          text: data,
        });
      }
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Processing instruction: <? ... ?>
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // DOCTYPE or other declaration: <! ... >
    if (xml.startsWith('<!', lt)) {
      let depth = 1;
      let j = lt + 2;
      let inQuote: string | null = null;
      while (j < len && depth > 0) {
        const ch = xml[j];
        if (inQuote) {
          if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === '<') {
          depth++;
        } else if (ch === '>') {
          depth--;
        }
        j++;
      }
      i = j;
      continue;
    }

    // Closing tag: </tag>
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeTag = xml.slice(lt + 2, gt).trim();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeTag || stack[s].localName === getLocalName(closeTag)) {
          while (stack.length > s) {
            const finished = stack.pop()!;
            const parent = stack[stack.length - 1];
            appendChildOrUnwrapAlternateContent(parent, finished);
          }
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag: <tag attr="val" ... /?>
    let j = lt + 1;
    let inQuote: string | null = null;
    while (j < len) {
      const ch = xml[j];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) break;

    let rawInside = xml.slice(lt + 1, j).trim();
    const selfClosing = rawInside.endsWith('/');
    if (selfClosing) {
      rawInside = rawInside.slice(0, -1).trim();
    }

    let nameEnd = 0;
    while (nameEnd < rawInside.length && !/\s/.test(rawInside[nameEnd])) {
      nameEnd++;
    }
    const tag = rawInside.slice(0, nameEnd);
    const attrPart = rawInside.slice(nameEnd);

    const node: XmlNode = {
      tag,
      localName: getLocalName(tag),
      attrs: attrPart.trim().length > 0 ? parseAttributes(attrPart) : {},
      children: [],
      text: '',
    };

    if (selfClosing) {
      appendChildOrUnwrapAlternateContent(stack[stack.length - 1], node);
    } else {
      stack.push(node);
    }

    i = j + 1;
  }

  // Close any unclosed tags gracefully
  while (stack.length > 1) {
    const finished = stack.pop()!;
    appendChildOrUnwrapAlternateContent(stack[stack.length - 1], finished);
  }

  return syntheticRoot.children.find((c) => c.tag !== '#text') ?? null;
}

function matchesTag(node: XmlNode, name: string): boolean {
  if (node.tag === '#text') return false;
  return node.tag === name || node.localName === name;
}

export function findChild(node: XmlNode | null | undefined, name: string): XmlNode | undefined {
  if (!node) return undefined;
  return node.children.find((c) => matchesTag(c, name));
}

export function findChildren(node: XmlNode | null | undefined, name: string): XmlNode[] {
  if (!node) return [];
  return node.children.filter((c) => matchesTag(c, name));
}

export function findAll(node: XmlNode | null | undefined, name: string): XmlNode[] {
  if (!node) return [];
  const results: XmlNode[] = [];
  const stack: XmlNode[] = [...node.children].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (matchesTag(current, name)) {
      results.push(current);
    }
    for (let k = current.children.length - 1; k >= 0; k--) {
      stack.push(current.children[k]);
    }
  }
  return results;
}

export function getAttr(node: XmlNode | null | undefined, name: string): string | undefined {
  if (!node) return undefined;
  if (name in node.attrs) return node.attrs[name];
  for (const [key, value] of Object.entries(node.attrs)) {
    const colon = key.indexOf(':');
    if (colon >= 0 && key.slice(colon + 1) === name) {
      return value;
    }
  }
  return undefined;
}

export function getTextContent(node: XmlNode | null | undefined): string {
  if (!node) return '';
  if (node.tag === '#text') return node.text;
  let out = '';
  for (const child of node.children) {
    out += getTextContent(child);
  }
  return out;
}
