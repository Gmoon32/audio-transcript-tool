import React, { useState, useRef, useEffect } from 'react';
import {
  FolderOpen,
  ChevronDown,
  Plus,
  Pencil,
  Trash2,
  Check,
  X,
  FileAudio,
} from 'lucide-react';
import type { IeltsPart, LearningSession } from './types';

interface SessionSwitcherProps {
  sessions: LearningSession[];
  activeSession: LearningSession | null;
  onSelectSession: (sessionId: string) => void;
  onCreateBlankSession: (part?: IeltsPart) => void;
  onRenameSession: (sessionId: string, newTitle: string) => Promise<void> | void;
  onDeleteSession: (sessionId: string) => Promise<void> | void;
}

export const SessionSwitcher: React.FC<SessionSwitcherProps> = ({
  sessions,
  activeSession,
  onSelectSession,
  onCreateBlankSession,
  onRenameSession,
  onDeleteSession,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [newPart, setNewPart] = useState<IeltsPart>('Part 1');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) {
      setEditingId(null);
      setConfirmDeleteId(null);
      return;
    }

    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingId) {
          setEditingId(null);
        } else if (confirmDeleteId) {
          setConfirmDeleteId(null);
        } else {
          setIsOpen(false);
        }
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, editingId, confirmDeleteId]);

  const startRename = (sess: LearningSession, e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDeleteId(null);
    setEditingId(sess.id);
    setDraftTitle(sess.title);
  };

  const commitRename = async (
    sessId: string,
    e?: React.FormEvent | React.MouseEvent,
  ) => {
    e?.stopPropagation();
    e?.preventDefault();
    const trimmed = draftTitle.trim();
    if (trimmed) {
      await onRenameSession(sessId, trimmed);
    }
    setEditingId(null);
  };

  return (
    <div ref={containerRef} className="relative min-w-0">
      <button
        type="button"
        data-testid="session-switcher-btn"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={
          activeSession ? `Active session: ${activeSession.title}` : 'Sessions'
        }
        title={activeSession ? activeSession.title : 'Manage study sessions'}
        className="flex h-8 max-w-[160px] sm:max-w-[240px] items-center gap-1.5 rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] px-2.5 text-[13px] font-medium text-[#1D1C1A] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none transition-all cursor-pointer"
      >
        <FolderOpen
          className="h-4 w-4 shrink-0 text-[#8A847A]"
          strokeWidth={1.75}
        />
        <span className="truncate">
          {activeSession ? activeSession.title : 'Sessions'}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#8A847A] transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {isOpen && (
        <div
          className="absolute left-0 top-full mt-1.5 w-[310px] sm:w-[344px] rounded-xl border border-[#E4E0D8] bg-[#FFFFFF] p-2.5 shadow-lg z-50"
          role="dialog"
          aria-label="Study Sessions"
        >
          {/* Header & New Session Controls */}
          <div className="flex items-center justify-between gap-2 border-b border-[#E4E0D8] pb-2 mb-2">
            <span className="text-[12px] font-semibold text-[#5C5852]">
              Sessions{' '}
              <span className="tabular-nums text-[#8A847A]">
                ({sessions.length})
              </span>
            </span>

            <div className="flex items-center gap-1.5">
              <div className="flex items-center rounded-lg border border-[#DFDBD2] bg-[#ECE9E2] p-0.5 text-[11px]">
                {(['Part 1', 'Part 2', 'Part 3', 'Part 4'] as IeltsPart[]).map(
                  (part) => (
                    <button
                      key={part}
                      type="button"
                      onClick={() => setNewPart(part)}
                      className={`rounded-md px-1.5 py-0.5 font-medium transition-colors cursor-pointer ${
                        newPart === part
                          ? 'bg-[#FFFFFF] text-[#1D1C1A] shadow-[0_1px_0_0_#D5D0C5]'
                          : 'text-[#5C5852] hover:text-[#1D1C1A]'
                      }`}
                    >
                      {part.replace('Part ', 'P')}
                    </button>
                  ),
                )}
              </div>

              <button
                type="button"
                data-testid="new-session-btn"
                onClick={() => {
                  onCreateBlankSession(newPart);
                  setIsOpen(false);
                }}
                className="flex h-7 items-center gap-1 rounded-lg border border-[#C94B2D] bg-[#E05A3A] px-2.5 text-[12px] font-medium text-white shadow-[0_1.5px_0_0_#A93C21] hover:bg-[#D14F30] active:translate-y-[1px] active:shadow-none transition-all cursor-pointer"
                title={`Create new ${newPart} session`}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>New Session</span>
              </button>
            </div>
          </div>

          {/* Empty State or Saved Session List */}
          {sessions.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 px-3 text-center">
              <FolderOpen
                className="h-5 w-5 text-[#8A847A] mb-2"
                strokeWidth={1.75}
              />
              <p className="text-[13px] font-medium text-[#1D1C1A]">
                No saved sessions yet
              </p>
              <p className="mt-0.5 text-[12px] text-[#8A847A]">
                Create a session to keep audio and question papers organized.
              </p>
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto space-y-1 pr-0.5">
              {sessions.map((sess) => {
                const isActive = activeSession?.id === sess.id;
                const isEditing = editingId === sess.id;
                const isConfirmingDelete = confirmDeleteId === sess.id;
                const partLabel = sess.metadata?.part || 'Part 1';
                const dateLabel = sess.updated_at.split('T')[0];

                if (isEditing) {
                  return (
                    <form
                      key={sess.id}
                      onSubmit={(e) => commitRename(sess.id, e)}
                      className="flex items-center gap-1 rounded-lg border border-[#F7CFC3] bg-[#FEF2EE] p-1.5"
                    >
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        autoFocus
                        aria-label="Session title"
                        className="flex-1 min-w-0 rounded-md border border-[#D8D3C8] bg-[#FFFFFF] px-2 py-1 text-[13px] text-[#1D1C1A] focus:border-[#E05A3A] focus:outline-none"
                        placeholder="Session title..."
                      />
                      <button
                        type="submit"
                        aria-label="Save title"
                        title="Save title"
                        className="flex h-7 w-7 items-center justify-center rounded-md border border-[#D8D3C8] bg-[#FDFCFA] text-[#1F7A5A] shadow-[0_1px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none cursor-pointer"
                      >
                        <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        aria-label="Cancel rename"
                        title="Cancel rename"
                        className="flex h-7 w-7 items-center justify-center rounded-md border border-[#D8D3C8] bg-[#FDFCFA] text-[#8A847A] shadow-[0_1px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </form>
                  );
                }

                return (
                  <div
                    key={sess.id}
                    onClick={() => {
                      if (!isConfirmingDelete) {
                        onSelectSession(sess.id);
                        setIsOpen(false);
                      }
                    }}
                    className={`group flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 transition-colors cursor-pointer border ${
                      isActive
                        ? 'bg-[#FEF2EE] border-[#F7CFC3] text-[#1D1C1A]'
                        : 'bg-transparent border-transparent text-[#5C5852] hover:bg-[#F5F2EB]'
                    }`}
                  >
                    <div className="flex flex-col min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                            isActive ? 'bg-[#E05A3A]' : 'bg-[#D8D3C8]'
                          }`}
                        />
                        <span className="truncate text-[13px] font-medium text-[#1D1C1A]">
                          {sess.title}
                        </span>
                      </div>

                      <div className="mt-0.5 flex items-center gap-1.5 pl-3 text-[12px] text-[#8A847A]">
                        <span className="font-medium text-[#5C5852]">
                          {partLabel}
                        </span>
                        <span>·</span>
                        <span className="truncate tabular-nums">
                          {sess.metadata?.audioFileName ? (
                            <span className="inline-flex items-center gap-1 text-[#5C5852]">
                              <FileAudio
                                className="h-3 w-3 shrink-0 text-[#E05A3A]"
                                strokeWidth={1.75}
                              />
                              {sess.metadata.audioFileName}
                            </span>
                          ) : (
                            dateLabel
                          )}
                        </span>
                      </div>
                    </div>

                    {isConfirmingDelete ? (
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={async () => {
                            setConfirmDeleteId(null);
                            await onDeleteSession(sess.id);
                          }}
                          className="rounded-md bg-[#C93B2B] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#A93022] cursor-pointer"
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-md border border-[#D8D3C8] bg-[#FDFCFA] px-2 py-1 text-[11px] font-medium text-[#5C5852] shadow-[0_1px_0_0_#D8D3C8] hover:bg-[#F7F4EE] active:translate-y-[1px] active:shadow-none cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div
                        className="flex items-center gap-0.5 opacity-80 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={(e) => startRename(sess, e)}
                          aria-label={`Rename ${sess.title}`}
                          title="Rename session"
                          className="rounded-md p-1 text-[#8A847A] hover:bg-[#ECE9E2] hover:text-[#1D1C1A] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(sess.id)}
                          aria-label={`Delete ${sess.title}`}
                          title="Delete session"
                          className="rounded-md p-1 text-[#8A847A] hover:bg-[#FDECEC] hover:text-[#C93B2B] cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
