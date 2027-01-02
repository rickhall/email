import { batch, createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch, untrack } from 'solid-js';
import { showSenderAddress } from '../lib/addresses';
import { createStore, reconcile } from 'solid-js/store';
import { api, errorMessage, events, type MessageSummary, type ThreadSummary } from '../api';
import { createMessageBody } from '../lib/body';
import { longDate, smartDate } from '../lib/format';
import {
  editedThread,
  FOLLOW_MS,
  accounts,
  conversationScope,
  folderById,
  includeTrash,
  readChangeCount,
  readerThread,
  selectedThreadId,
  selectThread,
  conversationFocus,
  takeConversationFocus,
} from '../state';
import { ChatIcon, ChevronIcon, ForwardIcon, ImageIcon, PaperclipIcon, PencilIcon, ReplyIcon, RoleIcon } from './Icons';
import { renameChat } from './ChatList';
import { ChatView } from './ChatView';
import { chatName, isLocalChat, marksChats, setLocalChat } from '../lib/chats';
import { showToast } from './Toast';
import { chatLike } from '../lib/chat';
import { WhoStrip } from './WhoStrip';
import { AlwaysLoad, Recipients, AttachmentChips, Avatar, BodySkeleton, buildSrcdoc, PlainBody, ReaderEmpty, TrackersBlocked } from './Reader';
import { DRAG } from '../lib/platform';
import { CardActions, HeaderActions, type ActionTarget } from './Actions';
import { pendingSnooze } from './Snooze';
import { searchTag, TagChips, TagDots } from './Tags';
import { runAction } from '../lib/actions';
import { SendState } from './MessageList';
import { AutoHeightFrame } from './AutoHeightFrame';
import { addressMenu } from './AddressMenu';
import { isDraftMessage, openDraftSummary } from '../lib/compose';
import { t } from '../locales';
import { commandFor } from '../lib/shortcuts';
import { isTextInput } from './ShortcutsSheet';
import { InviteCard } from './InviteCard';
import { ScheduledBanner, UnsentBanner } from './Unsent';
import { SettingsBanner, SETTINGS_ATTACHMENT } from './SettingsImport';
import { UnsubscribeButton } from './Unsubscribe';
import { SenderCheckMark } from './SenderCheck';

// ------------------------------------------------------------- auto-height frame

/** Extra CSS for card bodies: compact padding, never scroll inside the frame: the conversation
 * does, down and (for a message wider than the pane) sideways. */
// The message's sides on the card's 18px edge, as the avatar, chips and plain text.
const CARD_FRAME_CSS = 'html{overflow:hidden}body{padding:4px 18px 20px}';


// ------------------------------------------------------------- cards

type Me = { name: string; email: string } | undefined;

function senderLabel(m: MessageSummary, me: Me) {
  if (me && m.fromAddr.toLowerCase() === me.email.toLowerCase()) return t('conversationView.me');
  return m.fromName || m.fromAddr;
}

/** The user's replies to a card that are in Sent, not shown here: how many, and whether the
 *  tab under the card has shown them. */
type Replies = { count: number; shown: boolean; toggle: () => void };

/** The user's replies in Sent to a card, not shown here: a tab hanging from the card onto the
 *  fold under it, over the next card's corner, so it takes no room. It shows them in the fold, under the
 *  card, and hides them again. Not the reply arrow, which an open card's Reply action uses. */
function RepliesTab(props: { r: Replies }) {
  const label = () => (props.r.shown ? t('conversationView.hideReplies', { count: props.r.count }) : t('conversationView.showReplies', { count: props.r.count }));
  return (
    <button
      type="button"
      class="cm-seam conv-nav"
      classList={{ on: props.r.shown }}
      aria-pressed={props.r.shown}
      aria-label={label()}
      title={label()}
      onClick={(e) => {
        e.stopPropagation();
        props.r.toggle();
      }}
    >
      <RoleIcon role="sent" size={12} />
      <Show when={props.r.count > 1}>
        <span class="cm-replies-n">{props.r.count}</span>
      </Show>
      {/* Down to show, up to hide: not only the color says which. */}
      <ChevronIcon size={10} class="cm-seam-chev" />
    </button>
  );
}

/** Replied / forwarded arrows for a message card. */
function Marks(props: { m: MessageSummary }) {
  return (
    <>
      <Show when={props.m.answered}>
        <span class="cm-mark" title={t('messageReader.replied')}>
          <ReplyIcon size={12} />
        </span>
      </Show>
      <Show when={props.m.forwarded}>
        <span class="cm-mark" title={t('messageReader.forwarded')}>
          <ForwardIcon size={12} />
        </span>
      </Show>
    </>
  );
}

