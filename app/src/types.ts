// Types mirror src/api-contract.md exactly. All JSON is camelCase, timestamps are unix seconds.

export type Provider = 'gmail' | 'outlook' | 'imap';

export interface Account {
  id: number;
  email: string;
  displayName: string;
  provider: Provider;
  /** how it signs in: a password (kept in the keychain) or Microsoft's sign-in page */
  auth: 'password' | 'microsoft' | 'google';
  /** its server keeps keywords we make up (tags, snooze); null until the first sync tells */
  keywords: boolean | null;
  /** Microsoft: tags and snooze go through Microsoft Graph (the user allowed it) */
  graph: boolean;
  /** Microsoft: its mail through Microsoft Graph, not IMAP (Settings › Accounts › Connection;
   *  takes no mail moved from another account, #107) */
  mailGraph: boolean;
  /** a shared mailbox of another Microsoft account, opened with that account's sign-in: its id;
   *  null: an account of its own */
  sharedOf: number | null;
  /** its marker's letter and colour (a palette name, lib/accountMarks) as the user set them;
   *  null: automatic */
  markLetter: string | null;
  /** its nickname, how the app names it (`accountName`; its marker's letter too), set by the
   *  user; null: its address. Apart from `displayName`, the name its mail is sent under. */
  nickname: string | null;
  markColor: string | null;
  /** muted (#110, its Notifications tab): its counts subdued, Next unread passes it by */
  muted: boolean;
}

/** What exporting an account involves (its dialog). */
export interface ExportPlan {
  messages: number;
  /** not here whole (attachments left on the server, or not downloaded): fetched for it */
  toDownload: number;
  downloadBytes: number;
}
/** An export under way. */
export interface ExportStatus {
  accountId: number;
  done: number;
  total: number;
}
/** How an export ended. */
export interface ExportResult {
  accountId: number;
  /** the folder written (named "… (incomplete)" when stopped) */
  path: string | null;
  written: number;
  /** written without their attachments (couldn't be downloaded) */
  partial: number;
  /** not written (not here, couldn't be downloaded) */
  failed: number;
  cancelled: boolean;
  error: string | null;
}

/** Whether Email opens mailto: links on this system. */
export interface DefaultMail {
  supported: boolean;
  isDefault: boolean;
}

export type FolderRole =
  | 'inbox'
  | 'sent'
  | 'drafts'
  | 'trash'
  | 'junk'
  | 'archive'
  | 'all'
  | 'flagged'
  | 'important'
  | null;

export interface Folder {
  id: number;
  accountId: number;
  path: string[];
  displayName: string;
  role: FolderRole;
  selectable: boolean;
  total: number;
  unread: number;
  syncedCount: number;
  /** messages of ours in it that couldn't be sent (Sent's red badge) */
  unsent: number;
  /** messages of ours in it to be sent later (#26) */
  scheduled: number;
}

/** A message of ours to be sent later (#26): its queue entry, as the send events name it (0: it
 *  was written on another computer), and when it goes (Unix seconds). */
export interface Scheduled {
  id: number;
  sendAt: number;
}

/** A message to be sent later, taken back to edit. */
export interface TakenBack {
  /** the composer's state, if it was written on this computer */
  draft: unknown | null;
  /** the message is still in Drafts, as a draft that isn't sent: what's edited replaces it */
  inDrafts: boolean;
  /** the message it answers, for one opened from Drafts */
  replyingTo: number | null;
}

/** Why a message of ours wasn't sent: its queue entry (sendAgain, cancelSend), the reason, and
 *  whether it can go back into the composer. */
export interface Unsent {
  id: number;
  reason: string;
  editable: boolean;
}

/** What empty_folder did: how many messages, and the action, to undo while it waits. */
export interface FolderEmptied extends ActionResult {
  count: number;
}

/** What delete_folder did: not deleted when the folder has more messages than `seen`. */
export interface FolderDeleted {
  deleted: boolean;
  /** messages in it and its subfolders, as the server counts them (deleted for good) */
  messages: number;
  /** it went into Trash, nothing lost (outside Gmail) */
  trashed: boolean;
  /** the folder itself is in Trash (with its subfolders and mail): moveFolder puts it back */
  kept: boolean;
}

export interface MessageSummary {
  id: number;
  folderId: number;
  subject: string;
  fromName: string;
  fromAddr: string;
  date: number;
  snippet: string | null;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  hasBody: boolean;
  /** tag keywords, e.g. ["$label2"] (see TagDef) */
  tags: string[];
  /** replied to (\\Answered, from any client) */
  answered: boolean;
  /** forwarded (Thunderbird's $Forwarded keyword) */
  forwarded: boolean;
  /** our message, waiting to be sent (undo window, or retrying) */
  sending: boolean;
  /** our message, refused by the server: not sent */
  sendFailed: boolean;
  /** our message (a conversation's newest), to be sent later (#26): then, Unix seconds */
  sendAt?: number | null;
  /** a draft being written here (open it in a compose window) */
  draftId: number | null;
  /** snoozed until then (a reminder still to go off), Unix seconds */
  snoozedUntil?: number | null;
  /** Listed in All Mail, Important or Starred: the folder it's otherwise in (shown on its row) */
  elsewhere?: number | null;
  /** its From domain is vouched for (the shown sender's, in a conversation): its domain's picture may show */
  fromVouched?: boolean;
  /** its sender's check failed (#104): forged, so its row is marked */
  senderFailed?: boolean;
  /** a reaction (#131): its emoji (only in a conversation's messages, once its body is in) */
  reaction?: string | null;
  /** the message it replies to (its In-Reply-To), when that's in the conversation: a
   *  reaction's message (only in a conversation's messages) */
  repliesTo?: number | null;
  /** the message here it edits (#149: its Chat-Edit), when that counts: from the same address,
   *  vouched for; an edit of an edit names the message first edited (only in a conversation's
   *  messages, once its body is in) */
  edits?: number | null;
  /** bytes (the whole message, as the server counts it) */
  size?: number;
  /** its recipients (To, then Cc): shown instead of the sender for mail of ours (Sent, Drafts) */
  to?: Addr[];
}

