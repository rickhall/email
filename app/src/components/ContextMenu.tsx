import { createEffect, createRoot, createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { api, errorMessage, type Account, type Folder } from '../api';
import { accountName, accounts, foldersByAccount, refreshFolders, selectedFolderId, selectFolder } from '../state';
import { confirmDialog, promptDialog } from './Actions';
import { revealFolder } from './Sidebar';
import { favKey, favoriteIndex, favorites, isFavorite, moveFavorite, removeSavedSearch, renameSavedSearch, savedSearchNamed, searchKey, toggleFavorite, type SavedSearch } from '../lib/favorites';
import { hideToast, showToast } from './Toast';
import { UNDO_WINDOW_MS } from '../lib/actions';
import { CheckIcon } from './Icons';
import { t } from '../locales';

// A right-click menu: the webview's own (Reload, Inspect…) is replaced by the app's, at the
// pointer. One at a time; any click elsewhere, Escape, scrolling or leaving the window closes it.

export interface MenuItem {
  label: string;
  disabled?: boolean;
  /** A line above it, starting a new group. */
  separatorBefore?: boolean;
  /** A choice: ticked when true (the items of a menu with any set leave room for the tick). */
  checked?: boolean;
  /** Its key, shown at the right (`menuKey`). */
  key?: string;
  run: () => void;
}

const [menu, setMenu] = createSignal<{ x: number; y: number; items: MenuItem[] } | null>(null);

/** What the open menu is about (a name in a header): marked `.menu-target` while it's open. */
let target: Element | null = null;
createRoot(() =>
  createEffect(() => {
    if (menu()) return;
    target?.classList.remove('menu-target');
    target = null;
  }),
);

export function openContextMenu(e: MouseEvent, items: MenuItem[], about?: Element | null): void {
  e.preventDefault();
  e.stopPropagation();
  target?.classList.remove('menu-target');
  target = about ?? null;
  target?.classList.add('menu-target');
  setMenu({ x: e.clientX, y: e.clientY, items });
}

/** A menu is open. */
export const contextMenuOpen = () => menu() != null;

export function closeContextMenu(): void {
  setMenu(null);
}

/** Mark everything in a folder read (its menu, or the key), saying how many. */
export function markFolderRead(f: Folder): void {
  void api.markFolderRead(f.id).then(
    (n) => showToast({ kind: 'ok', text: n === 0 ? t('folderMenu.nothingUnread') : t('folderMenu.markedRead', { count: n }), ms: 3000 }),
    (err) => showToast({ kind: 'error', text: errorMessage(err) }),
  );
}

/** Trash or Spam: everything in it deleted for good, after asking. Like any delete for good,
 *  it waits a few seconds before going to the server, so the toast offers Undo meanwhile. */
export async function emptyFolder(f: Folder): Promise<void> {
  const n = Math.max(f.total, f.syncedCount);
  const what = f.role === 'junk' ? t('folderMenu.spam') : t('folderMenu.trash');
  const ok = await confirmDialog(t('folderMenu.emptyConfirm', { count: n, folder: what }), t('folderMenu.emptyButton', { folder: what }));
  if (!ok) return;
  const started = Date.now();
  let r;
  try {
    r = await api.emptyFolder(f.id);
  } catch (err) {
    showToast({ kind: 'error', text: errorMessage(err) });
    return;
  }
  if (r.count === 0) {
    showToast({ kind: 'ok', text: t('folderMenu.alreadyEmpty', { folder: what }), ms: 3000 });
    return;
  }
  const opId = r.opId;
  // Undo offered only while it can still work (less a moment for the click to get there).
  const undoLeft = opId != null && r.undoable ? started + UNDO_WINDOW_MS - 300 - Date.now() : 0;
  const toast = showToast({
    kind: 'ok',
    text: t('folderMenu.emptied', { count: r.count, folder: what }),
    ms: undoLeft >= 1000 ? undoLeft : 5000,
    action:
      undoLeft >= 1000
        ? {
            label: t('common.undo'),
            run: () => {
              hideToast(toast);
              void api.undoAction(opId!).catch((err) => showToast({ kind: 'error', text: errorMessage(err) }));
            },
          }
        : undefined,
  });
}

/** Gmail's own folders ("[Gmail]/Sent Mail" and such). */
const gmailSystem = (f: Folder) => f.path[0] === '[Gmail]' || f.path[0] === '[Google Mail]';
const isInbox = (f: Folder) => f.role === 'inbox' || (f.path.length === 1 && f.path[0]?.toUpperCase() === 'INBOX');
const providerOf = (f: Folder) => (accounts() ?? []).find((a) => a.id === f.accountId)?.provider;
/** Not Inbox, Sent, Trash and the like, nor Gmail's own (as the core has it: folder_rules). */
export const deletableFolder = (f: Folder) => !f.role && !isInbox(f) && !gmailSystem(f);
/** Gmail takes a label under a label of the user's only; other servers under any folder. */
const takesSubfolder = (f: Folder) => (providerOf(f) === 'gmail' ? deletableFolder(f) : true);
/** `f` and the folders under it. */
const withSubfolders = (f: Folder) =>
  (foldersByAccount[f.accountId] ?? []).filter((g) => g.path.length >= f.path.length && f.path.every((p, i) => g.path[i] === p));

/** Ask for a name and make the folder: under `parent`, or at the top of the account. It shows,
 *  its parents unfolded, but doesn't open: a folder is usually made to move mail into, from the
 *  one on screen. */
export function newFolder(accountId: number, parent: Folder | null): void {
  const account = (accounts() ?? []).find((a) => a.id === accountId);
  promptDialog({
    title: parent ? t('folderMenu.newSubfolderTitle') : t('folderMenu.newFolderTitle'),
    text: parent ? t('folderMenu.inFolder', { name: parent.displayName }) : t('folderMenu.inAccount', { name: account ? accountName(account) : t('folderMenu.thisAccount') }),
    label: t('folderMenu.name'),
    ok: t('folderMenu.create'),
    submit: async (name) => {
      try {
        const id = await api.createFolder(accountId, parent?.id ?? null, name.trim());
        const list = await refreshFolders(accountId);
        const made = list.find((f) => f.id === id);
        if (made) revealFolder(made);
        return null;
      } catch (err) {
        return errorMessage(err);
      }
    },
  });
}

/** Ask for a new name and rename the folder where it is (its subfolders move along). It keeps
 *  its id, so it stays open if it was; favourites follow it. */
export function renameFolder(f: Folder): void {
  const moved = withSubfolders(f).map((g) => ({ id: g.id, fav: isFavorite(g), was: { ...g, path: [...g.path] } }));
  promptDialog({
    title: t('folderMenu.renameFolderTitle'),
    label: t('folderMenu.name'),
    ok: t('folderMenu.renameButton'),
    value: f.displayName,
    submit: async (name) => {
      try {
        await api.renameFolder(f.id, name.trim());
        const list = await refreshFolders(f.accountId);
        for (const m of moved) {
          const now = list.find((g) => g.id === m.id);
          if (!m.fav || !now) continue;
          if (isFavorite(m.was)) toggleFavorite(m.was);
          if (!isFavorite(now)) toggleFavorite(now);
        }
        const now = list.find((g) => g.id === f.id);
        if (now) revealFolder(now);
        return null;
      } catch (err) {
        return errorMessage(err);
      }
    },
  });
}

/** Where deleting `f` puts it (as the core's `folder_rules::trash_for`): the account's Trash,
 *  outside Gmail, unless it's in Trash already. Undefined: deleted for good. */
function trashFor(f: Folder): Folder | undefined {
  if (providerOf(f) === 'gmail') return undefined;
  const trash = (foldersByAccount[f.accountId] ?? []).find((t) => t.role === 'trash' && t.selectable);
  if (!trash) return undefined;
  const inside = f.path.length > trash.path.length && trash.path.every((p, i) => f.path[i] === p);
  return inside ? undefined : trash;
}

/** Away from a folder about to go (the folder on screen is the one the app watches there). */
function leave(doomed: Folder[], accountId: number): void {
  if (!doomed.some((g) => g.id === selectedFolderId())) return;
  const inbox = (foldersByAccount[accountId] ?? []).find((g) => g.role === 'inbox' && g.selectable);
  if (inbox) selectFolder(inbox.id);
}

/** Delete a folder and its subfolders. Outside Gmail it goes into Trash, with its mail, as in
 *  Thunderbird and Outlook: nothing is lost, so nothing is asked, and Undo puts it back. On
 *  Gmail (the label goes, the mail stays in All Mail), from Trash, or without one, it's deleted
 *  for good: asked first when it has mail or subfolders, and the server's count decides (with
 *  more than the app knew of, it asks again with that). */
export async function deleteFolder(f: Folder): Promise<void> {
  const doomed = withSubfolders(f);
  const subs = doomed.length - 1;
  const gmail = providerOf(f) === 'gmail';
  // It's done on the server, which can take a moment (actions queued on it go first): say so.
  const busy = (text: string) => showToast({ kind: 'ok', text, ms: 600_000 });
  if (trashFor(f)) {
    const name = f.path[f.path.length - 1] ?? f.displayName;
    const parentPath = f.path.slice(0, -1);
    const parent = parentPath.length ? (foldersByAccount[f.accountId] ?? []).find((g) => g.path.join('\u0001') === parentPath.join('\u0001')) : undefined;
    leave(doomed, f.accountId);
    const shown = busy(t('folderMenu.movingToTrash', { name: f.displayName }));
    let r;
    try {
      r = await api.deleteFolder(f.id, 0);
    } catch (err) {
      showToast({ kind: 'error', text: errorMessage(err) });
      return;
    }
    hideToast(shown);
    void refreshFolders(f.accountId);
    if (!r.kept) {
      // Trash takes no folders there: only the mail went, the folders are gone.
      for (const g of doomed) if (isFavorite(g)) toggleFavorite(g);
      showToast({ kind: 'ok', text: t('folderMenu.mailMovedToTrash', { name: f.displayName }), ms: 5000 });
      return;
    }
    showToast({
      kind: 'ok',
      text: t('folderMenu.movedToTrash', { name: f.displayName }),
      ms: 8000,
      action: {
        label: t('common.undo'),
        run: () =>
          void api.moveFolder(f.id, parent?.id ?? null, name).then(
            () => void refreshFolders(f.accountId),
            (err) => showToast({ kind: 'error', text: errorMessage(err) }),
          ),
      },
    });
    return;
  }
  const inTrash = !gmail && (foldersByAccount[f.accountId] ?? []).some((t) => t.role === 'trash');
  let known = doomed.reduce((n, g) => n + Math.max(g.total, g.syncedCount), 0);
  for (;;) {
    if (known > 0 || subs > 0) {
      const name = f.displayName;
      const what =
        subs > 0
          ? t(inTrash ? 'folderMenu.deleteWithSubfoldersForGood' : 'folderMenu.deleteWithSubfolders', { name, count: subs })
          : t(inTrash ? 'folderMenu.deleteConfirmForGood' : 'folderMenu.deleteConfirm', { name });
      const mail =
        known === 0
          ? ''
          : gmail
            ? t('folderMenu.mailLosesLabel', { count: known })
            : t(inTrash ? 'folderMenu.mailDeleted' : 'folderMenu.mailDeletedNoTrash', { count: known });
      if (!(await confirmDialog(mail ? `${what} ${mail}` : what, t('folderMenu.delete')))) return;
    }
    leave(doomed, f.accountId);
    let r;
    const shown = busy(t('folderMenu.deleting', { name: f.displayName }));
    try {
      r = await api.deleteFolder(f.id, known);
    } catch (err) {
      showToast({ kind: 'error', text: errorMessage(err) });
      return;
    }
    hideToast(shown);
    if (r.deleted) {
      for (const g of doomed) if (isFavorite(g)) toggleFavorite(g);
      showToast({ kind: 'ok', text: t('folderMenu.deleted', { name: f.displayName }), ms: 3000 });
      void refreshFolders(f.accountId);
      return;
    }
    known = r.messages;
  }
}

/** Move up / down among the favorites (folders and saved searches), when there's more than one. */
function favoriteMoves(key: string | null): MenuItem[] {
  if (favorites().length < 2) return [];
  const i = favoriteIndex(key);
  return [
    { label: t('folderMenu.moveUp'), disabled: i <= 0, run: () => moveFavorite(key, i - 1) },
    { label: t('folderMenu.moveDown'), disabled: i >= favorites().length - 1, run: () => moveFavorite(key, i + 1) },
  ];
}

/** A saved search's menu (Favorites, in the sidebar and the rail). */
export function savedSearchMenu(e: MouseEvent, s: SavedSearch, about?: Element | null): void {
  openContextMenu(
    e,
    [
      {
        label: t('folderMenu.rename'),
        run: () =>
          promptDialog({
            title: t('folderMenu.renameSearchTitle'),
            label: t('folderMenu.name'),
            ok: t('folderMenu.renameButton'),
            value: s.name,
            submit: async (name) => {
              if (!name.trim()) return t('saveSearch.needsName');
              if (savedSearchNamed(name, s.id)) return t('folderMenu.searchNameTaken', { name: name.trim() });
              renameSavedSearch(s.id, name);
              return null;
            },
          }),
      },
      ...favoriteMoves(searchKey(s)),
      { label: t('folderMenu.removeFavorite'), separatorBefore: true, run: () => removeSavedSearch(s.id) },
    ],
    about,
  );
}

/** A folder's menu (sidebar, rail). Containers that can't be opened only have the folder
 *  items. */
export function folderMenu(e: MouseEvent, f: Folder): void {
  const items: MenuItem[] = [];
  if (f.selectable) {
    items.push(
      {
        label: isFavorite(f) ? t('folderMenu.removeFavorite') : t('folderMenu.addFavorite'),
        run: () => toggleFavorite(f),
      },
      ...(isFavorite(f) ? favoriteMoves(favKey(f)) : []),
      {
        label: t('folderMenu.markAllRead'),
        disabled: f.unread === 0,
        run: () => markFolderRead(f),
      },
    );
    if (f.role === 'trash' || f.role === 'junk') {
      items.push({
        label: f.role === 'junk' ? t('folderMenu.emptySpam') : t('folderMenu.emptyTrash'),
        disabled: Math.max(f.total, f.syncedCount) === 0,
        run: () => void emptyFolder(f),
      });
    }
  }
  if (takesSubfolder(f)) items.push({ label: t('folderMenu.newSubfolder'), separatorBefore: items.length > 0, run: () => newFolder(f.accountId, f) });
  if (deletableFolder(f)) {
    items.push(
      { label: t('folderMenu.renameFolder'), separatorBefore: !takesSubfolder(f) && items.length > 0, run: () => renameFolder(f) },
      { label: t('folderMenu.deleteFolder'), run: () => void deleteFolder(f) },
    );
  }
  if (items.length) openContextMenu(e, items);
}

/** An account's menu (its header in the sidebar). */
export function accountMenu(e: MouseEvent, a: Account): void {
  openContextMenu(e, [{ label: t('folderMenu.newFolder'), run: () => newFolder(a.id, null) }], e.currentTarget as Element);
}

export function ContextMenuHost() {
  let el: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal({ left: 0, top: 0 });
  createEffect(() => {
    const m = menu();
    if (!m) return;
    // Inside the window: flip left / up when it would run off the edge.
    queueMicrotask(() => {
      // Its whole size: not as drawn, which is smaller while it opens (scaled up from its corner).
      const w = el?.offsetWidth ?? 200;
      const h = el?.offsetHeight ?? 40;
      setPos({
        left: m.x + w > window.innerWidth - 4 ? Math.max(4, m.x - w) : m.x,
        top: m.y + h > window.innerHeight - 4 ? Math.max(4, m.y - h) : m.y,
      });
      // The menu, not its first entry: nothing is lit until the pointer or an arrow key says.
      el?.focus();
    });
    setPos({ left: m.x, top: m.y });
    const onDown = (e: MouseEvent) => {
      if (!el?.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const items = [...(el?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        items[at < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      }
    };
    const close = () => setMenu(null);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', close, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', close, true);
    });
  });
  return (
    <Show when={menu()}>
      {(m) => (
        <Portal>
          <div
            ref={el}
            class="view-menu ctx-menu"
            role="menu"
            tabindex="-1"
            style={{ left: `${pos().left}px`, top: `${pos().top}px` }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <For each={m().items}>
              {(it) => (
                <>
                  <Show when={it.separatorBefore}>
                    <div class="vm-sep" role="separator" />
                  </Show>
                  <button
                    role={it.checked != null ? 'menuitemradio' : 'menuitem'}
                    aria-checked={it.checked != null ? it.checked : undefined}
                    class="vm-item"
                    classList={{ disabled: !!it.disabled }}
                    disabled={it.disabled}
                    onClick={() => {
                      setMenu(null);
                      it.run();
                    }}
                  >
                    <Show when={m().items.some((x) => x.checked != null)}>
                      <span class="vm-check" aria-hidden="true">
                        <Show when={it.checked}>
                          <CheckIcon size={12} />
                        </Show>
                      </span>
                    </Show>
                    <span class="vm-label">{it.label}</span>
                    <Show when={it.key}>
                      <kbd>{it.key}</kbd>
                    </Show>
                  </button>
                </>
              )}
            </For>
          </div>
        </Portal>
      )}
    </Show>
  );
}
