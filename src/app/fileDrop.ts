/**
 * Pure file drag-and-drop classification, DPI-aware hit-testing, and routing helpers.
 * Kept free of React/Tauri runtime imports so it can be unit-tested directly under Node.
 */

export const AUDIO_DROP_EXTENSIONS = ['mp3', 'wav', 'wave', 'm4a', 'ogg', 'flac', 'aac'] as const;

export const DOCUMENT_DROP_EXTENSIONS = ['pdf', 'docx', 'txt', 'text', 'md'] as const;

export const BLOCKED_DROP_EXTENSIONS = [
  'exe',
  'iso',
  'zip',
  'dll',
  'bin',
  'dmg',
  'img',
  'tar',
  'gz',
  '7z',
  'rar',
  'sys',
  'bat',
  'cmd',
  'sh',
  'apk',
  'msi',
  'jar',
  'vbs',
  'ps1',
  'com',
  'app',
  'pkg',
  'dylib',
  'command',
] as const;

const AUDIO_EXT_SET = new Set<string>(AUDIO_DROP_EXTENSIONS);
const DOCUMENT_EXT_SET = new Set<string>(DOCUMENT_DROP_EXTENSIONS);
const BLOCKED_EXT_SET = new Set<string>(BLOCKED_DROP_EXTENSIONS);

/**
 * Executable and disk-image MIME types safe to flag as invalid during HTML5 hover.
 * Deliberately excludes `application/zip` because some OS/browser combinations report
 * Office OpenXML `.docx` files as `application/zip` during `dragenter`/`dragover`;
 * actual `.zip` vs `.docx` validation happens on drop via extension + magic bytes.
 */
const BLOCKED_HOVER_MIME_SUBSTRINGS = [
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-ms-installer',
  'application/x-iso9660-image',
  'application/x-executable',
  'application/x-sh',
] as const;

export type DroppedFileKind = 'audio' | 'document' | 'blocked' | 'unsupported';
export type DropPane = 'audio' | 'document';
export type PanelDragState = 'none' | 'valid' | 'invalid';

export interface DropRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PanelBounds {
  audio: DropRect | null;
  document: DropRect | null;
}

export interface PhysicalPoint {
  x: number;
  y: number;
}

export interface LogicalPoint {
  x: number;
  y: number;
}

export interface ClassifiedPath {
  path: string;
  fileName: string;
  extension: string;
  kind: DroppedFileKind;
}

export interface NativeDragVisualState {
  audio: PanelDragState;
  document: PanelDragState;
  hoveredPane: DropPane | null;
  audioCount: number;
  documentCount: number;
  invalidCount: number;
}

export interface NativeDropPlan {
  audioPath: string | null;
  documentPaths: string[];
  rejected: ClassifiedPath[];
  errorTarget: DropPane | null;
  errorMessage: string | null;
}

export interface DataTransferLike {
  types?: ArrayLike<string> | null;
  items?: ArrayLike<{ kind?: string; type?: string }> | null;
  files?: ArrayLike<unknown> | null;
}

export const EMPTY_NATIVE_DRAG_VISUAL: NativeDragVisualState = {
  audio: 'none',
  document: 'none',
  hoveredPane: null,
  audioCount: 0,
  documentCount: 0,
  invalidCount: 0,
};

/**
 * Extracts the basename of a Windows or POSIX path, stripping trailing slashes.
 */
export function extractFileName(filePathOrName: string): string {
  const trimmed = filePathOrName.replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

/**
 * Extracts the lowercase file extension without leading dot.
 * Returns empty string for folders (trailing slash), dotfiles (`.gitignore`), or extensionless names.
 */
export function extractExtension(filePathOrName: string): string {
  if (!filePathOrName || /[\\/]$/.test(filePathOrName)) {
    return '';
  }
  const fileName = extractFileName(filePathOrName);
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === fileName.length - 1) {
    return '';
  }
  return fileName.slice(lastDot + 1).toLowerCase();
}

/**
 * Classifies a filesystem path or filename into audio, document, blocked, or unsupported.
 */
export function classifyDroppedPath(filePathOrName: string): ClassifiedPath {
  const fileName = extractFileName(filePathOrName);
  const extension = extractExtension(filePathOrName);

  let kind: DroppedFileKind = 'unsupported';
  if (extension && AUDIO_EXT_SET.has(extension)) {
    kind = 'audio';
  } else if (extension && DOCUMENT_EXT_SET.has(extension)) {
    kind = 'document';
  } else if (extension && BLOCKED_EXT_SET.has(extension)) {
    kind = 'blocked';
  }

  return {
    path: filePathOrName,
    fileName,
    extension,
    kind,
  };
}

