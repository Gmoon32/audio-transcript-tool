use std::ffi::{c_int, c_void};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperError, WhisperSysContext, WhisperSysState,
};

use crate::alignment::{clean_word_text, is_special_token};
use crate::errors::TranscriptionError;
use crate::models::transcription::{
    ModelKind, RawSegment, RawToken, TranscriptionOptions, TranscriptionResult, TranscriptionTask,
};

/// 16 kHz sample rate expected by Whisper.
const WHISPER_SAMPLE_RATE: usize = 16_000;
/// Frame duration (10 ms) for PCM acoustic energy analysis.
const ENERGY_FRAME_MS: u64 = 10;
/// Samples per 10 ms frame at 16 kHz.
const ENERGY_FRAME_SAMPLES: usize = (WHISPER_SAMPLE_RATE * ENERGY_FRAME_MS as usize) / 1000;
/// Minimum audio buffer length fed to Whisper when DTW is enabled (1.0 s = 100 frames >> medfilt 7)
/// to avoid whisper.cpp's `WHISPER_ASSERT(filter_width < a->ne[2])` on very short clips.
const MIN_DTW_SAFE_SAMPLES: usize = WHISPER_SAMPLE_RATE;
/// Minimum continuous silence gap (ms) treated as a real speech pause for onset snapping.
const PAUSE_SILENCE_MS: u64 = 140;
/// Small acoustic pre-onset padding (ms) so plosives (/p/, /t/, /k/) are not clipped.
const ONSET_LEAD_PAD_MS: u64 = 20;
/// Small acoustic post-offset release padding (ms) for fading consonants.
const OFFSET_TAIL_PAD_MS: u64 = 30;
/// Soft cap on how long a single spoken word may span before being trimmed/anchored.
const MAX_SINGLE_WORD_MS: u64 = 1_400;
/// Target maximum chunk duration (ms) for parallel Whisper inference (safely inside 30s encoder window).
const MAX_CHUNK_MS: u64 = 28_500;
/// Minimum continuous dead silence (ms) eligible to skip between chunks.
const MIN_SKIPPABLE_SILENCE_MS: u64 = 1_800;
/// Acoustic lead padding (ms) before a speech island when slicing chunks.
const CHUNK_PRE_PAD_MS: u64 = 250;
/// Acoustic tail padding (ms) after a speech island when slicing chunks.
const CHUNK_POST_PAD_MS: u64 = 350;
/// Minimum natural pause duration (ms) preferred when splitting a >28.5s continuous speech span.
const MIN_NATURAL_PAUSE_MS: u64 = 180;
/// Minimum chunk length (ms) before accepting a split point when slicing long speech spans.
const PREFERRED_SPLIT_MIN_MS: u64 = 12_000;

/// 10 ms RMS acoustic energy envelope extracted directly from the real 16 kHz PCM waveform.
/// Used to snap word onsets/offsets to genuine speech boundaries and prevent leading/trailing
/// silence bleed across pauses (and to bypass upstream whisper.cpp's segment-relative VAD bug).
#[derive(Debug, Clone)]
pub(crate) struct SpeechEnergyEnvelope {
    #[cfg(test)]
    rms: Vec<f32>,
    active: Vec<bool>,
    #[cfg(test)]
    threshold: f32,
}

impl SpeechEnergyEnvelope {
    /// Builds a 10 ms RMS speech envelope from 16 kHz mono f32 PCM samples.
    /// Returns `None` if the audio is empty or effectively silent (e.g. synthetic zero buffers).
    pub(crate) fn from_pcm_16k(samples: &[f32]) -> Option<Self> {
        let n_frames = samples.len() / ENERGY_FRAME_SAMPLES;
        if n_frames == 0 {
            return None;
        }

        let mut rms = Vec::with_capacity(n_frames);
        let inv_samples = 1.0f32 / ENERGY_FRAME_SAMPLES as f32;
        for frame in samples.chunks_exact(ENERGY_FRAME_SAMPLES) {
            let sum_sq: f32 = frame.iter().map(|&s| s * s).sum();
            rms.push((sum_sq * inv_samples).sqrt());
        }

        // O(N) percentile selection avoids sorting all 160k+ frames in dev builds.
        let mut scratch = rms.clone();
        let idx_95 = (n_frames * 95 / 100).min(n_frames - 1);
        let (_, p95_ref, _) = scratch.select_nth_unstable_by(idx_95, |a, b| a.total_cmp(b));
        let p95 = *p95_ref;

        // Silent or synthetic zero audio: disable acoustic trimming.
        if p95 < 0.005 {
            return None;
        }

        let idx_15 = (n_frames * 15 / 100).min(idx_95);
        let (_, p15_ref, _) =
            scratch[..=idx_95].select_nth_unstable_by(idx_15, |a, b| a.total_cmp(b));
        let p15 = *p15_ref;

        let threshold = (p15 * 2.5).max(p95 * 0.06).clamp(0.006, 0.04);
        let raw_active: Vec<bool> = rms.iter().map(|&r| r >= threshold).collect();

        // Remove isolated 10 ms single-frame glitches, then bridge <= 30 ms consonant closures.
        let mut active = raw_active.clone();
        for i in 1..n_frames.saturating_sub(1) {
            if active[i] && !raw_active[i - 1] && !raw_active[i + 1] {
                active[i] = false;
            }
        }
        let mut i = 0;
        while i < n_frames {
            if !active[i] {
                let mut j = i;
                while j < n_frames && !active[j] {
                    j += 1;
                }
                if i > 0 && j < n_frames && (j - i) <= 3 {
                    for slot in &mut active[i..j] {
                        *slot = true;
                    }
                }
                i = j;
            } else {
                i += 1;
            }
        }

        Some(Self {
            #[cfg(test)]
            rms,
            active,
            #[cfg(test)]
            threshold,
        })
    }

    /// Creates a chunk-local slice of the precomputed envelope so each parallel chunk
    /// reuses the full-recording adaptive energy threshold.
    pub(crate) fn slice_ms(&self, start_ms: u64, end_ms: u64) -> Option<Self> {
        if self.active.is_empty() || end_ms <= start_ms {
            return None;
        }
        let f0 = ((start_ms / ENERGY_FRAME_MS) as usize).min(self.active.len());
        let f1 = (((end_ms + ENERGY_FRAME_MS - 1) / ENERGY_FRAME_MS) as usize)
            .min(self.active.len())
            .max(f0);
        if f0 >= f1 {
            return None;
        }
        Some(Self {
            #[cfg(test)]
            rms: self.rms[f0..f1].to_vec(),
            active: self.active[f0..f1].to_vec(),
            #[cfg(test)]
            threshold: self.threshold,
        })
    }

    #[inline]
    fn ms_to_frame(&self, ms: u64) -> usize {
        ((ms / ENERGY_FRAME_MS) as usize).min(self.active.len().saturating_sub(1))
    }

    #[inline]
    fn frame_to_ms(frame: usize) -> u64 {
        frame as u64 * ENERGY_FRAME_MS
    }

    #[cfg(test)]
    #[inline]
    pub(crate) fn threshold(&self) -> f32 {
        self.threshold
    }

    /// Returns true if any active speech frame exists within `[start_ms, end_ms)`.
    pub(crate) fn has_speech_in(&self, start_ms: u64, end_ms: u64) -> bool {
        if self.active.is_empty() || end_ms <= start_ms {
            return false;
        }
        let f0 = self.ms_to_frame(start_ms);
        let f1 = ((end_ms + ENERGY_FRAME_MS - 1) / ENERGY_FRAME_MS)
            .min(self.active.len() as u64) as usize;
        if f0 >= f1 {
            return self.active[f0];
        }
        self.active[f0..f1].iter().any(|&a| a)
    }