function CollapsedCard(props: { m: MessageSummary; me: Me; folderTag?: string; onToggle: () => void }) {
  return (
    <button class="card-msg collapsed cm-toggle conv-nav" classList={{ unread: props.m.unread }} aria-expanded="false" onClick={() => props.onToggle()}>
      <span class="unread-dot" />
      <Avatar name={props.m.fromName} addr={props.m.fromAddr} vouched={props.m.fromVouched} size={28} />
      <span class="cm-from">{senderLabel(props.m, props.me)}</span>
      <span class="cm-snippet">{props.m.snippet ?? ''}</span>
      <Marks m={props.m} />
      <Show when={props.m.hasAttachments}>
        <PaperclipIcon size={13} class="icon cm-clip" />
      </Show>
      <TagDots tags={props.m.tags ?? []} />
      <Show when={props.folderTag}>
        <span class="folder-tag cm-folder">{props.folderTag}</span>
      </Show>
      <SendState m={props.m} class="cm-date" fallback={<span class="cm-date">{smartDate(props.m.date)}</span>} />
    </button>
  );
}

function ExpandedCard(props: { m: MessageSummary; me: Me; folderTag?: string; actions: ActionTarget; onToggle: () => void }) {
  const id = props.m.id;
  const body = createMessageBody(id);
  const detail = () => body.shown()?.d ?? null;
  /** The header, for the strip that stands in for it once scrolled away. */
  let headEl: HTMLElement | undefined;

  // Mark read once the body is actually on screen: once, and only if it wasn't marked read or
  // unread meanwhile (a "Mark as unread" made while it loaded, or after, stands).
  const readAt = readChangeCount();
  let marked = false;
  createEffect(() => {
    if (marked || body.phase() !== 'ready') return;
    marked = true;
    if (untrack(() => props.m.unread) && readChangeCount() === readAt) api.setRead(id, true).catch(() => {});
  });

  return (
    <article class="card-msg expanded" classList={{ unread: props.m.unread }}>
      <WhoStrip
        from={{ name: props.m.fromName || null, addr: props.m.fromAddr }}
        vouched={props.m.fromVouched}
        to={detail()?.to ?? []}
        cc={detail()?.cc ?? []}
        bcc={detail()?.bcc}
        known={!!detail()}
        date={props.m.date}
        head={() => headEl}
        attachments={detail()?.attachments.length ?? 0}
        chips={() => headEl?.parentElement?.querySelector('.cm-att .att-chips')}
        actions={<CardActions target={props.actions} />}
      />
      <header
        ref={headEl}
        class="cm-head cm-toggle conv-nav"
        role="button"
        tabIndex={0}
        aria-expanded="true"
        onClick={() => props.onToggle()}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
            e.preventDefault();
            props.onToggle();
          }
        }}
        title={t('conversationView.collapse')}
      >
        <Avatar name={props.m.fromName} addr={props.m.fromAddr} vouched={props.m.fromVouched} size={36} />
        <div class="cm-head-text">
          <div class="reader-from-line">
            <span class="reader-from-name" onContextMenu={(e) => addressMenu(e, { name: props.m.fromName || null, addr: props.m.fromAddr })}>
              {props.m.fromName || props.m.fromAddr}
            </span>
            <Show when={props.m.fromName && showSenderAddress()}>
              <span class="reader-from-addr" onContextMenu={(e) => addressMenu(e, { name: props.m.fromName || null, addr: props.m.fromAddr })}>
                &lt;{props.m.fromAddr}&gt;
              </span>
            </Show>
            {/* Who it's from, as checked on arrival (#104), as in the reader: its room kept for
                every card. */}
            <SenderCheckMark check={detail()?.id === id ? detail()?.senderCheck : null} spam={detail()?.id === id ? detail()?.spam : null} />
          </div>
          <div class="recips">
            <Show when={detail()} fallback={<span class="recips-label">&nbsp;</span>}>
              {(d) => (
                <>
                  <Recipients to={d().to} cc={d().cc} bcc={d().bcc} known />
                </>
              )}
            </Show>
          </div>
        </div>
        <span class="cm-head-right">
          <span class="cm-head-date">
            <Show when={isDraftMessage(props.m) && !props.m.sendAt}>
              <button
                class="link-btn cm-edit-draft"
                onClick={(e) => {
                  e.stopPropagation();
                  openDraftSummary(props.m);
                }}
              >
                {t('messageReader.editDraft')}
              </button>
            </Show>
            <Marks m={props.m} />
            <TagDots tags={props.m.tags ?? []} />
            <Show when={props.folderTag}>
              <span class="folder-tag cm-folder">{props.folderTag}</span>
            </Show>
            <SendState
              m={props.m}
              class="reader-date"
              fallback={
                <time class="reader-date" dateTime={new Date(props.m.date * 1000).toISOString()}>
                  {longDate(props.m.date)}
                </time>
              }
            />
            {/* Overlays the date on hover/focus: no layout change. */}
            <CardActions target={props.actions} />
          </span>
          {/* A newsletter's (#117): under the date and the card's buttons, at the header's right
              end, by the recipients' line; its room kept for every card. */}
          <UnsubscribeButton messageId={id} detail={detail()} from={{ name: props.m.fromName || null, addr: props.m.fromAddr }} folderId={props.m.folderId} />
        </span>
      </header>
      {/* Under the header; room kept from the summary so nothing shifts when the detail lands. */}
      <Show when={props.m.hasAttachments || (detail()?.attachments.length ?? 0) > 0}>
        <Show when={(detail()?.attachments.length ?? 0) > 0} fallback={<div class="att-chips att-chips-ph cm-att" />}>
          <div class="cm-att">
            <AttachmentChips messageId={id} list={detail()!.attachments} />
          </div>
        </Show>
      </Show>
      {/* Settings mailed to yourself (#94), as in the single message's reader. */}
      <Show when={detail()?.attachments.some((a) => a.name.toLowerCase() === SETTINGS_ATTACHMENT)}>
        <SettingsBanner messageId={id} class="cm-banner" />
      </Show>
      {/* One of ours that couldn't be sent, as in the single message's reader. */}
      <UnsentBanner messageId={id} failed={props.m.sendFailed} class="cm-banner" />
      {/* One to be sent later (#26). */}
      <ScheduledBanner messageId={id} folderId={props.m.folderId} sendAt={props.m.sendAt} class="cm-banner" />
      <Show when={body.shown()?.d.hasRemoteContent && !body.shown()?.remote}>
        <div class="remote-banner cm-banner">
          <ImageIcon size={14} />
          <span>{t('messageReader.remoteBlocked')}</span>
          <span class="dot-sep">·</span>
          <button class="link-btn" onClick={() => body.loadImages()}>
            {t('messageReader.loadImages')}
          </button>
          {/* The user's own mail (Sent, Drafts): no rule for it, as a forward in it is anyone's. */}
          <Show when={!body.shown()?.d.senderOwn}>
            <span class="dot-sep">·</span>
            <AlwaysLoad
              addr={props.m.fromAddr}
              domain={body.shown()?.d.senderDomain ?? null}
              unverified={body.shown()?.d.senderUnverified}
              onPick={(who) => (who === 'domain' ? body.alwaysFromDomain() : body.alwaysFromSender())}
            />
          </Show>
          <TrackersBlocked count={body.shown()?.d.trackers ?? 0} />
        </div>
      </Show>
      <Show when={body.shown()?.d}>{(d) => <Show when={d().invite}>{(i) => <InviteCard detail={d()} invite={i()} class="cm-invite" />}</Show>}</Show>
      <div class="cm-body">
        <Switch>
          <Match when={body.phase() === 'error'}>
            <div class="body-error">
              <div class="body-error-title">{t('messageReader.openFailed')}</div>
              <div class="body-error-sub">{body.error()}</div>
              <button class="btn secondary" onClick={() => body.retry()}>
                {t('messageReader.tryAgain')}
              </button>
            </div>
          </Match>
          <Match when={body.shown()}>
            {(s) => (
              <Show when={s().d.html} fallback={<PlainBody text={s().d.text ?? ''} sender={props.m.fromAddr} messageId={props.m.id} />}>
                {(html) => (
                  <AutoHeightFrame doc={buildSrcdoc(html(), s().remote, CARD_FRAME_CSS)} sender={props.m.fromAddr} messageId={props.m.id} remote={s().remote} marks />
                )}
              </Show>
            )}
          </Match>
          <Match when={true}>
            <BodySkeleton downloading={body.phase() === 'downloading'} />
          </Match>
        </Switch>
      </div>
    </article>
  );
}

