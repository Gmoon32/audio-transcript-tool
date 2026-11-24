# UI & End-to-End QA Report — IELTS Listening Studio

- **Report Date**: `2026-11-24` (Updated with Phase 6 Verification — Figma Web × Subtle Lofree Restyle, DOCX/PDF Zero-Clipping Fixes & Tauri Desktop Backend Integration, QA Pass #89)
- **QA Owner**: `qa_tester-2` (Read-only QA & Verification; zero source edits to `src/` or `src-tauri/`)
- **Workspace**: `C:\Users\Admin\orca\workspaces\speaking-study-tool\feat-GUI`
- **Overall Verdict**: **PASS** for Web/Browser Preview UI, Real Multi-Section IELTS `.docx` & `.pdf` Rendering, Static/Build Hygiene, and Rust/Tauri Desktop Compilation & Tests (**25/25** Phase 4 baseline CDP checks + **12/12** Phase 6 Figma×Lofree & DOCX/PDF CDP checks passed, **108/108 Rust tests passed**, **`cargo build --manifest-path src-tauri/Cargo.toml` PASS**, **0 TypeScript errors**, **0 build warnings**). Interactive GUI execution inside `npm run tauri dev` with user-supplied local `.bin`/`.onnx` model weights and non-Windows platform builds remain explicitly documented as **BLOCKED / UNVERIFIED** below.

---

## 1. Executive Summary & Test Environment

| Dimension | Verified Value |
| --- | --- |
| **Operating System** | Windows |
| **Frontend Runtime & Bundler** | Node.js `v26.4.0`, Vite `v8.3.8`, TypeScript (`tsc --noEmit`) |
| **Live Browser Harness** | Microsoft Edge Headless (`msedge.exe --headless=new --disable-gpu --mute-audio --autoplay-policy=no-user-gesture-required`) driven via raw Chrome DevTools Protocol (CDP) over built-in WebSocket |
| **Rust Toolchain / Workspace** | Cargo workspace (`ielts-speaking-studio` + `speaking-core`) |
| **QA Automation Script** | `run_qa_redesign.mjs` (enforces `finally` process-tree teardown for Edge & Vite + deletion of temporary fixture files) |
| **Verification Scope** | Static scan + TS/Vite build + Cargo check/test + Real-App E2E (22/22, zero mocks) + Isolated Mocked-Fixture UI verification (3/3, explicitly separated) + 5-viewport visual & screenshot inspection |

---

## 2. Static, TypeScript & Production Build Verification (Phase 6 Final — #89)

### 2.1 TypeScript & Vite Production Bundle (`npx tsc --noEmit` & `npm run build`)

- `npx tsc --noEmit`: **PASS** (`exit 0`, 0 errors)
- `npm run build`: **PASS** (`exit 0`, built in `930ms`, `2174` modules transformed, **0 warnings** — zero `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings)

| Output Asset | Raw Size | Gzip Size | Code-Split Verification |
| --- | ---: | ---: | --- |
| `dist/index.html` | `1.11 kB` | `0.61 kB` | Inline offline SVG matte espresso `IL` favicon (0 `/favicon.ico` 404s) |
| `dist/assets/index-6B1pV1Q1.css` | `40.72 kB` | `8.49 kB` | Figma Web × Subtle Lofree warm tokens + `.keycap-btn` / `.keycap-primary` |
| `dist/assets/index-BdFFJdTB.js` | `365.16 kB` | `105.18 kB` | Lean main bundle (down from `982.10 kB` pre-QA #61) |
| `dist/assets/DocxViewer-BjqAAUsN.js` | `174.37 kB` | `50.04 kB` | Lazy `React.lazy` chunk confirmed |
| `dist/assets/PdfViewer-D962Ru-h.js` | `447.26 kB` | `134.86 kB` | Lazy `React.lazy` chunk confirmed |
| `dist/assets/dist-js-IZYCxqmB.js` | `1.24 kB` | `0.48 kB` | Lazy dynamic `@tauri-apps/plugin-dialog` import (#66) |
| `dist/assets/pdf.worker-CORpI1nH.mjs` | `2,248.83 kB` | — | Local offline Vite worker (zero external CDN URLs) |

### 2.2 Static Source Hygiene Scan (`src/**/*.{ts,tsx,css}`)

| Check Pattern | Hits | Result |
| --- | ---: | --- |
| Leftover old blue palette (`#2563EB\|#1D4ED8\|#EFF6FF\|#DBEAFE`) | `0` | **PASS** |
| Demo/mock strings (`Candidate_Part2\|MOCK_TRANSCRIPT\|DEFAULT_MOCK\|DEMO_SESSION\|Cue Card`) | `0` | **PASS** |
| Legacy tactile classes (`.lofree-key`, `.lofree-tray`) | `0` | **PASS** |
| Unicode emoji characters (`\p{Extended_Pictographic}`) | `0` | **PASS** |
| Leftover temporary fixture files in repo root (`__qa_transcript_fixture__.*`) | `0` | **PASS** |
| Leftover listening processes on ports `:1420` or `:9222` | `0` | **PASS** |

---

## 3. Rust & Tauri Desktop Backend Verification

| Command | Result | Exact Breakdown |
| --- | --- | --- |
| `cargo check --workspace` | **PASS** (`exit 0`) | Zero compiler errors & zero warnings in `src-tauri` across `ielts-speaking-studio` & `speaking-core` |
| `cargo test --workspace` | **PASS** (**108 passed, 0 failed, 0 ignored**) | `ielts-speaking-studio` `tests/commands_test.rs`: **12 passed** (9 baseline + 3 new tests for `import_audio_bytes` & missing-model honest failure); `speaking-core` unit tests (`src/lib.rs`): **86 passed**; `speaking-core` `tests/transcript_integration_tests.rs`: **5 passed**; `speaking-core` `tests/transcription_alignment_tests.rs`: **5 passed** |
| `cargo build --manifest-path src-tauri/Cargo.toml` | **PASS** (`exit 0`, `34.93s`) | Full Tauri 2 desktop binary compiled cleanly with `protocol-asset` enabled (`CARGO_INCREMENTAL=0`) |

---

## 4. Real Application E2E Functional Tests (Zero Mocks — 22/22 PASS)

Executed against the live unmocked application at `http://localhost:1420` with a cleared `localStorage` baseline.

| ID | Scenario & Verified Assertions | Key Runtime Evidence | Result |
| --- | --- | --- | --- |
| `A1` | Fresh empty startup exact copy & zero demo/sample controls | `No audio imported yet` / `Import Audio`, `No transcript available` / `Your transcript will appear here after transcription.`, `No document imported yet` / `Import Document`; zero AudioPlayer, FileCard, Transcript/Document toolbars, or forbidden legacy labels | **PASS** |
| `A2` | Design tokens, iconography & accessibility | Header `48px`, `body` `rgb(246, 246, 244)` (`#F6F6F4`), CTA `rgb(37, 99, 235)` (`#2563EB`), `13` Lucide SVGs (`0` non-Lucide), `0` emojis, `0` icon-only buttons missing `aria-label`, `scrollWidth 1440 <= 1440` | **PASS** |
| `A3` | Startup runtime hygiene | `0` console errors, `0` uncaught page errors, `0` failed local requests, `0` external CDN requests | **PASS** |
| `A4` | `SessionSwitcher` empty state | Trigger reads `"Sessions"`; popover displays `"No saved sessions yet"`; `Escape` closes cleanly | **PASS** |
| `A5` | `ModelMonitorPopover` honest runtime state | Trigger reads `"Models Offline Engine"` (no fake `2/2`); popover displays `"Desktop runtime required"` notice and disables all desktop-only model buttons | **PASS** |
| `E-Empty` | Mobile `375×667` empty state overflow | `scrollWidth 375 <= 375` | **PASS** |
| `B1` | Invalid `.txt` & corrupted `.wav` rejection | `.txt` rejected with `"Unsupported audio format"`; garbage `.wav` rejected cleanly within timeout (`"Could not read audio file"`) without hanging or mounting `AudioPlayer` | **PASS** |
| `B2` | Valid generated 2s 16kHz mono `.wav` import | Renders `AudioFileCard` (`ielts_section2_sample.wav`, `00:02`, `WAV`, `44.1 kHz Mono` after browser `AudioContext` decode, `Ready to transcribe`, `Transcribe Audio`, `Replace`, `Remove`) + `AudioPlayer` | **PASS** |
| `B3` | All `AudioPlayer` controls + rAF clock survival | Play (`Pause audio`, `281ms`) → live `1.25×` speed switch while playing (`648ms`, confirming rAF clock survives) → Pause (`Play audio`) → Forward 5s (`2000ms`) → Rewind 5s (`0ms`) → Scrub (`1000ms`) → ms toggle (`00:01.000/00:02.000`) → `0.75×`/`1.25×`/`1.5×`/`1×` → volume `0.5` → Mute (`0`) → Unmute restores `0.5` | **PASS** |
| `B4` | Browser `Transcribe Audio` honest failure | Clicking `transcribe-audio-btn` shows `Failed` badge, persistent red Tauri desktop explanation, and `"Retry Transcription"` button; zero fake progress bar or fake transcript | **PASS** |
| `B5` | Replace & Remove audio lifecycle | `Replace` loads 3s replacement WAV (`00:03`); `Remove` revokes playback & returns cleanly to empty `AudioDropzone` with `AudioPlayer` unmounted | **PASS** |
| `C1` | Document `.exe` block & corrupted `.pdf` error UI | MZ `.exe` blocked with `role="alert"` security banner & dismissible `X`; corrupted `.pdf` renders `"Unable to display PDF"` error card without crashing (1 expected `PdfViewer` console error isolated) | **PASS** |
| `C2` | Real `.txt` import, `TextViewer` & `QuestionToolbar` | Renders full text, hides PDF pagination controls, zoom cycles `100% → 115% → 85% → 100%` | **PASS** |
| `C3` | Generated valid 2-page `.pdf` offline rendering | Renders `612×792` canvas with `0` external CDN requests; paginates `Page 1 / 2 ↔ Page 2 / 2`; switches `TXT ↔ PDF` tabs cleanly without overwriting content | **PASS** |
| `C4` | Uninterrupted audio during document interaction | Playing audio continues advancing (`151ms → 624ms`, `stillPlaying: true`) across document zoom, PDF page turn, and `TXT ↔ PDF` tab switch | **PASS** |
| `C5` | Remove document returns to empty state | Removing both loaded documents returns cleanly to `"No document imported yet"` + `Import Document` CTA with `QuestionToolbar` unmounted | **PASS** |
| `D1` | Real UUID session CRUD & reload persistence | Creates P2 & P4 UUID sessions, inline renames to `"Cambridge 19 Test 1"`, switches, inline confirms delete of 2nd session, reloads page and restores real UUID `"Cambridge 19 Test 1"` with zero demo data | **PASS** |
| `D2` | Split resizer drag, double-click & keyboard | `12px` rail drags `+160px` right (`+166px` width delta, live `"63% / 37%"` badge), double-click resets to `50%` (`640px` / `628px`), `ArrowRight`/`ArrowLeft` adjusts `54 → 52` | **PASS** |
| `D3` | Panel swap & swapped resizer drag (`1024×768`) | `Swap` reverses panel order (`docLeft < audioLeft`), preserves loaded audio + TXT document state, and dragging resizer while swapped resizes cleanly (`532px → 419px`, `-113px`, zero overflow) | **PASS** |
| `E-Mobile-390` | Mobile `390×844` bottom navigation tabs | Bottom tabs (`Question Paper` ↔ `Audio & Transcript`) render at `44px` height (`>=44px` touch target) and switch panels with `scrollWidth <= 390` | **PASS** |
| `E-All5Viewports` | All 5 viewports loaded-state layout audit | `1440×900`, `1280×800`, `1024×768`, `390×844`, and `375×667`: `0` horizontal overflow and `0` clipped buttons | **PASS** |
| `Final Hygiene` | End-to-end runtime error & network audit | `0` unexpected console errors, `0` uncaught exceptions, `0` failed network requests, `0` external CDN calls across full run | **PASS** |

### 4.2 Phase 6 Verification: Figma Web × Subtle Lofree, Real A4 IELTS `.docx` Zero-Clipping & PDF Auto-Fit (`run_qa_figma_lofree.mjs` — 12/12 PASS)

Executed with `--headless=new --disable-extensions` against a real generated OOXML `.docx` (`IELTS LISTENING QUÝ IV 2026 TEST 11.docx` with A4 `w:pgSz 11906×16838`, 1-inch `1440` twip margins, Section 3 Q27–28, Section 4 Diapause notes & 3-column table), 2s `.wav`, and 2-page `.pdf`:

| ID | Phase 6 Scenario & Verified Assertions | Key Runtime Evidence | Result |
| --- | --- | --- | --- |
| `A1` | Empty startup copy & Figma×Lofree tokens (`1440×900`) | Canvas `rgb(244, 242, 237)` (`#F4F2ED`), header `48px` `rgb(250, 248, 245)` (`#FAF8F5`), primary CTA `rgb(224, 90, 58)` (`#E05A3A`) with `0px 2px 0px 0px rgb(169, 60, 33)` tactile bottom lip, `13` Lucide SVGs (`0` non-Lucide), `0` emojis | **PASS** |
| `B1` | Real A4/1in-margin IELTS `.docx` at `1280×800` @ `100%` | `25` rendered paragraphs, Section 3 & Section 4 intact, `scrollW=618 === clientW=618`, **`0` clipped paragraphs**, `pageSw 1280 <= 1280` | **PASS** |
| `B2` | DOCX Zoom In (`115%`), Zoom Out (`85%`) & Reset (`100%`) | `z115`: `sw=618 / cw=618`, **`0` clipped**; `z85`: `sw=618 / cw=618`, **`0` clipped** (verified #88 fix!) | **PASS** |
| `B3` | DOCX at `1024×768` swapped & resized narrow panel (`438px`) | `docW 512 → 438px`, `scrollW=428 === clientW=428`, **`0` clipped paragraphs**, `pageSw <= 1024` | **PASS** |
| `B4` | Mobile `390×844` & `375×667` DOCX Question Paper & Audio tabs | `390px`: `sw=390 / cw=390`, **`0` clipped**, `navH=[44, 44]`; `375px`: `sw=375 / cw=375`, **`0` clipped** | **PASS** |
| `C1` | AudioPlayer Play → live `1.25×` speed → Pause → Seek → Mute & honest Transcribe error | `midMs=272 → endMs=632` (rAF survives), seek `1000ms`, mute/unmute restores `0.5`, honest `Failed` + Tauri desktop notice + `"Retry Transcription"` | **PASS** |
| `C2` | Split resizer drag (`+150px`) & double-click `50%` reset | Live `"62% / 38%"` pill, `+156px` delta, double-click resets `50%` | **PASS** |
| `C3` | PDF auto-fit (`1024×768` swapped `438px` panel), pagination, `145%` zoom & multi-doc tabs | `canvasW=342` fits inside `438px` (`right 390 <= 438`), `Page 1/2 ↔ 2/2`, `145%` zoom `canvasLeft=25 >= scLeft=0` (**0 left-edge clipping**), dedicated `role="tablist"` renders both PDF & DOCX tabs cleanly, `0` external CDN requests | **PASS** |
| `D1–D3` | Isolated Mocked-Fixture Figma×Lofree `TranscriptRenderer` | Continuous `<p>` prose, warm terracotta `#FDE7DF`/`#7C2D12` karaoke (`0px` reflow), `#E05A3A` tactile `selection-translate-trigger` chip → honest `TranslationPopover` + `Esc` dismiss, `TimelineView` + Export `.srt`/`.vtt`/`.txt`/`.json` | **PASS** |
| `Hygiene` | End-to-end runtime error & network audit | `0` console errors, `0` uncaught page errors, `0` failed requests, `0` external CDN calls, `0` leftover fixture files | **PASS** |

---

## 5. Isolated Mocked-Fixture UI Tests (3/3 PASS — Explicitly Separated from Real App)

> **Strict Separation Notice**: Because the production application ships with **zero demo/mock data** and offline Whisper inference is blocked in browser preview, `TranscriptRenderer` and `TranslationPopover` were verified via a **temporary isolated test harness** (`__qa_transcript_fixture__.html` / `.tsx`) served only during the CDP run and deleted immediately in `finally`. Zero fixture code exists in `src/`.

| ID | Fixture Scenario & Verified Assertions | Key Runtime Evidence | Result |
| --- | --- | --- | --- |
| `F1 [MOCKED FIXTURE]` | `FullScriptView` continuous prose, zero-jitter karaoke & fallback | `2` `<p>` paragraphs, `0` per-sentence cards/play buttons, active `WordSpan` computed `rgb(219, 234, 254)` / `rgb(30, 58, 138)` with **`0px` horizontal reflow**, word click seeks to `6070ms`, `words: []` sentence highlights cleanly at `14500ms` | **PASS** |
| `F2 [MOCKED FIXTURE]` | Drag-select non-seek, floating `Translate` chip & honest `TranslationPopover` | Selecting `"Harbor Museum audio guide"` does **not** trigger `onSeek`, reveals viewport-clamped `[data-testid="selection-translate-trigger"]`, clicking opens non-blocking `TranslationPopover` (`aria-modal="false"`) with honest `"Translation Unavailable"` desktop notice (zero fake translation), and `Escape` dismisses cleanly | **PASS** |
| `F3 [MOCKED FIXTURE]` | Mode switching, `TimelineView`, Search, Auto-scroll & Export | `Full Script ↔ Timeline` preserves `currentTimeMs`; `TimelineView` renders timestamp ranges (`00:00.000–00:03.600`), `1.8s` pause badge, and 4 block `Translate` buttons; Search matches `"maritime"` (`1`); `Auto-scroll` toggles `aria-pressed` (`true → false`); Export shows all 4 formats (`.srt`/`.vtt`/`.txt`/`.json`), exports `.SRT` via Blob download with toast, and dismisses cleanly on outside click & `Escape` | **PASS** |

---

## 6. Visual & Responsive Multi-Viewport Matrix (Screenshots Visually Inspected)

All 5 screenshots were captured during the passing `25/25` run and visually inspected pixel-by-pixel:

| Viewport | State Tested | Overflow (`sw <= iw`) | Clipped Buttons | Visual Inspection Findings | Screenshot Artifact |
| --- | --- | :---: | ---: | --- | --- |
| `1440×900` | Fresh empty startup | `1440 <= 1440` | `0` | Crisp `48px` header, balanced 50/50 split, generous dropzone padding, `#F6F6F4` canvas, single `#2563EB` accent, zero clutter | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\redesign_empty_1440.png` |
| `1280×800` | Loaded WAV + 2-page PDF | `1280 <= 1280` | `0` | Clean `AudioFileCard` + `AudioPlayer` (Play enabled, crisp scrubber/speed/volume), sharp 2-page PDF canvas (`Page 1 / 2`, `100%`), clean empty transcript prompt | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\redesign_active_1280.png` |
| `1024×768` | Swapped + resized (`TXT` left, `Audio` right) | `1024 <= 1024` | `0` | Swapped `TXT` question paper left (`Cambridge 19 Test 1` preserved), `AudioFileCard` + `AudioPlayer` right, `12px` center resizer crisp and unclipped | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\redesign_swapped_1024.png` |
| `390×844` | Mobile loaded state | `390 <= 390` | `0` | Compact header (`IL`, truncated session title, `Offline Engine`), well-spaced stacked audio card & player, `44px` bottom tab switcher (`Question Paper` / `Audio & Transcript`) | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\redesign_mobile_390.png` |
| `375×667` | Small mobile (both empty & loaded) | `375 <= 375` | `0` | Verified zero horizontal overflow and zero clipped controls in both empty and loaded states | *(verified via CDP viewport matrix)* |
| `1280×800` | **Isolated Mocked Fixture** (`TranscriptRenderer` + `TranslationPopover`) | `1280 <= 1280` | `0` | Readable `70ch` continuous prose, zero sentence card clutter, non-blocking bottom-right `TranslationPopover` showing honest `"Translation Unavailable"` *(note: tiny left-edge icon `DIV#.gtx-trans-icon` in capture is host machine's Google Translate browser extension, confirmed absent from app DOM)* | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\redesign_fixture_transcript_1280.png` |

### 6.2 Phase 6 Figma Web × Subtle Lofree & Real IELTS `.docx` / `.pdf` Verified Screenshots (`--disable-extensions`)

| Viewport | State Tested | Overflow (`sw <= iw`) | Clipped Paragraphs / Buttons | Visual Inspection Findings | Screenshot Artifact |
| --- | --- | :---: | ---: | --- | --- |
| `1440×900` | Fresh empty startup (Figma×Lofree) | `1440 <= 1440` | `0` | Warm `#F4F2ED` canvas, `#FAF8F5` `48px` header, matte espresso `IL` keycap, terracotta `#E05A3A` tactile CTAs, zero demo clutter | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\figma_lofree_empty_1440.png` |
| `1280×800` | Loaded WAV + real A4/1in-margin `IELTS LISTENING QUÝ IV 2026 TEST 11.docx` | `1280 <= 1280` | `0` | Every word of Section 3 & Section 4 flows cleanly inside the white paper card (`618/618`, zero right-edge clipping, zero horizontal scrollbar) alongside tactile `AudioFileCard` & `AudioPlayer` | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\figma_lofree_docx_active_1280.png` |
| `1024×768` | Swapped narrow panel (`438px`) with 2-page PDF + multi-doc tablist | `1024 <= 1024` | `0` | Dedicated multi-doc tab strip (`PDF` & `DOCX` both readable & clickable), auto-fitted 2-page PDF (`Page 1 / 2`, `100%`), honest Tauri transcription error banner on right | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\figma_lofree_swapped_1024.png` |
| `390×844` | Mobile Question Paper real IELTS `.docx` | `390 <= 390` | `0` | Crisp phone reading layout with zero right-edge text clipping, readable multi-doc tab strip, and `44px` tactile bottom tab switcher | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\figma_lofree_mobile_390.png` |
| `1280×800` | **Isolated Mocked Fixture** (`TranscriptRenderer` + `TranslationPopover`, Figma×Lofree) | `1280 <= 1280` | `0` | Zero browser-extension artifacts, recessed `#ECE9E2` segmented switcher, warm `#FDE7DF`/`#7C2D12` karaoke highlight (`0px` reflow), non-blocking honest `TranslationPopover` | `C:\Users\Admin\.gemini\antigravity-cli\brain\61f0631c-3697-4682-9b37-83c3dcbd8906\scratch\figma_lofree_fixture_transcript_1280.png` |

---

## 7. Defects Discovered & Resolved During QA

| # | Pass | Severity | Component / File | Root Cause Found by QA | Fix Owner & Ref | Post-Fix Verification |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | Pass 1 (#60) | High | `src/features/questions/index.ts` | Static re-exports of `PdfViewer`/`DocxViewer` defeated `React.lazy`, causing Vite `[INEFFECTIVE_DYNAMIC_IMPORT]` warning and bloating main bundle to `982.10 kB` | `@questions_dev` (#61) | Main `index.js` dropped to `360.69 kB`; lazy `PdfViewer` (`446.69 kB`) & `DocxViewer` (`173.48 kB`) chunks verified |
| 2 | Pass 1 (#60) | High | `src/features/audio/api.ts` | `getAudioDurationFromElement` lacked explicit `audio.load()`, settled guard, and timeout, hanging indefinitely on corrupted `.wav` bytes | `@audio_dev` (#62) | `B1` corrupted WAV now fails cleanly with `"Could not read audio file"` |
| 3 | Pass 1 (#60) | Medium | `src/app/App.css`, `src/app/App.tsx` | Setting `font-size: 14px` on `html` shrank `1rem` to `14px` (`h-12` rendered `42px` instead of `48px`), and `<AudioWorkspace>` lacked outer padding | `@shell_dev` (#63) | `A2` confirms exact `48px` header; visual inspection confirms crisp `p-3 sm:p-4` card spacing |
| 4 | Pass 2 (#65) | High | `src/features/audio/useAudioPlayback.ts` | `onWaiting` set `isBuffering = true` without `canplay`/`canplaythrough` or `onPause`/`onEnded`/`reset`/`audioSource` cleanup, leaving `Loader2` spinner stuck indefinitely | `@audio_dev` (#66) | `B3`/`C4` and `redesign_active_1280.png` verify clean Play/Pause state with zero stuck spinner |
| 5 | Pass 2 (#65) | High | `src/features/audio/AudioPlayer.tsx` | Play/Pause button used `disabled={!hasAudioSource || isBuffering}`, permanently locking users out of Pause whenever buffering triggered | `@audio_dev` (#66) | Changed to `disabled={!hasAudioSource}`; Pause always responds |
| 6 | Pass 2 (#65) | High | `src/features/audio/useAudioPlayback.ts` | Listener `useEffect` depended on `[isMuted, volume, playbackRate]` and cancelled `rafIdRef.current` in cleanup, freezing `currentTimeMs` updates whenever speed/volume changed during playback | `@audio_dev` (#66) | `B3` verified live `1.25×` speed change during playback continues advancing (`281ms → 648ms`) + `timeupdate` fallback added; also lazy-loaded `@tauri-apps/plugin-dialog` eliminating last Vite warning |
| 7 | Phase 6 (#87) | High | `src/features/questions/components/DocxViewer.tsx` | Applying compensating `width: 100/zoom%` (`117.65%`) alongside CSS `zoom: 0.85` caused `19/25` DOCX paragraphs to overflow & clip on the right edge at `85%` zoom | `@questions_dev` (#88) | Removed `width` override, leaving `{ zoom: zoomRatio }` on `.docx-flow-root w-full`; `B2` verified `0` clipped paragraphs & `sw === cw` at `85%`, `100%`, and `115%` |
| 8 | Phase 6 (#87) | High | `src/features/questions/components/QuestionPanel.tsx` | Separate `docBytes`/`docText` states caused a 1-frame stale-bytes race when switching between PDF and DOCX tabs, passing PDF bytes into `DocxViewer` (or vice versa) | `@questions_dev` (#88) | Replaced with atomic `loadedContent` (`{ docId, bytes, text }`) + `key={activeDoc.id}` guard; PDF↔DOCX tab switching verified cleanly with `0` console errors |
| 9 | Phase 6 (#87) | Medium | `src/features/questions/components/QuestionToolbar.tsx` | Rendering multiple document tabs on the same single `h-11` row as PDF pagination & zoom controls squeezed tabs to `~45px` at `438px` panel width | `@questions_dev` (#88) | Added dedicated scrollable `role="tablist"` row when `documents.length > 1`; visually verified crisp tab readability in `figma_lofree_swapped_1024.png` and `figma_lofree_mobile_390.png` |

---

## 8. Platform Coverage & Honest Limitations / Blocked Items

| Target / Capability | Status | Exact Root Cause / Prerequisite |
| --- | --- | --- |
| **Windows Web / Vite Browser Preview (Edge CDP)** | **VERIFIED — PASS** | Phase 4 (`25/25`) + Phase 6 (`12/12`) live CDP suites + 5 viewports + 10 visually inspected screenshots |
| **Rust Core & Tauri 2 Desktop Compilation + Tests** | **VERIFIED — PASS** | `cargo check --workspace` (0 errors), `cargo test --workspace` (**108/108 passed**), `cargo build --manifest-path src-tauri/Cargo.toml` (**PASS**, `protocol-asset` + `import_audio_bytes` + real Whisper pipeline wired) |
| **Tauri Desktop Native GUI Runtime (`npm run tauri dev`)** | **UNVERIFIED / BLOCKED** | QA ran against Vite + headless Edge browser runtime; interactive WebView2 desktop window IPC not launched in headless CLI session |
| **Real Offline Whisper ASR Transcription** | **BLOCKED (Missing User-Supplied Weights)** | Real `start_transcription` → `WhisperEngine` → SQLite pipeline is wired and tested in `src-tauri/` (#85), but `models/` contains no downloaded Whisper GGML `.bin` file (`ggml-base.en.bin` / `ggml-tiny.en.bin`); backend honestly fails with actionable missing-model message |
| **Real Offline Marian OPUS-MT EN-VI Translation** | **BLOCKED (Missing User-Supplied Weights)** | `models/` contains no downloaded OPUS-MT ONNX model + `tokenizer.json` assets; requires running inside Tauri desktop app |
| **Native OS File Dialog (`tauri-plugin-dialog`)** | **BLOCKED (Graceful Fallback + `import_audio_bytes` Active)** | `tauri-plugin-dialog` is not registered in `src-tauri/Cargo.toml` or `src-tauri/capabilities/default.json`; frontend falls back cleanly to HTML5 `<input type="file">` / drag-and-drop and persists audio bytes to disk via `import_audio_bytes` inside Tauri desktop |
| **macOS / Android / iOS Builds & Runtime** | **UNVERIFIED / BLOCKED** | Windows host environment only; Apple Xcode / macOS and Android/iOS mobile Tauri toolchains are not available in this workspace |