    /// Returns the peak RMS inside `[start_ms, end_ms)`.
    #[cfg(test)]
    pub(crate) fn max_rms_in(&self, start_ms: u64, end_ms: u64) -> f32 {
        if self.rms.is_empty() || end_ms <= start_ms {
            return 0.0;
        }
        let f0 = self.ms_to_frame(start_ms);
        let f1 = ((end_ms + ENERGY_FRAME_MS - 1) / ENERGY_FRAME_MS)
            .min(self.rms.len() as u64) as usize;
        if f0 >= f1 {
            return self.rms[f0];
        }
        self.rms[f0..f1]
            .iter()
            .copied()
            .fold(0.0f32, f32::max)
    }

    /// Given a search window `[window_start_ms, anchor_end_ms]` that ends at/near a word's
    /// acoustic end, finds the start of the speech island reaching `anchor_end_ms` (skipping
    /// leading pauses `>= PAUSE_SILENCE_MS`). Returns `Some(onset_ms)` if speech is found.
    pub(crate) fn find_speech_onset_before(
        &self,
        window_start_ms: u64,
        anchor_end_ms: u64,
    ) -> Option<u64> {
        if self.active.is_empty() || anchor_end_ms <= window_start_ms {
            return None;
        }
        let f_start = self.ms_to_frame(window_start_ms);
        let f_end = self.ms_to_frame(anchor_end_ms);
        if f_start >= f_end {
            return None;
        }

        // Locate the last active frame <= f_end within the window.
        let mut last_active = None;
        for f in (f_start..=f_end).rev() {
            if self.active[f] {
                last_active = Some(f);
                break;
            }
        }
        let mut cur = last_active?;

        // Walk backwards across active speech, stopping as soon as we hit a genuine silence
        // run of >= PAUSE_SILENCE_MS frames.
        let pause_frames = (PAUSE_SILENCE_MS / ENERGY_FRAME_MS) as usize;
        let mut onset_frame = cur;
        let mut silent_run = 0usize;
        while cur > f_start {
            cur -= 1;
            if self.active[cur] {
                onset_frame = cur;
                silent_run = 0;
            } else {
                silent_run += 1;
                if silent_run >= pause_frames {
                    break;
                }
            }
        }

        let onset_ms = Self::frame_to_ms(onset_frame)
            .saturating_sub(ONSET_LEAD_PAD_MS)
            .max(window_start_ms);
        Some(onset_ms)
    }

    /// Trims leading silence from `[start_ms, end_ms]` if speech actually begins later inside it.
    pub(crate) fn trim_leading_silence(&self, start_ms: u64, end_ms: u64, min_dur_ms: u64) -> u64 {
        if self.active.is_empty() || end_ms <= start_ms + min_dur_ms {
            return start_ms;
        }
        let f0 = self.ms_to_frame(start_ms);
        let f1 = self.ms_to_frame(end_ms);
        if self.active[f0] {
            return start_ms;
        }
        for f in f0..=f1 {
            if self.active[f] {
                let onset = Self::frame_to_ms(f)
                    .saturating_sub(ONSET_LEAD_PAD_MS)
                    .max(start_ms);
                return onset.min(end_ms.saturating_sub(min_dur_ms));
            }
        }
        start_ms
    }

    /// Trims trailing silence from `[start_ms, end_ms]` if speech ends earlier inside it.
    pub(crate) fn trim_trailing_silence(&self, start_ms: u64, end_ms: u64, min_dur_ms: u64) -> u64 {
        if self.active.is_empty() || end_ms <= start_ms + min_dur_ms {
            return end_ms;
        }
        let f0 = self.ms_to_frame(start_ms);
        let f1 = self.ms_to_frame(end_ms);
        if self.active[f1] {
            return end_ms;
        }
        for f in (f0..=f1).rev() {
            if self.active[f] {
                let offset = (Self::frame_to_ms(f + 1) + OFFSET_TAIL_PAD_MS).min(end_ms);
                return offset.max(start_ms + min_dur_ms);
            }
        }
        end_ms
    }
}

/// Raw Whisper token record extracted from C++ state before DTW/PCM refinement.
#[derive(Debug, Clone)]
pub(crate) struct ExtractedToken {
    pub id: u32,
    pub text: String,
    pub is_special: bool,
    pub raw_t0_ms: u64,
    pub raw_t1_ms: u64,
    pub dtw_ms: Option<u64>,
    pub probability: f32,
}

/// Raw Whisper segment container before DTW/PCM timestamp refinement.
#[derive(Debug, Clone)]
pub(crate) struct ExtractedSegment {
    pub id: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub no_speech_prob: f32,
    pub tokens: Vec<ExtractedToken>,
}

