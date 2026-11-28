import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeDocument,
  calculateListeningBand,
  checkWordLimit,
  gradeTest,
  parseAnswerKey,
} from './index.ts';
import type { WordLimitRule } from './types.ts';

describe('parseAnswerKey', () => {
  it('parses standard user format (1. ans / 2. ans), Markdown prefixes, Q/Câu prefixes, multi-column lines, optional parens, slash variants, and letter explanations', () => {
    const raw = `
ANSWER KEY — TEST 11
PART 1
**1.** (the) canteen / cafeteria
2) ticket(s)
3: 14/05
4 - 8.30 / 8:30
Q5. B (the museum)
Câu 6: colour/color
7. $50   8. 1,500
25-26. B, D (in either order)
27 & 28: A / E
`;
    const key = parseAnswerKey(raw);
    assert.deepEqual(key.entries[1].acceptedVariants, [
      'the canteen',
      'canteen',
      'cafeteria',
    ]);
    assert.deepEqual(key.entries[2].acceptedVariants, ['tickets', 'ticket']);
    // Preserves numeric date 14/05 without splitting on slash!
    assert.deepEqual(key.entries[3].acceptedVariants, ['14/05']);
    assert.deepEqual(key.entries[4].acceptedVariants, ['8.30', '8:30']);
    // Extracts letter + explanation
    assert.deepEqual(key.entries[5].acceptedVariants, ['B']);
    assert.equal(key.entries[5].explanation, 'the museum');
    assert.deepEqual(key.entries[6].acceptedVariants, ['colour', 'color']);
    assert.deepEqual(key.entries[7].acceptedVariants, ['$50']);
    assert.deepEqual(key.entries[8].acceptedVariants, ['1,500']);

    assert.equal(key.unorderedGroups.length, 2);
    assert.deepEqual(key.unorderedGroups[0].questionNumbers, [25, 26]);
    assert.deepEqual(key.unorderedGroups[1].questionNumbers, [27, 28]);
  });

  it('keeps times and decimals attached to their numbered answers, including aligned rows', () => {
    const key = parseAnswerKey('1 - 5:30 am\n2.   12.50\t3: 250\n4    8.30');
    assert.deepEqual(
      Object.values(key.entries).map((entry) => [entry.questionNumber, entry.rawText]),
      [[1, '5:30 am'], [2, '12.50'], [3, '250'], [4, '8.30']],
    );
    assert.deepEqual(key.unorderedGroups, []);
  });

  it('merges forecast split pair lines (25. B/D + 26. B/D) into an order-independent group when parsedTest marks [25,26] as mcq_multi', async () => {
    const parsedTest = await analyzeDocument({
      format: 'txt',
      text: `
SECTION 3
Questions 25-26
Choose TWO correct answers.
25-26 Which TWO books do they choose?
- [ ] Book A
- [ ] Book B
- [ ] Book C
- [ ] Book D
- [ ] Book E
`,
    });

    const key = parseAnswerKey('25. B/D\n26. B/D', parsedTest);
    assert.equal(key.unorderedGroups.length, 1);
    assert.deepEqual(key.unorderedGroups[0].questionNumbers, [25, 26]);

    // Duplicate selection B + B must earn at most 1 mark, never 2!
    const dupRes = gradeTest(parsedTest, key, { 25: 'B', 26: 'B' });
    assert.equal(dupRes.correctCount, 1);
    assert.equal(dupRes.resultsByQuestion[26].hint, 'duplicate_multi_select');

    // Reversed valid order D + B earns 2 marks!
    const validRes = gradeTest(parsedTest, key, { 25: 'D', 26: 'B' });
    assert.equal(validRes.correctCount, 2);
  });
});

