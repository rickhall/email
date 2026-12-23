// The conversations shown as chats (#131), for Chats: its button and badge, the accounts in its
// sidebar and its list. A chat is marked with a keyword on one of its messages (`Core::set_chat`),
// so every device has it; where the server keeps no keywords, it's remembered on this computer.
// Being one doesn't take a conversation out of its folders: Chats only finds them.

import { createEffect, createMemo, createRoot, createSignal, on, untrack } from 'solid-js';
import { api, events, type ThreadSummary } from '../api';
import { accounts, chatsAccount, folderById, foldersByAccount, mainView, selectedThreadId, selectThread, setChatsAccount } from '../state';
import { loadPref, savePref } from './format';
import { localSetting } from './settings';

/** The conversations shown as a chat on this computer only, by thread id (the newest 500):
 *  their server keeps no keywords (and, from before the keyword, any not opened since). */
const [chatThreads, setChatThreads] = localSetting<number[]>('chat.threads', (v) =>
  Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)).slice(-500) : [],
);
export const isLocalChat = (threadId: number) => chatThreads().includes(threadId);
export function setLocalChat(threadId: number, on: boolean): void {
  const rest = chatThreads().filter((x) => x !== threadId);
  if (!on && rest.length === chatThreads().length) return;
  setChatThreads(on ? [...rest, threadId].slice(-500) : rest);
}
/** A chat in this folder's account is marked on the server (it keeps keywords), else here. */
export const marksChats = (folderId: number) => {
  const f = folderById(folderId);
  return (accounts() ?? []).find((a) => a.id === f?.accountId)?.keywords !== false;
};

/** How many chats Chats lists at most. */
export const CHATS_MAX = 500;
/** Every chat, the newest first (each as its newest message's folder shows it). */
const [chats, setChats] = createSignal<ThreadSummary[]>([]);
export { chats };
/** The user's own name for a chat, if it has one: shown in its subject's place, here only. */
export const chatName = (threadId: number): string | null => chats().find((c) => c.id === threadId)?.chatName || null;
/** Name a chat (empty: its subject again): in the list at once, then as the core has it. */
export async function nameChat(threadId: number, name: string): Promise<void> {
  await api.setChatName(threadId, name);
  setChats(chats().map((c) => (c.id === threadId ? { ...c, chatName: name || null } : c)));
  if (kept?.id === threadId) kept = { ...kept, chatName: name || null };
  reload();
}
/** The account a chat is in. */
export const chatAccount = (t: ThreadSummary) => folderById(t.folderId)?.accountId ?? null;
/** The accounts that have chats, in the accounts' order. */
export const accountsWithChats = () => (accounts() ?? []).filter((a) => chats().some((c) => chatAccount(c) === a.id));
/** Whether there's more than all chats to choose from: chats in more than one account. With
 *  one, the sidebar holds the chat list itself (`ChatList`'s `aside`), and the rail nothing. */
export const chatsToChoose = () => accountsWithChats().length > 1;
/** The chat last open in Chats, for each account chosen there ('all': none), by thread id, so
 *  coming back to Chats opens it again (as a folder keeps its selection). Kept on this computer. */
const OPEN_KEY = 'chat.lastOpen';
const lastOpen: Record<string, number> = (() => {
  const v = loadPref<unknown>(OPEN_KEY, {});
  return v && typeof v === 'object' ? (v as Record<string, number>) : {};
})();
const openKey = () => String(chatsAccount() ?? 'all');
/** The chat to open on coming to Chats: the one last open there, if it's still a chat. */
export const lastOpenChat = (): ThreadSummary | null => chats().find((c) => c.id === lastOpen[openKey()]) ?? null;

/** The chats with a message not read yet (of one account, or all). */
export const unreadChats = (accountId: number | null = null) =>
  chats().filter((t) => t.unread && (accountId == null || chatAccount(t) === accountId)).length;

/** The chat open in Chats, turned off there: still listed, in its place (and its account with
 *  it), while it stays open, so the switch can turn it back on; gone once another is chosen or
 *  Chats is left. Else it would show with nothing in the list for it. */
let kept: ThreadSummary | null = null;
function keepOpen(next: ThreadSummary[]): ThreadSummary[] {
  const open = mainView() === 'chats' ? selectedThreadId() : null;
  if (open == null || next.some((c) => c.id === open)) {
    kept = null;
    return next;
  }
  const was = kept?.id === open ? kept : chats().find((c) => c.id === open);
  if (!was) return next;
  kept = was;
  const at = next.findIndex((c) => c.date < was.date);
  return at < 0 ? [...next, was] : [...next.slice(0, at), was, ...next.slice(at)];
}

let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
// The app opened on Chats (it was left on it): its last chat, once the list is first read.
let opening = untrack(mainView) === 'chats';
// One at a time: a reload asked for while one runs waits for it, then runs once.
let loading = false;
let again = false;
const load = () => {
  if (loading) {
    again = true;
    return;
  }
  loading = true;
  api
    .listChats(null, chatThreads(), 0, CHATS_MAX)
    .then((r) => {
      setChats(keepOpen(r.threads));
      if (opening) {
        opening = false;
        const c = lastOpenChat();
        if (c && mainView() === 'chats' && selectedThreadId() == null) selectThread(c);
      }
    }, () => {})
    .finally(() => {
      loading = false;
      if (again) {
        again = false;
        load();
      }
    });
};
const reload = () => {
  clearTimeout(timer);
  timer = setTimeout(load, 150);
};
/** Kept up to date from now on: as mail comes, goes or is read, and chats are marked. */
export function watchChats(): void {
  if (started) return;
  started = true;
  createRoot(() => {
    // Folders matter when one is added, removed or renamed, not at each "folders changed": sync
    // reports that on every pass, for its counts, and a reload each time keeps the list busy.
    const folders = createMemo(() =>
      Object.values(foldersByAccount)
        .flatMap((list) => list.map((f) => `${f.id}:${f.role}:${f.path.join('/')}`))
        .join(','),
    );
    createEffect(on([chatThreads, () => accounts()?.length, folders], reload));
    // Another chosen, or Chats left: the one kept (see `keepOpen`) goes.
    createEffect(() => {
      const open = mainView() === 'chats' ? selectedThreadId() : null;
      const k = kept;
      if (k && k.id !== open) {
        kept = null;
        setChats(untrack(chats).filter((c) => c.id !== k.id));
      }
    });
    // The chat opened in Chats, remembered for coming back (see `lastOpenChat`). Only as it
    // changes there: not the selection cleared on leaving, or an account chosen meanwhile.
    createEffect(
      on(selectedThreadId, (id) => {
        if (untrack(mainView) !== 'chats') return;
        const k = untrack(openKey);
        if (id == null) delete lastOpen[k];
        else lastOpen[k] = id;
        savePref(OPEN_KEY, lastOpen);
      }, { defer: true }),
    );
    // The account chosen in Chats no longer has any (its last turned off, moved, deleted):
    // back to all of them. Else the list stays filtered to nothing, and with chats left in one
    // account only there's no account list on screen to undo it.
    createEffect(() => {
      const a = chatsAccount();
      if (a != null && !accountsWithChats().some((x) => x.id === a)) setChatsAccount(null);
    });
  });
  void events.onMessagesChanged(reload);
}
