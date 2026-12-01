import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'vite';

describe('PDF.js legacy runtime & disposal helpers', () => {
  it('uses pdfjs-dist/legacy/build/pdf.mjs without Node legacy or Math.sumPrecise warnings', async () => {
    const pdfjsHelperPath = resolve('src/features/questions/utils/pdfjs.ts');
    const source = readFileSync(pdfjsHelperPath, 'utf8');
    assert.match(source, /pdfjs-dist\/legacy\/build\/pdf\.mjs/);
    assert.match(source, /pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs\?worker/);
    assert.doesNotMatch(source, /from\s+['"]pdfjs-dist['"]/);

    const { openPdfDocument, isBenignPdfError } = await import('../utils/pdfjs.ts');

    assert.equal(isBenignPdfError(new Error('Worker was destroyed')), true);
    assert.equal(isBenignPdfError(new Error('Worker was terminated.')), true);
    assert.equal(isBenignPdfError(new Error('Loading aborted')), true);
    assert.equal(
      isBenignPdfError(Object.assign(new Error('Rendering cancelled, page 1'), { name: 'RenderingCancelledException' })),
      true,
    );
    assert.equal(
      isBenignPdfError(Object.assign(new Error('Wrong password'), { name: 'PasswordException' })),
      false,
    );

    // Worker-capable boundary test: verifies PDFWorker receives port and dispose cleans up both
    let terminated = false;
    class FakeWorker {
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      terminate() {
        terminated = true;
      }
    }

    const session = await openPdfDocument(
      { data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]) },
      {
        WorkerClass: FakeWorker as unknown as new () => Worker,
      },
    );
    assert.ok(session.workerBundle, 'expected workerBundle when WorkerClass succeeds');
    await session.dispose();
    assert.equal(terminated, true, 'dispose must terminate underlying Worker port');

    // Throwing Worker fallback test: gracefully falls back instead of crashing
    const fallbackSession = await openPdfDocument(
      { data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]) },
      {
        WorkerClass: class BrokenWorker {
          constructor() {
            throw new Error('Worker blocked by WebView policy');
          }
        } as unknown as new () => Worker,
        loadFakeWorkerModule: async () => ({}),
      },
    );
    assert.equal(fallbackSession.workerBundle, null);
    await fallbackSession.dispose();
  });

  it('extractPdfBlocks uses utils/pdfjs.ts instead of non-legacy pdfjs-dist', () => {
    const extractorSource = readFileSync(
      resolve('src/features/questions/parser/pdfExtractor.ts'),
      'utf8',
    );
    assert.match(extractorSource, /\.\.\/utils\/pdfjs\.ts/);
    assert.doesNotMatch(extractorSource, /['"]pdfjs-dist['"]/);
    assert.doesNotMatch(extractorSource, /GlobalWorkerOptions\.workerSrc/);
  });

  it('vite.config.ts configures ES worker format and Safari 15 / WebView2 compatible build target', async () => {
    const viteConfigHref = new URL('../../../../vite.config.ts', import.meta.url).href;
    const configMod = (await import(viteConfigHref)) as {
      default: (env: { mode: string; command: string }) => {
        worker?: { format?: string };
        build?: { target?: string | string[] };
      };
    };
    const resolved = configMod.default({ mode: 'production', command: 'build' });
    assert.equal(resolved.worker?.format, 'es');
    const target = resolved.build?.target;
    assert.ok(target, 'vite build.target must be set');
    const targets = Array.isArray(target) ? target : [target];
    assert.ok(targets.some((t) => /safari1[0-5]/i.test(t)), `Expected Safari 15 compatible target, got ${JSON.stringify(targets)}`);
  });
});

