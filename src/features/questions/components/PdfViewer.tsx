import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { AlertTriangle } from '../../../ui/icons';

// Configure Vite Web Worker for offline-first pdfjs-dist rendering
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfViewerProps {
  documentId: string;
  data: Uint8Array;
  currentPage: number;
  zoom: number;
  onPageCountLoaded?: (pages: number) => void;
}

function formatPdfLoadError(err: unknown): string {
  if (err && typeof err === 'object') {
    const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
    const message = 'message' in err ? String((err as { message?: unknown }).message) : '';
    if (name === 'PasswordException') {
      return 'This PDF is password-protected or encrypted and cannot be opened.';
    }
    if (name === 'InvalidPDFException') {
      return 'This file appears to be corrupted or is not a valid PDF document.';
    }
    if (name === 'MissingPDFException') {
      return 'PDF document data could not be found.';
    }
    if (message) {
      return `Unable to open PDF document: ${message}`;
    }
  }
  return 'Unable to render this PDF document. The file may be corrupted or unsupported.';
}

export const PdfViewer: React.FC<PdfViewerProps> = ({
  data,
  currentPage,
  zoom,
  onPageCountLoaded,
}) => {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(0);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const loadingTaskRef = useRef<pdfjsLib.PDFDocumentLoadingTask | null>(null);
  const renderSeqRef = useRef<number>(0);

  const onPageCountLoadedRef = useRef(onPageCountLoaded);
  onPageCountLoadedRef.current = onPageCountLoaded;

  // Resize the existing canvas with CSS during a split drag and redraw at rest.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const workspace = el.closest('.studio-workspace');

    const isSplitResizing = () => workspace?.hasAttribute('data-split-resizing');
    const updateWidth = (rawWidth: number) => {
      const next = Math.round(rawWidth);
      if (next > 0) {
        setContainerWidth(next);
      }
    };

    const measureContentWidth = () => {
      if (isSplitResizing()) return;
      const style = getComputedStyle(el);
      updateWidth(el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    };
    measureContentWidth();

    const resizeEndObserver = new MutationObserver(measureContentWidth);
    if (workspace) {
      resizeEndObserver.observe(workspace, { attributeFilter: ['data-split-resizing'] });
    }

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureContentWidth);
      return () => {
        window.removeEventListener('resize', measureContentWidth);
        resizeEndObserver.disconnect();
      };
    }

    const observer = new ResizeObserver((entries) => {
      if (isSplitResizing()) return;
      for (const entry of entries) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      resizeEndObserver.disconnect();
    };
  }, []);

  // 1. Load PDF Document from Uint8Array offline-first (no external CDNs)
  useEffect(() => {
    let isCancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    setLoading(true);
    setError(null);
    setPdfDoc(null);

    if (loadingTaskRef.current) {
      try {
        loadingTaskRef.current.destroy().catch(() => {});
      } catch {
        // Ignored
      }
      loadingTaskRef.current = null;
    }

    if (!data || data.byteLength === 0) {
      setError('PDF file is empty (0 bytes) or unreadable.');
      setLoading(false);
      return;
    }

    const loadPdf = async () => {
      try {
        // Clone buffer to prevent detached ArrayBuffer issues inside PDF.js worker
        const bufferCopy = data.slice();
        const loadingTask = pdfjsLib.getDocument({
          data: bufferCopy,
          useSystemFonts: true,
        });
        loadingTaskRef.current = loadingTask;

        const doc = await loadingTask.promise;
        loadedDoc = doc;

        if (!isCancelled) {
          setPdfDoc(doc);
          onPageCountLoadedRef.current?.(doc.numPages);
          setLoading(false);
        } else {
          doc.cleanup().catch(() => {});
          loadingTask.destroy().catch(() => {});
        }
      } catch (err: unknown) {
        if (!isCancelled) {
          console.error('[PdfViewer] Failed to load PDF:', err);
          setError(formatPdfLoadError(err));
          setLoading(false);
        }
      }
    };

    loadPdf();

    return () => {
      isCancelled = true;
      if (loadedDoc) {
        loadedDoc.cleanup().catch(() => {});
      }
      if (loadingTaskRef.current) {
        loadingTaskRef.current.destroy().catch(() => {});
        loadingTaskRef.current = null;
      }
    };
  }, [data]);

  // 2. Render Active PDF Page to Canvas with Auto-Fit, Cancellation & DPR Capping (max 2.0)
  useEffect(() => {
    if (!pdfDoc) return;

    renderSeqRef.current += 1;
    const currentSeq = renderSeqRef.current;

    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // Ignored
      }
      renderTaskRef.current = null;
    }

    const renderPage = async () => {
      try {
        const safePage = Math.max(1, Math.min(currentPage, pdfDoc.numPages));
        const page = await pdfDoc.getPage(safePage);
        if (currentSeq !== renderSeqRef.current) return;

        const unscaledViewport = page.getViewport({ scale: 1.0 });
        const contentWidth = containerWidth || 640;
        // The page frame adds a 1px border on each side.
        const baseFitScale = Math.min(
          1.5,
          Math.max(1, contentWidth - 2) / unscaledViewport.width,
        );
        const effectiveScale = baseFitScale * zoom;

        const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
        const viewport = page.getViewport({ scale: effectiveScale });

        // Keep the previous canvas visible until the new bitmap is ready.
        const canvas = document.createElement('canvas');
        canvas.className = 'block h-auto w-full';
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const task = page.render({
          canvas,
          canvasContext: ctx,
          viewport,
        });
        renderTaskRef.current = task;

        await task.promise;

        if (currentSeq === renderSeqRef.current) {
          renderTaskRef.current = null;
          const frame = pageFrameRef.current;
          frame?.style.setProperty('--pdf-fit-limit', `${unscaledViewport.width * 1.5}px`);
          frame?.replaceChildren(canvas);
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'RenderingCancelledException') {
          return;
        }
        if (currentSeq === renderSeqRef.current) {
          console.error('[PdfViewer] Page render error:', err);
          setError(formatPdfLoadError(err));
        }
      }
    };

    renderPage();

    return () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // Ignored
        }
        renderTaskRef.current = null;
      }
    };
  }, [pdfDoc, currentPage, zoom, containerWidth]);

  return (
    <div ref={scrollContainerRef} className="h-full overflow-auto bg-[var(--bg-canvas)] p-4 sm:p-6 [scrollbar-gutter:stable]">
      {loading && (
        <div className="flex h-full flex-col items-center justify-center p-12 text-[var(--text-secondary)]">
          <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-[var(--accent-primary)]" />
          <p className="text-[13px] font-medium">Loading PDF document...</p>
        </div>
      )}

      {error && (
        <div className="flex h-full items-center justify-center p-4">
          <div className="max-w-md rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-5 text-center">
            <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg border border-[#FECACA] bg-[#FFFFFF] text-[#C93B2B]">
              <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <p className="text-[14px] font-semibold text-[var(--text-primary)]">Unable to display PDF</p>
            <p className="mt-1 text-[13px] leading-relaxed text-[#C93B2B]">{error}</p>
          </div>
        </div>
      )}

      {!error && (
        <div
          ref={pageFrameRef}
          style={{ width: `calc(clamp(1px, 100% - 2px, var(--pdf-fit-limit, 640px)) * ${zoom} + 2px)` }}
          className={`document-sheet mx-auto overflow-hidden border border-[var(--border-subtle)] bg-white ${
            loading ? 'hidden' : 'block'
          }`}
        />
      )}
    </div>
  );
};

export default PdfViewer;
