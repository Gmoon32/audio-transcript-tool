export interface PlaybackClock {
  getTimeMs: () => number;
  subscribe: (listener: () => void) => () => void;
}

// Frame-level time is consumed by the player and transcript, outside App state.
export function createPlaybackClock(): PlaybackClock & { setTimeMs: (timeMs: number) => void } {
  let currentTimeMs = 0;
  const listeners = new Set<() => void>();

  return {
    getTimeMs: () => currentTimeMs,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setTimeMs(timeMs) {
      if (timeMs === currentTimeMs) return;
      currentTimeMs = timeMs;
      listeners.forEach((listener) => listener());
    },
  };
}
