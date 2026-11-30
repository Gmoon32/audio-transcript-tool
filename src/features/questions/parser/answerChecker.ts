/**
 * Official IELTS Grading Engine, Word-Limit Validator, and Listening Band Calculator.
 *
 * Enforces official IELTS rules:
 * - Case-insensitive, hyphen/space tolerance, ~130-word UK/US spelling equivalence,
 *   number/word/ordinal/currency/time/date equivalence, and printed prefix/suffix tolerance.
 * - Order-independent multi-select grading with maximum matching and anti-duplicate-scoring.
 * - Strict word-limit enforcement + educational near-miss hints (plural, typo, article).
 */

import { normalizeTextRaw } from './irTypes.ts';
import type {
  BandScoreResult,
  FeedbackHint,
  GradeOptions,
  OrderIndependentGroup,
  ParsedAnswerKey,
  ParsedTest,
  QuestionGradeResult,
  QuestionItem,
  SectionScoreSummary,
  TestGradingResult,
  UserAnswerMap,
  WordLimitCheckResult,
  WordLimitRule,
} from './types.ts';

// ---------------------------------------------------------------------------
// ~130-Word Curated IELTS UK <-> US Spelling Equivalence Map (canonicalized to US)
// ---------------------------------------------------------------------------

const UK_TO_US_MAP: Record<string, string> = {
  // -our -> -or
  armour: 'armor',
  behaviour: 'behavior',
  behaviours: 'behaviors',
  candour: 'candor',
  clamour: 'clamor',
  colour: 'color',
  coloured: 'colored',
  colourful: 'colorful',
  colouring: 'coloring',
  colours: 'colors',
  endeavour: 'endeavor',
  endeavours: 'endeavors',
  favour: 'favor',
  favourable: 'favorable',
  favourite: 'favorite',
  favourites: 'favorites',
  favours: 'favors',
  flavour: 'flavor',
  flavoured: 'flavored',
  flavours: 'flavors',
  glamour: 'glamor',
  harbour: 'harbor',
  harbours: 'harbors',
  honour: 'honor',
  honourable: 'honorable',
  humour: 'humor',
  humorous: 'humorous',
  labour: 'labor',
  labourer: 'laborer',
  neighbour: 'neighbor',
  neighbourhood: 'neighborhood',
  neighbours: 'neighbors',
  odour: 'odor',
  parlour: 'parlor',
  rumour: 'rumor',
  rumours: 'rumors',
  savour: 'savor',
  splendour: 'splendor',
  tumour: 'tumor',
  valour: 'valor',
  vapour: 'vapor',
  vigour: 'vigor',
  // -re -> -er
  calibre: 'caliber',
  centre: 'center',
  centred: 'centered',
  centres: 'centers',
  fibre: 'fiber',
  fibres: 'fibers',
  kilometre: 'kilometer',
  kilometres: 'kilometers',
  litre: 'liter',
  litres: 'liters',
  lustre: 'luster',
  manoeuvre: 'maneuver',
  meagre: 'meager',
  metre: 'meter',
  metres: 'meters',
  millimetre: 'millimeter',
  centimetre: 'centimeter',
  sabre: 'saber',
  sombre: 'somber',
  spectre: 'specter',
  theatre: 'theater',
  theatres: 'theaters',
  // -ise -> -ize (common IELTS vocabulary)
  analyse: 'analyze',
  analysed: 'analyzed',
  analysing: 'analyzing',
  apologise: 'apologize',
  categorise: 'categorize',
  characterise: 'characterize',
  civilise: 'civilize',
  colonise: 'colonize',
  criticise: 'criticize',
  customise: 'customize',
  emphasise: 'emphasize',
  finalise: 'finalize',
  generalise: 'generalize',
  globalise: 'globalize',
  industrialise: 'industrialize',
  initialise: 'initialize',
  localise: 'localize',
  maximise: 'maximize',
  memorise: 'memorize',
  minimise: 'minimize',
  modernise: 'modernize',
  normalise: 'normalize',
  optimise: 'optimize',
  organise: 'organize',
  organised: 'organized',
  organiser: 'organizer',
  organising: 'organizing',
  organisation: 'organization',
  organisations: 'organizations',
  patronise: 'patronize',
  prioritise: 'prioritize',
  privatise: 'privatize',
  publicise: 'publicize',
  realise: 'realize',
  realised: 'realized',
  recognise: 'recognize',
  recognised: 'recognized',
  socialise: 'socialize',
  specialise: 'specialize',
  specialised: 'specialized',
  stabilise: 'stabilize',
  standardise: 'standardize',
  summarise: 'summarize',
  symbolise: 'symbolize',
  sympathise: 'sympathize',
  utilised: 'utilized',
  utilise: 'utilize',
  visualise: 'visualize',
  // Doubled-L & single-L
  cancelled: 'canceled',
  cancelling: 'canceling',
  counsellor: 'counselor',
  counsellors: 'counselors',
  enrol: 'enroll',
  enrolment: 'enrollment',
  fulfil: 'fulfill',
  fulfilment: 'fulfillment',
  instalment: 'installment',
  jewellery: 'jewelry',
  labelled: 'labeled',
  labelling: 'labeling',
  levelled: 'leveled',
  marvellous: 'marvelous',
  modelled: 'modeled',
  modelling: 'modeling',
  panelled: 'paneled',
  quarrelled: 'quarreled',
  signalled: 'signaled',
  skilful: 'skillful',
  travelled: 'traveled',
  traveller: 'traveler',
  travellers: 'travelers',
  travelling: 'traveling',
  wilful: 'willful',
  woollen: 'woolen',
  // -ce/-se & misc IELTS classics
  aeroplane: 'airplane',
  aeroplanes: 'airplanes',
  ageing: 'aging',
  aluminium: 'aluminum',
  analogue: 'analog',
  artefact: 'artifact',
  artefacts: 'artifacts',
  axe: 'ax',
  catalogue: 'catalog',
  catalogues: 'catalogs',
  cheque: 'check',
  cheques: 'checks',
  cosy: 'cozy',
  defence: 'defense',
  dialogue: 'dialog',
  dialogues: 'dialogs',
  disc: 'disk',
  donut: 'doughnut',
  draught: 'draft',
  encyclopaedia: 'encyclopedia',
  enquiry: 'inquiry',
  enquiries: 'inquiries',
  fetus: 'fetus',
  foetus: 'fetus',
  grey: 'gray',
  judgement: 'judgment',
  kerb: 'curb',
  licence: 'license',
  licences: 'licenses',
  mould: 'mold',
  moustache: 'mustache',
  offence: 'offense',
  paediatric: 'pediatric',
  plough: 'plow',
  practise: 'practice',
  pretence: 'pretense',
  programme: 'program',
  programmes: 'programs',
  pyjamas: 'pajamas',
  sceptical: 'skeptical',
  storey: 'story',
  storeys: 'stories',
  sulphur: 'sulfur',
  tyre: 'tire',
  tyres: 'tires',
  yoghurt: 'yogurt',
};

