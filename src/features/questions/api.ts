/**
 * Tauri 2 IPC client for IELTS Listening Question Documents, Annotations, and Revisions.
 * Normalizes Rust snake_case / camelCase payloads and throws explicit errors when desktop
 * backend operations are unavailable outside Tauri.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  DocumentAnnotation,
  DocumentAnnotationInput,
  DocumentFormat,
  DocumentMetadata,
} from './types.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BackendUnavailableError extends Error {
  constructor(message = 'This operation requires the Tauri desktop runtime.') {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

export const isValidUuid = (value?: string | null): value is string =>
  typeof value === 'string' && UUID_REGEX.test(value);

export const isTauriEnvironment = (): boolean => {
  return isTauri();
};

// ---------------------------------------------------------------------------
// Wire Normalization Helpers (Rust snake_case <-> camelCase <-> TS Types)
// ---------------------------------------------------------------------------

interface RawDocumentPayload {
  id: string;
  sessionId?: string | null;
  session_id?: string | null;
  originalFilename?: string;
  original_filename?: string;
  fileName?: string;
  file_name?: string;
  storedFilename?: string;
  stored_filename?: string;
  storagePath?: string;
  storage_path?: string;
  mimeType?: string;
  mime_type?: string;
  format?: string;
  fileType?: string;
  file_type?: string;
  fileSizeBytes?: number;
  file_size_bytes?: number;
  fileHash?: string;
  file_hash?: string;
  pageCount?: number | null;
  page_count?: number | null;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string | null;
  updated_at?: string | null;
}

interface RawDocumentAnnotation {
  id: string;
  document_id?: string;
  documentId?: string;
  page_number?: number;
  pageNumber?: number;
  annotation_type?: string;
  annotationType?: string;
  data_json?: string;
  dataJson?: string;
  created_at?: string;
  createdAt?: string;
  updated_at?: string;
  updatedAt?: string;
}

function normalizeDocumentFormat(rawFormat?: string, filename?: string): DocumentFormat {
  const candidate = (rawFormat || '').trim().toLowerCase();
  if (candidate === 'pdf') return 'Pdf';
  if (candidate === 'docx') return 'Docx';
  if (candidate === 'txt' || candidate === 'text' || candidate === 'md') return 'Txt';

  const lowerName = (filename || '').normalize('NFC').toLowerCase();
  if (lowerName.endsWith('.pdf')) return 'Pdf';
  if (lowerName.endsWith('.docx')) return 'Docx';
  if (lowerName.endsWith('.txt') || lowerName.endsWith('.text') || lowerName.endsWith('.md')) {
    return 'Txt';
  }
  return 'Unknown';
}

function defaultMimeForFormat(format: DocumentFormat): string {
  switch (format) {
    case 'Pdf':
    case 'pdf':
      return 'application/pdf';
    case 'Docx':
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'Txt':
    case 'txt':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

export function normalizeDocumentMetadata(
  raw: RawDocumentPayload,
  fallbackSessionId?: string | null,
): DocumentMetadata {
  const originalFilename = (
    raw.originalFilename ??
    raw.original_filename ??
    raw.fileName ??
    raw.file_name ??
    'Untitled_Document'
  ).normalize('NFC');

  const storedFilename = (
    raw.storedFilename ??
    raw.stored_filename ??
    raw.storagePath ??
    raw.storage_path ??
    originalFilename
  ).normalize('NFC');

  const format = normalizeDocumentFormat(
    raw.format ?? raw.fileType ?? raw.file_type,
    originalFilename,
  );

  return {
    id: raw.id,
    sessionId: raw.sessionId ?? raw.session_id ?? fallbackSessionId ?? null,
    originalFilename,
    storedFilename,
    mimeType: raw.mimeType ?? raw.mime_type ?? defaultMimeForFormat(format),
    format,
    fileSizeBytes: raw.fileSizeBytes ?? raw.file_size_bytes ?? 0,
    fileHash: raw.fileHash ?? raw.file_hash ?? '',
    pageCount: raw.pageCount ?? raw.page_count ?? null,
    createdAt: raw.createdAt ?? raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updatedAt ?? raw.updated_at ?? null,
  };
}

function normalizeDocumentAnnotation(
  raw: RawDocumentAnnotation,
  fallbackDocumentId: string,
): DocumentAnnotation {
  let extraData: {
    color?: string;
    geometry?: DocumentAnnotation['geometry'];
    contentText?: string;
    author?: string;
  } = {};

  const rawDataJson = raw.dataJson ?? raw.data_json;
  if (rawDataJson) {
    try {
      extraData = JSON.parse(rawDataJson);
    } catch {
      // Fallback for invalid JSON payload
    }
  }

  return {
    id: raw.id,
    documentId: raw.documentId ?? raw.document_id ?? fallbackDocumentId,
    pageNumber: raw.pageNumber ?? raw.page_number ?? 1,
    annotationType: (raw.annotationType ??
      raw.annotation_type ??
      'Highlight') as DocumentAnnotation['annotationType'],
    color: extraData.color || '#fef08a',
    geometry: extraData.geometry || {},
    contentText: extraData.contentText,
    author: extraData.author,
    createdAt: raw.createdAt ?? raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updatedAt ?? raw.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Document Content & Metadata IPC Functions
// ---------------------------------------------------------------------------

/**
 * Reads binary content of a stored document.
 * Handles both Tauri v2 raw binary Response (ArrayBuffer / Uint8Array)
 * and fallback JSON number[] responses.
 * Returns Uint8Array ready for pdfjs-dist or docx-preview.
 */
