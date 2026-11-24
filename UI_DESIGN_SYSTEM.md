# UI Design System — IELTS Listening Studio

> **Status**: Implemented & verified on branch `Gmoon32/feat/GUI` (`npx tsc --noEmit` 0 errors, `npm run build` 930ms / 0 errors / 0 warnings, static scan 0 legacy blue hexes / 0 demo strings / 0 emojis, `cargo test --workspace` 108/108 PASS, `cargo build --manifest-path src-tauri/Cargo.toml` PASS, 12/12 live CDP checks + 5 visually inspected screenshots passing across desktop & mobile viewports).
> **Canonical Sources**: [`src/app/App.css`](src/app/App.css), [`index.html`](index.html), [`src/app/App.tsx`](src/app/App.tsx), and [`src/features/*`](src/features).

---

## 1. Design Direction & Principles

IELTS Listening Studio uses a **Figma Web × Subtle Lofree** design system — combining the calm, spacious editorial clarity of Figma Web with refined, tactile warm-neutral Lofree keycap touches on interactive controls.

Core principles enforced across all views:

1. **Warm Alabaster & Crisp Paper Hierarchy**: Soft warm alabaster canvas (`#F4F2ED`), subtle header/control surface (`#FAF8F5`), crisp white reading surfaces (`#FFFFFF`), recessed Lofree segmented trays (`#ECE9E2`), and `1px` warm hairline borders (`#E4E0D8`). Zero decorative gradients and zero multi-accent rainbows.
2. **Single Signature Warm Terracotta Accent (`#E05A3A`)**: Reserved strictly for primary CTAs (`Import Audio`, `Import Document`, `Transcribe Audio`, `New Session`, floating `Translate` chip), focus outlines, drag-over states, active scrubber fill/thumb, active mobile/document indicators, and active karaoke highlights (`#FDE7DF` / `#7C2D12`).
3. **Subtle Tactile Lofree Keycaps**: Interactive controls use restrained, crisp `1px–2px` bottom-lip elevation (`.keycap-btn` / `.keycap-primary`, `active:translate-y-[1px] active:shadow-none`) that feels physical without visual bulk or clutter.
4. **Editorial Reading Ergonomics & Responsive Documents**:
   - Continuous transcript prose (`16px`, `line-height: 1.8`, `max-w-[70ch]`) with zero-reflow karaoke word highlights.
   - Responsive `DocxViewer` (`.docx-flow-root` + clean CSS `zoom`, `max-w-[760px]` paper card) and `ResizeObserver`-driven auto-fit `PdfViewer`, guaranteeing **zero right-edge or left-edge clipping** across narrow desktop split panels and `375px` mobile viewports.
5. **Zero Visual Clutter & Zero Demo Data**: Transcript and document toolbars appear **only** when real user content is loaded. Fresh startup renders clean, genuine empty states (`sessions = []`, `audioMetadata = null`, `transcript = null`, `documents = []`).
6. **Offline-First & Zero External CDNs**: All typography relies on native system/local font stacks with full Vietnamese diacritic support; all icons are bundled inline via `lucide-react`; the favicon is an inline `data:image/svg+xml` matte espresso `IL` monogram in `index.html`.

---

## 2. Color Tokens

### 2.1 CSS Custom Properties (`src/app/App.css` `:root`)

