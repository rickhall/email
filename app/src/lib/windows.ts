import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { emit as tauriEmit, listen as tauriListen } from '@tauri-apps/api/event';
import { api, isTauri, type FileInfo } from '../api';
import { t } from '../locales';
import { isOwnDrag } from './ownDrag';
import { platform } from './platform';

// Windows: the main window, and one compose window per draft ("compose-<draft id>"). In the
// browser preview a compose window is a popup page (?compose=<id>), and windows talk over a
// BroadcastChannel instead of Tauri events.

/** This page's window label: "main", "compose-<draft id>" or "settings". */
export const windowLabel: string = isTauri
  ? getCurrentWindow().label
  : (() => {
      const q = new URLSearchParams(location.search);
      const id = q.get('compose');
      return id ? `compose-${id}` : q.has('settings') ? 'settings' : q.has('print') ? 'print-0' : q.has('file') ? `file-${q.get('file')}` : 'main';
    })();

/** The draft this window edits (compose windows only). */
export const composeDraftId: number | null = windowLabel.startsWith('compose-') ? Number(windowLabel.slice(8)) : null;
export const isComposeWindow = composeDraftId != null;

export const isSettingsWindow = windowLabel === 'settings';

/** What a print window prints (components/PrintWindow.tsx): messages, or a whole conversation
 *  (`name`: the user's own, for a chat that has one). */
export type PrintTarget = { ids: number[] } | { threadId: number; folderId: number; name?: string | null };
export const isPrintWindow = windowLabel.startsWith('print-');

/** A message opened from a file (components/FileWindow.tsx), in a window of its own. */
export const isFileWindow = windowLabel.startsWith('file-');
/** Its id, as any message's (the core's `file_message.rs`). */
export const fileMessageId: number = (window as unknown as { __FILE?: number }).__FILE ?? Number(new URLSearchParams(location.search).get('file'));

/** This print window's target. */
export function printTarget(): PrintTarget | null {
  const given = (window as unknown as { __PRINT?: PrintTarget }).__PRINT;
  if (given) return given;
  try {
    return JSON.parse(new URLSearchParams(location.search).get('print') ?? 'null') as PrintTarget | null;
  } catch {
    return null;
  }
}

/** Print it: its window opens, then the system's print dialog. */
export async function openPrint(target: PrintTarget): Promise<void> {
  if (isTauri) return api.openPrint(target);
  // (The preview's own switches too: it's the same made-up mail there.)
  const q = new URLSearchParams(location.search);
  q.set('print', JSON.stringify(target));
  window.open(`${location.pathname}?${q}`, '_blank', 'width=820,height=860');
}

// Linux and Windows: Ctrl+Q quits, from any of the app's windows, a dialog open or not (macOS:
// the app menu's ⌘Q). There's no menu bar there; View options has Quit too. Ctrl+M minimizes
// the window it's pressed in (macOS: Window › Minimize, ⌘M), as the menu bar would.
if (platform !== 'macos') {
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    if (e.code === 'KeyQ') {
      e.preventDefault();
      void api.quitApp();
    } else if (e.code === 'KeyM') {
      e.preventDefault();
      void api.minimizeWindow();
    }
  });
}

/** Where Settings opens: a section (null: where it was; `services`: the account's Services tab) and the account whose page is shown. */
export interface SettingsAt {
  at: string | null;
  accountId: number | null;
}

/** Open Settings in its window, at `to` (or bring it forward and show `to` there). */
export async function openSettingsWindow(to: SettingsAt): Promise<void> {
  if (isTauri) {
    const made = await api.openSettings(to.at, to.accountId);
    if (!made) broadcast('settings-show', to);
    return;
  }
  const q = new URLSearchParams({ settings: '' });
  if (to.at) q.set('at', to.at);
  if (to.accountId != null) q.set('account', String(to.accountId));
  const w = window.open(`${location.pathname}?${q}`, 'settings', 'width=980,height=680');
  w?.focus();
}

/** The outline index.html shows while the app loads (a compose window's, Settings'): gone
 *  (the window is drawn). */
