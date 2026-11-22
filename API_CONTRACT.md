# IELTS Speaking Studio — API Contract & IPC Specification

This document defines the Tauri 2 IPC commands, payloads, events, and error codes exposed by the backend to the frontend.

All payloads are serializable JSON structs with camelCase or snake_case conventions matching TypeScript expectations.

---

## 1. IPC Commands Overview

| Command | Description | Synchronous / Async |
|---|---|---|
| `import_audio` | Validates and decodes input audio, returning normalized metadata | Async |
| `start_transcription` | Enqueues an offline ASR transcription job | Async |
| `get_transcription_status` | Returns current progress and state of an active job | Async |
| `cancel_transcription` | Cooperatively cancels an in-progress transcription job | Async |
| `get_transcript` | Retrieves a full versioned transcript by ID | Async |
| `get_full_script` | Formats transcript into continuous Full Script reading view | Async |
| `get_timeline` | Formats transcript into timestamped Timeline block view | Async |
| `get_word_at_time` | High-speed $O(\log N)$ binary search lookup for active word at playback time $t$ | Async |
| `seek_to_word` | Returns exact start timestamp (ms) for a target word index | Async |
| `seek_to_sentence` | Returns exact start timestamp (ms) for a target sentence index | Async |
| `import_document` | Validates, stores, and registers an IELTS question document (PDF/DOCX/TXT) | Async |
| `get_document_metadata` | Retrieves metadata and page/word counts for a stored document | Async |
| `list_learning_sessions` | Lists all persisted learning study sessions | Async |
| `save_learning_session` | Persists or updates a session associating audio, transcript, and documents | Async |
| `delete_learning_session` | Deletes a study session and unlinks associated assets | Async |
| `export_transcript` | Exports transcript in standard format (`txt`, `json`, `srt`, `vtt`) | Async |

---

## 2. Command Details & Payloads

### 2.1 `import_audio`
**Request Payload:**
```json
{
  "filePath": "C:/Recordings/ielts_part2_practice.wav"
}
```
**Response Payload:**
```json
{
  "id": "e7b0a88b-1b2c-4e89-a21b-839556a31c1a",
  "fileName": "ielts_part2_practice.wav",
  "format": "Wav",
  "durationMs": 124500,
  "sampleRate": 44100,
  "channels": 2,
  "fileSizeBytes": 21956784,
  "sha256": "3a7b9c1d2e...",
  "createdAt": "2026-11-22T21:30:00Z"
}
```

---

### 2.2 `start_transcription`
**Request Payload:**
```json
{
  "audioId": "e7b0a88b-1b2c-4e89-a21b-839556a31c1a",
  "options": {
    "model": "base.en",
    "language": "en",
    "temperature": 0.0,
    "enableDtw": true,
    "spokenMode": "PreserveSpoken"
  }
}
```
**Response Payload:**
```json
{
  "jobId": "f90c3710-5e3b-410a-8bf8-8097d65b7965",
  "status": "Queued",
  "isCached": false
}
```
*Note: If identical audio and settings were previously transcribed, `isCached` is `true`, `status` is `Completed`, and the transcript ID is returned immediately without re-running inference.*

---

### 2.3 `get_transcription_status`
**Request Payload:**
```json
{
  "jobId": "f90c3710-5e3b-410a-8bf8-8097d65b7965"
}
```
**Response Payload:**
```json
{
  "jobId": "f90c3710-5e3b-410a-8bf8-8097d65b7965",
  "status": "Running",
  "progress": 0.65,
  "stage": "Inferring",
  "message": "Processing audio segment 14/22",
  "transcriptId": null,
  "error": null,
  "updatedAt": "2026-11-22T21:31:12Z"
}
```

---

### 2.4 `get_word_at_time` (Playhead Sync)
Executed on audio player time updates (up to 60 FPS) with $O(\log N)$ binary search lookup.
**Request Payload:**
```json
{
  "transcriptId": "48f3c70e-1102-4d0c-83b6-2f08a9f47021",
  "timeMs": 1420
}
```
**Response Payload:**
```json
{
  "timeMs": 1420,
  "isSilence": false,
  "currentWord": {
    "index": 4,
    "text": "supermarket",
    "startMs": 1200,
    "endMs": 1850,
    "confidence": 0.94,
    "status": "AcousticAligned"
  },
  "currentSentence": {
    "index": 0,
    "text": "I wanna go to the supermarket to buy something new.",
    "startMs": 0,
    "endMs": 2800
  },
  "currentSegmentIndex": 0,
  "nextWordStartMs": 1850
}
```

