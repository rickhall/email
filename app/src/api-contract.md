# UI <-> Core contract (Tauri v2)

All JSON is camelCase. Timestamps are unix seconds. IDs are numbers.

## Types

```ts
type Provider = 'gmail' | 'outlook' | 'imap';
interface Account {
  id: number; email: string; displayName: string; provider: Provider;
  auth: 'password' | 'microsoft' | 'google';
  keywords: boolean | null;  // server keeps keywords of our own (tags, snooze); null until its first sync. Outlook: false
  markLetter: string | null; // its marker's letter as the user set it; null: automatic
  graph: boolean;            // Microsoft: tags and snooze through Microsoft Graph (enable_graph)
  mailGraph: boolean;        // Microsoft: its mail through Microsoft Graph, not IMAP (set_mail_graph): no mail moved into it from another account
  sharedOf: number | null;   // a shared mailbox of that Microsoft account, opened with its sign-in (add_shared_mailbox); null: an account of its own
  markColor: string | null;  // its marker's colour, a palette name (src/lib/accountMarks.ts); null: automatic
}

type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive'
                | 'all' | 'flagged' | 'important' | null;
interface Folder {
  id: number; accountId: number;
  path: string[];          // decoded hierarchy segments, e.g. ["Work", "Clients"]
  displayName: string;     // last segment (or friendly name for roles, e.g. "Inbox")
  role: FolderRole;
  selectable: boolean;     // false = container only
  total: number; unread: number;
  syncedCount: number;     // headers stored locally for this folder
}

interface MessageSummary {
  id: number; folderId: number;
  subject: string; fromName: string; fromAddr: string;
  date: number; snippet: string | null;
  unread: boolean; flagged: boolean; hasAttachments: boolean;
  hasBody: boolean;        // full message downloaded locally
  tags: string[];          // tag keywords, e.g. ["$label2"] (see TagDef)
  snoozedUntil?: number | null; // a snooze still to go off, Unix seconds: `$snooze-YYYYMMDDHHMM` (UTC) keyword
}

interface Addr { name: string | null; addr: string }
interface Attachment {
  index: number;       // stable position in this message's attachment list (pass back to commands)
  name: string; mime: string;
  size: number;        // bytes (estimate for attachments not downloaded yet)
  downloaded: boolean; // available locally; otherwise Open/Save first fetch it from the server
  openable: boolean;   // false for executable/script types: offer Save only
}
interface MessageDetail {
  id: number; subject: string; from: Addr; to: Addr[]; cc: Addr[]; date: number;
  html: string | null;     // already sanitized by core; remote content stripped unless allowRemote
  text: string | null;
  attachments: Attachment[];
  hasRemoteContent: boolean; // true if remote images/css were blocked
  trackers: number;          // trackers taken out of the HTML (never loaded, allowed or not)
  remoteAllowed: boolean;    // user chose "Load images" for this message before
  tags: string[];
  // How to leave the list it came from (#117); null for mail without List-Unsubscribe, the
  // user's own, and mail in Trash or Spam. method: 'oneClick' (only with a DKIM signature the
  // account's server checked over both headers) | 'mailto' | 'link', best first.
  unsubscribe: { method; https: string | null; mailto: string | null; listId: string | null; unsubscribed: number | null } | null;
  // The meeting invitation it carries (Invite in types.ts), with the user's answer; null: none.
  invite: Invite | null;
}

/**
 * Which of a conversation's messages to show (list summaries and the reader alike):
 * messages in the current folder always; with 'all', also those in any other folder except
 * Trash/Spam; with includeTrash, also those in Trash/Spam.
 */
type ConversationScope = 'folder' | 'all';

/** One conversation as it appears in a folder. */
interface ThreadSummary {
  id: number;               // thread id
  folderId: number;
  subject: string;          // subject of the first message in the thread
  participants: string[];   // sender display names (or addresses), most recent first, unique, max 4
  messageCount: number;     // messages selected by scope/includeTrash
  unread: boolean;          // any message unread
  flagged: boolean;         // any message flagged
  hasAttachments: boolean;  // any message has attachments
  date: number;             // newest message of the thread in this folder
  snippet: string | null;   // snippet of the newest message
  latestMessageId: number;
  tags: string[];           // tags on any selected message of the conversation
}

type SearchField = 'sender' | 'recipients' | 'subject' | 'body' | 'attachments' | 'headers';

interface ThreadView {
  messages: MessageSummary[];
  hiddenOther: number;  // messages the scope hid that are in other folders (not Trash/Spam)
  hiddenTrash: number;  // messages the scope hid that are only in Trash/Spam
}

/** Message actions. `folderId` passed with them is the folder being viewed. */
type Action =
  | { kind: 'archive' }        // Gmail: unfiled (drop Inbox + user labels); else move to Archive
  | { kind: 'trash' }
  | { kind: 'deleteForever' }  // only in Trash/Spam
  | { kind: 'move'; targetFolderId: number }
  | { kind: 'spam' } | { kind: 'notSpam' }
  | { kind: 'read' } | { kind: 'unread' } | { kind: 'flag' } | { kind: 'unflag' }
  | { kind: 'tag'; keyword: string; on: boolean }  // add/remove a tag (IMAP keyword), sent at once
  | { kind: 'snooze'; until: number }  // a reminder: keyword with the time, nothing moves (undoable). At that time the
                                       // core sets it off: `$woke-…` instead, unread, back to the Inbox if it left,
                                       // sorted there by that time, and a notification
  | { kind: 'unsnooze' };  // cancel the reminder (undoable)
// Tags and snooze are refused for accounts whose server doesn't keep keywords (keywords: false).

/** Tag definition. Tags are IMAP keywords on messages (Thunderbird-compatible: $label1..$label5
 *  are Important/Work/Personal/To Do/Later); names/colours are local. `defined: false` = a keyword
 *  seen on messages without a definition (name = keyword, generated colour). */
interface TagDef { keyword: string; name: string; color: string; position: number; defined: boolean }

type SyncPhase = 'idle' | 'connecting' | 'folders' | 'headers' | 'bodies' | 'error'
               | 'auth'     // credentials rejected: sync paused until update_password
               | 'limited'; // server refused a connection temporarily (connection limit); retrying on its own
interface SyncStatus {
  accountId: number; phase: SyncPhase; folderId: number | null;
  done: number; total: number; message: string | null;
}
```