/** Updating itself (app/src-tauri/src/updater.rs). */
export interface UpdateStatus {
  /** this copy updates itself (installed from the GitHub releases) */
  supported: boolean;
  checking: boolean;
  /** the version downloaded, installed on restart */
  ready: string | null;
  /** when it last asked, Unix seconds */
  checked: number | null;
  /** why the last check or download failed */
  error: string | null;
  /** a Flatpak: updated by installing the next one, not by itself */
  flatpak: boolean;
}

export interface Addr {
  name: string | null;
  addr: string;
}

export interface Attachment {
  /** stable position in this message's attachment list (pass back to commands) */
  index: number;
  name: string;
  mime: string;
  /** bytes (estimate when not downloaded yet) */
  size: number;
  /** available locally; otherwise Open/Save fetch it from the server first */
  downloaded: boolean;
  /** false for executable/script types: Save only */
  openable: boolean;
}

export interface MessageDetail {
  id: number;
  subject: string;
  from: Addr;
  to: Addr[];
  cc: Addr[];
  /** only a message of our own has these (a draft, a sent copy) */
  bcc?: Addr[];
  date: number;
  html: string | null;
  text: string | null;
  attachments: Attachment[];
  hasRemoteContent: boolean;
  /** Trackers taken out of its HTML: they never load, whatever's allowed. */
  trackers: number;
  /** The user chose "Load images" for this message before. */
  remoteAllowed: boolean;
  /** The sender's own domain, for "Everyone at …" (null for gmail.com and the like). */
  senderDomain?: string | null;
  /** The account's server checks senders and nothing vouched for this one: "Always load…"
   *  rules don't apply to it. */
  senderUnverified?: boolean;
  /** Whether its sender is who it says (#104), from the account's server's checks on arrival;
   *  null for the user's own mail and where the server's checks can't be told apart (Unknown). */
  senderCheck?: SenderCheck | null;
  /** marked as spam (#104): in a Spam folder, or by a spam filter's headers; a warning only */
  spam?: 'folder' | 'filter' | null;
  /** in the account's own Sent or Drafts: not "unverified", and no sender's or domain's rule loads its images */
  senderOwn?: boolean;
  /** its From domain is vouched for: its domain's picture may show */
  fromVouched?: boolean;
  tags: string[];
  /** How to leave the list it came from, by its List-Unsubscribe headers (#117); null for mail
   *  without them, the user's own, and mail in Trash or Spam. */
  unsubscribe?: UnsubscribeOffer | null;
  /** The meeting invitation it carries, for the card over it. */
  invite?: Invite | null;
}

export type InviteAnswer = 'accepted' | 'tentative' | 'declined';

/** When an event starts or ends: a day (`date`, for its end the last one), a moment (`at`, Unix
 *  seconds), or a time in a zone the invitation doesn't explain (`local` "2026-12-24T10:00",
 *  `zone`; no zone: the same time wherever one is). */
export interface InviteTime {
  date: string | null;
  at: number | null;
  local: string | null;
  zone: string | null;
}

export interface Invite {
  /** `event`: sent for information, nothing to answer; `reply`: a guest's answer to the user's. */
  kind: 'request' | 'cancel' | 'reply' | 'event';
  summary: string;
  start: InviteTime | null;
  end: InviteTime | null;
  location: string | null;
  /** who an answer goes to */
  organizer: Addr | null;
  guests: { name: string | null; addr: string; answer: InviteAnswer | null; optional: boolean }[];
  repeats: 'daily' | 'weekly' | 'monthly' | 'yearly' | null;
  oneOfSeries: boolean;
  answerable: boolean;
  /** what the user answered: their reply in Sent, else what the organizer had */
  answered: InviteAnswer | null;
}

/** Best first: a POST (only with a DKIM signature the account's server checked, covering both
 *  headers), a message to its mailto: address, or its page in the browser. */
export type UnsubscribeMethod = 'oneClick' | 'mailto' | 'link';

export interface UnsubscribeOffer {
  method: UnsubscribeMethod;
  /** its https: address (one-click's, or the page to open) */
  https: string | null;
  /** the addresses its mailto: writes to, all of them */
  mailto: string | null;
  /** its List-Id, which the list is known by (else the sender's address) */
  listId: string | null;
  /** when it was unsubscribed from in this account, Unix seconds */
  unsubscribed: number | null;
}

export interface UnsubscribeOutcome {
  ok: boolean;
  /** why a one-click POST failed */
  failure: 'offline' | 'refused' | 'timeout' | 'failed' | null;
  /** the status the server refused it with */
  status: number | null;
  /** the rest, in English */
  detail: string | null;
  /** a page the app opened in the browser */
  link: string | null;
}

/** A list's mail in the account (Trash and Spam left out), and how much of it was read. */
export interface ListCounts {
  messages: number;
  read: number;
  /** by its List-Id (else by the sender's address) */
  byList: boolean;
}

/**
 * Which of a conversation's messages to show (list summaries and the reader alike):
 * messages in the current folder always; with 'all', also those in any other folder except
 * Trash/Spam; with includeTrash, also those in Trash/Spam.
 */
export type ConversationScope = 'folder' | 'all';

/** A folder list's order: newest first, or by sender / first recipient (A to Z, newest first
 *  within each). The list is grouped by the same thing. */
export type ListSort = 'received' | 'from' | 'to' | 'size';

/** What a folder's list shows: all of it, or only what passes every set condition. `keep`:
 *  shown regardless (those opened since the filter was set, so reading one doesn't take it
 *  away, and every page agrees on the rows). */
export interface ListFilter {
  /** false: unread only; true: read only */
  read?: boolean | null;
  flagged?: boolean;
  attachments?: boolean;
  keep?: number[];
  /** A search of every folder: without what's only in Trash or Spam (see MessagePage.hiddenTrash) */
  hideTrash?: boolean;
}

/** A person in the address book (id 0: not saved yet). */
export interface Card {
  id: number;
  /** the whole name; the core works it out when `first` or `last` changes */
  name: string;
  first: string;
  last: string;
  emails: string[];
  phones: string[];
  /** what each of `emails` and `phones` is, at the same place: Google's names ("work", "homeFax") or the user's own; "" for none */
  emailLabels: string[];
  phoneLabels: string[];
  company: string;
  notes: string;
  /** a Google or Outlook contact of this account (null: kept only here); for a new card, where to make it */
  google?: number | null;
  /** its groups there (Google's `contactGroups/…`, Outlook's `category/…`, see GoogleLink.groups), changed there;
   *  kept only here: `local/…` (`setCardGroup`) */
  groups?: string[];
}