function canonicalizeUkUs(text: string): string {
  return text.replace(/\b[a-z]+\b/g, (word) => UK_TO_US_MAP[word] ?? word);
}

// ---------------------------------------------------------------------------
// Official IELTS Word & Number Counter (`checkWordLimit`)
// ---------------------------------------------------------------------------

const NUMBER_TOKEN_RE =
  /^[£$€¥+-]?\d+(?:[.,:/-]\d+)*(?:st|nd|rd|th)?(?:%|am|pm|a\.m\.|p\.m\.)?$/i;

export function countIeltsTokens(answer: string): { wordCount: number; numberCount: number } {
  const cleaned = normalizeTextRaw(answer)
    .trim()
    .replace(/(\d)\s+[-–—]\s+(\d)/g, '$1-$2');
  if (!cleaned) return { wordCount: 0, numberCount: 0 };

  const rawTokens = cleaned.split(/\s+/);
  let wordCount = 0;
  let numberCount = 0;

  for (const rawTok of rawTokens) {
    // Strip outer non-meaningful punctuation while keeping $, £, €, %, internal hyphens & apostrophes
    const tok = rawTok.replace(/^[^a-zA-Z0-9£$€¥]+|[^a-zA-Z0-9%]+$/g, '');
    if (!tok) continue;
    if (NUMBER_TOKEN_RE.test(tok)) {
      numberCount += 1;
    } else {
      wordCount += 1;
    }
  }

  return { wordCount, numberCount };
}

export function checkWordLimit(answer: string, rule?: WordLimitRule): WordLimitCheckResult {
  const countableAnswer = rule?.allowNumber || rule?.numberOnly
    ? normalizeSpokenNumbers(baseNormalize(answer))
    : answer;
  const { wordCount, numberCount } = countIeltsTokens(countableAnswer);
  if (!rule || (wordCount === 0 && numberCount === 0)) {
    return { valid: true, wordCount, numberCount };
  }

  if (rule.numberOnly) {
    if (wordCount > 0) {
      return {
        valid: false,
        wordCount,
        numberCount,
        reason: 'word_not_allowed',
        message: `Only a number is allowed (${rule.rawText})`,
      };
    }
    if (numberCount > (rule.maxNumbers ?? 1)) {
      return {
        valid: false,
        wordCount,
        numberCount,
        reason: 'too_many_numbers',
        message: `Too many numbers (${rule.rawText})`,
      };
    }
    return { valid: true, wordCount, numberCount };
  }

  if (rule.exclusiveWordOrNumber && wordCount > 0 && numberCount > 0) {
    return {
      valid: false,
      wordCount,
      numberCount,
      reason: 'exclusive_word_or_number',
      message: `Write either word(s) OR a number, not both (${rule.rawText})`,
    };
  }

  if (!rule.allowNumber && numberCount > 0) {
    return {
      valid: false,
      wordCount,
      numberCount,
      reason: 'number_not_allowed',
      message: `Numbers are not allowed (${rule.rawText})`,
    };
  }

  if (rule.allowNumber && rule.maxNumbers !== undefined && numberCount > rule.maxNumbers) {
    return {
      valid: false,
      wordCount,
      numberCount,
      reason: 'too_many_numbers',
      message: `Maximum ${rule.maxNumbers} number allowed (${rule.rawText})`,
    };
  }

  if (wordCount > rule.maxWords) {
    return {
      valid: false,
      wordCount,
      numberCount,
      reason: 'too_many_words',
      message: `Exceeds limit of ${rule.maxWords} word${rule.maxWords === 1 ? '' : 's'} (${rule.rawText})`,
    };
  }

  return { valid: true, wordCount, numberCount };
}

