import { createSignal } from 'solid-js';
import { cellLines } from './tables';
import { accounts, folderById, noteEdited, selectedFolderId } from '../state';
import { api, errorMessage, events, type Addr, type Attachment, type FileInfo, type ReplyMode, type SendRequest } from '../api';
import { hideToast, showToast } from '../components/Toast';
import { broadcast, closeThisWindow, composeDraftId, isComposeWindow, isSettingsWindow, onBroadcast, openComposeWindow } from './windows';
import { fmtSendAt } from './format';
import { parseMailto } from './mailto';
import { defaultSignature, loadSignatures, withSignature } from './signatures';
import { defaultIdentity, identityById, loadIdentities } from './identities';
import { t } from '../locales';
import { localSetting } from './settings';

// Writing mail happens in compose windows, one per draft (see lib/windows.ts). The main window
// starts them (new message, reply, forward) and shows "Sending… Undo" once one sends; the core
// keeps each draft, saved as it changes and shown in Drafts.

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

export interface ComposeState {
  /** changes when a different message is loaded into the composer (remounts the editor) */
  key: number;
  mode: ComposeMode;
  accountId: number;
  /** sent as this other address of the account; null: its own (undefined: its default, to be
   *  filled in when the window opens) */
  fromIdentity?: number | null;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  /** Cc/Bcc rows shown */
  showCc: boolean;
  subject: string;
  /** the editor's HTML */
  html: string;
  replyingTo: number | null;
  forwarding: number | null;
  /** the original, sent under the new text (Gmail-style quote / forward block); null for new */
  quoteHtml: string | null;
  /** the original's remote pictures may load (allowed in the reader): shown in the quote here */
  quoteRemote?: boolean;
  /** answering inline (lib/quoteBlocks.ts): the original's blocks are in the editor, as
   *  placeholders; their HTML is here, by id, with the original's CSS. `source`: the quote as it
   *  was (for the writing help, and to fold it back). `ids`: its blocks as it came in, in
   *  order (left as they are, it goes out as the plain quote). quoteHtml is null then. */
  inlineQuote?: { blocks: Record<string, string>; css: string; source: string; attribution: string | null; ids?: string[] } | null;
  /** forward: the original's attachments still to send along */
  fwdAttachments: Attachment[];
  /** files attached from disk */
  files?: FileInfo[];
  /** whole messages sent along as .eml attachments (Forward of several) */
  fwdMessages?: { id: number; subject: string; size: number }[];
  /** the user has changed something (only then is it a draft worth keeping or listing) */
  edited?: boolean;
  /** the signature under the text (null: none), and its HTML as it was put in */
  signatureId?: number | null;
  signatureHtml?: string | null;
  /** opened from a draft on the server (written in another app): that message, which goes to
   *  Trash once this one is saved with a change, or sent */
  replaces?: number | null;
  /** Taken back to edit from a message to be sent later (#26): when it was to go (Unix seconds),
   *  offered again. */
  wasFor?: number | null;
  /** Opened, and being taken back still: that message (`takeBack`). It isn't saved or sent until
   *  that's done, or it could go out twice. */
  takingBack?: number | null;
  /** Opened again by Undo, or after it couldn't be sent: no draft to go back to. */
  reopened?: boolean;
  /** A chat's reply box kept as this draft (#164): what's needed to put it back in the box.
   *  Opened in a compose window, it's an ordinary reply from then on (`loadDraft`). */
  chat?: ChatBox;
}

/** What a chat's box holds, beyond what the reply says: its own text (not the HTML), the
 *  pictures pasted, the bubble chosen with Reply and the message the reply answers. */
export interface ChatBox {
  text: string;
  pics: { src: string; width: number; height: number }[];
  answering: { id: number; text: string } | null;
  held: number | null;
}

let keySeq = 0;

/** How long a sent message waits so Undo can take it back (Settings › General › Sending): 0
 *  sends at once. */
export const UNDO_SECONDS = [0, 5, 10, 20, 30] as const;
export const [undoSeconds, setUndoSeconds] = localSetting<number>('send.undoSeconds', (raw) =>
  UNDO_SECONDS.includes(raw as (typeof UNDO_SECONDS)[number]) ? (raw as number) : 10,
);

/** What Enter does in a chat's box (Settings › General › Sending): 'send' sends, Shift+Enter
 *  starting a new line; 'newline' starts a new line, as in the compose window. ⌘↵ / Ctrl+Enter
 *  sends either way. */
export type ChatEnter = 'send' | 'newline';
export const [chatEnter, setChatEnter] = localSetting<ChatEnter>('send.chatEnter', (raw) => (raw === 'newline' ? 'newline' : 'send'));

