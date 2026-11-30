import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_DROP_EXTENSIONS,
  DOCUMENT_DROP_EXTENSIONS,
  BLOCKED_DROP_EXTENSIONS,
  extractFileName,
  extractExtension,
  classifyDroppedPath,
  physicalToLogicalPoint,
  hitTestDropPane,
  resolveNativeHoverState,
  buildNativeDropPlan,
  hasFileTransfer,
  classifyHtml5DocumentHover,
  stepDragEnterCounter,
  stepDragLeaveCounter,
  getRelatedTargetPosition,
} from './fileDrop.ts';

const DESKTOP_BOUNDS_DOC_LEFT = {
  document: { left: 20, top: 80, right: 620, bottom: 720, width: 600, height: 640 },
  audio: { left: 644, top: 80, right: 1260, bottom: 720, width: 616, height: 640 },
};

const DESKTOP_BOUNDS_AUDIO_LEFT = {
  audio: { left: 20, top: 80, right: 620, bottom: 720, width: 600, height: 640 },
  document: { left: 644, top: 80, right: 1260, bottom: 720, width: 616, height: 640 },
};

const MOBILE_BOUNDS_DOC_ACTIVE = {
  document: { left: 12, top: 110, right: 378, bottom: 780, width: 366, height: 670 },
  audio: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
};

const MOBILE_BOUNDS_AUDIO_ACTIVE = {
  document: null,
  audio: { left: 12, top: 110, right: 378, bottom: 780, width: 366, height: 670 },
};

test('extension allowlists match audio and document backend contracts', () => {
  assert.deepEqual([...AUDIO_DROP_EXTENSIONS], ['mp3', 'wav', 'wave', 'm4a', 'ogg', 'flac', 'aac']);
  assert.deepEqual([...DOCUMENT_DROP_EXTENSIONS], ['pdf', 'docx', 'txt', 'text', 'md']);
  for (const ext of ['exe', 'msi', 'bat', 'cmd', 'ps1', 'sh', 'dll', 'zip', 'rar', '7z', 'tar', 'gz', 'iso', 'dmg', 'img']) {
    assert.ok(BLOCKED_DROP_EXTENSIONS.includes(ext), `Expected .${ext} to be blocked`);
  }
});

test('extractFileName and extractExtension handle Windows, POSIX, uppercase, Vietnamese NFD/NFC, and folders', () => {
  assert.equal(extractFileName('C:\\Users\\Admin\\Downloads\\track.MP3'), 'track.MP3');
  assert.equal(extractFileName('/tmp/study/notes.v2.docx'), 'notes.v2.docx');
  assert.equal(extractFileName('C:\\Users\\Admin\\Downloads\\MyFolder\\'), 'MyFolder');

  assert.equal(extractExtension('C:\\Users\\Admin\\Downloads\\track.MP3'), 'mp3');
  assert.equal(extractExtension('/tmp/study/notes.v2.DOCX'), 'docx');
  assert.equal(extractExtension('C:\\Users\\Admin\\Downloads\\IELTS LISTENING QUY\u0301 IV 2026 TEST 11.mp3'), 'mp3');
  assert.equal(extractExtension('C:\\Users\\Admin\\Downloads\\IELTS LISTENING QU\u00DD IV 2026 TEST 11.docx'), 'docx');

  // Folders and extensionless files must return empty extension
  assert.equal(extractExtension('C:\\Users\\Admin\\Downloads\\IELTS_Folder'), '');
  assert.equal(extractExtension('C:\\Users\\Admin\\Downloads\\IELTS.Folder\\'), '');
  assert.equal(extractExtension('.gitignore'), '');
  assert.equal(extractExtension('trailingdot.'), '');
});

