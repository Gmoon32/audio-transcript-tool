/**
 * Tauri 2 IPC client for IELTS Question Documents, Annotations, and Revisions.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  CueCardPrompt,
  DocumentAnnotation,
  DocumentAnnotationInput,
  DocumentMetadata,
} from './types';

export const isTauriEnvironment = (): boolean => {
  return isTauri();
};

/**
 * Reads binary content of a stored document.
 * Returns Uint8Array ready for pdfjs-dist or docx-preview.
 */
export async function readDocumentContent(documentId: string): Promise<Uint8Array> {
  if (!isTauri()) {
    console.warn('[IPC] Running outside Tauri environment. Using fallback buffer.');
    return new TextEncoder().encode(DEFAULT_MOCK_TXT_CONTENT);
  }

  const rawBytes = await invoke<number[] | Uint8Array>('read_document_content', {
    documentId,
  });

  if (rawBytes instanceof Uint8Array) {
    return rawBytes;
  }
  return new Uint8Array(rawBytes);
}

/**
 * Reads plain text content of a stored TXT or document prompt.
 */
export async function readDocumentText(documentId: string): Promise<string> {
  if (!isTauri()) {
    return DEFAULT_MOCK_TXT_CONTENT;
  }

  return await invoke<string>('read_document_text', {
    documentId,
  });
}

/**
 * Saves edited plain text for a document (TXT or editable prompt).
 */
export async function saveDocumentText(
  documentId: string,
  content: string,
  summary?: string,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    console.log('[Mock IPC] Saved text for document:', documentId);
    return {
      ...DEFAULT_MOCK_DOCUMENT,
      id: documentId,
      updatedAt: new Date().toISOString(),
    };
  }

  return await invoke<DocumentMetadata>('save_document_text', {
    documentId,
    content,
    summary,
  });
}

/**
 * Saves modified binary bytes for a document (e.g. baked PDF with annotations).
 */
export async function saveDocumentBytes(
  documentId: string,
  bytes: Uint8Array | number[],
  summary?: string,
): Promise<DocumentMetadata> {
  const byteArr = bytes instanceof Uint8Array ? Array.from(bytes) : bytes;

  if (!isTauri()) {
    console.log('[Mock IPC] Saved binary bytes for document:', documentId, byteArr.length);
    return {
      ...DEFAULT_MOCK_DOCUMENT,
      id: documentId,
      fileSizeBytes: byteArr.length,
      updatedAt: new Date().toISOString(),
    };
  }

  return await invoke<DocumentMetadata>('save_document_bytes', {
    documentId,
    bytes: byteArr,
    summary,
  });
}

// Backend Raw Model Wire Types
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

/**
 * Retrieves persisted visual annotations for a document.
 */
export async function getDocumentAnnotations(
  documentId: string,
): Promise<DocumentAnnotation[]> {
  if (!isTauri()) {
    return [];
  }

  const rawList = await invoke<RawDocumentAnnotation[]>('get_document_annotations', {
    documentId,
  });

  return (rawList || []).map((raw) => {
    let extraData: {
      color?: string;
      geometry?: DocumentAnnotation['geometry'];
      contentText?: string;
      author?: string;
    } = {};

    const rawDataJson = raw.dataJson || raw.data_json;
    if (rawDataJson) {
      try {
        extraData = JSON.parse(rawDataJson);
      } catch {
        // Fallback for invalid JSON
      }
    }

    return {
      id: raw.id,
      documentId: raw.documentId || raw.document_id || documentId,
      pageNumber: raw.pageNumber ?? raw.page_number ?? 1,
      annotationType: (raw.annotationType || raw.annotation_type || 'Highlight') as DocumentAnnotation['annotationType'],
      color: extraData.color || '#fef08a',
      geometry: extraData.geometry || {},
      contentText: extraData.contentText,
      author: extraData.author,
      createdAt: raw.createdAt || raw.created_at || new Date().toISOString(),
      updatedAt: raw.updatedAt || raw.updated_at,
    };
  });
}

/**
 * Saves or updates visual annotations for a document.
 */
