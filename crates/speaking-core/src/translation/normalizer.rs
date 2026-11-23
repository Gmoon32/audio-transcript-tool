use std::sync::OnceLock;
use regex::Regex;
use crate::models::translation::IdiomMatch;

/// High-performance contextual normalizer for spoken English reductions,
/// IELTS idioms, and colloquial phrasal verbs.
#[derive(Debug, Clone, Default)]
pub struct TranslationNormalizer;

struct SpokenReplacement {
    pattern: &'static str,
    replacement: &'static str,
}

static SPOKEN_REPLACEMENTS: &[SpokenReplacement] = &[
    SpokenReplacement { pattern: r"\bwanna\b", replacement: "want to" },
    SpokenReplacement { pattern: r"\bWanna\b", replacement: "Want to" },
    SpokenReplacement { pattern: r"\bgonna\b", replacement: "going to" },
    SpokenReplacement { pattern: r"\bGonna\b", replacement: "Going to" },
    SpokenReplacement { pattern: r"\bgotta\b", replacement: "got to" },
    SpokenReplacement { pattern: r"\bGotta\b", replacement: "Got to" },
    SpokenReplacement { pattern: r"\blemme\b", replacement: "let me" },
    SpokenReplacement { pattern: r"\bLemme\b", replacement: "Let me" },
    SpokenReplacement { pattern: r"\bgimme\b", replacement: "give me" },
    SpokenReplacement { pattern: r"\bGimme\b", replacement: "Give me" },
    SpokenReplacement { pattern: r"\bkinda\b", replacement: "kind of" },
    SpokenReplacement { pattern: r"\bKinda\b", replacement: "Kind of" },
    SpokenReplacement { pattern: r"\bsorta\b", replacement: "sort of" },
    SpokenReplacement { pattern: r"\bSorta\b", replacement: "Sort of" },
    SpokenReplacement { pattern: r"\bdunno\b", replacement: "don't know" },
    SpokenReplacement { pattern: r"\bDunno\b", replacement: "Don't know" },
    SpokenReplacement { pattern: r"\bcuz\b", replacement: "because" },
    SpokenReplacement { pattern: r"\bCuz\b", replacement: "Because" },
    SpokenReplacement { pattern: r"\b'cause\b", replacement: "because" },
    SpokenReplacement { pattern: r"\bain't\b", replacement: "is not" },
    SpokenReplacement { pattern: r"\bAin't\b", replacement: "Is not" },
    SpokenReplacement { pattern: r"\bwhatcha\b", replacement: "what are you" },
    SpokenReplacement { pattern: r"\bWhatcha\b", replacement: "What are you" },
    SpokenReplacement { pattern: r"\bbetcha\b", replacement: "bet you" },
    SpokenReplacement { pattern: r"\bgotcha\b", replacement: "got you" },
    SpokenReplacement { pattern: r"\by'all\b", replacement: "you all" },
    SpokenReplacement { pattern: r"\bima\b", replacement: "I am going to" },
    SpokenReplacement { pattern: r"\bI'ma\b", replacement: "I am going to" },
];

struct IdiomDefinition {
    pattern_regex: &'static str,
    canonical_phrase: &'static str,
    ielts_meaning: &'static str,
    vietnamese_meaning: &'static str,
    contextual_substitute: Option<&'static str>,
}

