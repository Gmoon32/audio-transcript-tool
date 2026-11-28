import React, { useMemo } from 'react';
import { ExternalLink } from '../../../ui/icons';
import {
  parseReleaseNotes,
  type ReleaseNoteBlock,
  type ReleaseNoteInline,
} from '../releaseNotes';

export interface ReleaseNotesViewProps {
  notes: string;
  onOpenExternalUrl: (url: string) => void;
}

function renderInlineNodes(
  nodes: ReleaseNoteInline[],
  onOpenExternalUrl: (url: string) => void,
  keyPrefix: string,
): React.ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case 'bold':
        return (
          <strong key={key} className="font-semibold text-[var(--text-primary)]">
            {node.text}
          </strong>
        );
      case 'code':
        return (
          <code
            key={key}
            className="rounded bg-[var(--bg-tray)] px-1 py-0.5 font-mono text-[12px] text-[var(--text-primary)]"
          >
            {node.text}
          </code>
        );
      case 'link':
        return (
          <button
            key={key}
            type="button"
            onClick={() => onOpenExternalUrl(node.href)}
            className="inline-flex items-center gap-0.5 font-medium text-[var(--accent-primary)] underline decoration-[var(--accent-border)] underline-offset-2 hover:text-[var(--accent-hover)] cursor-pointer"
          >
            <span>{node.label}</span>
            <ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.75} />
          </button>
        );
      case 'text':
      default:
        return <React.Fragment key={key}>{node.text}</React.Fragment>;
    }
  });
}

function renderBlock(
  block: ReleaseNoteBlock,
  idx: number,
  onOpenExternalUrl: (url: string) => void,
): React.ReactNode {
  const key = `block-${idx}`;
  switch (block.type) {
    case 'heading':
      return (
        <h4
          key={key}
          className="mt-3 first:mt-0 font-[family-name:var(--font-heading)] text-[14px] font-bold text-[var(--text-primary)]"
        >
          {renderInlineNodes(block.children, onOpenExternalUrl, key)}
        </h4>
      );
    case 'list':
      return (
        <ul
          key={key}
          className="list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-[var(--text-secondary)]"
        >
          {block.items.map((item, itemIdx) => (
            <li key={`${key}-li-${itemIdx}`}>
              {renderInlineNodes(item, onOpenExternalUrl, `${key}-li-${itemIdx}`)}
            </li>
          ))}
        </ul>
      );
    case 'paragraph':
    default:
      return (
        <p key={key} className="text-[13px] leading-relaxed text-[var(--text-secondary)]">
          {renderInlineNodes(block.children, onOpenExternalUrl, key)}
        </p>
      );
  }
}

export const ReleaseNotesView: React.FC<ReleaseNotesViewProps> = ({
  notes,
  onOpenExternalUrl,
}) => {
  const blocks = useMemo(() => parseReleaseNotes(notes), [notes]);

  if (blocks.length === 0) {
    return (
      <p className="text-[13px] italic text-[var(--text-muted)]">
        No release notes provided for this version.
      </p>
    );
  }

  return (
    <div className="space-y-2.5 select-text">
      {blocks.map((block, idx) => renderBlock(block, idx, onOpenExternalUrl))}
    </div>
  );
};
