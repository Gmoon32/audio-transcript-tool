import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import type {
  AnnotationPoint,
  AnnotationType,
  DocumentAnnotation,
  DocumentAnnotationInput,
} from '../types';
import { getDocumentAnnotations, saveDocumentAnnotations } from '../api';

// Configure Vite Web Worker for pdfjs-dist
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfViewerProps {
  documentId: string;
  data: Uint8Array;
  currentPage: number;
  zoom: number;
  mode: 'view' | 'annotate';
  activeAnnotationType?: AnnotationType;
  activeColor?: string;
  onPageCountLoaded?: (pages: number) => void;
  onHasUnsavedAnnotations?: (hasChanges: boolean) => void;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({
  documentId,
  data,
  currentPage,
  zoom,
  mode,
  activeAnnotationType = 'Highlight',
  activeColor = '#fef08a',
  onPageCountLoaded,
  onHasUnsavedAnnotations,
}) => {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Annotations state: all annotations for this document
  const [annotations, setAnnotations] = useState<DocumentAnnotationInput[]>([]);
  const [hasUnsaved, setHasUnsaved] = useState<boolean>(false);
  const [isDrawing, setIsDrawing] = useState<boolean>(false);
  const currentPathRef = useRef<AnnotationPoint[]>([]);

  // DOM & Animation Refs
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const loadingTaskRef = useRef<pdfjsLib.PDFDocumentLoadingTask | null>(null);
  const renderSeqRef = useRef<number>(0);
  const animFrameRef = useRef<number | null>(null);

  // 1. Load PDF Document from Uint8Array with Resource Cleanup (destroy/cleanup)
  useEffect(() => {
    let isCancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    setLoading(true);
    setError(null);

    // Cancel any previous loading task
    if (loadingTaskRef.current) {
      try {
        loadingTaskRef.current.destroy().catch(() => {});
      } catch {
        // Ignored
      }
      loadingTaskRef.current = null;
    }

    const loadPdf = async () => {
      try {
        // Clone data buffer to prevent detached ArrayBuffer errors
        const bufferCopy = data.slice();
        const loadingTask = pdfjsLib.getDocument({
          data: bufferCopy,
          cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist/cmaps/',
          cMapPacked: true,
        });
        loadingTaskRef.current = loadingTask;

        const doc = await loadingTask.promise;
        loadedDoc = doc;

        if (!isCancelled) {
          setPdfDoc(doc);
          onPageCountLoaded?.(doc.numPages);
          setLoading(false);
        } else {
          // If already unmounted before resolution, clean up immediately
          doc.cleanup().catch(() => {});
          loadingTask.destroy().catch(() => {});
        }
      } catch (err: unknown) {
        if (!isCancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[PdfViewer] Failed to load PDF:', err);
          setError(`Failed to parse PDF document: ${msg}`);
          setLoading(false);
        }
      }
    };

    loadPdf();

    return () => {
      isCancelled = true;
      if (loadedDoc) {
        // Free browser memory, WASM buffers, and worker thread caches
        loadedDoc.cleanup().catch(() => {});
      }
      if (loadingTaskRef.current) {
        loadingTaskRef.current.destroy().catch(() => {});
        loadingTaskRef.current = null;
      }
    };
  }, [data, onPageCountLoaded]);

  // 2. Load existing annotations for this document
  useEffect(() => {
    let isCancelled = false;

    getDocumentAnnotations(documentId)
      .then((loaded) => {
        if (!isCancelled) {
          const mapped: DocumentAnnotationInput[] = loaded.map((a: DocumentAnnotation) => ({
            id: a.id,
            pageNumber: a.pageNumber,
            annotationType: a.annotationType,
            color: a.color,
            geometry: a.geometry,
            contentText: a.contentText,
            author: a.author,
          }));
          setAnnotations(mapped);
          setHasUnsaved(false);
          onHasUnsavedAnnotations?.(false);
        }
      })
      .catch((err) => {
        console.warn('[PdfViewer] Could not fetch annotations:', err);
      });

    return () => {
      isCancelled = true;
    };
  }, [documentId, onHasUnsavedAnnotations]);

  // 3. Redraw Overlay Canvas (Annotations for current page with smooth Bezier curves)
  const redrawAnnotations = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, overlay.width, overlay.height);

    const pageAnnotations = annotations.filter((a) => a.pageNumber === currentPage);

    pageAnnotations.forEach((anno) => {
      ctx.save();
      if (anno.annotationType === 'Highlight') {
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = anno.color;
        ctx.lineWidth = Math.max(12, 18 * zoom);
        ctx.lineCap = 'square';
        ctx.lineJoin = 'round';
      } else if (anno.annotationType === 'Ink') {
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = anno.color;
        ctx.lineWidth = Math.max(2, 2.5 * zoom);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
      }

      const pts = anno.geometry.points;
      if (pts && pts.length > 0) {
        ctx.beginPath();
        if (pts.length === 1) {
          ctx.arc(pts[0].x * overlay.width, pts[0].y * overlay.height, 2, 0, 2 * Math.PI);
          ctx.fill();
        } else if (pts.length === 2) {
          ctx.moveTo(pts[0].x * overlay.width, pts[0].y * overlay.height);
          ctx.lineTo(pts[1].x * overlay.width, pts[1].y * overlay.height);
          ctx.stroke();
        } else {
          // Smooth Quadratic Bezier curve between points
          ctx.moveTo(pts[0].x * overlay.width, pts[0].y * overlay.height);
          for (let i = 1; i < pts.length - 1; i++) {
            const midX = ((pts[i].x + pts[i + 1].x) / 2) * overlay.width;
            const midY = ((pts[i].y + pts[i + 1].y) / 2) * overlay.height;
            ctx.quadraticCurveTo(pts[i].x * overlay.width, pts[i].y * overlay.height, midX, midY);
          }
          const last = pts[pts.length - 1];
          ctx.lineTo(last.x * overlay.width, last.y * overlay.height);
          ctx.stroke();
        }
      }

      // Render Text Sticky Notes
      if (
        anno.annotationType === 'Text' &&
        anno.geometry.x !== undefined &&
        anno.geometry.y !== undefined
      ) {
        const x = anno.geometry.x * overlay.width;
        const y = anno.geometry.y * overlay.height;
        const noteWidth = Math.max(140, 160 * zoom);
        const noteHeight = Math.max(40, 48 * zoom);

        // Sticky note card
        ctx.fillStyle = anno.color || '#fef08a';
        ctx.strokeStyle = '#713f12';
        ctx.lineWidth = 1;
        ctx.fillRect(x, y, noteWidth, noteHeight);
        ctx.strokeRect(x, y, noteWidth, noteHeight);

        ctx.fillStyle = '#1c1917';
        ctx.font = `${Math.max(10, Math.floor(11 * zoom))}px sans-serif`;
        ctx.fillText(anno.contentText || 'Note', x + 6 * zoom, y + 18 * zoom, noteWidth - 12 * zoom);
      }

      ctx.restore();
    });
  }, [annotations, currentPage, zoom]);

  // 4. Render Active PDF Page to Canvas with Cancellation & DPR Capping
  useEffect(() => {
    if (!pdfDoc) return;

    renderSeqRef.current += 1;
    const currentSeq = renderSeqRef.current;

    // Immediately cancel any previous ongoing render task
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
        const page = await pdfDoc.getPage(currentPage);
        if (currentSeq !== renderSeqRef.current) return;

        // Cap DPR to 2.0 to prevent excessive VRAM allocations on 4K/5K screens
        const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
        const viewport = page.getViewport({ scale: zoom });

        const canvas = pdfCanvasRef.current;
        const overlay = overlayCanvasRef.current;
        if (!canvas || !overlay) return;

        // Set dimensions for high-DPI rendering
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        overlay.width = Math.floor(viewport.width);
        overlay.height = Math.floor(viewport.height);
        overlay.style.width = `${Math.floor(viewport.width)}px`;
        overlay.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const renderContext = {
          canvas: canvas,
          canvasContext: ctx,
          viewport: viewport,
        };

        const task = page.render(renderContext);
        renderTaskRef.current = task;

        await task.promise;

        if (currentSeq === renderSeqRef.current) {
          renderTaskRef.current = null;
          redrawAnnotations();
        }
      } catch (err: unknown) {
        // Ignore expected cancellation exceptions caused by fast page turning or zooming
        if (err instanceof Error && err.name === 'RenderingCancelledException') {
          return;
        }
        if (currentSeq === renderSeqRef.current) {
          console.error('[PdfViewer] Page render error:', err);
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
  }, [pdfDoc, currentPage, zoom, redrawAnnotations]);

  // 5. Redraw annotations whenever annotations change
  useEffect(() => {
    redrawAnnotations();
  }, [redrawAnnotations]);

  // 6. Interactive Drawing Handlers (Optimized with requestAnimationFrame)
  const getNormalizedCoords = (e: React.PointerEvent<HTMLCanvasElement>): AnnotationPoint => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return { x: 0, y: 0 };
    const rect = overlay.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    return {
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    };
  };

  const drawLiveStroke = () => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    ctx.save();
    if (activeAnnotationType === 'Highlight') {
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = activeColor;
      ctx.lineWidth = Math.max(12, 18 * zoom);
      ctx.lineCap = 'square';
      ctx.lineJoin = 'round';
    } else {
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = activeColor;
      ctx.lineWidth = Math.max(2, 2.5 * zoom);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    }

    const pts = currentPathRef.current;
    if (pts.length >= 2) {
      const p1 = pts[pts.length - 2];
      const p2 = pts[pts.length - 1];
      ctx.beginPath();
      ctx.moveTo(p1.x * overlay.width, p1.y * overlay.height);
      ctx.lineTo(p2.x * overlay.width, p2.y * overlay.height);
      ctx.stroke();
    }
    ctx.restore();
    animFrameRef.current = null;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mode !== 'annotate') return;
    overlayCanvasRef.current?.setPointerCapture(e.pointerId);

    const pt = getNormalizedCoords(e);

    if (activeAnnotationType === 'Text') {
      const noteText = window.prompt('Enter IELTS Cue Card Note:');
      if (noteText && noteText.trim()) {
        const newAnno: DocumentAnnotationInput = {
          pageNumber: currentPage,
          annotationType: 'Text',
          color: activeColor,
          geometry: { x: pt.x, y: pt.y },
          contentText: noteText.trim(),
        };
        const next = [...annotations, newAnno];
        setAnnotations(next);
        setHasUnsaved(true);
        onHasUnsavedAnnotations?.(true);
      }
      return;
    }

    setIsDrawing(true);
    currentPathRef.current = [pt];
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawing || mode !== 'annotate') return;
    const pt = getNormalizedCoords(e);
    currentPathRef.current.push(pt);

    // Schedule RAF for smooth, un-throttled canvas rendering
    if (!animFrameRef.current) {
      animFrameRef.current = requestAnimationFrame(drawLiveStroke);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawing) return;
    setIsDrawing(false);
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    overlayCanvasRef.current?.releasePointerCapture(e.pointerId);

    if (currentPathRef.current.length > 1) {
      const newAnno: DocumentAnnotationInput = {
        pageNumber: currentPage,
        annotationType: activeAnnotationType,
        color: activeColor,
        geometry: {
          points: [...currentPathRef.current],
        },
      };

      const next = [...annotations, newAnno];
      setAnnotations(next);
      setHasUnsaved(true);
      onHasUnsavedAnnotations?.(true);
    }
    currentPathRef.current = [];
  };

  // Expose save annotations handler
  const handleSaveAnnotations = async () => {
    try {
      await saveDocumentAnnotations(documentId, annotations);
      setHasUnsaved(false);
      onHasUnsavedAnnotations?.(false);
    } catch (err) {
      console.error('[PdfViewer] Failed to save annotations:', err);
    }
  };

  // Expose clear annotations handler
  const handleClearPageAnnotations = () => {
    const remaining = annotations.filter((a) => a.pageNumber !== currentPage);
    setAnnotations(remaining);
    setHasUnsaved(true);
    onHasUnsavedAnnotations?.(true);
  };

  // Attach methods to DOM container for parent QuestionToolbar access if needed
  useEffect(() => {
    const el = containerRef.current as (HTMLDivElement & {
      saveAnnotations?: () => Promise<void>;
      clearAnnotations?: () => void;
      hasUnsaved?: boolean;
    }) | null;
    if (el) {
      el.saveAnnotations = handleSaveAnnotations;
      el.clearAnnotations = handleClearPageAnnotations;
      el.hasUnsaved = hasUnsaved;
    }
  });

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-zinc-500">
        <div className="h-7 w-7 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-800 mb-3" />
        <p className="text-xs font-medium">Loading IELTS Question PDF...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-6 text-center text-red-700 m-4">
        <p className="font-semibold text-sm">PDF Rendering Error</p>
        <p className="mt-1 text-xs">{error}</p>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative flex flex-col items-center justify-start overflow-auto p-4 bg-zinc-200/60 min-h-[450px]"
    >
      {/* Centered Document Page Card */}
      <div className="relative shadow-lg ring-1 ring-zinc-900/10 bg-white transition-transform">
        <canvas ref={pdfCanvasRef} className="block" />
        <canvas
          ref={overlayCanvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          className={`absolute inset-0 select-none ${
            mode === 'annotate'
              ? activeAnnotationType === 'Highlight'
                ? 'cursor-crosshair'
                : activeAnnotationType === 'Text'
                  ? 'cursor-text'
                  : 'cursor-crosshair'
              : 'pointer-events-none'
          }`}
        />
      </div>
    </div>
  );
};