/** What AI apps (MCP clients) may do (Settings › AI apps). */
export interface McpSettings {
  enabled: boolean;
  drafts: boolean;
  organize: boolean;
  delete: boolean;
  send: boolean;
  /** allowed accounts; null: all */
  accounts: number[] | null;
}
export interface McpStatus {
  settings: McpSettings;
  /** the program an MCP client starts, with --mcp */
  command: string;
}
export interface McpConfirm {
  id: number;
  client: string;
  title: string;
  lines: string[];
  body: string | null;
  ok: string;
}
export interface McpActivity {
  client: string;
  tool: string;
  summary: string;
  ok: boolean;
  undoOp: number | null;
  undoSend: number | null;
}
export interface McpLogEntry {
  at: number;
  client: string;
  tool: string;
  summary: string;
  ok: boolean;
}

/** A group in Google Contacts ("label" there): My Contacts, Starred, or one of the user's. Or
 *  an Outlook category. */
export interface ContactGroup {
  /** `contactGroups/…`, `category/…` */
  resource: string;
  name: string;
}
/** An account linked to its Google contacts, or (`kind`) its Outlook ones. */
export interface GoogleLink {
  accountId: number;
  kind: 'google' | 'outlook';
  googleEmail: string;
  /** last good sync, Unix seconds */
  synced: number | null;
  error: string | null;
  count: number;
  /** its groups, in the order shown (My Contacts, Starred, then the user's own by name) */
  groups: ContactGroup[];
  /** what can be done here with its contacts' pictures (missing: anything) */
  photos?: 'any' | 'change' | 'none';
}
/** A value with Google's name for its kind ("Mobile", "Work"; may be empty). */
export interface Labeled {
  value: string;
  label: string;
}
/** A date as Google keeps it (a birthday may have no year). */
export interface ContactDay {
  year: number | null;
  month: number;
  day: number;
}
/** What Google or Outlook has for a contact beyond what the address book edits (shown, edited there). */
export interface ContactDetails {
  /** data: URL */
  photo: string | null;
  title: string;
  department: string;
  nicknames: string[];
  addresses: Labeled[];
  birthday: ContactDay | null;
  /** [date, kind] */
  events: [ContactDay, string][];
  websites: Labeled[];
  relations: Labeled[];
  chat: Labeled[];
  /** The contact in Google Contacts or Outlook on the web. */
  link: string | null;
}
export interface GoogleStatus {
  /** the user's own OAuth client (null: not set) */
  clientId: string | null;
  /** this build has the app's own client: Google sign-in works without the user's */
  builtIn: boolean;
  links: GoogleLink[];
  /** the work accounts that have a company directory, and whether it's searched */
  directories?: { accountId: number; on: boolean }[];
  /** the groups of contacts kept only here (`local/…`) */
  localGroups?: ContactGroup[];
}

/** Someone in a work account's company directory. */
export interface DirectoryPerson {
  id: string;
  name: string;
  first: string;
  last: string;
  email: string;
}

/** Writing help (Claude, with the user's own API key). */
export type AiTask =
  | { kind: 'reply' }
  | { kind: 'compose' }
  | { kind: 'rewrite'; style: 'improve' | 'shorter' | 'longer' | 'formal' | 'friendly' | 'proofread' }
  | { kind: 'translate'; language: string }
  /** a question about a message (`original`: its source) */
  | { kind: 'ask'; question: string };
export interface AiRequest {
  /** "Name <addr>": who's writing */
  me: string;
  subject: string;
  to: string[];
  /** the message replied to or forwarded, as plain text */
  original: string | null;
  /** what's written so far, as plain text */
  draft: string;
  /** the user's own words: what to say, or how */
  instruction: string;
}
export interface AiOutcome {
  /** all of the text (the streamed pieces may still be on their way) */
  text: string;
  refused: boolean;
  truncated: boolean;
  model: string;
}
export interface AiStatus {
  configured: boolean;
  models: string[];
  defaultModel: string;
}

/** Messages from one sender (the sender pane), newest first, each in its folder. */
export interface SenderPage {
  accountId: number;
  name: string;
  addr: string;
  total: number;
  messages: MessageSummary[];
}

/** A signature: a named block put under what's written (above a reply's quote). */
export interface Signature {
  id: number;
  name: string;
  html: string;
}
/** An account's default signatures (null: none). */
export interface SignatureDefaults {
  accountId: number;
  newId: number | null;
  replyId: number | null;
}
export interface Signatures {
  signatures: Signature[];
  defaults: SignatureDefaults[];
}
/** Another address an account sends as (an alias, a catch-all domain's): its own name and
 *  default signatures (null: the account's). */
export interface Identity {
  id: number;
  accountId: number;
  email: string;
  name: string;
  newSignatureId: number | null;
  replySignatureId: number | null;
  isDefault: boolean;
}

/** A run of rows in a sorted list: a sender, a recipient, or (by date, label null) a period. */
export interface ListGroup {
  label: string | null;
  count: number;
}

/** Fields plain (unprefixed) quick-search terms look in; null/empty = all three. */
/** `headers`: every header's name and value; looked in only when asked for (not by null). */
export type SearchField = 'sender' | 'recipients' | 'subject' | 'body' | 'attachments' | 'headers';

