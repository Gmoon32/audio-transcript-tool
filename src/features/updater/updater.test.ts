import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createInitialUpdaterState,
  updaterReducer,
} from './reducer.ts';
import {
  AUTO_CHECK_INTERVAL_MS,
  DEFAULT_UPDATER_PREFERENCES,
  UPDATER_PREFS_STORAGE_KEY,
  computeSnoozedUntil,
  formatRelativeCheckTime,
  isBannerSnoozed,
  loadUpdaterPreferences,
  saveUpdaterPreferences,
  shouldAutoCheck,
  shouldSuppressAutoCheckVersion,
} from './storage.ts';
import {
  computeDownloadProgress,
  createInitialProgress,
  formatBytes,
  formatEta,
} from './progress.ts';
import {
  MAX_RELEASE_NOTES_BYTES,
  isSafeHttpsUrl,
  parseReleaseNotes,
} from './releaseNotes.ts';
import {
  evaluateStudyActivityBlockers,
  runPreInstallSequence,
} from './activityGuard.ts';
import {
  createUpdaterController,
} from './controller.ts';
import type {
  UpdateMetadata,
  UpdaterDownloadProgressEvent,
  UpdaterRuntimeInfo,
  UpdaterTransport,
} from './types.ts';

const SAMPLE_UPDATE: UpdateMetadata = {
  currentVersion: '0.1.0',
  version: '0.2.0',
  channel: 'stable',
  pubDate: '2026-11-26T12:00:00Z',
  notes: '## Highlights\n- Faster transcription\n- Bug fixes',
  releaseUrl: 'https://github.com/Gmoon32/audio-transcript-tool/releases/tag/v0.2.0',
};

const SECOND_UPDATE: UpdateMetadata = {
  ...SAMPLE_UPDATE,
  version: '0.2.1',
  releaseUrl: 'https://github.com/Gmoon32/audio-transcript-tool/releases/tag/v0.2.1',
};

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
  };
}

// ============================================================================
// 1. Reducer & State Machine Invariants
// ============================================================================

test('reducer: transitions cleanly across all 8 states and guards active downloads/installs', () => {
  let state = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);
  assert.equal(state.status, 'idle');

  // idle -> checking
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  assert.equal(state.status, 'checking');
  assert.equal(state.requestSeq, 1);

  // checking -> up-to-date
  state = updaterReducer(state, {
    type: 'CHECK_NO_UPDATE',
    requestSeq: 1,
    checkedAt: '2026-11-26T10:00:00.000Z',
  });
  assert.equal(state.status, 'up-to-date');
  assert.equal(state.preferences.lastCheckedAt, '2026-11-26T10:00:00.000Z');

  // up-to-date -> checking -> available
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  assert.equal(state.requestSeq, 2);
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: 2,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-26T11:00:00.000Z',
  });
  assert.equal(state.status, 'available');
  assert.equal(state.update?.version, '0.2.0');

  // available -> downloading
  state = updaterReducer(state, {
    type: 'DOWNLOAD_START',
    downloadId: 'dl-1',
    startedAt: 1000,
    contentLength: 10_000,
  });
  assert.equal(state.status, 'downloading');

  // CHECK_START is blocked while downloading
  const blockedCheck = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  assert.equal(blockedCheck.status, 'downloading');
  assert.equal(blockedCheck.requestSeq, state.requestSeq);

  // downloading -> ready
  state = updaterReducer(state, { type: 'DOWNLOAD_COMPLETE', downloadId: 'dl-1' });
  assert.equal(state.status, 'ready');
  assert.equal(state.progress?.percent, 100);
  assert.equal(state.progress?.etaSeconds, 0);

  // ready -> installing
  state = updaterReducer(state, { type: 'INSTALL_START' });
  assert.equal(state.status, 'installing');

  // CHECK_START is blocked while installing
  const blockedDuringInstall = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  assert.equal(blockedDuringInstall.status, 'installing');

  // installing -> error (install retryStage)
  state = updaterReducer(state, {
    type: 'INSTALL_ERROR',
    error: {
      code: 'INSTALL_FAILED',
      message: 'Installer failed',
      retryStage: 'install',
      origin: 'manual',
    },
  });
  assert.equal(state.status, 'error');
  assert.equal(state.error?.retryStage, 'install');
  assert.equal(state.update?.version, '0.2.0');
});