| Token | Hex Value | Role / Usage |
| :--- | :--- | :--- |
| `--bg-canvas` | `#F4F2ED` | Warm alabaster app shell background, document viewer backdrop, center resize rail |
| `--bg-surface` | `#FFFFFF` | Transcript surface, audio cards, document paper card, active tab pills, popovers |
| `--bg-subtle` | `#FAF8F5` | `48px` AppHeader, document toolbar row, audio panel top section, subtle info callouts |
| `--bg-tray` | `#ECE9E2` | Recessed Lofree segmented trays (`Full Script \| Timeline`, speed selector, `P1..P4`, mobile tabs, multi-doc tab strip) |
| `--bg-hover` | `#F5F2EB` | Hover state for session rows, word spans, neutral toolbar controls (`#F7F4EE` on keycaps) |
| `--border-subtle` | `#E4E0D8` | Primary `1px` hairline divider for panels, cards, headers, popovers |
| `--border-strong` | `#D8D3C8` | Keycap borders & `1.5px` bottom-lip shadows, resizer grip pill, input borders |
| `--text-primary` | `#1D1C1A` | Matte espresso primary ink: headings, transcript prose, active labels, Play/Pause circle, `IL` monogram |
| `--text-secondary` | `#5C5852` | Supporting body text, toolbar icons, inactive tab labels |
| `--text-muted` | `#8A847A` | Captions, format hints, metadata, timestamps, muted icons |
| `--accent-primary` | `#E05A3A` | Primary terracotta CTA fill, focus outlines, active scrubber bar/thumb, drag-over border, timeline active accent |
| `--accent-hover` | `#D14F30` | Primary CTA hover fill (paired with `#C94B2D` border and `#A93C21` keycap bottom lip) |
| `--accent-soft` | `#FEF2EE` | Active session row, swapped button tint, active Auto-scroll pill, active drag-over fill, translation box |
| `--accent-border` | `#F7CFC3` | Border for `--accent-soft` surfaces, active badges, active Swap/Preload keycaps |
| `--selection-bg` | `#FDE7DF` | Browser text selection & active karaoke word highlight background |
| `--selection-text` | `#7C2D12` | Browser text selection & active karaoke word highlight foreground |
| `--status-success` | `#1F7A5A` | Loaded model indicator dot, `Transcribed` status text, save-rename checkmark |
| `--status-warning` | `#B45309` | `Transcribing…` badge, `Model unavailable` warning banner, replace/remove confirmation banner |
| `--status-error` | `#C93B2B` | Validation errors, transcription errors, destructive Delete confirmation button |

### 2.2 Karaoke Highlight & Semantic Surface Pairings

| Surface / Pattern | Background | Text | Border / Shadow | Source Reference |
| :--- | :--- | :--- | :--- | :--- |
| **Active Karaoke Word / Text Selection** | `#FDE7DF` | `#7C2D12` | `rounded-[3px]` (no `font-semibold` or scale -> `0px` reflow) | `index.html`, `WordSpan.tsx`, `FullScriptView.tsx` |
| **Active Timeline Block** | `#FEF2EE/50` | `#1D1C1A` | `border-l-4 border-l-[#E05A3A]` | `TimelineView.tsx` |
| **Ready to Transcribe Badge** | `#FEF2EE` | `#C94B2D` | `border-[#F7CFC3]` | `AudioFileCard.tsx` |
| **Success (`Transcribed` / `Loaded`)** | `#E7F5EF` | `#1F7A5A` | `border-[#BFE3D3]` | `AudioFileCard.tsx`, `ModelMonitorPopover.tsx` |
| **Warning (`Transcribing…` / `Model unavailable` / Confirm)** | `#FFFBEB` / `#FEF3C7` | `#B45309` | `border-[#FDE68A]` | `AudioFileCard.tsx` |
| **Error (`Failed` / Security & Validation Alert)** | `#FDF2F1` / `#FEF2F2` | `#C93B2B` | `border-[#F3C2BC]` / `border-[#FECACA]` | `AudioDropzone.tsx`, `AudioFileCard.tsx`, `AudioPlayer.tsx`, `QuestionPanel.tsx`, `ModelMonitorPopover.tsx` |
| **Neutral / Cancelled / Unavailable Badge** | `#ECE9E2` / `#F4F2ED` | `#5C5852` | `border-[#E4E0D8]` | `AudioFileCard.tsx`, `ModelMonitorPopover.tsx`, `QuestionToolbar.tsx` |
| **Matte Espresso Floating Pills / Toasts** | `#1D1C1A` | `#FAF8F5` / `#FFFFFF` | `shadow-sm` / `shadow-md` | `App.tsx` (`split-percent-badge`), `AudioPlayer.tsx` tooltip, `TranscriptRenderer.tsx` export toast |

---

## 3. Typography

### 3.1 Font Stacks (`src/app/App.css`)

