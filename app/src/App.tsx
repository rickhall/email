import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Show, Switch } from 'solid-js';
import { startUpdateChecks } from './lib/updates';
import type { Account, ListSort } from './api';
import {
  accounts,
  flushReader,
  folderById,
  initApp,
  onAccountAdded,
  searchActive,
  searchQuery,
  searchScopeNow,
  searchFieldsNow,
  searchTrashNow,
  activeSearchView,
  selectedFolderId,
  threaded,
  setThreaded,
  threadedPref,
  listSort,
  listFilter,
  multiPicked,
  readerMessageId,
  selectedMessageId,
  selectedSummary,
  selectedThread,
  addingAccount,
  setAddingAccount,
  senderPane,
  setSenderPane,
  mainView,
  setMainView,
  toggleChats,
  setViewSort,
  searchFilter,
  searchSortNow,
  conversationScope,
  setConversationScope,
  checkNow,
} from './state';
import { focusSearch, SearchBar } from './components/SearchBar';
import { FindBar } from './components/FindBar';
import { bodyShown, findOpen, openFind } from './lib/findInMessage';
import { Rail } from './components/Rail';
import { Flyout } from './components/Flyout';
import { FolderSwitcherHost, openFolderSwitcher } from './components/FolderSwitcher';
import { flyout, RAIL_W, setFlyout, sidebarMode, toggleSidebar } from './lib/layout';
import { api, errorMessage, events } from './api';
import { showToast } from './components/Toast';
import { ViewMenuPopover } from './components/ViewMenu';
import { ConfirmHost, PromptHost } from './components/Actions';
import { isTextInput, openShortcuts, ShortcutsHost } from './components/ShortcutsSheet';
import { openSettings, SettingsHost } from './components/Settings';
import { commandFor } from './lib/shortcuts';
import { isDraftMessage, newMessage, openDraftSummary, takeMailtoLinks } from './lib/compose';
import { initExports } from './lib/exports';
import { loadMcpOn } from './lib/messageLink';
import { ManageTagsHost } from './components/Tags';
import { AttachmentToast } from './components/Attachments';
import { loadPref, savePref } from './lib/format';
import { Sidebar } from './components/Sidebar';
import { MessageList, type SearchSpec } from './components/MessageList';
import { Reader } from './components/Reader';
import { ConversationReader } from './components/Conversation';
import { Resizer } from './components/Resizer';
import { SenderPane } from './components/SenderPane';
import { ContactsView } from './components/ContactsView';
import { ChatsView } from './components/ChatView';
import { CompactHost } from './components/Compact';
import { GraphOfferHost, offerGraph } from './components/GraphOffer';
import { AddAccountModal, Onboarding } from './components/AddAccount';
import { ContextMenuHost, markFolderRead } from './components/ContextMenu';
import { MessageDragGhost } from './components/MessageDragGhost';
import { AiAppsHost } from './components/AiApps';
import { LinkPeek } from './components/LinkPeek';
import { startGoogleSync } from './lib/googleContacts';
import { MultiPane } from './components/MultiPane';
import { openSource, SourceHost } from './components/SourceView';
import { DRAG, platform } from './lib/platform';
import { t } from './locales';