/**
 * Converts Tauri PhysicalPosition pixels into CSS logical viewport pixels.
 */
export function physicalToLogicalPoint(
  position: PhysicalPoint,
  devicePixelRatio: number,
): LogicalPoint {
  const dpr =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  return {
    x: position.x / dpr,
    y: position.y / dpr,
  };
}

export function isVisibleRect(rect: DropRect | null | undefined): rect is DropRect {
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

export function isPointInRect(point: LogicalPoint, rect: DropRect | null | undefined): boolean {
  if (!isVisibleRect(rect)) return false;
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}

/**
 * Hit-tests a Tauri PhysicalPosition against the live Question Paper and Audio/Transcript panel rects.
 * Works transparently for normal, swapped (`order`), resized, and mobile single-pane layouts.
 */
export function hitTestDropPane(
  position: PhysicalPoint | null | undefined,
  devicePixelRatio: number,
  bounds: PanelBounds,
): DropPane | null {
  if (!position) return null;
  const logical = physicalToLogicalPoint(position, devicePixelRatio);
  if (isPointInRect(logical, bounds.document)) return 'document';
  if (isPointInRect(logical, bounds.audio)) return 'audio';
  return null;
}

function resolveFallbackPane(hoveredPane: DropPane | null, bounds: PanelBounds): DropPane {
  if (hoveredPane) return hoveredPane;
  if (isVisibleRect(bounds.document)) return 'document';
  if (isVisibleRect(bounds.audio)) return 'audio';
  return 'document';
}

/**
 * Computes which pane(s) should display a valid or invalid drag overlay during a native Tauri drag.
 */
export function resolveNativeHoverState(
  paths: readonly string[],
  position: PhysicalPoint | null | undefined,
  devicePixelRatio: number,
  bounds: PanelBounds,
): NativeDragVisualState {
  const hoveredPane = hitTestDropPane(position, devicePixelRatio, bounds);
  if (!paths || paths.length === 0) {
    return {
      ...EMPTY_NATIVE_DRAG_VISUAL,
      hoveredPane,
    };
  }

  let audioCount = 0;
  let documentCount = 0;
  let invalidCount = 0;

  for (const rawPath of paths) {
    const classified = classifyDroppedPath(rawPath);
    if (classified.kind === 'audio') {
      audioCount += 1;
    } else if (classified.kind === 'document') {
      documentCount += 1;
    } else {
      invalidCount += 1;
    }
  }

  if (audioCount > 0 || documentCount > 0) {
    return {
      audio: audioCount > 0 ? 'valid' : 'none',
      document: documentCount > 0 ? 'valid' : 'none',
      hoveredPane,
      audioCount,
      documentCount,
      invalidCount,
    };
  }

  const invalidTarget = resolveFallbackPane(hoveredPane, bounds);
  return {
    audio: invalidTarget === 'audio' ? 'invalid' : 'none',
    document: invalidTarget === 'document' ? 'invalid' : 'none',
    hoveredPane,
    audioCount: 0,
    documentCount: 0,
    invalidCount,
  };
}

function formatRejectedDropMessage(
  rejected: readonly ClassifiedPath[],
  hadValidFiles: boolean,
): string {
  const displayNames = rejected
    .slice(0, 3)
    .map((item) => item.fileName || item.path)
    .join(', ');
  const suffix = rejected.length > 3 ? ` (+${rejected.length - 3} more)` : '';

  if (hadValidFiles) {
    return `Skipped unsupported item(s): ${displayNames}${suffix}. Supported: MP3, WAV, M4A, OGG, FLAC, AAC, PDF, DOCX, TXT, MD.`;
  }

  const blockedItem = rejected.find((item) => item.kind === 'blocked');
  if (blockedItem) {
    return `Blocked file type '.${blockedItem.extension}' (${blockedItem.fileName}). Executables, archives, and disk images are not allowed. Drop an audio file (MP3, WAV, M4A, OGG, FLAC, AAC) or question document (PDF, DOCX, TXT, MD).`;
  }

  const allExtensionless = rejected.every((item) => item.extension === '');
  if (allExtensionless) {
    return `Folders or unsupported items (${displayNames}${suffix}) cannot be imported. Drop an audio file (MP3, WAV, M4A, OGG, FLAC, AAC) or question document (PDF, DOCX, TXT, MD).`;
  }

  const firstUnsupported = rejected[0];
  return `Unsupported format '.${firstUnsupported.extension}' (${displayNames}${suffix}). Drop an audio file (MP3, WAV, M4A, OGG, FLAC, AAC) or question document (PDF, DOCX, TXT, MD).`;
}

/**
 * Builds the deterministic execution plan when native OS files are dropped on the Tauri webview.
 * Supports single files, multi-document drops, mixed audio+document drops, and explicit error feedback.
 */
export function buildNativeDropPlan(
  paths: readonly string[],
  position: PhysicalPoint | null | undefined,
  devicePixelRatio: number,
  bounds: PanelBounds,
): NativeDropPlan {
  const hoveredPane = hitTestDropPane(position, devicePixelRatio, bounds);
  if (!paths || paths.length === 0) {
    return {
      audioPath: null,
      documentPaths: [],
      rejected: [],
      errorTarget: null,
      errorMessage: null,
    };
  }

  const audioPaths: string[] = [];
  const documentPaths: string[] = [];
  const rejected: ClassifiedPath[] = [];

  for (const rawPath of paths) {
    const classified = classifyDroppedPath(rawPath);
    if (classified.kind === 'audio') {
      audioPaths.push(classified.path);
    } else if (classified.kind === 'document') {
      documentPaths.push(classified.path);
    } else {
      rejected.push(classified);
    }
  }

  const audioPath = audioPaths[0] ?? null;
  const hadValidFiles = Boolean(audioPath || documentPaths.length > 0);

  if (rejected.length === 0) {
    return {
      audioPath,
      documentPaths,
      rejected: [],
      errorTarget: null,
      errorMessage: null,
    };
  }

  const errorTarget = resolveFallbackPane(hoveredPane, bounds);
  return {
    audioPath,
    documentPaths,
    rejected,
    errorTarget,
    errorMessage: formatRejectedDropMessage(rejected, hadValidFiles),
  };
}

/**
 * Returns true only when an HTML5 DataTransfer actually carries OS/browser files,
 * ignoring internal plain-text/HTML selections dragged across panels.
 */
export function hasFileTransfer(dataTransfer: DataTransferLike | null | undefined): boolean {
  if (!dataTransfer) return false;

  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === 'Files') {
        return true;
      }
    }
  }

  if (dataTransfer.items) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      if (dataTransfer.items[i]?.kind === 'file') {
        return true;
      }
    }
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return true;
  }

  return false;
}