```css
--font-sans: "Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", Roboto, sans-serif;
--font-mono: "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
```

- **Vietnamese Diacritics**: All fallback faces (`Inter`, `Segoe UI`, `SF Pro Text`, `Roboto`) provide full Latin Extended Additional coverage for Vietnamese study text and OPUS-MT EN-VI translations.
- **Root `rem` Discipline**: `html` stays at standard `16px` (`1rem = 16px`) so Tailwind sizing utilities (`h-12` = `48px`, `h-9` = `36px`, `h-8` = `32px`) render at exact pixel sizes. `body` sets `font-size: 14px; line-height: 1.5;`.
- **Numeric Stability**: Timestamps, durations, file sizes, page counters, zoom percentages, model counts (`0/2`), and split ratios use `tabular-nums` to prevent horizontal jitter during playback or dragging.

### 3.2 Type Scale

| Role | Size | Weight | Line Height / Measure | Class / Usage Example |
| :--- | :--- | :--- | :--- | :--- |
| **App Title** | `16px` | `600` (Semibold) | `tracking-tight` | `IELTS Listening Studio` (`src/app/App.tsx`) |
| **Transcript Continuous Prose** | `16px` | `400` (Regular) | `leading-[1.8]`, `max-w-[70ch]` | `FullScriptView.tsx` reading paragraphs |
| **Section / Empty State Headings** | `15px` | `600` (Semibold) | `leading-snug` | `No audio imported yet` (`AudioDropzone.tsx`), `No document imported yet` (`QuestionPanel.tsx`) |
| **Text Document Reader** | `15px × zoom` | `400` (Regular) | `leading-[1.7]`, `max-w-[70ch]` | `TextViewer.tsx` (`0.5×`–`2.5×` zoom) |
| **DOCX Flow Reader** | `14px` base (`zoom` CSS scaled) | document styles | `line-height: 1.65`, `max-w-[760px]` card | `DocxViewer.tsx` (`.docx-flow-root`) |
| **Card / File Titles & Body Base** | `14px` | `500`–`600` / `400` | `1.5` (`body`) | Loaded audio filename (`AudioFileCard.tsx`), document filename (`QuestionToolbar.tsx`), empty transcript heading (`TranscriptRenderer.tsx`) |
| **Buttons, Controls & Supporting Copy** | `13px` | `500` (Medium) / `400` | `leading-relaxed` | Primary CTAs, header keycaps (`SessionSwitcher`, `ModelMonitorPopover`, `Swap`), empty state descriptions, alerts |
| **Metadata, Timestamps & Compact Controls** | `12px` | `400`–`500` | `tabular-nums` | Audio metadata, scrubber timestamps, `Page 1 / N`, zoom `%`, multi-doc tabs, transcript toolbar controls |
| **Status Badges & Micro Labels** | `11px`–`10px` | `500`–`600` | `tabular-nums` / `uppercase tracking-wider` | Transcription status pills (`11px`), speed keys (`11px`), format tag (`11px`/`10px`), popover section eyebrows (`10px`) |

---

## 4. Spacing, Border Radius, Tactile Keycap Elevation & Control Heights

### 4.1 Control Height Scale

| Element Category | Height | Tailwind Class | Instances |
| :--- | :--- | :--- | :--- |
| **Top App Header** | `48px` | `h-12` | `AppHeader` (`src/app/App.tsx`) |
| **Document Toolbar Controls Row** | `≥ 44px` | `min-h-[44px]` | `QuestionToolbar.tsx` (+ dedicated `role="tablist"` row when `documents.length > 1`) |
| **Mobile Bottom Tab Targets** | `≥ 44px` | `min-h-[44px]` | Mobile bottom tab bar (`src/app/App.tsx`) |
| **Primary CTAs & Play/Pause** | `36px` | `h-9` (`w-9` for circular Play/Pause) | `Import Audio`, `Import Document`, `Transcribe Audio`, Play/Pause circle |
| **Secondary & Toolbar Keycaps** | `32px` | `h-8` (`w-8` for icon-only buttons) | `SessionSwitcher`, `ModelMonitorPopover`, `Swap`, `Replace`, `Remove`, `±5s`, Mute, PDF Prev/Next, Zoom Out/Reset/In, Document Import/Remove |
| **Dense Popover & Tab Controls** | `28px` | `h-7` (`w-7` for icon-only buttons) | `New Session`, multi-doc tabs, Model Refresh/Preload/Unload, Rename Save/Cancel, Transcript Search toggle, Alert Dismiss |
| **Inline Popover Icon Buttons** | `24px` | `h-6 w-6` | `TranslationPopover` Re-translate & Close |

