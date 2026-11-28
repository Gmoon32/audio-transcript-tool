import type { UpdateChannel, UpdaterPreferences } from './types.ts';

export const UPDATER_PREFS_STORAGE_KEY = 'ielts_listening_updater_prefs_v1';
export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SNOOZE_DURATION_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_UPDATER_PREFERENCES: UpdaterPreferences = {
  autoCheckEnabled: true,
  channel: 'stable',
  skippedVersion: null,
  lastCheckedAt: null,
  snoozedUntil: null,
};

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted storage access
  }
  return null;
}

function isValidChannel(value: unknown): value is UpdateChannel {
  return value === 'stable' || value === 'beta';
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function loadUpdaterPreferences(
  storage: StorageLike | null = getDefaultStorage(),
): UpdaterPreferences {
  if (!storage) {
    return { ...DEFAULT_UPDATER_PREFERENCES };
  }

  try {
    const raw = storage.getItem(UPDATER_PREFS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_UPDATER_PREFERENCES };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_UPDATER_PREFERENCES };
    }
    const record = parsed as Record<string, unknown>;
    return {
      autoCheckEnabled:
        typeof record.autoCheckEnabled === 'boolean'
          ? record.autoCheckEnabled
          : DEFAULT_UPDATER_PREFERENCES.autoCheckEnabled,
      channel: isValidChannel(record.channel)
        ? record.channel
        : DEFAULT_UPDATER_PREFERENCES.channel,
      skippedVersion: isNullableString(record.skippedVersion)
        ? record.skippedVersion
        : null,
      lastCheckedAt: isNullableString(record.lastCheckedAt)
        ? record.lastCheckedAt
        : null,
      snoozedUntil: isNullableString(record.snoozedUntil)
        ? record.snoozedUntil
        : null,
    };
  } catch {
    return { ...DEFAULT_UPDATER_PREFERENCES };
  }
}

export function saveUpdaterPreferences(
  preferences: UpdaterPreferences,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(UPDATER_PREFS_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Returns true if the 24h auto-check throttle has elapsed.
 * Guarded against clock skew: if `lastCheckedAt` is in the future or malformed,
 * allows checking rather than locking out updates indefinitely.
 */
export function shouldAutoCheck(
  lastCheckedAt: string | null,
  nowMs: number = Date.now(),
): boolean {
  if (!lastCheckedAt) return true;
  const parsed = Date.parse(lastCheckedAt);
  if (Number.isNaN(parsed)) return true;
  if (parsed > nowMs) return true;
  return nowMs - parsed >= AUTO_CHECK_INTERVAL_MS;
}

export function computeSnoozedUntil(nowMs: number = Date.now()): string {
  return new Date(nowMs + SNOOZE_DURATION_MS).toISOString();
}

export function isBannerSnoozed(
  snoozedUntil: string | null,
  nowMs: number = Date.now(),
): boolean {
  if (!snoozedUntil) return false;
  const parsed = Date.parse(snoozedUntil);
  if (Number.isNaN(parsed)) return false;
  return parsed > nowMs;
}

export function shouldSuppressAutoCheckVersion(
  version: string,
  skippedVersion: string | null,
): boolean {
  return Boolean(skippedVersion && version === skippedVersion);
}

export function formatRelativeCheckTime(
  lastCheckedAt: string | null,
  nowMs: number = Date.now(),
): string {
  if (!lastCheckedAt) return 'Never checked';
  const parsed = Date.parse(lastCheckedAt);
  if (Number.isNaN(parsed)) return 'Never checked';

  const diffMs = nowMs - parsed;
  if (diffMs < 60_000) return 'Just now';

  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
