import React, { useState, useEffect, useCallback, useRef } from 'react';
import type {
  AnnotationType,
  DocumentMetadata,
  ViewerMode,
} from '../types';
import {
  DEFAULT_MOCK_DOCUMENT,
  DEFAULT_MOCK_TXT_CONTENT,
  deleteDocument,
  importDocument,
  listDocumentsForSession,
  readDocumentContent,
  readDocumentText,
  saveDocumentText,
} from '../api';
import { QuestionToolbar } from './QuestionToolbar';
import { PdfViewer } from './PdfViewer';
import { DocxViewer } from './DocxViewer';
import { TextViewer } from './TextViewer';
import { CueCardEditor } from './CueCardEditor';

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
];

interface QuestionPanelProps {
  sessionId?: string;
  className?: string;
}

export const QuestionPanel: React.FC<QuestionPanelProps> = ({
  sessionId = 'default-session',
  className = '',
}) => {
  // Document List State
  const [documents, setDocuments] = useState<DocumentMetadata[]>([DEFAULT_MOCK_DOCUMENT]);
  const [activeDocId, setActiveDocId] = useState<string>(DEFAULT_MOCK_DOCUMENT.id);
  const [loadingDocs, setLoadingDocs] = useState<boolean>(true);

  // Active Document Content Cache
  const [docBytes, setDocBytes] = useState<Uint8Array | null>(null);
  const [docText, setDocText] = useState<string>('');
  const [contentLoading, setContentLoading] = useState<boolean>(false);

  // Viewer Navigation & Tools
  const [mode, setMode] = useState<ViewerMode>('view');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [numPages, setNumPages] = useState<number>(1);
  const [zoom, setZoom] = useState<number>(1.0);

  // Annotation Tool Options
  const [annotationType, setAnnotationType] = useState<AnnotationType>('Highlight');
  const [annotationColor, setAnnotationColor] = useState<string>('#fef08a');
  const [hasUnsavedAnnotations, setHasUnsavedAnnotations] = useState<boolean>(false);
  const [isSavingAnnotations, setIsSavingAnnotations] = useState<boolean>(false);

  // Drag and Drop & Validation State
  const [dragState, setDragState] = useState<'none' | 'valid' | 'invalid'>('none');
  const [dropError, setDropError] = useState<string | null>(null);
  const dragCounterRef = useRef<number>(0);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeDoc = documents.find((d) => d.id === activeDocId) || documents[0] || null;

  // 1. Fetch documents for this session
  useEffect(() => {
    let isCancelled = false;
    setLoadingDocs(true);

    listDocumentsForSession(sessionId)
      .then((docs) => {
        if (!isCancelled) {
          if (docs && docs.length > 0) {
            setDocuments(docs);
            setActiveDocId(docs[0].id);
          } else {
            setDocuments([DEFAULT_MOCK_DOCUMENT]);
            setActiveDocId(DEFAULT_MOCK_DOCUMENT.id);
          }
          setLoadingDocs(false);
        }
      })
      .catch((err) => {
        console.warn('[QuestionPanel] Failed to list documents, using default:', err);
        if (!isCancelled) {
          setDocuments([DEFAULT_MOCK_DOCUMENT]);
          setActiveDocId(DEFAULT_MOCK_DOCUMENT.id);
          setLoadingDocs(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [sessionId]);

  // 2. Fetch document content when active document changes
  const loadActiveDocContent = useCallback(async () => {
    if (!activeDoc) return;
    setContentLoading(true);
    setCurrentPage(1);

    try {
      const fmt = activeDoc.format.toLowerCase();
      if (fmt === 'txt') {
        const text = await readDocumentText(activeDoc.id);
        setDocText(text || DEFAULT_MOCK_TXT_CONTENT);
        setDocBytes(new TextEncoder().encode(text || DEFAULT_MOCK_TXT_CONTENT));
        setNumPages(1);
      } else {
        const bytes = await readDocumentContent(activeDoc.id);
        setDocBytes(bytes);
        if (activeDoc.pageCount) {
          setNumPages(activeDoc.pageCount);
        }
      }
    } catch (err) {
      console.error('[QuestionPanel] Error loading document content:', err);
      // Fallback
      setDocText(DEFAULT_MOCK_TXT_CONTENT);
      setDocBytes(new TextEncoder().encode(DEFAULT_MOCK_TXT_CONTENT));
    } finally {
      setContentLoading(false);
    }
  }, [activeDoc]);

  useEffect(() => {
    loadActiveDocContent();
  }, [loadActiveDocContent]);

  // File Validation Helper
  const validateFileExtension = (filename: string): { valid: boolean; error?: string } => {
    const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'));
    if (BLOCKED_EXTENSIONS.includes(ext)) {
      return {
        valid: false,
        error: `Security Alert: Invalid file type '${ext}'. Executable, binary, and archive files (.exe, .iso, .zip, etc.) are strictly prohibited.`,
      };
    }
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return {
        valid: false,
        error: `Unsupported format '${ext}'. Please upload an IELTS question document in PDF, DOCX, or TXT format.`,
      };
    }
    return { valid: true };
  };

  // 3. Import Document Handler (via Native Dialog)
  const handleImportClick = async () => {
    try {
      // Check if Tauri dialog plugin is available dynamically
      const dialog = await import('@tauri-apps/plugin-dialog').catch(() => null);
      if (dialog && typeof dialog.open === 'function') {
        const selected = await dialog.open({
          multiple: false,
          filters: [
            {
              name: 'IELTS Question Documents (PDF, DOCX, TXT)',
              extensions: ['pdf', 'docx', 'txt', 'text', 'md'],
            },
          ],
        });

        if (selected && typeof selected === 'string') {
          const check = validateFileExtension(selected);
          if (!check.valid) {
            setDropError(check.error || 'Invalid file type');
            return;
          }
          const imported = await importDocument(selected, sessionId);
          setDocuments((prev) => [imported, ...prev.filter((d) => d.id !== imported.id)]);
          setActiveDocId(imported.id);
          setDropError(null);
          return;
        }
      }
    } catch (err) {
      console.warn('[QuestionPanel] Native file dialog unavailable, using web file picker:', err);
    }

    // Fallback: trigger hidden browser file input
    fileInputRef.current?.click();
  };

  const processImportFile = async (file: File) => {
    const check = validateFileExtension(file.name);
    if (!check.valid) {
      setDropError(check.error || 'Invalid file type');
      setTimeout(() => setDropError(null), 6000);
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const filename = file.name;
      const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'));
      const format = ext === '.pdf' ? 'Pdf' : ext === '.docx' ? 'Docx' : 'Txt';

      const newDoc: DocumentMetadata = {
        id: `local-${Date.now()}`,
        sessionId,
        originalFilename: filename,
        storedFilename: filename,
        mimeType: file.type || 'application/octet-stream',
        format,
        fileSizeBytes: file.size,
        fileHash: `hash-${Date.now()}`,
        pageCount: format === 'Pdf' ? 2 : 1,
        createdAt: new Date().toISOString(),
      };

      setDocuments((prev) => [newDoc, ...prev]);
      setActiveDocId(newDoc.id);
      setDocBytes(bytes);
      if (format === 'Txt') {
        setDocText(new TextDecoder('utf-8').decode(bytes));
      }
      setDropError(null);
    } catch (err) {
      console.error('[QuestionPanel] Failed to read uploaded file:', err);
      setDropError('Failed to read file content. Please try another file.');
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processImportFile(file);
    // Reset input so same file can be re-selected if needed
    e.target.value = '';
  };

  // 4. Drag & Drop Event Handlers with Extension Inspection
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
          // Check for known dangerous MIME types if populated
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

    const file = files[0];
    await processImportFile(file);
  };

  // 5. Delete Document Handler
  const handleDeleteActiveDoc = async () => {
    if (!activeDoc) return;
    if (confirm(`Remove document "${activeDoc.originalFilename}" from this study session?`)) {
      try {
        await deleteDocument(activeDoc.id);
      } catch (err) {
        console.warn('[QuestionPanel] Delete RPC failed:', err);
      }
      const remaining = documents.filter((d) => d.id !== activeDoc.id);
      setDocuments(remaining);
      if (remaining.length > 0) {
        setActiveDocId(remaining[0].id);
      }
    }
  };

  // 6. Save Plain Text Handler
  const handleSaveText = async (newText: string) => {
    if (!activeDoc) return;
    await saveDocumentText(activeDoc.id, newText);
    setDocText(newText);
  };

  return (
    <aside
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative flex flex-col h-full bg-white border-l border-zinc-200 overflow-hidden ${className}`}
    >
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileInputChange}
        accept=".pdf,.docx,.txt,.text,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
        className="hidden"
      />

      {/* Security / Validation Alert Banner */}
      {dropError && (
        <div className="flex items-center justify-between bg-red-600 text-white text-xs font-semibold px-4 py-2.5 shadow-md z-30 animate-pulse">
          <div className="flex items-center gap-2">
            <span className="text-base">⚠️</span>
            <span>{dropError}</span>
          </div>
          <button
            type="button"
            onClick={() => setDropError(null)}
            className="ml-3 rounded bg-red-700 hover:bg-red-800 px-2 py-0.5 text-[11px] font-bold"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Drag & Drop Visual Overlay */}
      {dragState !== 'none' && (
        <div
          className={`absolute inset-0 z-40 flex flex-col items-center justify-center p-6 backdrop-blur-xs transition-all ${
            dragState === 'invalid'
              ? 'bg-red-50/90 border-4 border-dashed border-red-500'
              : 'bg-amber-50/90 border-4 border-dashed border-amber-500'
          }`}
        >
          {dragState === 'invalid' ? (
            <div className="text-center space-y-2">
              <span className="text-4xl">⛔</span>
              <p className="text-base font-bold text-red-700">Invalid File Type!</p>
              <p className="text-xs text-red-600 max-w-xs">
                Executable, archive, and system files (.exe, .iso, .zip) are blocked for safety.
                Please drop a PDF, DOCX, or TXT file.
              </p>
            </div>
          ) : (
            <div className="text-center space-y-2">
              <span className="text-4xl">📄</span>
              <p className="text-base font-bold text-amber-800">
                Drop IELTS Question Document Here
              </p>
              <p className="text-xs text-amber-600">
                Accepts PDF cue cards, Word DOCX tests, and Plain Text prompts
              </p>
            </div>
          )}
        </div>
      )}

      {/* Panel Top Header: Document Selector Tabs & Import Button */}
      <div className="flex items-center justify-between border-b border-zinc-200 bg-zinc-100/80 px-3 py-2">
        <div className="flex items-center gap-1.5 overflow-x-auto max-w-[70%] no-scrollbar">
          <span className="text-[11px] font-bold text-zinc-500 uppercase tracking-wider mr-1">
            Questions:
          </span>
          {documents.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => setActiveDocId(doc.id)}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-all ${
                doc.id === activeDocId
                  ? 'bg-white text-zinc-900 border border-zinc-300 shadow-xs'
                  : 'text-zinc-600 hover:bg-zinc-200/60'
              }`}
            >
              <span className="max-w-[120px] truncate" title={doc.originalFilename}>
                {doc.originalFilename}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleImportClick}
            className="flex items-center gap-1 rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-semibold text-white hover:bg-zinc-800 shadow-xs transition-colors"
            title="Import cue card (PDF, DOCX, TXT)"
          >
            <span>+ Import</span>
          </button>

          {documents.length > 1 && (
            <button
              type="button"
              onClick={handleDeleteActiveDoc}
              className="rounded p-1 text-zinc-400 hover:text-red-600 hover:bg-zinc-200"
              title="Delete current document"
            >
              🗑️
            </button>
          )}
        </div>
      </div>

      {/* Toolbar */}
      <QuestionToolbar
        format={activeDoc?.format}
        currentPage={currentPage}
        numPages={numPages}
        zoom={zoom}
        mode={mode}
        onPageChange={setCurrentPage}
        onZoomChange={setZoom}
        onModeChange={setMode}
        activeAnnotationType={annotationType}
        activeColor={annotationColor}
        onAnnotationTypeChange={setAnnotationType}
        onColorChange={setAnnotationColor}
        hasUnsavedChanges={hasUnsavedAnnotations}
        isSaving={isSavingAnnotations}
        onSaveAnnotations={() => {
          setIsSavingAnnotations(true);
          const pdfContainer = document.querySelector('div[class*="min-h-[450px]"]') as
            | (HTMLDivElement & { saveAnnotations?: () => Promise<void> })
            | null;
          if (pdfContainer?.saveAnnotations) {
            pdfContainer.saveAnnotations().finally(() => setIsSavingAnnotations(false));
          } else {
            setIsSavingAnnotations(false);
          }
        }}
        onClearAnnotations={() => {
          const pdfContainer = document.querySelector('div[class*="min-h-[450px]"]') as
            | (HTMLDivElement & { clearAnnotations?: () => void })
            | null;
          pdfContainer?.clearAnnotations?.();
        }}
      />

      {/* Main Content Area */}
      <div className="flex-1 overflow-hidden relative">
        {contentLoading || loadingDocs ? (
          <div className="flex h-full flex-col items-center justify-center p-8 text-zinc-500">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-800 mb-2" />
            <p className="text-xs font-medium">Loading document...</p>
          </div>
        ) : mode === 'edit-prompt' ? (
          <CueCardEditor />
        ) : activeDoc?.format.toLowerCase() === 'pdf' && docBytes ? (
          <PdfViewer
            documentId={activeDoc.id}
            data={docBytes}
            currentPage={currentPage}
            zoom={zoom}
            mode={mode as 'view' | 'annotate'}
            activeAnnotationType={annotationType}
            activeColor={annotationColor}
            onPageCountLoaded={setNumPages}
            onHasUnsavedAnnotations={setHasUnsavedAnnotations}
          />
        ) : activeDoc?.format.toLowerCase() === 'docx' && docBytes ? (
          <DocxViewer
            documentId={activeDoc.id}
            data={docBytes}
            zoom={zoom}
            onExtractToEditor={() => setMode('edit-prompt')}
          />
        ) : (
          <TextViewer
            documentId={activeDoc?.id || 'demo'}
            initialText={docText}
            onSaveText={handleSaveText}
            onExtractToEditor={() => setMode('edit-prompt')}
          />
        )}
      </div>
    </aside>
  );
};
