import { For, Show, type JSX } from 'solid-js';
import { t } from '../locales';
import type { GoogleLink } from '../api';
import { accountName, accounts, accountTitle } from '../state';
import { AccountDot } from './FolderSwitcher';
import { openContextMenu, type MenuItem } from './ContextMenu';
import { groupMenu } from './ContactGroups';
import { openAccountServices } from './Settings';
import { showToast } from './Toast';
import { googleLink, syncGoogle } from '../lib/googleContacts';
import { contactLinks, isStarred, localGroups, setSource, sourceCount, sourceKey, sourcesToChoose, where, type Source } from '../lib/contactSources';
import { directories } from '../lib/directory';
import { AlertIcon, ContactsIcon, FolderIcon, PeopleIcon, StarIcon, TagIcon } from './Icons';

/** An account's contacts, synced now (its menu); says so, or why not. */
async function syncNow(l: GoogleLink, name: string) {
  await syncGoogle(l.accountId);
  const error = googleLink(l.accountId)?.error;
  showToast(error ? { kind: 'error', text: t('addressBook.syncFailed', { name, error }) } : { kind: 'ok', text: t('addressBook.synced', { name }), ms: 3000 });
}

/** Whose contacts the address book lists: all, each linked account (its marker and name as in
 *  Mail) and its groups and company directory, this computer's. In the sidebar while the address book is open, as the
 *  folders are there, and on the rail (`rail`: an icon each, its name and count in the tooltip). */
export function ContactSources(props: { class?: string; rail?: boolean }) {
  const account = (l: GoogleLink) => accounts()?.find((a) => a.id === l.accountId);
  // Google's may be another address than the account's: then that one says whose they are.
  const same = (l: GoogleLink) => account(l)?.email.toLowerCase() === l.googleEmail.toLowerCase();
  function Row(p: { label: string; title?: string; icon: JSX.Element; s: Source; heading?: boolean; nested?: boolean; link?: GoogleLink; menu?: () => MenuItem[] }) {
    const on = () => sourceKey(where()) === sourceKey(p.s);
    /** The account (or this computer) whose contacts, or a group of them, are chosen: its name bold, as in Mail. */
    const current = () => {
      const [w, s] = [where(), p.s];
      return !!p.heading && (on() || ((w.kind === 'group' || w.kind === 'directory') && w.id === ('id' in s ? s.id : null)));
    };
    const error = () => p.link?.error;
    const menu = (e: MouseEvent) => {
      const l = p.link;
      if (p.menu) return openContextMenu(e, p.menu(), e.currentTarget as Element);
      if (!l) return;
      openContextMenu(
        e,
        [
          { label: t('addressBook.syncNow'), run: () => void syncNow(l, p.label) },
          { label: t('addressBook.contactsSettings'), separatorBefore: true, run: () => openAccountServices(l.accountId) },
        ],
        e.currentTarget as Element,
      );
    };
    if (props.rail) {
      const tip = () => `${p.title ?? p.label}${p.s.kind === 'directory' ? '' : ` · ${t('rail.total', { count: sourceCount(p.s) })}`}${error() ? `\n${t('addressBook.notSynced', { error: error()! })}` : ''}`;
      return (
        <button
          class="rail-btn ct-source-rail"
          classList={{ selected: on(), heading: !!p.heading }}
          aria-current={on() ? 'true' : undefined}
          title={tip()}
          aria-label={tip()}
          onClick={() => setSource(p.s)}
          onContextMenu={menu}
        >
          {p.icon}
          <Show when={error()}>
            <span class="rail-muted ct-rail-warn">
              <AlertIcon size={9} />
            </span>
          </Show>
        </button>
      );
    }
    return (
      <button
        class="ct-source"
        classList={{ on: on(), heading: !!p.heading, current: current(), nested: !!p.nested }}
        aria-current={on() ? 'true' : undefined}
        title={p.title ?? p.label}
        onClick={() => setSource(p.s)}
        onContextMenu={menu}
      >
        <span class="ct-source-icon">{p.icon}</span>
        <span class="ct-source-name">{p.label}</span>
        {/* Always-reserved slot, as in Mail: the name isn't cut shorter when a problem appears. */}
        <Show when={p.link}>
          <span class="acct-flag">
            <Show when={error()}>
              {(why) => (
                <span class="acct-flag-warn" role="img" title={t('addressBook.notSynced', { error: why() })} aria-label={t('addressBook.notSynced', { error: why() })}>
                  <AlertIcon size={12} />
                </span>
              )}
            </Show>
          </span>
        </Show>
        <Show when={p.s.kind !== 'directory'}>
          <span class="ct-source-count">{sourceCount(p.s)}</span>
        </Show>
      </button>
    );
  }
  const email = (id: number) => accounts()?.find((a) => a.id === id)?.email ?? '';
  /** Not contacts, so without a count: searched. */
  const Directory = (p: { id: number; icon: JSX.Element; nested?: boolean }) => (
    <Row label={t('addressBook.sources.directory')} title={t('addressBook.companyDirectory', { email: email(p.id) })} icon={p.icon} s={{ kind: 'directory', id: p.id }} nested={p.nested} heading={!p.nested} />
  );
  return (
    <nav class={`ct-sources${props.rail ? ' ct-sources-rail' : ''}${props.class ? ` ${props.class}` : ''}`} aria-label={t('addressBook.sources.label')}>
      <Row label={t('addressBook.sources.all')} icon={<ContactsIcon size={props.rail ? 17 : 16} />} s={{ kind: 'all' }} />
      <For each={contactLinks()}>
        {(l) => (
          <>
            <Row
              label={same(l) ? accountName(account(l)!) : l.googleEmail}
              title={same(l) ? accountTitle(account(l)!) : l.googleEmail}
              icon={<Show when={account(l)}>{(a) => <AccountDot account={a()} size={props.rail ? 20 : 16} />}</Show>}
              s={{ kind: 'account', id: l.accountId }}
              heading
              link={l}
            />
            <For each={l.groups ?? []}>
              {(g) => (
                <Row
                  label={g.name}
                  icon={isStarred(g.resource) ? <StarIcon size={16} /> : <TagIcon size={16} />}
                  s={{ kind: 'group', id: l.accountId, group: g.resource }}
                  nested
                />
              )}
            </For>
            <Show when={directories().includes(l.accountId)}>
              <Directory id={l.accountId} icon={<PeopleIcon size={16} />} nested />
            </Show>
          </>
        )}
      </For>
      {/* An account with a directory only: its marker says whose. */}
      <For each={directories().filter((id) => !contactLinks().some((l) => l.accountId === id))}>
        {(id) => <Directory id={id} icon={<Show when={accounts()?.find((a) => a.id === id)}>{(a) => <AccountDot account={a()} size={props.rail ? 20 : 16} />}</Show>} />}
      </For>
      <Show when={sourcesToChoose()}>
        <Row label={t('addressBook.thisComputer')} icon={<FolderIcon size={props.rail ? 17 : 16} />} s={{ kind: 'local' }} heading menu={() => groupMenu(null)} />
        <For each={localGroups()}>
          {(g) => (
            <Row
              label={g.name}
              icon={isStarred(g.resource) ? <StarIcon size={16} /> : <TagIcon size={16} />}
              s={{ kind: 'group', id: null, group: g.resource }}
              nested
              menu={() => groupMenu(g)}
            />
          )}
        </For>
      </Show>
    </nav>
  );
}
