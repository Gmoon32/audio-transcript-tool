import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { analyzeDocument } from './index.ts';

async function buildDocxFromXml(bodyXml: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  );
  return zip.generateAsync({ type: 'uint8array' });
}

describe('IELTS Structural Analyzer — Real TEST 11.docx Integration', () => {
  it('parses all 40 questions, exact types, media asset, map options, unlettered MCQs, checkboxes, and Section 4 structure with zero reconciled questions', async (t) => {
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
    const parsed = await analyzeDocument({
      documentId: 'test-11-doc',
      fileHash: 'hash-test-11',
      filename: targetName,
      format: 'docx',
      bytes,
    });

    // 4 Sections, 40 questions total, zero reconciled, zero duplicates
    assert.equal(parsed.sections.length, 4);
    assert.equal(parsed.diagnostics.totalDetectedQuestions, 40);
    assert.deepEqual(parsed.diagnostics.reconciledQuestionNumbers, []);
    assert.deepEqual(parsed.diagnostics.duplicateQuestionNumbers, []);
    assert.equal(parsed.diagnostics.expectedQuestionNumbers.length, 40);
    assert.equal(parsed.diagnostics.expectedQuestionNumbers[0], 1);
    assert.equal(parsed.diagnostics.expectedQuestionNumbers[39], 40);

    // Section 1: Q1-10 sentence_summary_completion, NO MORE THAN THREE WORDS AND/OR A NUMBER, Example preserved, Q1 '$' prefixHint
    const sec1 = parsed.sections[0];
    assert.equal(sec1.groups.length, 1);
    const g1 = sec1.groups[0];
    assert.equal(g1.rangeStart, 1);
    assert.equal(g1.rangeEnd, 10);
    assert.equal(g1.type, 'sentence_summary_completion');
    assert.equal(g1.wordLimit?.maxWords, 3);
    assert.equal(g1.wordLimit?.allowNumber, true);
    assert.equal(g1.questions.length, 10);
    const q1 = g1.questions[0];
    assert.equal(q1.kind, 'completion');
    assert.equal(q1.prefixHint, '$');
    // Example line preserved as isExample content block
    const hasExample = g1.contentBlocks.some(
      (b) => b.kind === 'paragraph' && b.isExample === true,
    );
    assert.equal(hasExample, true);

    // Section 2: Q11-17 sentence_summary_completion + Q18-20 map_diagram_labelling
    const sec2 = parsed.sections[1];
    assert.equal(sec2.groups.length, 2);

    const g11 = sec2.groups[0];
    assert.equal(g11.rangeStart, 11);
    assert.equal(g11.rangeEnd, 17);
    assert.equal(g11.type, 'sentence_summary_completion');
    assert.equal(g11.questions.length, 7);
    assert.ok(
      g11.contentBlocks.some(
        (b) => b.kind === 'heading' && b.text === 'Spring Down Junior School',
      ),
    );

    const g18 = sec2.groups[1];
    assert.equal(g18.rangeStart, 18);
    assert.equal(g18.rangeEnd, 20);
    assert.equal(g18.type, 'map_diagram_labelling');
    assert.equal(g18.mapSubMode, 'letter_select');
    assert.equal(g18.questions.length, 3);
    assert.deepEqual(
      g18.questions.map((q) => (q.kind === 'map_label' ? q.questionNumber : -1)),
      [18, 19, 20],
    );
    // Exact parsed option keys (F is missing in source docx!)
    assert.deepEqual(
      g18.sharedOptions?.map((o) => o.label),
      ['A', 'B', 'C', 'D', 'E', 'G', 'H'],
    );
    assert.equal(g18.sharedOptions?.[0].text, 'music room');
    assert.equal(g18.sharedOptions?.[6].text, 'reception');
    // Embedded floor plan image attached with base64 data URL and Vietnamese caption
    const imgBlock = g18.contentBlocks.find((b) => b.kind === 'image');
    assert.ok(imgBlock && imgBlock.kind === 'image');
    const asset = parsed.assets[imgBlock.assetId];
    assert.ok(asset);
    assert.ok(asset.url.startsWith('data:image/png;base64,'));
    assert.ok(
      (imgBlock.caption ?? '').includes('Sơ đồ mặt bằng') ||
        g18.contentBlocks.some(
          (b) =>
            b.kind === 'paragraph' &&
            b.segments.some((s) => s.kind === 'text' && s.text.includes('Sơ đồ mặt bằng')),
        ),
    );

    // Section 3: Q21-24 mcq_single (unlettered -> A, B, C) + Q25-26, Q27-28, Q29-30 mcq_multi (checkboxes -> A..E)
    const sec3 = parsed.sections[2];
    assert.equal(sec3.groups.length, 4);

    const g21 = sec3.groups[0];
    assert.equal(g21.type, 'multiple_choice_single');
    assert.equal(g21.questions.length, 4);
    for (const q of g21.questions) {
      assert.equal(q.kind, 'mcq_single');
      assert.deepEqual(
        q.options.map((o) => o.label),
        ['A', 'B', 'C'],
      );
      assert.ok(q.promptText.length > 10);
    }

    const multiRanges: [number, number][] = [
      [25, 26],
      [27, 28],
      [29, 30],
    ];
    for (let idx = 0; idx < multiRanges.length; idx++) {
      const grp = sec3.groups[idx + 1];
      assert.equal(grp.type, 'multiple_choice_multi');
      assert.equal(grp.rangeStart, multiRanges[idx][0]);
      assert.equal(grp.rangeEnd, multiRanges[idx][1]);
      assert.equal(grp.questions.length, 1);
      const mq = grp.questions[0];
      assert.equal(mq.kind, 'mcq_multi');
      assert.deepEqual(mq.questionNumbers, multiRanges[idx]);
      assert.equal(mq.selectCount, 2);
      assert.deepEqual(
        mq.options.map((o) => o.label),
        ['A', 'B', 'C', 'D', 'E'],
      );
      // Checkbox marker `[ ]` must be stripped cleanly
      for (const opt of mq.options) {
        assert.doesNotMatch(opt.text, /^\[\s*\]/);
      }
    }

    // Section 4: Q31-40 form_note_completion (ONE WORD ONLY), 8 subheadings, 7 context bullets preserved, stray '+ 4' stripped
    const sec4 = parsed.sections[3];
    assert.equal(sec4.groups.length, 1);
    const g31 = sec4.groups[0];
    assert.equal(g31.type, 'form_note_completion');
    assert.equal(g31.wordLimit?.maxWords, 1);
    assert.equal(g31.wordLimit?.allowNumber, false);
    assert.equal(g31.questions.length, 10);

    const headings = g31.contentBlocks
      .filter((b) => b.kind === 'heading')
      .map((b) => b.text);
    assert.deepEqual(headings, [
      'Dormancy',
      'Value of dormancy',
      'Causes of dormancy',
      'Dormancy in insects',
      'The African lungfish',
      'Snails',
      'Hibernation',
      'The Arctic ground squirrel',
    ]);

    const allListItems = g31.contentBlocks
      .filter((b) => b.kind === 'list')
      .flatMap((b) => b.items);
    const nonBlankContextBullets = allListItems.filter(
      (item) => !item.segments.some((s) => s.kind === 'blank'),
    );
    assert.equal(nonBlankContextBullets.length, 7);
    assert.ok(
      parsed.metadata?.strippedNoiseLines?.some((l) => l.trim() === '+ 4'),
    );
  });
});