### 4.2 Subtle Tactile Keycap Elevation (`src/app/App.css` & Tailwind Classes)

| Control Variant | Border | Surface | Resting Shadow | Active Press |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Keycap (`.keycap-primary`)** | `1px solid #C94B2D` | `#E05A3A` (`hover: #D14F30`) | `0 2px 0 0 #A93C21` | `translateY(1px)`, `box-shadow: none` |
| **Secondary Keycap (`.keycap-btn`)** | `1px solid #D8D3C8` | `#FDFCFA` (`hover: #F7F4EE`) | `0 1.5px 0 0 #D8D3C8` | `translateY(1px)`, `box-shadow: none` |
| **Accent-Tinted Active Keycap** (`Swap` active, `Preload`, `Auto-scroll` active) | `1px solid #F7CFC3` | `#FEF2EE` (`hover: #FDE7DF`) | `0 1.5px 0 0 #F7CFC3` | `translateY(1px)`, `box-shadow: none` |
| **Play/Pause Espresso Keycap** | none | `#1D1C1A` (`hover: #2E2C29`) | `0 2px 0 0 rgba(0,0,0,0.25)` | `translateY(1px)`, `box-shadow: none` |
| **Recessed Tray + Active Pill** (`Full Script \| Timeline`, speed, `P1..P4`, mobile tabs) | tray `#DFDBD2`, pill `#D8D3C8`/none | tray `#ECE9E2`, active pill `#FFFFFF` | pill `0 1px 0 0 #D5D0C5` | crisp state swap |
| **Brand `IL` Monogram Mark** | none | `#1D1C1A` (`text-[#FAF8F5]`) | `0 1.5px 0 0 rgba(0,0,0,0.28)` | static emblem (`rounded-lg`) |

### 4.3 Border Radius, Focus, Scrollbars & Motion

- **Radii**: `rounded-lg` (`8px`) on tactile keycaps, cards, segmented trays, and brand mark; `rounded-xl` (`12px`) on floating popovers, document paper cards, mobile tray, and empty-state icon wells; `rounded-full` on status pills, Play/Pause, resizer grip pill, and floating `Translate` selection chip.
- **Keyboard Focus**: Global `:focus-visible` rule applies `outline: 2px solid #E05A3A; outline-offset: 2px;` (`.resizer-rail:focus-visible` uses `outline-offset: -2px`).
- **Warm Neutral Scrollbars**: `scrollbar-width: thin` (`6px` WebKit), transparent track, `#D5D0C5` pill thumb (`#ABA497` hover). `.no-scrollbar` hides scrollbars on horizontal tab strips.
- **Safe Areas & Indeterminate Animation**: `.safe-area-pt`, `.safe-area-pb` (`env(safe-area-inset-*)`), and `.animate-indeterminate` (`indeterminate-slide`, `1.35s ease-in-out infinite`).

---

## 5. Iconography Standard

- **Library**: `lucide-react` inline SVG exclusively across every component.
- **Zero Emojis / Zero External CDNs**: Verified via static scan (`0` emoji characters in `src/`, `0` external network requests in live CDP runs).
- **Stroke & Size Standard**:
  - Primary controls & toolbar buttons: `h-4 w-4` (`16px`), `strokeWidth={1.75}`.
  - Compact/dense buttons & badges: `h-3.5 w-3.5` (`14px`) or `h-3 w-3` (`12px`), `strokeWidth={1.75}`.
  - Dropzone & empty-state icon wells: `h-5 w-5` (`20px`) or `h-6 w-6` (`24px`), `strokeWidth={1.75}`.
