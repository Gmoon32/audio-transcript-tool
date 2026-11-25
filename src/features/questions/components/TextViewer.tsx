import React from 'react';

interface TextViewerProps {
  documentId: string;
  initialText: string;
  zoom?: number;
}

export const TextViewer: React.FC<TextViewerProps> = ({
  initialText,
  zoom = 1.0,
}) => {
  const scaledFontPx = Math.round(15 * zoom * 10) / 10;

  return (
    <div className="h-full overflow-auto bg-[var(--bg-canvas)] p-4 sm:p-6">
      <div className="document-sheet mx-auto h-fit w-full max-w-[70ch] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 sm:p-7">
        <pre
          style={{ fontSize: `${scaledFontPx}px` }}
          className="whitespace-pre-wrap break-words border-0 bg-transparent p-0 font-sans leading-[1.7] text-[var(--text-primary)]"
        >
          {initialText || 'This text document is empty.'}
        </pre>
      </div>
    </div>
  );
};

export default TextViewer;
