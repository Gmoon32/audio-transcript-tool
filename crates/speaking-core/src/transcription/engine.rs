use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperError};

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
        for f in 0..n_frames {
            let start = f * ENERGY_FRAME_SAMPLES;
            let frame = &samples[start..start + ENERGY_FRAME_SAMPLES];
            let sum_sq: f32 = frame.iter().map(|&s| s * s).sum();
            rms.push((sum_sq / ENERGY_FRAME_SAMPLES as f32).sqrt());
        }

        let mut sorted = rms.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let p95 = sorted[(n_frames * 95 / 100).min(n_frames - 1)];
        let p15 = sorted[(n_frames * 15 / 100).min(n_frames - 1)];

        // Silent or synthetic zero audio: disable acoustic trimming.
        if p95 < 0.005 {
            return None;
        }

        let threshold = (p15 * 2.5).max(p95 * 0.06).clamp(0.006, 0.04);
        let raw_active: Vec<bool> = rms.iter().map(|&r| r >= threshold).collect();

        // Remove isolated 10 ms single-frame glitches, then bridge <= 30 ms consonant closures.
        let mut active = raw_active.clone();
        for i in 1..n_frames.saturating_sub(1) {
            if active[i] && !raw_active[i - 1] && !raw_active[i + 1] {
                active[i] = false;
            }
        }
        let cleaned = active.clone();
        let mut i = 0;
        while i < n_frames {
            if !cleaned[i] {
                let mut j = i;
                while j < n_frames && !cleaned[j] {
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

    /// Transcribes 16kHz mono f32 PCM samples with cooperative cancellation via `cancel_flag`.
    /// When `cancel_flag` becomes `true`, inference aborts promptly and returns
    /// `Err(TranscriptionError::Cancelled)`.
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
}

/// C abort trampoline invoked periodically by `whisper.cpp` (`ggml_abort_callback`).
///
/// NOTE: We wire the raw C callback + `Arc::as_ptr(flag)` instead of `whisper-rs 0.16.0`'s
/// `FullParams::set_abort_callback_safe` because upstream `0.16.0` passes `trampoline::<F>`
/// for a double-boxed `Box<dyn FnMut() -> bool>` fat pointer (UB + memory leak).
unsafe extern "C" fn whisper_abort_callback(user_data: *mut c_void) -> bool {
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
    fn extract_segments(
        &self,
        state: &whisper_rs::WhisperState,
        audio_samples: &[f32],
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

        let energy = SpeechEnergyEnvelope::from_pcm_16k(audio_samples);
        Ok(refine_segments_with_dtw_and_energy(
            extracted,
            energy.as_ref(),
            audio_duration_ms,
        ))
    }
}

impl TranscriptionEngine for WhisperEngine {
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        self.transcribe_with_cancel(audio_samples, options, None)
    }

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

        if audio_samples.is_empty() {
            return Err(TranscriptionError::InvalidAudio(
                "Audio sample buffer is empty".to_string(),
            ));
        }

        // Validate audio sample float values
        if audio_samples.iter().any(|s| !s.is_finite()) {
            return Err(TranscriptionError::InvalidAudio(
                "Audio buffer contains NaN or infinite values".to_string(),
            ));
        }

        // Create independent WhisperState for this inference execution
        let mut state = self
            .context
            .create_state()
            .map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;

        // Configure FullParams for CPU inference
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });

        // Auto-detect optimal thread concurrency capped at 4 for responsive desktop CPU usage
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(4) as i32;
        params.set_n_threads(n_threads);

        // Word-level timestamp generation
        params.set_token_timestamps(options.word_timestamps);
        params.set_split_on_word(true);

        // Language & translation
        let lang = options.language.as_deref().unwrap_or("en");
        params.set_language(Some(lang));

        if options.task == TranscriptionTask::Translate {
            params.set_translate(true);
        }

        // Temperature & initial prompt
        if let Some(temp) = options.temperature {
            params.set_temperature(temp);
        }

        if let Some(ref prompt) = options.initial_prompt {
            params.set_initial_prompt(prompt);
        }

        // Suppress stdout/stderr noise from C++ runtime
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);

        // Wire cooperative abort callback so mid-inference C++ Whisper halts promptly on cancel
        if let Some(ref flag) = cancel_flag {
            // SAFETY: `flag` is owned by `cancel_flag` on this stack frame and outlives
            // the synchronous `state.full(params, inference_samples)` call below.
            unsafe {
                params.set_abort_callback(Some(whisper_abort_callback));
                params.set_abort_callback_user_data(Arc::as_ptr(flag) as *mut c_void);
            }
        }

        // Pad very short clips to >= 1.0s so whisper.cpp DTW median filter (width 7)
        // never triggers `WHISPER_ASSERT(filter_width < a->ne[2])`.
        let padded_buf: Vec<f32>;
        let inference_samples: &[f32] = if audio_samples.len() < MIN_DTW_SAFE_SAMPLES {
            let mut buf = Vec::with_capacity(MIN_DTW_SAFE_SAMPLES);
            buf.extend_from_slice(audio_samples);
            buf.resize(MIN_DTW_SAFE_SAMPLES, 0.0);
            padded_buf = buf;
            &padded_buf
        } else {
            audio_samples
        };

        // Execute inference
        let full_res = state.full(params, inference_samples);

        if cancel_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            return Err(TranscriptionError::Cancelled);
        }

        full_res.map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;

        // Extract segments & refine token timestamps using DTW + original PCM energy
        let segments = self.extract_segments(&state, audio_samples)?;

        let full_text = segments
            .iter()
            .map(|s| s.text.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");

        let duration_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);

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