- **Accessibility Contract**: Every icon-only button defines `type="button"`, `aria-label`, `title`, and a visible `#E05A3A` `focus-visible` ring.

---

## 6. Layout Architecture, Responsive Documents & Breakpoints

### 6.1 Desktop Split Workspace (`>= 768px`, Tailwind `md:`)

- **Top Header (`h-12`, `48px`, `bg-[#FAF8F5]`)**: Single-row header with matte espresso `IL` keycap mark, `IELTS Listening Studio`, hairline divider, tactile `SessionSwitcher`, tactile `ModelMonitorPopover`, and tactile `Swap` button (`data-testid="swap-panels-btn"`).
- **Two-Panel Horizontal Split**:
  - Default ratio: **50% / 50%** (`DEFAULT_SPLIT_PERCENT = 50`), clamped **28% – 72%**, `md:min-w-[280px]` on both panes.
  - Visual Left Pane uses `md:flex-none` + inline `width: ${splitPercent}%`; Visual Right Pane uses `md:flex-1`.
- **Center Resize Rail (`data-testid="split-resizer"`, `12px` / `w-3`)**:
  - `role="separator"`, Pointer Events + `setPointerCapture` + `pointer-events-none` on panes during drag, `#E4E0D8` hairline (`#E05A3A` on hover/drag), `#FDFCFA` tactile grip pill (`GripVertical`), matte espresso `#1D1C1A`/`#FAF8F5` floating `% / %` badge while dragging, double-click resets `50%`, keyboard `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`, persisted in `localStorage` (`ielts_listening_split_percent_v2`).
- **State-Preserving Left ↔ Right Swap**:
  - Toggling `Swap` flips CSS Flex `order` (`1 / 2 / 3`) without unmounting Audio, Transcript, or Document viewers; persisted in `localStorage` (`ielts_listening_swapped_v2`).

### 6.2 Responsive Document Viewers & Multi-Doc Toolbar (`src/features/questions/`)

- **`DocxViewer.tsx`**:
  - Invokes `docx-preview` `renderAsync` with `{ inWrapper: false, ignoreWidth: true, ignoreHeight: true, breakPages: false, renderHeaders: true, renderFooters: true }` so embedded Word page widths (e.g., A4 `612pt`/`11906 twips`) and 1-inch margins never force horizontal overflow.
  - Renders inside a block scroll container (`h-full overflow-auto bg-[#F4F2ED] p-4 sm:p-6`) wrapping a `max-w-[760px]` crisp `#FFFFFF` paper card and scoped `.docx-flow-root` CSS rules (`section.docx` width/padding/margin reset, `* { max-width: 100%; box-sizing: border-box; }`, clean `overflow-wrap: break-word` on `p/li/td/th/span`, scrollable tables, responsive images).
  - Applies clean CSS `{ zoom: zoomRatio }` directly on `.docx-flow-root` without compensating width hacks — verified **0 clipped paragraphs and `scrollWidth === clientWidth`** at `85%`, `100%`, and `115%` across `1280×800`, narrow `438px` split panels (`1024×768`), `390×844`, and `375×667`.
- **`PdfViewer.tsx`**:
  - Uses a `ResizeObserver` on the block scroll container to auto-fit PDF pages at `100%` zoom (`baseFitScale = Math.min(1.5, Math.max(0.5, (measuredWidth - 48) / unscaledViewport.width))`, `effectiveScale = baseFitScale * zoom`, DPR capped at `2.0`).
  - Block scroll layout (`mx-auto w-fit`) ensures zoomed pages (`>100%`) never clip on the left edge.
- **`QuestionToolbar.tsx` & `QuestionPanel.tsx`**:
  - When multiple documents are open (`documents.length > 1`), renders a dedicated scrollable `role="tablist"` row (`bg-[#ECE9E2]/55`) with crisp `#FFFFFF` active document pills above the `min-h-[44px]` `flex-wrap` controls row so multi-doc tabs remain readable even inside narrow split panels or `375px` mobile viewports.
  - `QuestionPanel.tsx` stores `{ docId, bytes, text }` atomically in `loadedContent` and keys each viewer on `activeDoc.id`, preventing stale-bytes cross-viewer races on PDF ↔ DOCX switches.