const SIDEBAR = { min: 180, max: 420, def: 236 };
const LIST = { min: 300, max: 760, def: 400 };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function App() {
  /** The Chat tab, once opened: kept (hidden) from then on. */
  const [chatsOpened, setChatsOpened] = createSignal(false);
  createEffect(() => mainView() === 'chats' && setChatsOpened(true));
  const [sidebarW, setSidebarW] = createSignal(clamp(loadPref('ui.sidebarWidth', SIDEBAR.def), SIDEBAR.min, SIDEBAR.max));
  const [listW, setListW] = createSignal(clamp(loadPref('ui.listWidth', LIST.def), LIST.min, LIST.max));
  let readerEl: HTMLElement | undefined;

  onMount(() => {
    void initApp();
    loadMcpOn();
    initExports();
    startGoogleSync();
    startUpdateChecks();
  });

  // Ctrl/⌘+1: full ↔ rail · Ctrl/⌘+Shift+1: folder flyout · Ctrl/⌘+G: folder switcher ·
  // Ctrl/⌘+,: settings — plus any single keys given to these in Settings.
  onMount(() => {
    const flyoutKey = () => {
      if (sidebarMode() === 'rail') setFlyout(flyout() ? false : 'keyboard');
    };
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.modal-backdrop')) return;
      const ready = (accounts()?.length ?? 0) > 0;
      // ⌥⌘U / Ctrl+Alt+U: the message's source (by the key, not the character Option makes).
      if (ready && e.altKey && (platform === 'macos' ? e.metaKey : e.ctrlKey) && e.code === 'KeyU') {
        e.preventDefault();
        openSource(readerMessageId() ?? selectedMessageId() ?? selectedThread()?.latestMessageId);
        return;
      }
      // Ctrl/⌘+F: find in the open message, from anywhere; the search field when none is open.
      if (ready && (platform === 'macos' ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (mainView() === 'mail' && !multiPicked() && bodyShown()) openFind();
        else focusSearch();
        return;
      }
      // Checking for mail works from a text field too, when its key isn't one that types (F5).
      if (ready && commandFor(e) === 'check-mail' && (!isTextInput(e.target) || e.key.length > 1)) {
        e.preventDefault();
        checkNow();
        return;
      }
      if (!isTextInput(e.target)) {
        const run: Record<string, (() => void) | undefined> = {
          // `?`: the shortcuts sheet (the sheet itself handles `?` to close)
          shortcuts: openShortcuts,
          settings: openSettings,
          rail: ready ? toggleSidebar : undefined,
          compose: ready ? newMessage : undefined,
          flyout: ready ? flyoutKey : undefined,
          goto: ready ? openFolderSwitcher : undefined,
          sender: ready ? () => setSenderPane(!senderPane()) : undefined,
          contacts: ready ? () => setMainView(mainView() === 'contacts' ? 'mail' : 'contacts') : undefined,
          chats: ready ? toggleChats : undefined,
          source: ready ? () => openSource(readerMessageId() ?? selectedMessageId() ?? selectedThread()?.latestMessageId) : undefined,
          'mark-all-read': ready
            ? () => {
                const f = folderById(selectedFolderId());
                if (f) markFolderRead(f);
              }
            : undefined,
        };
        const f = run[commandFor(e) ?? ''];
        if (f) {
          e.preventDefault();
          f();
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (e.key === ',' && !e.shiftKey) {
        e.preventDefault();
        openSettings();
        return;
      }
      if (!ready) return;
      if (e.code === 'Digit2' && !e.shiftKey) {
        e.preventDefault();
        setSenderPane(!senderPane());
      } else if (e.code === 'Digit1') {
        e.preventDefault();
        if (e.shiftKey) flyoutKey();
        else toggleSidebar();
      } else if (!e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        openFolderSwitcher();
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });

  // mailto: links from other programs: as they come, and any that came while starting up (once
  // there's an account to write from).
  onMount(() => {
    const un = events.onMailto(() => void takeMailtoLinks());
    onCleanup(() => void un.then((f) => f()));
  });
  createEffect(() => {
    if ((accounts()?.length ?? 0) > 0) void takeMailtoLinks();
  });

  // Native macOS menu bar (no-op elsewhere: the event is never sent).
  onMount(() => {
    const un = events.onMenuAction(({ id }) => {
      switch (id) {
        case 'search':
          focusSearch();
          break;
        case 'toggle-threaded':
          setThreaded(!threadedPref());
          break;
        case 'sort-received':
        case 'sort-from':
        case 'sort-to':
        case 'sort-size':
          setViewSort(id.slice(5) as ListSort);
          break;
        case 'show-source':
          openSource(readerMessageId() ?? selectedMessageId() ?? selectedThread()?.latestMessageId);
          break;
        case 'sender-panel':
          setSenderPane(!senderPane());
          break;
        case 'address-book':
          if ((accounts()?.length ?? 0) > 0) setMainView(mainView() === 'contacts' ? 'mail' : 'contacts');
          break;
        case 'chats':
          if ((accounts()?.length ?? 0) > 0) toggleChats();
          break;
        case 'toggle-scope':
          setConversationScope(conversationScope() === 'all' ? 'folder' : 'all');
          break;
        case 'add-account':
          // With no accounts the onboarding form is already the whole window.
          if ((accounts()?.length ?? 0) > 0) setAddingAccount(true);
          break;
        case 'shortcuts':
          openShortcuts();
          break;
        case 'settings':
          openSettings();
          break;
        case 'new-message':
          newMessage();
          break;
        case 'show-log':
          void api.showLog().catch((e) => showToast({ kind: 'error', text: errorMessage(e) }));
          break;
      }
    });
    onCleanup(() => void un.then((f) => f()));
  });

  const folder = createMemo(() => folderById(selectedFolderId()));

  // Quick search: debounce typing into a spec; the results view stays mounted while a query
  // is active and swaps results in place when the spec changes (no remount, no flicker).
  const [debouncedQ, setDebouncedQ] = createSignal('');
  let debounce: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const q = searchQuery().trim();
    clearTimeout(debounce);
    if (!q) setDebouncedQ('');
    else debounce = setTimeout(() => setDebouncedQ(q), 120);
  });
  onCleanup(() => clearTimeout(debounce));
  const searchKey = createMemo(() => {
    const q = debouncedQ();
    const f = folder();
    if (!q || !f || !searchActive()) return null;
    const spec: SearchSpec = {
      // Every account only when there's more than one (with one, it's the same as all folders).
      // A search folder's own account or folder; else the folder on screen's.
      accountId: searchScopeNow() === 'accounts' && (accounts()?.length ?? 0) > 1 ? null : (activeSearchView()?.accountId ?? f.accountId),
      folderId: searchScopeNow() === 'folder' ? (activeSearchView()?.folderId ?? f.id) : null,
      query: q,
      fields: searchFieldsNow(),
      trash: searchTrashNow(),
      // The search's own View options › Show and Sort by (#91), not the folder's.
      filter: searchFilter(),
      sort: searchSortNow(),
    };
    return JSON.stringify(spec);
  });
  const searchSpec = createMemo(() => {
    const k = searchKey();
    return k ? (JSON.parse(k) as SearchSpec) : null;
  });
  const conversationReader = () => threaded() && !searchActive();

  const added = (a: Account) => {
    setAddingAccount(false);
    // A Microsoft account: then whether to keep tags and snooze too (a sign-in of their own).
    void onAccountAdded(a).then(() => offerGraph(a, 'added'));
  };

  const openReader = () => {
    // A draft (double-click or Enter on its row): into the composer, to go on writing it.
    const s = selectedSummary();
    if (!threaded() && s && isDraftMessage(s)) {
      openDraftSummary(s);
      return;
    }
    flushReader(); // a reader switch still pending: do it now, so focus lands in the right one
    // Focus the reader so Space / arrows scroll the body; iframe takes focus if present.
    if (readerEl?.classList.contains('conv-scroll') && readerEl.isConnected) {
      readerEl.focus();
      return;
    }
    // The message's page scrolls (its frame is as tall as the message): focus that.
    const page = readerEl?.querySelector<HTMLElement>('.reader-scroll');
    if (page) {
      page.focus();
      return;
    }
    const frame = readerEl?.querySelector('iframe');
    if (frame?.contentWindow) {
      // Into the message's own document: focusing just the element can leave the keys
      // (WebKitGTK) with the app, where the arrows would move through the list.
      frame.focus();
      frame.contentWindow.focus();
      return;
    }
    const plain = readerEl?.querySelector<HTMLElement>('.plain');
    (plain ?? readerEl)?.focus();
  };

  return (
    <Switch>
      <Match when={accounts() === null}>
        <div class="splash" data-tauri-drag-region={DRAG} />
      </Match>
      <Match when={accounts()?.length === 0}>
        <Onboarding onAdded={added} />
      </Match>
      <Match when={true}>
        <div
          class="app"
          classList={{ 'rail-mode': sidebarMode() === 'rail', 'with-sender': senderPane() }}
          style={{ '--sidebar-w': `${sidebarMode() === 'rail' ? RAIL_W : sidebarW()}px`, '--list-w': `${listW()}px` }}
        >
          <div class="pane pane-sidebar">
            <Show
              when={sidebarMode() === 'rail'}
              fallback={
                <>
                  <Sidebar />
                  <Resizer
                    label={t('frame.resizeSidebar')}
                    width={sidebarW}
                    onResize={(w) => setSidebarW(clamp(w, SIDEBAR.min, SIDEBAR.max))}
                    onDone={() => savePref('ui.sidebarWidth', sidebarW())}
                  />
                </>
              }
            >
              <Rail />
            </Show>
          </div>
          <Show when={flyout()}>
            <Flyout width={sidebarW()} />
          </Show>
          <div class="pane pane-list">
            <div class="list-pane">
              <SearchBar />
              <div class="list-stack">
                {/* The folder list stays mounted (just hidden) during search so clearing restores it exactly. */}
                <div class="list-layer folder-layer" classList={{ hidden: searchKey() != null }}>
                  <Show
                    when={folder()}
                    keyed
                    fallback={<div class="list-placeholder" data-tauri-drag-region={DRAG} />}
                  >
                    {(f) => (
                      // Remounted when the sort changes: the list reads it once.
                      <Show when={`${listSort()} ${JSON.stringify(listFilter())}`} keyed>
                        {(_sort) => (
                          <Show when={threaded()} fallback={<MessageList folder={f} threaded={false} onOpen={openReader} />}>
                            <MessageList folder={f} threaded onOpen={openReader} />
                          </Show>
                        )}
                      </Show>
                    )}
                  </Show>
                </div>
                <Show when={searchKey() != null && folder()}>
                  {(f) => (
                    <div class="list-layer search-layer">
                      <MessageList
                        folder={f()}
                        threaded={false}
                        search={searchSpec() ?? undefined}
                        onOpen={openReader}
                      />
                    </div>
                  )}
                </Show>
              </div>
            </div>
            <Resizer
              label={t('frame.resizeList')}
              width={listW}
              onResize={(w) => setListW(clamp(w, LIST.min, LIST.max))}
              onDone={() => savePref('ui.listWidth', listW())}
            />
          </div>
          <div class="pane pane-reader">
            <Show
              when={multiPicked()}
              fallback={
                <Show when={conversationReader()} fallback={<Reader ref={(el) => (readerEl = el)} />}>
                  <ConversationReader ref={(el) => (readerEl = el)} />
                </Show>
              }
            >
              <MultiPane search={searchActive() ? { folderId: searchSpec()?.folderId ?? null } : undefined} />
            </Show>
            <Show when={findOpen() && !multiPicked()}>
              <FindBar />
            </Show>
            <AttachmentToast />
          </div>
          <Show when={senderPane()}>
            <div class="pane pane-sender">
              <SenderPane />
            </div>
          </Show>
          {/* Over the mail (kept as it is underneath), beside the sidebar. */}
          <Show when={mainView() === 'contacts'}>
            <div class="contacts-layer">
              <ContactsView />
            </div>
          </Show>
          {/* Kept once opened, out of sight behind the mail: back to it, it's as it was, not
              loaded again piece by piece. */}
          <Show when={chatsOpened()}>
            <div class="contacts-layer" classList={{ 'layer-away': mainView() !== 'chats' }}>
              <ChatsView />
            </div>
          </Show>
          <ViewMenuPopover />
          <ManageTagsHost />
          <ConfirmHost />
          <PromptHost />
          <AiAppsHost />
          <LinkPeek />
          <ContextMenuHost />
          <MessageDragGhost />
          <SourceHost />
          <ShortcutsHost />
          <SettingsHost />
          <CompactHost />
          <GraphOfferHost />
          <FolderSwitcherHost />
          <Show when={addingAccount()}>
            <AddAccountModal onAdded={added} onClose={() => setAddingAccount(false)} />
          </Show>
        </div>
      </Match>
    </Switch>
  );
}
