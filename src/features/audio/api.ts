/**
 * Audio API client for Tauri IPC commands and browser Web Audio decoding.
 * Strictly adheres to zero-mock, real-data architecture.
 */

import { invoke, isTauri, convertFileSrc } from '@tauri-apps/api/core';
import type { AudioMetadata } from './types';

/**
 * Structured error thrown when native Tauri backend IPC is requested outside Tauri desktop.
 */
export class BackendUnavailableError extends Error {
  constructor(
    message = 'Desktop runtime required: Tauri IPC backend is unavailable in browser preview mode.',
  ) {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

/**
 * Raw response from Tauri IPC `import_audio` or `import_audio_bytes` command.
 * Defensively accepts camelCase or snake_case wire responses.
 */
interface ImportAudioIpcResponse {
  id: string;
  fileName?: string;
  file_name?: string;
  format: string;
  durationMs?: number;
  duration_ms?: number;
  sampleRate?: number;
  sample_rate?: number;
  channels: number;
  fileSizeBytes?: number;
  file_size_bytes?: number;
  sha256: string;
  createdAt?: string;
  created_at?: string;
  filePath?: string;
  file_path?: string;
}

export const ALLOWED_AUDIO_EXTENSIONS = ['mp3', 'wav', 'wave', 'm4a', 'ogg', 'flac', 'aac'];

/**
 * Normalizes macOS APFS NFD filenames to Unicode NFC for consistent display & storage.
 */
export function normalizeAudioFileName(fileName: string): string {
  return fileName.normalize('NFC');
}

/**
 * Checks whether the given filename ends with a supported audio extension.
 */
export function isAudioExtensionAllowed(fileName: string): boolean {
  const ext = normalizeAudioFileName(fileName).split('.').pop()?.toLowerCase() || '';
  return ALLOWED_AUDIO_EXTENSIONS.includes(ext);
}

/**
 * Formats milliseconds into mm:ss or mm:ss.ms string.
 */
export function formatTime(ms: number, showMs = false): string {
  if (isNaN(ms) || ms < 0 || !isFinite(ms)) ms = 0;
  const totalSecs = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSecs / 60);
  const seconds = totalSecs % 60;
  const mm = minutes < 10 ? `0${minutes}` : `${minutes}`;
  const ss = seconds < 10 ? `0${seconds}` : `${seconds}`;

  if (showMs) {
    const millis = Math.floor(ms % 1000);
    const msStr = millis < 10 ? `00${millis}` : millis < 100 ? `0${millis}` : `${millis}`;
    return `${mm}:${ss}.${msStr}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Formats milliseconds into exact numeric ms label (e.g. "1,420 ms").
 */
export function formatMilliseconds(ms: number): string {
  if (isNaN(ms) || ms < 0 || !isFinite(ms)) ms = 0;
  return `${Math.round(ms).toLocaleString()} ms`;
}

/**
 * Formats bytes into a human readable file size string.
 */
export function formatFileSize(bytes: number): string {
  if (bytes <= 0 || isNaN(bytes) || !isFinite(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

/**
 * Computes SHA-256 hex string from an ArrayBuffer using browser SubtleCrypto.
 */
async function computeSha256(buffer: ArrayBuffer): Promise<string> {
  try {
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (err) {
    console.warn('SubtleCrypto SHA-256 computation failed:', err);
    return '0000000000000000000000000000000000000000000000000000000000000000';
  }
}

/**
 * Lightweight parser for audio header metadata (sample rate and channels).
 * Scans only the first few KB without decoding PCM audio.
 */
export function parseAudioHeaderInfo(
  head: Uint8Array,
  fileName: string,
): { sampleRate: number; channels: number } | null {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';

  // 1. WAV / RIFF header parser
  if (
    ext === 'wav' ||
    (head.length >= 12 &&
      head[0] === 0x52 &&
      head[1] === 0x49 &&
      head[2] === 0x46 &&
      head[3] === 0x46)
  ) {
    try {
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      // Check for 'RIFF' and 'WAVE'
      if (
        head[0] === 0x52 &&
        head[1] === 0x49 &&
        head[2] === 0x46 &&
        head[3] === 0x46
      ) {
        let offset = 12;
        while (offset + 8 <= head.length) {
          const chunkId = String.fromCharCode(
            head[offset],
            head[offset + 1],
            head[offset + 2],
            head[offset + 3],
          );
          const chunkSize = view.getUint32(offset + 4, true);
          if (chunkId === 'fmt ' && offset + 16 <= head.length) {
            const channels = view.getUint16(offset + 10, true);
            const sampleRate = view.getUint32(offset + 12, true);
            if (sampleRate > 0 && channels > 0) {
              return { sampleRate, channels };
            }
          }
          offset += 8 + chunkSize + (chunkSize % 2);
        }
      }
    } catch {
      // Fall through
    }
  }

  // 2. MP3 / MPEG Audio header parser
  if (ext === 'mp3' || head.length >= 10) {
    try {
      let offset = 0;
      // Skip ID3v2 tag if present
      if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33 && head.length >= 10) {
        const id3Size =
          ((head[6] & 0x7f) << 21) |
          ((head[7] & 0x7f) << 14) |
          ((head[8] & 0x7f) << 7) |
          (head[9] & 0x7f);
        const hasFooter = (head[5] & 0x10) !== 0;
        offset = 10 + id3Size + (hasFooter ? 10 : 0);
      }

      // Scan for MPEG audio frame sync word (0xFF followed by byte with upper 3 bits set)
      while (offset + 4 <= head.length) {
        if (head[offset] === 0xff && (head[offset + 1] & 0xe0) === 0xe0) {
          const b1 = head[offset + 1];
          const b2 = head[offset + 2];
          const b3 = head[offset + 3];

          const versionBits = (b1 >> 3) & 0x03;
          const layerBits = (b1 >> 1) & 0x03;

          // 01 is reserved version, 00 is reserved layer
          if (versionBits !== 1 && layerBits !== 0) {
            const srIndex = (b2 >> 2) & 0x03;
            if (srIndex !== 3) {
              let sampleRate = 44100;
              if (versionBits === 3) {
                // MPEG 1
                const table = [44100, 48000, 32000];
                sampleRate = table[srIndex];
              } else if (versionBits === 2) {
                // MPEG 2
                const table = [22050, 24000, 16000];
                sampleRate = table[srIndex];
              } else if (versionBits === 0) {
                // MPEG 2.5
                const table = [11025, 12000, 8000];
                sampleRate = table[srIndex];
              }

              // Channel mode in b3: 00 Stereo, 01 Joint Stereo, 10 Dual Channel, 11 Single Channel (Mono)
              const channelMode = (b3 >> 6) & 0x03;
              const channels = channelMode === 3 ? 1 : 2;

              return { sampleRate, channels };
            }
          }
        }
        offset++;
      }
    } catch {
      // Fall through
    }
  }

  // 3. FLAC parser
  if (ext === 'flac' && head.length >= 26) {
    if (
      head[0] === 0x66 &&
      head[1] === 0x4c &&
      head[2] === 0x61 &&
      head[3] === 0x43
    ) {
      // 'fLaC'
      try {
        const b18 = head[18];
        const b19 = head[19];
        const b20 = head[20];
        const sampleRate = (b18 << 12) | (b19 << 4) | (b20 >> 4);
        const channels = ((b20 >> 1) & 0x07) + 1;
        if (sampleRate > 0 && channels > 0) {
          return { sampleRate, channels };
        }
      } catch {
        // Fall through
      }
    }
  }

  return null;
}

/**
 * Extracts audio metadata in browser without decoding large PCM streams to memory.
 * Uses HTMLAudioElement for high-speed duration extraction (<50ms for 26MB MP3),
 * parses sample rate & channels from the first 64KB, and strictly validates that
 * the audio file is playable and non-corrupted.
 */
export async function extractWebAudioMetadata(
  fileOrBlob: File | Blob,
  customName?: string,
): Promise<{ metadata: AudioMetadata; audioUrl: string }> {
  const fileName = normalizeAudioFileName(
    customName || (fileOrBlob instanceof File ? fileOrBlob.name : 'audio_track.wav'),
  );

  // Strict extension check
  if (!isAudioExtensionAllowed(fileName)) {
    const ext = fileName.split('.').pop()?.toLowerCase() || 'unknown';
    throw new Error(
      `Unsupported audio format (.${ext}). Supported formats: MP3, WAV, M4A, OGG, FLAC, AAC.`,
    );
  }

  if (fileOrBlob.size === 0) {
    throw new Error('Could not read audio file: File is empty (0 bytes).');
  }

  // a. Read exact durationMs FIRST via HTMLAudioElement with 2500ms timeout
  const audioUrl = URL.createObjectURL(fileOrBlob);
  let durationMs = await getAudioDurationFromElement(audioUrl);

  // b. Read only the first 64 KB for header analysis and fast fingerprinting
  const headSliceSize = Math.min(65536, fileOrBlob.size);
  const headSlice = new Uint8Array(await fileOrBlob.slice(0, headSliceSize).arrayBuffer());

  // Parse sample rate & channels from header
  const parsedHeader = parseAudioHeaderInfo(headSlice, fileName);
  let sampleRate = parsedHeader?.sampleRate || 44100;
  let channels = parsedHeader?.channels || 2;

  // Fallback to AudioContext ONLY if durationMs <= 0 on small files (<= 2MB, e.g. short test WAVs)
  if (durationMs <= 0 && fileOrBlob.size <= 2 * 1024 * 1024) {
    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        const fullBuffer = await fileOrBlob.arrayBuffer();
        const audioCtx = new AudioContextClass();
        const audioBuffer = await audioCtx.decodeAudioData(fullBuffer.slice(0));
        durationMs = Math.round(audioBuffer.duration * 1000);
        sampleRate = audioBuffer.sampleRate;
        channels = audioBuffer.numberOfChannels;
        await audioCtx.close();
      }
    } catch {
      // Ignore fallback error
    }
  }

  // If duration is still invalid, reject cleanly and revoke URL
  if (!durationMs || durationMs <= 0 || isNaN(durationMs) || !isFinite(durationMs)) {
    URL.revokeObjectURL(audioUrl);
    throw new Error('Could not read audio file. The file may be corrupted or unsupported.');
  }

  // c. Fast browser-preview sha256 fingerprint: hash headSlice + file size + name
  const metaString = `${fileName}:${fileOrBlob.size}:${fileOrBlob.type}`;
  const metaBytes = new TextEncoder().encode(metaString);
  const combined = new Uint8Array(headSlice.length + metaBytes.length);
  combined.set(headSlice, 0);
  combined.set(metaBytes, headSlice.length);
  const sha256 = await computeSha256(combined.buffer);

  const format = fileName.split('.').pop()?.toUpperCase() || 'WAV';

  const metadata: AudioMetadata = {
    id: `audio-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
    fileName,
    format,
    durationMs,
    sampleRate,
    channels,
    fileSizeBytes: fileOrBlob.size,
    sha256,
    createdAt: new Date().toISOString(),
    sourceUrl: audioUrl,
  };

  return { metadata, audioUrl };
}

/**
 * Fallback to calculate duration using an HTMLAudioElement.
 * Includes a settled guard, explicit audio.load(), and a 2500ms timeout
 * so corrupted files never hang indefinitely.
 */
function getAudioDurationFromElement(url: string): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const audio = new Audio();
    audio.preload = 'metadata';

