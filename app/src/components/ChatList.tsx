import { createMemo, createSignal, For, Show } from 'solid-js';
import { errorMessage, type Addr, type ThreadSummary } from '../api';
import { t } from '../locales';
import { chatAccount, chats, nameChat } from '../lib/chats';
import { smartDate } from '../lib/format';
import { chatsAccount, selectedThreadId, selectThread } from '../state';
import { promptDialog } from './Actions';
import { Avatar } from './Avatar';
import { openContextMenu } from './ContextMenu';
import { selectedRowVars } from './MessageList';

// Chats (#131): every conversation shown as a chat, from every account (or the one picked in the
// sidebar), the newest first, in place of the folder's list. A chat is a conversation: several
// with the same people are told apart by their subjects, or the user's own names for them. They
// stay in their folders too.

/** A subject without its "Re:", "Fwd:" (and other languages'), which every reply adds. */
export const bareSubject = (s: string) => s.replace(/^\s*(?:(?:re|fw|fwd|aw|sv|vs|antw|wg|tr)\s*(?:\[\d+\])?\s*:\s*)+/i, '').trim();

/** Ask for the user's own name for a chat. Its subject, or nothing: no name, so its subject shows. */
export function renameChat(c: Pick<ThreadSummary, 'id' | 'subject' | 'chatName'>): void {
  const subject = bareSubject(c.subject);
  promptDialog({
    title: t('chat.renameTitle'),
    text: t('chat.renameText'),
    label: t('folderMenu.name'),
    ok: t('folderMenu.renameButton'),
    value: c.chatName || subject,
    whenEmpty: subject || t('common.noSubject'),
    submit: async (v) => {
      const name = v.trim();
      try {
        await nameChat(c.id, name === subject ? '' : name);
        return null;
      } catch (err) {
        return errorMessage(err);
      }
    },
  });
}

const nameOf = (a: Addr) => a.name || a.addr;
const firstName = (a: Addr) => (a.name || a.addr).split(/[\s@]/)[0];

/** Who a chat is with: the other person's picture, or two of the others', one over the other.
 *  Never the user's own (with no one else in it, the newest message's writer). */
function ChatPics(props: { c: ThreadSummary }) {
  const who = () => (props.c.members.length ? props.c.members : [props.c.latestFrom]);
  const vouched = (a: Addr) => a.addr.toLowerCase() === props.c.fromAddr?.toLowerCase() && props.c.fromVouched;
  return (
    <div class="chat-list-pics" classList={{ group: who().length > 1 }} aria-hidden="true">
      <Show when={who().length > 1} fallback={<Avatar name={who()[0]!.name} addr={who()[0]!.addr} size={40} vouched={vouched(who()[0]!)} lazy />}>
        <Avatar name={who()[0]!.name} addr={who()[0]!.addr} size={27} vouched={vouched(who()[0]!)} lazy />
        <Avatar name={who()[1]!.name} addr={who()[1]!.addr} size={27} vouched={vouched(who()[1]!)} lazy />
      </Show>
    </div>
  );
}

/** What Enter or a double-click on a chat does (the app's: into the chat), set once by `App`,
 *  so the list works the same in the sidebar. */
let opener = () => {};
export const setChatOpener = (f: () => void) => (opener = f);

/** Every chat (or one account's), in the list pane, or (`aside`) in the sidebar's place when
 *  they're all in one account, so there's no account to choose. */
export function ChatList(props: { aside?: boolean }) {
  const shown = createMemo(() => {
    const a = chatsAccount();
    return a == null ? chats() : chats().filter((c) => chatAccount(c) === a);
  });
  let el!: HTMLDivElement;
  const [focused, setFocused] = createSignal(false);
  const rowOf = (id: number) => el?.querySelector<HTMLElement>(`.chat-list-row[data-tid="${id}"]`);
  const pick = (c: ThreadSummary) => {
    selectThread(c);
    rowOf(c.id)?.scrollIntoView({ block: 'nearest' });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const list = shown();
    const at = list.findIndex((c) => c.id === selectedThreadId());
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = list[Math.max(0, Math.min(list.length - 1, at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) pick(next);
    } else if (e.key === 'Enter' && at >= 0) {
      e.preventDefault();
      opener();
    }
  };
  return (
    <div
      class="chat-list"
      classList={{ 'chat-list-side': !!props.aside }}
      ref={el}
      tabIndex={0}
      role="listbox"
      aria-label={t('chat.chats')}
      onKeyDown={onKeyDown}
      onFocusIn={() => setFocused(true)}
      onFocusOut={(e) => setFocused(el.contains(e.relatedTarget as Node | null))}
    >
      <Show when={shown().length > 0} fallback={<p class="chat-list-empty">{t('chat.noChats')}</p>}>
        <For each={shown()}>
          {(c) => (
            <div
              class="chat-list-row"
              classList={{ selected: selectedThreadId() === c.id, unread: c.unread }}
              // The selected one's colors set here, as the message list's are (see `selectedRowVars`).
              style={selectedRowVars(selectedThreadId() === c.id, focused())}
              data-tid={c.id}
              role="option"
              aria-selected={selectedThreadId() === c.id}
              onClick={() => pick(c)}
              onDblClick={() => opener()}
              onContextMenu={(e) => openContextMenu(e, [{ label: t('chat.rename'), run: () => renameChat(c) }], e.currentTarget)}
            >
              <ChatPics c={c} />
              <div class="chat-list-text">
                {/* What it's about first (the user's own name for it, if it has one), then who
                    it's with, then what was said last (and by whom: the user, or which of the
                    others when there are several). */}
                <div class="chat-list-top">
                  <span class="chat-list-subject" title={c.chatName ? t('chat.subjectIs', { subject: bareSubject(c.subject) || t('common.noSubject') }) : undefined}>
                    {c.chatName || bareSubject(c.subject) || t('common.noSubject')}
                  </span>
                  <span class="chat-list-date">{smartDate(c.date)}</span>
                </div>
                <div class="chat-list-people">{c.members.map(nameOf).join(', ') || nameOf(c.latestFrom)}</div>
                <div class="chat-list-bottom">
                  <span class="chat-list-snippet">
                    {(() => {
                      const mineLast = !c.members.some((m) => m.addr.toLowerCase() === c.latestFrom.addr.toLowerCase());
                      const who = mineLast ? t('chat.you') : c.members.length > 1 ? firstName(c.latestFrom) : null;
                      return who ? <span class="chat-list-who">{t('chat.lastFrom', { name: who })} </span> : null;
                    })()}
                    {c.snippet ?? ''}
                  </span>
                  <span class="chat-list-dot" aria-hidden="true" />
                </div>
              </div>
            </div>
          )}
        </For>
      </Show>
    </div>
  );
}