/** What the core needs to build (save or send) the message this state describes. */
function request(c: ComposeState, draftId: number | null): SendRequest {
  return {
    accountId: c.accountId,
    fromIdentity: c.fromIdentity ?? null,
    to: c.to,
    cc: c.cc,
    bcc: c.bcc,
    subject: c.subject,
    // Top-posting: the new text and the signature, then the original. Answered inline: the
    // text with the original's blocks put in, the signature under the last answer. The quote
    // opened but left as it came: as top-posting, the plain quote.
    html: sentHtml(c),
    attachments: (c.files ?? []).map((f) => f.path),
    replyingTo: c.replyingTo,
    forwarding: c.forwarding,
    forwardAttachments: c.fwdAttachments.map((a) => a.index),
    forwardMessages: (c.fwdMessages ?? []).map((m) => m.id),
    draft: c,
    draftId,
    listed: !!c.edited,
    replaces: c.replaces ?? null,
  };
}

/** The message's HTML as it goes out. */
export function sentHtml(draft: ComposeState): string {
  const c = { ...draft, html: cellLines(draft.html) };
  const q = c.inlineQuote;
  if (!q) return withSignature(c.html, c.signatureHtml) + (c.quoteHtml ?? '');
  const above = untouchedQuote(c.html, q);
  return above != null ? withSignature(above, c.signatureHtml) + q.source : inlineHtml(c.html, c.signatureHtml, q);
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The quote in the editor (opened with •••) left as it came in: its "On … wrote:" and its
 *  blocks in order at the end, nothing written among or after them. Then what's above it (the
 *  answer, as top-posting); else null. */
export function untouchedQuote(html: string, q: NonNullable<ComposeState['inlineQuote']>): string | null {
  if (!q.ids?.length) return null;
  const attr = q.attribution ? `(?:<p>${escRe(q.attribution)}</p>)` : '';
  const blocks = q.ids.map((id) => `<blockquote data-quote-block="${escRe(id)}"></blockquote>`).join('');
  const m = new RegExp(`${attr}${blocks}(?:<p></p>)*$`).exec(html);
  if (!m) return null;
  const above = html.slice(0, m.index);
  // (No other part of it left above, moved there.)
  return /data-quote-block=/.test(above) ? null : above;
}

const BLOCK_RE = /<blockquote data-quote-block="([^"]*)"><\/blockquote>/g;
/** Gmail's quote, as `compose::reply_quote` makes it. */
/** Gmail's quote: its bar is in the style, as other mail programs' styles for a bare
 *  `<blockquote>` don't draw one (Gmail's web view, phone apps). */
export const QUOTE_STYLE = 'margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex';

/** An inline answer as sent: the editor's HTML with each block's placeholder replaced by the
 *  block in Gmail's quote markup (the original's CSS once, ahead of the first), the empty
 *  lines around blocks left out, and the signature under the last answer, before the quote
 *  that follows it. */
export function inlineHtml(html: string, signatureHtml: string | null | undefined, q: NonNullable<ComposeState['inlineQuote']>): string {
  const PH = String.raw`<blockquote data-quote-block="[^"]*"><\/blockquote>`;
  // Empty paragraphs next to a block: an answer started and left.
  // (And at the top: nothing written above the quote.)
  let body = html.replace(new RegExp(String.raw`(?:<p></p>)+(?=${PH})|(?<=${PH})(?:<p></p>)+|^(?:<p></p>)+`, 'g'), '');
  // The signature: before the blocks the message ends with (and their "On … wrote:").
  const attr = q.attribution ? `(?:<p>${q.attribution.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</p>)?` : '';
  const tail = new RegExp(String.raw`${attr}(?:${PH})+(?:<p></p>)*$`).exec(body);
  const at = tail ? tail.index : body.length;
  body = withSignature(body.slice(0, at), signatureHtml) + body.slice(at);
  let css = q.css.trim() ? `<style>${q.css}</style>` : '';
  return body.replace(BLOCK_RE, (_, id: string) => {
    const out = `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">${css}${q.blocks[id] ?? ''}</blockquote>`;
    css = '';
    return out;
  });
}

/** Has the user written anything worth keeping? (A reply opened and closed again hasn't.) */
export function hasContent(c: ComposeState): boolean {
  if (!c.edited) return false;
  const text = c.html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
  // A picture pasted in is something written too.
  return text.length > 0 || /<img\b/i.test(c.html) || c.subject.trim().length > 0 || c.to.length + c.cc.length + c.bcc.length > 0;
}

// ------------------------------------------------------------- main window: starting one

/** Default account for a new message: the folder on screen's, else the first. */
function defaultAccount(): number | null {
  const f = folderById(selectedFolderId());
  return f?.accountId ?? accounts()?.[0]?.id ?? null;
}