/** One conversation as it appears in a folder. */
export interface ThreadSummary {
  /** thread id */
  id: number;
  folderId: number;
  /** subject of the first message in the thread */
  subject: string;
  /** the user's own name for it, in the list of chats only (`set_chat_name`) */
  chatName?: string | null;
  /** sender display names (or addresses), most recent first, unique, max 4 */
  participants: string[];
  /** everyone in it but the user, senders and recipients, each address once, newest first, max 8 */
  members: Addr[];
  /** who wrote the newest message */
  latestFrom: Addr;
  /** the newest one from someone else (ours when all are): the conversation's picture */
  fromAddr?: string;
  /** the newest message's recipients (To, then Cc): shown when all of it is ours */
  to?: Addr[];
  /** messages in the whole conversation (all folders) */
  messageCount: number;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  /** newest message of the thread in this folder */
  date: number;
  snippet: string | null;
  latestMessageId: number;
  /** tags on any selected message of the conversation */
  tags: string[];
  /** the newest message from someone else was replied to / forwarded */
  answered: boolean;
  forwarded: boolean;
  /** the newest message is ours, waiting to be sent / refused by the server */
  sending: boolean;
  sendFailed: boolean;
  /** our message (a conversation's newest), to be sent later (#26): then, Unix seconds */
  sendAt?: number | null;
  /** the latest snooze time among its messages, Unix seconds */
  snoozedUntil?: number | null;
  /** Listed in All Mail, Important or Starred: the folder it's otherwise in (shown on its row) */
  elsewhere?: number | null;
  /** its From domain is vouched for (the shown sender's, in a conversation): its domain's picture may show */
  fromVouched?: boolean;
}

/** get_thread result: the selected messages plus how many the scope hid. */
export interface ThreadView {
  messages: MessageSummary[];
  /** hidden messages in other folders (not Trash/Spam) */
  hiddenOther: number;
  /** hidden messages only in Trash/Spam */
  hiddenTrash: number;
  /** shown as a chat: one of its messages outside Trash and Spam is marked as one (#131) */
  chat: boolean;
}

export interface ThreadPage {
  total: number;
  threads: ThreadSummary[];
}

export type SyncPhase = 'idle' | 'connecting' | 'folders' | 'headers' | 'bodies' | 'error' | 'auth' | 'limited' | 'offline';

export interface SyncStatus {
  accountId: number;
  phase: SyncPhase;
  folderId: number | null;
  done: number;
  total: number;
  message: string | null;
}

export interface AddAccountArgs {
  email: string;
  password: string;
  displayName?: string | null;
  imapHost?: string | null;
  imapPort?: number | null;
  /** the outgoing server, when not the usual one (none: the app tries the usual ones) */
  smtpHost?: string | null;
  smtpPort?: number | null;
}

export interface MessagePage {
  total: number;
  messages: MessageSummary[];
  /** A search with `hideTrash`: how many more it found only in Trash or Spam */
  hiddenTrash?: number;
}

export interface FoldersChangedPayload {
  accountId: number;
}
export interface MessagesChangedPayload {
  folderIds: number[];
}
/** Message `from`, in Drafts, is `to` now, there (in conversation `threadId`): edited, scheduled,
 *  or put back. What showed the one shows the other. */
export interface MessageReplacedPayload {
  from: number;
  to: number;
  folderId: number;
  threadId: number | null;
}

export interface MessageReadyPayload {
  id: number;
}

/** A user action on messages (api-contract `Action`). */
export type Action =
  | { kind: 'archive' }
  | { kind: 'trash' }
  | { kind: 'deleteForever' }
  | { kind: 'move'; targetFolderId: number }
  | { kind: 'spam' }
  | { kind: 'notSpam' }
  | { kind: 'read' }
  | { kind: 'unread' }
  | { kind: 'flag' }
  | { kind: 'unflag' }
  | { kind: 'tag'; keyword: string; on: boolean }
  /** a reminder: at `until` (Unix seconds) back unread at the top of the Inbox; nothing moves now */
  | { kind: 'snooze'; until: number }
  /** cancel the reminder */
  | { kind: 'unsnooze' };
export type ActionKind = Action['kind'];

/** Tag definition. Tags are IMAP keywords on messages (Thunderbird-compatible: $label1..$label5).
 *  `defined: false` = a keyword seen on messages without a definition. */
export interface TagDef {
  keyword: string;
  name: string;
  color: string;
  position: number;
  defined: boolean;
}

/** A message to send, as the composer has it (see compose in lib/compose.ts). */
/** What the actions need about the messages behind several picked rows (`selection_info`). */
export interface SelectionInfo {
  /** the messages (a conversation's: those in the folder), newest first */
  ids: number[];
  anyUnread: boolean;
  allFlagged: boolean;
  tagSets: string[][];
  snoozedUntil: number | null;
  /** bytes, all together */
  size: number;
  /** each message's subject and size, as `ids` */
  subjects: string[];
  sizes: number[];
}

export interface SendRequest {
  /** send as this other address of the account (`Identity`); null: its own */
  fromIdentity?: number | null;
  /** whole messages to send along as .eml attachments (forwarding several at once) */
  forwardMessages?: number[];
  accountId: number;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  subject: string;
  /** body HTML (editor output, plus any quoted original) */
  html: string;
  /** file paths */
  attachments: string[];
  /** message being replied to (threading; marked replied once sent) */
  replyingTo: number | null;
  /** message being forwarded (marked forwarded once sent) */
  forwarding: number | null;
  /** attachments of `forwarding` to send along (their index) */
  forwardAttachments: number[];
  /** the composer's own state, handed back by cancel_send to reopen it */
  draft: unknown;
  /** the draft this comes from: discarded once the message is queued */
  draftId: number | null;
  /** save_draft: show it in Drafts (false until the user has changed something) */
  listed?: boolean;
  /** a draft from the server this one was opened from: to Trash once this one is saved with a
   *  change, or sent */
  replaces?: number | null;
  /** send_message: seconds it waits for Undo (0: at once); none: 10. At most 60. */
  delaySecs?: number;
  /** send_message: send it later (#26), at this time (Unix ms); it waits in Drafts till then */
  sendAt?: number | null;
  /** a reaction to `replyingTo` (#131): this emoji, in Gmail's format; the core puts what other
   *  mail programs show over `html` (the quote) */
  reaction?: string | null;
  /** an edit of `replyingTo` (#149): it goes with a Chat-Edit header naming it; text only */
  edit?: boolean;
}

export type ReplyMode = 'reply' | 'replyAll' | 'forward';

/** An account with its servers, as Settings › Accounts shows it. */
export interface AccountDetails {
  id: number;
  email: string;
  displayName: string;
  provider: Provider;
  imapHost: string;
  imapPort: number;
  /** where mail is sent from (the account's own server, or the default for its IMAP server) */
  smtpHost: string | null;
  smtpPort: number | null;
  /** the SMTP server is derived from the IMAP server, not set for the account */
  smtpDefault: boolean;
  /** the outgoing server that goes with the IMAP server ("smtp.gmail.com:465"), if there's one */
  smtpUsual: string | null;
  /** whole messages are downloaded, attachments included (offline use) */
  keepAttachments: boolean;
  notifications: AccountNotifications;
}