test('classifyDroppedPath classifies audio, document, blocked, and unsupported/folder paths accurately', () => {
  for (const ext of ['mp3', 'WAV', 'Wave', 'm4a', 'Ogg', 'FLAC', 'aac']) {
    const res = classifyDroppedPath(`C:\\Audio\\sample.${ext}`);
    assert.equal(res.kind, 'audio');
    assert.equal(res.extension, ext.toLowerCase());
  }

  for (const ext of ['pdf', 'DOCX', 'txt', 'text', 'MD']) {
    const res = classifyDroppedPath(`/docs/ielts_test.${ext}`);
    assert.equal(res.kind, 'document');
    assert.equal(res.extension, ext.toLowerCase());
  }

  for (const ext of ['exe', 'ISO', 'zip', 'DLL', 'ps1', 'img', 'msi']) {
    const res = classifyDroppedPath(`C:\\Downloads\\payload.${ext}`);
    assert.equal(res.kind, 'blocked');
    assert.equal(res.extension, ext.toLowerCase());
  }

  assert.equal(classifyDroppedPath('C:\\Downloads\\photo.png').kind, 'unsupported');
  assert.equal(classifyDroppedPath('C:\\Downloads\\IELTS_Tests').kind, 'unsupported');
  assert.equal(classifyDroppedPath('C:\\Downloads\\IELTS.Tests\\').kind, 'unsupported');

  // Vietnamese NFD + NFC paths
  const nfdMp3 = 'C:\\Users\\Admin\\Downloads\\IELTS LISTENING QUY\u0301 IV 2026 TEST 11.mp3';
  const nfcDocx = 'C:\\Users\\Admin\\Downloads\\IELTS LISTENING QU\u00DD IV 2026 TEST 11.docx';
  assert.equal(classifyDroppedPath(nfdMp3).kind, 'audio');
  assert.equal(classifyDroppedPath(nfcDocx).kind, 'document');
});

test('physicalToLogicalPoint scales coordinates accurately across 1.0, 1.25, 1.5, and 2.0 DPR', () => {
  assert.deepEqual(physicalToLogicalPoint({ x: 300, y: 200 }, 1.0), { x: 300, y: 200 });
  assert.deepEqual(physicalToLogicalPoint({ x: 375, y: 250 }, 1.25), { x: 300, y: 200 });
  assert.deepEqual(physicalToLogicalPoint({ x: 450, y: 300 }, 1.5), { x: 300, y: 200 });
  assert.deepEqual(physicalToLogicalPoint({ x: 600, y: 400 }, 2.0), { x: 300, y: 200 });
  // Defensive fallback for invalid DPR
  assert.deepEqual(physicalToLogicalPoint({ x: 300, y: 200 }, 0), { x: 300, y: 200 });
  assert.deepEqual(physicalToLogicalPoint({ x: 300, y: 200 }, Number.NaN), { x: 300, y: 200 });
});

test('hitTestDropPane works across DPR scales, normal/swapped layouts, mobile tabs, and outside-pane areas', () => {
  // 1.5x DPR: physical (150, 300) -> logical (100, 200) -> inside left panel
  assert.equal(hitTestDropPane({ x: 150, y: 300 }, 1.5, DESKTOP_BOUNDS_DOC_LEFT), 'document');
  assert.equal(hitTestDropPane({ x: 150, y: 300 }, 1.5, DESKTOP_BOUNDS_AUDIO_LEFT), 'audio');

  // 1.25x DPR: physical (1000, 300) -> logical (800, 240) -> inside right panel
  assert.equal(hitTestDropPane({ x: 1000, y: 300 }, 1.25, DESKTOP_BOUNDS_DOC_LEFT), 'audio');
  assert.equal(hitTestDropPane({ x: 1000, y: 300 }, 1.25, DESKTOP_BOUNDS_AUDIO_LEFT), 'document');

  // 2.0x DPR: divider gutter logical x=632 -> outside both panels
  assert.equal(hitTestDropPane({ x: 1264, y: 400 }, 2.0, DESKTOP_BOUNDS_DOC_LEFT), null);
  // Header logical y=30 -> outside both panels
  assert.equal(hitTestDropPane({ x: 400, y: 60 }, 2.0, DESKTOP_BOUNDS_DOC_LEFT), null);

  // Mobile: hidden pane (width 0 or null) never matches
  assert.equal(hitTestDropPane({ x: 100, y: 200 }, 1.0, MOBILE_BOUNDS_DOC_ACTIVE), 'document');
  assert.equal(hitTestDropPane({ x: 100, y: 200 }, 1.0, MOBILE_BOUNDS_AUDIO_ACTIVE), 'audio');
  assert.equal(hitTestDropPane({ x: 0, y: 0 }, 1.0, MOBILE_BOUNDS_DOC_ACTIVE), null);
});