## Commands (`invoke(name, args)`)

| name | args | returns |
|---|---|---|
| `list_accounts` | – | `Account[]` — in the user's order (`set_account_order`), then oldest first |
| `add_account` | `{ email, password, displayName?, imapHost?, imapPort?, smtpHost?, smtpPort? }` | `Account` (throws string on auth failure, or when an entered outgoing server doesn't take the sign-in; with none entered for an unknown server, the usual ones are tried) |
| `list_folders` | `{ accountId }` | `Folder[]` |
| `open_folder` | `{ folderId }` | `void` — tells sync engine to prioritise this folder |
| `list_messages` | `{ folderId, offset, limit, sort, filter? }` | `{ total: number, messages: MessageSummary[] }` in `sort`'s order (`'received'`: newest first; `'from'` / `'to'`: by sender / first recipient as shown, case-folded, A to Z, nobody last, newest first within each; `'size'`: largest first). `filter` (`ListFilter`: `read` false = unread only / true = read only, `flagged`, `attachments`; every set one must hold; `keep`: a message id shown regardless) narrows it — `list_threads`, `list_groups`, `index_of`, `locate_message` and `next_unread` take the same one (`keep` a conversation id there when threaded), so positions agree with the rows |
| `sender_messages` | `{ messageId \| null, accountId \| null, addr \| null, offset, limit }` | `{ accountId, name, addr, total, messages: MessageSummary[] } \| null` — everything from the sender of `messageId` (for our own message, the newest other sender in its conversation), or from `addr` in `accountId`: any case, every folder but Trash/Spam, newest first, `folderId` the message's most specific folder; `null` when the message is gone |
| `list_cards` | — | `Card[]` — the address book (`{ id, name, emails, phones, company, notes }`), by name |
| `save_card` | `{ card }` | `number` — save a contact (new when `id` is 0); emails and phones trimmed, repeated addresses dropped; error when there's no name, company or address |
| `delete_card` | `{ id }` | `void` |
| `ai_status` | — | `{ configured, models: string[], defaultModel }` — writing help: is there an API key |
| `ai_set_key` | `{ key: string \| null }` | `void` — keep the Anthropic API key in the keychain (null/empty: forget it) |
| `ai_run` | `{ requestId, model, task: AiTask, request: AiRequest }` | `{ text, refused, truncated, model }` — a writing task (reply / compose / rewrite {style} / translate {language}); its text also comes as it's written, as `ai-text` events `{ requestId, text }` |
| `ai_cancel` | `{ requestId }` | `void` — stop a run (`ai_run` then fails with "Stopped.") |
| `list_signatures` | — | `{ signatures: { id, name, html }[], defaults: { accountId, newId, replyId }[] }` |
| `save_signature` | `{ id: number \| null, name, html }` | `number` — create (`id` null) or change; HTML sanitized to plain formatting; error if the name is empty |
| `delete_signature` | `{ id }` | `void` — accounts using it by default then have none |
| `identities` | — | `Identity[]` — every account's other addresses to send as: `{ id, accountId, email, name, newSignatureId, replySignatureId, isDefault }` (signature null: the account's) |
| `save_identity` | `{ identity }` | `number` — add (`id` 0) or change one; the address is checked (not the account's own, not there twice); as the default, the account's others stop being it |
| `delete_identity` | `{ id }` | `void` |
| `set_signature_defaults` | `{ accountId, newId, replyId }` | `void` — the account's default signature for new messages and for replies / forwards (null: none) |
| `list_groups` | `{ folderId, threaded, sort, bounds }` | `{ label: string \| null, count }[]` — the list's groups in its order, counts adding up to its rows. By date (and always for conversations, by their newest message here), one count per period that `bounds` (Unix seconds, newest first) cut: `date >= bounds[0]`, then each below the one before, the last older than every bound; `label` null. By sender / recipient, one per person, `label` as shown (`""`: nobody). By size, one per size range that has any (Huge over 10 MB, Very large 5–10 MB, Large 1–5 MB, Medium 100 KB–1 MB, Small 25–100 KB, Tiny), labelled |
| `get_message` | `{ id, allowRemote, ahead? }` | `MessageDetail \| null` — null means not downloaded yet; core queues it at top priority and emits `message-ready`. `ahead`: read before it's opened (the rows beside the open one), so null then queues nothing |
| `list_threads` | `{ folderId, offset, limit, scope, includeTrash }` | `{ total: number, threads: ThreadSummary[] }` newest first — threaded counterpart of `list_messages`. A conversation is listed if any of its messages is in `folderId`; summary fields (count, participants, unread, flagged, attachments, snippet, latestMessageId) cover only the messages `scope`/`includeTrash` select. |
| `get_thread` | `{ threadId, folderId, scope, includeTrash }` | `ThreadView` — the conversation's messages selected by `scope`/`includeTrash`, oldest first, plus counts of hidden ones. A message's `folderId` is `folderId` when it's in that folder, else its most specific other folder (labels before All Mail) |
| `search_messages` | `{ accountId, folderId, query, offset, limit, fields, filter?, sort? }` | `{ total, messages: MessageSummary[] }` in `sort`'s order (default `received`: newest first; by a key, newest first within it). `folderId: null` = whole account; `accountId: null` = every account (`search_index_of` the same). Each result's `folderId` is the most specific folder it's in (Inbox/label over All Mail). `fields: SearchField[] \| null` limits plain (unprefixed) terms to those fields; null or empty = all but `headers` (`sender`, `recipients`, `subject`, `body`, `attachments`); `headers` (every header's name and value) only when listed. `filter?: ListFilter \| null`: View options › Show, as `list_messages` (with `keep`, ids of results opened since); `search_index_of` takes `filter` and `sort` too. Query syntax below. |
| `search_groups` | `{ accountId, folderId, query, fields, filter?, sort?, bounds }` | `{ label: string \| null, count: number }[]` — a search's groups, as `list_groups` gives a folder's, in its pages' order: by date, the count in each period `bounds` marks; by sender or recipient one per person (labelled from their newest result); by size per range |
| `search_ids` | `{ accountId, folderId, query, fields, filter, sort, offset, limit }` | `number[]`: the results' ids from `offset` (at most `limit`), in the order `search_messages` pages them (picking a range, or all, of the results) |
| `result_folders` | `{ ids, folderId }` | `[messageId, folderId][]`: the folder each result shows in (`folderId` if the search is of one folder, else as `search_messages` reports it); a message in no folder anymore is left out. Acting on several results goes folder by folder |
| `attachment_matches` | `{ messageId, words }` | `number[]` — the `index` of each attachment with one of `words` (lowercase, no accents, matched at the start of a word) in its name or, with `attachment_search` on, its text; read when asked, PDFs through the helper. While a search is shown, the reader marks those chips |
| `open_attachment` | `{ messageId, index }` | `void` — fetches if needed, writes to the app cache, opens in the default app. Rejects (string) for non-openable types or on failure |
| `image_data` | `{ src }` | `string` — a picture in a message as a `data:` URL, got as `save_image_as` gets it (Copy image) |
| `save_image_as` | `{ src, name }` | `string \| null` — a picture in a message (right-click › Save image as…) where the user chooses (the system's save dialog, starting in Downloads): `src` is the address it's shown from (`data:`, `mailimg:`, or http(s) for a remote picture the message may load, fetched again from public addresses only), `name` a name to start from (the extension follows the content); the path written, or null if cancelled |
| `start_at_login` | — | `boolean` — whether the app starts when the user logs in, as the system has it |
| `set_start_at_login` | `{ on }` | `void` — turn starting at login on or off (Settings › General) |
| `save_attachment` | `{ messageId, index }` | `string` — absolute path written in the Downloads folder (`name (1).ext` if taken) |
| `save_all_attachments` | `{ messageId }` | `string[]` — absolute paths of every attachment, each saved directly in Downloads (`name (1).ext` if taken) |
| `apply_action` | `{ action: Action, messageIds: number[], folderId }` | `{ opId: number \| null, undoable: boolean, changed: boolean }` — applies locally at once (emits `messages-changed` / `folders-changed`); moves are sent to the server after a 5 s undo window, read/star at once. `changed` says whether anything went or changed, without an `opId` too: deleting a draft not uploaded yet, or a message to be sent later, leaves nothing for the server to do. Rejects (string) when the action doesn't apply (e.g. no Archive folder) |
| `move_to_account` | `{ messageIds: number[], folderId, targetFolderId }` | `{ opId, undoable, changed }`, as `apply_action` — to a folder of another account (#107): each message is downloaded whole first (the account must be connected), queued with the action, then the messages leave here (to Trash; for good from Trash and Spam); they're added there first, then removed here, after the undo window. A folder of the same account is a plain move. Rejects (string): mail of several accounts, a draft or failed send, a target account whose mail goes through Graph, more than 1,000 messages or 500 MB |
| `copy_to_account` | `{ messageIds: number[], folderId, targetFolderId }` | `{ opId, undoable: true, changed: true }` — as `move_to_account` with nothing taken out here: the messages stay, and copies are added there after the undo window. This account's sync doesn't wait for it. Rejects (string): a folder of the same account, and as `move_to_account` |
| `undo_action` | `{ opId }` | `void` — within the undo window; rejects "Too late to undo…" otherwise |
| `mark_folder_read` | `{ folderId }` | `number` — marks every unread message in the folder read (one `UID STORE` per folder on the server); how many were unread |
| `create_folder` | `{ accountId, parentId, name }` | `number` — the new folder's id. Made on the server at once (not queued): under `parentId`, or with null at the top of the account (under INBOX on servers that keep every folder there). Refused (an error to show) when the name is empty, has the server's separator, `*` or `%`, or is taken beside it; on Gmail, under Inbox or its own folders. The folder list is read again first (`folders-changed`). |
| `delete_folder` | `{ folderId, seen }` | `{ deleted, messages, trashed, kept }` — deletes the folder and its subfolders. Outside Gmail it goes into Trash (`trashed`; `kept`: the folder itself, renamed under Trash with its subfolders and mail and keeping its id, which `move_folder` puts back; not kept where Trash takes no folders: then its mail went there and the folders are deleted). On Gmail (the label goes, its mail stays in All Mail), from Trash, or without one, for good, unless the server counts more than `seen` messages in them: then `deleted: false` and that count, to warn about and call again with. The queued actions on those folders are sent first. Not Inbox, folders with a role, or Gmail's own (an error). |
| `move_folder` | `{ folderId, parentId, name }` | `null` — moves the folder (its subfolders along) under `parentId` (null: at the top) as `name`, keeping its id: one deleted into Trash, back where it was. Refused when the name is taken there. |
| `rename_folder` | `{ folderId, name }` | `null` — renames the folder where it is on the server; its subfolders move along. It keeps its id (and its messages). Refused like `create_folder` for the name, and for Inbox, role folders and Gmail's own. |
| `pending_actions` | — | `{ accountId, commands }[]` — per account, the server commands of queued actions still to be sent (under way, due, or waiting to try again; not those in their undo window); accounts with none left out |
| `list_item_ids` | `{ folderId, threaded, sort, filter?, offset, limit }` | `number[]` — the list's row ids (messages, or conversations with `threaded`) from `offset`, in its order: ranges and Select All over rows not loaded |
| `selection_info` | `{ folderId, items, threaded }` | `SelectionInfo` — the messages behind picked rows (a conversation's: those in the folder), newest first, with `anyUnread`, `allFlagged`, `tagSets`, `snoozedUntil`, total `size`, and each one's `subjects` / `sizes` |
| `locate_message` | `{ folderId, messageId, threaded, sort }` | `{ id, index } \| null` — where a message shows in the folder's list: its row's id (the message, or with `threaded` its conversation) and that row's index; `null` when it isn't in the folder |
| `index_of` | `{ folderId, id, threaded, sort }` | `number \| null` — the row index of a message (`threaded: false`) or conversation (`threaded: true`, `id` = thread id) in the folder's list (same ordering as `list_messages` in `sort` / `list_threads`); `null` when it isn't in the folder |
| `next_unread` | `{ folderId, after: number \| null, threaded, back, sort }` | `{ id, index } \| null` — the next unread message (or conversation with an unread message in this folder) below `after` in the folder's list order, wrapping to the top; `null` when nothing in the folder is unread |
| `send_message` | `{ request: SendRequest }` | `{ id, sendAt, messageId }` — `messageId`: its copy here (null without a folder for one). Builds the message (From: `request.fromIdentity`, another address of the account, or its own when null) and queues it; it's sent after the undo window (`request.delaySecs` seconds, the user's choice, at most 60; 10 when it's missing; 0 sends at once) unless `cancel_send` takes it back. A local copy shows in Sent at once (`sending: true`). With `request.sendAt` (Unix ms) it's sent then instead, and its copy waits in Drafts (`sendAt`, Unix seconds) till it goes. `request.draftId`: that draft is discarded |
| `cancel_send` | `{ id }` | the composer state it was sent with (to reopen it) — undo within the window, or after a failure (`send-failed`); rejects when already sent |
| `scheduled` | `{ id }` | `{ id, sendAt } \| null` — when message `id` goes out (Unix seconds) and its queue entry (0: it was written on another computer); null once its time has come, or when it isn't to be sent later |
| `reschedule_send` | `{ id, sendAt: number \| null }` | `number \| null` — a message to be sent later (`request.sendAt`), by its message id, at another time (Unix ms), or now (null): then its queue entry, as the send events name it. One in the server's Drafts is changed there first, which takes a few seconds; rejects without a connection, while another computer has it, and once it's being sent |
| `scheduled_draft` | `{ id }` | what `edit_scheduled` will answer for message `id`, at once and without changing anything: the composer opens with it while the message is taken back |
| `edit_scheduled` | `{ id }` | `{ draft, inDrafts, replyingTo }` — a message to be sent later, by its message id, is taken back to edit: the composer state, if it was written here; whether it's still in Drafts, as an ordinary draft that what's edited replaces; and the message it answers. Rejects as `reschedule_send` does |
| `reply_context` | `{ id, mode: 'reply' \| 'replyAll' \| 'forward' }` | `ReplyContext` — recipients, Re:/Fwd: subject, `quoteHtml` (Gmail-style quote / forward block) and, for forwards, the original's attachments; `remoteAllowed`: whether the original's remote pictures may load, as the reader has it (the composer's quote shows them then); `fromIdentity`: the address to answer from (the one it came to, else the account's default; null: the account's own); downloads the original first if needed |
| `save_draft` | `{ id: number \| null, request: SendRequest }` | draft id — keeps the composer state (`request.draft`); listed in Drafts once `request.listed` and not empty, updated in place |
| `open_draft` | `{ id }` | the draft's composer state |
| `delete_draft` | `{ id }` | — discards the draft and its copy in Drafts; the server's draft it had replaced (`request.replaces`) goes back there from Trash |
| `open_print` | `{ target: { ids } \| { threadId, folderId } }` | — opens a print window `print-<n>` with those messages, or that conversation |
| `open_settings` | `{ at, accountId }` | `bool` — opens Settings' window `settings` at section `at` and that account's page (true), or brings it forward (false: the app then tells it where) |
| `settings_shown` | `{}` | — Settings' window has drawn itself: logs how long it took since `open_settings` |
| `open_compose` | `{ draftId }` | — opens (or focuses) the compose window `compose-<draftId>`, at the size the last compose window was left at |
| `suggest_addresses` | `{ query, limit: number \| null }` | `Addr[]` — people from the stored mail (senders, and everyone the user wrote to) matching the start of an address, an address part or a name word; people written to rank first, then by how much and how recently. No-reply senders and the user's own addresses are left out |
| `list_tags` | – | `TagDef[]` — definitions (by position) then undefined keywords seen on messages |
| `set_tag` | `{ keyword: string \| null, name, color }` | `string` keyword — create (keyword null → Thunderbird-style keyword from the name) or rename/recolour |
| `delete_tag` | `{ keyword }` | `void` — forgets the definition only (messages keep the keyword) |
| `app_version` | – | `string` — e.g. "0.1.44 (8ec2f26)": major.minor, commit count, commit |
| `reveal_path` | `{ path }` | `void` — show the file in the system file manager |
| `get_sync_status` | – | `SyncStatus[]` |
| `default_mail_status` | – | `{ supported, isDefault }` — whether Email opens `mailto:` links here (Linux: xdg-mime; macOS: Launch Services) |
| `make_default_mail` | – | `void` — makes it so (macOS may ask the user to confirm) |
| `enable_graph` | `{ accountId }` | `void` — Microsoft accounts: tags (as Outlook categories) and snooze through Microsoft Graph; a browser sign-in asking for it, checked; rejects when refused (e.g. a work account needing an administrator's consent) |
| `set_mail_graph` | `{ accountId, on }` | `void` — a Microsoft account's mail through Microsoft Graph (`on`) or IMAP, its shared mailboxes' with it; Graph's sign-in first if it isn't allowed yet or there are shared mailboxes to move (it then asks for shared mail too); its folders are listed again, its messages kept; one shared mailbox Graph won't open stays on IMAP and the rejection names it (the rest moved); called again with `on` while the account is on Graph, moves shared mailboxes left on IMAP; rejects while changes are still on their way |
| `disable_graph` | `{ accountId }` | `void` — back to no tags or snooze on that account (the categories stay in Outlook) |
| `add_shared_mailbox` | `{ accountId, address }` | `Account` — opens `address` (a mailbox the account can open; Microsoft has no list of them) with that account's sign-in (checked over IMAP) and adds it as an account (`sharedOf`); rejects if Exchange refuses (needs Full Access). Mail is sent signed in as the parent account, From the shared address (needs the Send As permission; a copy is filed in the shared mailbox's Sent). `remove_account` takes it off again; removing the parent removes its shared mailboxes |
| `forget_address` | `{ addr }` | `void` — leaves the address out of `suggest_addresses` from now on |
| `take_mailto_links` | – | `string[]` — `mailto:` links other programs sent (the `mailto` event says some came), each once |
| `set_account_order` | `{ ids }` | `void` — the order accounts are listed in (`list_accounts`), first to last; others after them |
| `set_account_nickname` | `{ accountId, nickname }` | `void` — the account's nickname, how the app names it (`Account.nickname`); null or empty: none (its address). Apart from `displayName`, the name its mail is sent under |
| `set_account_mark` | `{ accountId, letter, color }` | `void` — the account's marker: one letter, a palette colour name; `null` = automatic |
| `update_password` | `{ accountId, password }` | `void` — verifies with the server (throws a readable string if rejected), saves to the keychain, restarts sync |
| `change_smtp_server` | `{ accountId, host: string \| null, port: number \| null }` | `void` — signs in to `host`:`port` with the account's credentials (nothing sent), then keeps it and restarts sync; `host: null` puts back the usual one for its IMAP server. Throws what the server answered |
| `unsubscribe` | `{ id, method }` | `{ ok, failure: 'offline' \| 'refused' \| 'timeout' \| 'failed' \| null, status, detail, link }` — leaves the message's list by a method it offers (read again from the stored message; never an address from the UI): `oneClick` POSTs `List-Unsubscribe=One-Click` to its https: address (2xx is done; a redirect isn't followed); `mailto` sends what its mailto: describes from the address it came to, via the outbox (shows in Sent); `link` opens its page in the browser (`link`). Done, the list is remembered per account (`unsubscribe.unsubscribed`) |
| `unsubscribe_counts` | `{ id }` | `{ messages, read, byList }` — the message's list's mail in its account (by List-Id, else the sender's address), Trash and Spam left out, and how much was read; nothing is contacted |
| `answer_invite` | `{ id, answer: 'accepted' \| 'tentative' \| 'declined', delaySecs }` | `SendQueued` — answers the message's invitation: an email to its organizer with an iTIP reply, from the address invited, via the outbox (`cancel_send` undoes it; shows in Sent) |
| `set_allow_remote` | `{ id, allow }` | `void` — remembers the "Load images" choice per message |
| `message_in_folder` | `{ id, folderId }` | `boolean` — whether message `id` is (still) in folder `folderId`; `folderId: null` = whether it still exists anywhere in its account. Used to drop a selection that was archived/deleted elsewhere |
| `set_read` | `{ id, read }` | `void` — updates locally at once (emits `messages-changed` + `folders-changed`), then syncs `\Seen` to the server |
| `set_notifications` | `{ enabled }` | `void` — desktop notifications for new unread mail in an Inbox, shown while the main window isn't the one in use (sent at startup and on change; default on) |

## Events (`listen(name, cb)`)

| name | payload |
|---|---|
| `folders-changed` | `{ accountId }` |
| `messages-changed` | `{ folderIds: number[] }` (throttled ~250ms) |
| `message-ready` | `{ id }` |
| `message-replaced` | `{ from, to, folderId, threadId }` — message `from`, in Drafts, is message `to` now (edited, scheduled or put back): what showed the one shows the other |
| `action-failed` | `{ message }` — a queued action was rejected by the server and rolled back locally |
| `open-message` | `{ folderId, id: number \| null }` — a new-mail notification was clicked (the window is already up): show the folder and select message `id` (null: several messages, just the folder). The core finds the message where it is now if it moved since (`folderId`/`id` are then its new place); `gone: true` with `id: null` if it's nowhere here anymore |
| `sync-status` | `SyncStatus` |

## Quick search query syntax

Matches sender (name + address), recipients (To/Cc names + addresses), subject and text; every term must match (AND), case- and accent-insensitive, each word matched as a prefix (`inv` finds "invoice").

- `word` — any of the fields, the message's text and attachments included (`body`: its text, HTML as text, and its attachments' names; `attachments`: their names and, with `attachment_search` on, the text in its downloaded PDF and plain-text attachments; both for messages whose body is downloaded, indexed in the background)
- `"exact phrase"` — phrase (last word still prefix-matched)
- `from:x`, `to:x`, `subject:x`, `body:x`, `attachment:x`, `header:x` — restrict a term to one field (`from:"Ada L"` works); these override `fields`. `header:` looks in every header's name and value (`header:X-Mailer:Acme`: that header with that value, as a phrase), for messages whose body is downloaded
- `-word`, `!word`, `NOT word` — exclude (a group too: `-(a OR b)`)
- `a OR b` — either; `( … )` groups; `AND` may be written out. AND binds tighter (`a b OR c` is `(a b) OR c`). Operators count only in capitals and unquoted (`or`, `"OR"` are words). A missing `)` closes at the end; a stray one or a dangling operator is left out. Each OR branch needs something a message has (a word, a tag, a state): `-word` alone, or `word OR -other`, finds nothing
- `tag:work`, `tag:"to do"`, `tag:$label2` — messages with that tag (by tag name or keyword); may be used alone
- `is:starred` (`is:flagged`), `is:unread`, `is:read`, `has:attachment` — the message's state, as `filter` does (a result in `filter.keep` stays); `-` negates; may be used alone. Any other `is:`/`has:` is text

## macOS menu events

| name | payload |
|---|---|
| `menu-action` | `{ id: 'search' \| 'toggle-threaded' \| 'toggle-scope' \| 'add-account' \| 'shortcuts' }` — sent by the native macOS menu bar (the window is shown/focused first) |