/// Refines extracted Whisper segments using DTW cross-attention timestamps (`t_dtw`)
/// combined with the real 10 ms PCM energy envelope.
///
/// Key properties:
/// 1. In `whisper.cpp`, `tok[k].t_dtw` is the cross-attention transition timestamp where
///    token `k` ends (matching OpenAI `whisper/timing.py`'s `jump_times[k+1]`).
///    Therefore each spoken token `k` spans `[prev_dtw, tok[k].t_dtw]` in continuous speech.
/// 2. Across pauses or at segment starts, `prev_dtw` can precede the true speech onset by
///    hundreds/thousands of ms; the real PCM energy envelope snaps the onset forward to
///    actual voice activity and pulls trailing silence back to actual speech offset.
/// 3. Pure punctuation tokens never stretch spoken word boundaries into silence.
/// 4. If DTW is unavailable (all `dtw_ms == None`), falls back to real PCM speech-bounded
///    proportional timing (avoiding upstream `whisper.cpp`'s buggy `t - segment.t0` VAD).
pub(crate) fn refine_segments_with_dtw_and_energy(
    extracted: Vec<ExtractedSegment>,
    energy: Option<&SpeechEnergyEnvelope>,
    audio_duration_ms: u64,
) -> Vec<RawSegment> {
    // Flatten indices of all spoken (non-special, non-punctuation-only) tokens across segments
    // that carry DTW anchors, so cross-segment continuity is preserved.
    #[derive(Clone, Copy)]
    struct SpokenRef {
        seg_idx: usize,
        tok_idx: usize,
        dtw_ms: Option<u64>,
        weight: u64,
        is_word_start: bool,
    }

    let mut spoken_refs: Vec<SpokenRef> = Vec::new();
    let mut dtw_count = 0usize;

    for (seg_idx, seg) in extracted.iter().enumerate() {
        let mut saw_word_in_seg = false;
        for (tok_idx, tok) in seg.tokens.iter().enumerate() {
            if tok.is_special || is_special_token(&tok.text) {
                continue;
            }
            let clean = clean_word_text(&tok.text);
            if clean.is_empty() {
                continue;
            }
            let starts_new_word = !saw_word_in_seg
                || tok.text.starts_with(' ')
                || tok.text.starts_with('\u{0120}')
                || tok.text.starts_with('\t')
                || tok.text.starts_with('\n');
            saw_word_in_seg = true;

            let clamped_dtw = tok.dtw_ms.map(|ms| {
                if audio_duration_ms > 0 {
                    ms.min(audio_duration_ms)
                } else {
                    ms
                }
            });
            if clamped_dtw.is_some() {
                dtw_count += 1;
            }

            spoken_refs.push(SpokenRef {
                seg_idx,
                tok_idx,
                dtw_ms: clamped_dtw,
                weight: clean.chars().count().max(1) as u64,
                is_word_start: starts_new_word,
            });
        }
    }

    let use_dtw = !spoken_refs.is_empty() && dtw_count * 2 >= spoken_refs.len();

    // Prepare output token vectors initialized with raw values.
    let mut out_segments: Vec<RawSegment> = extracted
        .iter()
        .map(|seg| RawSegment {
            id: seg.id,
            seek: 0,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            text: seg.text.clone(),
            tokens: seg
                .tokens
                .iter()
                .map(|t| RawToken {
                    id: t.id,
                    text: t.text.clone(),
                    start_ms: t.raw_t0_ms,
                    end_ms: t.raw_t1_ms,
                    probability: t.probability,
                })
                .collect(),
            avg_logprob: 0.0,
            no_speech_prob: seg.no_speech_prob,
        })
        .collect();

    if use_dtw {
        // Fill any rare missing `dtw_ms` entries (e.g. a trailing token without a DTW jump)
        // by interpolating between neighboring DTW anchors or the segment end.
        let m = spoken_refs.len();
        let mut end_anchors: Vec<u64> = vec![0; m];
        let mut last_known = 0u64;

        for idx in 0..m {
            if let Some(dtw) = spoken_refs[idx].dtw_ms {
                let mono = dtw.max(last_known);
                end_anchors[idx] = mono;
                last_known = mono;
            } else {
                // Find next known anchor in same segment or use segment end.
                let seg_idx = spoken_refs[idx].seg_idx;
                let next_known = (idx + 1..m)
                    .find(|&k| spoken_refs[k].seg_idx == seg_idx && spoken_refs[k].dtw_ms.is_some())
                    .and_then(|k| spoken_refs[k].dtw_ms);
                let fallback_end = next_known
                    .unwrap_or_else(|| extracted[seg_idx].end_ms)
                    .max(last_known);
                end_anchors[idx] = fallback_end;
                last_known = fallback_end;
            }
        }

        // Convert DTW end-anchors into (start_ms, end_ms) for each spoken token,
        // grouping consecutive tokens that share an identical 20ms DTW frame and
        // snapping pause-adjacent word boundaries against real PCM speech energy.
        let mut token_starts = vec![0u64; m];
        let mut token_ends = end_anchors.clone();

        // First pass: assign raw [start, end] from previous anchor -> current anchor.
        let mut idx = 0;
        while idx < m {
            let mut anchor_end = end_anchors[idx];
            // Collect any run of tokens sharing the exact same DTW end anchor.
            let mut run_end = idx;
            while run_end + 1 < m && end_anchors[run_end + 1] == anchor_end {
                run_end += 1;
            }

            let prev_end = if idx > 0 {
                token_ends[idx - 1]
            } else {
                0
            };

            let seg_idx = spoken_refs[idx].seg_idx;
            let seg_start = extracted[seg_idx].start_ms;
            let is_new_seg = idx == 0 || spoken_refs[idx - 1].seg_idx != seg_idx;

            // Compute start of this run. When real PCM energy is available, avoid trusting
            // Whisper's 1-second quantized `seg_start` as a floor (speech often starts before
            // or after the quantized boundary); snap directly against real speech activity.
            let mut run_start = if energy.is_some() {
                prev_end
            } else if is_new_seg {
                prev_end.max(seg_start.min(anchor_end))
            } else {
                prev_end
            };

            // If we have real PCM energy:
            // 1) Pull `anchor_end` back out of trailing silence FIRST (crucial when DTW overshoots
            //    seconds into a long IELTS reading pause, e.g. "...page 2." + 21s silence).
            // 2) Then snap `run_start` forward across any leading silence to true speech onset.
            if let Some(env) = energy {
                let run_count = (run_end - idx + 1) as u64;
                let min_run_dur = (run_count * 40).min(anchor_end.saturating_sub(prev_end));

                if anchor_end > prev_end + min_run_dur {
                    anchor_end = env.trim_trailing_silence(prev_end, anchor_end, min_run_dur);
                }

                if anchor_end > prev_end + 40 {
                    // Check if the window [run_start, anchor_end] begins in silence or spans a pause.
                    let run_span = anchor_end.saturating_sub(run_start);
                    let max_expected_run =
                        (run_count * 450).min(MAX_SINGLE_WORD_MS * run_count);

                    if is_new_seg
                        || run_span > max_expected_run
                        || !env.has_speech_in(run_start, (run_start + 40).min(anchor_end))
                    {
                        if let Some(onset) = env.find_speech_onset_before(prev_end, anchor_end) {
                            let snapped = onset.max(prev_end);
                            if snapped < anchor_end {
                                run_start = snapped;
                            }
                        }
                    } else if spoken_refs[idx].is_word_start {
                        let trimmed = env.trim_leading_silence(run_start, anchor_end, 40);
                        run_start = trimmed.max(prev_end);
                    }
                }
            }

            // Cap pathological single-token spans (e.g. DTW absorbing a long preceding silence
            // when PCM energy was noisy/inconclusive) so a word never stretches for 5-10 seconds.
            let run_count = (run_end - idx + 1) as u64;
            let hard_max_span = run_count * MAX_SINGLE_WORD_MS;
            if anchor_end.saturating_sub(run_start) > hard_max_span {
                run_start = anchor_end.saturating_sub(hard_max_span).max(prev_end);
            }

            // Distribute [run_start, anchor_end] proportionally across tokens in the run.
            if run_end == idx {
                token_starts[idx] = run_start.min(anchor_end);
                token_ends[idx] = anchor_end;
            } else {
                let total_weight: u64 = spoken_refs[idx..=run_end].iter().map(|r| r.weight).sum();
                let span = anchor_end.saturating_sub(run_start);
                let mut cur = run_start;
                for k in idx..=run_end {
                    token_starts[k] = cur;
                    if k == run_end {
                        token_ends[k] = anchor_end;
                    } else {
                        let dur = (spoken_refs[k].weight * span) / total_weight.max(1);
                        token_ends[k] = cur + dur;
                    }
                    cur = token_ends[k];
                }
            }

            idx = run_end + 1;
        }

        // Second pass: trim trailing silence on tokens right before a pause or segment end,
        // and verify DTW didn't miss speech continuing slightly past the last word of a phrase.
        if let Some(env) = energy {
            for k in 0..m {
                let is_before_pause = if k + 1 < m {
                    spoken_refs[k + 1].seg_idx != spoken_refs[k].seg_idx
                        || token_starts[k + 1].saturating_sub(token_ends[k]) >= 80
                } else {
                    true
                };

                if is_before_pause && token_ends[k] > token_starts[k] + 60 {
                    token_ends[k] = env.trim_trailing_silence(token_starts[k], token_ends[k], 50);
                }

                // Also trim leading silence on word starts if still sitting in silence.
                if spoken_refs[k].is_word_start && token_ends[k] > token_starts[k] + 60 {
                    let prev_bound = if k > 0 { token_ends[k - 1] } else { 0 };
                    let trimmed = env.trim_leading_silence(token_starts[k], token_ends[k], 40);
                    token_starts[k] = trimmed.max(prev_bound);
                }
            }
        }

        // Write refined timestamps back into `out_segments`, and set punctuation/special tokens
        // to zero-width anchor points so they never stretch spoken words.
        for k in 0..m {
            let sr = spoken_refs[k];
            let tok = &mut out_segments[sr.seg_idx].tokens[sr.tok_idx];
            tok.start_ms = token_starts[k];
            tok.end_ms = token_ends[k].max(token_starts[k]);
        }

        for (seg_idx, seg) in out_segments.iter_mut().enumerate() {
            let mut last_spoken_end = seg.start_ms;
            let mut first_spoken_start: Option<u64> = None;
            let mut last_spoken_end_seen: Option<u64> = None;

            for (tok_idx, tok) in seg.tokens.iter_mut().enumerate() {
                let raw_info = &extracted[seg_idx].tokens[tok_idx];
                if raw_info.is_special || is_special_token(&tok.text) || clean_word_text(&tok.text).is_empty() {
                    tok.start_ms = last_spoken_end;
                    tok.end_ms = last_spoken_end;
                } else {
                    if first_spoken_start.is_none() {
                        first_spoken_start = Some(tok.start_ms);
                    }
                    last_spoken_end = tok.end_ms;
                    last_spoken_end_seen = Some(tok.end_ms);
                }
            }

            if let (Some(s0), Some(s1)) = (first_spoken_start, last_spoken_end_seen) {
                seg.start_ms = s0;
                seg.end_ms = s1.max(s0);
            }
        }
    } else if let Some(env) = energy {
        // Non-DTW fallback: whisper.cpp's `t0`/`t1` VAD is buggy after segment 0 (`t - segment.t0`).
        // Trim each segment to its true PCM speech bounds and redistribute spoken tokens cleanly.
        for (seg_idx, seg) in out_segments.iter_mut().enumerate() {
            let spoken_indices: Vec<(usize, u64)> = seg
                .tokens
                .iter()
                .enumerate()
                .filter_map(|(ti, tok)| {
                    let raw = &extracted[seg_idx].tokens[ti];
                    if raw.is_special || is_special_token(&tok.text) {
                        return None;
                    }
                    let clean = clean_word_text(&tok.text);
                    if clean.is_empty() {
                        None
                    } else {
                        Some((ti, clean.chars().count().max(1) as u64))
                    }
                })
                .collect();

            if spoken_indices.is_empty() {
                continue;
            }

            let mut seg_s = seg.start_ms;
            let mut seg_e = seg.end_ms;
            if audio_duration_ms > 0 {
                seg_s = seg_s.min(audio_duration_ms);
                seg_e = seg_e.min(audio_duration_ms).max(seg_s);
            }

            let speech_start = env.trim_leading_silence(seg_s, seg_e, 40);
            let speech_end = env.trim_trailing_silence(speech_start, seg_e, 40);
            let span = speech_end.saturating_sub(speech_start);
            let total_weight: u64 = spoken_indices.iter().map(|&(_, w)| w).sum();

            let mut cur = speech_start;
            for (pos, &(ti, weight)) in spoken_indices.iter().enumerate() {
                let end = if pos == spoken_indices.len() - 1 {
                    speech_end
                } else {
                    cur + (weight * span) / total_weight.max(1)
                };
                seg.tokens[ti].start_ms = cur;
                seg.tokens[ti].end_ms = end.max(cur);
                cur = seg.tokens[ti].end_ms;
            }

            // Pin punctuation/special tokens so they never stretch word boundaries.
            let mut last_end = speech_start;
            for (ti, tok) in seg.tokens.iter_mut().enumerate() {
                let raw = &extracted[seg_idx].tokens[ti];
                if raw.is_special || is_special_token(&tok.text) || clean_word_text(&tok.text).is_empty() {
                    tok.start_ms = last_end;
                    tok.end_ms = last_end;
                } else {
                    last_end = tok.end_ms;
                }
            }

            seg.start_ms = speech_start;
            seg.end_ms = speech_end.max(speech_start);
        }
    }

    out_segments
}