export async function readDocumentContent(documentId: string): Promise<Uint8Array> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Reading stored documents requires the Tauri desktop app.');
  }
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document identifier.');
  }

  const rawBytes = await invoke<ArrayBuffer | Uint8Array | number[]>('read_document_content', {
    documentId,
  });

  if (rawBytes instanceof Uint8Array) {
    return rawBytes;
  }
  if (rawBytes instanceof ArrayBuffer) {
    return new Uint8Array(rawBytes);
  }
  return new Uint8Array(rawBytes);
}

/**
 * Reads plain text content of a stored TXT document.
 */
export async function readDocumentText(documentId: string): Promise<string> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Reading stored text documents requires the Tauri desktop app.');
  }
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document identifier.');
  }

  return await invoke<string>('read_document_text', {
    documentId,
  });
}

/**
 * Saves edited plain text for a stored document.
 */
export async function saveDocumentText(
  documentId: string,
  content: string,
  summary?: string,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Saving document revisions requires the Tauri desktop app.');
  }
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document identifier.');
  }

  const raw = await invoke<RawDocumentPayload>('save_document_text', {
    documentId,
    content,
    summary,
  });
  return normalizeDocumentMetadata(raw);
}

/**
 * Saves modified binary bytes for a stored document via Tauri v2 raw binary IPC.
 * Passes `x-document-id` (and optional URI-encoded `x-summary`) in request headers.
 */
export async function saveDocumentBytes(
  documentId: string,
  bytes: Uint8Array | number[],
  summary?: string,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Saving binary documents requires the Tauri desktop app.');
  }
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document identifier.');
  }

  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const headers: Record<string, string> = {
    'x-document-id': documentId,
  };
  if (summary !== undefined && summary.length > 0) {
    headers['x-summary'] = encodeURIComponent(summary);
  }

  const raw = await invoke<RawDocumentPayload>('save_document_bytes', payload, {
    headers,
  });
  return normalizeDocumentMetadata(raw);
}

/**
 * Retrieves persisted visual annotations for a document.
 */