describe('IELTS Structural Analyzer — Generalization across all 11 question types', () => {
  it('classifies Table Completion with colSpan in DOCX', async () => {
    const bodyXml = `
      <w:p><w:r><w:b/><w:t>PART 1</w:t></w:r></w:p>
      <w:p><w:r><w:b/><w:t>Questions 1-3</w:t></w:r></w:p>
      <w:p><w:r><w:t>Complete the table below.</w:t></w:r></w:p>
      <w:p><w:r><w:t>Write ONE WORD AND/OR A NUMBER for each answer.</w:t></w:r></w:p>
      <w:tbl>
        <w:tr>
          <w:trPr><w:tblHeader/></w:trPr>
          <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:b/><w:t>Hotel Booking</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p><w:r><w:t>Guest name</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>1 ________</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p><w:r><w:t>Room rate</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>£ (2) ____ per night</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p><w:r><w:t>Check-in time</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>.... 3 ....</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>
    `;
    const parsed = await analyzeDocument({
      format: 'docx',
      bytes: await buildDocxFromXml(bodyXml),
    });
    const g = parsed.sections[0].groups[0];
    assert.equal(g.type, 'table_completion');
    assert.equal(g.questions.length, 3);
    assert.equal(g.wordLimit?.maxWords, 1);
    assert.equal(g.wordLimit?.allowNumber, true);
    const tableBlock = g.contentBlocks.find((b) => b.kind === 'table');
    assert.ok(tableBlock && tableBlock.kind === 'table');
    assert.equal(tableBlock.rows[0][0].colSpan, 2);
    const q2 = g.questions.find((q) => q.kind === 'completion' && q.questionNumber === 2);
    assert.ok(q2 && q2.kind === 'completion');
    assert.equal(q2.prefixHint, '£');
  });

  it('classifies Matching with shared option box and reuse allowed', async () => {
    const txt = `
PART 2
Questions 11-14
What comment does the tutor make about each part of the presentation?
Choose FOUR answers from the box and write the correct letter, A-F, next to Questions 11-14.
You may use any letter more than once.

Comments
A. too long
B. needs more visuals
C. very clear
D. outdated data
E. missing conclusion
F. well organised

11 Introduction
12 Background research
13 Case study
14 Recommendations
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    const g = parsed.sections[0].groups[0];
    assert.equal(g.type, 'matching');
    assert.equal(g.allowOptionReuse, true);
    assert.equal(g.sharedOptions?.length, 6);
    assert.equal(g.questions.length, 4);
    assert.equal(g.questions[0].kind, 'matching_item');
    assert.equal(g.questions[0].promptText, 'Introduction');
  });

  it('classifies Map Labelling without text options by deriving letter range A-H from instruction', async () => {
    const txt = `
PART 2
Questions 15-17
Label the plan below.
Write the correct letter, A-H, next to Questions 15-17.

15 Information desk
16 Gift shop
17 Cafe
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    const g = parsed.sections[0].groups[0];
    assert.equal(g.type, 'map_diagram_labelling');
    assert.equal(g.mapSubMode, 'letter_select');
    assert.deepEqual(
      g.sharedOptions?.map((o) => o.label),
      ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
    );
    assert.equal(g.questions.length, 3);
    assert.equal(g.questions[0].kind, 'map_label');
    assert.equal(g.questions[0].promptText, 'Information desk');
  });

  it('splits nested multi-select sub-groups (Questions 21-24 -> 21-22 and 23-24)', async () => {
    const txt = `
PART 3
Questions 21-24
Choose TWO letters, A-E.

Questions 21 and 22
Which TWO things surprised the students about the museum?
- [ ] A.the entrance fee
B. the lighting design
C. the interactive displays
D. the number of visitors
E. the audio guide

Questions 23 and 24
Which TWO changes do they suggest for the report?
A. add a timeline
B. shorten the introduction
C. include interviews
D. check the statistics
E. revise the bibliography
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    const g = parsed.sections[0].groups[0];
    assert.equal(g.type, 'multiple_choice_multi');
    assert.equal(g.questions.length, 2);
    assert.equal(g.questions[0].kind, 'mcq_multi');
    assert.deepEqual(g.questions[0].questionNumbers, [21, 22]);
    assert.equal(g.questions[0].options.length, 5);
    assert.deepEqual(g.questions[0].options[0], { label: 'A', text: 'the entrance fee' });
    assert.equal(g.questions[1].kind, 'mcq_multi');
    assert.deepEqual(g.questions[1].questionNumbers, [23, 24]);
    assert.equal(g.questions[1].options.length, 5);
  });

  it('classifies Flowchart Completion, Short Answer, True/False/Not Given, and Summary with Word Bank', async () => {
    const txt = `
PART 1
Questions 1-2
Complete the flow-chart below.
Write ONE WORD ONLY for each answer.

Collect rainwater in a [ 1 ] tank
↓
Filter sediment through [ 2 ] gravel

PART 2
Questions 3-4
Answer the questions below.
Write NO MORE THAN TWO WORDS for each answer.

3 Where does the walking tour begin?
4 What should visitors wear on rainy days?

PART 3
Questions 5-6
Do the following statements agree with the information given?
Write TRUE, FALSE or NOT GIVEN.

5 The castle was rebuilt in the 18th century.
6 Tickets must be booked online in advance.

PART 4
Questions 7-8
Complete the summary using the list of words, A-D, below.

A. sunlight   B. moisture   C. roots   D. seeds

Plants absorb [ 7 ] through their leaves and store water in their [ 8 ].
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    assert.equal(parsed.sections.length, 4);

    const flow = parsed.sections[0].groups[0];
    assert.equal(flow.type, 'flowchart_completion');
    assert.ok(flow.contentBlocks.some((b) => b.kind === 'flowchart'));
    assert.equal(flow.questions.length, 2);

    const shortAns = parsed.sections[1].groups[0];
    assert.equal(shortAns.type, 'short_answer');
    assert.equal(shortAns.questions.length, 2);
    assert.equal(shortAns.questions[0].kind, 'short_answer');

    const tfng = parsed.sections[2].groups[0];
    assert.equal(tfng.type, 'true_false_ng');
    assert.equal(tfng.questions.length, 2);
    assert.equal(tfng.questions[0].kind, 'tfng');
    assert.equal(tfng.questions[0].variant, 'true_false_ng');

    const summary = parsed.sections[3].groups[0];
    assert.equal(summary.type, 'sentence_summary_completion');
    assert.equal(summary.sharedOptions?.length, 4);
    assert.equal(summary.questions.length, 2);
  });

  it('reconciles missing blanks without dropping content blocks (Stage D zero-data-loss)', async () => {
    const txt = `
Questions 1-3
Complete the notes below.
- Item one has [ 1 ]
- Context note with no blank
- Item three has [ 3 ]
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    assert.deepEqual(parsed.diagnostics.reconciledQuestionNumbers, [2]);
    const g = parsed.sections[0].groups[0];
    const q2 = g.questions.find((q) => q.questionNumbers.includes(2));
    assert.ok(q2);
    assert.equal(q2.kind, 'fallback');
    assert.equal(q2.reconciled, true);
  });
});

describe('IELTS Structural Analyzer — Issue #6 (ILT-02) regressions', () => {
  it('filters bare PDF page-number noise without breaking real numbered prompts or table blanks', async () => {
    const { analyzeExtractedDocument } = await import('./ieltsAnalyzer.ts');

    const parsedPdf = analyzeExtractedDocument({
      sourceFormat: 'pdf',
      assets: {},
      warnings: [],
      blocks: [
        { kind: 'paragraph', runs: [{ text: '2' }], text: '2', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'SECTION 1' }], text: 'SECTION 1', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Questions 1 – 7' }], text: 'Questions 1 – 7', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Complete the missing information below. Write ONE WORD ONLY for each answer.' }], text: 'Complete the missing information below. Write ONE WORD ONLY for each answer.', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Section: 1 …………' }], text: 'Section: 1 …………', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Book title: The 2 …………….' }], text: 'Book title: The 2 …………….', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Comments: A free 3 ………….' }], text: 'Comments: A free 3 ………….', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Interests: 4 ……………..' }], text: 'Interests: 4 ……………..', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Section: New 5 ………….' }], text: 'Section: New 5 ………….', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Book title: 6 …………….Cakes' }], text: 'Book title: 6 …………….Cakes', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Book title: 7 ……………. Sports' }], text: 'Book title: 7 ……………. Sports', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: '3' }], text: '3', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Questions 8 – 10' }], text: 'Questions 8 – 10', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Complete the notes below.' }], text: 'Complete the notes below.', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Author: Samuel 8 ………………' }], text: 'Author: Samuel 8 ………………', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Bookshop: The Reading 9 ………………….' }], text: 'Bookshop: The Reading 9 ………………….', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Phone number: 10 ……………..' }], text: 'Phone number: 10 …………….', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: '4' }], text: '4', indentLevel: 0 },
      ],
    });

    const g1 = parsedPdf.sections[0].groups[0];
    let q3BlankCount = 0;
    for (const cb of g1.contentBlocks) {
      if (cb.kind === 'paragraph') {
        q3BlankCount += cb.segments.filter((s) => s.kind === 'blank' && s.questionNumber === 3).length;
      }
    }
    assert.equal(q3BlankCount, 1);
    assert.deepEqual(parsedPdf.diagnostics.duplicateQuestionNumbers, []);
    assert.deepEqual(parsedPdf.diagnostics.reconciledQuestionNumbers, []);
    // Stray bare page number "3" should not remain as visible content inside Questions 1-7
    const hasStray3 = g1.contentBlocks.some(
      (cb) =>
        cb.kind === 'paragraph' &&
        cb.segments.length === 1 &&
        cb.segments[0].kind === 'text' &&
        cb.segments[0].text.trim() === '3',
    );
    assert.equal(hasStray3, false);

    // Table completion cells whose sole text is "3" MUST still parse as a blank
    const tableParsed = analyzeExtractedDocument({
      sourceFormat: 'pdf',
      assets: {},
      warnings: [],
      blocks: [
        { kind: 'paragraph', runs: [{ text: 'SECTION 1' }], text: 'SECTION 1', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Questions 1-3' }], text: 'Questions 1-3', indentLevel: 0 },
        { kind: 'paragraph', runs: [{ text: 'Complete the table below.' }], text: 'Complete the table below.', indentLevel: 0 },
        {
          kind: 'table',
          hasBorders: true,
          rows: [
            [
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: 'A' }], text: 'A', indentLevel: 0 }], text: 'A', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: '1' }], text: '1', indentLevel: 0 }], text: '1', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
            ],
            [
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: 'B' }], text: 'B', indentLevel: 0 }], text: 'B', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: '2' }], text: '2', indentLevel: 0 }], text: '2', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
            ],
            [
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: 'C' }], text: 'C', indentLevel: 0 }], text: 'C', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
              { paragraphs: [{ kind: 'paragraph', runs: [{ text: '3' }], text: '3', indentLevel: 0 }], text: '3', colSpan: 1, rowSpan: 1, isHeader: false, imageIds: [] },
            ],
          ],
        },
      ],
    });
    assert.equal(tableParsed.sections[0].groups[0].type, 'table_completion');
    assert.deepEqual(tableParsed.diagnostics.reconciledQuestionNumbers, []);
    assert.equal(tableParsed.sections[0].groups[0].questions.length, 3);
  });

  it('does not turn bare "3" appearing before Q3 in a completion group into a duplicate blank', async () => {
    const txt = `
SECTION 1
Questions 1 – 7
Complete the notes below.
Section: 1 …………
Book title: The 2 ………….
3
Comments: A free 3 ………….
Interests: 4 ………….
Section: New 5 ………….
Book title: 6 …………. Cakes
Book title: 7 …………. Sports
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    const g1 = parsed.sections[0].groups[0];
    let q3BlankCount = 0;
    for (const cb of g1.contentBlocks) {
      if (cb.kind === 'paragraph') {
        q3BlankCount += cb.segments.filter((s) => s.kind === 'blank' && s.questionNumber === 3).length;
      }
    }
    assert.equal(q3BlankCount, 1);
    assert.deepEqual(parsed.diagnostics.duplicateQuestionNumbers, []);
    assert.deepEqual(parsed.diagnostics.reconciledQuestionNumbers, []);
  });

  it('prevents in-question Part N <topic> headings from splitting top-level sections and guarantees unique section IDs/indices', async () => {
    const txt = `
SECTION 3
Questions 21 – 24
Complete the notes below.
Write NO MORE THAN TWO WORDS AND/OR A NUMBER for each answer.
DETAILS OF ASSIGNMENT
Part 1 Essay
Title: 'Assess the two main methods of 21 ………… in social science research'
Number of words: 22 ………….
Part 2 Small-scale study
Choose one method.
Gather data from at least 23 ………… subjects.
Part 3 Report on study
Number of words: 24 …………
Questions 25 and 26
Choose TWO letters, A – E.
What TWO disadvantages of the questionnaire do the students discuss?
A. The data are sometimes invalid.
B. Too few people may respond.
C. It is less likely to reveal the unexpected.
D. It can only be used with literate populations.
E. There is a delay between distribution and return.

SECTION 4
Questions 27 – 28
Complete the notes below.
Author: 27 …………
Year: 28 …………
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    assert.equal(parsed.sections.length, 2);
    assert.equal(parsed.sections[0].id, 'section-3');
    assert.equal(parsed.sections[0].index, 3);
    assert.equal(parsed.sections[0].title, 'SECTION 3');
    assert.equal(parsed.sections[0].groups.length, 2);
    assert.equal(parsed.sections[0].groups[0].rangeStart, 21);
    assert.equal(parsed.sections[0].groups[0].rangeEnd, 24);
    assert.deepEqual(parsed.diagnostics.reconciledQuestionNumbers, []);

    const g21 = parsed.sections[0].groups[0];
    const g21Text = g21.contentBlocks
      .map((cb) =>
        cb.kind === 'paragraph'
          ? cb.segments.map((s) => (s.kind === 'text' ? s.text : `[${s.kind === 'blank' ? s.questionNumber : ''}]`)).join('')
          : cb.kind === 'heading'
            ? cb.text
            : '',
      )
      .join('\n');
    assert.match(g21Text, /Part 1 Essay/);
    assert.match(g21Text, /Part 2 Small-scale study/);
    assert.match(g21Text, /Part 3 Report on study/);

    // Colon-formatted in-question Part headings inside SECTION 3 also must not split the section
    const colonParsed = await analyzeDocument({
      format: 'txt',
      text: txt.replace('Part 1 Essay', 'Part 1: Essay').replace('Part 2 Small-scale study', 'Part 2: Small-scale study'),
    });
    assert.equal(colonParsed.sections.length, 2);
    assert.equal(colonParsed.sections[0].groups[0].rangeStart, 21);
    assert.equal(colonParsed.sections[0].groups[0].rangeEnd, 24);
    assert.deepEqual(colonParsed.diagnostics.reconciledQuestionNumbers, []);

    // Duplicate explicit top-level SECTION headers still produce strictly unique section IDs & indices
    const combinedTxt = `
SECTION 1
Questions 1–2
Complete the notes below.
Name: [ 1 ]
City: [ 2 ]

SECTION 1
Questions 3–4
Complete the notes below.
Code: [ 3 ]
Date: [ 4 ]
`;
    const combined = await analyzeDocument({ format: 'txt', text: combinedTxt });
    assert.equal(combined.sections.length, 2);
    assert.equal(new Set(combined.sections.map((s) => s.id)).size, 2);
    assert.equal(new Set(combined.sections.map((s) => s.index)).size, 2);
  });

  it('flags genuine duplicate inline blanks in diagnostics.duplicateQuestionNumbers', async () => {
    const txt = `
SECTION 1
Questions 1–2
Complete the notes below.
First: [ 1 ] and again [ 1 ]
Second: [ 2 ]
`;
    const parsed = await analyzeDocument({ format: 'txt', text: txt });
    assert.deepEqual(parsed.diagnostics.duplicateQuestionNumbers, [1]);
  });

  it('parses real extra-time-question-paper.pdf with 4 unique sections, Q1-40, and zero duplicate Q3 blanks', async (t) => {
    const pdfPath =
      'C:\\Users\\Admin\\.gemini\\antigravity-cli\\brain\\99f37c87-8d99-40b6-9c8a-1f56b0269f9f\\scratch\\ielts-listening-test\\extra-time-question-paper.pdf';
    if (!existsSync(pdfPath)) {
      t.skip('extra-time-question-paper.pdf fixture not available');
      return;
    }

    const bytes = new Uint8Array(readFileSync(pdfPath));
    const parsed = await analyzeDocument({
      documentId: 'extra-time-pdf',
      fileHash: 'hash-extra-time',
      filename: 'extra-time-question-paper.pdf',
      format: 'pdf',
      bytes,
    });

    assert.equal(parsed.sections.length, 4);
    assert.deepEqual(
      parsed.sections.map((s) => s.id),
      ['section-1', 'section-2', 'section-3', 'section-4'],
    );
    assert.deepEqual(
      parsed.sections.map((s) => s.index),
      [1, 2, 3, 4],
    );
    assert.equal(parsed.diagnostics.totalDetectedQuestions, 40);
    assert.deepEqual(parsed.diagnostics.duplicateQuestionNumbers, []);
    for (const qNum of [21, 22, 23, 24]) {
      assert.equal(
        parsed.diagnostics.reconciledQuestionNumbers.includes(qNum),
        false,
        `Q${qNum} should be parsed inline inside SECTION 3 rather than reconciled`,
      );
    }

    // Count blank segments for Q3 across the entire AST
    let q3BlankCount = 0;
    for (const sec of parsed.sections) {
      for (const grp of sec.groups) {
        for (const cb of grp.contentBlocks) {
          if (cb.kind === 'paragraph') {
            q3BlankCount += cb.segments.filter((s) => s.kind === 'blank' && s.questionNumber === 3).length;
          } else if (cb.kind === 'list') {
            for (const li of cb.items) {
              q3BlankCount += li.segments.filter((s) => s.kind === 'blank' && s.questionNumber === 3).length;
            }
          }
        }
      }
    }
    assert.equal(q3BlankCount, 1);
  });
});