/** Save `state` as a new draft and open it in its own window. A new message, reply or forward
 *  gets the account's default signature for it (one reopened keeps what it had). Its id. */
async function openDraftWindow(state: Omit<ComposeState, 'key'>): Promise<number | null> {
  try {
    const ids = await loadIdentities().catch(() => []);
    if (state.fromIdentity === undefined) state = { ...state, fromIdentity: defaultIdentity(state.accountId, ids) };
    if (state.signatureId === undefined) {
      const identity = identityById(state.fromIdentity, ids);
      const sig = defaultSignature(await loadSignatures().catch(() => ({ signatures: [], defaults: [] })), state.accountId, state.mode !== 'new', identity);
      state = { ...state, signatureId: sig?.id ?? null, signatureHtml: sig?.html ?? null };
    }
    const id = await api.saveDraft(null, request({ ...state, key: 0 }, null));
    await openComposeWindow(id);
    return id;
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
    return null;
  }
}

export function newMessage(): void {
  const accountId = defaultAccount();
  if (accountId == null) return;
  void openDraftWindow({
    mode: 'new',
    accountId,
    to: [],
    cc: [],
    bcc: [],
    showCc: false,
    subject: '',
    html: '',
    replyingTo: null,
    forwarding: null,
    quoteHtml: null,
    fwdAttachments: [],
  });
}

/** A new message to these people (the address book's "Write"). */
export function newMessageTo(to: Addr[]): void {
  const accountId = defaultAccount();
  if (accountId == null) return;
  void openDraftWindow({
    mode: 'new',
    accountId,
    to,
    cc: [],
    bcc: [],
    showCc: false,
    subject: '',
    html: '',
    replyingTo: null,
    forwarding: null,
    quoteHtml: null,
    fwdAttachments: [],
  });
}

/** Forward several messages at once: a new message with each attached whole (.eml), from the
 *  account they're in. */
export function forwardAsAttachments(accountId: number, messages: { id: number; subject: string; size: number }[]): void {
  if (!messages.length) return;
  const one = messages.length === 1 ? messages[0]!.subject.trim() : '';
  void openDraftWindow({
    mode: 'new',
    accountId,
    to: [],
    cc: [],
    bcc: [],
    showCc: false,
    subject: one ? `Fwd: ${one.replace(/^(fwd?|fw):\s*/i, '')}` : t('composer.forwardSubject', { count: messages.length }),
    html: '',
    replyingTo: null,
    forwarding: null,
    quoteHtml: null,
    fwdAttachments: [],
    fwdMessages: messages,
  });
}

/** A new message from `accountId` to its own address with `files` attached (Send settings to
 *  myself…, `lib/settingsFile.ts`). */
export async function newMessageToSelf(accountId: number, subject: string, html: string, files: FileInfo[]): Promise<void> {
  const acc = (await api.listAccounts()).find((a) => a.id === accountId);
  if (!acc) return;
  await openDraftWindow({
    mode: 'new',
    accountId,
    to: [{ name: acc.displayName, addr: acc.email }],
    cc: [],
    bcc: [],
    showCc: false,
    subject,
    html,
    replyingTo: null,
    forwarding: null,
    quoteHtml: null,
    fwdAttachments: [],
    files,
  });
}

/** New messages for the mailto: links other programs sent (e.g. a browser's "Email link"). */
export async function takeMailtoLinks(): Promise<void> {
  const accountId = defaultAccount();
  if (accountId == null) return; // left waiting until there's an account
  for (const url of await api.takeMailtoLinks()) {
    const m = parseMailto(url);
    if (!m) continue;
    await openDraftWindow({
      mode: 'new',
      accountId,
      to: m.to,
      cc: m.cc,
      bcc: m.bcc,
      showCc: m.cc.length + m.bcc.length > 0,
      subject: m.subject,
      html: m.html,
      replyingTo: null,
      forwarding: null,
      quoteHtml: null,
      fwdAttachments: [],
    });
  }
}

/** Reply, reply all or forward message `id` (prefilled by the core) in a new compose window. */
export async function startReply(id: number, mode: ReplyMode): Promise<void> {
  try {
    const r = await api.replyContext(id, mode);
    await openDraftWindow({
      mode,
      accountId: r.accountId,
      fromIdentity: r.fromIdentity,
      to: r.to,
      cc: r.cc,
      bcc: [],
      showCc: r.cc.length > 0,
      subject: r.subject,
      html: '',
      replyingTo: r.replyingTo,
      forwarding: r.forwarding,
      quoteHtml: r.quoteHtml,
      quoteRemote: r.remoteAllowed,
      fwdAttachments: r.attachments,
    });
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
  }
}

