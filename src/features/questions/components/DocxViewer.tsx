import React, { useEffect, useRef, useState } from 'react';
import { renderAsync } from 'docx-preview';
import { AlertTriangle } from '../../../ui/icons';

interface DocxViewerProps {
  documentId: string;
  data: Uint8Array;
  zoom: number;
}

const DOCX_FLOW_STYLES = `
.docx-flow-root {
  font-size: 14px;
  line-height: 1.65;
  color: var(--text-primary);
  font-family: var(--font-sans) !important;
}
.docx-flow-root section.docx {
  width: 100% !important;
  max-width: 100% !important;
  min-height: auto !important;
  padding: 0 !important;
  margin: 0 !important;
  box-shadow: none !important;
  background: transparent !important;
  font-family: var(--font-sans) !important;
}
.docx-flow-root header,
.docx-flow-root footer {
  margin-top: 0 !important;
  margin-bottom: 0 !important;
  min-height: auto !important;
}
.docx-flow-root * {
  max-width: 100% !important;
  box-sizing: border-box !important;
}
.docx-flow-root p,
.docx-flow-root li,
.docx-flow-root td,
.docx-flow-root th,
.docx-flow-root span {
  font-family: var(--font-sans) !important;
  overflow-wrap: break-word !important;
  word-break: normal !important;
  white-space: normal !important;
}
.docx-flow-root p,
.docx-flow-root li {
  margin-top: 0.25em !important;
  margin-bottom: 0.4em !important;
  line-height: 1.65 !important;
}
.docx-flow-root section.docx > article > p {
  content-visibility: auto;
  contain-intrinsic-block-size: auto 3lh;
}
.docx-flow-root p:has(> strong:only-child),
.docx-flow-root h1,
.docx-flow-root h2,
.docx-flow-root h3 {
  margin-top: 0.85em !important;
  margin-bottom: 0.4em !important;
}
.docx-flow-root table {
  width: 100% !important;
  border-collapse: collapse;
  display: block;
  overflow-x: auto;
}
.docx-flow-root p:has(img) {
  height: auto !important;
  min-height: 0 !important;
  margin-left: 0 !important;
  text-indent: 0 !important;
}
.docx-flow-root div:has(img),
.docx-flow-root span:has(img) {
  width: 100% !important;
  height: auto !important;
  min-height: 0 !important;
  display: block !important;
  float: none !important;
  position: static !important;
  left: auto !important;
  top: auto !important;
  max-width: 100% !important;
  margin: 0 !important;
}
.docx-flow-root img {
  width: auto !important;
  height: auto !important;
  max-width: 100% !important;
  position: static !important;
  left: auto !important;
  top: auto !important;
  display: block;
  margin: 14px auto !important;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
}
`;

export const DocxViewer: React.FC<DocxViewerProps> = ({ data, zoom }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCancelled = false;
    setLoading(true);
    setError(null);

    const renderDocx = async () => {
      if (!containerRef.current) return;

      if (!data || data.byteLength === 0) {
        if (!isCancelled) {
          containerRef.current.replaceChildren();
          setError('DOCX file is empty (0 bytes) or unreadable.');
          setLoading(false);
        }
        return;
      }

      try {
        const bufferCopy = data.slice().buffer;
        const staging = document.createElement('div');
        await renderAsync(bufferCopy, staging, undefined, {
          inWrapper: false,
          ignoreWidth: true,
          ignoreHeight: true,
          breakPages: false,
          renderHeaders: true,
          renderFooters: true,
        });

        if (!isCancelled && containerRef.current) {
          containerRef.current.replaceChildren(...Array.from(staging.childNodes));
          setLoading(false);
        }
      } catch (err: unknown) {
        if (!isCancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[DocxViewer] Failed to render DOCX:', err);
          setError(`Failed to render Word document: ${msg}`);
          setLoading(false);
        }
      }
    };

    renderDocx();

    return () => {
      isCancelled = true;
    };
  }, [data]);

  const zoomRatio = zoom > 0 ? zoom : 1;

  return (
    <div className="h-full overflow-auto bg-[var(--bg-canvas)] p-4 sm:p-6">
      <style>{DOCX_FLOW_STYLES}</style>

      {loading && (
        <div className="flex h-full flex-col items-center justify-center p-12 text-[var(--text-secondary)]">
          <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-[var(--accent-primary)]" />
          <p className="text-[13px] font-medium">Loading Word document...</p>
        </div>
      )}

      {error && (
        <div className="flex h-full items-center justify-center p-4">
          <div className="max-w-md rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-5 text-center">
            <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg border border-[#FECACA] bg-[var(--bg-surface)] text-[#C93B2B]">
              <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <p className="text-[14px] font-semibold text-[var(--text-primary)]">Unable to display DOCX</p>
            <p className="mt-1 text-[13px] leading-relaxed text-[#C93B2B]">{error}</p>
          </div>
        </div>
      )}

      {!error && (
        <div
          className={`document-sheet mx-auto w-full max-w-[760px] overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 sm:p-7 ${
            loading ? 'hidden' : 'block'
          }`}
        >
          <div
            ref={containerRef}
            style={zoomRatio !== 1 ? { zoom: zoomRatio } : undefined}
            className="docx-flow-root w-full"
          />
        </div>
      )}
    </div>
  );
};

export default DocxViewer;
