import React, { useState, useEffect } from 'react';

interface TextViewerProps {
  documentId: string;
  initialText: string;
  onSaveText: (newText: string) => Promise<void>;
  onExtractToEditor?: () => void;
}

export const TextViewer: React.FC<TextViewerProps> = ({
  initialText,
  onSaveText,
  onExtractToEditor,
}) => {
  const [text, setText] = useState<string>(initialText);
  const [isEditing, setIsEditing] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved' | 'dirty'>('idle');

  useEffect(() => {
    setText(initialText);
    setSaveStatus('idle');
  }, [initialText]);

  // Statistics
  const lineCount = text.split('\n').length;
  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;
  const charCount = text.length;

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    setSaveStatus('dirty');
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      await onSaveText(text);
      setSaveStatus('saved');
      setIsEditing(false);
      setTimeout(() => setSaveStatus('idle'), 2500);
    } catch (err) {
      console.error('[TextViewer] Failed to save text:', err);
    } finally {
      setIsSaving(false);
    }
  };

  // Keyboard shortcut Ctrl+S / Cmd+S
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      handleSave();
    }
  };

  return (
    <div className="flex flex-col h-full bg-zinc-50 overflow-hidden">
      {/* Editor Action Header */}
      <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-2 text-xs">
        <div className="flex items-center gap-3">
          <span className="font-semibold text-zinc-700">Plain Text Prompt</span>
          <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-500">
            <span>{wordCount} words</span>
            <span>•</span>
            <span>{lineCount} lines</span>
            <span>•</span>
            <span>{charCount} chars</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {onExtractToEditor && (
            <button
              type="button"
              onClick={onExtractToEditor}
              className="rounded bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 border border-indigo-200 shadow-xs transition-colors"
            >
              Open in Cue Card Editor ✍️
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsEditing(!isEditing)}
            className={`rounded px-2.5 py-1 text-xs font-medium border shadow-xs transition-colors ${
              isEditing
                ? 'bg-zinc-800 text-white border-zinc-900'
                : 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50'
            }`}
          >
            {isEditing ? 'Preview' : 'Edit Text'}
          </button>

          {isEditing && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving || saveStatus !== 'dirty'}
              className={`rounded px-3 py-1 text-xs font-semibold shadow-xs transition-colors ${
                saveStatus === 'dirty'
                  ? 'bg-amber-600 text-white hover:bg-amber-700 animate-pulse'
                  : 'bg-zinc-200 text-zinc-500 cursor-not-allowed'
              }`}
            >
              {isSaving ? 'Saving...' : saveStatus === 'saved' ? 'Saved ✓' : 'Save (Ctrl+S)'}
            </button>
          )}
        </div>
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-auto p-6 flex justify-center">
        <div className="w-full max-w-3xl bg-white rounded-lg shadow-sm border border-zinc-200 p-6">
          {isEditing ? (
            <textarea
              value={text}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              placeholder="Paste or write your IELTS Speaking cue card topic, bullet points, or notes here..."
              className="w-full h-[400px] resize-y font-mono text-sm leading-relaxed p-3 border border-zinc-200 rounded-md focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 text-zinc-800 bg-zinc-50/50"
            />
          ) : (
            <div className="prose prose-sm max-w-none text-zinc-800">
              <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-zinc-800 bg-transparent p-0 border-0">
                {text || 'No text content available.'}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