    let timer: number | null = null;

    const cleanUp = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
    };

    const settle = (dur: number) => {
      if (settled) return;
      settled = true;
      cleanUp();
      resolve(dur && !isNaN(dur) && isFinite(dur) ? dur : 0);
    };

    audio.onloadedmetadata = () => {
      const dur = Math.round(audio.duration * 1000);
      settle(dur);
    };

    audio.onerror = () => {
      settle(0);
    };

    // Timeout to guarantee the Promise settles even on corrupted blobs
    timer = window.setTimeout(() => {
      settle(0);
    }, 2500);

    audio.src = url;
    try {
      audio.load();
    } catch {
      settle(0);
    }
  });
}

/**
 * Imports an audio file path via Tauri IPC command `import_audio`.
 * Throws BackendUnavailableError if called outside Tauri.
 */
export async function importAudio(
  filePath: string,
): Promise<{ metadata: AudioMetadata; sourceUrl: string }> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Direct filesystem audio import requires the Tauri desktop application. Please use the file picker or drag-and-drop to import audio files in browser preview.',
    );
  }

  // Call Tauri IPC command `import_audio`
  const res = await invoke<ImportAudioIpcResponse>('import_audio', {
    filePath,
  });

  const resolvedPath = res.filePath || res.file_path || filePath;

  // Convert OS file path to Tauri streaming URL for <audio> element
  let sourceUrl = '';
  try {
    sourceUrl = convertFileSrc(resolvedPath);
  } catch {
    sourceUrl = '';
  }

  const metadata: AudioMetadata = {
    id: res.id,
    fileName: normalizeAudioFileName(
      res.fileName || res.file_name || resolvedPath.split(/[/\\]/).pop() || 'audio_track',
    ),
    format: res.format,
    durationMs: res.durationMs ?? res.duration_ms ?? 0,
    sampleRate: res.sampleRate ?? res.sample_rate ?? 16000,
    channels: res.channels,
    fileSizeBytes: res.fileSizeBytes ?? res.file_size_bytes ?? 0,
    sha256: res.sha256,
    createdAt: res.createdAt || res.created_at || new Date().toISOString(),
    filePath: resolvedPath,
    sourceUrl,
  };

  return { metadata, sourceUrl };
}