/** Open an existing draft (from Drafts) in its compose window. */
export function editDraft(draftId: number): void {
  void openComposeWindow(draftId).catch((e) => showToast({ kind: 'error', text: errorMessage(e) }));
}

/** A message to open in the composer: a draft written here, or one in a Drafts folder. */
export function isDraftMessage(m: { draftId: number | null; folderId: number }): boolean {
  return m.draftId != null || folderById(m.folderId)?.role === 'drafts';
}

/** Open a list row's draft (its account from its folder). */
export function openDraftSummary(m: { id: number; draftId: number | null; folderId: number }): void {
  const accountId = folderById(m.folderId)?.accountId;
  if (accountId == null) return;
  void openDraftMessage({ id: m.id, accountId, draftId: m.draftId });
}

/** The body of an HTML message, for the editor (no <html>/<head>, no styles or scripts). */
function bodyHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style, title, meta, link').forEach((e) => e.remove());
  return doc.body.innerHTML.trim();
}

/** Plain text as paragraphs for the editor. */
function textHtml(text: string): string {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/**
 * Open a message in Drafts in the composer. One written here has its draft: that opens. One
 * from the server (written in another app, or on the phone) becomes a draft here, with its
 * recipients, subject, text and attachments; the server's copy goes to Trash once this one is
 * changed and saved, or sent, so Drafts shows one of them. Closed unchanged, nothing happens.
 * `more`: what else is known of it.
 */
export async function openDraftMessage(m: { id: number; accountId: number; draftId: number | null }, more: Partial<ComposeState> = {}): Promise<void> {
  noteEdited(m.id);
  if (m.draftId != null) return editDraft(m.draftId);
  await openOnce(m.id, () => openServerDraft(m, more));
}

/** The draft each message from Drafts was opened as (null: opening now). */
const openedAs = new Map<number, number | null>();

/** Open message `id` from Drafts in the composer, once: asked again, its window comes forward.
 *  (Two windows of one message would become two messages.) */
async function openOnce(id: number, open: () => Promise<number | null>): Promise<void> {
  const had = openedAs.get(id);
  if (had === null) return;
  openedAs.set(id, null);
  let as: number | null = null;
  try {
    if (had !== undefined) {
      const d = (await api.openDraft(had).catch(() => null)) as ComposeState | null;
      // (It may be gone: sent, or thrown away.)
      if (d && (d.replaces === id || d.takingBack === id)) {
        as = had;
        return editDraft(had);
      }
    }
    as = await open();
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
  } finally {
    if (as == null) openedAs.delete(id);
    else openedAs.set(id, as);
  }
}

async function openServerDraft(m: { id: number; accountId: number }, more: Partial<ComposeState>): Promise<number | null> {
  const d = await api.getMessage(m.id, false);
  if (!d) throw new Error(t('composer.draftGone'));
  // Its attachments as files here: they must outlive the server's copy.
  const paths = d.attachments.length ? await api.draftAttachmentFiles(m.id) : [];
  const files = paths.length ? await api.fileInfo(paths) : [];
  const html = d.html ? bodyHtml(d.html) : textHtml(d.text ?? '');
  const bcc = d.bcc ?? [];
  // From the address it was written from, if that's one of the account's others.
  const from = d.from.addr.toLowerCase();
  const ids = await loadIdentities().catch(() => []);
  const fromIdentity = ids.find((i) => i.accountId === m.accountId && i.email.toLowerCase() === from)?.id ?? null;
  return await openDraftWindow({
    mode: 'new',
    accountId: m.accountId,
    fromIdentity,
    to: d.to,
    cc: d.cc,
    bcc,
    showCc: d.cc.length + bcc.length > 0,
    subject: d.subject,
    html,
    replyingTo: null,
    forwarding: null,
    quoteHtml: null,
    fwdAttachments: [],
    files,
    // Its signature, if any, is part of the text already.
    signatureId: null,
    signatureHtml: null,
    replaces: m.id,
    ...more,
  });
}

/** "Sending… Undo" while message `id` waits to go (until `sendAt`); Undo takes it back and
 *  hands its draft to `undone`. Sent at once (Undo is off): no "Sending…" just before "Sent". */
export function sendingToast(id: number, sendAt: number, undone: (draft: unknown) => void): void {
  if (sendAt - Date.now() < 1000) return;
  const toast = showToast({
    kind: 'ok',
    text: t('composer.sending'),
    action: {
      label: t('common.undo'),
      run: () => {
        hideToast(toast);
        void api.cancelSend(id).then(undone, (e) => showToast({ kind: 'error', text: errorMessage(e) }));
      },
    },
    ms: Math.max(1000, sendAt - Date.now()),
  });
}

/** A reply's quote with only `inner` under the attribution, in place of the whole original. */
export function shortQuote(quoteHtml: string, inner: string): string {
  const doc = new DOMParser().parseFromString(quoteHtml, 'text/html');
  const bq = doc.querySelector('div.gmail_quote > blockquote');
  if (!bq) return quoteHtml;
  bq.innerHTML = inner;
  return doc.body.innerHTML;
}

/** A reply to message `id` with this text, as a chat makes one (`quote`: see sendReplyNow). */
async function replyState(id: number, all: boolean, html: string, files: FileInfo[], quote?: string | null): Promise<ComposeState> {
  const mode = all ? 'replyAll' : 'reply';
  const r = await api.replyContext(id, mode);
  return {
    key: 0,
    mode,
    accountId: r.accountId,
    fromIdentity: r.fromIdentity,
    to: r.to,
    cc: r.cc,
    bcc: [],
    showCc: r.cc.length > 0,
    subject: r.subject,
    html,
    replyingTo: r.replyingTo,
    forwarding: null,
    quoteHtml: quote === null ? null : quote ? shortQuote(r.quoteHtml, quote) : r.quoteHtml,
    quoteRemote: r.remoteAllowed,
    fwdAttachments: [],
    files,
    edited: true,
    signatureId: null,
    signatureHtml: null,
  };
}

/** A reply to message `id` (to everyone with `all`) with `html` as its text, sent from where it
 *  is: what Reply makes (the account, the address it came to, the recipients, the quote under
 *  it), without a compose window or a signature. Waits for Undo as Settings says.
 *  `quote`: what to quote of the original, as HTML, in place of all of it; null: no quote under
 *  it (`html` has what it answers). `reaction`: it's a reaction with this emoji (#131), `html`
 *  empty. */
export async function sendReplyNow(
  id: number,
  all: boolean,
  html: string,
  files: FileInfo[] = [],
  quote?: string | null,
  reaction?: string,
  /** The chat's draft of it (#164), deleted as it's sent. */
  draftId: number | null = null,
  /** It's an edit of message `id` (#149): `html` is the new text under a quote of the old. */
  edit = false,
): Promise<{ id: number; sendAt: number }> {
  const c = await replyState(id, all, html, files, quote);
  return api.sendMessage({ ...request(c, draftId), delaySecs: undoSeconds(), reaction: reaction ?? null, ...(edit ? { edit } : {}) });
}

/** Keep a chat's box as draft `draftId` (made when null), the reply it would send (#164): in
 *  Drafts like any draft, and back in the box when the chat is opened again. Returns its id. */
export async function saveChatDraft(
  draftId: number | null,
  id: number,
  all: boolean,
  html: string,
  files: FileInfo[],
  quote: string | null | undefined,
  chat: ChatBox,
): Promise<number> {
  const c: ComposeState = { ...(await replyState(id, all, html, files, quote)), chat };
  return api.saveDraft(draftId, request(c, draftId));
}

/** A chat's draft let go: an ordinary draft in Drafts from now on, which the chat leaves alone
 *  (a reply that didn't go, when something else has been written in the box since). */
export async function letGoChatDraft(draftId: number): Promise<void> {
  const { chat, ...d } = (await api.openDraft(draftId)) as ComposeState;
  if (chat) await api.saveDraft(draftId, request(d, draftId));
}

/** A message taken back (undo, or edit after a failure): back into a compose window. */
export function reopen(draft: unknown): void {
  const d = draft as ComposeState | null;
  if (d && typeof d === 'object' && 'accountId' in d) void openDraftWindow({ ...d, reopened: true });
}

/** Messages to be sent later whose Send now was clicked: until when it can be undone (ms), then
 *  their queue entry once they're on their way (null: not yet). Kept here, not in the bar over the
 *  message, which comes and goes as mail changes. */
const [goingNow, setGoingNow] = createSignal<ReadonlyMap<number, { until: number; qid: number | null }>>(new Map());
export { goingNow };
const nowTimers = new Map<number, { timer: ReturnType<typeof setTimeout>; toast: number }>();

function setGoing(id: number, how: { until: number; qid: number | null } | null) {
  const all = new Map(goingNow());
  if (how) all.set(id, how);
  else all.delete(id);
  setGoingNow(all);
}

/** Send message `id`, to be sent at `sendAt` (Unix seconds), now: after the time to undo, as Send.
 *  Until that's over nothing has changed: it waits for its own time. */
export function sendScheduledNow(id: number, sendAt: number): void {
  if (goingNow().has(id)) return;
  const go = async () => {
    nowTimers.delete(id);
    setGoing(id, { until: 0, qid: null });
    // (Deleted, or gone at its own time, while it could be undone: nothing to do.)
    if (!(await api.scheduled(id).catch(() => true))) return setGoing(id, null);
    try {
      setGoing(id, { until: 0, qid: await api.rescheduleSend(id, null) });
    } catch (e) {
      setGoing(id, null);
      // (Its own time came meanwhile: it went all the same.)
      if (sendAt * 1000 > Date.now()) showToast({ kind: 'error', text: errorMessage(e) });
    }
  };
  const ms = undoSeconds() * 1000;
  if (ms < 1000) return void go();
  setGoing(id, { until: Date.now() + ms, qid: null });
  const toast = showToast({ kind: 'ok', text: t('composer.sending'), action: { label: t('common.undo'), run: () => undoSendNow(id) }, ms });
  nowTimers.set(id, { timer: setTimeout(() => void go(), ms), toast });
}

/** Undo Send now: it waits for its time, as before. */
export function undoSendNow(id: number): void {
  const n = nowTimers.get(id);
  if (!n) return;
  clearTimeout(n.timer);
  hideToast(n.toast);
  nowTimers.delete(id);
  setGoing(id, null);
}

/** Edit message `id`, to be sent at `sendAt` (#26). The composer opens at once and takes it back
 *  (`takeBack`), which takes some seconds for one on the server. */
export async function editScheduled(id: number, folderId: number | undefined, sendAt: number): Promise<void> {
  noteEdited(id);
  await openOnce(id, async () => {
    const it = await api.scheduledDraft(id);
    const d = it.draft as ComposeState | null;
    const more = { edited: false, wasFor: sendAt, replaces: null, takingBack: id };
    if (d && typeof d === 'object' && 'accountId' in d) return openDraftWindow({ ...d, ...more });
    // Written on another computer: from what the server has of it.
    const accountId = folderId == null ? null : folderById(folderId)?.accountId;
    return accountId == null ? null : openServerDraft({ id, accountId }, { ...more, replyingTo: it.replyingTo });
  });
}

if (isComposeWindow) {
  // Quitting: the draft as it is now, not as it was at the last pause in typing.
  void events.onSaveDrafts(async () => {
    await saveNow();
    await api.draftSaved().catch(() => {});
  });
}

/** Sends whose outcome the open chat shows on their bubble, by queue id: no "Sent" toast (the
 *  bubble's "Sending…" becomes its time), and on a failure the handler, when there is one, in
 *  place of the "Couldn't send" toast. The chat lets go of them when it closes. */
export const chatSends = new Map<number, ((message: string | null) => void) | null>();

// The main window only: Settings' window has these events too, and would show each toast again.
if (!isComposeWindow && !isSettingsWindow) {
  // A compose window sent a message (and closed): the undo window plays out here.
  onBroadcast('compose-sent', ({ id, sendAt, later, messageId }) => {
    if (!later) return sendingToast(id, sendAt, reopen);
    const toast = showToast({
      kind: 'ok',
      text: t('sendLater.scheduled', { when: fmtSendAt(sendAt / 1000) }),
      action: {
        label: t('common.undo'),
        run: () => {
          hideToast(toast);
          // (The time it had is offered again.)
          void api.cancelSend(id).then(
            (d) => reopen(d && { ...(d as ComposeState), wasFor: Math.floor(sendAt / 1000), replaces: messageId ?? null }),
            (e) => showToast({ kind: 'error', text: errorMessage(e) }),
          );
        },
      },
      ms: 8000,
    });
  });
  void events.onMessageSent(({ id }) => {
    if (chatSends.delete(id)) return;
    showToast({ kind: 'ok', text: t('composer.sent'), ms: 2500 });
  });
  void events.onSendFailed(({ id, message }) => {
    const shown = chatSends.get(id);
    chatSends.delete(id);
    if (shown) return shown(message);
    showToast({
      kind: 'error',
      text: t('composer.sendFailed', { message: message ?? t('composer.unknownError') }),
      action: {
        label: t('composer.edit'),
        run: () => void api.cancelSend(id).then(reopen, (e) => showToast({ kind: 'error', text: errorMessage(e) })),
      },
    });
  });
}

// ------------------------------------------------------------- compose window: the draft

const [compose, setCompose] = createSignal<ComposeState | null>(null);
export { compose };

/** Load this window's draft. */
export async function loadDraft(): Promise<void> {
  if (composeDraftId == null) return;
  const { reopened, ...was } = (await api.openDraft(composeDraftId)) as ComposeState;
  if (!reopened && (was.edited || was.replaces != null || was.takingBack != null)) opened = was;
  // A chat's draft (#164) is an ordinary reply here: the chat leaves it alone once it's been
  // saved from this window.
  const { chat: _chat, ...d } = was;
  setCompose({ ...d, key: ++keySeq });
  takeBack();
}

/** How taking back this window's message goes: under way, refused (why; it's still scheduled), or
 *  it wasn't there any more (sent, or edited or deleted elsewhere: what's here is a copy). */
const [taking, setTaking] = createSignal<'now' | 'gone' | { failed: string } | null>(null);
export { taking };
let takingDone: Promise<void> = Promise.resolve();
/** Changed since the window opened. */
let changedHere = false;
/** The draft (or scheduled message) this window was opened to edit, as it was: what discarding the
 *  changes goes back to. Null for a message started here. */
let opened: ComposeState | null = null;
/** Whether there's one. */
export const editing = (): boolean => opened != null;
/** Opened to edit one that was scheduled, and taken back. */
let tookBack = false;
/** That one, as it was: scheduled again when the changes are thrown away. */
let asItWas: ComposeState | null = null;

/** Take back the message this window was opened to edit (#26). */
export function takeBack(): void {
  const id = compose()?.takingBack;
  if (id == null || taking() === 'now') return;
  asItWas ??= compose();
  setTaking('now');
  takingDone = (async () => {
    try {
      await api.editScheduled(id);
      // (`edited`: it was written, so closing the window asks about it, and it's in Drafts.)
      setCompose({ ...compose()!, takingBack: null, edited: true, replaces: id });
      setTaking(null);
      tookBack = true;
      await saveNow();
    } catch (e) {
      if (await api.scheduled(id).then((s) => s != null, () => true)) return void setTaking({ failed: errorMessage(e) });
      setCompose({ ...compose()!, takingBack: null, wasFor: null });
      setTaking('gone');
      if (changedHere) await saveNow();
    }
  })();
}

/** The window is on its way out: anything else that would close it waits for how that goes, as
 *  two at once would put a message back twice. */
const [leaving, setLeaving] = createSignal(false);
export { leaving };
let left = false;
export async function leave(how: () => Promise<unknown>): Promise<void> {
  if (left || sending || leaving()) return;
  setLeaving(true);
  try {
    await how();
  } finally {
    setLeaving(false);
  }
}
async function shut(): Promise<void> {
  left = true;
  await closeThisWindow();
}

/** Closing the window: once taking it back is over. Nothing changed in what it was opened to edit:
 *  it's left as it was, scheduled again if it was (true: the window has seen to it, and closes). */
export async function closeUnchanged(): Promise<boolean> {
  await takingDone;
  // (Sent while this waited: that closes it.)
  if (sending) return true;
  if (changedHere) return false;
  if (await putBack()) return true;
  // (One whose time passed, or that was left unscheduled: asked about.)
  if (!opened || compose()?.wasFor) return false;
  await discardChanges();
  return true;
}

/** Close, with what this window was opened to edit as it was then; a message started here is
 *  thrown away. */
export async function discardChanges(): Promise<void> {
  clearTimeout(saveTimer);
  await saving;
  if (await putBack()) return;
  // One from the server that wasn't written here before: the core puts it back.
  if (!opened?.edited || composeDraftId == null) return discardAndClose();
  try {
    if (changedHere) await api.saveDraft(composeDraftId, request(opened, composeDraftId));
  } catch (e) {
    return void showToast({ kind: 'error', text: errorMessage(e) });
  }
  await shut();
}

/** Put the message this window was opened to edit back as it was, scheduled, and close (false: it
 *  wasn't scheduled, or its time has passed). */
async function putBack(): Promise<boolean> {
  const c = compose();
  if (!c) return false;
  if (c.takingBack != null) {
    await discardAndClose();
    return true;
  }
  if (!tookBack || !c.wasFor || c.wasFor * 1000 <= Date.now()) return false;
  return send({ ...asItWas!, takingBack: null, replaces: c.replaces }, c.wasFor);
}

/** The last save, until it's done. */
let saving: Promise<unknown> = Promise.resolve();
/** It's being sent, or has been: not a second time, and no save brings its draft back. */
let sending = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** Saved shortly after the last change (and right away before sending or closing). */
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), 800);
}
export async function saveNow(): Promise<void> {
  clearTimeout(saveTimer);
  const c = compose();
  if (!c || composeDraftId == null || c.takingBack != null || sending || left) return;
  try {
    const save = api.saveDraft(composeDraftId, request(c, composeDraftId));
    saving = save.catch(() => {});
    await save;
  } catch (e) {
    console.warn('saving draft', e);
  }
}