### 6.3 Mobile Single-Column Layout (`< 768px`)

- Compact `48px` header (hides desktop `Swap` button, constrains `SessionSwitcher` to `max-w-[160px]`).
- Full-width active panel with zero horizontal overflow (`overflow-x: hidden`).
- Warm `#FAF8F5` safe-area bottom bar (`border-t border-[#E4E0D8]`) holding a recessed `#ECE9E2` tray with two `min-h-[44px]` touch-target pills: `Audio & Transcript` (`data-testid="mobile-tab-audio-transcript"`) and `Question Paper` (`data-testid="mobile-tab-document"`), active pill in `#FFFFFF` with `#E05A3A` icon tint.

---

## 7. State Patterns

### 7.1 Genuine Empty States (Exact Verified Copy)

| Surface | Heading | Supporting Copy | CTA / Hint | Component |
| :--- | :--- | :--- | :--- | :--- |
| **Audio Workspace** | `No audio imported yet` | `Drop an audio file here or browse your device to get started.` | `Import Audio` (`data-testid="import-audio-btn"`) · `Supports MP3, WAV and M4A` | `AudioDropzone.tsx` |
| **Transcript Area** | `No transcript available` | `Your transcript will appear here after transcription.` / `Import an audio file and select Transcribe Audio to generate an English transcript.` | Toolbar hidden when empty | `TranscriptRenderer.tsx` |
| **Question Paper Panel** | `No document imported yet` | `Import an IELTS question paper to view it alongside your transcript.` | `Import Document` (`data-testid="import-document-btn"`) · `Supports PDF, DOCX and TXT` | `QuestionPanel.tsx` |
| **Sessions Dropdown** | `No saved sessions yet` | `Create a session to keep audio and question papers organized.` | Trigger button reads `Sessions`; terracotta `New Session` keycap | `SessionSwitcher.tsx` |

### 7.2 Loading, Persistent Error & Inline Confirmation Patterns

- **Loading & Honest Indeterminate Progress**:
  - `AudioDropzone.tsx`: `Loader2` spinner (`#E05A3A`), `Reading audio metadata...`, `2500ms` decode timeout guard.
  - `TranscriptionProgress.tsx`: Shows numeric `%` only when `progress > 0` from real backend events; otherwise renders `#E05A3A` `.animate-indeterminate` bar with tactile `Cancel` keycap.
  - `QuestionPanel.tsx`: `React.lazy` + `<Suspense>` `ViewerFallback` spinner (`border-t-[#E05A3A]`) for `PdfViewer` and `DocxViewer`.
- **Persistent Inline Error & Runtime Notices**:
  - Red `#FDF2F1`/`#FEF2F2` + `#C93B2B` banners for unsupported/corrupted audio, playback errors, blocked `.exe`/`.zip`/MZ/ELF documents, and transcription failures.
  - Amber `#FFFBEB` + `#B45309` banner + `Model unavailable` pill when backend reports missing Whisper model weights (`isMissingModelError()` in `App.tsx`).
  - Honest desktop runtime notices in `ModelMonitorPopover` (`Offline Engine`), `AudioFileCard` (browser preview transcription error), and `TranslationPopover` (`Translation Unavailable`).
- **Destructive Inline Confirmations (Zero `window.alert`/`confirm`/`prompt`)**:
  - `AudioFileCard.tsx`: Inline amber confirmation bar before replacing/removing audio when a transcript exists.
  - `SessionSwitcher.tsx`: In-place red `Delete` + tactile `Cancel` controls inside the session row.

---

## 8. Shared Component Inventory

Complete mapping of the frontend source tree (`index.html` + 39 files under `src/`):