describe('PdfViewer canvas caps, cleanup & legacy worker integration', () => {
  it('caps Retina 2.5x zoom canvas area to MAX_CANVAS_PIXELS (16_777_216) and zeroes canvases on cleanup', async () => {
    const pdfViewerSource = readFileSync(
      resolve('src/features/questions/components/PdfViewer.tsx'),
      'utf8',
    );
    assert.match(pdfViewerSource, /\.\.\/utils\/pdfjs/);
    assert.doesNotMatch(pdfViewerSource, /['"]pdfjs-dist/);
    assert.doesNotMatch(pdfViewerSource, /GlobalWorkerOptions\.workerSrc/);
    assert.match(pdfViewerSource, /isBenignPdfError/);

    const viteServer = await createServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
    });

    try {
      const mod = (await viteServer.ssrLoadModule(
        '/src/features/questions/components/PdfViewer.tsx',
      )) as {
        MAX_CANVAS_PIXELS: number;
        computeCappedCanvasMetrics: (
          viewportWidth: number,
          viewportHeight: number,
          devicePixelRatio: number,
        ) => { width: number; height: number; renderScale: number };
        releaseCanvasElement: (canvas: { width: number; height: number }) => void;
      };

      assert.equal(mod.MAX_CANVAS_PIXELS, 16_777_216);

      // Normal 1x zoom on Retina (dpr = 2) stays uncapped at full 2x DPR
      const normal = mod.computeCappedCanvasMetrics(892.5, 1263, 2.0);
      assert.equal(normal.renderScale, 2.0);
      assert.equal(normal.width, 1785);
      assert.equal(normal.height, 2526);
      assert.ok(normal.width * normal.height <= 16_777_216);

      // Retina macOS 2.5x zoom (2231.25 x 3157.5 @ 2.0 DPR = ~28.1M px) must cap <= 16_777_216
      const zoomed = mod.computeCappedCanvasMetrics(2231.25, 3157.5, 2.0);
      assert.ok(zoomed.width * zoomed.height <= 16_777_216, `Expected <= 16777216, got ${zoomed.width * zoomed.height}`);
      assert.ok(zoomed.renderScale < 2.0 && zoomed.renderScale > 1.0);
      assert.ok(Math.abs(zoomed.width / zoomed.height - 2231.25 / 3157.5) < 0.01);

      // Extreme panoramic dimension remains strictly capped
      const extreme = mod.computeCappedCanvasMetrics(20_000_000, 2, 2.0);
      assert.ok(extreme.width * extreme.height <= 16_777_216);

      // Cleanup zeroes backing store dimensions
      const mockCanvas = { width: 1785, height: 2526 };
      mod.releaseCanvasElement(mockCanvas);
      assert.equal(mockCanvas.width, 0);
      assert.equal(mockCanvas.height, 0);
    } finally {
      await viteServer.close();
    }
  });
});

describe('DocxViewer WebKit compatibility & base64 image handling', () => {
  it('uses useBase64URL: true, avoids CSS zoom and content-visibility: auto, and computes transform: scale layout', async () => {
    const docxViewerSource = readFileSync(
      resolve('src/features/questions/components/DocxViewer.tsx'),
      'utf8',
    );
    assert.match(docxViewerSource, /useBase64URL:\s*true/);
    assert.doesNotMatch(docxViewerSource, /content-visibility:\s*auto/i);
    assert.doesNotMatch(docxViewerSource, /\{\s*zoom\s*:/);

    const viteServer = await createServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
    });

    try {
      const mod = (await viteServer.ssrLoadModule(
        '/src/features/questions/components/DocxViewer.tsx',
      )) as {
        computeDocxLayoutScale: (
          unscaledWidth: number,
          unscaledHeight: number,
          zoom: number,
        ) => {
          zoomRatio: number;
          wrapperStyle: Record<string, string> | undefined;
          sheetStyle: Record<string, string> | undefined;
        };
      };

      const atOne = mod.computeDocxLayoutScale(760, 1000, 1);
      assert.equal(atOne.zoomRatio, 1);
      assert.equal(atOne.wrapperStyle, undefined);
      assert.equal(atOne.sheetStyle, undefined);

      const zoomedIn = mod.computeDocxLayoutScale(760, 1000, 1.5);
      assert.equal(zoomedIn.zoomRatio, 1.5);
      assert.deepEqual(zoomedIn.wrapperStyle, { width: '1140px', height: '1500px' });
      assert.equal(zoomedIn.sheetStyle?.transform, 'scale(1.5)');
      assert.equal(zoomedIn.sheetStyle?.transformOrigin, 'top left');
      assert.equal(zoomedIn.sheetStyle?.width, '760px');

      const zoomedOut = mod.computeDocxLayoutScale(760, 1000, 0.75);
      assert.deepEqual(zoomedOut.wrapperStyle, { width: '570px', height: '750px' });
      assert.equal(zoomedOut.sheetStyle?.transform, 'scale(0.75)');
    } finally {
      await viteServer.close();
    }
  });
});

