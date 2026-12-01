import { useEffect, useRef, useCallback } from 'react';

export const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 6;

export function isScrollPositionOutOfBounds(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): boolean {
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  return scrollTop < 0 || scrollTop > maxScroll;
}

export function shouldIgnoreScrollEvent(params: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  expectedScrollTop: number;
  now: number;
  programmaticScrollUntil: number;
}): boolean {
  if (
    isScrollPositionOutOfBounds(
      params.scrollTop,
      params.scrollHeight,
      params.clientHeight,
    )
  ) {
    return true;
  }

  return (
    params.now <= params.programmaticScrollUntil &&
    Math.abs(params.scrollTop - params.expectedScrollTop) <=
      PROGRAMMATIC_SCROLL_TOLERANCE_PX
  );
}

export interface SmoothAutoScrollOptions {
  /** Scrollable container ref. */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Whether auto-scroll is currently enabled by the user. */
  enabled: boolean;
  /** Cooldown (ms) after manual user scroll before auto-scroll resumes (default: 2800ms). */
  manualCooldownMs?: number;
}

export interface EnsureVisibleOptions {
  /** Bypass the manual scroll cooldown (e.g. explicit seek or re-enabling auto-scroll). */
  force?: boolean;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Provides dead-zoned, rAF-eased auto-scrolling that gently keeps the active
 * karaoke word/block in a comfortable reading zone without fighting rapid word
 * transitions or blocking manual user scrolling.
 *
 * Honors `prefers-reduced-motion: reduce` by snapping directly to the target
 * position and runs a 1-frame settle verification on forced seeks so
 * `content-visibility: auto` paragraphs resolve their actual heights cleanly.
 */
export function useSmoothAutoScroll({
  containerRef,
  enabled,
  manualCooldownMs = 2800,
}: SmoothAutoScrollOptions) {
  const rafIdRef = useRef<number | null>(null);
  const settleRafIdRef = useRef<number | null>(null);
  const targetScrollTopRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number>(0);
  const expectedScrollTopRef = useRef<number>(-1);
  const programmaticScrollUntilRef = useRef<number>(0);
  const manualPauseUntilRef = useRef<number>(0);

  const stopAnimation = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (settleRafIdRef.current !== null) {
      cancelAnimationFrame(settleRafIdRef.current);
      settleRafIdRef.current = null;
    }
  }, []);

  const pauseForManualScroll = useCallback(() => {
    stopAnimation();
    manualPauseUntilRef.current = performance.now() + manualCooldownMs;
  }, [manualCooldownMs, stopAnimation]);

  // Clear manual pause when the user explicitly toggles auto-scroll ON
  useEffect(() => {
    if (enabled) {
      manualPauseUntilRef.current = 0;
    } else {
      stopAnimation();
    }
  }, [enabled, stopAnimation]);

  // Detect manual user scrolling (wheel, touch, scrollbar drag, keyboard)
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const onWheelOrTouch = () => {
      pauseForManualScroll();
    };

    const onScroll = () => {
      const now = performance.now();
      // Ignore macOS rubber-band overscroll and our own rAF step/snap events
      if (
        shouldIgnoreScrollEvent({
          scrollTop: container.scrollTop,
          scrollHeight: container.scrollHeight,
          clientHeight: container.clientHeight,
          expectedScrollTop: expectedScrollTopRef.current,
          now,
          programmaticScrollUntil: programmaticScrollUntilRef.current,
        })
      ) {
        return;
      }
      pauseForManualScroll();
    };

    container.addEventListener('wheel', onWheelOrTouch, { passive: true });
    container.addEventListener('touchstart', onWheelOrTouch, { passive: true });
    container.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      container.removeEventListener('wheel', onWheelOrTouch);
      container.removeEventListener('touchstart', onWheelOrTouch);
      container.removeEventListener('scroll', onScroll);
      stopAnimation();
    };
  }, [containerRef, pauseForManualScroll, stopAnimation]);

  const computeClampedTarget = useCallback(
    (container: HTMLDivElement, el: HTMLElement, force: boolean): number | null => {
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScroll <= 0) return null;

      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      if (cRect.height <= 0) return null;

      const relTop = eRect.top - cRect.top;
      const relBottom = eRect.bottom - cRect.top;

      // Comfortable dead-zone: top 22% to bottom 68% of the transcript viewport
      const topDeadZone = cRect.height * 0.22;
      const bottomDeadZone = cRect.height * 0.68;

      if (!force && relTop >= topDeadZone && relBottom <= bottomDeadZone) {
        return null;
      }

      const anchorRatio = relTop < topDeadZone ? 0.30 : 0.36;
      const desiredTop = container.scrollTop + relTop - cRect.height * anchorRatio;
      return Math.max(0, Math.min(maxScroll, desiredTop));
    },
    [],
  );

  const snapContainerTo = useCallback((container: HTMLDivElement, target: number) => {
    programmaticScrollUntilRef.current = performance.now() + 90;
    container.scrollTop = target;
    expectedScrollTopRef.current = container.scrollTop;
  }, []);

  const startScrollAnimation = useCallback(() => {
    if (rafIdRef.current !== null) return;
    lastFrameTimeRef.current = performance.now();

    const step = (now: number) => {
      const container = containerRef.current;
      if (!container || !enabled) {
        rafIdRef.current = null;
        return;
      }

      const dt = Math.min(48, Math.max(8, now - lastFrameTimeRef.current));
      lastFrameTimeRef.current = now;

      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const target = Math.max(0, Math.min(maxScroll, targetScrollTopRef.current));
      const current = container.scrollTop;
      const diff = target - current;

      if (Math.abs(diff) <= 0.75) {
        snapContainerTo(container, target);
        rafIdRef.current = null;
        return;
      }

      // Use brisk easing for large seeks (> 2.5 viewports), gentle glide for line advances
      const rate = Math.abs(diff) > container.clientHeight * 2.5 ? 0.024 : 0.013;
      const alpha = 1 - Math.exp(-dt * rate);
      const nextTop = current + diff * alpha;

      snapContainerTo(container, nextTop);

      rafIdRef.current = requestAnimationFrame(step);
    };

    rafIdRef.current = requestAnimationFrame(step);
  }, [containerRef, enabled, snapContainerTo]);

  const ensureElementVisible = useCallback(
    (el: HTMLElement | null, options?: EnsureVisibleOptions) => {
      if (!enabled || !el) return;
      const container = containerRef.current;
      if (!container) return;

      const force = Boolean(options?.force);
      if (force) {
        manualPauseUntilRef.current = 0;
      } else if (performance.now() < manualPauseUntilRef.current) {
        return;
      }

      const clampedTarget = computeClampedTarget(container, el, force);
      if (clampedTarget === null) return;

      const reducedMotion = prefersReducedMotion();

      if (Math.abs(clampedTarget - container.scrollTop) >= 2) {
        targetScrollTopRef.current = clampedTarget;
        if (reducedMotion) {
          stopAnimation();
          snapContainerTo(container, clampedTarget);
        } else {
          startScrollAnimation();
        }
      }

      // After a forced jump (e.g. scrubber seek), offscreen `content-visibility: auto`
      // blocks near the target may expand once scrolled into view. Re-check one frame
      // later so the final scroll position settles accurately on the target element.
      if (force) {
        if (settleRafIdRef.current !== null) {
          cancelAnimationFrame(settleRafIdRef.current);
        }
        settleRafIdRef.current = requestAnimationFrame(() => {
          settleRafIdRef.current = null;
          const liveContainer = containerRef.current;
          if (!liveContainer || !enabled || !el.isConnected) return;
          const settledTarget = computeClampedTarget(liveContainer, el, true);
          if (settledTarget === null) return;
          if (Math.abs(settledTarget - targetScrollTopRef.current) < 4) return;
          targetScrollTopRef.current = settledTarget;
          if (prefersReducedMotion()) {
            snapContainerTo(liveContainer, settledTarget);
          } else {
            startScrollAnimation();
          }
        });
      }
    },
    [
      computeClampedTarget,
      containerRef,
      enabled,
      snapContainerTo,
      startScrollAnimation,
      stopAnimation,
    ],
  );

  const resetManualPause = useCallback(() => {
    manualPauseUntilRef.current = 0;
  }, []);

  return {
    ensureElementVisible,
    resetManualPause,
  };
}