### 8.1 Application Shell & Entry (`5 files`)
| Path | Responsibility |
| :--- | :--- |
| `index.html` | Document shell, `viewport-fit=cover`, `#F4F2ED` theme-color, matte espresso `#1D1C1A`/`#FAF8F5` inline SVG `IL` favicon, `#FDE7DF`/`#7C2D12` selection |
| `src/main.tsx` | React 19 root mount (`StrictMode`) |
| `src/vite-env.d.ts` | Vite client ambient TypeScript declarations |
| `src/app/App.css` | Tailwind v4 import, Figma Web × Subtle Lofree CSS tokens (`:root`), `.keycap-btn`/`.keycap-primary`, focus rings, warm scrollbars, safe-area & `.animate-indeterminate` |
| `src/app/App.tsx` | `48px` `#FAF8F5` header, split-pane layout (`50/50`, `28%–72%` Pointer-Event resizer, Flex `order` swap), `#FAF8F5`/`#ECE9E2` mobile bottom tabs, session cache & race-safe transcription orchestration |

### 8.2 Sessions & Model Monitor (`src/features/sessions/` — `5 files`)
| Path | Responsibility |
| :--- | :--- |
| `src/features/sessions/types.ts` | `LearningSession` (`snake_case` matching Rust), `SessionStatus`, `IeltsPart`, `SessionMetadata` |
| `src/features/sessions/api.ts` | UUID helpers, Tauri SQLite + `localStorage` session CRUD, honest model RAM status & preload/unload helpers |
| `src/features/sessions/SessionSwitcher.tsx` | Tactile header session popover: `P1..P4` recessed tray, terracotta `New Session` keycap, inline rename, inline delete confirmation, empty state |
| `src/features/sessions/ModelMonitorPopover.tsx` | Tactile model monitor pill (`0/2` or `Offline Engine`) and popover for Whisper ASR & OPUS-MT status/preload/unload |
| `src/features/sessions/index.ts` | Barrel exports |

### 8.3 Audio Import & Playback (`src/features/audio/` — `8 files`)
| Path | Responsibility |
| :--- | :--- |
| `src/features/audio/types.ts` | `AudioMetadata`, `AudioPlaybackState`, `PlaybackRate`, `TranscriptionActionState`, prop types |
| `src/features/audio/api.ts` | `BackendUnavailableError`, Web Audio + HTMLAudioElement decoder (2500ms timeout), SHA-256 hashing, Tauri `import_audio` and `import_audio_bytes` clients (`convertFileSrc` streaming), formatters |
| `src/features/audio/useAudioPlayback.ts` | Single `HTMLAudioElement` lifecycle, 60fps rAF time sync decoupled from volume/speed state, `canplay`/`timeupdate`/buffering cleanup |
| `src/features/audio/AudioDropzone.tsx` | Empty/replace drag-and-drop card, dynamic `@tauri-apps/plugin-dialog` import + Tauri `importAudioBytes` disk persistence for drag-drop/`<input type="file">`, browser Web Audio fallback |
| `src/features/audio/AudioFileCard.tsx` | Loaded audio metadata card, transcription status badge, terracotta primary `Transcribe Audio` keycap, inline Replace/Remove confirmation, error/missing-model banners |
| `src/features/audio/AudioPlayer.tsx` | `#E05A3A` scrubber bar/thumb with hover tooltip, tactile `±5s` & Mute keycaps, circular `#1D1C1A` Play/Pause keycap, `tabular-nums` clock, recessed `#ECE9E2` `0.75×–1.5×` speed tray, volume slider |
| `src/features/audio/AudioWorkspace.tsx` | Responsive container switching between `AudioDropzone` and `AudioFileCard` + `AudioPlayer` |
| `src/features/audio/index.ts` | Barrel exports |