test('reducer: monotonic requestSeq discards stale check responses', () => {
  let state = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'auto' }); // seq 1
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' }); // seq 2
  assert.equal(state.requestSeq, 2);

  // Stale response for seq 1 must be ignored
  const afterStale = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: 1,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-26T12:00:00.000Z',
  });
  assert.equal(afterStale.status, 'checking');
  assert.equal(afterStale.update, null);

  // Current seq 2 response applies cleanly
  const afterCurrent = updaterReducer(afterStale, {
    type: 'CHECK_NO_UPDATE',
    requestSeq: 2,
    checkedAt: '2026-11-26T12:01:00.000Z',
  });
  assert.equal(afterCurrent.status, 'up-to-date');
});

test('reducer: allows manual CHECK_START from ready state but blocks auto CHECK_START from ready', () => {
  let state = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: state.requestSeq,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-26T10:00:00.000Z',
  });
  state = updaterReducer(state, {
    type: 'DOWNLOAD_START',
    downloadId: 'dl-ready',
    startedAt: 1000,
    contentLength: 5000,
  });
  state = updaterReducer(state, { type: 'DOWNLOAD_COMPLETE', downloadId: 'dl-ready' });
  assert.equal(state.status, 'ready');

  const autoIgnored = updaterReducer(state, { type: 'CHECK_START', origin: 'auto' });
  assert.equal(autoIgnored.status, 'ready');

  const manualAllowed = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  assert.equal(manualAllowed.status, 'checking');
  assert.equal(manualAllowed.requestSeq, state.requestSeq + 1);
});

test('reducer: DOWNLOAD_CANCEL returns cleanly to available (not error) and clears progress', () => {
  let state = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: state.requestSeq,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-26T10:00:00.000Z',
  });
  state = updaterReducer(state, {
    type: 'DOWNLOAD_START',
    downloadId: 'dl-cancel',
    startedAt: 1000,
    contentLength: 1000,
  });
  state = updaterReducer(state, { type: 'DOWNLOAD_CANCEL', downloadId: 'dl-cancel' });
  assert.equal(state.status, 'available');
  assert.equal(state.progress, null);
  assert.equal(state.error, null);
  assert.equal(state.update?.version, '0.2.0');
});

test('reducer: auto-check error falls back silently to idle while manual-check error enters error state', () => {
  const base = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);

  const autoChecking = updaterReducer(base, { type: 'CHECK_START', origin: 'auto' });
  const autoFailed = updaterReducer(autoChecking, {
    type: 'CHECK_ERROR',
    requestSeq: autoChecking.requestSeq,
    error: {
      code: 'NETWORK_OFFLINE',
      message: 'Offline',
      retryStage: 'check',
      origin: 'auto',
    },
  });
  assert.equal(autoFailed.status, 'idle');
  assert.equal(autoFailed.error, null);

  const manualChecking = updaterReducer(base, { type: 'CHECK_START', origin: 'manual' });
  const manualFailed = updaterReducer(manualChecking, {
    type: 'CHECK_ERROR',
    requestSeq: manualChecking.requestSeq,
    error: {
      code: 'NETWORK_OFFLINE',
      message: 'Offline',
      retryStage: 'check',
      origin: 'manual',
    },
  });
  assert.equal(manualFailed.status, 'error');
  assert.equal(manualFailed.error?.retryStage, 'check');
  assert.equal(manualFailed.error?.code, 'NETWORK_OFFLINE');
});