export function endBoot(): void {
  document.getElementById('boot')?.remove();
  document.documentElement.classList.remove('booting-compose', 'booting-settings');
}

/** The preview's compose popups, by draft. */
const popups = new Map<number, Window | null>();

/** Open draft `id` in its compose window (or bring that window forward). */
export async function openComposeWindow(id: number): Promise<void> {
  if (isTauri) return api.openCompose(id);
  const open = popups.get(id);
  if (open && !open.closed) return open.focus();
  popups.set(id, window.open(`${location.pathname}?compose=${id}`, `compose-${id}`, 'width=760,height=720'));
}

/** Bring this window forward (the main window, asked by Settings' to add an account). */
export function focusThisWindow(): void {
  if (isTauri) void getCurrentWindow().setFocus().catch(() => {});
  else window.focus();
}

/** Close this window as its close button does (its close-request handler decides: Settings'
 *  is hidden). */
export function requestCloseThisWindow(): void {
  if (isTauri) void getCurrentWindow().close().catch(() => {});
  else window.close();
}

export async function closeThisWindow(): Promise<void> {
  // destroy: skips our own close-request handler (the decision has been made).
  if (isTauri) return getCurrentWindow().destroy();
  window.close();
}

export function setWindowTitle(title: string): void {
  if (isTauri) void getCurrentWindow().setTitle(title);
  else document.title = title;
}

/** The window's close button / ⌘W: `ask` decides (true = close now). */
export function onCloseRequested(ask: () => Promise<boolean>): void {
  if (!isTauri) return;
  void getCurrentWindow().onCloseRequested(async (e) => {
    e.preventDefault();
    if (await ask()) await getCurrentWindow().destroy();
  });
}

// ------------------------------------------------------------- between windows

/** Window-to-window events (not from the core). */
export interface WindowEvents {
  /** a compose window queued a message: the main window shows "Sending… Undo" */
  /** `later`: to be sent at a time the user chose (#26), not after the undo window */
  'compose-sent': { id: number; sendAt: number; later?: boolean; messageId?: number | null };
  /** a list the core keeps changed (lib/settings.ts): windows showing it fetch it again */
  changed: { what: import('./settings').Shared };
  /** a choice the core keeps changed (lib/settings.ts `coreSetting`): windows ask it again */
  'setting-changed': { name: string };
  /** Settings' window, already open: show this */
  'settings-show': SettingsAt;
  /** options taken from another computer (lib/settingsSync.ts): in use in the other windows too */
  'settings-taken': { keys: string[] };
  /** keeping them in step was set otherwise (the main window takes a turn), or took a turn */
  'settings-sync-set': Record<string, never>;
  'settings-synced': Record<string, never>;
  /** Settings' window asks the main window to show what waits (lib/settingsSync.ts) */
  'settings-review': Record<string, never>;
  /** the language taken from another computer is to be used now */
  'language-now': Record<string, never>;
  /** Settings' window asks the main window to add an account (over the mail) */
  'add-account': Record<string, never>;
}

const channel = !isTauri && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('email-windows') : null;

/** Tell the other windows (not this one: Tauri delivers an event to its sender too). */
export function broadcast<K extends keyof WindowEvents>(event: K, payload: WindowEvents[K]): void {
  if (isTauri) void tauriEmit(event, { from: windowLabel, payload });
  else channel?.postMessage({ event, payload });
}

export function onBroadcast<K extends keyof WindowEvents>(event: K, cb: (p: WindowEvents[K]) => void): void {
  if (isTauri) {
    void tauriListen<{ from: string; payload: WindowEvents[K] }>(event, (e) => {
      if (e.payload.from !== windowLabel) cb(e.payload.payload);
    });
    return;
  }
  channel?.addEventListener('message', (m: MessageEvent<{ event: string; payload: WindowEvents[K] }>) => {
    if (m.data?.event === event) cb(m.data.payload);
  });
}

// ------------------------------------------------------------- files to attach

