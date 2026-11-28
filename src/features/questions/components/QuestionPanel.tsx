import React, { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { AlertTriangle, Ban, FileText, Upload, X } from '../../../ui/icons';
import type { DocumentMetadata } from '../types';
import {
  attachDocumentToSession,
  deleteDocument,
  importDocument,
  importDocumentBytes,
  isTauriEnvironment,
  isValidUuid,
  listDocumentsForSession,
  readDocumentContent,
  readDocumentText,
} from '../api';
import { QuestionToolbar } from './QuestionToolbar';
import { TextViewer } from './TextViewer';

const LazyPdfViewer = React.lazy(() =>
  import('./PdfViewer').then((mod) => ({ default: mod.PdfViewer })),
);
const LazyDocxViewer = React.lazy(() =>
  import('./DocxViewer').then((mod) => ({ default: mod.DocxViewer })),
);
const LazyAnswerView = React.lazy(() =>
  import('./interactive/InteractiveQuestionView').then((mod) => ({
    default: mod.InteractiveQuestionView,
  })),
);

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.txt', '.text', '.md'];
const BLOCKED_EXTENSIONS = [
  '.exe',
  '.iso',
  '.zip',
  '.dll',
  '.bin',
  '.dmg',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.sys',
  '.bat',
  '.cmd',
  '.sh',
  '.apk',
  '.msi',
  '.jar',
  '.vbs',
  '.ps1',
  '.com',
];

interface LocalDocContent {
  bytes: Uint8Array;
  text?: string;
}

interface LoadedDocContent {
  docId: string;
  bytes: Uint8Array | null;
  text: string;
}

const EMPTY_LOADED_CONTENT: LoadedDocContent = {
  docId: '',
  bytes: null,
  text: '',
};

const TAURI_DOC_CACHE_MAX = 2;

// Keep the same browser storage key when reopening an existing practice document.
function computeLocalFileHash(filename: string, bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  const name = filename.normalize('NFC').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `local-${name}-${bytes.length}-${(hash >>> 0).toString(16)}`;
}

export interface QuestionPanelProps {
  sessionId?: string | null;
  onDocumentImported?: (doc: DocumentMetadata) => void;
  onDocumentRemoved?: (docId: string) => void;
  className?: string;
}

const ViewerFallback: React.FC<{ label: string }> = ({ label }) => (
  <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-8 text-[var(--text-secondary)]">
    <div className="mb-2.5 h-6 w-6 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-[var(--accent-primary)]" />
    <p className="text-[13px] font-medium">{label}</p>
  </div>
);

export const QuestionPanel: React.FC<QuestionPanelProps> = ({
  sessionId = null,
  onDocumentImported,
  onDocumentRemoved,
  className = '',
}) => {
  // Document List State (genuinely empty by default until imported or loaded from Tauri DB)
  const [documents, setDocuments] = useState<DocumentMetadata[]>([]);
  const [activeDocId, setActiveDocId] = useState<string>('');
  const [loadingDocs, setLoadingDocs] = useState<boolean>(false);

  // Atomic Active Document Content State (prevents stale bytes crossing viewer boundaries)
  const [loadedContent, setLoadedContent] = useState<LoadedDocContent>(EMPTY_LOADED_CONTENT);
  const [contentLoading, setContentLoading] = useState<boolean>(false);
  const [contentError, setContentError] = useState<string | null>(null);

  const localDocContentsRef = useRef<Map<string, LocalDocContent>>(new Map());
  const browserDocsBySessionRef = useRef<Map<string, { docs: DocumentMetadata[]; activeId: string }>>(
    new Map(),
  );
  const prevSessionIdRef = useRef<string | null | undefined>(sessionId);
  const justImportedRef = useRef<boolean>(false);
  const loadSeqRef = useRef<number>(0);

  // Viewer Navigation & Zoom
  const [answerView, setAnswerView] = useState(false);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [numPages, setNumPages] = useState<number>(1);
  const [zoom, setZoom] = useState<number>(1.0);

  // Drag and Drop & Validation State
  const [dragState, setDragState] = useState<'none' | 'valid' | 'invalid'>('none');
  const [dropError, setDropError] = useState<string | null>(null);
  const dragCounterRef = useRef<number>(0);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const onDocumentImportedRef = useRef(onDocumentImported);
  onDocumentImportedRef.current = onDocumentImported;
  const onDocumentRemovedRef = useRef(onDocumentRemoved);
  onDocumentRemovedRef.current = onDocumentRemoved;
  const documentsRef = useRef<DocumentMetadata[]>(documents);
  documentsRef.current = documents;
  const activeDocIdRef = useRef<string>(activeDocId);
  activeDocIdRef.current = activeDocId;

  // Store local doc bytes with LRU eviction (max 2 entries) in Tauri desktop mode
  // so multi-MB PDFs/DOCXs do not accumulate unboundedly in JS heap.
  const cacheLocalDocContent = useCallback((docId: string, content: LocalDocContent) => {
    const cache = localDocContentsRef.current;
    if (cache.has(docId)) {
      cache.delete(docId);
    }
    cache.set(docId, content);
    if (isTauriEnvironment()) {
      while (cache.size > TAURI_DOC_CACHE_MAX) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    }
  }, []);

  const activeDoc = documents.find((d) => d.id === activeDocId) || documents[0] || null;

  // Keep per-session browser documents synced when not in Tauri
  useEffect(() => {
    if (!isTauriEnvironment() && sessionId) {
      browserDocsBySessionRef.current.set(sessionId, {
        docs: documents,
        activeId: activeDocId,
      });
    }
  }, [documents, activeDocId, sessionId]);

  // 1. Fetch persisted documents when sessionId changes (returns [] outside Tauri)
  useEffect(() => {
    let isCancelled = false;
    const prevSessionId = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;

    if (!isTauriEnvironment()) {
      // Promote unattached documents if App.tsx lazily created a session right after import
      if (justImportedRef.current && !prevSessionId && sessionId) {
        justImportedRef.current = false;
        setDocuments((prev) => {
          const updated = prev.map((d) => ({ ...d, sessionId }));
          browserDocsBySessionRef.current.set(sessionId, {
            docs: updated,
            activeId: updated[0]?.id || '',
          });
          return updated;
        });
        setLoadingDocs(false);
        return;
      }
      justImportedRef.current = false;

      const savedBrowserState = sessionId
        ? browserDocsBySessionRef.current.get(sessionId)
        : undefined;
      if (savedBrowserState) {
        setDocuments(savedBrowserState.docs);
        setActiveDocId(savedBrowserState.activeId);
      } else {
        setDocuments([]);
        setActiveDocId('');
        setLoadedContent(EMPTY_LOADED_CONTENT);
      }
      setContentError(null);
      setLoadingDocs(false);
      return;
    }

    if (!sessionId) {
      setDocuments([]);
      setActiveDocId('');
      setLoadedContent(EMPTY_LOADED_CONTENT);
      setContentError(null);
      setLoadingDocs(false);
      return;
    }

    // In Tauri desktop: if user imported document(s) before a session existed (prevSessionId === null)
    // and then triggered session creation (e.g. clicking Transcribe Audio), promote & attach those
    // open documents instead of wiping them!
    const currentDocs = documentsRef.current;
    if (!prevSessionId && currentDocs.length > 0) {
      const currentActiveId = activeDocIdRef.current;
      const optimisticPromoted = currentDocs.map((d) => ({ ...d, sessionId }));
      setDocuments(optimisticPromoted);
      setLoadingDocs(false);

      Promise.all(
        currentDocs.map((doc) =>
          isValidUuid(doc.id)
            ? attachDocumentToSession(doc.id, sessionId).catch((err) => {
                console.warn('[QuestionPanel] Failed to attach document to session:', err);
                return { ...doc, sessionId };
              })
            : Promise.resolve({ ...doc, sessionId }),
        ),
      )
        .then(async (attachedDocs) => {
          if (isCancelled) return;
          const serverDocs = await listDocumentsForSession(sessionId).catch(() => []);
          if (isCancelled) return;
          const byId = new Map<string, DocumentMetadata>();
          for (const doc of attachedDocs) byId.set(doc.id, doc);
          for (const doc of serverDocs) byId.set(doc.id, doc);
          const merged = Array.from(byId.values());
          setDocuments(merged);
          if (!merged.some((d) => d.id === currentActiveId) && merged[0]) {
            setActiveDocId(merged[0].id);
          }
        })
        .catch((err) => {
          console.warn('[QuestionPanel] Failed to reconcile promoted session documents:', err);
        });

      return () => {
        isCancelled = true;
      };
    }

    setLoadingDocs(true);
    listDocumentsForSession(sessionId)
      .then((docs) => {
        if (isCancelled) return;
        const safeDocs = docs || [];
        setDocuments(safeDocs);
        setActiveDocId(safeDocs[0]?.id || '');
        if (safeDocs.length === 0) {
          setLoadedContent(EMPTY_LOADED_CONTENT);
        }
        setLoadingDocs(false);
      })
      .catch((err) => {
        console.warn('[QuestionPanel] Failed to list documents:', err);
        if (!isCancelled) {
          setDocuments([]);
          setActiveDocId('');
          setLoadedContent(EMPTY_LOADED_CONTENT);
          setLoadingDocs(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [sessionId]);

  // 2. Load active document bytes/text atomically when activeDoc changes
  const activeDocKey = activeDoc?.id || '';
  const activeDocFormat = activeDoc?.format || 'Txt';
  const activeDocPageCount = activeDoc?.pageCount || 1;

  const loadActiveDocContent = useCallback(async () => {
    if (!activeDocKey) {
      setLoadedContent(EMPTY_LOADED_CONTENT);
      setContentError(null);
      setContentLoading(false);
      return;
    }

    const seq = ++loadSeqRef.current;
    setCurrentPage(1);
    setZoom(1.0);
    setContentError(null);

    // Use cached local bytes/text directly when present (and refresh LRU recency)
    const cached = localDocContentsRef.current.get(activeDocKey);
    if (cached) {
      cacheLocalDocContent(activeDocKey, cached);
      setLoadedContent({
        docId: activeDocKey,
        bytes: cached.bytes,
        text: cached.text ?? '',
      });
      setNumPages(activeDocPageCount);
      setContentLoading(false);
      return;
    }

    setContentLoading(true);
    try {
      const fmt = activeDocFormat.toLowerCase();
      if (fmt === 'txt') {
        const text = await readDocumentText(activeDocKey);
        if (seq !== loadSeqRef.current) return;
        setLoadedContent({
          docId: activeDocKey,
          bytes: new TextEncoder().encode(text),
          text,
        });
        setNumPages(1);
      } else {
        const bytes = await readDocumentContent(activeDocKey);
        if (seq !== loadSeqRef.current) return;
        setLoadedContent({
          docId: activeDocKey,
          bytes,
          text: '',
        });
        setNumPages(activeDocPageCount);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      console.error('[QuestionPanel] Error loading document content:', err);
      const message =
        err instanceof Error ? err.message : 'Unable to load this document from storage.';
      setContentError(message);
      setLoadedContent({ docId: activeDocKey, bytes: null, text: '' });
      setNumPages(1);
    } finally {
      if (seq === loadSeqRef.current) {
        setContentLoading(false);
      }
    }
  }, [activeDocKey, activeDocFormat, activeDocPageCount, cacheLocalDocContent]);

  useEffect(() => {
    loadActiveDocContent();
  }, [loadActiveDocContent]);

  // File Extension & Security Validation
  const validateFileExtension = (filename: string): { valid: boolean; error?: string } => {
    const dotIndex = filename.lastIndexOf('.');
    const ext = dotIndex >= 0 ? filename.toLowerCase().slice(dotIndex) : '';
    if (BLOCKED_EXTENSIONS.includes(ext)) {
      return {
        valid: false,
        error: `Blocked file type '${ext}'. Executables, archives, and system images (.exe, .iso, .zip, .dll) are prohibited.`,
      };
    }
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return {
        valid: false,
        error: `Unsupported format '${ext || 'unknown'}'. Please import a PDF, DOCX, or TXT document.`,
      };
    }
    return { valid: true };
  };

  // Client-side magic-byte safety check for renamed dangerous binaries
  const validateBufferSafety = (
    bytes: Uint8Array,
    filename: string,
  ): { valid: boolean; error?: string } => {
    if (bytes.byteLength === 0) {
      return {
        valid: false,
        error: `Document '${filename}' is empty (0 bytes). Please choose a valid document.`,
      };
    }
    if (bytes.byteLength >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
      return {
        valid: false,
        error: `Security Alert: '${filename}' contains executable binary data (MZ header) and was blocked.`,
      };
    }
    if (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x7f &&
      bytes[1] === 0x45 &&
      bytes[2] === 0x4c &&
      bytes[3] === 0x46
    ) {
      return {
        valid: false,
        error: `Security Alert: '${filename}' contains ELF executable binary data and was blocked.`,
      };
    }
    return { valid: true };
  };

  // 3. Import Document Handler (Native Tauri Dialog with Browser Picker Fallback)
  const handleImportClick = async () => {
    if (isTauriEnvironment()) {
      try {
        const dialog = await import('@tauri-apps/plugin-dialog').catch(() => null);
        if (dialog && typeof dialog.open === 'function') {
          const selected = await dialog.open({
            multiple: false,
            filters: [
              {
                name: 'IELTS Question Papers (PDF, DOCX, TXT)',
                extensions: ['pdf', 'docx', 'txt', 'text', 'md'],
              },
            ],
          });

          if (!selected) {
            return;
          }
          if (typeof selected === 'string') {
            const check = validateFileExtension(selected);
            if (!check.valid) {
              setDropError(check.error || 'Invalid file type');
              return;
            }
            const imported = await importDocument(selected, sessionId);
            setDocuments((prev) => [imported, ...prev.filter((d) => d.id !== imported.id)]);
            setActiveDocId(imported.id);
            setDropError(null);
            onDocumentImportedRef.current?.(imported);
            return;
          }
        }
      } catch (err) {
        console.warn('[QuestionPanel] Native file dialog unavailable, falling back to browser picker:', err);
      }
    }

    fileInputRef.current?.click();
  };

  const processImportFile = async (file: File) => {
    const extCheck = validateFileExtension(file.name);
    if (!extCheck.valid) {
      setDropError(extCheck.error || 'Invalid file type');
      return;
    }

    if (file.size === 0) {
      setDropError(`Document '${file.name}' is empty (0 bytes). Please select a valid file.`);
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const safetyCheck = validateBufferSafety(bytes, file.name);
      if (!safetyCheck.valid) {
        setDropError(safetyCheck.error || 'Unsupported or unsafe file');
        return;
      }

      const filename = file.name;
      const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'));
      const format = ext === '.pdf' ? 'Pdf' : ext === '.docx' ? 'Docx' : 'Txt';
      const decodedText = format === 'Txt' ? new TextDecoder('utf-8').decode(bytes) : undefined;

      const newDoc: DocumentMetadata = isTauriEnvironment()
        ? await importDocumentBytes(file, sessionId)
        : {
            id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            sessionId: sessionId || null,
            originalFilename: filename,
            storedFilename: filename,
            mimeType: file.type || 'application/octet-stream',
            format,
            fileSizeBytes: file.size,
            fileHash: computeLocalFileHash(filename, bytes),
            pageCount: 1,
            createdAt: new Date().toISOString(),
          };

      // Cache bytes/text before triggering activeDocId change for instant zero-flicker display
      cacheLocalDocContent(newDoc.id, { bytes, text: decodedText });

      setDocuments((prev) => [newDoc, ...prev.filter((d) => d.id !== newDoc.id)]);
      setActiveDocId(newDoc.id);
      setLoadedContent({
        docId: newDoc.id,
        bytes,
        text: decodedText ?? '',
      });
      setContentError(null);
      setDropError(null);
      justImportedRef.current = true;
      onDocumentImportedRef.current?.(newDoc);
    } catch (err) {
      console.error('[QuestionPanel] Failed to read or persist uploaded file:', err);
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Failed to read file content. The file may be corrupted or unreadable.';
      setDropError(message);
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processImportFile(file);
    e.target.value = '';
  };

  // 4. Drag & Drop Event Handlers
  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;

    let hasInvalid = false;
    if (e.dataTransfer.items) {
      for (let i = 0; i < e.dataTransfer.items.length; i++) {
        const item = e.dataTransfer.items[i];
        if (item.kind === 'file') {
          const type = item.type.toLowerCase();
          if (
            type.includes('application/x-msdownload') ||
            type.includes('application/x-dosexec') ||
            type.includes('application/zip') ||
            type.includes('application/x-iso9660-image')
          ) {
            hasInvalid = true;
          }
        }
      }
    }

    setDragState(hasInvalid ? 'invalid' : 'valid');
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setDragState('none');
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setDragState('none');

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    await processImportFile(files[0]);
  };

  // 5. Clean Remove Document Handler (returns cleanly to empty state when last doc removed)
  const handleRemoveDocument = async (docId: string) => {
    try {
      await deleteDocument(docId);
    } catch (err) {
      console.warn('[QuestionPanel] Delete RPC failed:', err);
    }
    localDocContentsRef.current.delete(docId);

    const remaining = documents.filter((d) => d.id !== docId);
    setDocuments(remaining);
    setDropError(null);
    setContentError(null);

    if (remaining.length === 0) {
      setActiveDocId('');
      setLoadedContent(EMPTY_LOADED_CONTENT);
      setNumPages(1);
      setCurrentPage(1);
      setZoom(1.0);
    } else if (docId === activeDocId) {
      setActiveDocId(remaining[0].id);
    }

    onDocumentRemovedRef.current?.(docId);
  };

  const isActiveContentReady = Boolean(activeDoc && loadedContent.docId === activeDoc.id);

  return (
    <aside
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative flex h-full flex-col overflow-hidden ${className}`}
    >
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileInputChange}
        accept=".pdf,.docx,.txt,.text,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
        className="hidden"
      />

      <div className="studio-panel-heading">
        <FileText aria-hidden="true" size={20} strokeWidth={1.75} />
        <h2>Question paper</h2>
      </div>

      {/* Security / Validation Alert Banner */}
      {dropError && (
        <div
          role="alert"
          className="z-30 flex items-center justify-between gap-2 border-b border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[13px] font-medium text-[#C93B2B]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[#C93B2B]" strokeWidth={1.75} />
            <span className="break-words">{dropError}</span>
          </div>
          <button
            type="button"
            onClick={() => setDropError(null)}
            aria-label="Dismiss error"
            title="Dismiss error"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B] transition-colors hover:bg-[#FEE2E2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* Drag & Drop Visual Overlay */}
      {dragState !== 'none' && (
        <div
          className={`absolute inset-0 z-40 flex flex-col items-center justify-center p-6  ${
            dragState === 'invalid'
              ? 'border-2 border-dashed border-[#C93B2B] bg-[#FEF2F2]/95'
              : 'border-2 border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]/92'
          }`}
        >
          {dragState === 'invalid' ? (
            <div className="max-w-xs space-y-2 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B] shadow-2xs">
                <Ban className="h-5 w-5" strokeWidth={1.75} />
              </div>
              <p className="text-[15px] font-semibold text-[var(--text-primary)]">Unsupported or unsafe file</p>
              <p className="text-[13px] text-[#C93B2B]">
                Executables, archives, and disk images (.exe, .iso, .zip) are blocked. Drop a PDF,
                DOCX, or TXT file instead.
              </p>
            </div>
          ) : (
            <div className="max-w-xs space-y-2 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-2xs">
                <Upload className="h-5 w-5" strokeWidth={1.75} />
              </div>
              <p className="text-[15px] font-semibold text-[var(--text-primary)]">Drop document to open</p>
              <p className="text-[13px] text-[var(--text-secondary)]">Supports PDF, DOCX and TXT</p>
            </div>
          )}
        </div>
      )}

      {/* Simplified Toolbar (ONLY rendered when a document IS loaded) */}
      {activeDoc && (
        <QuestionToolbar
          documents={documents}
          activeDoc={activeDoc}
          answerView={answerView}
          onAnswerViewChange={setAnswerView}
          onSelectDoc={setActiveDocId}
          currentPage={currentPage}
          numPages={numPages}
          zoom={zoom}
          onPageChange={setCurrentPage}
          onZoomChange={setZoom}
          onImportClick={handleImportClick}
          onRemoveDoc={handleRemoveDocument}
        />
      )}

      {/* Main Content Area */}
      <div className={`relative min-h-0 flex-1 bg-[var(--bg-subtle)] ${answerView ? 'overflow-clip' : 'overflow-hidden'}`}>
        {!activeDoc && !loadingDocs ? (
          /* Clean Empty State */
          <div className="question-empty flex overflow-y-auto">
            <div className="question-sheet">
              <h3 className="font-[family-name:var(--font-heading)] text-[21px] font-bold tracking-tight">Open a question paper</h3>
              <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
                Drop a PDF, DOCX or TXT file here.
              </p>
              <button
                type="button"
                onClick={handleImportClick}
                data-testid="import-document-btn"
                className="studio-secondary-button mt-4 inline-flex min-h-9 items-center gap-2 rounded-lg px-3.5 text-[13px] font-semibold"
              >
                <Upload className="h-4 w-4" strokeWidth={1.75} />
                <span>Import document</span>
              </button>
            </div>
          </div>
        ) : loadingDocs || contentLoading || !isActiveContentReady ? (
          <ViewerFallback label="Loading document..." />
        ) : contentError ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="max-w-md rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-5 text-center">
              <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B]">
                <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />
              </div>
              <p className="text-[14px] font-semibold text-[var(--text-primary)]">Unable to load document</p>
              <p className="mt-1 text-[13px] leading-relaxed text-[#C93B2B]">{contentError}</p>
            </div>
          </div>
        ) : activeDoc && answerView ? (
          <Suspense fallback={<ViewerFallback label="Loading Answer View..." />}>
            <LazyAnswerView
              key={activeDoc.id}
              documentId={activeDoc.id}
              fileHash={activeDoc.fileHash}
              filename={activeDoc.originalFilename}
              format={activeDoc.format}
              bytes={loadedContent.bytes}
              text={loadedContent.text}
              onSwitchToDocument={() => setAnswerView(false)}
            />
          </Suspense>
        ) : activeDoc && activeDoc.format.toLowerCase() === 'pdf' && loadedContent.bytes ? (
          <Suspense fallback={<ViewerFallback label="Loading PDF engine..." />}>
            <LazyPdfViewer
              key={activeDoc.id}
              documentId={activeDoc.id}
              data={loadedContent.bytes}
              currentPage={currentPage}
              zoom={zoom}
              onPageCountLoaded={setNumPages}
            />
          </Suspense>
        ) : activeDoc && activeDoc.format.toLowerCase() === 'docx' && loadedContent.bytes ? (
          <Suspense fallback={<ViewerFallback label="Loading DOCX engine..." />}>
            <LazyDocxViewer
              key={activeDoc.id}
              documentId={activeDoc.id}
              data={loadedContent.bytes}
              zoom={zoom}
            />
          </Suspense>
        ) : activeDoc ? (
          <TextViewer
            key={activeDoc.id}
            documentId={activeDoc.id}
            initialText={loadedContent.text}
            zoom={zoom}
          />
        ) : null}
      </div>
    </aside>
  );
};