/// Core trait representing an audio speech-to-text engine.
/// Implementations must be thread-safe (`Send + Sync`).
pub trait TranscriptionEngine: Send + Sync {
    /// Transcribes 16kHz mono f32 PCM samples into structured text, segments, and token timestamps.
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError>;

    /// Transcribes 16kHz mono f32 PCM samples with cooperative cancellation.
    fn transcribe_with_cancel(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
        cancel_flag: Option<Arc<AtomicBool>>,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        if cancel_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            return Err(TranscriptionError::Cancelled);
        }
        self.transcribe(audio_samples, options)
    }

    /// Transcribes 16kHz mono f32 PCM samples with cooperative cancellation and streaming progress (`0.0..=1.0`).
    fn transcribe_with_progress(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress_cb: Option<Arc<dyn Fn(f32) + Send + Sync>>,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        let result = self.transcribe_with_cancel(audio_samples, options, cancel_flag.clone())?;
        if cancel_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            return Err(TranscriptionError::Cancelled);
        }
        if let Some(cb) = progress_cb {
            cb(1.0);
        }
        Ok(result)
    }
}

/// Planned speech-bearing audio slice in 16 kHz sample coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AudioChunk {
    pub index: usize,
    pub start_sample: usize,
    pub end_sample: usize,
}

/// Computes `(worker_count, threads_per_worker)` tuned to physical/logical CPU cores and
/// model memory footprint so parallel Whisper workers stay fast and safe on 4GB+ laptops.
pub(crate) fn compute_worker_layout(
    num_chunks: usize,
    model_kind: &ModelKind,
    logical_cpus: usize,
) -> (usize, i32) {
    compute_worker_layout_for_platform(
        num_chunks,
        model_kind,
        logical_cpus,
        cfg!(target_os = "macos"),
    )
}

/// Platform-parameterised worker layout. On macOS, Whisper workers are capped at 2 because
/// unified memory and Metal/Accelerate contention make additional parallel contexts slower
/// and risk memory pressure; other platforms keep the existing CPU/RAM based scaling.
pub(crate) fn compute_worker_layout_for_platform(
    num_chunks: usize,
    model_kind: &ModelKind,
    logical_cpus: usize,
    is_macos: bool,
) -> (usize, i32) {
    let (workers, threads_per_worker) =
        compute_worker_layout_default(num_chunks, model_kind, logical_cpus);
    if !is_macos || workers <= 2 {
        return (workers, threads_per_worker);
    }
    const MACOS_MAX_WORKERS: usize = 2;
    let cpus = logical_cpus.max(1);
    let threads = (cpus / MACOS_MAX_WORKERS).clamp(1, 4) as i32;
    (MACOS_MAX_WORKERS, threads)
}

fn compute_worker_layout_default(
    num_chunks: usize,
    model_kind: &ModelKind,
    logical_cpus: usize,
) -> (usize, i32) {
    let cpus = logical_cpus.max(1);
    if num_chunks <= 1 {
        // Remove the legacy .min(4) cap on multi-core CPUs while avoiding GGML thread thrashing.
        return (1, cpus.min(8) as i32);
    }

    let model_worker_cap = match model_kind {
        ModelKind::TinyEn => {
            if cpus >= 24 {
                12
            } else if cpus >= 12 {
                6
            } else {
                4
            }
        }
        ModelKind::BaseEn => {
            if cpus >= 24 {
                8
            } else if cpus >= 12 {
                4
            } else {
                3
            }
        }
        ModelKind::SmallEn => {
            if cpus >= 16 {
                4
            } else {
                2
            }
        }
        ModelKind::MediumEn | ModelKind::Custom(_) => {
            if cpus >= 16 {
                2
            } else {
                1
            }
        }
    };

    let cpu_worker_cap = (cpus / 2).max(1);
    let workers = num_chunks.min(model_worker_cap).min(cpu_worker_cap).max(1);
    // Cap threads_per_worker at 2 when running multiple workers to avoid GGML barrier spin overhead.
    let max_threads_per_worker = if workers >= 2 { 2 } else { 8 };
    let threads_per_worker = (cpus / workers).clamp(1, max_threads_per_worker) as i32;
    (workers, threads_per_worker)
}

