import React, { useEffect, useRef, useState } from 'react';
import {
  isBenignPdfError,
  openPdfDocument,
  type PDFDocumentProxy,
  type PdfDocumentSession,
  type RenderTask,
} from '../utils/pdfjs';
import { AlertTriangle } from '../../../ui/icons';

export const MAX_CANVAS_PIXELS = 16_777_216;

interface PdfViewerProps {
  documentId: string;
  data: Uint8Array;
  currentPage: number;
  zoom: number;
  onPageCountLoaded?: (pages: number) => void;
}

/**
 * Caps canvas backing-store pixel area to MAX_CANVAS_PIXELS so high-zoom Retina rendering
 * stays within macOS WKWebView Metal/IOSurface allocation limits while preserving aspect ratio.
 */
export function computeCappedCanvasMetrics(
  viewportWidth: number,
  viewportHeight: number,
  devicePixelRatio: number,
  maxPixels: number = MAX_CANVAS_PIXELS,
): { width: number; height: number; renderScale: number } {
  const safeDpr = Math.min(
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    2.0,
  );
  const safeWidth = Math.max(1, viewportWidth);
  const safeHeight = Math.max(1, viewportHeight);
  const desiredPixels = safeWidth * safeDpr * (safeHeight * safeDpr);
  const capFactor = desiredPixels > maxPixels ? Math.sqrt(maxPixels / desiredPixels) : 1;
  let renderScale = safeDpr * capFactor;
  let width = Math.max(1, Math.floor(safeWidth * renderScale));
  let height = Math.max(1, Math.floor(safeHeight * renderScale));

  if (width * height > maxPixels) {
    const clampRatio = Math.sqrt(maxPixels / (width * height));
    width = Math.max(1, Math.floor(width * clampRatio));
    height = Math.max(1, Math.floor(height * clampRatio));
    renderScale = Math.min(width / safeWidth, height / safeHeight);
  }

  return { width, height, renderScale };
}

/**
 * Releases canvas GPU/IOSurface backing memory immediately on cleanup/unmount.
 */