test('reducer: SKIP_VERSION persists skippedVersion and SET_CHANNEL clears it', () => {
  let state = createInitialUpdaterState(DEFAULT_UPDATER_PREFERENCES);
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'auto' });
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: state.requestSeq,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-26T10:00:00.000Z',
  });
  state = updaterReducer(state, { type: 'SKIP_VERSION' });
  assert.equal(state.status, 'idle');
  assert.equal(state.update, null);
  assert.equal(state.preferences.skippedVersion, '0.2.0');

  // Auto-check finding the skipped version marks wasSkippedOnAutoCheck = true
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'auto' });
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: state.requestSeq,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-27T10:00:00.000Z',
  });
  assert.equal(state.wasSkippedOnAutoCheck, true);

  // Manual check still surfaces skipped version
  state = updaterReducer(state, { type: 'CHECK_START', origin: 'manual' });
  state = updaterReducer(state, {
    type: 'CHECK_FOUND',
    requestSeq: state.requestSeq,
    update: SAMPLE_UPDATE,
    checkedAt: '2026-11-27T10:05:00.000Z',
  });
  assert.equal(state.wasSkippedOnAutoCheck, false);

  // SET_CHANNEL clears skippedVersion
  state = updaterReducer(state, { type: 'SET_CHANNEL', channel: 'beta' });
  assert.equal(state.preferences.channel, 'beta');
  assert.equal(state.preferences.skippedVersion, null);
});

// ============================================================================
// 2. Storage, 24h Throttle, Clock Skew, Skip & Snooze
// ============================================================================

test('storage: enforces 24h auto-check boundary and recovers safely from future clock skew', () => {
  const baseMs = Date.parse('2026-11-26T12:00:00.000Z');
  const checkedIso = new Date(baseMs).toISOString();

  assert.equal(shouldAutoCheck(null, baseMs), true);
  assert.equal(shouldAutoCheck('not-a-date', baseMs), true);
  assert.equal(shouldAutoCheck(checkedIso, baseMs + AUTO_CHECK_INTERVAL_MS - 1000), false);
  assert.equal(shouldAutoCheck(checkedIso, baseMs + AUTO_CHECK_INTERVAL_MS), true);
  // Future timestamp (system clock moved backward) must NOT lock auto-checks forever
  assert.equal(shouldAutoCheck(checkedIso, baseMs - 60_000), true);
});

test('storage: skip & snooze helpers and corrupt JSON / throwing storage resilience', () => {
  assert.equal(shouldSuppressAutoCheckVersion('0.2.0', '0.2.0'), true);
  assert.equal(shouldSuppressAutoCheckVersion('0.2.1', '0.2.0'), false);
  assert.equal(shouldSuppressAutoCheckVersion('0.2.0', null), false);

  const now = Date.parse('2026-11-26T12:00:00.000Z');
  const snoozed = computeSnoozedUntil(now);
  assert.equal(isBannerSnoozed(snoozed, now + 1000), true);
  assert.equal(isBannerSnoozed(snoozed, now + AUTO_CHECK_INTERVAL_MS), false);
  assert.equal(isBannerSnoozed('invalid', now), false);

  // Corrupt JSON falls back cleanly
  const corruptStorage = createMemoryStorage({
    [UPDATER_PREFS_STORAGE_KEY]: '{broken json',
  });
  assert.deepEqual(loadUpdaterPreferences(corruptStorage), DEFAULT_UPDATER_PREFERENCES);

  // Round-trip valid preferences
  const mem = createMemoryStorage();
  const custom = {
    ...DEFAULT_UPDATER_PREFERENCES,
    autoCheckEnabled: false,
    skippedVersion: '0.2.0',
  };
  saveUpdaterPreferences(custom, mem);
  assert.deepEqual(loadUpdaterPreferences(mem), custom);

  // Storage quota exception must not throw
  const throwingStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  assert.deepEqual(loadUpdaterPreferences(throwingStorage), DEFAULT_UPDATER_PREFERENCES);
  assert.doesNotThrow(() => saveUpdaterPreferences(custom, throwingStorage));

  assert.equal(formatRelativeCheckTime(null, now), 'Never checked');
  assert.equal(formatRelativeCheckTime(new Date(now - 2 * 3600_000).toISOString(), now), '2h ago');
});