/// Finds the best split frame inside `[min_split_frame, max_split_frame]` within `active`,
/// preferring longer natural pauses (`>= MIN_NATURAL_PAUSE_MS`) in the later part of the window,
/// and falling back to the lowest-RMS 100 ms valley if speech is completely unbroken.
fn find_best_split_frame(
    samples: &[f32],
    active: &[bool],
    cursor_frame: usize,
    span_end_frame: usize,
) -> usize {
    let max_frames = (MAX_CHUNK_MS / ENERGY_FRAME_MS) as usize;
    let min_frames = (PREFERRED_SPLIT_MIN_MS / ENERGY_FRAME_MS) as usize;
    let min_pause_frames = (MIN_NATURAL_PAUSE_MS / ENERGY_FRAME_MS) as usize;

    let win_end = (cursor_frame + max_frames).min(span_end_frame);
    let win_start = (cursor_frame + min_frames).min(win_end.saturating_sub(1));
    let late_start = (cursor_frame + (max_frames * 55) / 100)
        .max(win_start)
        .min(win_end.saturating_sub(1));

    let find_longest_gap = |lo: usize, hi: usize, min_len: usize| -> Option<(usize, usize)> {
        let mut best: Option<(usize, usize)> = None;
        let mut f = lo;
        while f < hi {
            if !active[f] {
                let g_start = f;
                while f < hi && !active[f] {
                    f += 1;
                }
                let len = f - g_start;
                if len >= min_len {
                    let replace = match best {
                        None => true,
                        Some((bs, be)) => len > (be - bs) || (len == (be - bs) && g_start > bs),
                    };
                    if replace {
                        best = Some((g_start, f));
                    }
                }
            } else {
                f += 1;
            }
        }
        best
    };

    if let Some((gs, ge)) = find_longest_gap(late_start, win_end, min_pause_frames)
        .or_else(|| find_longest_gap(win_start, win_end, min_pause_frames))
        .or_else(|| find_longest_gap(win_start, win_end, 4))
        .or_else(|| find_longest_gap(win_start, win_end, 1))
    {
        return (gs + ge) / 2;
    }

    // Fallback for unbroken 28.5s speech with zero inactive frames: pick minimum-energy 100ms valley.
    let valley_start = (cursor_frame + (max_frames * 70) / 100)
        .max(win_start)
        .min(win_end.saturating_sub(10));
    let mut best_frame = win_end;
    let mut best_energy = f32::INFINITY;
    for f in (valley_start..win_end.saturating_sub(10)).step_by(5) {
        let s0 = f * ENERGY_FRAME_SAMPLES;
        let s1 = ((f + 10) * ENERGY_FRAME_SAMPLES).min(samples.len());
        if s1 > s0 {
            let sum_sq: f32 = samples[s0..s1].iter().map(|&x| x * x).sum();
            if sum_sq < best_energy {
                best_energy = sum_sq;
                best_frame = f + 5;
            }
        }
    }
    best_frame.max(cursor_frame + 1)
}

/// Plans silence-aware, non-overlapping `<= 28.5s` audio chunks from 16 kHz PCM samples.
/// Long silence gaps (`>= 1.8s`) are skipped while preserving safe acoustic lead/tail padding;
/// long continuous speech spans are split at natural pauses.
pub(crate) fn plan_audio_chunks(
    samples: &[f32],
    energy: Option<&SpeechEnergyEnvelope>,
) -> Vec<AudioChunk> {
    if samples.is_empty() {
        return Vec::new();
    }

    let max_chunk_samples = ((MAX_CHUNK_MS as usize) * WHISPER_SAMPLE_RATE) / 1000;
    let Some(env) = energy else {
        // Synthetic zero buffer or ultra-quiet (< -46 dBFS) audio: keep <=30s intact,
        // or split uniformly so no ultra-quiet speech is silently discarded.
        if samples.len() <= WHISPER_SAMPLE_RATE * 30 {
            return vec![AudioChunk {
                index: 0,
                start_sample: 0,
                end_sample: samples.len(),
            }];
        }
        return samples
            .chunks(max_chunk_samples)
            .enumerate()
            .map(|(index, slice)| {
                let start_sample = index * max_chunk_samples;
                AudioChunk {
                    index,
                    start_sample,
                    end_sample: start_sample + slice.len(),
                }
            })
            .collect();
    };

    let n_frames = env.active.len();
    if n_frames == 0 {
        return Vec::new();
    }

    // 1. Collect raw speech islands, bridging silence shorter than MIN_SKIPPABLE_SILENCE_MS.
    let min_skip_frames = (MIN_SKIPPABLE_SILENCE_MS / ENERGY_FRAME_MS) as usize;
    let mut islands: Vec<(usize, usize)> = Vec::new();
    let mut f = 0usize;
    while f < n_frames {
        if env.active[f] {
            let start = f;
            let mut end = f + 1;
            let mut cursor = end;
            while cursor < n_frames {
                if env.active[cursor] {
                    end = cursor + 1;
                    cursor += 1;
                } else {
                    let gap_start = cursor;
                    while cursor < n_frames && !env.active[cursor] {
                        cursor += 1;
                    }
                    if cursor < n_frames && (cursor - gap_start) < min_skip_frames {
                        end = cursor + 1;
                        cursor += 1;
                    } else {
                        break;
                    }
                }
            }
            islands.push((start, end));
            f = cursor;
        } else {
            f += 1;
        }
    }

    if islands.is_empty() {
        return Vec::new();
    }

    // 2. Apply safe acoustic padding and merge any overlapping spans.
    let pre_pad_frames = (CHUNK_PRE_PAD_MS / ENERGY_FRAME_MS) as usize;
    let post_pad_frames = (CHUNK_POST_PAD_MS / ENERGY_FRAME_MS) as usize;
    let mut padded_spans: Vec<(usize, usize)> = Vec::with_capacity(islands.len());
    for (s, e) in islands {
        let ps = s.saturating_sub(pre_pad_frames);
        let pe = (e + post_pad_frames).min(n_frames);
        if let Some(last) = padded_spans.last_mut() {
            if ps <= last.1 {
                last.1 = last.1.max(pe);
                continue;
            }
        }
        padded_spans.push((ps, pe));
    }

    // 3. Split spans longer than MAX_CHUNK_MS at natural internal pauses.
    let max_chunk_frames = (MAX_CHUNK_MS / ENERGY_FRAME_MS) as usize;
    let mut chunk_frames: Vec<(usize, usize)> = Vec::with_capacity(padded_spans.len());
    for (span_start, span_end) in padded_spans {
        let mut cursor = span_start;
        while span_end - cursor > max_chunk_frames {
            let split = find_best_split_frame(samples, &env.active, cursor, span_end);
            let split = split.max(cursor + 1).min(span_end);
            chunk_frames.push((cursor, split));
            cursor = split;
        }
        if cursor < span_end {
            chunk_frames.push((cursor, span_end));
        }
    }

    // 4. Convert frame coordinates to 16 kHz sample slices.
    chunk_frames
        .into_iter()
        .enumerate()
        .filter_map(|(index, (fs, fe))| {
            let start_sample = (fs * ENERGY_FRAME_SAMPLES).min(samples.len());
            let end_sample = if fe >= n_frames {
                samples.len()
            } else {
                (fe * ENERGY_FRAME_SAMPLES).min(samples.len())
            };
            (end_sample > start_sample).then_some(AudioChunk {
                index,
                start_sample,
                end_sample,
            })
        })
        .collect()
}