test('resolveNativeHoverState highlights accepting pane(s) for valid files and hovered/active pane for invalid-only drops', () => {
  // Audio dragged over document pane still highlights audio pane as accepting target
  const audioHover = resolveNativeHoverState(
    ['C:\\Audio\\test11.mp3'],
    { x: 150, y: 300 },
    1.5,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(audioHover.audio, 'valid');
  assert.equal(audioHover.document, 'none');
  assert.equal(audioHover.hoveredPane, 'document');
  assert.equal(audioHover.audioCount, 1);

  // Multiple docs dragged over audio pane highlight document pane
  const docsHover = resolveNativeHoverState(
    ['C:\\Docs\\part1.pdf', 'C:\\Docs\\part2.docx'],
    { x: 1200, y: 300 },
    1.5,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(docsHover.document, 'valid');
  assert.equal(docsHover.audio, 'none');
  assert.equal(docsHover.documentCount, 2);

  // Mixed audio + document highlights BOTH panes simultaneously
  const mixedHover = resolveNativeHoverState(
    ['C:\\Test\\TEST 11.mp3', 'C:\\Test\\TEST 11.docx'],
    { x: 150, y: 300 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(mixedHover.audio, 'valid');
  assert.equal(mixedHover.document, 'valid');
  assert.equal(mixedHover.audioCount, 1);
  assert.equal(mixedHover.documentCount, 1);

  // Invalid/blocked-only over audio pane highlights audio pane as invalid
  const invalidOnAudio = resolveNativeHoverState(
    ['C:\\Downloads\\setup.exe'],
    { x: 800, y: 200 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(invalidOnAudio.audio, 'invalid');
  assert.equal(invalidOnAudio.document, 'none');

  // Invalid-only over header (hoveredPane === null) falls back to visible pane
  const invalidOutside = resolveNativeHoverState(
    ['C:\\Downloads\\MyFolder'],
    { x: 200, y: 20 },
    1.0,
    MOBILE_BOUNDS_AUDIO_ACTIVE,
  );
  assert.equal(invalidOutside.audio, 'invalid');
  assert.equal(invalidOutside.document, 'none');

  // Empty paths clears overlays
  const emptyHover = resolveNativeHoverState([], { x: 200, y: 200 }, 1.0, DESKTOP_BOUNDS_DOC_LEFT);
  assert.equal(emptyHover.audio, 'none');
  assert.equal(emptyHover.document, 'none');
});

test('buildNativeDropPlan routes single, multi-doc, mixed audio+doc, and invalid/folder drops cleanly', () => {
  // Mixed audio + 2 documents
  const mixedPlan = buildNativeDropPlan(
    ['C:\\Study\\TEST 11.mp3', 'C:\\Study\\part1.pdf', 'C:\\Study\\part2.docx'],
    { x: 200, y: 200 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(mixedPlan.audioPath, 'C:\\Study\\TEST 11.mp3');
  assert.deepEqual(mixedPlan.documentPaths, ['C:\\Study\\part1.pdf', 'C:\\Study\\part2.docx']);
  assert.equal(mixedPlan.rejected.length, 0);
  assert.equal(mixedPlan.errorMessage, null);

  // Blocked .exe only -> explicit inline error on hovered pane
  const blockedPlan = buildNativeDropPlan(
    ['C:\\Downloads\\installer.exe'],
    { x: 100, y: 200 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(blockedPlan.audioPath, null);
  assert.deepEqual(blockedPlan.documentPaths, []);
  assert.equal(blockedPlan.errorTarget, 'document');
  assert.ok(blockedPlan.errorMessage && blockedPlan.errorMessage.includes('.exe'));

  // Folder / extensionless path only -> explicit inline error on hovered audio pane
  const folderPlan = buildNativeDropPlan(
    ['C:\\Downloads\\IELTS_2026'],
    { x: 800, y: 200 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(folderPlan.audioPath, null);
  assert.deepEqual(folderPlan.documentPaths, []);
  assert.equal(folderPlan.errorTarget, 'audio');
  assert.ok(folderPlan.errorMessage && /folder|unsupported/i.test(folderPlan.errorMessage));

  // Mixed valid + rejected -> imports valid AND reports rejected warning
  const partialPlan = buildNativeDropPlan(
    ['C:\\Study\\audio.wav', 'C:\\Study\\archive.zip'],
    { x: 800, y: 200 },
    1.0,
    DESKTOP_BOUNDS_DOC_LEFT,
  );
  assert.equal(partialPlan.audioPath, 'C:\\Study\\audio.wav');
  assert.equal(partialPlan.rejected.length, 1);
  assert.ok(partialPlan.errorMessage && partialPlan.errorMessage.includes('archive.zip'));
});

test('HTML5 DataTransfer guards ignore non-file drags and avoid application/zip false-invalid on hover', () => {
  // Plain text drag inside page must NOT count as file drag
  assert.equal(hasFileTransfer({ types: ['text/plain', 'text/html'] }), false);
  assert.equal(classifyHtml5DocumentHover({ types: ['text/plain'], items: [{ kind: 'string', type: 'text/plain' }] }), 'none');

  // File drag with Files type
  assert.equal(hasFileTransfer({ types: ['Files'] }), true);

  // DOCX misreported by OS as application/zip must NOT show red invalid overlay during hover
  assert.equal(
    classifyHtml5DocumentHover({
      types: ['Files'],
      items: [{ kind: 'file', type: 'application/zip' }],
    }),
    'valid',
  );

  // Empty MIME (common on Windows during dragover) -> valid on hover, validated on drop
  assert.equal(
    classifyHtml5DocumentHover({
      types: ['Files'],
      items: [{ kind: 'file', type: '' }],
    }),
    'valid',
  );

  // Executables and disk images show invalid on hover
  assert.equal(
    classifyHtml5DocumentHover({
      types: ['Files'],
      items: [{ kind: 'file', type: 'application/x-msdownload' }],
    }),
    'invalid',
  );
  assert.equal(
    classifyHtml5DocumentHover({
      types: ['Files'],
      items: [{ kind: 'file', type: 'application/x-iso9660-image' }],
    }),
    'invalid',
  );
});

test('HTML5 drag enter/leave counter stays balanced across child traversal and clears on panel exit', () => {
  const aside = { id: 'aside' };
  const heading = { id: 'h2' };
  const header = { id: 'header' };
  const container = {
    contains: (node) => node === aside || node === heading,
  };

  assert.equal(getRelatedTargetPosition(container, heading), 'inside');
  assert.equal(getRelatedTargetPosition(container, header), 'outside');
  assert.equal(getRelatedTargetPosition(container, null), 'unknown');

  // Scenario 1 (Verifier CDP repro): enter aside from header -> traverse into h2 -> exit to header
  let count = 0;
  count = stepDragEnterCounter(count, getRelatedTargetPosition(container, header)); // 1
  assert.equal(count, 1);
  count = stepDragEnterCounter(count, getRelatedTargetPosition(container, aside)); // inside -> stays 1
  assert.equal(count, 1);
  count = stepDragLeaveCounter(count, getRelatedTargetPosition(container, heading)); // inside -> stays 1
  assert.equal(count, 1);
  count = stepDragLeaveCounter(count, getRelatedTargetPosition(container, header)); // outside -> 0!
  assert.equal(count, 0);

  // Scenario 2 (Browser window exit from inside child, relatedTarget === null)
  count = 0;
  count = stepDragEnterCounter(count, 'unknown'); // enter panel from OS -> 1
  count = stepDragEnterCounter(count, 'inside'); // enter child -> stays 1
  count = stepDragLeaveCounter(count, 'inside'); // leave parent into child -> stays 1
  count = stepDragLeaveCounter(count, 'unknown'); // leave child out of window -> 0!
  assert.equal(count, 0);

  // Scenario 3 (Synthetic balanced enter/leave with null relatedTarget)
  count = 0;
  count = stepDragEnterCounter(count, 'unknown'); // enter parent -> 1
  count = stepDragEnterCounter(count, 'unknown'); // enter child -> 2
  count = stepDragLeaveCounter(count, 'unknown'); // leave child -> 1 (still active, no flicker)
  assert.equal(count, 1);
  count = stepDragLeaveCounter(count, 'unknown'); // leave parent -> 0
  assert.equal(count, 0);
});