/** Attach files (each once). */
export function addFiles(files: FileInfo[]): void {
  const cur = compose()?.files ?? [];
  const fresh = files.filter((f) => !cur.some((x) => x.path === f.path));
  if (fresh.length) updateCompose({ files: [...cur, ...fresh] });
}

/** Gmail's (and most servers') limit on a message's attachments. */
export const GMAIL_LIMIT = 25 * 1024 * 1024;

/** Total size of everything attached (files and a forward's originals), bytes. */
export function attachedBytes(c: ComposeState): number {
  return (
    (c.files ?? []).reduce((n, f) => n + f.size, 0) +
    c.fwdAttachments.reduce((n, a) => n + a.size, 0) +
    (c.fwdMessages ?? []).reduce((n, m) => n + m.size, 0)
  );
}

export function updateCompose(patch: Partial<ComposeState>): void {
  const c = compose();
  if (!c) return;
  changedHere = true;
  setCompose({ ...c, ...patch, edited: true });
  scheduleSave();
}

/** Queue the message; the window closes and the main window shows "Sending… Undo". `at`: send it
 *  then (#26, Unix seconds). Whether it was. */
export async function send(c: ComposeState, at?: number): Promise<boolean> {
  // It's scheduled still: the bar under the buttons says so.
  if (c.takingBack != null || sending) return false;
  const bad = [...c.to, ...c.cc, ...c.bcc].find((a) => !isAddress(a.addr));
  if (bad) {
    showToast({ kind: 'error', text: t('composer.notAddress', { addr: bad.addr }) });
    return false;
  }
  if (c.to.length + c.cc.length + c.bcc.length === 0) {
    showToast({ kind: 'error', text: t('composer.noRecipients') });
    return false;
  }
  const gmail = accounts()?.find((a) => a.id === c.accountId)?.provider === 'gmail';
  if (gmail && attachedBytes(c) > GMAIL_LIMIT) {
    showToast({ kind: 'error', text: t('composer.gmailLimit') });
    return false;
  }
  clearTimeout(saveTimer);
  sending = true;
  // (A save under way would bring back the draft this deletes.)
  await saving;
  let queued = false;
  try {
    const later = at != null;
    const q = await api.sendMessage({ ...request(c, composeDraftId), delaySecs: undoSeconds(), ...(later ? { sendAt: at * 1000 } : {}) });
    queued = true;
    broadcast('compose-sent', { id: q.id, sendAt: q.sendAt, later, messageId: q.messageId });
    await shut();
    return true;
  } catch (e) {
    if (!queued) {
      sending = false;
      scheduleSave();
    }
    showToast({ kind: 'error', text: errorMessage(e) });
    return false;
  }
}

