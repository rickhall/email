import { createMemo, For, Show } from 'solid-js';
import { accountLogo } from '../lib/accountLogos';
import { folderMenu, savedSearchMenu } from './ContextMenu';
import { hint } from '../lib/shortcuts';
import type { Account, Folder } from '../api';
import { flyout, setFlyout, toggleSidebar } from '../lib/layout';
import { DRAG } from '../lib/platform';
import { accountMark, accounts, folderById, foldersByAccount, mainView, toggleChats, selectedFolderId, selectFolder, setMainView, accountName, accountTitle, mutedAccount } from '../state';
import { BellOffIcon, ChatIcon, FoldersIcon, PeopleIcon, RoleIcon, SidebarIcon, TagIcon } from './Icons';
import { favorites, openSavedSearch, openSavedSearchId, pinFavorites, savedSearchCount, savedSearchWhere, tagOf, type SavedSearch } from '../lib/favorites';
import { tagInfo } from '../lib/tags';
import { SavedSearchIcon } from './SaveSearch';
import { badgeFor, isAccountCollapsed, isInboxPath, roleFolders, SyncFooter, toggleAccount } from './Sidebar';
import { msgDrag } from '../lib/messageDrag';
import { t } from '../locales';

const compact = (n: number) => (n > 99 ? '99+' : String(n));

function RailFolder(props: { f: Folder; acct?: string }) {
  const n = () => badgeFor(props.f);
  const tip = () => {
    const f = props.f;
    const parts = [f.displayName];
    if (f.unread > 0) parts.push(t('rail.unread', { count: f.unread }));
    parts.push(t('rail.total', { count: f.total }));
    if (props.acct) parts.push(props.acct);
    return parts.join(' · ');
  };
  return (
    <button
      class="rail-btn"
      classList={{ selected: selectedFolderId() === props.f.id && !openSavedSearchId(), 'drop-target': msgDrag()?.targetId === props.f.id }}
      data-folder-id={props.f.id}
      data-account-id={props.f.accountId}
      title={tip()}
      aria-label={tip()}
      aria-current={selectedFolderId() === props.f.id ? 'page' : undefined}
      onClick={() => selectFolder(props.f.id)}
      onContextMenu={(e) => folderMenu(e, props.f)}
    >
      <RoleIcon role={props.f.role ?? (isInboxPath(props.f) ? 'inbox' : null)} size={17} />
      <Show when={n() > 0}>
        <span class="rail-badge" classList={{ muted: mutedAccount(props.f.accountId) }}>
          {compact(n())}
        </span>
      </Show>
    </button>
  );
}

/** A saved search among the rail's favorites: its icon (a tag's in its color), its unread count. */
function RailSearch(props: { s: SavedSearch }) {
  const tag = () => tagOf(props.s.query);
  const c = () => savedSearchCount(props.s.id);
  const tip = () => {
    const n = c();
    const parts = [props.s.name];
    if (n?.unread) parts.push(t('rail.unread', { count: n.unread }));
    if (n) parts.push(n.total === 0 ? t('rail.nothingMatches') : t('rail.total', { count: n.total }));
    parts.push(savedSearchWhere(props.s));
    return parts.join(' · ');
  };
  return (
    <button
      class="rail-btn rail-search"
      classList={{ selected: openSavedSearchId() === props.s.id, empty: c()?.total === 0 }}
      title={tip()}
      aria-label={tip()}
      onClick={() => {
        setMainView('mail');
        openSavedSearch(props.s);
      }}
      onContextMenu={(e) => savedSearchMenu(e, props.s, e.currentTarget)}
    >
      <Show when={tag()} fallback={<SavedSearchIcon query={props.s.query} size={17} />}>
        <span class="rail-tag" style={{ color: tagInfo(tag()!).color }}>
          <TagIcon size={17} />
        </span>
      </Show>
      <Show when={(c()?.unread ?? 0) > 0}>
        <span class="rail-badge">{compact(c()!.unread)}</span>
      </Show>
    </button>
  );
}