export async function saveDocumentAnnotations(
  documentId: string,
  annotations: DocumentAnnotationInput[],
): Promise<DocumentAnnotation[]> {
  if (!isTauri()) {
    console.log('[Mock IPC] Saved annotations for document:', documentId, annotations);
    return [];
  }

  const wirePayload = annotations.map((a) => ({
    id: a.id || null,
    documentId: documentId,
    pageNumber: a.pageNumber,
    annotationType: a.annotationType,
    dataJson: JSON.stringify({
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

  return (savedRaw || []).map((raw) => {
    let extraData: {
      color?: string;
      geometry?: DocumentAnnotation['geometry'];
      contentText?: string;
      author?: string;
    } = {};

    const rawDataJson = raw.dataJson || raw.data_json;
    if (rawDataJson) {
      try {
        extraData = JSON.parse(rawDataJson);
      } catch {
        // Ignore
      }
    }

    return {
      id: raw.id,
      documentId: raw.documentId || raw.document_id || documentId,
      pageNumber: raw.pageNumber ?? raw.page_number ?? 1,
      annotationType: (raw.annotationType || raw.annotation_type || 'Highlight') as DocumentAnnotation['annotationType'],
      color: extraData.color || '#fef08a',
      geometry: extraData.geometry || {},
      contentText: extraData.contentText,
      author: extraData.author,
      createdAt: raw.createdAt || raw.created_at || new Date().toISOString(),
      updatedAt: raw.updatedAt || raw.updated_at,
    };
  });
}

/**
 * Imports a new IELTS question document from disk into safe storage.
 */
export async function importDocument(
  filePath: string,
  sessionId?: string,
): Promise<DocumentMetadata> {
  if (!isTauri()) {
    const filename = filePath.split(/[/\\]/).pop() || 'imported_document.txt';
    const format = filename.endsWith('.pdf')
      ? 'Pdf'
      : filename.endsWith('.docx')
        ? 'Docx'
        : 'Txt';

    return {
      id: `mock-doc-${Date.now()}`,
      sessionId: sessionId || null,
      originalFilename: filename,
      storedFilename: `mock_${Date.now()}_${filename}`,
      mimeType: format === 'Pdf' ? 'application/pdf' : format === 'Docx' ? 'application/vnd.openxmlformats' : 'text/plain',
      format,
      fileSizeBytes: 2048,
      fileHash: 'mock-hash',
      pageCount: format === 'Pdf' ? 2 : 1,
      createdAt: new Date().toISOString(),
    };
  }

  return await invoke<DocumentMetadata>('import_document', {
    filePath,
    sessionId: sessionId || null,
  });
}

/**
 * Lists all documents associated with a learning session.
 */
export async function listDocumentsForSession(
  sessionId: string,
): Promise<DocumentMetadata[]> {
  if (!isTauri()) {
    return [DEFAULT_MOCK_DOCUMENT];
  }

  return await invoke<DocumentMetadata[]>('list_documents_for_session', {
    sessionId,
  });
}

/**
 * Deletes a stored question document.
 */
export async function deleteDocument(documentId: string): Promise<void> {
  if (!isTauri()) {
    console.log('[Mock IPC] Deleted document:', documentId);
    return;
  }

  await invoke<void>('delete_document', {
    documentId,
  });
}

// ---------------------------------------------------------------------------
// Fallback Sample Data for Web Preview & Test Fixtures
// ---------------------------------------------------------------------------

export const DEFAULT_MOCK_TXT_CONTENT = `IELTS SPEAKING PART 2 — CUE CARD

Topic: Describe an impressive work of art (such as a painting or sculpture) that you have seen.

You should say:
  • Where and when you saw this work of art
  • What it looked like
  • What you know about the artist or background
  • And explain why you found it particularly impressive or memorable.

---
Part 3 Discussion Follow-up Questions:
1. Why do you think people enjoy visiting art galleries and museums?
2. How important is it for children to learn arts and crafts at school?
3. Do you think modern digital art will replace traditional physical paintings?
`;

export const DEFAULT_MOCK_DOCUMENT: DocumentMetadata = {
  id: 'demo-cue-card-1',
  sessionId: 'default-session',
  originalFilename: 'IELTS_Part2_CueCard_Art.txt',
  storedFilename: 'demo_IELTS_Part2_CueCard_Art.txt',
  mimeType: 'text/plain',
  format: 'Txt',
  fileSizeBytes: 624,
  fileHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  pageCount: 1,
  createdAt: new Date().toISOString(),
  updatedAt: null,
};

export const SAMPLE_CUE_CARD: CueCardPrompt = {
  id: 'cue-card-art-1',
  partType: 'Part2',
  topicTitle: 'An Impressive Work of Art',
  promptText: 'Describe an impressive work of art (such as a painting or sculpture) that you have seen.',
  bulletPoints: [
    'Where and when you saw this work of art',
    'What it looked like',
    'What you know about the artist or background',
    'Explain why you found it particularly impressive or memorable',
  ],
  notesText: '• Starry Night by Vincent van Gogh\n• MoMA (New York, 2023)\n• Swirling night sky, vibrant yellows and deep blues\n• Expresses deep emotional turmoil yet peaceful contemplation',
};
