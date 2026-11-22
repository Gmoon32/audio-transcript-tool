# IELTS Speaking Studio — Frontend Handoff Guide

## Welcome Frontend Engineers!

This guide explains how to connect your React, Vue, or Svelte components to the **IELTS Speaking Studio Core Engine** via Tauri 2 IPC commands and events.

**CRITICAL PRINCIPLE**: The frontend is responsible strictly for visual presentation, audio playback controls, and document viewing. All business logic, decoding, speech recognition, alignment, storage, and synchronization indexing run inside the Rust engine.

---

## 1. Importing Audio & Starting Transcription

When the user drops an audio file into the Left Panel:

```typescript
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// 1. Import and validate the audio file
const audioMeta = await invoke('import_audio', {
  filePath: '/path/to/user/recording.m4a',
});
console.log(`Loaded ${audioMeta.format} audio, duration: ${audioMeta.durationMs}ms`);

// 2. Listen to real-time transcription progress
const unlisten = await listen('transcription://progress', (event) => {
  const { jobId, progress, stage, message } = event.payload;
  updateProgressBar(progress * 100);
  setStatusText(`${stage}: ${message}`);
});

// 3. Start offline ASR inference
const job = await invoke('start_transcription', {
  audioId: audioMeta.id,
  options: {
    model: 'base.en', // or 'tiny.en'
    language: 'en',
    temperature: 0.0,
    enableDtw: true,
    spokenMode: 'PreserveSpoken', // 'PreserveSpoken' | 'ExpandCanonical'
  },
});

if (job.isCached) {
  console.log('Instant cache hit! Transcript is immediately ready.');
}
```

---

## 2. Rendering Transcript Views

Once transcription completes, the frontend can switch between **Full Script** and **Timeline** views without re-running ASR:

### Mode 1 — Full Script View
```typescript
const scriptData = await invoke('get_full_script', {
  transcriptId: currentTranscriptId,
});

// Render continuous paragraphs with sentence-level click handlers
return (
  <div className="full-script-container">
    {scriptData.sentences.map((sentence, idx) => (
      <span
        key={idx}
        className={activeSentenceIdx === idx ? 'sentence-highlight' : ''}
        onClick={() => seekAudioTo(sentence.startMs)}
      >
        {sentence.text}{' '}
      </span>
    ))}
  </div>
);
```

### Mode 2 — Timeline View
```typescript
const timelineData = await invoke('get_timeline', {
  transcriptId: currentTranscriptId,
});

// Render timestamp blocks with individual words
return (
  <div className="timeline-container">
    {timelineData.blocks.map((block) => (
      <div key={block.blockIndex} className="timeline-block">
        <span className="timestamp-badge">{block.formattedTime}</span>
        <div className="words-flow">
          {block.words.map((word) => (
            <span
              key={word.id}
              className={`word-token ${activeWordId === word.id ? 'word-active' : ''}`}
              onClick={() => seekAudioTo(word.startMs)}
            >
              {word.text}
            </span>
          ))}
        </div>
      </div>
    ))}
  </div>
);
```

---

## 3. High-Performance Word Highlighting at 60 FPS

Do **NOT** perform linear scans (`words.find(...)`) in React on every `timeupdate` or `requestAnimationFrame` tick. Call the backend binary search query:

```typescript
function onAudioTimeUpdate(currentTimeSeconds: number) {
  const timeMs = Math.round(currentTimeSeconds * 1000);

  invoke('get_word_at_time', {
    transcriptId: currentTranscriptId,
    timeMs: timeMs,
  }).then((sync) => {
    if (sync.isSilence) {
      clearHighlight();
    } else if (sync.currentWord) {
      highlightWord(sync.currentWord.index);
      highlightSentence(sync.currentSentence.index);
    }
  });
}
```

The backend executes a single $O(\log N)$ `partition_point` query (< 200 nanoseconds), returning the current word, sentence, and silence state with zero UI lag.

---

## 4. Seeking

When the user clicks a word or sentence in the transcript:

```typescript
// Seeking to word start
const targetMs = await invoke('seek_to_word', {
  transcriptId: currentTranscriptId,
  wordIndex: clickedWordIndex,
});
audioElement.currentTime = targetMs / 1000;

// Seeking to sentence start
const sentenceStartMs = await invoke('seek_to_sentence', {
  transcriptId: currentTranscriptId,
  sentenceIndex: clickedSentenceIndex,
});
audioElement.currentTime = sentenceStartMs / 1000;
```

---

## 5. Right Panel: IELTS Question Documents

Documents are stored safely by the backend. The frontend handles visual rendering using `pdfjs-dist` or `docx-preview`:

```typescript
// 1. Import question document (PDF, DOCX, or TXT)
const docMeta = await invoke('import_document', {
  filePath: '/path/to/ielts_speaking_cuecard.pdf',
});

console.log(`Document imported: ${docMeta.fileName}, pages: ${docMeta.pageCount}`);

// 2. Associate with study session
await invoke('save_learning_session', {
  session: {
    id: currentSessionId,
    title: 'Speaking Part 2 Practice',
    audioId: audioMeta.id,
    transcriptId: currentTranscriptId,
    documentIds: [docMeta.id],
  },
});
```

---

## 6. Exporting Transcripts

```typescript
// Export to SRT subtitle file
await invoke('export_transcript', {
  transcriptId: currentTranscriptId,
  format: 'Srt', // 'Txt' | 'Json' | 'Srt' | 'Vtt'
  outputPath: 'D:/Study/MySpeakingTranscript.srt',
});
```