describe('QuestionPanel & questions API macOS/Windows compatibility', () => {
  it('normalizes macOS APFS NFD filenames to NFC in questions/api.ts', async () => {
    const apiSource = readFileSync(resolve('src/features/questions/api.ts'), 'utf8');
    assert.match(apiSource, /\.normalize\('NFC'\)/);

    const apiMod = await import('../api.ts');

    // macOS APFS NFD Vietnamese filename ("Quý IV — Tiếng Anh.pdf")
    const nfdName = 'Quy\u0301 IV \u2014 Tie\u0302\u0301ng Anh.pdf';
    const nfcName = nfdName.normalize('NFC');
    assert.notEqual(nfdName, nfcName);

    const meta = apiMod.normalizeDocumentMetadata({
      id: '11111111-1111-4111-8111-111111111111',
      original_filename: nfdName,
      stored_filename: nfdName,
    });
    assert.equal(meta.originalFilename, nfcName);
    assert.equal(meta.storedFilename, nfcName);
    assert.equal(meta.format, 'Pdf');
  });

  it('fixes multi-dot extension parsing, UTF-16 LE/BE BOM decoding, and separates dialog vs import errors in QuestionPanel', async () => {
    const viteServer = await createServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
    });

    try {
      const mod = (await viteServer.ssrLoadModule(
        '/src/features/questions/components/QuestionPanel.tsx',
      )) as {
        validateDocumentExtension: (filename: string) => { valid: boolean; error?: string };
        getDocumentFormatFromFilename: (filename: string) => 'Pdf' | 'Docx' | 'Txt';
        decodeClientTextBytes: (bytes: Uint8Array) => string;
        runNativeDocumentDialogImport: (deps: {
          openDialog: () => Promise<string | string[] | null>;
          importByPath: (path: string) => Promise<{ id: string }>;
        }) => Promise<{ kind: string; error?: string; doc?: { id: string } }>;
      };

      // Multi-dot & path-dot extension parsing
      assert.equal(mod.validateDocumentExtension('IELTS.Test.11.pdf').valid, true);
      assert.equal(mod.validateDocumentExtension('/Users/john.doe/Cam.18.Test.1.docx').valid, true);
      assert.equal(mod.validateDocumentExtension('/Users/john.doe/README').valid, false);
      assert.equal(mod.validateDocumentExtension('/Users/john.doe/.pdf').valid, false);
      assert.equal(mod.validateDocumentExtension('notes.txt.').valid, false);
      assert.equal(mod.validateDocumentExtension('archive.tar.gz').valid, false);
      assert.equal(mod.validateDocumentExtension('paper.pdf.exe').valid, false);
      assert.equal(mod.getDocumentFormatFromFilename('IELTS.Test.11.pdf'), 'Pdf');
      assert.equal(mod.getDocumentFormatFromFilename('IELTS.Test.11.docx'), 'Docx');
      assert.equal(mod.getDocumentFormatFromFilename('IELTS.notes.v2.md'), 'Txt');

      // UTF-16 LE & BE BOM decoding
      // "Hi" in UTF-16 LE with FF FE BOM: FF FE 48 00 69 00
      assert.equal(
        mod.decodeClientTextBytes(new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00])),
        'Hi',
      );
      // "Hi" in UTF-16 BE with FE FF BOM: FE FF 00 48 00 69
      assert.equal(
        mod.decodeClientTextBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69])),
        'Hi',
      );
      // UTF-8 BOM: EF BB BF + "Hi"
      assert.equal(
        mod.decodeClientTextBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x48, 0x69])),
        'Hi',
      );
      // BOM-only empty file
      assert.equal(mod.decodeClientTextBytes(new Uint8Array([0xff, 0xfe])), '');

      // Separated dialog vs importDocument error handling
      const dialogFail = await mod.runNativeDocumentDialogImport({
        openDialog: async () => {
          throw new Error('Dialog plugin missing');
        },
        importByPath: async () => ({ id: 'never' }),
      });
      assert.equal(dialogFail.kind, 'fallback');

      const backendFail = await mod.runNativeDocumentDialogImport({
        openDialog: async () => '/tmp/corrupted.pdf',
        importByPath: async () => {
          throw new Error("File has .pdf extension but lacks valid '%PDF-' magic bytes header.");
        },
      });
      assert.equal(backendFail.kind, 'error');
      assert.match(backendFail.error || '', /magic bytes header/);

      const cancelled = await mod.runNativeDocumentDialogImport({
        openDialog: async () => null,
        importByPath: async () => ({ id: 'never' }),
      });
      assert.equal(cancelled.kind, 'cancelled');
    } finally {
      await viteServer.close();
    }
  });
});