describe('checkWordLimit (Official IELTS rules)', () => {
  const oneWordOnly: WordLimitRule = {
    rawText: 'ONE WORD ONLY',
    maxWords: 1,
    allowNumber: false,
  };
  const oneWordAndOrNum: WordLimitRule = {
    rawText: 'ONE WORD AND/OR A NUMBER',
    maxWords: 1,
    allowNumber: true,
    maxNumbers: 1,
  };
  const oneWordOrNumExclusive: WordLimitRule = {
    rawText: 'ONE WORD OR A NUMBER',
    maxWords: 1,
    allowNumber: true,
    maxNumbers: 1,
    exclusiveWordOrNumber: true,
  };

  it('counts hyphenated words and contractions as 1 word and enforces number restrictions', () => {
    assert.equal(checkWordLimit('part-time', oneWordOnly).valid, true);
    assert.equal(checkWordLimit("don't", oneWordOnly).valid, true);
    assert.equal(checkWordLimit('two words', oneWordOnly).valid, false);
    assert.equal(checkWordLimit('45', oneWordOnly).valid, false);
    assert.equal(checkWordLimit('45', oneWordOnly).reason, 'number_not_allowed');

    assert.equal(checkWordLimit('$50', oneWordAndOrNum).valid, true);
    assert.equal(checkWordLimit('14 May', oneWordAndOrNum).valid, true);
    assert.equal(checkWordLimit('14 May 2026', oneWordAndOrNum).valid, false);

    assert.equal(checkWordLimit('14 May', oneWordOrNumExclusive).valid, false);
    assert.equal(checkWordLimit('14 May', oneWordOrNumExclusive).reason, 'exclusive_word_or_number');
    assert.equal(checkWordLimit('May', oneWordOrNumExclusive).valid, true);
    assert.equal(checkWordLimit('14', oneWordOrNumExclusive).valid, true);
  });
});

