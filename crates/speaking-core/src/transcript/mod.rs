//! Versioned transcript management, dual-view projection (Full Script & Timeline),
//! binary search time-lookup, seeking, and export formatting.
//! Owned by `@transcript-dev`.

pub mod export;
pub mod search;
pub mod seek;
pub mod segmentation;
pub mod timeline;
pub mod versioning;

#[cfg(test)]
mod tests;

pub use export::{
    export_to_json, export_to_srt, export_to_txt, export_to_vtt, export_transcript,
    format_srt_timestamp, format_vtt_timestamp,
};
pub use search::lookup_at_time;
pub use seek::resolve_seek_target;
pub use segmentation::{
    ends_with_terminal_punct, is_abbreviation, segment_sentences, SegmentationOptions,
};
pub use timeline::{generate_timeline, generate_timeline_with_options, TimelineOptions};

use crate::models::transcript::{FullScript, Timeline, Transcript};

/// Generates Full Script view (Mode 1) with sentence segmentation.
pub fn generate_full_script(transcript: &Transcript) -> FullScript {
    transcript.full_script()
}

/// Generates Full Script view (Mode 1) using custom segmentation options.
pub fn generate_full_script_with_options(
    transcript: &Transcript,
    options: &SegmentationOptions,
) -> FullScript {
    let sentences = segment_sentences(&transcript.words, options);
    let text = sentences
        .iter()
        .map(|s| s.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let total_duration_ms = transcript.words.last().map(|w| w.end_ms).unwrap_or(0);

    FullScript {
        text,
        sentences,
        word_count: transcript.words.len(),
        total_duration_ms,
    }
}

/// Generates Timeline view (Mode 2) with silence interval detection.
pub fn generate_timeline_view(transcript: &Transcript) -> Timeline {
    generate_timeline(transcript)
}
