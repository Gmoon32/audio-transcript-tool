import { useEffect, useRef, useCallback } from 'react';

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

/**
 * Provides dead-zoned, rAF-eased auto-scrolling that gently keeps the active
 * karaoke word/block in a comfortable reading zone without fighting rapid word
 * transitions or blocking manual user scrolling.
 */
export function useSmoothAutoScroll({
  containerRef,
  enabled,
  manualCooldownMs = 2800,
}: SmoothAutoScrollOptions) {
  const rafIdRef = useRef<number | null>(null);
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
      // Ignore scroll events produced by our own rAF step
      if (
        now <= programmaticScrollUntilRef.current &&
        Math.abs(container.scrollTop - expectedScrollTopRef.current) <= 2.5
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
        programmaticScrollUntilRef.current = performance.now() + 90;
        container.scrollTop = target;
        expectedScrollTopRef.current = container.scrollTop;
        rafIdRef.current = null;
        return;
      }

      // Use brisk easing for large seeks (> 2.5 viewports), gentle glide for line advances
      const rate = Math.abs(diff) > container.clientHeight * 2.5 ? 0.024 : 0.013;
      const alpha = 1 - Math.exp(-dt * rate);
      const nextTop = current + diff * alpha;

      programmaticScrollUntilRef.current = performance.now() + 90;
      container.scrollTop = nextTop;
      expectedScrollTopRef.current = container.scrollTop;

      rafIdRef.current = requestAnimationFrame(step);
    };

    rafIdRef.current = requestAnimationFrame(step);
  }, [containerRef, enabled]);

  const ensureElementVisible = useCallback(
    (el: HTMLElement | null, options?: EnsureVisibleOptions) => {
      if (!enabled || !el) return;
      const container = containerRef.current;
      if (!container) return;

      if (options?.force) {
        manualPauseUntilRef.current = 0;
      } else if (performance.now() < manualPauseUntilRef.current) {
        return;
      }

      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScroll <= 0) return;

      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      if (cRect.height <= 0) return;

      const relTop = eRect.top - cRect.top;
      const relBottom = eRect.bottom - cRect.top;

      // Comfortable dead-zone: top 22% to bottom 68% of the transcript viewport
      const topDeadZone = cRect.height * 0.22;
      const bottomDeadZone = cRect.height * 0.68;

      if (!options?.force && relTop >= topDeadZone && relBottom <= bottomDeadZone) {
        return;
      }

      const anchorRatio = relTop < topDeadZone ? 0.30 : 0.36;
      const desiredTop = container.scrollTop + relTop - cRect.height * anchorRatio;
      const clampedTarget = Math.max(0, Math.min(maxScroll, desiredTop));

      if (Math.abs(clampedTarget - container.scrollTop) < 2) {
        return;
      }

      targetScrollTopRef.current = clampedTarget;
      startScrollAnimation();
    },
    [containerRef, enabled, startScrollAnimation],
  );

  const resetManualPause = useCallback(() => {
    manualPauseUntilRef.current = 0;
  }, []);

  return {
    ensureElementVisible,
    resetManualPause,
  };
}