/** An account: its marker (click to fold it away, as in the sidebar), then its main folders. */
function RailAccount(props: { account: Account }) {
  const roles = createMemo(() => roleFolders(foldersByAccount[props.account.id] ?? []));
  const collapsed = () => isAccountCollapsed(props.account.id);
  // Folded: the Inbox's unread badge moves onto the marker (placed as on the Inbox icon), and
  // the marker is selected if the open folder is in this account.
  const inboxUnread = () => roles().find((f) => f.role === 'inbox' || isInboxPath(f))?.unread ?? 0;
  const holdsSelection = () => folderById(selectedFolderId())?.accountId === props.account.id;
  const tip = () =>
    `${accountTitle(props.account)}${props.account.muted ? `\n${t('sidebar.muted')}` : ''}\n${collapsed() ? t('rail.showFolders') : t('rail.hideFolders')}`;
  return (
    <div class="rail-acct">
      <button
        class="rail-marker"
        classList={{ selected: collapsed() && holdsSelection() }}
        title={tip()}
        aria-label={t(collapsed() ? 'rail.showFoldersLabel' : 'rail.hideFoldersLabel', { account: accountName(props.account) })}
        aria-expanded={!collapsed()}
        onClick={() => toggleAccount(props.account.id)}
      >
        <span
          class="rail-letter"
          classList={{ 'has-logo': !!accountLogo(props.account.id) }}
          style={{ background: accountLogo(props.account.id) ? '#fff' : accountMark(props.account).color }}
        >
          <Show when={accountLogo(props.account.id)} fallback={accountMark(props.account).letter}>
            {(src) => <img src={src()} alt="" draggable={false} />}
          </Show>
        </span>
        {/* Folded and muted: the corner shows the gray count when there is one, otherwise the crossed-out bell. */}
        <Show
          when={collapsed() && inboxUnread() > 0}
          fallback={
            <Show when={collapsed() && props.account.muted}>
              <span class="rail-muted">
                <BellOffIcon size={9} />
              </span>
            </Show>
          }
        >
          <span class="rail-badge" classList={{ muted: props.account.muted }}>
            {compact(inboxUnread())}
          </span>
        </Show>
      </button>
      <Show when={!collapsed()}>
        <For each={roles()}>{(f) => <RailFolder f={f} />}</For>
      </Show>
    </div>
  );
}

/**
 * 48px sidebar: per-account role folders with badges, sync glyph at the bottom. The full tree
 * opens only on request: the folders button or Ctrl/⌘+Shift+1.
 */
export function Rail() {
  return (
    <nav class="rail" aria-label={t('sidebar.mailboxes')}>
      <div class="rail-top" data-tauri-drag-region={DRAG}>
        <button class="rail-btn" title={t('rail.expandKeys', { keys: hint('rail') })} aria-label={t('rail.expand')} onClick={() => toggleSidebar()}>
          <SidebarIcon size={17} />
        </button>
        <button
          class="rail-btn"
          title={t('rail.allFoldersKeys', { keys: hint('flyout') })}
          aria-label={t('rail.allFolders')}
          onClick={(e) => {
            if (flyout()) {
              setFlyout(false);
              return;
            }
            setFlyout(e.detail === 0 ? 'keyboard' : 'click');
          }}
        >
          <FoldersIcon size={17} />
        </button>
        <button
          class="rail-btn"
          classList={{ on: mainView() === 'contacts' }}
          title={t('rail.addressBookKeys', { keys: hint('contacts') })}
          aria-label={t('sidebar.addressBook')}
          aria-pressed={mainView() === 'contacts'}
          onClick={() => setMainView(mainView() === 'contacts' ? 'mail' : 'contacts')}
        >
          <PeopleIcon size={17} />
        </button>
        <button
          class="rail-btn"
          classList={{ on: mainView() === 'chats' }}
          title={t('sidebar.chats')}
          aria-label={t('sidebar.chats')}
          aria-pressed={mainView() === 'chats'}
          onClick={toggleChats}
        >
          <ChatIcon size={17} />
        </button>
      </div>
      <div class="rail-scroll">
        <Show when={favorites().length > 0}>
          <div class="rail-favs" classList={{ pinned: pinFavorites() }} aria-label={t('sidebar.favorites')}>
            <For each={favorites()}>
              {(x) => {
                if (x.search) return <RailSearch s={x.search} />;
                const f = x.folder;
                const a = (accounts() ?? []).find((y) => y.id === f.accountId);
                return <RailFolder f={f} acct={a ? accountName(a) : undefined} />;
              }}
            </For>
          </div>
        </Show>
        <For each={accounts() ?? []}>{(a) => <RailAccount account={a} />}</For>
      </div>
      <SyncFooter compact />
    </nav>
  );
}