### 8.4 Transcript & Synchronization (`src/features/transcript/` — `9 files`)
| Path | Responsibility |
| :--- | :--- |
| `src/features/transcript/types.ts` | `Transcript`, `Sentence`, `Word`, `FullScriptResponse`, `TimelineResponse`, job/progress/export types |
| `src/features/transcript/api.ts` | `BackendUnavailableError`, bidirectional `snake_case`/`camelCase` normalizers, transcription/transcript/export IPC wrappers |
| `src/features/transcript/utils/binarySearch.ts` | `O(log N)` active word/sentence/block binary search & timestamp helpers |
| `src/features/transcript/components/TranscriptRenderer.tsx` | Empty state, conditional toolbar (`Full Script \| Timeline` recessed tray, tactile Search/Auto-scroll/Export keycaps), portal `#E05A3A` `Translate` selection chip, `TranslationPopover` host |
| `src/features/transcript/components/FullScriptView.tsx` | Continuous editorial prose (`16px`, `leading-[1.8]`, `max-w-[70ch]`), acoustic-pause paragraphing, `#FDE7DF`/`#7C2D12` active fallback |
| `src/features/transcript/components/TimelineView.tsx` | Timed segment rows (`tabular-nums`), `#E05A3A` left border + `#FEF2EE/50` active row, silence badges, tactile `Translate` keycap |
| `src/features/transcript/components/WordSpan.tsx` | Zero-reflow karaoke word span (`bg-[#FDE7DF] text-[#7C2D12]`), text-selection click guard, click-to-seek & context translate |
| `src/features/transcript/components/TranscriptionProgress.tsx` | Real Tauri progress & `state-changed` event listener card, `#E05A3A` numeric or `.animate-indeterminate` bar, tactile `Cancel` keycap |
| `src/features/transcript/index.ts` | Barrel exports |

### 8.5 Contextual Translation (`src/features/translation/` — `5 files`)
| Path | Responsibility |
| :--- | :--- |
| `src/features/translation/types.ts` | `TranslationResponse`, `TranscriptTranslationResponse`, `IdiomMatch`, `ModelMemoryStatus`, `getIdiomMeanings` |
| `src/features/translation/api.ts` | `snake_case`/`camelCase` normalizers and IPC clients for `translate_text`, `translate_transcript`, `get_transcript_translation`, model status/preload/unload, cache clear |
| `src/features/translation/components/TranslationPopover.tsx` | Non-blocking floating card (`bottom-5 right-5`, Escape-dismissible) in warm `#FFFFFF`/`#E4E0D8`/`#FEF2EE`/`#E05A3A` palette with honest unavailable/error state |
| `src/features/translation/components/IdiomBadge.tsx` | Portal-rendered viewport-clamped IELTS idiom tooltip badge |
| `src/features/translation/index.ts` | Barrel exports |

### 8.6 Question Paper Viewer (`src/features/questions/` — `8 files`)
| Path | Responsibility |
| :--- | :--- |
| `src/features/questions/types.ts` | `DocumentMetadata`, `DocumentFormat`, `DocumentAnnotation`, `DocumentAnnotationInput` |
| `src/features/questions/api.ts` | `BackendUnavailableError`, `snake_case`/`camelCase` normalizers, all document/annotation IPC wrappers |
| `src/features/questions/components/QuestionPanel.tsx` | Empty state, drag-and-drop & extension/MZ/ELF security validation, dynamic `@tauri-apps/plugin-dialog` + HTML5 picker fallback, atomic `loadedContent` state, lazy `PdfViewer`/`DocxViewer` code-splitting |
| `src/features/questions/components/QuestionToolbar.tsx` | Dedicated scrollable `role="tablist"` row when multiple docs are open + `min-h-[44px]` `flex-wrap` controls row with tactile keycaps (PDF pagination, `50%–250%` zoom, Import, Remove) |
| `src/features/questions/components/TextViewer.tsx` | Centered `max-w-[70ch]` crisp `#FFFFFF` paper card (`15px × zoom`, `leading-[1.7]`) on `#F4F2ED` canvas |
| `src/features/questions/components/PdfViewer.tsx` | Lazy-loaded `pdfjs-dist` canvas renderer (bundled local worker, `ResizeObserver` auto-fit, block scroll zero left-edge clipping) |
| `src/features/questions/components/DocxViewer.tsx` | Lazy-loaded `docx-preview` renderer with `.docx-flow-root` responsive rules and clean CSS `zoom` (zero horizontal clipping) |
| `src/features/questions/index.ts` | Barrel exports (`PdfViewer` and `DocxViewer` intentionally lazy-imported directly by `QuestionPanel.tsx`) |
