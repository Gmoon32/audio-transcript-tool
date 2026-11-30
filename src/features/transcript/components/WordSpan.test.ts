import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import type { Word } from '../types.ts';
import { hasTextSelectionInside } from '../utils/useTranscriptTextSelection.ts';

const SAMPLE_WORD: Word = {
  id: 'w-1',
  text: 'Powerplay',
  punctuatedText: 'Powerplay,',
  startMs: 5760,
  endMs: 6200,
  confidence: 0.65,
  isUserEdited: false,
};

function assertSelectableKaraokeSpans(html: string, label: string): void {
  const karaokeSpanTags = (html.match(/<span\b[^>]*>/gi) ?? []).filter((tag) =>
    /\bkaraoke-word\b/.test(tag),
  );
  assert.ok(karaokeSpanTags.length > 0, `${label}: expected at least one .karaoke-word span`);
  for (const tag of karaokeSpanTags) {
    assert.doesNotMatch(
      tag,
      /\btabindex\s*=/i,
      `${label}: .karaoke-word span must not render tabindex (blocks Chromium/WebView2 mouse-drag selection)`,
    );
    assert.doesNotMatch(
      tag,
      /\brole\s*=\s*"button"/i,
      `${label}: .karaoke-word span must not render role="button" when non-focusable`,
    );
    assert.doesNotMatch(
      tag,
      /\bdata-playback-shortcut\b/i,
      `${label}: .karaoke-word span should not carry dead data-playback-shortcut attribute`,
    );
    assert.match(tag, /\bselect-text\b/, `${label}: .karaoke-word span must keep select-text`);
  }
}

test('WordSpan and transcript fallback spans render selectable karaoke spans without tabindex or role="button"', async () => {
  const viteServer = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { WordSpan } = (await viteServer.ssrLoadModule(
      '/src/features/transcript/components/WordSpan.tsx',
    )) as {
      WordSpan: React.ComponentType<{
        word: Word;
        isActive?: boolean;
        isPast?: boolean;
        onSeek: (timeMs: number) => void;
        showConfidenceWarning?: boolean;
      }>;
    };
    const { FullScriptView } = (await viteServer.ssrLoadModule(
      '/src/features/transcript/components/FullScriptView.tsx',
    )) as {
      FullScriptView: React.ComponentType<{
        sentences: Array<{ id: string; text: string; startMs: number; endMs: number }>;
        onSeek: (timeMs: number) => void;
      }>;
    };
    const { TimelineView } = (await viteServer.ssrLoadModule(
      '/src/features/transcript/components/TimelineView.tsx',
    )) as {
      TimelineView: React.ComponentType<{
        blocks: Array<{
          blockIndex: number;
          formattedTime: string;
          startMs: number;
          endMs: number;
          text: string;
          isSilence: boolean;
        }>;
        onSeek: (timeMs: number) => void;
      }>;
    };

    const wordHtml = renderToStaticMarkup(
      React.createElement(WordSpan, {
        word: SAMPLE_WORD,
        isActive: true,
        showConfidenceWarning: true,
        onSeek: () => {},
      }),
    );
    assertSelectableKaraokeSpans(wordHtml, 'WordSpan');
    assert.match(wordHtml, /data-word-state="active"/);
    assert.match(wordHtml, /data-low-confidence="true"/);
    assert.match(wordHtml, />Powerplay, </);

    const fullScriptHtml = renderToStaticMarkup(
      React.createElement(FullScriptView, {
        sentences: [{ id: 's-1', text: 'Fallback sentence text.', startMs: 100, endMs: 1200 }],
        onSeek: () => {},
      }),
    );
    assertSelectableKaraokeSpans(fullScriptHtml, 'FullScriptView fallback');

    const timelineHtml = renderToStaticMarkup(
      React.createElement(TimelineView, {
        blocks: [
          {
            blockIndex: 0,
            formattedTime: '00:00',
            startMs: 100,
            endMs: 1200,
            text: 'Fallback block text.',
            isSilence: false,
          },
        ],
        onSeek: () => {},
      }),
    );
    assertSelectableKaraokeSpans(timelineHtml, 'TimelineView fallback');
  } finally {
    await viteServer.close();
  }
});

test('hasTextSelectionInside detects non-empty selection inside container and ignores outside/collapsed selections', () => {
  const prevWindow = globalThis.window;
  try {
    const insideNode = { id: 'word-node' };
    const outsideNode = { id: 'question-node' };
    const transcriptContainer = {
      contains: (node: unknown) => node === insideNode,
    } as unknown as Element;

    let currentSelection: {
      isCollapsed: boolean;
      rangeCount: number;
      anchorNode: unknown;
      focusNode: unknown;
      toString: () => string;
    } | null = null;

    (globalThis as unknown as { window: { getSelection: () => typeof currentSelection } }).window = {
      getSelection: () => currentSelection,
    };

    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: insideNode,
      focusNode: insideNode,
      toString: () => 'test and check your',
    };
    assert.equal(hasTextSelectionInside(transcriptContainer), true);

    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: outsideNode,
      focusNode: outsideNode,
      toString: () => 'Question 1',
    };
    assert.equal(hasTextSelectionInside(transcriptContainer), false);

    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: insideNode,
      focusNode: insideNode,
      toString: () => '   ',
    };
    assert.equal(hasTextSelectionInside(transcriptContainer), false);

    currentSelection = {
      isCollapsed: true,
      rangeCount: 1,
      anchorNode: insideNode,
      focusNode: insideNode,
      toString: () => 'word',
    };
    assert.equal(hasTextSelectionInside(transcriptContainer), false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  }
});
