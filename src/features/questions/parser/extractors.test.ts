import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { extractAnswerKeyTextFromDocx, extractDocxBlocks } from './docxExtractor.ts';
import { extractTextBlocks } from './textExtractor.ts';
import { parseAnswerKey } from './answerKeyParser.ts';

async function buildSyntheticDocx(files: Record<string, string | Uint8Array>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'uint8array' });
}

describe('Stage A Extractors (DOCX & TXT)', () => {
  it('extracts auto-numbering, inline formatting, colSpan/rowSpan tables, text boxes (no mc:Fallback duplicate), and base64 images from synthetic DOCX', async () => {
    const png1x1 = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
                  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <w:body>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
            <w:r><w:rPr><w:b/></w:rPr><w:t>First item</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
            <w:r><w:t>Second item</w:t></w:r>
          </w:p>
          <w:p>
            <w:r>
              <w:drawing>
                <wp:inline>
                  <wp:extent cx="952500" cy="476250"/>
                  <wp:docPr id="1" name="Map" descr="School Floor Plan"/>
                  <a:graphic><a:graphicData><a:blip r:embed="rId5"/></a:graphicData></a:graphic>
                </wp:inline>
              </w:drawing>
            </w:r>
          </w:p>
          <w:p>
            <mc:AlternateContent>
              <mc:Choice Requires="wps">
                <w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Boxed Option A</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
              </mc:Choice>
              <mc:Fallback>
                <w:r><w:pict><w:txbxContent><w:p><w:r><w:t>Boxed Option A</w:t></w:r></w:p></w:txbxContent></w:pict></w:r>
              </mc:Fallback>
            </mc:AlternateContent>
          </w:p>
          <w:tbl>
            <w:tr>
              <w:trPr><w:tblHeader/></w:trPr>
              <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:b/><w:t>Schedule</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Monday</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>[ 1 ]</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>[ 2 ]</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;

    const numberingXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0">
            <w:start w:val="1"/>
            <w:numFmt w:val="upperLetter"/>
            <w:lvlText w:val="%1."/>
          </w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`;

    const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/map.png"/>
      </Relationships>`;

    const docxBytes = await buildSyntheticDocx({
      'word/document.xml': documentXml,
      'word/numbering.xml': numberingXml,
      'word/_rels/document.xml.rels': relsXml,
      'word/media/map.png': png1x1,
    });

    const extracted = await extractDocxBlocks(docxBytes);
    const paras = extracted.blocks.filter((b) => b.kind === 'paragraph');
    const images = extracted.blocks.filter((b) => b.kind === 'image');
    const tables = extracted.blocks.filter((b) => b.kind === 'table');

    assert.equal(paras[0].listMarker, 'A.');
    assert.equal(paras[0].listOrdered, true);
    assert.equal(paras[1].listMarker, 'B.');

    // Text box appears ONCE (mc:Fallback ignored)
    const boxedParas = paras.filter((p) => p.text === 'Boxed Option A');
    assert.equal(boxedParas.length, 1);
    assert.equal(boxedParas[0].boxed, true);

    // Embedded image encoded as portable data: URL
    assert.equal(images.length, 1);
    const asset = extracted.assets[images[0].assetId];
    assert.ok(asset);
    assert.equal(asset.mimeType, 'image/png');
    assert.ok(asset.url.startsWith('data:image/png;base64,'));
    assert.equal(asset.width, 100);
    assert.equal(asset.height, 50);

    // Table colSpan & rowSpan preserved
    assert.equal(tables.length, 1);
    assert.equal(tables[0].rows[0][0].colSpan, 2);
    assert.equal(tables[0].rows[0][0].isHeader, true);
    assert.equal(tables[0].rows[1][0].rowSpan, 2);
    assert.equal(tables[0].rows[2].length, 1); // Merged continuation cell omitted
    assert.equal(tables[0].rows[2][0].text, '[ 2 ]');
  });

  it('extractAnswerKeyTextFromDocx extracts multi-column tables and ordered paragraphs cleanly', async () => {
    const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>ANSWER KEY</w:t></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>1. library</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>11. 450</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>2. canteen</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>12. museum</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;
    const bytes = await buildSyntheticDocx({ 'word/document.xml': documentXml });
    const text = await extractAnswerKeyTextFromDocx(bytes);
    assert.match(text, /1\. library\t11\. 450/);
    assert.match(text, /2\. canteen\t12\. museum/);
  });

  it('imports numeric answers under their Word list numbers', async () => {
    const values = ['8.30', '1,500', '14 May', 'summer'];
    const paragraphs = values.map((value) =>
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>' +
      '<w:r><w:t>' + value + '</w:t></w:r></w:p>',
    );
    const bytes = await buildSyntheticDocx({
      'word/document.xml': '<w:document xmlns:w="urn:word"><w:body>' +
        paragraphs.join('') + '</w:body></w:document>',
      'word/numbering.xml': '<w:numbering xmlns:w="urn:word">' +
        '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>' +
        '<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
        '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
    });
    const key = parseAnswerKey(await extractAnswerKeyTextFromDocx(bytes));
    assert.deepEqual(Object.values(key.entries).map(({ questionNumber, rawText }) =>
      [questionNumber, rawText],
    ), [[1, '8.30'], [2, '1,500'], [3, '14 May'], [4, 'summer']]);
  });

  it('extractTextBlocks detects pipe tables, tab tables, and bullets in plain text', () => {
    const txt = [
      'SECTION 1',
      '| Day | Activity |',
      '| --- | --- |',
      '| Monday | Visit [ 1 ] |',
      '| Tuesday | Meet [ 2 ] |',
      '',
      '- Bullet one',
      '  - Nested bullet',
    ].join('\n');

    const extracted = extractTextBlocks(txt);
    const table = extracted.blocks.find((b) => b.kind === 'table');
    assert.ok(table);
    assert.equal(table.rows.length, 3);
    assert.equal(table.rows[0][0].isHeader, true);

    const bullets = extracted.blocks
      .filter((b) => b.kind === 'paragraph')
      .filter((b) => b.isListItem);
    assert.equal(bullets.length, 2);
    assert.equal(bullets[0].indentLevel, 0);
    assert.equal(bullets[1].indentLevel, 1);
  });

  it('extracts TEST 11.docx blocks including embedded floor plan image1.png', async (t) => {
    const downloadsDir = 'C:\\Users\\Admin\\Downloads';
    if (!existsSync(downloadsDir)) {
      t.skip('Downloads directory not available');
      return;
    }
    const targetName = readdirSync(downloadsDir).find((f) =>
      f.normalize('NFC').includes('TEST 11.docx'),
    );
    if (!targetName) {
      t.skip('TEST 11.docx not present in Downloads');
      return;
    }

    const bytes = readFileSync(join(downloadsDir, targetName));
    const extracted = await extractDocxBlocks(bytes);
    const images = extracted.blocks.filter((b) => b.kind === 'image');
    assert.equal(images.length, 1);
    const asset = extracted.assets[images[0].assetId];
    assert.ok(asset);
    assert.equal(asset.mimeType, 'image/png');
    assert.ok(asset.url.startsWith('data:image/png;base64,'));
    assert.ok(extracted.blocks.length >= 100);
  });
});
