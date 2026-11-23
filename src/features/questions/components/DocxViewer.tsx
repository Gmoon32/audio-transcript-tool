import React, { useEffect, useRef, useState } from 'react';
import { renderAsync } from 'docx-preview';

interface DocxViewerProps {
  documentId: string;
  data: Uint8Array;
  zoom: number;
  onExtractToEditor?: () => void;
}

export const DocxViewer: React.FC<DocxViewerProps> = ({
  data,
  zoom,
  onExtractToEditor,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCancelled = false;
    setLoading(true);
    setError(null);

    const renderDocx = async () => {
      if (!containerRef.current) return;
      containerRef.current.innerHTML = '';

      try {
        const bufferCopy = data.slice().buffer;
        await renderAsync(bufferCopy, containerRef.current, undefined, {
          inWrapper: false,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
        });

        if (!isCancelled) {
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

  return (
    <div className="flex flex-col h-full bg-zinc-100 overflow-hidden">
      {/* Action banner */}
      <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-2 text-xs">
        <span className="text-zinc-600 font-medium">
          Microsoft Word Document Preview
        </span>
        {onExtractToEditor && (
          <button
            type="button"
            onClick={onExtractToEditor}
            className="rounded bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 border border-indigo-200 shadow-xs transition-colors"
          >
            Extract to Cue Card Editor ✍️
          </button>
        )}
      </div>

      {loading && (
        <div className="flex flex-col items-center justify-center p-12 text-zinc-500">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-800 mb-3" />
          <p className="text-xs font-medium">Parsing DOCX layout & styles...</p>
        </div>
      )}

      {error && (
        <div className="m-4 rounded-lg border border-red-200 bg-red-50 p-4 text-center text-red-700">
          <p className="font-semibold text-sm">DOCX Render Error</p>
          <p className="mt-1 text-xs">{error}</p>
        </div>
      )}

      {/* Render Target Container */}
      <div className="flex-1 overflow-auto p-6 flex justify-center items-start">
        <div
          style={{
            transform: `scale(${zoom})`,
            transformOrigin: 'top center',
            transition: 'transform 0.15s ease-out',
          }}
          className="shadow-md ring-1 ring-zinc-300 bg-white min-w-[500px] max-w-[850px] p-8 rounded-sm"
        >
          <div ref={containerRef} className="prose max-w-none text-zinc-900" />
        </div>
      </div>
    </div>
  );
};