// ============================================================================
// 3. Progress Clamping, Speed & ETA Edge Cases
// ============================================================================

test('progress: handles unknown contentLength, clamping > 100%, and zero/negative elapsed delta', () => {
  const unknown = createInitialProgress(1000, null);
  assert.equal(unknown.percent, null);
  assert.equal(unknown.etaSeconds, null);

  const unknownZero = createInitialProgress(1000, 0);
  assert.equal(unknownZero.contentLength, null);
  assert.equal(unknownZero.percent, null);

  // Zero or negative elapsed time must never yield NaN or Infinity
  const zeroDelta = computeDownloadProgress(
    createInitialProgress(5000, 1000),
    { downloadedBytes: 250 },
    5000,
  );
  assert.equal(zeroDelta.percent, 25);
  assert.equal(zeroDelta.bytesPerSecond, null);
  assert.equal(zeroDelta.etaSeconds, null);

  const negativeDelta = computeDownloadProgress(
    createInitialProgress(5000, 1000),
    { downloadedBytes: 250 },
    4000,
  );
  assert.equal(negativeDelta.bytesPerSecond, null);
  assert.equal(negativeDelta.etaSeconds, null);

  // Normal speed + ETA calculation
  const mid = computeDownloadProgress(
    createInitialProgress(1000, 10_000),
    { downloadedBytes: 4_000 },
    3000, // 2s elapsed -> 2000 B/s -> 6000 B left -> 3s remaining
  );
  assert.equal(mid.percent, 40);
  assert.equal(mid.bytesPerSecond, 2000);
  assert.equal(mid.etaSeconds, 3);

  // Over-reported bytes clamp percent to 100 and etaSeconds to 0
  const overflow = computeDownloadProgress(
    createInitialProgress(1000, 10_000),
    { downloadedBytes: 12_500 },
    3000,
  );
  assert.equal(overflow.percent, 100);
  assert.equal(overflow.etaSeconds, 0);

  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatEta(65), '1m 5s');
});

// ============================================================================
// 4. Zero-XSS Release Notes Parser & URL Allowlist
// ============================================================================

test('releaseNotes: neutralizes XSS payloads and unsafe URL schemes while keeping safe Markdown', () => {
  assert.equal(isSafeHttpsUrl('https://github.com/Gmoon32/audio-transcript-tool/releases'), true);
  assert.equal(isSafeHttpsUrl('http://example.com'), false);
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpsUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpsUrl('file:///C:/Windows/win.ini'), false);

  const hostile = [
    '## What\'s New',
    '<script>alert("xss")</script> and <img src=x onerror=alert(1)>',
    '- **Bold fix** with `inline_code` and [Release](https://github.com/Gmoon32/audio-transcript-tool/releases)',
    '- Bad link [click](javascript:alert(1)) and [data](data:text/html,hi) and [file](file:///etc/passwd)',
  ].join('\n');

  const ast = parseReleaseNotes(hostile);
  assert.equal(ast[0]?.type, 'heading');
  assert.equal(ast[1]?.type, 'paragraph');
  if (ast[1]?.type === 'paragraph') {
    assert.equal(ast[1].children.length, 1);
    const firstChild = ast[1].children[0];
    assert.equal(firstChild.type, 'text');
    if (firstChild.type === 'text') {
      assert.ok(firstChild.text.includes('<script>alert("xss")</script>'));
    }
  }

  assert.equal(ast[2]?.type, 'list');
  if (ast[2]?.type === 'list') {
    const firstItem = ast[2].items[0];
    assert.ok(firstItem.some((n) => n.type === 'bold' && n.text === 'Bold fix'));
    assert.ok(firstItem.some((n) => n.type === 'code' && n.text === 'inline_code'));
    assert.ok(
      firstItem.some(
        (n) =>
          n.type === 'link' &&
          n.label === 'Release' &&
          n.href === 'https://github.com/Gmoon32/audio-transcript-tool/releases',
      ),
    );

    // None of the unsafe URLs may produce a link node
    const secondItem = ast[2].items[1];
    assert.equal(secondItem.some((n) => n.type === 'link'), false);
  }

  // Empty & whitespace input
  assert.deepEqual(parseReleaseNotes('   \n\t  '), []);

  // > 64 KB payload is truncated safely
  const huge = 'a'.repeat(MAX_RELEASE_NOTES_BYTES + 4096);
  const hugeAst = parseReleaseNotes(huge);
  const renderedLen = hugeAst.reduce((acc, block) => {
    if (block.type === 'paragraph') {
      return acc + block.children.reduce((s, c) => s + (c.type === 'link' ? c.label.length : c.text.length), 0);
    }
    return acc;
  }, 0);
  assert.ok(renderedLen <= MAX_RELEASE_NOTES_BYTES + 64);
});