/** The system file picker (several files). */
export async function pickFiles(): Promise<FileInfo[]> {
  if (!isTauri) return [];
  const chosen = await openDialog({ multiple: true, directory: false, title: t('frame.attachFiles') });
  const paths = chosen == null ? [] : Array.isArray(chosen) ? chosen : [chosen];
  return paths.length ? api.fileInfo(paths) : [];
}

/** A folder chosen in the system's picker (null: none). The browser preview has no picker: a
 *  stand-in path. */
export async function pickFolder(title: string): Promise<string | null> {
  if (!isTauri) return '/home/john/Documents';
  const chosen = await openDialog({ directory: true, multiple: false, title });
  return typeof chosen === 'string' ? chosen : null;
}

/** Files dragged over / dropped on this window. `over`: show the drop target. */
export function onFileDrop(over: (on: boolean) => void, drop: (files: FileInfo[]) => void): void {
  if (isTauri) {
    void getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === 'enter' || e.payload.type === 'over') over(true);
      else if (e.payload.type === 'leave') over(false);
      else if (e.payload.type === 'drop') {
        over(false);
        if (e.payload.paths.length) void api.fileInfo(e.payload.paths).then(drop);
      }
    });
    return;
  }
  // Preview: browsers don't expose paths; stand-ins with the files' names and sizes.
  let depth = 0;
  document.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    depth++;
    over(true);
  });
  document.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) over(false);
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    over(false);
    const files = [...(e.dataTransfer?.files ?? [])].map((f) => ({ path: f.name, name: f.name, size: f.size }));
    if (files.length) drop(files);
  });
}

/** Files dropped on element `el` (this window's own drops, over it): `over` shows the drop
 *  target. An attachment dragged out of a message in it only counts over `write`, where one
 *  writes: let go on the way out, or by a click that slipped, it isn't added to anything.
 *  Returns what stops listening, for a part of the window that comes and goes. */
export function onFileDropOn(el: HTMLElement, write: string, over: (on: boolean) => void, drop: (files: FileInfo[]) => void): () => void {
  if (isTauri) {
    // The window's drop events, at a point: those over the element.
    let own = false;
    const inside = (p: { x: number; y: number }) => {
      const r = (own ? (el.querySelector(write) ?? el) : el).getBoundingClientRect();
      const x = p.x / devicePixelRatio;
      const y = p.y / devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    let stopped = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        const p = e.payload;
        // (Moving over it, the paths aren't said again.)
        if (p.type === 'enter' || p.type === 'drop') own = isOwnDrag(p.paths);
        if (p.type === 'leave') over(false);
        else if (p.type === 'enter' || p.type === 'over') over(inside(p.position));
        else if (p.type === 'drop') {
          over(false);
          if (inside(p.position) && p.paths.length) void api.fileInfo(p.paths).then(drop);
        }
      })
      .then((un) => (stopped ? un() : (unlisten = un)));
    return () => {
      stopped = true;
      unlisten?.();
    };
  }
  // Preview: browsers don't expose paths; stand-ins with the files' names and sizes.
  let depth = 0;
  const enter = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    depth++;
    over(true);
  };
  const leave = () => {
    depth = Math.max(0, depth - 1);
    if (!depth) over(false);
  };
  const dragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  };
  const dropped = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth = 0;
    over(false);
    const files = [...e.dataTransfer.files].map((f) => ({ path: f.name, name: f.name, size: f.size }));
    if (files.length) drop(files);
  };
  el.addEventListener('dragenter', enter);
  el.addEventListener('dragleave', leave);
  el.addEventListener('dragover', dragOver);
  el.addEventListener('drop', dropped);
  return () => {
    el.removeEventListener('dragenter', enter);
    el.removeEventListener('dragleave', leave);
    el.removeEventListener('dragover', dragOver);
    el.removeEventListener('drop', dropped);
  };
}

/** The clipboard's text (for pasting it as plain text), or null when it holds none. Read by the
 *  app itself: no webview pastes as plain text on the same key everywhere. */
export async function clipboardText(): Promise<string | null> {
  try {
    return isTauri ? await readText() : await navigator.clipboard.readText();
  } catch {
    return null;
  }
}