// ---------------------------------------------------------------------------
// Official Listening Band Score Table (0–40)
// ---------------------------------------------------------------------------

function raw40ToBand(score: number): number {
  const s = Math.max(0, Math.min(40, Math.round(score)));
  if (s >= 39) return 9.0;
  if (s >= 37) return 8.5;
  if (s >= 35) return 8.0;
  if (s >= 32) return 7.5;
  if (s >= 30) return 7.0;
  if (s >= 26) return 6.5;
  if (s >= 23) return 6.0;
  if (s >= 18) return 5.5;
  if (s >= 16) return 5.0;
  if (s >= 13) return 4.5;
  if (s >= 10) return 4.0;
  if (s >= 8) return 3.5;
  if (s >= 6) return 3.0;
  if (s >= 4) return 2.5;
  if (s >= 2) return 2.0;
  if (s >= 1) return 1.0;
  return 0.0;
}

export function calculateListeningBand(correct: number, graded: number): BandScoreResult {
  if (graded <= 0) {
    return { bandScore: null, estimatedBand: null, isScaledEstimate: false };
  }
  const safeCorrect = Math.max(0, Math.min(graded, correct));
  if (graded === 40) {
    const band = raw40ToBand(safeCorrect);
    return { bandScore: band, estimatedBand: band, isScaledEstimate: false };
  }
  const scaled = Math.round((safeCorrect / graded) * 40);
  return {
    bandScore: null,
    estimatedBand: raw40ToBand(scaled),
    isScaledEstimate: true,
  };
}

// ---------------------------------------------------------------------------
// Normalization & Official IELTS Equivalences
// ---------------------------------------------------------------------------

const SMALL_NUMBERS: Record<string, number> = {
  zero: 0,
  oh: 0,
  nought: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS_NUMBERS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const UNIT_WORDS = Object.keys(SMALL_NUMBERS).filter((word) =>
  SMALL_NUMBERS[word] >= 1 && SMALL_NUMBERS[word] <= 9,
).join('|');
const SMALL_CARDINALS = Object.keys(SMALL_NUMBERS).filter((word) => word !== 'oh').join('|');
const UNDER_HUNDRED = `(?:(?:${Object.keys(TENS_NUMBERS).join('|')})(?:[ -](?:${UNIT_WORDS}))?|${SMALL_CARDINALS})`;
const UNDER_THOUSAND = `(?:(?:${UNIT_WORDS}) hundred(?: (?:and )?${UNDER_HUNDRED})?|${UNDER_HUNDRED})`;
const SPOKEN_NUMBER_RE = new RegExp(
  `(^| )(${UNDER_THOUSAND} thousand(?: (?:and )?${UNDER_THOUSAND})?|${UNDER_THOUSAND})(?= |$)`,
  'g',
);

function normalizeSpokenNumbers(text: string): string {
  return text.replace(SPOKEN_NUMBER_RE, (match, prefix: string, phrase: string) => {
    const value = parseEnglishNumberPhrase(phrase);
    return value === null ? match : prefix + value;
  });
}

const ORDINAL_WORDS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
  twentyfirst: 21,
  twentysecond: 22,
  twentythird: 23,
  twentyfourth: 24,
  twentyfifth: 25,
  twentysixth: 26,
  twentyseventh: 27,
  twentyeighth: 28,
  twentyninth: 29,
  thirtieth: 30,
  thirtyfirst: 31,
};

const MONTHS_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function baseNormalize(raw: string): string {
  return normalizeTextRaw(raw)
    .toLowerCase()
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    // Strip stray outer punctuation while preserving leading currency (£ $ €) and trailing %
    .replace(/^[,;:!?.]+|[,;:!?]+$/g, '')
    // Strip trailing period unless part of abbreviation like a.m. / p.m.
    .replace(/(?<!\b[ap]\.?m)\.$/i, '')
    .trim();
}