export function releaseCanvasElement(
  canvas: { width: number; height: number } | null | undefined,
): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function clearFrameCanvases(
  frame: HTMLDivElement | null,
  exceptCanvas?: HTMLCanvasElement,
): void {
  if (!frame) return;
  const existing = frame.querySelectorAll('canvas');
  for (const canvas of existing) {
    if (canvas !== exceptCanvas) {
      releaseCanvasElement(canvas);
    }
  }
  if (!exceptCanvas) {
    frame.replaceChildren();
  }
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
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(0);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const activeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const sessionRef = useRef<PdfDocumentSession | null>(null);
  const renderSeqRef = useRef<number>(0);

  const onPageCountLoadedRef = useRef(onPageCountLoaded);
  onPageCountLoadedRef.current = onPageCountLoaded;

  const cancelActiveRenderTask = () => {
    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // Ignored
      }
      renderTaskRef.current = null;
    }
  };

  // Release all canvas backing stores on component unmount.
  useEffect(() => {
    return () => {
      cancelActiveRenderTask();
      releaseCanvasElement(activeCanvasRef.current);
      activeCanvasRef.current = null;
      clearFrameCanvases(pageFrameRef.current);
    };
  }, []);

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

  // 1. Load PDF Document from Uint8Array offline-first using legacy PDF.js + dedicated module worker
  useEffect(() => {
    let isCancelled = false;
    let loadedDoc: PDFDocumentProxy | null = null;
    let activeSession: PdfDocumentSession | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);
    releaseCanvasElement(activeCanvasRef.current);
    activeCanvasRef.current = null;
    clearFrameCanvases(pageFrameRef.current);

    if (sessionRef.current) {
      void sessionRef.current.dispose(null);
      sessionRef.current = null;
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
        const session = await openPdfDocument({
          data: bufferCopy,
          useSystemFonts: true,
        });
        activeSession = session;

        if (isCancelled) {
          void session.dispose(null);
          return;
        }
        sessionRef.current = session;

        const doc = await session.loadingTask.promise;
        loadedDoc = doc;

        if (!isCancelled) {
          setPdfDoc(doc);
          onPageCountLoadedRef.current?.(doc.numPages);
          setLoading(false);
        } else {
          if (sessionRef.current === session) {
            sessionRef.current = null;
          }
          void session.dispose(doc);
        }
      } catch (err: unknown) {
        if (!isCancelled && !isBenignPdfError(err)) {
          console.error('[PdfViewer] Failed to load PDF:', err);
          setError(formatPdfLoadError(err));
          setLoading(false);
        }
      }
    };

    loadPdf();

    return () => {
      isCancelled = true;
      cancelActiveRenderTask();
      releaseCanvasElement(activeCanvasRef.current);
      activeCanvasRef.current = null;
      clearFrameCanvases(pageFrameRef.current);
      const sessionToDispose = activeSession ?? sessionRef.current;
      if (sessionRef.current === sessionToDispose) {
        sessionRef.current = null;
      }
      if (sessionToDispose) {
        void sessionToDispose.dispose(loadedDoc);
      } else if (loadedDoc) {
        void loadedDoc.cleanup().catch(() => {});
      }
    };
  }, [data]);

  // 2. Render Active PDF Page to Canvas with Auto-Fit, Cancellation & Pixel Area Cap
  useEffect(() => {
    if (!pdfDoc) return;

    let isEffectDisposed = false;
    renderSeqRef.current += 1;
    const currentSeq = renderSeqRef.current;

    cancelActiveRenderTask();

    let pendingCanvas: HTMLCanvasElement | null = null;
    let attachedToDom = false;

    const renderPage = async () => {
      try {
        const safePage = Math.max(1, Math.min(currentPage, pdfDoc.numPages));
        const page = await pdfDoc.getPage(safePage);
        if (isEffectDisposed || currentSeq !== renderSeqRef.current) return;

        const unscaledViewport = page.getViewport({ scale: 1.0 });
        const contentWidth = containerWidth || 640;
        // The page frame adds a 1px border on each side.
        const baseFitScale = Math.min(
          1.5,
          Math.max(1, contentWidth - 2) / unscaledViewport.width,
        );
        const effectiveScale = baseFitScale * zoom;

        const viewport = page.getViewport({ scale: effectiveScale });
        const { width, height, renderScale } = computeCappedCanvasMetrics(
          viewport.width,
          viewport.height,
          window.devicePixelRatio || 1,
        );

        // Keep the previous canvas visible until the new bitmap is ready.
        const canvas = document.createElement('canvas');
        pendingCanvas = canvas;
        canvas.className = 'block h-auto w-full';
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) {
          releaseCanvasElement(canvas);
          return;
        }

        const task = page.render({
          canvas,
          viewport,
          transform: renderScale !== 1 ? [renderScale, 0, 0, renderScale, 0, 0] : undefined,
        });
        renderTaskRef.current = task;

        await task.promise;

        if (!isEffectDisposed && currentSeq === renderSeqRef.current) {
          renderTaskRef.current = null;
          const frame = pageFrameRef.current;
          if (frame) {
            if (activeCanvasRef.current && activeCanvasRef.current !== canvas) {
              releaseCanvasElement(activeCanvasRef.current);
            }
            clearFrameCanvases(frame, canvas);
            frame.style.setProperty('--pdf-fit-limit', `${unscaledViewport.width * 1.5}px`);
            frame.replaceChildren(canvas);
            activeCanvasRef.current = canvas;
            attachedToDom = true;
          } else {
            releaseCanvasElement(canvas);
          }
        } else {
          releaseCanvasElement(canvas);
        }
      } catch (err: unknown) {
        if (!attachedToDom) {
          releaseCanvasElement(pendingCanvas);
        }
        if (isEffectDisposed || isBenignPdfError(err)) {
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
      isEffectDisposed = true;
      cancelActiveRenderTask();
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