/// Shifts chunk-local segments and tokens into global recording milliseconds, preserving
/// monotonic ordering across skipped silence gaps and renumbering segment IDs sequentially.
pub(crate) fn merge_chunk_segments(
    mut chunk_results: Vec<(u64, Vec<RawSegment>)>,
) -> Vec<RawSegment> {
    chunk_results.sort_by_key(|(offset_ms, _)| *offset_ms);
    let mut merged = Vec::new();
    let mut next_seg_id = 0u32;
    let mut min_time_ms = 0u64;

    for (offset_ms, segments) in chunk_results {
        for mut seg in segments {
            seg.id = next_seg_id;
            next_seg_id += 1;
            seg.start_ms = seg.start_ms.saturating_add(offset_ms).max(min_time_ms);
            seg.end_ms = seg.end_ms.saturating_add(offset_ms).max(seg.start_ms);

            for tok in &mut seg.tokens {
                tok.start_ms = tok.start_ms.saturating_add(offset_ms).max(min_time_ms);
                tok.end_ms = tok.end_ms.saturating_add(offset_ms).max(tok.start_ms);
                min_time_ms = tok.end_ms;
            }
            min_time_ms = min_time_ms.max(seg.end_ms);
            merged.push(seg);
        }
    }

    merged
}

struct ProgressTracker {
    chunk_weights: Vec<f32>,
    chunk_progress_bits: Vec<AtomicU32>,
    max_reported_bits: AtomicU32,
    callback: Option<Arc<dyn Fn(f32) + Send + Sync>>,
}

impl ProgressTracker {
    fn new(chunks: &[AudioChunk], callback: Option<Arc<dyn Fn(f32) + Send + Sync>>) -> Self {
        let total_samples: f64 = chunks
            .iter()
            .map(|c| (c.end_sample - c.start_sample) as f64)
            .sum::<f64>()
            .max(1.0);
        let chunk_weights = chunks
            .iter()
            .map(|c| ((c.end_sample - c.start_sample) as f64 / total_samples) as f32)
            .collect();
        let chunk_progress_bits = (0..chunks.len()).map(|_| AtomicU32::new(0.0f32.to_bits())).collect();
        Self {
            chunk_weights,
            chunk_progress_bits,
            max_reported_bits: AtomicU32::new(0.0f32.to_bits()),
            callback,
        }
    }

    fn update_chunk(&self, chunk_idx: usize, chunk_frac: f32) {
        let Some(ref cb) = self.callback else {
            return;
        };
        if chunk_idx >= self.chunk_progress_bits.len() {
            return;
        }
        let clamped = chunk_frac.clamp(0.0, 1.0);
        self.chunk_progress_bits[chunk_idx].store(clamped.to_bits(), Ordering::Relaxed);

        let total: f32 = self
            .chunk_weights
            .iter()
            .zip(self.chunk_progress_bits.iter())
            .map(|(&w, p)| w * f32::from_bits(p.load(Ordering::Relaxed)))
            .sum::<f32>()
            .clamp(0.0, 1.0);

        // Atomically advance monotonic watermark so parallel workers never emit backwards progress.
        let mut prev_bits = self.max_reported_bits.load(Ordering::Relaxed);
        loop {
            let prev = f32::from_bits(prev_bits);
            if total <= prev + 0.002 && total < 1.0 {
                return;
            }
            if total < prev {
                return;
            }
            match self.max_reported_bits.compare_exchange_weak(
                prev_bits,
                total.to_bits(),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    cb(total);
                    return;
                }
                Err(actual) => prev_bits = actual,
            }
        }
    }
}

struct WhisperProgressContext<'a> {
    chunk_idx: usize,
    tracker: &'a ProgressTracker,
}

unsafe extern "C" fn whisper_progress_trampoline(
    _ctx: *mut WhisperSysContext,
    _state: *mut WhisperSysState,
    progress: c_int,
    user_data: *mut c_void,
) {
    if user_data.is_null() {
        return;
    }
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let ctx = &*(user_data as *const WhisperProgressContext<'_>);
        // Cap in-flight Whisper progress at 0.98 so post-inference extraction hits 1.0 cleanly.
        let frac = (progress.clamp(0, 98) as f32) / 100.0;
        ctx.tracker.update_chunk(ctx.chunk_idx, frac);
    }));
}

/// Sets the shared `worker_failed` flag if the owning worker thread unwinds from a panic,
/// so sibling workers stop picking up new chunks.
struct WorkerPanicGuard<'a> {
    worker_failed: &'a AtomicBool,
}

impl Drop for WorkerPanicGuard<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.worker_failed.store(true, Ordering::Release);
        }
    }
}

fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// Runs `num_items` work items across `workers` scoped threads, each owning its own state
/// created by `init_state`. Results are returned in input order.
///
/// - When any worker fails (error or panic), `worker_failed` is set so siblings abort
///   instead of continuing to burn CPU on chunks whose output will be discarded.
/// - Poisoned result mutexes are recovered rather than unwrapped.
/// - A panicking worker is surfaced as `TranscriptionError::Internal` instead of being
///   silently ignored at `join()`.
pub(crate) fn run_parallel_workers<S, T, Init, Work>(
    num_items: usize,
    workers: usize,
    cancel: Option<&AtomicBool>,
    init_state: Init,
    work: Work,
) -> Result<Vec<T>, TranscriptionError>
where
    T: Send,
    Init: Fn() -> Result<S, TranscriptionError> + Sync,
    Work: Fn(&mut S, usize) -> Result<T, TranscriptionError> + Sync,
{
    let workers = workers.max(1).min(num_items.max(1));
    let next_idx = AtomicUsize::new(0);
    let worker_failed = Arc::new(AtomicBool::new(false));
    let slot_results: Vec<std::sync::Mutex<Option<Result<T, TranscriptionError>>>> =
        (0..num_items).map(|_| std::sync::Mutex::new(None)).collect();
    let is_cancelled = || cancel.is_some_and(|f| f.load(Ordering::Acquire));

    let join_outcomes: Vec<std::thread::Result<Result<(), TranscriptionError>>> =
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                let worker_failed = Arc::clone(&worker_failed);
                let next_idx = &next_idx;
                let slot_results = &slot_results;
                let init_state = &init_state;
                let work = &work;
                handles.push(scope.spawn(move || -> Result<(), TranscriptionError> {
                    let _guard = WorkerPanicGuard {
                        worker_failed: &worker_failed,
                    };
                    let mut state = match init_state() {
                        Ok(s) => s,
                        Err(e) => {
                            worker_failed.store(true, Ordering::Release);
                            return Err(e);
                        }
                    };
                    loop {
                        if is_cancelled() {
                            return Err(TranscriptionError::Cancelled);
                        }
                        if worker_failed.load(Ordering::Acquire) {
                            return Ok(());
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= num_items {
                            return Ok(());
                        }
                        let res = work(&mut state, idx);
                        let is_err = res.is_err();
                        if is_err {
                            worker_failed.store(true, Ordering::Release);
                        }
                        *slot_results[idx]
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(res);
                        if is_err {
                            return Ok(());
                        }
                    }
                }));
            }
            handles.into_iter().map(|h| h.join()).collect()
        });

    // A panic is the most severe failure: report it first.
    let mut first_worker_err: Option<TranscriptionError> = None;
    for outcome in join_outcomes {
        match outcome {
            Err(payload) => {
                return Err(TranscriptionError::Internal(format!(
                    "Transcription worker panicked: {}",
                    panic_payload_message(payload.as_ref())
                )));
            }
            Ok(Err(err)) => {
                if first_worker_err.is_none() {
                    first_worker_err = Some(err);
                }
            }
            Ok(Ok(())) => {}
        }
    }

    let mut collected = Vec::with_capacity(num_items);
    let mut saw_cancelled = false;
    let mut missing = false;
    for slot in slot_results {
        match slot.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()) {
            Some(Ok(value)) => collected.push(value),
            Some(Err(TranscriptionError::Cancelled)) => saw_cancelled = true,
            // Real chunk failures take precedence over cancellation side-effects.
            Some(Err(err)) => return Err(err),
            None => missing = true,
        }
    }

    if let Some(err) = first_worker_err {
        if !matches!(err, TranscriptionError::Cancelled) {
            return Err(err);
        }
        saw_cancelled = true;
    }
    if saw_cancelled || is_cancelled() {
        return Err(TranscriptionError::Cancelled);
    }
    if missing {
        return Err(TranscriptionError::Internal(
            "Worker exited without producing chunk result".to_string(),
        ));
    }
    Ok(collected)
}

