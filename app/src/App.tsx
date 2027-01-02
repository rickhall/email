import { createEffect, createMemo, createSignal, Match, on, onCleanup, onMount, Show, Switch, untrack } from 'solid-js';
import { startSettingsSync } from './lib/settingsSync';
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
  listSort,
  listFilter,
  multiPicked,
  readerMessageId,
  readerThread,
  selectedMessageId,
  selectedSummary,
  selectedThread,
  keepForMail,
  keptForMail,
  addingAccount,
  setAddingAccount,
  senderPane,
  setSenderPane,
  mainView,
  setMainView,
  toggleContacts,
  selectThread,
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
import { toggleThreadedByKey, ViewMenuPopover } from './components/ViewMenu';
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
import { ChatList, setChatOpener } from './components/ChatList';
import { chatsToChoose, lastOpenChat, watchChats } from './lib/chats';
import { Resizer } from './components/Resizer';
import { SenderPane } from './components/SenderPane';
import { ContactCard, ContactList, ContactsSession } from './components/ContactsView';
import { sourcesToChoose } from './lib/contactSources';
import { CompactHost } from './components/Compact';
import { GraphOfferHost, offerGraph } from './components/GraphOffer';
import { AccountSetupHost, OnboardingHost } from './components/Onboarding';
import { askAboutAccount } from './lib/onboarding';
import { AddAccountModal, Onboarding } from './components/AddAccount';
import { SettingsSyncDialog } from './components/SettingsSync';
import { ContextMenuHost, markFolderRead } from './components/ContextMenu';
import { MessageDragGhost } from './components/MessageDragGhost';
import { AiAppsHost } from './components/AiApps';
import { LinkPeek } from './components/LinkPeek';
import { startGoogleSync } from './lib/googleContacts';
import { MultiPane } from './components/MultiPane';
import { openSource, SourceHost } from './components/SourceView';
import { printConversation, printMessage, saveMessage } from './components/BodyMenu';
import { DRAG, platform } from './lib/platform';
import { t } from './locales';

const SIDEBAR = { min: 180, max: 420, def: 236 };
/** The list pane's width, each view its own (the edge is far from the buttons that switch
 *  views, so moving it hides nothing just clicked): mail's under its old key. */