/** How an account's notifications show (its Notifications tab), within Settings ›
 *  Notifications: an account can only hold back more. */
export interface AccountNotifications {
  /** new mail in its Inbox notifies (snoozed mail coming back does either way) */
  newMail: boolean;
  /** they say who it's from and the subject */
  details: boolean;
  /** they ask for a sound; off: silent */
  sound: boolean;
  /** muted (#110): nothing notifies, snoozed mail neither; its counts subdued, Next unread passes it by */
  muted: boolean;
  /** its Inbox's unread mail counts in the number on the Dock icon (macOS) */
  dockCount: boolean;
}

/** An account's messages with attachments (Settings › Accounts › Offline); sizes on the server. */
export interface AttachmentCounts {
  accountId: number;
  /** stored without their attachments: what keeping attachments (still) downloads */
  missing: number;
  missingBytes: number;
  /** stored with their attachments */
  kept: number;
  keptBytes: number;
}

/** How much of an account is stored here (Settings › Accounts). */
/** Email's databases on disk, and what compacting them would give back. */
export interface DiskUsage {
  /** mail.db and bodies.db with their logs */
  bytes: number;
  /** about what compacting gives back (at least this much) */
  reclaimableBytes: number;
  /** free disk space compacting needs on the way */
  neededBytes: number;
  /** free on the data folder's disk; null where it can't be told */
  availableBytes: number | null;
}

/** One whose images always load: an address, or "@domain" (everyone there). */
export interface RemoteSender {
  addr: string;
  /** When the rule was added. */
  added: number;
  /** As its newest message gives it; none for a domain. */
  name: string | null;
  /** How many messages here are from it. */
  messages: number;
  /** The newest one's date. */
  latest: number | null;
  /** The company's logo, if one is kept (a data: URL). */
  icon: string | null;
}

export interface AccountStorage {
  accountId: number;
  messages: number;
  /** their size on the server, as it reports it */
  serverBytes: number;
  /** bodies and fetched attachments stored here */
  localBytes: number;
}

/** A file chosen to attach (picker or drop). */
export interface FileInfo {
  path: string;
  name: string;
  size: number;
}

/** A reply / forward, prefilled by the core (recipients, subject, quoted original). */
export interface ReplyContext {
  accountId: number;
  to: Addr[];
  cc: Addr[];
  subject: string;
  /** HTML sent under the new text (Gmail-style quote or forward block) */
  quoteHtml: string;
  replyingTo: number | null;
  forwarding: number | null;
  /** forward: the original's attachments (sent along unless removed) */
  attachments: Attachment[];
  /** the address to answer from (the one it came to, else the default); null: the account's own */
  fromIdentity: number | null;
  /** the original's remote pictures may load (as the reader has it): the quote shows them */
  remoteAllowed: boolean;
}

/** queued: sent at `sendAt` (ms) unless taken back with cancel_send(id) */
export interface SendQueued {
  id: number;
  sendAt: number;
  /** its copy in Drafts or Sent */
  messageId: number | null;
}

export interface SendEventPayload {
  accountId: number;
  id: number;
  /** why it failed (send-failed only) */
  message: string | null;
}

/** Where `next_unread` found the next unread item: its id and row index in the folder list. */
export interface NextUnread {
  id: number;
  index: number;
}

export interface ActionResult {
  /** null when nothing was queued (e.g. no-op, or read/star which apply at once) */
  opId: number | null;
  undoable: boolean;
  /** the messages went or changed: without an `opId` too, for one that was only here (a draft
   *  not uploaded yet, a message to be sent later) */
  changed: boolean;
}

export interface ActionFailedPayload {
  /** The core's words, in English. */
  message: string;
  /** A known cause, said in the user's language instead (lib/coreMessages.ts). */
  code?: CoreMessageCode;
}

/** Causes the core names when the server refuses a change (`CoreEvent::ActionFailed`). */
export type CoreMessageCode = 'keywordsNotKept';

/** A new-mail notification was clicked: show the message (or, for several, the folder). */
export interface OpenMessagePayload {
  folderId: number;
  id: number | null;
  /** the message isn't anywhere here now (moved or deleted in another app): just the folder */
  gone?: boolean;
}

/** Native macOS menu bar commands. */
export type MenuActionId =
  | 'search'
  | 'save-message'
  | 'print'
  | 'toggle-threaded'
  | 'toggle-scope'
  | 'add-account'
  | 'shortcuts'
  | 'settings'
  | 'show-log'
  | 'new-message'
  | 'sort-received'
  | 'sort-from'
  | 'sort-to'
  | 'sort-size'
  | 'show-source'
  | 'sender-panel'
  | 'address-book';
export interface MenuActionPayload {
  id: MenuActionId;
}

export interface EventMap {
  'folders-changed': FoldersChangedPayload;
  'messages-changed': MessagesChangedPayload;
  'message-ready': MessageReadyPayload;
  'message-replaced': MessageReplacedPayload;
  'sync-status': SyncStatus;
  'update-status': UpdateStatus;
  'menu-action': MenuActionPayload;
  /** File › Print… or Save Message As… in the window of a message opened from a file: that
   *  window's label, and which. */
  'file-menu': { window: string; id: 'print' | 'save-message' };
  'message-sent': SendEventPayload;
  'send-failed': SendEventPayload;
  'action-failed': ActionFailedPayload;
  'open-message': OpenMessagePayload;
  'export-progress': ExportStatus;
  'export-finished': ExportResult;
  /** closing (or, quit, quitting) with an export running: ask, then close_anyway */
  'confirm-close': { status: ExportStatus; quit: boolean };
  /** quitting: each compose window saves its draft now, then says so (draft_saved) */
  'save-drafts': null;
  /** macOS: the fingers lifted from a trackpad or Magic Mouse (a scroll gesture's end). */
  'scroll-lift': null;
  /** mailto: links came from another program: take them (take_mailto_links) */
  mailto: null;
  /** writing help: a piece of the text being written for request `requestId` */
  'ai-text': { requestId: number; text: string };
  /** an AI app asks before deleting or sending (answer with mcp_answer) */
  'mcp-confirm': McpConfirm;
  /** a question nobody answered in time (or answered elsewhere): drop it */
  'mcp-confirm-done': number;
  'mcp-activity': McpActivity;
}