---

### 2.5 `get_full_script` (Mode 1)
**Response Payload:**
```json
{
  "transcriptId": "48f3c70e-1102-4d0c-83b6-2f08a9f47021",
  "fullText": "I wanna go to the supermarket to buy something new. Oh, that is a good choice.",
  "sentences": [
    {
      "index": 0,
      "text": "I wanna go to the supermarket to buy something new.",
      "startMs": 0,
      "endMs": 2800,
      "wordCount": 10
    },
    {
      "index": 1,
      "text": "Oh, that is a good choice.",
      "startMs": 3200,
      "endMs": 4900,
      "wordCount": 6
    }
  ]
}
```

---

### 2.6 `get_timeline` (Mode 2)
**Response Payload:**
```json
{
  "transcriptId": "48f3c70e-1102-4d0c-83b6-2f08a9f47021",
  "blocks": [
    {
      "blockIndex": 0,
      "formattedTime": "[00:00 - 00:02]",
      "startMs": 0,
      "endMs": 2800,
      "text": "I wanna go to the supermarket to buy something new.",
      "words": [
        { "id": "w1", "text": "I", "startMs": 0, "endMs": 180 },
        { "id": "w2", "text": "wanna", "startMs": 180, "endMs": 520 },
        { "id": "w3", "text": "go", "startMs": 520, "endMs": 750 }
      ]
    }
  ]
}
```

---

### 2.7 `import_document`
**Request Payload:**
```json
{
  "filePath": "C:/Documents/ielts_speaking_part2_topic_cuecard.pdf"
}
```
**Response Payload:**
```json
{
  "id": "b304c4f9-2c70-4d37-8f55-15a95d7b5f5d",
  "fileName": "ielts_speaking_part2_topic_cuecard.pdf",
  "fileType": "Pdf",
  "fileSizeBytes": 451200,
  "pageCount": 3,
  "paragraphCount": 14,
  "storagePath": "documents/b304c4f9_ielts_speaking_part2_topic_cuecard.pdf",
  "createdAt": "2026-11-22T21:32:00Z"
}
```

---

### 2.8 `export_transcript`
**Request Payload:**
```json
{
  "transcriptId": "48f3c70e-1102-4d0c-83b6-2f08a9f47021",
  "format": "Srt",
  "outputPath": "C:/Exports/ielts_response.srt"
}
```
**Response Payload:**
```json
{
  "success": true,
  "format": "Srt",
  "outputPath": "C:/Exports/ielts_response.srt",
  "bytesWritten": 1240
}
```

---

## 3. Background Events

The backend emits real-time events over Tauri's event bus:

### Event: `transcription://progress`
**Payload:**
```json
{
  "jobId": "f90c3710-5e3b-410a-8bf8-8097d65b7965",
  "progress": 0.45,
  "stage": "Inferring",
  "message": "Transcribing speech segment...",
  "updatedAt": "2026-11-22T21:31:10Z"
}
```

---

## 4. Error Handling and Codes

Errors are returned as standard JSON error responses:
```json
{
  "error": {
    "code": "AUDIO_CORRUPTED",
    "message": "File header contains invalid chunk size",
    "details": "RIFF chunk specifies 0 bytes"
  }
}
```

**Standard Error Codes:**
- `AUDIO_UNSUPPORTED_FORMAT`: File magic bytes do not match supported codecs (WAV, MP3, AAC, FLAC).
- `AUDIO_CORRUPTED`: Bitstream parsing failed or truncated stream.
- `AUDIO_FILE_TOO_LARGE`: Audio exceeds safety limits.
- `TRANSCRIPTION_MODEL_NOT_FOUND`: Specified Whisper model not found at configured path.
- `TRANSCRIPTION_CANCELLED`: Job cancelled cooperatively.
- `DOCUMENT_INVALID_FORMAT`: Magic bytes do not match PDF, DOCX, or UTF-8 text.
- `DOCUMENT_PATH_TRAVERSAL`: Attempt to access path outside application boundary.
- `STORAGE_BUSY`: Database lock busy timeout.