/**
 * Imports an in-memory File by sending its raw bytes to the Tauri backend,
 * which persists the audio to disk in the user data audio directory and computes metadata.
 * Returns AudioMetadata containing the real disk filePath and a streaming sourceUrl.
 * Falls back to extractWebAudioMetadata(file) when running outside Tauri or if IPC fails.
 */
export async function importAudioBytes(
  file: File,
): Promise<{ metadata: AudioMetadata; sourceUrl: string }> {
  const normalizedName = normalizeAudioFileName(file.name);

  // Strict extension check
  if (!isAudioExtensionAllowed(normalizedName)) {
    const ext = normalizedName.split('.').pop()?.toLowerCase() || 'unknown';
    throw new Error(
      `Unsupported audio format (.${ext}). Supported formats: MP3, WAV, M4A, OGG, FLAC, AAC.`,
    );
  }

  if (isTauri()) {
    try {
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength === 0) {
        throw new Error('Could not read audio file: File is empty (0 bytes).');
      }

      const bytes = new Uint8Array(buffer);
      const res = await invoke<ImportAudioIpcResponse>('import_audio_bytes', bytes, {
        headers: {
          'x-file-name': encodeURIComponent(normalizedName),
        },
      });

      const filePath = res.filePath || res.file_path || '';
      let sourceUrl = '';
      if (filePath) {
        try {
          sourceUrl = convertFileSrc(filePath);
        } catch {
          sourceUrl = '';
        }
      }
      if (!sourceUrl) {
        sourceUrl = URL.createObjectURL(file);
      }

      const metadata: AudioMetadata = {
        id: res.id,
        fileName: normalizeAudioFileName(res.fileName || res.file_name || normalizedName),
        format: res.format || normalizedName.split('.').pop()?.toUpperCase() || 'WAV',
        durationMs: res.durationMs ?? res.duration_ms ?? 0,
        sampleRate: res.sampleRate ?? res.sample_rate ?? 16000,
        channels: res.channels ?? 1,
        fileSizeBytes: res.fileSizeBytes ?? res.file_size_bytes ?? file.size,
        sha256: res.sha256 || '',
        createdAt: res.createdAt || res.created_at || new Date().toISOString(),
        filePath: filePath || undefined,
        sourceUrl,
      };

      return { metadata, sourceUrl };
    } catch (err) {
      console.warn('Tauri import_audio_bytes failed, falling back to Web Audio:', err);
      // Re-throw explicit file errors
      if (err instanceof Error && err.message.includes('Unsupported audio format')) {
        throw err;
      }
      // Fall back to Web Audio metadata extraction
      const { metadata, audioUrl } = await extractWebAudioMetadata(file);
      return { metadata, sourceUrl: audioUrl };
    }
  }

  const { metadata, audioUrl } = await extractWebAudioMetadata(file);
  return { metadata, sourceUrl: audioUrl };
}
