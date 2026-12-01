/**
 * Centralized PDF.js legacy runtime & Web Worker initialization helper.
 *
 * Uses `pdfjs-dist/legacy/build/pdf.mjs` so older macOS WKWebView (Safari 15+)
 * and Windows WebView2 engines receive polyfills for ES2025/2026 APIs such as
 * `Map.prototype.getOrInsertComputed` and `Math.sumPrecise`.
 *
 * In browser/Tauri environments, bundles `pdf.worker.mjs?worker` via Vite and
 * passes a `PDFWorker` port directly to `getDocument({ worker, ... })` to avoid
 * `getWorkerSrc()` blob-URL dynamic `import("tauri://...")` failures in WKWebView.
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

// Polyfill Promise.withResolvers for Safari 15–17.3 / older WebView2 engines
// since pdfjs-dist v6.5 legacy calls Promise.withResolvers() inside PDFDocumentLoadingTask.
type PromiseConstructorWithResolvers = PromiseConstructor & {
  withResolvers?: <T>() => {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};

const promiseCtor = Promise as PromiseConstructorWithResolvers;
if (typeof promiseCtor.withResolvers !== 'function') {
  promiseCtor.withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

export type {
  OnProgressParameters,
  PageViewport,
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

export type PDFWorker = pdfjsLib.PDFWorker;
export type PdfDocumentInitParameters = NonNullable<Parameters<typeof pdfjsLib.getDocument>[0]>;

export { pdfjsLib };

export interface PdfWorkerBundle {
  pdfWorker: PDFWorker;
  rawWorker: Worker;
  destroy: () => void;
}

export interface CreatePdfWorkerOptions {
  /** Optional Worker constructor override (primarily for tests). */
  WorkerClass?: (new () => Worker) | null;
  /** Optional async loader override for the bundled ?worker module. */
  loadWorkerClass?: () => Promise<(new () => Worker) | null>;
  /** Optional async loader override for the in-process fake worker module. */
  loadFakeWorkerModule?: () => Promise<unknown>;
}

export interface PdfDocumentSession {
  loadingTask: pdfjsLib.PDFDocumentLoadingTask;
  workerBundle: PdfWorkerBundle | null;
  dispose: (doc?: pdfjsLib.PDFDocumentProxy | null) => Promise<void>;
}

const DESTROY_TIMEOUT_MS = 250;

let fakeWorkerInitPromise: Promise<void> | null = null;

async function ensureBrowserFakeWorkerFallback(options?: CreatePdfWorkerOptions): Promise<void> {
  const globalTarget = globalThis as typeof globalThis & {
    pdfjsWorker?: { WorkerMessageHandler?: unknown };
  };
  if (globalTarget.pdfjsWorker?.WorkerMessageHandler) {
    return;
  }

  if (!fakeWorkerInitPromise) {
    fakeWorkerInitPromise = (async () => {
      try {
        const mod = options?.loadFakeWorkerModule
          ? await options.loadFakeWorkerModule()
          : // @ts-expect-error pdfjs-dist legacy worker module does not ship a .d.mts file
            await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
        const handler =
          mod && typeof mod === 'object' && 'WorkerMessageHandler' in mod
            ? (mod as { WorkerMessageHandler?: unknown }).WorkerMessageHandler
            : undefined;
        if (handler && !globalTarget.pdfjsWorker?.WorkerMessageHandler) {
          globalTarget.pdfjsWorker = { WorkerMessageHandler: handler };
        }
      } catch (err) {
        console.warn('[pdfjs] Failed to initialize main-thread PDF.js worker fallback:', err);
      }
    })();
  }

  await fakeWorkerInitPromise;
}

/**
 * Instantiates a dedicated module Web Worker for PDF.js in browser/Tauri environments,
 * returning `null` in Node.js or when Worker construction fails so PDF.js falls back cleanly.
 */
