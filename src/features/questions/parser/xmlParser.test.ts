import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseXml,
  findChild,
  findAll,
  getAttr,
  getTextContent,
} from './xmlParser.ts';

describe('xmlParser (pure-TS OOXML tree parser)', () => {
  it('parses namespaced elements, attributes, entities, comments, CDATA, and self-closing tags', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <!-- Leading comment -->
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:pPr><w:outlineLvl w:val="2"/></w:pPr>
            <w:r>
              <w:rPr><w:b/><w:i w:val="0"/></w:rPr>
              <w:t xml:space="preserve">Q1 &amp; Q2: &lt;50%&gt; &#x2013; &#8230; &quot;hi&quot; &apos;ok&apos;</w:t>
            </w:r>
            <w:r><w:t><![CDATA[ [ 1 ] ]]></w:t></w:r>
          </w:p>
        </w:body>
      </w:document>`;

    const root = parseXml(xml);
    assert.ok(root);
    assert.equal(root.tag, 'w:document');
    assert.equal(root.localName, 'document');

    const body = findChild(root, 'body');
    assert.ok(body);
    const p = findChild(body, 'p');
    assert.ok(p);

    const outline = findAll(p, 'outlineLvl')[0];
    assert.equal(getAttr(outline, 'w:val'), '2');
    assert.equal(getAttr(outline, 'val'), '2');

    const texts = findAll(p, 't').map((n) => getTextContent(n));
    assert.deepEqual(texts, [
      'Q1 & Q2: <50%> \u2013 \u2026 "hi" \'ok\'',
      ' [ 1 ] ',
    ]);
  });

  it('keeps only mc:Choice inside mc:AlternateContent to prevent duplicated text', () => {
    const xml = `<w:p xmlns:w="w" xmlns:mc="mc">
      <mc:AlternateContent>
        <mc:Choice Requires="wps">
          <w:r><w:t>Choice Text</w:t></w:r>
        </mc:Choice>
        <mc:Fallback>
          <w:r><w:t>Fallback Duplicate Text</w:t></w:r>
        </mc:Fallback>
      </mc:AlternateContent>
    </w:p>`;

    const root = parseXml(xml);
    assert.ok(root);
    const texts = findAll(root, 't').map((n) => getTextContent(n));
    assert.deepEqual(texts, ['Choice Text']);
  });

  it('falls back to mc:Fallback when mc:Choice is absent', () => {
    const xml = `<w:p xmlns:w="w" xmlns:mc="mc">
      <mc:AlternateContent>
        <mc:Fallback><w:r><w:t>Only Fallback</w:t></w:r></mc:Fallback>
      </mc:AlternateContent>
    </w:p>`;
    const root = parseXml(xml);
    assert.ok(root);
    assert.equal(getTextContent(root).trim(), 'Only Fallback');
  });
});
