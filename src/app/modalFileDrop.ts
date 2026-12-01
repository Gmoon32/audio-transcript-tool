/**
 * Handler registry for native Tauri drag-and-drop events while a modal dialog is open.
 *
 * When Tauri's `dragDropEnabled: true` intercepts OS file drags at the webview level,
 * HTML5 drop handlers inside modals do not fire. Modals register a handler here so
 * `App.tsx`'s native `onDragDropEvent` routes hover state and dropped paths directly
 * to the active modal instead of importing files into the workspace behind it.
 */

export interface ModalFileDropHandler {
  onDragEnter?: (paths: readonly string[]) => void;
  onDragOver?: (paths: readonly string[]) => void;
  onDragLeave?: () => void;
  onDrop: (paths: readonly string[]) => void | Promise<void>;
}

interface RegisteredEntry {
  id: number;
  handler: ModalFileDropHandler;
}

const handlerStack: RegisteredEntry[] = [];
let nextHandlerId = 1;

function getActiveHandler(): ModalFileDropHandler | null {
  if (handlerStack.length === 0) return null;
  return handlerStack[handlerStack.length - 1].handler;
}

/**
 * Registers a modal file-drop handler on top of the active modal stack.
 * Returns an idempotent unregister function that removes only this registration.
 */
export function registerModalFileDropHandler(handler: ModalFileDropHandler): () => void {
  const id = nextHandlerId++;
  handlerStack.push({ id, handler });

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = handlerStack.findIndex((entry) => entry.id === id);
    if (index >= 0) {
      handlerStack.splice(index, 1);
    }
  };
}

/**
 * Returns true when at least one modal dialog has claimed native file-drop routing.
 */
export function hasActiveModalFileDropHandler(): boolean {
  return handlerStack.length > 0;
}

/**
 * Routes a native `enter` event to the active modal handler if one is registered.
 */
export function dispatchModalDragEnter(paths: readonly string[]): boolean {
  const active = getActiveHandler();
  if (!active) return false;
  active.onDragEnter?.(paths);
  return true;
}

/**
 * Routes a native `over` event to the active modal handler if one is registered.
 */
export function dispatchModalDragOver(paths: readonly string[]): boolean {
  const active = getActiveHandler();
  if (!active) return false;
  active.onDragOver?.(paths);
  return true;
}

/**
 * Routes a native `leave` event to the active modal handler if one is registered.
 */
export function dispatchModalDragLeave(): boolean {
  const active = getActiveHandler();
  if (!active) return false;
  active.onDragLeave?.();
  return true;
}

/**
 * Routes a native `drop` event to the active modal handler if one is registered.
 */
export function dispatchModalDrop(paths: readonly string[]): boolean {
  const active = getActiveHandler();
  if (!active) return false;
  void Promise.resolve(active.onDrop(paths)).catch((err) => {
    console.warn('[modalFileDrop] Modal drop handler rejected:', err);
  });
  return true;
}