function normalizeLetterAnswer(raw: string): string {
  const s = baseNormalize(raw).replace(/^[\[(]+|[\]).:]+$/g, '').trim();
  return s.toUpperCase();
}

function normalizeTfngAnswer(raw: string): string {
  const s = baseNormalize(raw).replace(/\./g, '').toUpperCase();
  if (s === 'T' || s === 'TRUE') return 'TRUE';
  if (s === 'F' || s === 'FALSE') return 'FALSE';
  if (s === 'NG' || s === 'NOT GIVEN' || s === 'NOTGIVEN') return 'NOT GIVEN';
  if (s === 'Y' || s === 'YES') return 'YES';
  if (s === 'N' || s === 'NO') return 'NO';
  return s;
}

function parseEnglishNumberPhrase(phrase: string): number | null {
  // Numeric with optional thousands commas
  const numeric = phrase.trim().replace(/,/g, '');
  if (/^[+-]?\d+(?:\.\d+)?$/.test(numeric)) {
    return Number(numeric);
  }

  const cleaned = phrase.replace(/-/g, ' ').replace(/\band\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;

  // Ordinal digit like `14th`
  const ordDigit = cleaned.match(/^(\d+)(?:st|nd|rd|th)$/);
  if (ordDigit) return Number(ordDigit[1]);

  // Ordinal word like `twenty-first`
  const compact = cleaned.replace(/\s+/g, '');
  if (compact in ORDINAL_WORDS) return ORDINAL_WORDS[compact];

  // Spoken cardinal words up to 999,999
  const tokens = cleaned.split(' ');
  let total = 0;
  let current = 0;
  let matchedAny = false;

  for (const tok of tokens) {
    if (tok in SMALL_NUMBERS) {
      current += SMALL_NUMBERS[tok];
      matchedAny = true;
    } else if (tok in TENS_NUMBERS) {
      current += TENS_NUMBERS[tok];
      matchedAny = true;
    } else if (tok === 'hundred') {
      current = (current || 1) * 100;
      matchedAny = true;
    } else if (tok === 'thousand') {
      total += (current || 1) * 1000;
      current = 0;
      matchedAny = true;
    } else {
      return null;
    }
  }
  return matchedAny ? total + current : null;
}

function parseTimeCanonical(raw: string): string | null {
  const s = raw
    .replace(/\b([ap])\.?\s*m\b\.?/gi, '$1m')
    .replace(/\s+/g, ' ')
    .trim();

  // Digital time: `8:30`, `8.30`, `08:30 am`, `8.30am`, `8 am`
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i);
  if (m && (m[2] !== undefined || m[3] !== undefined)) {
    const h = Number(m[1]);
    const min = m[2] !== undefined ? Number(m[2]) : 0;
    if (h >= 0 && h <= 24 && min >= 0 && min <= 59) {
      const suffix = m[3] ? `:${m[3].toLowerCase()}` : '';
      return `time:${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}${suffix}`;
    }
  }

  // Spoken time: `eight thirty`, `nine fifteen am`
  const spoken = s.match(/^([a-z]+)\s+([a-z-]+)(?:\s*(am|pm))?$/i);
  if (spoken) {
    const h = parseEnglishNumberPhrase(spoken[1]);
    const min = parseEnglishNumberPhrase(spoken[2]);
    if (h !== null && h >= 1 && h <= 12 && min !== null && min >= 1 && min <= 59) {
      const suffix = spoken[3] ? `:${spoken[3].toLowerCase()}` : '';
      return `time:${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}${suffix}`;
    }
  }

  return null;
}

function parseDateCanonical(raw: string): string | null {
  const s = raw.replace(/,/g, ' ').replace(/\bof\b/gi, ' ').replace(/\s+/g, ' ').trim();

  // `14 May`, `14th May`, `fourteenth May`
  let m = s.match(/^(\d{1,2}(?:st|nd|rd|th)?|[a-z-]+)\s+([a-z]+)$/i);
  if (m) {
    const day = parseEnglishNumberPhrase(m[1]);
    const month = MONTHS_MAP[m[2].replace(/\.$/, '').toLowerCase()];
    if (day !== null && day >= 1 && day <= 31 && month !== undefined) {
      return `date:${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}`;
    }
  }

  // `May 14`, `May 14th`
  m = s.match(/^([a-z]+)\s+(\d{1,2}(?:st|nd|rd|th)?|[a-z-]+)$/i);
  if (m) {
    const month = MONTHS_MAP[m[1].replace(/\.$/, '').toLowerCase()];
    const day = parseEnglishNumberPhrase(m[2]);
    if (day !== null && day >= 1 && day <= 31 && month !== undefined) {
      return `date:${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}`;
    }
  }

  // `14/05` or `14-05`
  m = s.match(/^(\d{1,2})[/-](\d{1,2})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
      return `date:${String(d).padStart(2, '0')}-${String(mo).padStart(2, '0')}`;
    }
  }

  return null;
}

