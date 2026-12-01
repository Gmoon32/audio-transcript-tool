import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import type { Transcript, Word } from '../types.ts';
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
    const { WordSpan, handleWordContextMenuEvent } = (await viteServer.ssrLoadModule(
      '/src/features/transcript/components/WordSpan.tsx',
    )) as {
      WordSpan: React.ComponentType<{
        word: Word;
        isActive?: boolean;
        isPast?: boolean;
        onSeek: (timeMs: number) => void;
        showConfidenceWarning?: boolean;
      }>;
      handleWordContextMenuEvent: (
        e: { currentTarget: Element; preventDefault: () => void; stopPropagation: () => void },
        word: Word,
        onTranslateWord?: (w: Word) => void,
      ) => boolean;
    };
    const { TranscriptRenderer, scheduleObjectUrlRevoke } = (await viteServer.ssrLoadModule(
      '/src/features/transcript/components/TranscriptRenderer.tsx',
    )) as {
      TranscriptRenderer: React.ComponentType<{
        transcript: Transcript;
        onSeek: (ms: number) => void;
      }>;
      scheduleObjectUrlRevoke: (url: string, delayMs?: number) => void;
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

    // Verify WordSpan context menu preserves multi-word selection containing the word
    const prevWindow = globalThis.window;
    try {
      const targetWordEl = { id: 'word-el', contains: () => false } as unknown as Element;
      const otherWordEl = { id: 'other-el', contains: () => false } as unknown as Element;
      let selectionObj: {
        isCollapsed: boolean;
        rangeCount: number;
        toString: () => string;
        containsNode: (n: unknown, partial: boolean) => boolean;
      } = {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => 'Powerplay strategy today',
        containsNode: (n, partial) => partial && n === targetWordEl,
      };
      (globalThis as unknown as { window: { getSelection: () => typeof selectionObj } }).window = {
        getSelection: () => selectionObj,
      };

      const translated: Word[] = [];
      let prevented = 0;
      let stopped = 0;

      // Multi-word selection containing target word -> bypassed & preserved
      const handledMulti = handleWordContextMenuEvent(
        {
          currentTarget: targetWordEl,
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {
            stopped += 1;
          },
        },
        SAMPLE_WORD,
        (w) => translated.push(w),
      );
      assert.equal(handledMulti, false);
      assert.equal(prevented, 0);
      assert.equal(stopped, 0);
      assert.equal(translated.length, 0);

      // Right-clicking word outside multi-word selection -> translates single word
      const handledOutside = handleWordContextMenuEvent(
        {
          currentTarget: otherWordEl,
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {
            stopped += 1;
          },
        },
        SAMPLE_WORD,
        (w) => translated.push(w),
      );
      assert.equal(handledOutside, true);
      assert.equal(prevented, 1);
      assert.equal(stopped, 1);
      assert.deepEqual(translated, [SAMPLE_WORD]);

      // Single-word selection -> translates single word normally
      selectionObj = {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => 'Powerplay',
        containsNode: () => true,
      };
      const handledSingle = handleWordContextMenuEvent(
        {
          currentTarget: targetWordEl,
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {
            stopped += 1;
          },
        },
        SAMPLE_WORD,
        (w) => translated.push(w),
      );
      assert.equal(handledSingle, true);
      assert.equal(translated.length, 2);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWindow;
      }
    }

    // Verify TranscriptRenderer avoids select-none ancestor around transcript body and defers URL.revokeObjectURL
    const sampleTranscript: Transcript = {
      id: 'tr-1',
      sessionId: 'sess-1',
      audioFileId: 'aud-1',
      audioSha256: 'abc',
      fullText: 'Powerplay today.',
      sentences: [
        {
          id: 's-1',
          text: 'Powerplay today.',
          startMs: 0,
          endMs: 1200,
          words: [SAMPLE_WORD],
        },
      ],
      words: [],
      silences: [],
      version: 1,
      mode: 'raw_asr',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };

    const transcriptHtml = renderToStaticMarkup(
      React.createElement(TranscriptRenderer, {
        transcript: sampleTranscript,
        onSeek: () => {},
      }),
    );
    const beforeTranscriptBody = transcriptHtml.split('data-transcript-content="true"')[0];
    const rootDivMatch = beforeTranscriptBody.match(/^<div class="([^"]*)"/);
    assert.ok(rootDivMatch, 'Expected TranscriptRenderer root div');
    assert.doesNotMatch(
      rootDivMatch[1],
      /\bselect-none\b/,
      'TranscriptRenderer root wrapper must not apply select-none around selectable transcript content',
    );
    assert.match(beforeTranscriptBody, /\bselect-text\b/);

    const prevSetTimeout = globalThis.setTimeout;
    const prevRevokeObjectURL = URL.revokeObjectURL;
    const scheduledDelays: number[] = [];
    const revokedUrls: string[] = [];
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
      scheduledDelays.push(delay ?? 0);
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    try {
      scheduleObjectUrlRevoke('blob:http://localhost/export-1');
      assert.deepEqual(scheduledDelays, [10_000]);
      assert.deepEqual(revokedUrls, ['blob:http://localhost/export-1']);
    } finally {
      globalThis.setTimeout = prevSetTimeout;
      URL.revokeObjectURL = prevRevokeObjectURL;
    }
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