// ============================================================================
// 5. Activity Guard (Direct Boolean Guards — YAGNI Phase 1)
// ============================================================================

test('activityGuard: detects individual & combined blockers and enforces pre-install ordering', async () => {
  assert.deepEqual(
    evaluateStudyActivityBlockers({
      isPlaying: false,
      isTranscribing: false,
      hasUnattachedDraft: false,
    }),
    [],
  );

  const allBlockers = evaluateStudyActivityBlockers({
    isPlaying: true,
    isTranscribing: true,
    hasUnattachedDraft: true,
  });
  assert.deepEqual(
    allBlockers.map((b) => b.kind),
    ['audio-playing', 'transcription-active', 'unattached-draft'],
  );

  const calls: string[] = [];
  await runPreInstallSequence({
    isPlaying: true,
    isTranscribing: true,
    pausePlayback: () => {
      calls.push('pausePlayback');
    },
    cancelTranscription: async () => {
      calls.push('cancelTranscription');
    },
    installAndRelaunch: async () => {
      calls.push('installAndRelaunch');
    },
  });
  assert.deepEqual(calls, ['pausePlayback', 'cancelTranscription', 'installAndRelaunch']);

  // Failing cleanup aborts install without calling installAndRelaunch
  const abortCalls: string[] = [];
  await assert.rejects(
    () =>
      runPreInstallSequence({
        isPlaying: true,
        isTranscribing: true,
        pausePlayback: () => {
          abortCalls.push('pausePlayback');
        },
        cancelTranscription: async () => {
          abortCalls.push('cancelTranscription');
          throw new Error('Cancel failed');
        },
        installAndRelaunch: async () => {
          abortCalls.push('installAndRelaunch');
        },
      }),
    /Cancel failed/,
  );
  assert.deepEqual(abortCalls, ['pausePlayback', 'cancelTranscription']);
});

// ============================================================================
// 6. End-to-End Updater Controller Flow with Fake UpdaterTransport
// ============================================================================