const LIST = {
  mail: { min: 300, max: 760, def: 400, key: 'ui.listWidth' },
  contacts: { min: 240, max: 560, def: 320, key: 'ui.listWidth.contacts' },
  chats: { min: 240, max: 560, def: 340, key: 'ui.listWidth.chats' },
};
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function App() {
  const [sidebarW, setSidebarW] = createSignal(clamp(loadPref('ui.sidebarWidth', SIDEBAR.def), SIDEBAR.min, SIDEBAR.max));
  const listOf = () => LIST[mainView()];
  const [listWs, setListWs] = createSignal({
    mail: clamp(loadPref(LIST.mail.key, LIST.mail.def), LIST.mail.min, LIST.mail.max),
    contacts: clamp(loadPref(LIST.contacts.key, LIST.contacts.def), LIST.contacts.min, LIST.contacts.max),
    chats: clamp(loadPref(LIST.chats.key, LIST.chats.def), LIST.chats.min, LIST.chats.max),
  });
  const listW = () => listWs()[mainView()];
  const setListW = (w: number) => {
    const l = listOf();
    setListWs({ ...listWs(), [mainView()]: clamp(w, l.min, l.max) });
  };
  const contacts = () => mainView() === 'contacts';
  // The address book with no one's contacts to choose between: its list in the sidebar's place
  // (`ContactList`'s `aside`), the list pane folded away, the contact taking the rest.
  // Chats too, with all of them in one account.
  const listAside = () => sidebarMode() === 'full' && ((contacts() && !sourcesToChoose()) || (mainView() === 'chats' && !chatsToChoose()));
  let readerEl: HTMLElement | undefined;

  onMount(() => {
    void initApp();
    loadMcpOn();
    initExports();
    startGoogleSync();
    startUpdateChecks();
    startSettingsSync();
    watchChats();
    setChatOpener(openReader);
  });
  // Chats is a list of its own over the folder's: what's selected in one isn't in the other.
  // Coming to Chats opens the chat last open there; back in Mail, what was selected there is.
  createEffect(
    on(
      () => mainView() === 'chats',
      (inChats) => {
        if (inChats) {
          keepForMail(untrack(selectedThread));
          selectThread(untrack(lastOpenChat));
        } else selectThread(keptForMail());
      },
      { defer: true },
    ),
  );
  // A search is of the mail: from Chats, back to it.
  createEffect(() => {
    if (searchKey() != null && untrack(mainView) === 'chats') setMainView('mail');
  });

  // The folders slid out over the list are Mail's: another view closes them.
  createEffect(on(mainView, () => setFlyout(false), { defer: true }));

  /** Print the open conversation, or message (not with several picked: none is open). */
  const printOpen = () => {
    if (multiPicked() || mainView() === 'contacts') return;
    const thread = readerThread();
    if (thread && thread.messageCount > 1) printConversation(thread);
    else printMessage(thread?.latestMessageId ?? readerMessageId());
  };

  // Ctrl/⌘+1: full ↔ rail · Ctrl/⌘+Shift+1: folder flyout · Ctrl/⌘+G: folder switcher ·
  // Ctrl/⌘+,: settings — plus any single keys given to these in Settings.
  onMount(() => {
    const flyoutKey = () => {
      if (sidebarMode() === 'rail' && mainView() === 'mail') setFlyout(flyout() ? false : 'keyboard');
    };
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.modal-backdrop')) return;
      const ready = (accounts()?.length ?? 0) > 0;
      // Ctrl/⌘+P from a text field too: left alone, the webview would print the window.
      if (commandFor(e) === 'print' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (ready) printOpen();
        return;
      }
      // The address book and back, from its own fields too (its search has the cursor at first).
      if (ready && commandFor(e) === 'contacts' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        toggleContacts();
        return;
      }
      // ⌥⌘U / Ctrl+Alt+U: the message's source (by the key, not the character Option makes).
      if (ready && e.altKey && (platform === 'macos' ? e.metaKey : e.ctrlKey) && e.code === 'KeyU') {
        e.preventDefault();
        openSource(readerMessageId() ?? selectedMessageId() ?? selectedThread()?.latestMessageId);
        return;
      }
      // Ctrl/⌘+F: find in the open message, from anywhere; the search field when none is open.
      if (ready && (platform === 'macos' ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (mainView() !== 'contacts' && !multiPicked() && bodyShown()) openFind();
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
          contacts: ready ? toggleContacts : undefined,
          print: ready ? printOpen : undefined,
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
          toggleThreadedByKey();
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
        case 'save-message':
          void saveMessage(readerMessageId() ?? selectedMessageId() ?? selectedThread()?.latestMessageId);
          break;
        case 'print':
          printOpen();
          break;
        case 'sender-panel':
          setSenderPane(!senderPane());
          break;
        case 'address-book':
          if ((accounts()?.length ?? 0) > 0) toggleContacts();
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
  const conversationReader = () => mainView() === 'chats' || (threaded() && !searchActive());

  const added = (a: Account) => {
    setAddingAccount(false);
    // A Microsoft account: then whether to keep tags and snooze too (a sign-in of their own).
    // Then how to set it up (its name, marker, notifications…), once that's answered.
    void onAccountAdded(a).then(() => {
      offerGraph(a, 'added');
      askAboutAccount(a.id);
    });
  };

  const openReader = () => {
    // A draft (double-click or Enter on its row): into the composer, to go on writing it.
    const s = selectedSummary();
    if (!threaded() && s && isDraftMessage(s) && !s.sendAt) {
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
          classList={{ 'rail-mode': sidebarMode() === 'rail', 'with-sender': senderPane() && !contacts(), 'view-contacts': contacts(), 'list-aside': listAside() }}
          style={{ '--sidebar-w': `${sidebarMode() === 'rail' ? RAIL_W : sidebarW()}px`, '--list-w': `${listAside() ? 0 : listW()}px` }}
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
                <div class="list-layer folder-layer" classList={{ hidden: searchKey() != null || mainView() === 'chats' || contacts() }}>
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
                <Show when={mainView() === 'chats' && !listAside()}>
                  <div class="list-layer chats-layer">
                    <ChatList />
                  </div>
                </Show>
                <Show when={searchKey() != null && folder()}>
                  {(f) => (
                    <div class="list-layer search-layer" classList={{ hidden: mainView() === 'chats' || contacts() }}>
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
              {/* The address book's list, over the mail's (kept as it is underneath), its search
                  field included: the mail's is for mail. */}
              <Show when={contacts() && !listAside()}>
                <div class="list-layer contacts-list-layer">
                  <ContactList />
                </div>
              </Show>
            </div>
            <Resizer
              label={contacts() ? t('frame.resizeContacts') : mainView() === 'chats' ? t('frame.resizeChats') : t('frame.resizeList')}
              width={listW}
              onResize={setListW}
              onDone={() => savePref(listOf().key, listW())}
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
            <Show when={findOpen() && !multiPicked() && !contacts()}>
              <FindBar />
            </Show>
            <AttachmentToast />
            {/* The contact chosen, over the message (kept as it is underneath). */}
            <Show when={contacts()}>
              <div class="reader-layer contacts-card-layer">
                <ContactCard />
              </div>
            </Show>
          </div>
          <Show when={senderPane() && !contacts()}>
            <div class="pane pane-sender">
              <SenderPane />
            </div>
          </Show>
          {/* What opening the address book shows, Esc, and so on: wherever its list is. */}
          <Show when={contacts()}>
            <ContactsSession />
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
          <OnboardingHost />
          <SettingsSyncDialog />
          <AccountSetupHost />
          <FolderSwitcherHost />
          <Show when={addingAccount()}>
            <AddAccountModal onAdded={added} onClose={() => setAddingAccount(false)} />
          </Show>
        </div>
      </Match>
    </Switch>
  );
}