export async function createPdfWorker(
  options?: CreatePdfWorkerOptions,
): Promise<PdfWorkerBundle | null> {
  const hasExplicitWorker = Boolean(options?.WorkerClass || options?.loadWorkerClass);
  const isBrowser = typeof window !== 'undefined';

  if (!hasExplicitWorker && (!isBrowser || typeof Worker === 'undefined')) {
    if (isBrowser && typeof Worker === 'undefined') {
      await ensureBrowserFakeWorkerFallback(options);
    }
    return null;
  }

  let rawWorker: Worker | null = null;
  let pdfWorker: PDFWorker | null = null;

  try {
    const WorkerCtor = options?.WorkerClass
      ? options.WorkerClass
      : options?.loadWorkerClass
        ? await options.loadWorkerClass()
        : (await import('pdfjs-dist/legacy/build/pdf.worker.mjs?worker')).default;

    if (!WorkerCtor) {
      if (isBrowser) {
        await ensureBrowserFakeWorkerFallback(options);
      }
      return null;
    }

    rawWorker = new WorkerCtor();
    pdfWorker = pdfjsLib.PDFWorker.create({ port: rawWorker });

    let destroyed = false;
    const activeWorker = rawWorker;
    const activePdfWorker = pdfWorker;
    return {
      pdfWorker: activePdfWorker,
      rawWorker: activeWorker,
      destroy: () => {
        if (destroyed) return;
        destroyed = true;
        try {
          activePdfWorker.destroy();
        } catch {
          // Ignore disposal errors
        }
        try {
          activeWorker.terminate();
        } catch {
          // Ignore termination errors
        }
      },
    };
  } catch (err) {
    console.warn('[pdfjs] Dedicated PDF worker unavailable, falling back to in-process worker:', err);
    try {
      pdfWorker?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      rawWorker?.terminate();
    } catch {
      // Ignore cleanup errors
    }
    if (isBrowser || options?.loadFakeWorkerModule) {
      await ensureBrowserFakeWorkerFallback(options);
    }
    return null;
  }
}

async function destroyLoadingTaskSafely(
  loadingTask: pdfjsLib.PDFDocumentLoadingTask,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      loadingTask.destroy().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DESTROY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Cleanly disposes a PDF document proxy, loading task, and dedicated worker/port.
 */
export async function disposePdfDocument(resources: {
  doc?: pdfjsLib.PDFDocumentProxy | null;
  loadingTask?: pdfjsLib.PDFDocumentLoadingTask | null;
  workerBundle?: PdfWorkerBundle | null;
}): Promise<void> {
  const { doc, loadingTask, workerBundle } = resources;
  if (doc) {
    await doc.cleanup().catch(() => {});
  }
  try {
    if (loadingTask) {
      await destroyLoadingTaskSafely(loadingTask);
    }
  } finally {
    workerBundle?.destroy();
  }
}

/**
 * Opens a PDF document using the legacy build and dedicated Vite module worker when supported.
 */
export async function openPdfDocument(
  params: PdfDocumentInitParameters,
  options?: CreatePdfWorkerOptions,
): Promise<PdfDocumentSession> {
  const workerBundle = await createPdfWorker(options);
  const loadingTask = pdfjsLib.getDocument(
    workerBundle ? { ...params, worker: workerBundle.pdfWorker } : params,
  );

  let disposed = false;
  const dispose = async (doc?: pdfjsLib.PDFDocumentProxy | null): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await disposePdfDocument({ doc, loadingTask, workerBundle });
  };

  return {
    loadingTask,
    workerBundle,
    dispose,
  };
}

/**
 * Returns true for benign cancellation / teardown errors emitted during fast document switching.
 */
export function isBenignPdfError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof pdfjsLib.RenderingCancelledException || err instanceof pdfjsLib.AbortException) {
    return true;
  }

  let name = '';
  let message = '';
  if (typeof err === 'object') {
    if ('name' in err && typeof (err as { name?: unknown }).name === 'string') {
      name = (err as { name: string }).name;
    }
    if ('message' in err && typeof (err as { message?: unknown }).message === 'string') {
      message = (err as { message: string }).message;
    }
  } else if (typeof err === 'string') {
    message = err;
  }

  if (name === 'RenderingCancelledException' || name === 'AbortException') {
    return true;
  }

  return (
    message.includes('Worker was destroyed') ||
    message.includes('Worker was terminated') ||
    message.includes('Loading aborted')
  );
}
