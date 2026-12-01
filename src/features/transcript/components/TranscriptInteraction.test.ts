import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldIgnoreSelectionMouseEvent,
  hasMultiWordSelectionContaining,
} from '../utils/useTranscriptTextSelection.ts';
import {
  PROGRAMMATIC_SCROLL_TOLERANCE_PX,
  isScrollPositionOutOfBounds,
  shouldIgnoreScrollEvent,
} from '../utils/smoothAutoScroll.ts';

test('shouldIgnoreSelectionMouseEvent ignores non-left-click and Ctrl/Meta clicks for macOS compatibility', () => {
  assert.equal(shouldIgnoreSelectionMouseEvent({ button: 0, ctrlKey: false, metaKey: false }), false);
  assert.equal(shouldIgnoreSelectionMouseEvent({ button: 2, ctrlKey: false, metaKey: false }), true);
  assert.equal(shouldIgnoreSelectionMouseEvent({ button: 1, ctrlKey: false, metaKey: false }), true);
  assert.equal(shouldIgnoreSelectionMouseEvent({ button: 0, ctrlKey: true, metaKey: false }), true);
  assert.equal(shouldIgnoreSelectionMouseEvent({ button: 0, ctrlKey: false, metaKey: true }), true);
});

test('hasMultiWordSelectionContaining preserves multi-word selections containing the word and ignores single-word or outside selections', () => {
  const prevWindow = globalThis.window;
  try {
    const insideTarget = { id: 'word-inside', contains: () => false } as unknown as Element;
    const outsideTarget = { id: 'word-outside', contains: () => false } as unknown as Element;

    let currentSelection: {
      isCollapsed: boolean;
      rangeCount: number;
      anchorNode: unknown;
      focusNode: unknown;
      toString: () => string;
      containsNode?: (node: unknown, partial: boolean) => boolean;
      getRangeAt: (idx: number) => { intersectsNode?: (node: unknown) => boolean };
    } | null = null;

    (globalThis as unknown as { window: { getSelection: () => typeof currentSelection } }).window = {
      getSelection: () => currentSelection,
    };

    // Multi-word selection containing target -> true
    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: insideTarget,
      focusNode: insideTarget,
      toString: () => 'welcome to the library',
      containsNode: (node, partial) => partial && node === insideTarget,
      getRangeAt: () => ({}),
    };
    assert.equal(hasMultiWordSelectionContaining(insideTarget), true);
    assert.equal(hasMultiWordSelectionContaining(outsideTarget), false);

    // Single-word selection (even with trailing space from double-click) -> false
    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: insideTarget,
      focusNode: insideTarget,
      toString: () => 'library ',
      containsNode: () => true,
      getRangeAt: () => ({}),
    };
    assert.equal(hasMultiWordSelectionContaining(insideTarget), false);

    // Collapsed selection -> false
    currentSelection = {
      isCollapsed: true,
      rangeCount: 1,
      anchorNode: insideTarget,
      focusNode: insideTarget,
      toString: () => 'welcome to',
      containsNode: () => true,
      getRangeAt: () => ({}),
    };
    assert.equal(hasMultiWordSelectionContaining(insideTarget), false);

    // Fallback using range.intersectsNode when containsNode is absent
    currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: null,
      focusNode: null,
      toString: () => 'study notes',
      getRangeAt: () => ({
        intersectsNode: (node) => node === insideTarget,
      }),
    };
    assert.equal(hasMultiWordSelectionContaining(insideTarget), true);
    assert.equal(hasMultiWordSelectionContaining(outsideTarget), false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  }
});

test('smoothAutoScroll raises programmatic tolerance to 6px and ignores out-of-bounds rubber-band scroll positions', () => {
  assert.equal(PROGRAMMATIC_SCROLL_TOLERANCE_PX, 6);

  // Within 6px programmatic tolerance -> ignored (does not pause auto-scroll)
  assert.equal(
    shouldIgnoreScrollEvent({
      scrollTop: 105.5,
      scrollHeight: 1000,
      clientHeight: 400,
      expectedScrollTop: 100,
      now: 1000,
      programmaticScrollUntil: 1050,
    }),
    true,
  );

  // Beyond 6px programmatic tolerance during active window -> manual scroll detected (false)
  assert.equal(
    shouldIgnoreScrollEvent({
      scrollTop: 108,
      scrollHeight: 1000,
      clientHeight: 400,
      expectedScrollTop: 100,
      now: 1000,
      programmaticScrollUntil: 1050,
    }),
    false,
  );

  // Out-of-bounds negative macOS rubber-band position -> ignored (true)
  assert.equal(isScrollPositionOutOfBounds(-4, 1000, 400), true);
  assert.equal(
    shouldIgnoreScrollEvent({
      scrollTop: -4,
      scrollHeight: 1000,
      clientHeight: 400,
      expectedScrollTop: 200,
      now: 2000,
      programmaticScrollUntil: 1050,
    }),
    true,
  );

  // Out-of-bounds bottom rubber-band position (scrollTop > scrollHeight - clientHeight) -> ignored (true)
  assert.equal(isScrollPositionOutOfBounds(605, 1000, 400), true);
  assert.equal(
    shouldIgnoreScrollEvent({
      scrollTop: 605,
      scrollHeight: 1000,
      clientHeight: 400,
      expectedScrollTop: 200,
      now: 2000,
      programmaticScrollUntil: 1050,
    }),
    true,
  );

  // In-bounds manual scroll outside programmatic window -> not ignored (false)
  assert.equal(isScrollPositionOutOfBounds(600, 1000, 400), false);
  assert.equal(
    shouldIgnoreScrollEvent({
      scrollTop: 300,
      scrollHeight: 1000,
      clientHeight: 400,
      expectedScrollTop: 200,
      now: 2000,
      programmaticScrollUntil: 1050,
    }),
    false,
  );
});
