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
    <div className="h-full overflow-auto bg-[#F4F2ED] p-4 sm:p-6">
      <div className="mx-auto h-fit w-full max-w-[70ch] rounded-xl border border-[#E4E0D8] bg-[#FFFFFF] p-5 shadow-[0_1px_2px_rgba(29,28,26,0.04)] sm:p-7">
        <pre
          style={{ fontSize: `${scaledFontPx}px` }}
          className="whitespace-pre-wrap break-words border-0 bg-transparent p-0 font-sans leading-[1.7] text-[#1D1C1A]"
        >
          {initialText || 'This text document is empty.'}
        </pre>
      </div>
    </div>
  );
};

export default TextViewer;