/** What importing a message's settings would do (`settings_file::Preview`). */
export interface SettingsPreview {
  made: number;
  app: string;
  /** Each account: `new` here, else overwritten. Servers only for a new one not at Gmail or
   *  Microsoft; `notes`, for one here: its mail downloaded again, or its sign-in asked again;
   *  `opensThrough`, a shared mailbox's account (in the list before it); `contacts`, connected
   *  on the other computer and not here. */
  accounts: {
    email: string;
    new: boolean;
    signIn: string;
    servers: string | null;
    notes: string[];
    opensThrough: string | null;
    contacts: 'google' | 'outlook' | null;
  }[];
  ownGoogleClient: boolean;
}

/** A message's settings: what importing them would do, or why they can't be imported. */
export interface SettingsOffer {
  preview: SettingsPreview | null;
  refused: string | null;
}

/** Settings written to attach: where, and what they hold (for the message to say). */
export interface SettingsSaved {
  path: string;
  summary: { accounts: string[]; signatures: number; tags: number; pictureRules: number };
}

/** What this computer does with settings changed on another (`settings_sync::Mode`). */
export type SettingsSyncMode = 'auto' | 'ask' | 'ignore';

/** A setting changed on another computer (`settings_sync::Change`): `name` is which signature,
 *  tag, account, sender or option; `detail` more of it, as an account's servers. */
export interface SettingsChange {
  kind: 'newAccount' | 'account' | 'servers' | 'sendAs' | 'signature' | 'tag' | 'pictureRule' | 'forgottenAddress' | 'choice' | 'option';
  name: string;
  removed: boolean;
  /** Always asked about, though the rest is taken by itself. */
  asks: boolean;
  detail?: string;
}

/** How the settings kept in step stand, and what a turn did (`settings_turn::SettingsSynced`). */
export interface SettingsSynced {
  /** The account whose mailbox keeps them, by address; null: off. */
  account: string | null;
  mode: SettingsSyncMode;
  /** When a turn last got through (ms); null: not yet. */
  checked: number | null;
  /** Why the last one didn't. */
  error: string | null;
  /** Waiting for the user. `joining`: this computer hasn't said yet whether it goes along, and
   *  these are all the settings that differ. */
  offer: { save: string; by: string | null; made: number; joining: boolean; changes: SettingsChange[] } | null;
  /** Taken on in this turn, from computer `by`; `options`: the window's among them, by key. */
  taken: SettingsChange[];
  by: string | null;
  options: Record<string, unknown>;
  /** The answer given was to what's there, and is done; else that changed meanwhile (`offer`). */
  answered: boolean;
}

export interface SettingsSyncAnswer {
  save: string;
  take: boolean;
  accounts: string[];
}

export interface SettingsApplied {
  added: number[];
  /** The window's options to take on. */
  ui: Record<string, unknown>;
}