/**
 * Classifies HTML5 hover state on the QuestionPanel without triggering false-invalid
 * on `.docx` files that some systems tag with `application/zip`.
 */
export function classifyHtml5DocumentHover(
  dataTransfer: DataTransferLike | null | undefined,
): PanelDragState {
  if (!hasFileTransfer(dataTransfer)) {
    return 'none';
  }

  if (dataTransfer?.items) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item?.kind === 'file' && item.type) {
        const mime = item.type.toLowerCase();
        if (BLOCKED_HOVER_MIME_SUBSTRINGS.some((blocked) => mime.includes(blocked))) {
          return 'invalid';
        }
      }
    }
  }

  return 'valid';
}

export type RelatedTargetPosition = 'inside' | 'outside' | 'unknown';

/**
 * Classifies whether a DragEvent's `relatedTarget` lies inside or outside `currentTarget`.
 */
export function getRelatedTargetPosition(
  currentTarget: { contains: (node: Node | null) => boolean },
  relatedTarget: EventTarget | null | undefined,
): RelatedTargetPosition {
  if (!relatedTarget) {
    return 'unknown';
  }
  if (typeof Node !== 'undefined' && !(relatedTarget instanceof Node)) {
    return 'unknown';
  }
  return currentTarget.contains(relatedTarget as Node) ? 'inside' : 'outside';
}

/**
 * Updates a drag-enter/leave counter symmetrically on `dragenter`:
 * - Moving between descendants inside the drop container does not leak +1.
 * - Entering from outside or unknown (`null`) increments the counter.
 */
export function stepDragEnterCounter(
  currentCount: number,
  relatedPosition: RelatedTargetPosition,
): number {
  if (relatedPosition === 'inside') {
    return Math.max(1, currentCount);
  }
  return Math.max(0, currentCount) + 1;
}

/**
 * Updates a drag-enter/leave counter symmetrically on `dragleave`:
 * - Moving into a descendant inside the drop container keeps the counter intact (no flicker).
 * - Moving to a node strictly outside the drop container resets cleanly to 0 (no stuck overlay).
 * - Unknown (`null`, e.g. leaving the viewport or synthetic DragEvent) decrements by 1.
 */
export function stepDragLeaveCounter(
  currentCount: number,
  relatedPosition: RelatedTargetPosition,
): number {
  if (relatedPosition === 'inside') {
    return Math.max(0, currentCount);
  }
  if (relatedPosition === 'outside') {
    return 0;
  }
  return Math.max(0, currentCount - 1);
}