function parseCurrencyOrUnitCanonical(raw: string): string | null {
  const s = raw.replace(/,/g, '').replace(/\s+/g, ' ').trim();

  // Currency symbols or words
  const currPatterns: [RegExp, string][] = [
    [/^£\s*(\d+(?:\.\d+)?)$/, 'gbp'],
    [/^(\d+(?:\.\d+)?)\s*(?:£|pounds?(?:\s+sterling)?|gbp)$/i, 'gbp'],
    [/^\$\s*(\d+(?:\.\d+)?)$/, 'usd'],
    [/^(\d+(?:\.\d+)?)\s*(?:\$|dollars?|usd)$/i, 'usd'],
    [/^€\s*(\d+(?:\.\d+)?)$/, 'eur'],
    [/^(\d+(?:\.\d+)?)\s*(?:€|euros?|eur)$/i, 'eur'],
    [/^(\d+(?:\.\d+)?)\s*(?:%|per\s*cent|percent)$/i, 'pct'],
  ];

  for (const [re, unit] of currPatterns) {
    const m = s.match(re);
    if (m) {
      return `unit:${unit}:${Number(m[1])}`;
    }
  }

  return null;
}

function getEquivalentCanonical(raw: string): string | null {
  const norm = baseNormalize(raw);
  if (!norm) return null;

  const t = parseTimeCanonical(norm);
  if (t) return t;

  const d = parseDateCanonical(norm);
  if (d) return d;

  const quantity = normalizeSpokenNumbers(norm).replace(
    /(?<!\S)[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?= |$)/g,
    (number) => number.replace(/,/g, ''),
  );
  const c = parseCurrencyOrUnitCanonical(quantity);
  if (c) return c;

  const n = parseEnglishNumberPhrase(quantity);
  if (n !== null) return `num:${n}`;

  // Quantities compare the entire phrase, including qualifiers and units.
  if (/(?:^| )[+-]?\d+(?:[.,]\d+)*(?= |$)/.test(quantity)) return `quantity:${quantity}`;

  return null;
}