export async function getDocumentAnnotations(
  documentId: string,
): Promise<DocumentAnnotation[]> {
  if (!isTauri() || !isValidUuid(documentId)) {
    return [];
  }

  const rawList = await invoke<RawDocumentAnnotation[]>('get_document_annotations', {
    documentId,
  });

  return (rawList || []).map((raw) => normalizeDocumentAnnotation(raw, documentId));
}

/**
 * Saves or updates visual annotations for a document.
 */
export async function saveDocumentAnnotations(
  documentId: string,
  annotations: DocumentAnnotationInput[],
): Promise<DocumentAnnotation[]> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Saving annotations requires the Tauri desktop app.');
  }
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document identifier.');
  }

  // Rust `DocumentAnnotationInput` uses default serde snake_case fields
  const wirePayload = annotations.map((a) => ({
    id: isValidUuid(a.id) ? a.id : null,
    document_id: documentId,
    page_number: a.pageNumber,
    annotation_type: a.annotationType,
    data_json: JSON.stringify({
      color: a.color,
      geometry: a.geometry,
      contentText: a.contentText,
      author: a.author,
    }),
  }));

  const savedRaw = await invoke<RawDocumentAnnotation[]>('save_document_annotations', {
    documentId,
    annotations: wirePayload,
  });

  return (savedRaw || []).map((raw) => normalizeDocumentAnnotation(raw, documentId));
}

/**
 * Imports a new IELTS question document from disk into safe storage.
 */
export async function importDocument(
  filePath: string,
  sessionId?: string | null,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    throw new BackendUnavailableError('Importing documents by filesystem path requires the Tauri desktop app.');
  }

  const validSessionId = isValidUuid(sessionId) ? sessionId : null;
  const raw = await invoke<RawDocumentPayload>('import_document', {
    filePath,
    sessionId: validSessionId,
  });

  return normalizeDocumentMetadata(raw, validSessionId);
}

/**
 * Imports a question document via Tauri v2 raw binary IPC (for <input type="file"> and drag-drop).
 */
export async function importDocumentBytes(
  file: File,
  sessionId?: string | null,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Persisting imported documents requires the Tauri desktop app.',
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const validSessionId = isValidUuid(sessionId) ? sessionId : null;
  const normalizedFilename = file.name.normalize('NFC');
  const headers: Record<string, string> = {
    'x-file-name': encodeURIComponent(normalizedFilename),
  };
  if (validSessionId) {
    headers['x-session-id'] = validSessionId;
  }

  const raw = await invoke<RawDocumentPayload>('import_document_bytes', bytes, {
    headers,
  });

  return normalizeDocumentMetadata(raw, validSessionId);
}

/**
 * Attaches an already-imported document to a learning session in SQLite storage.
 */
export async function attachDocumentToSession(
  documentId: string,
  sessionId: string,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    throw new BackendUnavailableError(
      'Attaching documents to a session requires the Tauri desktop app.',
    );
  }
  if (!isValidUuid(documentId) || !isValidUuid(sessionId)) {
    throw new Error('Invalid document or session identifier.');
  }

  const raw = await invoke<RawDocumentPayload>('attach_document_to_session', {
    documentId,
    sessionId,
  });

  return normalizeDocumentMetadata(raw, sessionId);
}

/**
 * Lists all documents associated with a learning session.
 * Always returns [] outside Tauri (zero mock data).
 */
export async function listDocumentsForSession(
  sessionId?: string | null,
): Promise<DocumentMetadata[]> {
  if (!isTauri() || !isValidUuid(sessionId)) {
    return [];
  }

  const rawDocs = await invoke<RawDocumentPayload[]>('list_documents_for_session', {
    sessionId,
  });

  return (rawDocs || []).map((raw) => normalizeDocumentMetadata(raw, sessionId));
}

/**
 * Deletes a stored question document.
 */
export async function deleteDocument(documentId: string): Promise<void> {
  if (!isTauri() || !isValidUuid(documentId)) {
    return;
  }

  await invoke<void>('delete_document', {
    documentId,
  });
}