unsafe extern "C" fn whisper_abort_trampoline(user_data: *mut c_void) -> bool {
    if user_data.is_null() {
        return false;
    }
    let flag = &*(user_data as *const AtomicBool);
    flag.load(Ordering::Acquire)
}

/// Production speech recognition engine backed by local Whisper C++ GGML models via `whisper-rs`.
pub struct WhisperEngine {
    context: Arc<WhisperContext>,
    model_kind: ModelKind,
}

impl WhisperEngine {
    /// Creates a new `WhisperEngine` with the given context and model kind.
    pub fn new(context: WhisperContext, model_kind: ModelKind) -> Self {
        Self {
            context: Arc::new(context),
            model_kind,
        }
    }

    /// Creates a new `WhisperEngine` with an existing shared `Arc<WhisperContext>`.
    pub fn new_with_arc(context: Arc<WhisperContext>, model_kind: ModelKind) -> Self {
        Self {
            context,
            model_kind,
        }
    }

    /// Returns the kind of model loaded in this engine.
    pub fn model_kind(&self) -> &ModelKind {
        &self.model_kind
    }

    /// Internal helper to extract segments and token-level timestamps (including DTW `t_dtw`)
    /// from `WhisperState`, then refine them against the real PCM speech energy envelope.
    fn extract_segments_with_energy(
        &self,
        state: &whisper_rs::WhisperState,
        audio_samples: &[f32],
        energy: Option<&SpeechEnergyEnvelope>,
    ) -> Result<Vec<RawSegment>, TranscriptionError> {
        let n_segments = state.full_n_segments();
        let eot_id = self.context.token_eot();
        let audio_duration_ms =
            ((audio_samples.len() as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
        let mut extracted = Vec::with_capacity(n_segments as usize);

        for i in 0..n_segments {
            let segment = state.get_segment(i).ok_or_else(|| {
                TranscriptionError::Internal(format!("Failed to retrieve segment index {}", i))
            })?;

            // whisper.cpp timestamps are in centiseconds (10 ms units).
            // Multiply by 10 to obtain integer milliseconds.
            let start_ms = ((segment.start_timestamp() * 10).max(0) as u64).min(audio_duration_ms);
            let end_ms = ((segment.end_timestamp() * 10).max(start_ms as i64) as u64)
                .min(audio_duration_ms)
                .max(start_ms);
            let text = segment
                .to_str_lossy()
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let no_speech_prob = segment.no_speech_probability();

            let n_tokens = segment.n_tokens();
            let mut tokens = Vec::with_capacity(n_tokens as usize);

            for t in 0..n_tokens {
                if let Some(token) = segment.get_token(t) {
                    let tok_id = token.token_id();
                    let is_special = tok_id >= eot_id;
                    let data = token.token_data();
                    let raw_t0_ms = ((data.t0 * 10).max(0) as u64).min(audio_duration_ms);
                    let raw_t1_ms = ((data.t1 * 10).max(raw_t0_ms as i64) as u64)
                        .min(audio_duration_ms)
                        .max(raw_t0_ms);
                    let dtw_ms = if !is_special && data.t_dtw >= 0 {
                        Some(((data.t_dtw * 10) as u64).min(audio_duration_ms))
                    } else {
                        None
                    };
                    let tok_text = token.to_str_lossy().map(|s| s.to_string()).unwrap_or_default();
                    let prob = token.token_probability();

                    tokens.push(ExtractedToken {
                        id: tok_id as u32,
                        text: tok_text,
                        is_special,
                        raw_t0_ms,
                        raw_t1_ms,
                        dtw_ms,
                        probability: prob,
                    });
                }
            }

            extracted.push(ExtractedSegment {
                id: i as u32,
                start_ms,
                end_ms,
                text,
                no_speech_prob,
                tokens,
            });
        }

        Ok(refine_segments_with_dtw_and_energy(
            extracted,
            energy,
            audio_duration_ms,
        ))
    }

    fn run_chunk(
        &self,
        state: &mut whisper_rs::WhisperState,
        chunk: &AudioChunk,
        chunk_samples: &[f32],
        chunk_energy: Option<&SpeechEnergyEnvelope>,
        options: &TranscriptionOptions,
        n_threads: i32,
        cancel_flag: Option<&AtomicBool>,
        tracker: &ProgressTracker,
    ) -> Result<Vec<RawSegment>, TranscriptionError> {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Err(TranscriptionError::Cancelled);
        }

        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_n_threads(n_threads);
        params.set_no_context(true);
        params.set_suppress_blank(true);
        params.set_token_timestamps(options.word_timestamps);
        params.set_split_on_word(true);

        let lang = options.language.as_deref().unwrap_or("en");
        params.set_language(Some(lang));

        if options.task == TranscriptionTask::Translate {
            params.set_translate(true);
        }

        let temp = options.temperature.unwrap_or(0.0);
        params.set_temperature(temp);
        if temp <= 0.0 {
            // Avoid expensive multi-pass temperature fallback retries on deterministic runs.
            params.set_temperature_inc(0.0);
        }

        if let Some(ref prompt) = options.initial_prompt {
            params.set_initial_prompt(prompt);
        }

        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);

        // Pad very short clips to >= 1.0s so whisper.cpp DTW median filter (width 7)
        // never triggers `WHISPER_ASSERT(filter_width < a->ne[2])`.
        let padded_buf: Vec<f32>;
        let inference_samples: &[f32] = if chunk_samples.len() < MIN_DTW_SAFE_SAMPLES {
            let mut buf = Vec::with_capacity(MIN_DTW_SAFE_SAMPLES);
            buf.extend_from_slice(chunk_samples);
            buf.resize(MIN_DTW_SAFE_SAMPLES, 0.0);
            padded_buf = buf;
            &padded_buf
        } else {
            chunk_samples
        };

        // Shrink encoder audio_ctx proportionally on short isolated/tail chunks (<20s) while keeping
        // >=3s of trailing zero-mel silence context and remaining strictly >= mel_frames/2 for DTW.
        let eff_dur_ms = ((inference_samples.len() as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
        if eff_dur_ms < 20_000 {
            let target_ctx = (((eff_dur_ms / 20) + 150 + 63) / 64) * 64;
            let clamped_ctx = target_ctx.clamp(256, 1500);
            if clamped_ctx < 1200 {
                params.set_audio_ctx(clamped_ctx as c_int);
            }
        }

        let progress_ctx = WhisperProgressContext {
            chunk_idx: chunk.index,
            tracker,
        };
        if tracker.callback.is_some() {
            unsafe {
                params.set_progress_callback(Some(whisper_progress_trampoline));
                params.set_progress_callback_user_data(
                    &progress_ctx as *const WhisperProgressContext<'_> as *mut c_void,
                );
            }
        }
        if let Some(flag) = cancel_flag {
            unsafe {
                params.set_abort_callback(Some(whisper_abort_trampoline));
                params.set_abort_callback_user_data(flag as *const AtomicBool as *mut c_void);
            }
        }

        let full_res = state.full(params, inference_samples);
        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Err(TranscriptionError::Cancelled);
        }
        full_res.map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;

        let segments = self.extract_segments_with_energy(state, chunk_samples, chunk_energy)?;
        tracker.update_chunk(chunk.index, 1.0);
        Ok(segments)
    }
}

impl TranscriptionEngine for WhisperEngine {
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        self.transcribe_with_progress(audio_samples, options, None, None)
    }