export interface CommandMap {
  list_accounts: { args: undefined; ret: Account[] };
  add_account: { args: AddAccountArgs; ret: Account };
  detect_provider: { args: { email: string }; ret: Provider | null };
  add_microsoft_account: { args: { loginHint: string | null; displayName: string | null }; ret: Account };
  microsoft_sign_in_again: { args: { accountId: number }; ret: void };
  add_google_account: { args: { loginHint: string | null; displayName: string | null }; ret: Account };
  google_sign_in: { args: { accountId: number }; ret: void };
  cancel_sign_in: { args: undefined; ret: void };
  list_folders: { args: { accountId: number }; ret: Folder[] };
  open_folder: { args: { folderId: number }; ret: void };
  list_messages: { args: { folderId: number; offset: number; limit: number; sort: ListSort; filter?: ListFilter }; ret: MessagePage };
  list_signatures: { args: undefined; ret: Signatures };
  identities: { args: undefined; ret: Identity[] };
  save_identity: { args: { identity: Identity }; ret: number };
  delete_identity: { args: { id: number }; ret: void };
  list_cards: { args: undefined; ret: Card[] };
  save_card: { args: { card: Card }; ret: number };
  save_local_group: { args: { resource: string | null; name: string }; ret: string };
  delete_local_group: { args: { resource: string }; ret: void };
  set_card_group: { args: { cardId: number; resource: string; on: boolean }; ret: void };
  delete_card: { args: { id: number }; ret: void };
  ai_status: { args: undefined; ret: AiStatus };
  ai_set_key: { args: { key: string | null }; ret: void };
  ai_run: { args: { requestId: number; model: string; task: AiTask; request: AiRequest }; ret: AiOutcome };
  ai_cancel: { args: { requestId: number }; ret: void };
  sender_messages: {
    args: { messageId: number | null; accountId: number | null; addr: string | null; offset: number; limit: number };
    ret: SenderPage | null;
  };
  save_signature: { args: { id: number | null; name: string; html: string }; ret: number };
  delete_signature: { args: { id: number }; ret: void };
  set_signature_defaults: { args: { accountId: number; newId: number | null; replyId: number | null }; ret: void };
  list_groups: { args: { folderId: number; threaded: boolean; sort: ListSort; filter?: ListFilter; bounds: number[] }; ret: ListGroup[] };
  get_message: { args: { id: number; allowRemote: boolean; ahead?: boolean }; ret: MessageDetail | null };
  search_index_of: {
    args: { accountId: number | null; folderId: number | null; query: string; fields: SearchField[] | null; filter?: ListFilter | null; sort?: ListSort; id: number };
    ret: number | null;
  };
  search_groups: {
    args: { accountId: number | null; folderId: number | null; query: string; fields: SearchField[] | null; filter: ListFilter | null; sort: ListSort; bounds: number[] };
    ret: ListGroup[];
  };
  search_ids: {
    args: { accountId: number | null; folderId: number | null; query: string; fields: SearchField[] | null; filter: ListFilter | null; sort: ListSort; offset: number; limit: number };
    ret: number[];
  };
  result_folders: { args: { ids: number[]; folderId: number | null }; ret: [number, number][] };
  search_messages: {
    args: {
      accountId: number | null;
      folderId: number | null;
      query: string;
      offset: number;
      limit: number;
      fields: SearchField[] | null;
      filter?: ListFilter | null;
      sort?: ListSort;
    };
    ret: MessagePage;
  };
  list_threads: {
    args: { folderId: number; offset: number; limit: number; scope: ConversationScope; includeTrash: boolean; filter?: ListFilter };
    ret: ThreadPage;
  };
  get_thread: {
    args: { threadId: number; folderId: number; scope: ConversationScope; includeTrash: boolean };
    ret: ThreadView;
  };
  list_chats: { args: { accountId: number | null; extra: number[]; offset: number; limit: number }; ret: ThreadPage };
  set_chat: { args: { threadId: number; on: boolean }; ret: void };
  set_chat_name: { args: { threadId: number; name: string }; ret: void };
  get_sync_status: { args: undefined; ret: SyncStatus[] };
  check_now: { args: undefined; ret: void };
  set_read: { args: { id: number; read: boolean }; ret: void };
  open_attachment: { args: { messageId: number; index: number }; ret: void };
  attachment_matches: { args: { messageId: number; words: string[] }; ret: number[] };
  drag_attachment: { args: { messageId: number; index: number }; ret: boolean };
  save_attachment: { args: { messageId: number; index: number }; ret: string };
  save_all_attachments: { args: { messageId: number }; ret: string[] };
  save_attachment_as: { args: { messageId: number; index: number }; ret: string | null };
  save_message_as: { args: { id: number; kind: string }; ret: string | null };
  save_image_as: { args: { src: string; name: string }; ret: string | null };
  image_data: { args: { src: string }; ret: string };
  start_at_login: { args: undefined; ret: boolean };
  set_start_at_login: { args: { on: boolean }; ret: void };
  draft_attachment_files: { args: { messageId: number }; ret: string[] };
  apply_action: { args: { action: Action; messageIds: number[]; folderId: number }; ret: ActionResult };
  move_to_account: { args: { messageIds: number[]; folderId: number; targetFolderId: number }; ret: ActionResult };
  copy_to_account: { args: { messageIds: number[]; folderId: number; targetFolderId: number }; ret: ActionResult };
  undo_action: { args: { opId: number }; ret: void };
  mark_folder_read: { args: { folderId: number }; ret: number };
  empty_folder: { args: { folderId: number }; ret: FolderEmptied };
  create_folder: { args: { accountId: number; parentId: number | null; name: string }; ret: number };
  delete_folder: { args: { folderId: number; seen: number }; ret: FolderDeleted };
  rename_folder: { args: { folderId: number; name: string }; ret: void };
  move_folder: { args: { folderId: number; parentId: number | null; name: string }; ret: void };
  pending_actions: { args: undefined; ret: { accountId: number; commands: number }[] };
  list_item_ids: {
    args: { folderId: number; threaded: boolean; sort: ListSort; filter?: ListFilter; offset: number; limit: number };
    ret: number[];
  };
  selection_info: { args: { folderId: number; items: number[]; threaded: boolean }; ret: SelectionInfo };
  sender_folders: { args: { messageIds: number[] }; ret: { folderId: number; count: number }[] };
  sender_icon: { args: { addr: string; scope?: 'contacts' | 'known' | 'all'; vouched?: boolean }; ret: string | null };
  account_logos: { args: undefined; ret: { accountId: number; dataUrl: string }[] };
  google_status: { args: undefined; ret: GoogleStatus };
  contact_details: { args: { cardId: number }; ret: ContactDetails | null };
  set_card_photo: { args: { cardId: number; dataUrl: string | null }; ret: void };
  message_source: { args: { id: number }; ret: string };
  mcp_status: { args: undefined; ret: McpStatus };
  set_mcp_settings: { args: { settings: McpSettings }; ret: void };
  mcp_log: { args: undefined; ret: McpLogEntry[] };
  mcp_answer: { args: { id: number; allow: boolean }; ret: void };
  set_google_client: { args: { id: string | null; secret: string | null }; ret: void };
  google_connect: { args: { accountId: number }; ret: string };
  google_disconnect: { args: { accountId: number }; ret: void };
  outlook_contacts_connect: { args: { accountId: number }; ret: void };
  directory_connect: { args: { accountId: number }; ret: void };
  directory_disconnect: { args: { accountId: number }; ret: void };
  directory_search: { args: { accountId: number; query: string; limit: number }; ret: DirectoryPerson[] };
  google_sync: { args: { accountId: number | null }; ret: boolean };
  set_account_logo: { args: { accountId: number; dataUrl: string | null }; ret: void };
  list_tags: { args: undefined; ret: TagDef[] };
  set_tag: { args: { keyword: string | null; name: string; color: string }; ret: string };
  delete_tag: { args: { keyword: string }; ret: void };
  app_version: { args: undefined; ret: string };
  update_status: { args: undefined; ret: UpdateStatus };
  check_for_update: { args: undefined; ret: UpdateStatus };
  install_update: { args: undefined; ret: void };
  reveal_path: { args: { path: string }; ret: void };
  index_of: { args: { folderId: number; id: number; threaded: boolean; sort: ListSort; filter?: ListFilter }; ret: number | null };
  locate_message: {
    args: { folderId: number; messageId: number; threaded: boolean; sort: ListSort; filter?: ListFilter };
    ret: { id: number; index: number } | null;
  };
  next_unread: {
    args: { folderId: number; after: number | null; threaded: boolean; back: boolean; sort: ListSort; filter?: ListFilter };
    ret: NextUnread | null;
  };
  show_log: { args: undefined; ret: void };
  send_message: { args: { request: SendRequest }; ret: SendQueued };
  cancel_send: { args: { id: number }; ret: unknown | null };
  unsent: { args: { id: number }; ret: Unsent | null };
  send_again: { args: { id: number }; ret: void };
  scheduled: { args: { id: number }; ret: Scheduled | null };
  reschedule_send: { args: { id: number; sendAt: number | null }; ret: number | null };
  scheduled_draft: { args: { id: number }; ret: TakenBack };
  edit_scheduled: { args: { id: number }; ret: TakenBack };
  reply_context: { args: { id: number; mode: ReplyMode }; ret: ReplyContext };
  save_draft: { args: { id: number | null; request: SendRequest }; ret: number };
  open_draft: { args: { id: number }; ret: unknown };
  delete_draft: { args: { id: number }; ret: void };
  open_compose: { args: { draftId: number }; ret: void };
  open_print: { args: { target: { ids: number[] } | { threadId: number; folderId: number } }; ret: void };
  open_settings: { args: { at: string | null; accountId: number | null }; ret: boolean };
  settings_shown: { args: Record<string, never>; ret: void };
  file_info: { args: { paths: string[] }; ret: FileInfo[] };
  suggest_addresses: { args: { query: string; limit: number | null }; ret: Addr[] };
  account_details: { args: undefined; ret: AccountDetails[] };
  show_data_dir: { args: undefined; ret: void };
  open_devtools: { args: { main: boolean }; ret: void };
  message_in_folder: { args: { id: number; folderId: number | null }; ret: boolean };
  set_allow_remote: { args: { id: number; allow: boolean }; ret: void };
  allow_remote_sender: { args: { id: number }; ret: string };
  allow_remote_domain: { args: { id: number }; ret: string };
  unsubscribe: { args: { id: number; method: UnsubscribeMethod }; ret: UnsubscribeOutcome };
  unsubscribe_counts: { args: { id: number }; ret: ListCounts };
  answer_invite: { args: { id: number; answer: InviteAnswer; delaySecs: number }; ret: SendQueued };
  remote_senders: { args: { mail: boolean }; ret: RemoteSender[] };
  domain_rules: { args: undefined; ret: boolean };
  set_domain_rules: { args: { on: boolean }; ret: void };
  settings_file: { args: { ui: Record<string, unknown> }; ret: SettingsSaved };
  settings_offer: { args: { id: number }; ret: SettingsOffer | null };
  settings_import: { args: { id: number; accounts: string[]; settings: boolean }; ret: SettingsApplied };
  settings_sync_state: { args: undefined; ret: SettingsSynced };
  set_settings_sync: { args: { account: string | null; mode: SettingsSyncMode }; ret: void };
  settings_sync: { args: { ui: Record<string, unknown>; took: string[] }; ret: SettingsSynced };
  settings_sync_answer: { args: { ui: Record<string, unknown>; answer: SettingsSyncAnswer }; ret: SettingsSynced };
  http_pictures: { args: undefined; ret: boolean };
  set_http_pictures: { args: { on: boolean }; ret: void };
  attachment_search: { args: undefined; ret: boolean };
  set_attachment_search: { args: { on: boolean }; ret: void };
  set_remote_sender: { args: { addr: string; on: boolean; added: number | null }; ret: void };
  update_password: { args: { accountId: number; password: string }; ret: void };
  change_smtp_server: { args: { accountId: number; host: string | null; port: number | null }; ret: void };
  set_keep_attachments: { args: { accountId: number; keep: boolean }; ret: void };
  set_account_notifications: { args: { accountId: number; notifications: AccountNotifications }; ret: void };
  set_display_name: { args: { accountId: number; name: string }; ret: void };
  set_account_order: { args: { ids: number[] }; ret: void };
  take_mailto_links: { args: Record<string, never>; ret: string[] };
  /** whether the system says when fingers lift from a trackpad (`scroll-lift` events will come) */
  scroll_lift_available: { args: Record<string, never>; ret: boolean };
  runs_on_x11: { args: Record<string, never>; ret: boolean };
  enable_graph: { args: { accountId: number }; ret: void };
  disable_graph: { args: { accountId: number }; ret: void };
  set_mail_graph: { args: { accountId: number; on: boolean }; ret: void };
  add_shared_mailbox: { args: { accountId: number; address: string }; ret: Account };
  forget_address: { args: { addr: string }; ret: void };
  export_plan: { args: { accountId: number }; ret: ExportPlan };
  export_account: { args: { accountId: number; dir: string }; ret: void };
  cancel_export: { args: Record<string, never>; ret: void };
  export_status: { args: Record<string, never>; ret: ExportStatus | null };
  remove_account: { args: { accountId: number }; ret: void };
  close_anyway: { args: { quit: boolean }; ret: void };
  quit_app: { args: Record<string, never>; ret: void };
  minimize_window: { args: Record<string, never>; ret: void };
  draft_saved: { args: Record<string, never>; ret: void };
  default_mail_status: { args: Record<string, never>; ret: DefaultMail };
  make_default_mail: { args: Record<string, never>; ret: void };
  set_account_mark: { args: { accountId: number; letter: string | null; color: string | null }; ret: void };
  set_account_nickname: { args: { accountId: number; nickname: string | null }; ret: void };
  set_notifications: { args: { enabled: boolean; whileInUse: boolean; details: boolean; dockCount: boolean }; ret: void };
  test_notification: { args: undefined; ret: void };
  account_storage: { args: undefined; ret: AccountStorage[] };
  attachment_counts: { args: undefined; ret: AttachmentCounts[] };
  ui_log: { args: { message: string }; ret: void };
  remove_attachments: { args: { accountId: number }; ret: number };
  disk_usage: { args: undefined; ret: DiskUsage };
  compact_storage: { args: undefined; ret: number };
}

export type CommandName = keyof CommandMap;
export type EventName = keyof EventMap;

/** The minimal surface both the Tauri bridge and the in-browser mock implement. */
export interface Backend {
  invoke<K extends CommandName>(cmd: K, args: CommandMap[K]['args']): Promise<CommandMap[K]['ret']>;
  listen<K extends EventName>(event: K, cb: (payload: EventMap[K]) => void): Promise<() => void>;
}

/** The checks the account's server made on a message as it arrived (Authentication-Results):
 *  only for a forged one, as a pass proves the address and not the sender (#104). */
export interface SenderCheck {
  /** verified: its domain vouched for it; failed: its domain's check failed and it asks for
   *  such mail to be refused; notVerified: neither. */
  state: 'verified' | 'notVerified' | 'failed';
  /** the From address's domain (its registrable part) */
  domain: string;
  /** each check's result as the server wrote it (pass, fail, softfail, none…); null: not there */
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  /** a forwarding server's seal (ARC): only ever keeps a forwarded message from "failed" */
  arc: string | null;
  /** the server that checked, by the name it wrote (mx.example.com); null when it wrote none */
  checkedBy: string | null;
}