// ------------------------------------------------------------- conversation

function ConversationView(props: { thread: ThreadSummary; ref?: (el: HTMLElement) => void }) {
  const thread = props.thread;
  // The whole conversation is loaded (every folder, Trash too), and what's shown is decided
  // here: this folder's messages, those the View options add (All mail, Include Trash), and
  // those revealed by a row. The others are rows where they fall, each revealing its own.
  const [state, setState] = createStore<{
    all: MessageSummary[];
    loaded: boolean;
    error: string | null;
    /** Marked as a chat (on the server; see `chat` for those marked here). */
    chat: boolean;
  }>({ all: [], loaded: false, error: null, chat: false });
  /** Messages revealed by their rows (temporary: resets per conversation and on View changes). */
  const [revealed, setRevealed] = createSignal<ReadonlySet<number>>(new Set());
  const kind = (m: MessageSummary): 'here' | 'other' | 'trash' => {
    if (m.folderId === thread.folderId) return 'here';
    const r = folderById(m.folderId)?.role;
    return r === 'trash' || r === 'junk' ? 'trash' : 'other';
  };
  /** Shown unless hidden by a row: here, or added by the View options. */
  const shownByDefault = (m: MessageSummary) => {
    const k = kind(m);
    return k === 'here' || (k === 'other' && conversationScope() === 'all') || (k === 'trash' && includeTrash());
  };
  /** The messages shown, oldest first. */
  const list = createMemo(() => state.all.filter((m) => shownByDefault(m) || revealed().has(m.id)));
  /** A row among the cards: Show for hidden messages next to each other, or Hide above ones a
   *  row revealed. Kept (by its messages) so a card or row isn't redrawn when nothing changed. */
  type Row = { row: 'show' | 'hide'; ids: number[]; where: string };
  const rows = new Map<string, Row>();
  const rowFor = (row: 'show' | 'hide', ms: MessageSummary[]): Row => {
    const ids = ms.map((m) => m.id);
    const names = [...new Set(ms.map((m) => folderById(m.folderId)?.displayName ?? t('conversationView.anotherFolder')))];
    const where = names.length === 1 ? names[0]! : t('conversationView.andLast', { list: names.slice(0, -1).join(', '), last: names[names.length - 1]! });
    const key = `${row}:${ids.join(',')}:${where}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { row, ids, where }));
    return r;
  };
  const me = createMemo<Me>(() => {
    const f = folderById(thread.folderId);
    const a = (accounts() ?? []).find((x) => x.id === f?.accountId);
    return a ? { name: a.displayName, email: a.email } : undefined;
  });
  /** The user's own reply, in Sent (not shown here unless revealed). */
  const ownSent = (m: MessageSummary) => {
    const my = me();
    return kind(m) === 'other' && folderById(m.folderId)?.role === 'sent' && !!my && m.fromAddr.toLowerCase() === my.email.toLowerCase();
  };
  /** Cards and rows in date order; and the user's replies in Sent right after a card (in a back-
   *  and-forth, after nearly every one), by that card: the tab under it shows and hides them,
   *  rather than a row of their own. */
  const view = createMemo(() => {
    const out: (MessageSummary | Row)[] = [];
    const replies = new Map<number, { ids: number[]; shown: boolean }>();
    let hidden: MessageSummary[] = [];
    let shown: MessageSummary[] = [];
    /** The card just before a run, when there is one (not a row). */
    const cardBefore = () => {
      const last = out[out.length - 1];
      return last && !('row' in last) ? last : null;
    };
    const endHidden = () => {
      const card = cardBefore();
      if (hidden.length && card && hidden.every(ownSent)) replies.set(card.id, { ids: hidden.map((m) => m.id), shown: false });
      else if (hidden.length) out.push(rowFor('show', hidden));
      hidden = [];
    };
    const endShown = () => {
      const card = cardBefore();
      if (shown.length && card && shown.every(ownSent)) {
        replies.set(card.id, { ids: shown.map((m) => m.id), shown: true });
        out.push(...shown);
      } else if (shown.length) out.push(rowFor('hide', shown), ...shown);
      shown = [];
    };
    for (const m of state.all) {
      if (shownByDefault(m)) {
        endHidden();
        endShown();
        out.push(m);
      } else if (revealed().has(m.id)) {
        endHidden();
        shown.push(m);
      } else {
        endShown();
        hidden.push(m);
      }
    }
    endHidden();
    endShown();
    return { items: out, replies };
  });
  const items = () => view().items;
  /** The replies shown in a card's fold, under it: a bar beside them all, `first` to `last`. */
  const inFold = createMemo(() => {
    const out = new Map<number, { first: boolean; last: boolean }>();
    for (const r of view().replies.values()) if (r.shown) r.ids.forEach((id, i) => out.set(id, { first: i === 0, last: i === r.ids.length - 1 }));
    return out;
  });
  /** A card's replies in Sent, for the tab under it. */
  const repliesOf = (id: number): Replies | undefined => {
    const r = view().replies.get(id);
    if (!r) return undefined;
    // Shown expanded: asked for to be read, and usually one (a row's, often many, come in collapsed).
    const toggle = () => {
      if (!r.shown) for (const id of r.ids) setExpanded(id, true);
      toggleRow({ row: r.shown ? 'hide' : 'show', ids: r.ids, where: '' }, id);
    };
    return { count: r.ids.length, shown: r.shown, toggle };
  };
  /** The messages not shown by default (elsewhere), for the header's Show/Hide them. */
  const elsewhere = createMemo(() => state.all.filter((m) => !shownByDefault(m)).map((m) => m.id));
  const allRevealed = () => elsewhere().every((id) => revealed().has(id));
  function toggleAll() {
    const anchor = captureAnchor();
    setRevealed(allRevealed() ? new Set<number>() : new Set(elsewhere()));
    restoreAnchor(anchor);
  }
  /** Extra bottom space that lets a reveal keep the reader's card exactly in place. */
  const [spacer, setSpacer] = createSignal(0);
  const [expanded, setExpanded] = createStore<Record<number, boolean>>({});
  const [scrollTarget, setScrollTarget] = createSignal<number | null>(null);
  let scrollEl!: HTMLDivElement;
  let token = 0;
  // The chat switch: used (so a load begun before it is out of date), and being saved.
  let chatSwitches = 0;
  let chatSaving = 0;
  let initialized = false;
  const seen = new Set<number>();

  /**
   * The card the user is looking at (the one crossing the upper third of the viewport,
   * else the topmost visible one) and its offset in the viewport.
   */
  function captureAnchor(at?: number): { id: number; offset: number } | null {
    const top = scrollEl.scrollTop;
    // A card asked for (the tab under it clicked): that one stays where it is, and so the tab.
    const asked = at != null ? scrollEl.querySelector<HTMLElement>(`.card-slot[data-mid="${at}"]`) : null;
    if (asked) return { id: at!, offset: asked.offsetTop - top };
    const eye = top + scrollEl.clientHeight / 3;
    const cards = [...scrollEl.querySelectorAll<HTMLElement>('.card-slot')];
    const el =
      cards.find((c) => c.offsetTop <= eye && c.offsetTop + c.offsetHeight > eye) ??
      cards.find((c) => c.offsetTop + c.offsetHeight > top);
    return el ? { id: Number(el.dataset.mid), offset: el.offsetTop - top } : null;
  }
  function restoreAnchor(a: { id: number; offset: number } | null) {
    if (!a) return;
    let el = scrollEl.querySelector<HTMLElement>(`[data-mid="${a.id}"]`);
    if (!el) {
      // The anchor card itself was hidden: keep the next card that's still there in place.
      el = [...scrollEl.querySelectorAll<HTMLElement>('.card-slot')].find((x) => x.offsetTop >= a.offset + scrollEl.scrollTop) ?? null;
    }
    if (!el) return;
    const want = el.offsetTop - a.offset;
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    // Not enough content below to scroll that far: grow a bottom spacer instead of letting
    // the card jump (stays until another conversation is opened).
    if (want > max) setSpacer((h) => h + Math.ceil(want - max));
    scrollEl.scrollTop = want;
  }

  let waited = false;
  async function load() {
    const my = ++token;
    const switched = chatSwitches;
    try {
      const view = await api.getThread(thread.id, thread.folderId, 'all', true);
      if (my !== token) return;
      const all = view.messages;
      // The core reports folderId = this folder for every message still in it. None left
      // (archived/deleted elsewhere) → the conversation left this folder: blank the reader,
      // regardless of reveals or All mail / Include Trash (those only add other folders).
      if (!all.some((m) => m.folderId === thread.folderId)) {
        // (A draft being edited: what takes its place opens in a moment.)
        if (!waited && editedThread(thread.id)) {
          waited = true;
          setTimeout(() => void refresh(), FOLLOW_MS);
          return;
        }
        if (selectedThreadId() === thread.id) selectThread(null);
        return;
      }
      waited = false;
      batch(() => {
        setState('all', reconcile(all, { key: 'id' }));
        // Not from a load that began before the switch was last used, or while it's being saved:
        // that would turn it back for a moment.
        if (switched === chatSwitches && !chatSaving) setState('chat', view.chat);
        setState('loaded', true);
        setState('error', null);
      });
      // Shown as a chat from before the keyword (remembered here), its server keeping keywords:
      // marked there now, so it's one on every device and in Chats.
      if (!view.chat && isLocalChat(thread.id) && marksChats(thread.folderId)) {
        setState('chat', true);
        api.setChat(thread.id, true).then(() => setLocalChat(thread.id, false), () => {});
      }
      // Opened (and expanded) as they'd be shown: hidden ones come in collapsed when revealed.
      const list = all.filter(shownByDefault);
      if (!initialized) {
        initialized = true;
        const newest = list[list.length - 1];
        // One message asked for (a search result kept, a notification): that one, not the newest.
        const asked = takeConversationFocus(thread.id);
        const focus = asked != null && list.some((m) => m.id === asked) ? asked : null;
        const open: Record<number, boolean> = {};
        for (const m of all) seen.add(m.id);
        for (const m of list) if (m.unread) open[m.id] = true;
        if (focus != null) open[focus] = true;
        else if (newest) open[newest.id] = true;
        setExpanded(reconcile(open));
        const target = focus != null ? list.find((m) => m.id === focus) : (list.find((m) => m.unread) ?? newest);
        setScrollTarget(target?.id ?? null);
      } else {
        // New arrivals while open: expand them if unread (and shown).
        for (const m of all) {
          if (!seen.has(m.id)) {
            seen.add(m.id);
            if (m.unread && shownByDefault(m)) setExpanded(m.id, true);
          }
        }
      }
    } catch (e) {
      if (my !== token) return;
      setState('error', errorMessage(e));
    }
  }
  void load();

  /** Show or hide a row's messages, there; the card being read (or `at`, whose replied arrow was
   *  clicked) stays still, and with the
   *  keyboard on the row, the focus goes to the row that stands there after (Hide, or Show). */
  function toggleRow(r: Row, at?: number) {
    const keep = !!document.activeElement?.closest('.reveal-row');
    const anchor = captureAnchor(at);
    setRevealed((cur) => {
      const next = new Set(cur);
      for (const id of r.ids) {
        if (r.row === 'show') next.add(id);
        else next.delete(id);
      }
      return next;
    });
    restoreAnchor(anchor);
    if (keep) {
      const other = r.row === 'show' ? 'hide' : 'show';
      scrollEl?.querySelector<HTMLElement>(`[data-reveal="${other}"][data-run="${r.ids.join(',')}"] .conv-nav`)?.focus({ preventScroll: true });
    }
  }
  const folderTag = (m: MessageSummary) => (m.folderId !== thread.folderId ? folderById(m.folderId)?.displayName : undefined);
  const metaText = () => {
    let s = t('conversationView.messages', { count: list().length });
    if (conversationScope() === 'all') s += t('conversationView.allMail');
    if (includeTrash()) s += t('conversationView.inclTrash');
    return s;
  };

  // Options changed: what's revealed by rows goes, and the default expansion is applied again.
  createEffect(
    on(
      [conversationScope, includeTrash],
      () => {
        setRevealed(new Set<number>());
        initialized = false;
        seen.clear();
        void load();
      },
      { defer: true },
    ),
  );

  // Asked for while this conversation is already open.
  createEffect(
    on(
      conversationFocus,
      () => {
        if (!state.loaded) return; // the first load takes it
        const id = takeConversationFocus(thread.id);
        if (id == null || !list().some((m) => m.id === id)) return;
        setExpanded(id, true);
        setScrollTarget(id);
      },
      { defer: true },
    ),
  );

  // Scroll the first relevant card into view once, after it's rendered.
  createEffect(() => {
    const id = scrollTarget();
    if (id == null) return;
    // A chat opens at the newest, and keeps there (ChatView): not the cards' place.
    if (untrack(chat)) {
      setScrollTarget(null);
      return;
    }
    requestAnimationFrame(() => {
      const el = scrollEl.querySelector<HTMLElement>(`[data-mid="${id}"]`);
      const first = list()[0];
      if (!el || first?.id === id) scrollEl.scrollTop = 0;
      else scrollEl.scrollTop = Math.max(0, el.offsetTop - 16);
      setScrollTarget(null);
    });
  });

  // Live updates: our folder or any folder the conversation touches.
  let refetchTimer: ReturnType<typeof setTimeout> | undefined;
  const unlistenP = events.onMessagesChanged(({ folderIds }) => {
    // (Its account's Drafts too, and where sent mail is (All Mail on Gmail): a first reply to it
    // written elsewhere, as by an AI app, or sent from another device.)
    const ours = (id: number) => {
      const f = folderById(id);
      return !!f && ['drafts', 'sent', 'all'].includes(f.role ?? '') && f.accountId === folderById(thread.folderId)?.accountId;
    };
    const touched = folderIds.includes(thread.folderId) || state.all.some((m) => folderIds.includes(m.folderId)) || folderIds.some(ours);
    if (!touched) return;
    clearTimeout(refetchTimer);
    refetchTimer = setTimeout(() => void refresh(), 80);
  });
  // Reloads for changes: one at a time. A change during one is caught by a reload right after
  // it, never by dropping it (a sync reporting changes faster than a load takes, as after days
  // away, would otherwise keep the conversation as it was).
  let refreshing = false;
  let refreshAgain = false;
  async function refresh() {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      await load();
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        void refresh();
      }
    }
  }
  // A change while subscribing (a round trip, with the first load already under way) would be
  // missed: load again once listening.
  void unlistenP.then(() => void load());
  onCleanup(() => {
    token++;
    clearTimeout(refetchTimer);
    void unlistenP.then((un) => un());
  });

  // Header actions: read/unread, tags and snooze act on every message being viewed (revealed
  // ones too); archive, delete, move and spam only on those in the folder being viewed (a look
  // at mail revealed from Trash or elsewhere doesn't take it along). Reply, Reply all and
  // Forward start from the newest message that's mail (not a draft, not in Trash or Spam; where
  // all of it is, as looked at in Trash, the newest there); Star is the newest's.
  const headerTarget = (): ActionTarget | null => {
    if (!state.loaded || list().length === 0) return null;
    const newest = list()[list().length - 1]!;
    const role = (m: MessageSummary) => folderById(m.folderId)?.role;
    const mail = list().filter((m) => !isDraftMessage(m)).reverse();
    const replyTo = mail.find((m) => role(m) !== 'trash' && role(m) !== 'junk') ?? mail[0] ?? null;
    const here = list().filter((m) => m.folderId === thread.folderId).map((m) => m.id);
    return {
      ids: list().map((m) => m.id),
      removeIds: here.length ? here : undefined,
      folderId: thread.folderId,
      anyUnread: list().some((m) => m.unread),
      starId: newest.id,
      replyId: replyTo?.id ?? null,
      replyMessage: replyTo ? { subject: replyTo.subject, size: replyTo.size ?? 0 } : undefined,
      starred: newest.flagged,
      advance: true,
      tagSets: list().map((m) => m.tags ?? []),
      snoozedUntil: pendingSnooze(list()),
      conversation: { replyFrom: replyTo ? replyTo.fromName || replyTo.fromAddr : null },
    };
  };
  /** One card's own actions; it advances only when that message is the last one here. */
  const cardTarget = (m: MessageSummary): ActionTarget => ({
    ids: [m.id],
    folderId: thread.folderId,
    anyUnread: m.unread,
    starId: m.id,
    replyId: m.id,
    replyMessage: { subject: m.subject, size: m.size ?? 0 },
    starred: m.flagged,
    advance: m.folderId === thread.folderId && !list().some((x) => x.id !== m.id && x.folderId === thread.folderId),
    tagSets: [m.tags ?? []],
    snoozedUntil: pendingSnooze([m]),
  });

  const subject = () => list()[0]?.subject || thread.subject || t('common.noSubject');

  // As a chat (#131): every message of the conversation but those in Trash or Spam, and drafts.
  const chat = () => state.chat || isLocalChat(thread.id);
  /** The user's own name for the chat, in the subject's place (opened from Chats, from the start). */
  const name = () => (chat() || !state.loaded ? chatName(thread.id) : null);
  /** The switch: marked on the server (it shows at once; back as it was if that fails), or here. */
  async function setChat(on: boolean) {
    if (!marksChats(thread.folderId)) return setLocalChat(thread.id, on);
    setLocalChat(thread.id, false);
    setState('chat', on);
    chatSwitches++;
    chatSaving++;
    try {
      await api.setChat(thread.id, on);
    } catch (e) {
      setState('chat', !on);
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      chatSaving--;
      chatSwitches++;
    }
  }
  const chatMessages = createMemo(() =>
    state.all.filter((m) => {
      const role = folderById(m.folderId)?.role;
      return role !== 'trash' && role !== 'junk' && !isDraftMessage(m);
    }),
  );
  /** Its drafts written here, newest first: the chat's own box is one (#164). */
  const chatDraftIds = createMemo(() =>
    state.all
      .filter((m) => m.draftId != null)
      .sort((a, b) => b.date - a.date)
      .map((m) => m.draftId!),
  );
  /** Its drafts, whoever wrote them (a compose window, an AI app, another device): the chat shows
   *  those its box doesn't hold. Not one to be sent later. */
  const chatDrafts = createMemo(() =>
    state.all.filter((m) => {
      const role = folderById(m.folderId)?.role;
      return role !== 'trash' && role !== 'junk' && isDraftMessage(m) && !m.sendAt;
    }),
  );
  /** It reads like one: the switch suggests it. */
  const chatSuggested = createMemo(() => state.loaded && !chat() && chatLike(chatMessages().map((m) => m.fromAddr)));
  /** The header (collapsed card or expanded card's head) of message `id`, to give the focus. */
  const headerOf = (id: number) => scrollEl?.querySelector<HTMLElement>(`.card-slot[data-mid="${id}"] .cm-toggle`);
  /** Expand or collapse a message; with the keyboard on its header, the focus stays there. */
  const toggle = (id: number) => {
    const keep = document.activeElement?.closest('.card-slot')?.getAttribute('data-mid') === String(id);
    setExpanded(id, (v) => !v);
    if (keep) queueMicrotask(() => headerOf(id)?.focus({ preventScroll: true }));
  };
  const setAll = (open: boolean) => batch(() => list().forEach((m) => setExpanded(m.id, open)));

  // The keyboard among the messages: Enter in the reader goes onto the header of the message
  // in view, ↑/↓ then move between headers (Enter/Space expand or collapse, on the header), Esc
  // goes back to scrolling;
  // the expand/collapse-all key (a toggle) works anywhere while the conversation is shown.
  function onReaderKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    if (target === scrollEl && e.key === 'Enter') {
      const id = captureAnchor()?.id ?? list()[0]?.id;
      const h = id != null ? headerOf(id) : null;
      if (h) {
        e.preventDefault();
        h.focus();
      }
      return;
    }
    // Esc on a message: back to scrolling the reader (and Esc there, back to the list).
    if (e.key === 'Escape' && target.classList.contains('conv-nav') && !e.shiftKey) {
      e.preventDefault();
      scrollEl.focus({ preventScroll: true });
      return;
    }
    // The messages' headers and the Show/Hide rows among them, in screen order.
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && target.classList.contains('conv-nav')) {
      const heads = [...scrollEl.querySelectorAll<HTMLElement>('.conv-nav')];
      const next = heads[heads.indexOf(target) + (e.key === 'ArrowDown' ? 1 : -1)];
      e.preventDefault();
      if (next) {
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  function onGlobalKey(e: KeyboardEvent) {
    if (e.defaultPrevented || isTextInput(e.target) || document.querySelector('.modal-backdrop')) return;
    if (commandFor(e) === 'expand-all') {
      // Any collapsed: open them all; all open: close them all.
      e.preventDefault();
      setAll(list().some((m) => !expanded[m.id]));
    }
  }
  window.addEventListener('keydown', onGlobalKey);
  onCleanup(() => window.removeEventListener('keydown', onGlobalKey));

  return (
    <div class="conv-view">
      {/* Subject stays put; only the cards below scroll. */}
      <header class="conv-head reader-band" data-tauri-drag-region={DRAG}>
        {/* The subject, and the switch to see the conversation as a chat (#131) on its right. A
            chat's can be the user's own name for it. */}
        <div class="conv-title" data-tauri-drag-region={DRAG}>
          <h1 class="reader-subject" title={name() ? t('chat.subjectIs', { subject: subject() }) : subject()}>
            {name() ?? subject()}
          </h1>
          <Show when={chat()}>
            <button class="icon-btn chat-rename" title={t('chat.rename')} aria-label={t('chat.rename')} onClick={() => renameChat({ id: thread.id, subject: subject(), chatName: name() })}>
              <PencilIcon size={15} />
            </button>
          </Show>
          <button
            class="chat-switch"
            classList={{ on: chat(), suggest: chatSuggested() }}
            role="switch"
            aria-checked={chat()}
            title={chat() ? t('chat.offTitle') : chatSuggested() ? t('chat.suggestTitle') : t('chat.onTitle')}
            onClick={() => void setChat(!chat())}
          >
            <ChatIcon size={15} />
            <span>{t('chat.switch')}</span>
            <span class="chat-track" aria-hidden="true" />
          </button>
        </div>
        <div class="conv-meta" data-tauri-drag-region={DRAG}>
          <span class="conv-count" data-tauri-drag-region={DRAG}>
            <Show when={state.loaded} fallback={<>&nbsp;</>}>
              <span class="conv-count-text">{metaText()}</span>
              {/* What the conversation has elsewhere (Sent, Trash…), all shown or hidden at once;
                  as wide as its longer label, so nothing after it moves. */}
              <Show when={elsewhere().length > 0}>
                <button class="link-btn conv-all" onClick={toggleAll}>
                  <span classList={{ gone: allRevealed() }}>{t('conversationView.showAllHidden', { count: elsewhere().length })}</span>
                  <span classList={{ gone: !allRevealed() }}>{t('conversationView.hideAllHidden')}</span>
                </button>
              </Show>
            </Show>
          </span>
          <Show when={headerTarget()}>
            {(x) => (
              <TagChips
                tags={[...new Set(x().tagSets.flat())]}
                onRemove={(k) =>
                  void runAction({ kind: 'tag', keyword: k, on: false }, { ids: x().ids.filter((_, i) => x().tagSets[i]?.includes(k)), folderId: x().folderId, advance: false })
                }
                onOpen={searchTag}
              />
            )}
          </Show>
          <HeaderActions target={headerTarget()} />
        </div>
      </header>
      <Show when={chat() && state.loaded} fallback={cards()}>
        <ChatView threadId={thread.id} messages={chatMessages()} me={me()} here={thread.folderId} actions={cardTarget} onSent={() => void refresh()} draftIds={chatDraftIds()} drafts={chatDrafts()} ref={props.ref} />
      </Show>
    </div>
  );
  function cards() {
    return (
      <div class="conv-scroll" ref={(el) => { scrollEl = el; props.ref?.(el); }} tabIndex={-1} onKeyDown={onReaderKey}>
      <div class="conv-cards">
        <Show when={state.error && !state.loaded}>
          <div class="body-error">
            <div class="body-error-title">{t('conversationView.loadFailed')}</div>
            <div class="body-error-sub">{state.error}</div>
            <button class="btn secondary" onClick={() => void load()}>
              {t('messageReader.tryAgain')}
            </button>
          </div>
        </Show>
        <Show when={!state.loaded && !state.error}>
          <div class="card-msg expanded">
            <BodySkeleton downloading={false} />
          </div>
        </Show>
        <For each={state.loaded ? items() : []}>
          {(it) =>
            'row' in it ? (
              <div class="reveal-row" classList={{ 'reveal-hide': it.row === 'hide' }} data-reveal={it.row} data-run={it.ids.join(',')}>
                <Show
                  when={it.row === 'show'}
                  fallback={
                    <button class="link-btn conv-nav" onClick={() => toggleRow(it)}>
                      {t('conversationView.hide', { count: it.ids.length, where: it.where })}
                    </button>
                  }
                >
                  <span class="reveal-dots" aria-hidden="true">⋯</span>
                  <span class="reveal-text">
                    {t('conversationView.hiddenIn', { count: it.ids.length, where: it.where })}
                  </span>
                  <button class="link-btn conv-nav" onClick={() => toggleRow(it)}>
                    {t('conversationView.show')}
                  </button>
                </Show>
              </div>
            ) : (
              <div
                class="card-slot"
                classList={{ 'has-seam': !!repliesOf(it.id), 'in-fold': inFold().has(it.id), 'fold-first': !!inFold().get(it.id)?.first, 'fold-last': !!inFold().get(it.id)?.last }}
                data-mid={it.id}
              >
                <Show
                  when={expanded[it.id]}
                  fallback={<CollapsedCard m={it} me={me()} folderTag={folderTag(it)} onToggle={() => toggle(it.id)} />}
                >
                  <ExpandedCard m={it} me={me()} folderTag={folderTag(it)} actions={cardTarget(it)} onToggle={() => toggle(it.id)} />
                </Show>
                {/* After its card, so it's next on the arrow path (conv-nav), where a row would be. */}
                <Show when={repliesOf(it.id)}>{(r) => <RepliesTab r={r()} />}</Show>
              </div>
            )
          }
        </For>
        <div class="conv-spacer" style={{ height: `${spacer()}px` }} aria-hidden="true" />
      </div>
      </div>
    );
  }
}

export function ConversationReader(props: { ref?: (el: HTMLElement) => void }) {
  return (
    <section class="reader conv" aria-label={t('conversationView.label')}>
      <Show when={readerThread()} keyed fallback={<ReaderEmpty />}>
        {(t) => <ConversationView thread={t} ref={props.ref} />}
      </Show>
    </section>
  );
}