function createFakeTransport(overrides: Partial<UpdaterTransport> = {}) {
  const listeners = new Set<(event: UpdaterDownloadProgressEvent) => void>();
  const calls: string[] = [];

  const defaultRuntime: UpdaterRuntimeInfo = {
    currentVersion: '0.1.0',
    enabled: true,
    unsupportedReason: null,
    supportsInAppInstall: true,
    manualDownloadUrl: 'https://github.com/Gmoon32/audio-transcript-tool/releases',
  };

  const transport: UpdaterTransport = {
    isDesktopRuntime: () => true,
    getRuntimeInfo: async () => {
      calls.push('getRuntimeInfo');
      return defaultRuntime;
    },
    checkForUpdate: async (channel) => {
      calls.push(`checkForUpdate:${channel}`);
      return SAMPLE_UPDATE;
    },
    downloadUpdate: async (expectedVersion) => {
      calls.push(`downloadUpdate:${expectedVersion}`);
      return { downloadId: 'dl-100' };
    },
    cancelDownload: async (downloadId) => {
      calls.push(`cancelDownload:${downloadId}`);
    },
    discardPendingUpdate: async () => {
      calls.push('discardPendingUpdate');
    },
    installAndRelaunch: async () => {
      calls.push('installAndRelaunch');
    },
    openExternalUrl: async (url) => {
      calls.push(`openExternalUrl:${url}`);
    },
    subscribeDownloadProgress: async (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...overrides,
  };

  return {
    transport,
    calls,
    emitProgress(event: UpdaterDownloadProgressEvent) {
      listeners.forEach((fn) => fn(event));
    },
  };
}

test('controller: web preview is a zero-call no-op for startup checks', async () => {
  const { transport, calls } = createFakeTransport({
    isDesktopRuntime: () => false,
    getRuntimeInfo: async () => ({
      currentVersion: '0.1.0',
      enabled: false,
      unsupportedReason: 'web-preview',
      supportsInAppInstall: false,
      manualDownloadUrl: 'https://github.com/Gmoon32/audio-transcript-tool/releases',
    }),
  });

  const storage = createMemoryStorage();
  const controller = createUpdaterController({
    transport,
    storage,
    getActivity: () => ({ isPlaying: false, isTranscribing: false, hasUnattachedDraft: false }),
    pausePlayback: () => {},
    cancelTranscription: () => {},
  });

  await controller.initialize();
  await controller.runStartupAutoCheck();

  assert.equal(controller.getState().runtimeAvailable, false);
  assert.equal(controller.getState().unsupportedReason, 'web-preview');
  assert.equal(calls.some((c) => c.startsWith('checkForUpdate')), false);
});

test('controller: download finishing during active playback pauses in ready state instead of auto-installing', async () => {
  const fake = createFakeTransport();
  const storage = createMemoryStorage();
  let playing = false;
  let dialogOpen = true;
  const order: string[] = [];

  const controller = createUpdaterController({
    transport: {
      ...fake.transport,
      installAndRelaunch: async () => {
        order.push('installAndRelaunch');
      },
    },
    storage,
    getActivity: () => ({ isPlaying: playing, isTranscribing: false, hasUnattachedDraft: false }),
    isDialogOpen: () => dialogOpen,
    pausePlayback: () => {
      order.push('pausePlayback');
      playing = false;
    },
    cancelTranscription: () => {
      order.push('cancelTranscription');
    },
  });

  await controller.initialize();
  await controller.checkForUpdates('manual');
  assert.equal(controller.getState().status, 'available');

  // Start download & install; meanwhile user starts audio playback
  await controller.startDownload({ autoInstallWhenReady: true });
  playing = true;

  fake.emitProgress({
    downloadId: 'dl-100',
    event: 'progress',
    contentLength: 1000,
    downloadedBytes: 500,
  });
  assert.equal(controller.getState().status, 'downloading');
  assert.equal(controller.getState().progress?.percent, 50);

  fake.emitProgress({
    downloadId: 'dl-100',
    event: 'finished',
    contentLength: 1000,
    downloadedBytes: 1000,
  });

  // Must stay in ready state (NOT auto-install while playing!)
  assert.equal(controller.getState().status, 'ready');
  assert.deepEqual(order, []);

  // Explicit user confirmation runs ordered pre-install teardown then install
  await controller.installNow();
  assert.deepEqual(order, ['pausePlayback', 'installAndRelaunch']);
  controller.dispose();
});

test('controller: manual check from ready state can supersede staged update and skip discards pending bytes', async () => {
  let checkCount = 0;
  const fake = createFakeTransport({
    checkForUpdate: async () => {
      checkCount += 1;
      return checkCount === 1 ? SAMPLE_UPDATE : SECOND_UPDATE;
    },
  });
  const storage = createMemoryStorage();

  const controller = createUpdaterController({
    transport: fake.transport,
    storage,
    getActivity: () => ({ isPlaying: false, isTranscribing: false, hasUnattachedDraft: false }),
    pausePlayback: () => {},
    cancelTranscription: () => {},
  });

  await controller.initialize();
  await controller.checkForUpdates('manual');
  await controller.startDownload({ autoInstallWhenReady: false });
  fake.emitProgress({ downloadId: 'dl-100', event: 'finished', contentLength: 1000, downloadedBytes: 1000 });
  assert.equal(controller.getState().status, 'ready');
  assert.equal(controller.getState().update?.version, '0.2.0');

  // Manual check from ready supersedes to 0.2.1
  await controller.checkForUpdates('manual');
  assert.equal(controller.getState().status, 'available');
  assert.equal(controller.getState().update?.version, '0.2.1');

  // Skip version calls discardPendingUpdate
  await controller.skipCurrentVersion();
  assert.equal(controller.getState().status, 'idle');
  assert.equal(controller.getState().preferences.skippedVersion, '0.2.1');
  assert.ok(fake.calls.includes('discardPendingUpdate'));
  controller.dispose();
});

test('controller: portable/non-installable runtime notifies update and opens GitHub manually without in-app download', async () => {
  const fake = createFakeTransport({
    getRuntimeInfo: async () => ({
      currentVersion: '0.1.0',
      enabled: true,
      unsupportedReason: null,
      supportsInAppInstall: false,
      manualDownloadUrl: 'https://github.com/Gmoon32/audio-transcript-tool/releases',
    }),
  });
  const storage = createMemoryStorage();
  const controller = createUpdaterController({
    transport: fake.transport,
    storage,
    getActivity: () => ({ isPlaying: false, isTranscribing: false, hasUnattachedDraft: false }),
    pausePlayback: () => {},
    cancelTranscription: () => {},
  });

  await controller.initialize();
  await controller.checkForUpdates('manual');
  assert.equal(controller.getState().status, 'available');
  assert.equal(controller.getState().supportsInAppInstall, false);

  await controller.startDownload({ autoInstallWhenReady: true });
  assert.equal(fake.calls.some((c) => c.startsWith('downloadUpdate')), false);

  await controller.openReleaseUrl();
  assert.ok(fake.calls.includes(`openExternalUrl:${SAMPLE_UPDATE.releaseUrl}`));
  controller.dispose();
});

test('controller: structured failed progress event preserves update and survives StrictMode disconnect/re-initialize', async () => {
  const fake = createFakeTransport();
  const storage = createMemoryStorage();
  const controller = createUpdaterController({
    transport: fake.transport,
    storage,
    getActivity: () => ({ isPlaying: false, isTranscribing: false, hasUnattachedDraft: false }),
    pausePlayback: () => {},
    cancelTranscription: () => {},
  });

  // Simulate React 19 StrictMode mount -> disconnect -> remount
  await controller.initialize();
  controller.disconnect();
  await controller.initialize();

  await controller.checkForUpdates('manual');
  await controller.startDownload({ autoInstallWhenReady: false });

  fake.emitProgress({
    downloadId: 'dl-100',
    event: 'failed',
    error: {
      code: 'SIGNATURE_INVALID',
      message: 'Minisign verification failed',
    },
  });

  const s = controller.getState();
  assert.equal(s.status, 'error');
  assert.equal(s.error?.code, 'SIGNATURE_INVALID');
  assert.equal(s.error?.retryStage, 'download');
  assert.equal(s.update?.version, '0.2.0');
  controller.dispose();
});