static IELTS_IDIOMS: &[IdiomDefinition] = &[
    IdiomDefinition {
        pattern_regex: r"(?i)\ba piece of cake\b",
        canonical_phrase: "a piece of cake",
        ielts_meaning: "Something very easy or effortless to do",
        vietnamese_meaning: "rất dễ dàng, dễ như ăn cháo",
        contextual_substitute: Some("very easy"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bbreak a leg\b",
        canonical_phrase: "break a leg",
        ielts_meaning: "Used to wish someone good luck, especially before a performance or interview",
        vietnamese_meaning: "chúc may mắn",
        contextual_substitute: Some("good luck"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bonce in a blue moon\b",
        canonical_phrase: "once in a blue moon",
        ielts_meaning: "Happening very rarely or seldom",
        vietnamese_meaning: "rất hiếm khi, năm thì mười họa",
        contextual_substitute: Some("very rarely"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bat the end of the day\b",
        canonical_phrase: "at the end of the day",
        ielts_meaning: "When everything is taken into consideration; ultimately",
        vietnamese_meaning: "suy cho cùng, sau tất cả",
        contextual_substitute: Some("ultimately"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bcost an arm and a leg\b",
        canonical_phrase: "cost an arm and a leg",
        ielts_meaning: "To be extremely expensive",
        vietnamese_meaning: "rất đắt đỏ, tốn kém",
        contextual_substitute: Some("be very expensive"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bcosts an arm and a leg\b",
        canonical_phrase: "costs an arm and a leg",
        ielts_meaning: "Is extremely expensive",
        vietnamese_meaning: "rất đắt đỏ, tốn kém",
        contextual_substitute: Some("is very expensive"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bunder the weather\b",
        canonical_phrase: "under the weather",
        ielts_meaning: "Slightly unwell, sick, or indisposed",
        vietnamese_meaning: "không được khỏe, ốm nhẹ",
        contextual_substitute: Some("slightly unwell"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bcall it a day\b",
        canonical_phrase: "call it a day",
        ielts_meaning: "To stop working on something for the rest of the day",
        vietnamese_meaning: "kết thúc công việc hôm nay, nghỉ tay",
        contextual_substitute: Some("finish working for today"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bburn the midnight oil\b",
        canonical_phrase: "burn the midnight oil",
        ielts_meaning: "To study or work late into the night",
        vietnamese_meaning: "thức khuya làm việc/học tập chăm chỉ",
        contextual_substitute: Some("work late into the night"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bsee eye to eye\b",
        canonical_phrase: "see eye to eye",
        ielts_meaning: "To agree fully with someone",
        vietnamese_meaning: "đồng tình, đồng quan điểm",
        contextual_substitute: Some("agree completely"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bbite the bullet\b",
        canonical_phrase: "bite the bullet",
        ielts_meaning: "To face a difficult or unpleasant situation with courage",
        vietnamese_meaning: "ngậm đắng nuốt cay, can đảm chấp nhận khó khăn",
        contextual_substitute: Some("face the difficulty courageously"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bspill the beans\b",
        canonical_phrase: "spill the beans",
        ielts_meaning: "To disclose a secret, often prematurely or unintentionally",
        vietnamese_meaning: "tiết lộ bí mật",
        contextual_substitute: Some("reveal the secret"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bhit the nail on the head\b",
        canonical_phrase: "hit the nail on the head",
        ielts_meaning: "To state something with exact precision or accuracy",
        vietnamese_meaning: "nói trúng phóc, hoàn toàn chính xác",
        contextual_substitute: Some("be completely accurate"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bin a nutshell\b",
        canonical_phrase: "in a nutshell",
        ielts_meaning: "In summary; in very few words",
        vietnamese_meaning: "tóm lại, ngắn gọn là",
        contextual_substitute: Some("in summary"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\btake it with a grain of salt\b",
        canonical_phrase: "take it with a grain of salt",
        ielts_meaning: "To view information with skepticism and not accept it completely",
        vietnamese_meaning: "tiếp nhận có chọn lọc, hoài nghi một phần",
        contextual_substitute: Some("view it with skepticism"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bkill two birds with one stone\b",
        canonical_phrase: "kill two birds with one stone",
        ielts_meaning: "To accomplish two different tasks with a single action",
        vietnamese_meaning: "một mũi tên trúng hai đích",
        contextual_substitute: Some("achieve two goals with one action"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bcut corners\b",
        canonical_phrase: "cut corners",
        ielts_meaning: "To do something in the easiest, cheapest, or fastest way, often sacrificing quality",
        vietnamese_meaning: "làm việc cẩu thả/tiết kiệm chi phí bằng cách bỏ bớt quy trình",
        contextual_substitute: Some("take shortcuts"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bno pain no gain\b",
        canonical_phrase: "no pain no gain",
        ielts_meaning: "Suffering or effort is necessary to achieve success",
        vietnamese_meaning: "có công mài sắt có ngày nên kim, không gian nan sao có thành công",
        contextual_substitute: Some("effort is necessary for success"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bon cloud nine\b",
        canonical_phrase: "on cloud nine",
        ielts_meaning: "Extremely happy, joyful, or elated",
        vietnamese_meaning: "vui sướng tột cùng, trên chín tầng mây",
        contextual_substitute: Some("extremely happy"),
    },
    IdiomDefinition {
        pattern_regex: r"(?i)\bthrough thick and thin\b",
        canonical_phrase: "through thick and thin",
        ielts_meaning: "Under all conditions, no matter how challenging",
        vietnamese_meaning: "vượt qua mọi thăng trầm, gian khó",
        contextual_substitute: Some("through all difficulties"),
    },
];

fn get_compiled_regexes() -> &'static [(Regex, &'static str)] {
    static COMPILED: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    COMPILED.get_or_init(|| {
        SPOKEN_REPLACEMENTS
            .iter()
            .filter_map(|r| {
                Regex::new(r.pattern).ok().map(|re| (re, r.replacement))
            })
            .collect()
    })
}

fn get_idiom_regexes() -> &'static [(Regex, &'static IdiomDefinition)] {
    static IDIOMS: OnceLock<Vec<(Regex, &'static IdiomDefinition)>> = OnceLock::new();
    IDIOMS.get_or_init(|| {
        IELTS_IDIOMS
            .iter()
            .filter_map(|def| {
                Regex::new(def.pattern_regex).ok().map(|re| (re, def))
            })
            .collect()
    })
}

impl TranslationNormalizer {
    pub fn new() -> Self {
        Self
    }

    /// Normalizes spoken English reductions (e.g. "wanna" → "want to", "gonna" → "going to").
    pub fn normalize_spoken(&self, text: &str) -> String {
        let mut result = text.to_string();
        for (re, replacement) in get_compiled_regexes() {
            if re.is_match(&result) {
                result = re.replace_all(&result, *replacement).to_string();
            }
        }
        result
    }

    /// Detects IELTS idioms and phrasal verbs present in the text.
    pub fn detect_idioms(&self, text: &str) -> Vec<IdiomMatch> {
        let mut matches = Vec::new();
        for (re, def) in get_idiom_regexes() {
            if re.is_match(text) {
                matches.push(IdiomMatch {
                    phrase: def.canonical_phrase.to_string(),
                    ielts_meaning: def.ielts_meaning.to_string(),
                    vietnamese_meaning: def.vietnamese_meaning.to_string(),
                });
            }
        }
        matches
    }

    /// Adapts text by replacing idioms with their canonical semantic equivalents
    /// to prevent neural translation models from translating them into nonsensical literal phrases.
    pub fn adapt_for_translation(&self, text: &str) -> String {
        let mut result = self.normalize_spoken(text);
        for (re, def) in get_idiom_regexes() {
            if let Some(sub) = def.contextual_substitute {
                if re.is_match(&result) {
                    result = re.replace_all(&result, |caps: &regex::Captures| {
                        let matched = caps.get(0).map_or("", |m| m.as_str());
                        if matched.chars().next().map_or(false, |c| c.is_uppercase()) {
                            let mut chars = sub.chars();
                            match chars.next() {
                                None => String::new(),
                                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                            }
                        } else {
                            sub.to_string()
                        }
                    }).to_string();
                }
            }
        }
        result
    }
}