    fn transcribe_with_cancel(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
        cancel_flag: Option<Arc<AtomicBool>>,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        self.transcribe_with_progress(audio_samples, options, cancel_flag, None)
    }

    fn transcribe_with_progress(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress_cb: Option<Arc<dyn Fn(f32) + Send + Sync>>,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        if cancel_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            return Err(TranscriptionError::Cancelled);
        }

        if audio_samples.is_empty() {
            return Err(TranscriptionError::InvalidAudio(
                "Audio sample buffer is empty".to_string(),
            ));
        }

        if audio_samples.iter().any(|s| !s.is_finite()) {
            return Err(TranscriptionError::InvalidAudio(
                "Audio buffer contains NaN or infinite values".to_string(),
            ));
        }

        let global_energy = SpeechEnergyEnvelope::from_pcm_16k(audio_samples);
        let chunks = plan_audio_chunks(audio_samples, global_energy.as_ref());
        if chunks.is_empty() {
            if let Some(ref cb) = progress_cb {
                cb(1.0);
            }
            return Ok(TranscriptionResult {
                text: String::new(),
                segments: Vec::new(),
                language: options.language.clone(),
                duration_ms: 0,
            });
        }

        let logical_cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let (workers, threads_per_worker) =
            compute_worker_layout(chunks.len(), &self.model_kind, logical_cpus);
        let tracker = ProgressTracker::new(&chunks, progress_cb.clone());
        let cancel_ref = cancel_flag.as_deref();

        let chunk_outputs: Vec<(u64, Vec<RawSegment>)> = if workers <= 1 {
            let mut state = self
                .context
                .create_state()
                .map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;
            let mut results = Vec::with_capacity(chunks.len());
            for chunk in &chunks {
                let slice = &audio_samples[chunk.start_sample..chunk.end_sample];
                let start_ms = ((chunk.start_sample as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
                let end_ms = ((chunk.end_sample as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
                let local_energy = global_energy
                    .as_ref()
                    .and_then(|env| env.slice_ms(start_ms, end_ms));
                let segs = self.run_chunk(
                    &mut state,
                    chunk,
                    slice,
                    local_energy.as_ref(),
                    options,
                    threads_per_worker,
                    cancel_ref,
                    &tracker,
                )?;
                results.push((start_ms, segs));
            }
            results
        } else {
            run_parallel_workers(
                chunks.len(),
                workers,
                cancel_ref,
                || {
                    self.context
                        .create_state()
                        .map_err(|e| TranscriptionError::InferenceFailed(e.to_string()))
                },
                |state, idx| {
                    let chunk = &chunks[idx];
                    let slice = &audio_samples[chunk.start_sample..chunk.end_sample];
                    let start_ms =
                        ((chunk.start_sample as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
                    let end_ms = ((chunk.end_sample as u64) * 1000) / WHISPER_SAMPLE_RATE as u64;
                    let local_energy = global_energy
                        .as_ref()
                        .and_then(|env| env.slice_ms(start_ms, end_ms));
                    self.run_chunk(
                        state,
                        chunk,
                        slice,
                        local_energy.as_ref(),
                        options,
                        threads_per_worker,
                        cancel_ref,
                        &tracker,
                    )
                    .map(|segs| (start_ms, segs))
                },
            )?
        };

        let segments = merge_chunk_segments(chunk_outputs);
        let full_text = segments
            .iter()
            .map(|s| s.text.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");

        let duration_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);
        if let Some(cb) = progress_cb {
            cb(1.0);
        }

        Ok(TranscriptionResult {
            text: full_text,
            segments,
            language: options.language.clone(),
            duration_ms,
        })
    }
}

/// Deterministic mock transcription engine for rapid unit tests, integration testing,
/// and environments without pre-downloaded GGML model weights.
#[derive(Debug, Clone)]
pub struct MockTranscriptionEngine {
    mock_text: String,
    custom_segments: Option<Vec<RawSegment>>,
    simulated_error: Option<String>,
}

impl MockTranscriptionEngine {
    /// Creates a mock engine that generates synthetic segments for the given text.
    pub fn new(text: impl Into<String>) -> Self {
        Self {
            mock_text: text.into(),
            custom_segments: None,
            simulated_error: None,
        }
    }

    /// Creates a mock engine with explicit predefined segments.
    pub fn with_segments(segments: Vec<RawSegment>) -> Self {
        let full_text = segments
            .iter()
            .map(|s| s.text.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        Self {
            mock_text: full_text,
            custom_segments: Some(segments),
            simulated_error: None,
        }
    }

    /// Creates a mock engine configured to return an inference error.
    pub fn with_error(error_msg: impl Into<String>) -> Self {
        Self {
            mock_text: String::new(),
            custom_segments: None,
            simulated_error: Some(error_msg.into()),
        }
    }
}

impl Default for MockTranscriptionEngine {
    fn default() -> Self {
        Self::new("I really wanna improve my English fluency because I'm gonna take the IELTS speaking test next month.")
    }
}

impl TranscriptionEngine for MockTranscriptionEngine {
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        if let Some(ref err) = self.simulated_error {
            return Err(TranscriptionError::InferenceFailed(err.clone()));
        }

        if audio_samples.is_empty() {
            return Err(TranscriptionError::InvalidAudio(
                "Audio sample buffer is empty".to_string(),
            ));
        }

        if let Some(ref segments) = self.custom_segments {
            let full_text = segments
                .iter()
                .map(|s| s.text.as_str())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let duration_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);
            return Ok(TranscriptionResult {
                text: full_text,
                segments: segments.clone(),
                language: options.language.clone(),
                duration_ms,
            });
        }

        // Calculate synthetic duration from sample count at 16kHz
        let duration_ms = ((audio_samples.len() as f64 / 16000.0) * 1000.0) as u64;
        let words: Vec<&str> = self.mock_text.split_whitespace().collect();

        if words.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                segments: Vec::new(),
                language: options.language.clone(),
                duration_ms,
            });
        }

        let time_per_word = if duration_ms > 0 {
            (duration_ms / words.len() as u64).max(50)
        } else {
            300
        };

        let mut tokens = Vec::new();
        let mut cur_time = 0u64;

        for (idx, word) in words.iter().enumerate() {
            let start = cur_time;
            let end = if idx == words.len() - 1 && duration_ms > start {
                duration_ms
            } else {
                start + time_per_word
            };
            cur_time = end;

            tokens.push(RawToken {
                id: (1000 + idx) as u32,
                text: format!(" {}", word),
                start_ms: start,
                end_ms: end,
                probability: 0.95,
            });
        }

        let seg_end = tokens.last().map(|t| t.end_ms).unwrap_or(duration_ms);
        let segment = RawSegment {
            id: 0,
            seek: 0,
            start_ms: 0,
            end_ms: seg_end,
            text: self.mock_text.clone(),
            tokens,
            avg_logprob: -0.15,
            no_speech_prob: 0.01,
        };

        Ok(TranscriptionResult {
            text: self.mock_text.clone(),
            segments: vec![segment],
            language: options.language.clone(),
            duration_ms: seg_end,
        })
    }
}
