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
} from '../../ui/icons';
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
        className="studio-toolbar-button flex max-w-[160px] items-center gap-1.5 px-2.5 text-[13px] font-medium sm:max-w-[240px]"
      >
        <FolderOpen
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          strokeWidth={1.75}
        />
        <span className="truncate">
          {activeSession ? activeSession.title : 'Sessions'}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {isOpen && (
        <div
          className="absolute -left-10 top-full z-50 mt-1.5 w-[calc(100vw-1.5rem)] max-w-[344px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 shadow-lg sm:left-0"
          role="dialog"
          aria-label="Study Sessions"
        >
          {/* Header & New Session Controls */}
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2 mb-2">
            <span className="text-[12px] font-semibold text-[var(--text-secondary)]">
              Sessions{' '}
              <span className="tabular-nums text-[var(--text-muted)]">
                ({sessions.length})
              </span>
            </span>

            <div className="flex items-center gap-1.5">
              <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-tray)] p-0.5 text-[11px]">
                {(['Part 1', 'Part 2', 'Part 3', 'Part 4'] as IeltsPart[]).map(
                  (part) => (
                    <button
                      key={part}
                      type="button"
                      onClick={() => setNewPart(part)}
                      className={`rounded-md px-1.5 py-0.5 font-medium transition-colors cursor-pointer ${
                        newPart === part
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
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
                className="flex h-7 items-center gap-1 rounded-lg border border-[var(--accent-hover)] bg-[var(--accent-primary)] px-2.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)] active:translate-y-[1px] active:shadow-none transition-all cursor-pointer"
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
                className="h-5 w-5 text-[var(--text-muted)] mb-2"
                strokeWidth={1.75}
              />
              <p className="text-[13px] font-medium text-[var(--text-primary)]">
                No saved sessions yet
              </p>
              <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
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
                      className="flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] p-1.5"
                    >
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        autoFocus
                        aria-label="Session title"
                        className="flex-1 min-w-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
                        placeholder="Session title..."
                      />
                      <button
                        type="submit"
                        aria-label="Save title"
                        title="Save title"
                        className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[#1F7A5A] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none cursor-pointer"
                      >
                        <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        aria-label="Cancel rename"
                        title="Cancel rename"
                        className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none cursor-pointer"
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
                        ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--text-primary)]'
                        : 'bg-transparent border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex flex-col min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                            isActive ? 'bg-[var(--accent-primary)]' : 'bg-[var(--border-strong)]'
                          }`}
                        />
                        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {sess.title}
                        </span>
                      </div>

                      <div className="mt-0.5 flex items-center gap-1.5 pl-3 text-[12px] text-[var(--text-muted)]">
                        <span className="font-medium text-[var(--text-secondary)]">
                          {partLabel}
                        </span>
                        <span>·</span>
                        <span className="truncate tabular-nums">
                          {sess.metadata?.audioFileName ? (
                            <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                              <FileAudio
                                className="h-3 w-3 shrink-0 text-[var(--accent-primary)]"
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
                          className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] active:translate-y-[1px] active:shadow-none cursor-pointer"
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
                          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-tray)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(sess.id)}
                          aria-label={`Delete ${sess.title}`}
                          title="Delete session"
                          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[#FDECEC] hover:text-[#C93B2B] cursor-pointer"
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