describe('ImageLightbox keyboard shortcuts (macOS Cmd/Ctrl + editable focus guard)', () => {
  it('accepts metaKey/ctrlKey zoom shortcuts and ignores shortcuts when input/textarea/contentEditable is focused', async () => {
    const viteServer = await createServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
    });

    try {
      const mod = (await viteServer.ssrLoadModule(
        '/src/features/questions/components/interactive/ImageLightbox.tsx',
      )) as {
        resolveLightboxShortcutAction: (e: {
          key: string;
          metaKey?: boolean;
          ctrlKey?: boolean;
          altKey?: boolean;
          defaultPrevented?: boolean;
          isComposing?: boolean;
          target?: unknown;
        }) => string | null;
      };

      // Bare shortcuts
      assert.equal(mod.resolveLightboxShortcutAction({ key: 'Escape' }), 'close');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '+' }), 'zoom-in');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '=' }), 'zoom-in');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '-' }), 'zoom-out');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '0' }), 'zoom-reset');

      // macOS Cmd (metaKey) & Windows Ctrl (ctrlKey) zoom shortcuts
      assert.equal(mod.resolveLightboxShortcutAction({ key: '=', metaKey: true }), 'zoom-in');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '+', metaKey: true }), 'zoom-in');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '-', metaKey: true }), 'zoom-out');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '0', metaKey: true }), 'zoom-reset');

      assert.equal(mod.resolveLightboxShortcutAction({ key: '=', ctrlKey: true }), 'zoom-in');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '-', ctrlKey: true }), 'zoom-out');
      assert.equal(mod.resolveLightboxShortcutAction({ key: '0', ctrlKey: true }), 'zoom-reset');

      // Option/Alt modifier ignored (e.g. Option+- en-dash on macOS)
      assert.equal(mod.resolveLightboxShortcutAction({ key: '-', altKey: true }), null);

      // Editable target elements ignored
      assert.equal(
        mod.resolveLightboxShortcutAction({
          key: '=',
          metaKey: true,
          target: { tagName: 'INPUT' },
        }),
        null,
      );
      assert.equal(
        mod.resolveLightboxShortcutAction({
          key: '-',
          ctrlKey: true,
          target: { tagName: 'TEXTAREA' },
        }),
        null,
      );
      assert.equal(
        mod.resolveLightboxShortcutAction({
          key: 'Escape',
          target: { tagName: 'DIV', isContentEditable: true },
        }),
        null,
      );

      // Focused document.activeElement editable guard even if event.target is body
      const prevDoc = (globalThis as { document?: unknown }).document;
      try {
        (globalThis as { document?: unknown }).document = {
          activeElement: { tagName: 'INPUT' },
        };
        assert.equal(
          mod.resolveLightboxShortcutAction({
            key: '0',
            metaKey: true,
            target: { tagName: 'BODY' },
          }),
          null,
        );
      } finally {
        if (prevDoc === undefined) {
          delete (globalThis as { document?: unknown }).document;
        } else {
          (globalThis as { document?: unknown }).document = prevDoc;
        }
      }
    } finally {
      await viteServer.close();
    }
  });
});