/** Delete the message, and the one it was opened from, which stays in Trash. */
export async function deleteAndClose(): Promise<void> {
  await takingDone;
  const c = compose();
  if (c?.replaces != null) {
    // (Saved as changed, it takes the other's place, which then isn't put back.)
    if (!c.edited) {
      setCompose({ ...c, edited: true });
      await saveNow();
    }
    setCompose({ ...compose()!, replaces: null });
    await saveNow();
  }
  await discardAndClose();
}

/** Throw the draft away and close. */
export async function discardAndClose(): Promise<void> {
  clearTimeout(saveTimer);
  if (composeDraftId != null) await api.deleteDraft(composeDraftId).catch(() => {});
  await shut();
}

/** One that couldn't be taken back, kept all the same: a draft of its own, beside the message that's
 *  still scheduled. */
export function keepCopy(): void {
  const c = compose();
  if (c?.takingBack != null) setCompose({ ...c, takingBack: null, wasFor: null });
}

/** Keep one that was scheduled as an ordinary draft, and close. */
export async function unscheduleAndClose(): Promise<void> {
  const c = compose();
  if (c) setCompose({ ...c, wasFor: null });
  await saveAndClose();
}

/** Keep the draft (in Drafts) and close. */
export async function saveAndClose(): Promise<void> {
  keepCopy();
  await saveNow();
  await shut();
}

// ------------------------------------------------------------- addresses

/** Plausible single email address (the server has the last word). */
export function isAddress(s: string): boolean {
  return /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(s.trim());
}

/**
 * Addresses typed or pasted into a To/Cc field: "Name <addr>", "addr", or several separated by
 * commas, semicolons or new lines (commas inside quotes belong to the name).
 */
export function parseAddresses(text: string): Addr[] {
  const parts: string[] = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    if (!quoted && !angle && (ch === ',' || ch === ';' || ch === '\n')) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  const out: Addr[] = [];
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    const m = /^(.*?)<([^<>]+)>\s*$/.exec(p);
    if (m) {
      const name = m[1]!.trim().replace(/^"(.*)"$/, '$1').trim();
      out.push({ name: name || null, addr: m[2]!.trim() });
    } else {
      out.push({ name: null, addr: p.replace(/^mailto:/i, '') });
    }
  }
  return out;
}