function stripPrintedHints(text: string, prefixHint?: string, suffixHint?: string): string {
  let out = text.trim();
  if (prefixHint) {
    const esc = prefixHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`^${esc}\\s*`, 'i'), '').trim();
  }
  if (suffixHint) {
    const esc = suffixHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\s*${esc}$`, 'i'), '').trim();
  }
  return out;
}

function stripLeadingArticle(text: string): string {
  return text.replace(/^(?:the|an|a)\s+/i, '').trim();
}

function normalizeHyphenSpacing(text: string): string {
  // Keep a leading minus sign while allowing spellings such as part-time / part time and spaced numeric ranges (3,000 - 4,000).
  return text
    .replace(/(?<=\S)\s*[-–—]+\s*(?=\S)/g, ' ')
    .replace(/(?<=\S)-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPluralMismatch(a: string, b: string): boolean {
  if (a === b) return false;
  const pair = (x: string, y: string) =>
    `${x}s` === y ||
    `${x}es` === y ||
    (x.endsWith('y') && `${x.slice(0, -1)}ies` === y);
  return pair(a, b) || pair(b, a);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[b.length];
}

interface MatchEvaluation {
  matched: boolean;
  hint?: FeedbackHint;
}

function evaluateSingleAnswerAgainstVariants(
  rawUserAnswer: string,
  variants: string[],
  questionMeta: {
    kind?: QuestionItem['kind'];
    mapMode?: 'letter_select' | 'word_completion';
    prefixHint?: string;
    suffixHint?: string;
  },
  options: GradeOptions,
): MatchEvaluation {
  const isLetterType =
    questionMeta.kind === 'mcq_single' ||
    questionMeta.kind === 'mcq_multi' ||
    questionMeta.kind === 'matching_item' ||
    (questionMeta.kind === 'map_label' && questionMeta.mapMode === 'letter_select');

  if (isLetterType) {
    const userLetter = normalizeLetterAnswer(rawUserAnswer);
    for (let i = 0; i < variants.length; i++) {
      if (userLetter === normalizeLetterAnswer(variants[i])) {
        return { matched: true, hint: i === 0 ? 'exact_match' : 'variant_match' };
      }
    }
    return { matched: false };
  }

  if (questionMeta.kind === 'tfng') {
    const userTfng = normalizeTfngAnswer(rawUserAnswer);
    for (const v of variants) {
      if (userTfng === normalizeTfngAnswer(v)) {
        return { matched: true, hint: 'exact_match' };
      }
    }
    return { matched: false };
  }

  const userNorm = baseNormalize(rawUserAnswer);
  const userHyphenSpace = normalizeHyphenSpacing(userNorm);
  const userUkUs = canonicalizeUkUs(userHyphenSpace);
  const userStripped = baseNormalize(
    stripPrintedHints(rawUserAnswer, questionMeta.prefixHint, questionMeta.suffixHint),
  );
  const userEquiv = getEquivalentCanonical(userNorm) ?? getEquivalentCanonical(userStripped);

  // Pass 1: Full-mark official IELTS matches
  for (let i = 0; i < variants.length; i++) {
    const vNorm = baseNormalize(variants[i]);
    if (!vNorm) continue;

    // 1a. Exact (case-insensitive)
    if (userNorm === vNorm) {
      return { matched: true, hint: i === 0 ? 'exact_match' : 'variant_match' };
    }

    // 1b. Hyphen / space equivalence (`part-time` == `part time`)
    const vHyphenSpace = normalizeHyphenSpacing(vNorm);
    if (userHyphenSpace === vHyphenSpace) {
      return { matched: true, hint: i === 0 ? 'exact_match' : 'variant_match' };
    }

    // 1c. UK <-> US spelling equivalence
    const vUkUs = canonicalizeUkUs(vHyphenSpace);
    if (userUkUs === vUkUs) {
      return { matched: true, hint: 'uk_us_spelling_match' };
    }

    // 1d. Prefix/suffix printed-hint tolerance (`$1,500` vs `1500` when `$` is printed before blank)
    const vStripped = baseNormalize(
      stripPrintedHints(variants[i], questionMeta.prefixHint, questionMeta.suffixHint),
    );
    if (
      (questionMeta.prefixHint || questionMeta.suffixHint) &&
      (userStripped === vStripped ||
        canonicalizeUkUs(userStripped) === canonicalizeUkUs(vStripped))
    ) {
      return { matched: true, hint: 'number_date_time_equivalent' };
    }

    // 1e. Number / Date / Time / Currency equivalences
    const vEquiv = getEquivalentCanonical(vNorm) ?? getEquivalentCanonical(vStripped);
    if (userEquiv && vEquiv && userEquiv === vEquiv) {
      return { matched: true, hint: 'number_date_time_equivalent' };
    }
    // Also match numeric value after stripping printed currency/percent hint (`1500` vs `$1,500`)
    if (questionMeta.prefixHint || questionMeta.suffixHint) {
      const uNum = getEquivalentCanonical(userStripped);
      const vNum = getEquivalentCanonical(vStripped);
      if (uNum && vNum && uNum === vNum) {
        return { matched: true, hint: 'number_date_time_equivalent' };
      }
    }

    // 1f. Optional casual practice mode: ignore leading articles
    if (options.ignoreArticles) {
      if (stripLeadingArticle(userUkUs) === stripLeadingArticle(vUkUs)) {
        return { matched: true, hint: 'variant_match' };
      }
    }
  }

  // Pass 2: Strict 0-mark educational near-miss diagnostics
  for (const v of variants) {
    const vUkUs = canonicalizeUkUs(normalizeHyphenSpacing(baseNormalize(v)));
    if (!vUkUs) continue;

    if (stripLeadingArticle(userUkUs) === stripLeadingArticle(vUkUs)) {
      return { matched: false, hint: 'article_mismatch' };
    }
    if (isPluralMismatch(userUkUs, vUkUs)) {
      return { matched: false, hint: 'plural_mismatch' };
    }
    if (userUkUs.length >= 5 && vUkUs.length >= 5 && levenshtein(userUkUs, vUkUs) === 1) {
      return { matched: false, hint: 'spelling_typo' };
    }
  }

  return { matched: false };
}

/**
 * Maximum bipartite matching (Kuhn's algorithm) for order-independent pools.
 * Assigns each unique non-duplicate user answer to at most one pool slot.
 */
function matchUnorderedGroup(
  group: OrderIndependentGroup,
  userAnswers: UserAnswerMap,
  isLetterGroup: boolean,
  options: GradeOptions,
): Map<number, { matched: boolean; duplicate: boolean }> {
  const qNums = group.questionNumbers;
  const seenKeys = new Set<string>();
  const duplicateFlags = new Map<number, boolean>();
  const adj: number[][] = qNums.map(() => []);

  for (let uIdx = 0; uIdx < qNums.length; uIdx++) {
    const qNum = qNums[uIdx];
    const raw = (userAnswers[qNum] ?? '').trim();
    if (!raw) continue;

    const dedupKey = isLetterGroup
      ? normalizeLetterAnswer(raw)
      : canonicalizeUkUs(baseNormalize(raw));

    if (seenKeys.has(dedupKey)) {
      duplicateFlags.set(qNum, true);
      continue;
    }
    seenKeys.add(dedupKey);

    for (let pIdx = 0; pIdx < group.acceptedPool.length; pIdx++) {
      const ev = evaluateSingleAnswerAgainstVariants(
        raw,
        group.acceptedPool[pIdx],
        { kind: isLetterGroup ? 'mcq_multi' : 'completion' },
        options,
      );
      if (ev.matched) {
        adj[uIdx].push(pIdx);
      }
    }
  }

  const poolMatch = new Array<number>(group.acceptedPool.length).fill(-1);
  const dfs = (u: number, visited: boolean[]): boolean => {
    for (const p of adj[u]) {
      if (visited[p]) continue;
      visited[p] = true;
      if (poolMatch[p] === -1 || dfs(poolMatch[p], visited)) {
        poolMatch[p] = u;
        return true;
      }
    }
    return false;
  };

  for (let u = 0; u < qNums.length; u++) {
    if (adj[u].length > 0) {
      dfs(u, new Array<boolean>(group.acceptedPool.length).fill(false));
    }
  }

  const matchedUserIndices = new Set<number>(poolMatch.filter((u) => u !== -1));
  const result = new Map<number, { matched: boolean; duplicate: boolean }>();
  for (let u = 0; u < qNums.length; u++) {
    const qNum = qNums[u];
    result.set(qNum, {
      matched: matchedUserIndices.has(u),
      duplicate: Boolean(duplicateFlags.get(qNum)),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main Grading Function (`gradeTest`)
// ---------------------------------------------------------------------------

export function gradeTest(
  parsedTest: ParsedTest,
  answerKey: ParsedAnswerKey,
  userAnswers: UserAnswerMap,
  options: GradeOptions = {},
): TestGradingResult {
  const enforceWordLimit = options.enforceWordLimit ?? true;

  // Build metadata lookup per questionNumber from ParsedTest
  interface QMeta {
    sectionIndex: number;
    sectionTitle: string;
    kind: QuestionItem['kind'];
    mapMode?: 'letter_select' | 'word_completion';
    wordLimit?: WordLimitRule;
    prefixHint?: string;
    suffixHint?: string;
  }

  const questionMetaMap = new Map<number, QMeta>();
  const orderedQuestions: number[] = [];

  for (const sec of parsedTest.sections) {
    for (const grp of sec.groups) {
      for (const item of grp.questions) {
        for (const qNum of item.questionNumbers) {
          if (!questionMetaMap.has(qNum)) {
            orderedQuestions.push(qNum);
          }
          questionMetaMap.set(qNum, {
            sectionIndex: sec.index,
            sectionTitle: sec.title,
            kind: item.kind,
            mapMode: item.kind === 'map_label' ? item.mode : grp.mapSubMode,
            wordLimit:
              item.kind === 'completion' || item.kind === 'short_answer'
                ? (item.wordLimit ?? grp.wordLimit)
                : item.kind === 'map_label' && item.mode === 'word_completion'
                  ? grp.wordLimit
                  : undefined,
            prefixHint: item.kind === 'completion' ? item.prefixHint : undefined,
            suffixHint: item.kind === 'completion' ? item.suffixHint : undefined,
          });
        }
      }
    }
  }

  const resultsByQuestion: Record<number, QuestionGradeResult> = {};
  const handledByUnorderedGroup = new Set<number>();

  // 1. Grade order-independent groups first (e.g. Q25-26 multi-select pairs)
  for (const uGroup of answerKey.unorderedGroups) {
    const isLetterGroup = uGroup.acceptedPool.every((variants) =>
      variants.every((v) => /^[A-J]$/i.test(v.trim())),
    );
    const eligibleAnswers: UserAnswerMap = {};
    const overLimitQuestions = new Set<number>();
    for (const qNum of uGroup.questionNumbers) {
      const meta = questionMetaMap.get(qNum);
      if (!meta) continue;
      const answer = userAnswers[qNum] ?? '';
      if (enforceWordLimit && !checkWordLimit(answer, meta.wordLimit).valid) {
        overLimitQuestions.add(qNum);
      } else {
        eligibleAnswers[qNum] = answer;
      }
    }
    const matches = matchUnorderedGroup(uGroup, eligibleAnswers, isLetterGroup, options);
    const expectedDisplay = uGroup.acceptedPool.map((p) => p[0] ?? '').filter(Boolean).join(', ');

    for (const qNum of uGroup.questionNumbers) {
      const meta = questionMetaMap.get(qNum);
      if (!meta) continue;
      handledByUnorderedGroup.add(qNum);
      const userAnswer = (userAnswers[qNum] ?? '').trim();
      const { wordCount } = checkWordLimit(userAnswer, meta.wordLimit);

      if (!userAnswer) {
        resultsByQuestion[qNum] = {
          questionNumber: qNum,
          userAnswer: '',
          expectedDisplay,
          status: 'unanswered',
          score: 0,
          wordCount: 0,
          wordLimit: meta?.wordLimit,
        };
        continue;
      }

      const matchState = matches.get(qNum);
      if (matchState?.matched) {
        resultsByQuestion[qNum] = {
          questionNumber: qNum,
          userAnswer,
          expectedDisplay,
          status: 'correct',
          score: 1,
          hint: 'unordered_group_match',
          wordCount,
          wordLimit: meta?.wordLimit,
        };
      } else {
        resultsByQuestion[qNum] = {
          questionNumber: qNum,
          userAnswer,
          expectedDisplay,
          status: 'incorrect',
          score: 0,
          hint: overLimitQuestions.has(qNum)
            ? 'word_limit_exceeded'
            : matchState?.duplicate ? 'duplicate_multi_select' : undefined,
          wordCount,
          wordLimit: meta?.wordLimit,
        };
      }
    }
  }

  // 2. Grade remaining individual questions
  for (const qNum of orderedQuestions) {
    if (handledByUnorderedGroup.has(qNum)) continue;

    const entry = answerKey.entries[qNum];
    const meta = questionMetaMap.get(qNum);
    const userAnswer = (userAnswers[qNum] ?? '').trim();
    const limitCheck = checkWordLimit(userAnswer, meta?.wordLimit);
    const { wordCount } = limitCheck;

    if (!entry || entry.acceptedVariants.length === 0) {
      resultsByQuestion[qNum] = {
        questionNumber: qNum,
        userAnswer,
        expectedDisplay: '',
        status: 'no_key',
        score: 0,
        wordCount,
        wordLimit: meta?.wordLimit,
      };
      continue;
    }

    const expectedDisplay = entry.acceptedVariants.join(' / ');

    if (!userAnswer) {
      resultsByQuestion[qNum] = {
        questionNumber: qNum,
        userAnswer: '',
        expectedDisplay,
        status: 'unanswered',
        score: 0,
        wordCount: 0,
        wordLimit: meta?.wordLimit,
      };
      continue;
    }

    // Strict word limit check (for text completion / short answer questions)
    if (enforceWordLimit && !limitCheck.valid) {
      resultsByQuestion[qNum] = {
        questionNumber: qNum,
        userAnswer,
        expectedDisplay,
        status: 'incorrect',
        score: 0,
        hint: 'word_limit_exceeded',
        wordCount,
        wordLimit: meta?.wordLimit,
      };
      continue;
    }

    const evalRes = evaluateSingleAnswerAgainstVariants(
      userAnswer,
      entry.acceptedVariants,
      {
        kind: meta?.kind,
        mapMode: meta?.mapMode,
        prefixHint: meta?.prefixHint,
        suffixHint: meta?.suffixHint,
      },
      options,
    );

    resultsByQuestion[qNum] = {
      questionNumber: qNum,
      userAnswer,
      expectedDisplay,
      status: evalRes.matched ? 'correct' : 'incorrect',
      score: evalRes.matched ? 1 : 0,
      hint: evalRes.hint,
      wordCount,
      wordLimit: meta?.wordLimit,
    };
  }

  // 3. Aggregate totals and per-section breakdowns
  let gradedQuestions = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let unansweredCount = 0;

  for (const qNum of orderedQuestions) {
    const r = resultsByQuestion[qNum];
    if (!r || r.status === 'no_key') continue;
    gradedQuestions += 1;
    if (r.status === 'correct') correctCount += 1;
    else if (r.status === 'incorrect') incorrectCount += 1;
    else if (r.status === 'unanswered') unansweredCount += 1;
  }

  const sections: SectionScoreSummary[] = parsedTest.sections.map((sec) => {
    const secQNums = new Set<number>();
    for (const grp of sec.groups) {
      for (const item of grp.questions) {
        for (const qn of item.questionNumbers) secQNums.add(qn);
      }
    }
    let secCorrect = 0;
    let secGraded = 0;
    for (const qn of secQNums) {
      const r = resultsByQuestion[qn];
      if (!r || r.status === 'no_key') continue;
      secGraded += 1;
      if (r.status === 'correct') secCorrect += 1;
    }
    return {
      sectionIndex: sec.index,
      title: sec.title,
      correct: secCorrect,
      graded: secGraded,
      totalQuestions: secQNums.size,
    };
  });

  const accuracyPercent =
    gradedQuestions > 0 ? Math.round((correctCount / gradedQuestions) * 1000) / 10 : 0;
  const band = calculateListeningBand(correctCount, gradedQuestions);

  return {
    totalQuestions: orderedQuestions.length,
    gradedQuestions,
    correctCount,
    incorrectCount,
    unansweredCount,
    accuracyPercent,
    bandScore: band.bandScore,
    estimatedBand: band.estimatedBand,
    isScaledEstimate: band.isScaledEstimate,
    sections,
    resultsByQuestion,
  };
}
