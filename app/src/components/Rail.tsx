import { createMemo, For, Show } from 'solid-js';
import { accountLogo } from '../lib/accountLogos';
import { folderMenu, savedSearchMenu } from './ContextMenu';
import { hint } from '../lib/shortcuts';
import type { Account, Folder } from '../api';
import { fmtNum } from '../lib/format';
import { flyout, setFlyout, toggleSidebar } from '../lib/layout';
import { DRAG } from '../lib/platform';
import { accountMark, accounts, folderById, foldersByAccount, mainView, selectedFolderId, selectFolder, setMainView, accountName, accountTitle } from '../state';
import { FoldersIcon, PeopleIcon, RoleIcon, SidebarIcon, TagIcon } from './Icons';
import { favorites, openSavedSearch, openSavedSearchId, pinFavorites, savedSearchCount, savedSearchWhere, tagOf, type SavedSearch } from '../lib/favorites';
import { tagInfo } from '../lib/tags';
import { SavedSearchIcon } from './SaveSearch';
import { badgeFor, isAccountCollapsed, isInboxPath, roleFolders, SyncFooter, toggleAccount } from './Sidebar';
import { msgDrag } from '../lib/messageDrag';

const compact = (n: number) => (n > 99 ? '99+' : String(n));

function RailFolder(props: { f: Folder; acct?: string }) {
  const n = () => badgeFor(props.f);
  const tip = () => {
    const f = props.f;
    const parts = [f.displayName];
    if (f.unread > 0) parts.push(`${fmtNum(f.unread)} unread`);
    parts.push(`${fmtNum(f.total)} total`);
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
        <span class="rail-badge">{compact(n())}</span>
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
    if (n?.unread) parts.push(`${fmtNum(n.unread)} unread`);
    if (n) parts.push(n.total === 0 ? 'nothing matches now' : `${fmtNum(n.total)} total`);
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
  const tip = () => `${accountTitle(props.account)}\n${collapsed() ? 'Show' : 'Hide'} its folders`;
  return (
    <div class="rail-acct">
      <button
        class="rail-marker"
        classList={{ selected: collapsed() && holdsSelection() }}
        title={tip()}
        aria-label={`${accountName(props.account)}: ${collapsed() ? 'show' : 'hide'} folders`}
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
        <Show when={collapsed() && inboxUnread() > 0}>
          <span class="rail-badge">{compact(inboxUnread())}</span>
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
    <nav class="rail" aria-label="Mailboxes">
      <div class="rail-top" data-tauri-drag-region={DRAG}>
        <button class="rail-btn" title={`Expand sidebar (${hint('rail')})`} aria-label="Expand sidebar" onClick={() => toggleSidebar()}>
          <SidebarIcon size={17} />
        </button>
        <button
          class="rail-btn"
          title={`All folders (${hint('flyout')})`}
          aria-label="Show all folders"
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
          title={`Address book (${hint('contacts')})`}
          aria-label="Address book"
          aria-pressed={mainView() === 'contacts'}
          onClick={() => setMainView(mainView() === 'contacts' ? 'mail' : 'contacts')}
        >
          <PeopleIcon size={17} />
        </button>
      </div>
      <div class="rail-scroll">
        <Show when={favorites().length > 0}>
          <div class="rail-favs" classList={{ pinned: pinFavorites() }} aria-label="Favorites">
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