describe('gradeTest (Official IELTS equivalences, strict rules, near-miss hints & Band Score)', () => {
  it('grades completion ranges in order, honors overrides, and enforces the word limit', async () => {
    const test = await analyzeDocument({
      format: 'txt',
      text: 'Questions 1-2\nComplete the notes below.\nWrite ONE WORD ONLY.\n- Start: [ 1 ]\n- End: [ 2 ]',
    });
    const ordered = parseAnswerKey('1-2. spring, summer\n1. winter', test);
    const swapped = gradeTest(test, ordered, { 1: 'summer', 2: 'spring' });
    assert.equal(swapped.correctCount, 0);
    assert.equal(gradeTest(test, ordered, { 1: 'winter', 2: 'summer' }).correctCount, 2);

    const unordered = parseAnswerKey('1-2. new year, summer (in either order)', test);
    const result = gradeTest(test, unordered, { 1: 'summer', 2: 'new year' });
    assert.equal(result.correctCount, 1);
    assert.equal(result.resultsByQuestion[2].hint, 'word_limit_exceeded');
  });

  it('awards full marks for official IELTS equivalences and flags strict near-misses cleanly', async () => {
    const parsedTest = await analyzeDocument({
      format: 'txt',
      text: `
PART 1
Questions 1-10
Complete the notes below.
Write NO MORE THAN TWO WORDS AND/OR A NUMBER for each answer.

- Rent: $ [ 1 ]
- Type: [ 2 ]
- Location: [ 3 ]
- Starts: [ 4 ]
- Date: [ 5 ]
- Discount: [ 6 ] %
- Fee: [ 7 ]
- Item: [ 8 ]
- Place: [ 9 ]
- Limit check: [ 10 ]
`,
    });

    const key = parseAnswerKey(
      `
1. $1,500
2. part-time
3. city centre
4. 8:30 am
5. 14 May
6. 25%
7. £50
8. tickets
9. library
10. museum
`,
      parsedTest,
    );

    const res = gradeTest(parsedTest, key, {
      1: '1500', // prefixHint '$' omitted + comma omitted -> full mark
      2: 'part time', // hyphen/space tolerance -> full mark
      3: 'CITY CENTER', // case-insensitive + UK/US spelling -> full mark
      4: '8.30 a.m.', // time format equivalent -> full mark
      5: 'May 14th', // date format equivalent -> full mark
      6: '25', // suffixHint '%' omitted -> full mark
      7: '50 pounds', // currency equivalent -> full mark
      8: 'ticket', // plural mismatch -> 0 marks + hint
      9: 'libary', // 1-char typo -> 0 marks + hint
      10: 'the museum', // article mismatch in strict mode -> 0 marks + hint
    });

    assert.equal(res.resultsByQuestion[1].status, 'correct');
    assert.equal(res.resultsByQuestion[2].status, 'correct');
    assert.equal(res.resultsByQuestion[3].status, 'correct');
    assert.equal(res.resultsByQuestion[3].hint, 'uk_us_spelling_match');
    assert.equal(res.resultsByQuestion[4].status, 'correct');
    assert.equal(res.resultsByQuestion[4].hint, 'number_date_time_equivalent');
    assert.equal(res.resultsByQuestion[5].status, 'correct');
    assert.equal(res.resultsByQuestion[6].status, 'correct');
    assert.equal(res.resultsByQuestion[7].status, 'correct');

    assert.equal(res.resultsByQuestion[8].status, 'incorrect');
    assert.equal(res.resultsByQuestion[8].hint, 'plural_mismatch');
    assert.equal(res.resultsByQuestion[9].status, 'incorrect');
    assert.equal(res.resultsByQuestion[9].hint, 'spelling_typo');
    assert.equal(res.resultsByQuestion[10].status, 'incorrect');
    assert.equal(res.resultsByQuestion[10].hint, 'article_mismatch');

    assert.equal(res.correctCount, 7);
    assert.equal(res.incorrectCount, 3);
    assert.equal(res.isScaledEstimate, true);
    assert.equal(res.bandScore, null);
    assert.ok(res.estimatedBand !== null);

    // Casual practice mode: ignoreArticles allows "the museum"
    const casualRes = gradeTest(
      parsedTest,
      key,
      { 10: 'the museum' },
      { ignoreArticles: true },
    );
    assert.equal(casualRes.resultsByQuestion[10].status, 'correct');

    // Strict word limit violation marks 0 even if words match substring
    const limitRes = gradeTest(parsedTest, key, {
      10: 'big old history museum',
    });
    assert.equal(limitRes.resultsByQuestion[10].status, 'incorrect');
    assert.equal(limitRes.resultsByQuestion[10].hint, 'word_limit_exceeded');
  });

  it('computes official IELTS Listening Band Score conversion accurately across 0-40', () => {
    assert.deepEqual(calculateListeningBand(40, 40), {
      bandScore: 9.0,
      estimatedBand: 9.0,
      isScaledEstimate: false,
    });
    assert.equal(calculateListeningBand(37, 40).bandScore, 8.5);
    assert.equal(calculateListeningBand(35, 40).bandScore, 8.0);
    assert.equal(calculateListeningBand(32, 40).bandScore, 7.5);
    assert.equal(calculateListeningBand(30, 40).bandScore, 7.0);
    assert.equal(calculateListeningBand(26, 40).bandScore, 6.5);
    assert.equal(calculateListeningBand(23, 40).bandScore, 6.0);
    assert.equal(calculateListeningBand(18, 40).bandScore, 5.5);
    assert.equal(calculateListeningBand(16, 40).bandScore, 5.0);
    assert.equal(calculateListeningBand(13, 40).bandScore, 4.5);
    assert.equal(calculateListeningBand(10, 40).bandScore, 4.0);
    assert.equal(calculateListeningBand(0, 40).bandScore, 0.0);

    // Non-40 scaled estimate
    const scaled = calculateListeningBand(15, 20);
    assert.equal(scaled.bandScore, null);
    assert.equal(scaled.estimatedBand, 7.0); // 15/20 -> 30/40 -> 7.0
    assert.equal(scaled.isScaledEstimate, true);
  });
});
