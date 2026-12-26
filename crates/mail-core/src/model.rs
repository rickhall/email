//! Types shared with the UI. Serialized camelCase to match `app/src/api-contract.md`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Gmail,
    Outlook,
    Imap,
}

impl Provider {
    pub fn as_str(self) -> &'static str {
        match self {
            Provider::Gmail => "gmail",
            Provider::Outlook => "outlook",
            Provider::Imap => "imap",
        }
    }

    pub fn parse(s: &str) -> Provider {
        match s {
            "gmail" => Provider::Gmail,
            "outlook" => Provider::Outlook,
            _ => Provider::Imap,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: i64,
    pub email: String,
    pub display_name: String,
    pub provider: Provider,
    #[serde(skip)]
    pub imap_host: String,
    #[serde(skip)]
    pub imap_port: u16,
    /// The account's own submission server; None = the default for its IMAP server.
    #[serde(skip)]
    pub smtp_host: Option<String>,
    #[serde(skip)]
    pub smtp_port: Option<u16>,
    /// How it signs in (the window offers "Sign in again" or a password field accordingly).
    pub auth: AuthKind,
    /// Whether its server keeps keywords we make up (tags, snooze times): `\*` in the Inbox's
    /// PERMANENTFLAGS. None until the first sync has seen it. Exchange (Outlook) doesn't.
    pub keywords: Option<bool>,
    /// A Microsoft account whose tags and snooze go through Microsoft Graph (the user allowed
    /// it): what IMAP can't keep there.
    pub graph: bool,
    /// A Microsoft account whose mail goes through Microsoft Graph, not IMAP
    /// (`sync::graph_mail`; `Core::set_mail_graph`). Needs `graph` too.
    pub mail_graph: bool,
    /// Its marker (the tinted letter in the sidebar) as the user set it; None: automatic.
    pub mark_letter: Option<String>,
    /// A colour name from the app's palette; None: automatic.
    pub mark_color: Option<String>,
    /// Its nickname, how the app names it (sidebar, favorites, its marker's letter), set by the
    /// user; None: its address. Apart from `display_name`, the name its mail is sent under.
    pub nickname: Option<String>,
    /// A shared mailbox of another (Microsoft) account, opened with that account's sign-in: its
    /// id. None: an account of its own.
    pub shared_of: Option<i64>,
    /// The address of the account it's opened through (`shared_of`): who signs in to send.
    #[serde(skip)]
    pub shared_via: Option<String>,
    /// Muted (#110, `AccountNotifications::muted`): the sidebar and rail show its counts
    /// subdued, and Next unread passes it by.
    pub muted: bool,
}

/// How an account signs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    /// A password (or app password), kept in the keychain.
    Password,
    /// Microsoft OAuth: the keychain keeps the refresh token.
    Microsoft,
    /// Google OAuth: the keychain keeps the refresh token, and the client it was issued to
    /// (`oauth::google_client_key`).
    Google,
}

impl AuthKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthKind::Password => "password",
            AuthKind::Microsoft => "microsoft",
            AuthKind::Google => "google",
        }
    }
    pub fn parse(s: &str) -> AuthKind {
        match s {
            "microsoft" => AuthKind::Microsoft,
            "google" => AuthKind::Google,
            _ => AuthKind::Password,
        }
    }
}

impl Account {
    /// Where this account sends mail: its own SMTP server, else the one that goes with its IMAP
    /// server (`smtp::default_for`).
    pub fn smtp(&self) -> Option<(String, u16)> {
        match (&self.smtp_host, self.smtp_port) {
            (Some(h), p) if !h.trim().is_empty() => Some((h.trim().to_string(), p.unwrap_or(465))),
            _ => crate::smtp::default_for(&self.imap_host).map(|(h, p)| (h.to_string(), p)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderRole {
    Inbox,
    Sent,
    Drafts,
    Trash,
    Junk,
    Archive,
    All,
    Flagged,
    Important,
}

impl FolderRole {
    pub fn as_str(self) -> &'static str {
        match self {
            FolderRole::Inbox => "inbox",
            FolderRole::Sent => "sent",
            FolderRole::Drafts => "drafts",
            FolderRole::Trash => "trash",
            FolderRole::Junk => "junk",
            FolderRole::Archive => "archive",
            FolderRole::All => "all",
            FolderRole::Flagged => "flagged",
            FolderRole::Important => "important",
        }
    }

    pub fn parse(s: &str) -> Option<FolderRole> {
        Some(match s {
            "inbox" => FolderRole::Inbox,
            "sent" => FolderRole::Sent,
            "drafts" => FolderRole::Drafts,
            "trash" => FolderRole::Trash,
            "junk" => FolderRole::Junk,
            "archive" => FolderRole::Archive,
            "all" => FolderRole::All,
            "flagged" => FolderRole::Flagged,
            "important" => FolderRole::Important,
            _ => return None,
        })
    }

    pub fn friendly_name(self) -> &'static str {
        match self {
            FolderRole::Inbox => "Inbox",
            FolderRole::Sent => "Sent",
            FolderRole::Drafts => "Drafts",
            FolderRole::Trash => "Trash",
            FolderRole::Junk => "Junk",
            FolderRole::Archive => "Archive",
            FolderRole::All => "All Mail",
            FolderRole::Flagged => "Starred",
            FolderRole::Important => "Important",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: i64,
    pub account_id: i64,
    pub path: Vec<String>,
    pub display_name: String,
    pub role: Option<FolderRole>,
    pub selectable: bool,
    pub total: u32,
    pub unread: u32,
    pub synced_count: u32,
    /// Messages of ours in it that couldn't be sent (`Store::unsent`): Sent's red badge.
    pub unsent: u32,
    /// Messages of ours in it to be sent later (#26), not at their time yet.
    pub scheduled: u32,
    /// Raw (modified UTF-7) mailbox name used in IMAP commands.
    #[serde(skip)]
    pub raw_name: String,
}

/// A message of ours to be sent later (#26).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    /// Its queue entry, as the send events name it.
    pub id: i64,
    /// Unix seconds.
    pub send_at: i64,
}

/// A message to be sent later (#26), taken back to edit.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TakenBack {
    /// The composer's state, if it was written on this computer.
    pub draft: Option<serde_json::Value>,
    /// The message is still in Drafts, as a draft that isn't sent: what's edited replaces it.
    pub in_drafts: bool,
    /// The message it answers, for one opened from Drafts.
    pub replying_to: Option<i64>,
}

/// Why a message of ours wasn't sent, and what can be done about it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unsent {
    /// Its queue entry (`send_again`, `cancel_send`).
    pub id: i64,
    pub reason: String,
    /// It can go back into the composer (an answer to an invitation can't).
    pub editable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    pub id: i64,
    pub folder_id: i64,
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub date: i64,
    pub snippet: Option<String>,
    pub unread: bool,
    pub flagged: bool,
    pub has_attachments: bool,
    pub has_body: bool,
    /// Tag keywords (see `tags`), e.g. ["$label1", "projectx"].
    pub tags: Vec<String>,
    /// Replied to (\Answered, set by any client).
    pub answered: bool,
    /// Forwarded (Thunderbird's `$Forwarded` keyword).
    pub forwarded: bool,
    /// Our message, waiting to be sent (undo window, or retrying).
    pub sending: bool,
    /// Our message, refused by the server: not sent.
    pub send_failed: bool,
    /// Our message, to be sent later (#26): then, Unix seconds.
    pub send_at: Option<i64>,
    /// A draft being written here (open it with `open_draft`).
    pub draft_id: Option<i64>,
    /// Snoozed until then (a reminder still to go off), Unix seconds (see `tags::snooze_keyword`).
    pub snoozed_until: Option<i64>,
    /// Bytes, as the server counts them (the whole message, attachments too).
    pub size: i64,
    /// Its recipients (To, then Cc): what the list shows for mail of ours (Sent, Drafts).
    pub to: Vec<Addr>,
    /// Listed in All Mail, Important or Starred: the folder it's otherwise in (see
    /// `Store::elsewhere_sql`), shown on its row. None elsewhere, or when it's only there.
    pub elsewhere: Option<i64>,
    /// Its From domain is vouched for (`Store::from_vouched`): its domain's picture may show.
    pub from_vouched: bool,
    /// Its sender's check failed (#104, `messages.sender_auth`): forged, so the list marks it.
    pub sender_failed: bool,
    /// A reaction (#131, `messages.reaction`): its emoji. Only in a conversation's messages.
    pub reaction: Option<String>,
    /// The message it replies to (its In-Reply-To), when that's in the conversation: a
    /// reaction's message. Only in a conversation's messages.
    pub replies_to: Option<i64>,
    /// The message here it edits (#149: its `Chat-Edit`), when that counts: in this
    /// conversation, from the same address, the edit vouched for (`from_vouched`); an edit of an
    /// edit names the message first edited. Only in a conversation's messages.
    pub edits: Option<i64>,
}

/// What the actions need about the messages behind several picked rows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionInfo {
    /// The messages (a conversation's: those in the folder), newest first.
    pub ids: Vec<i64>,
    pub any_unread: bool,
    pub all_flagged: bool,
    /// Each message's tags, as `ids`.
    pub tag_sets: Vec<Vec<String>>,
    /// The latest reminder still to go off among them.
    pub snoozed_until: Option<i64>,
    /// Bytes, all together.
    pub size: i64,
    /// Each message's subject and size, as `ids` (forwarding them as attachments).
    pub subjects: Vec<String>,
    pub sizes: Vec<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub total: u32,
    pub messages: Vec<MessageSummary>,
    /// A search with `ListFilter::hide_trash`: how many more it found only in Trash or Spam.
    pub hidden_trash: u32,
}

/// Messages from one sender (see `Store::sender_messages`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SenderPage {
    pub account_id: i64,
    pub name: String,
    pub addr: String,
    pub total: u32,
    pub messages: Vec<MessageSummary>,
}

/// Which messages of a conversation to show: those in the current folder always; with
/// `all_folders`, also any outside Trash/Spam; with `include_trash`, also those in Trash/Spam.
#[derive(Debug, Clone, Copy, Default)]
pub struct ThreadScope {
    pub all_folders: bool,
    pub include_trash: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConversationScope {
    Folder,
    All,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: i64,
    pub folder_id: i64,
    pub subject: String,
    /// The user's own name for it, in the list of chats only (`Store::set_chat_name`).
    pub chat_name: Option<String>,
    pub participants: Vec<String>,
    /// Everyone in it but the user, senders and recipients, each address once (its name from
    /// the newest message that has one), the newest first, at most 8: a chat's members.
    pub members: Vec<Addr>,
    /// Who wrote the newest message.
    pub latest_from: Addr,
    /// The address of the newest one from someone else (ours when all are ours): the
    /// conversation's picture.
    pub from_addr: String,
    /// That message's From domain is vouched for: its domain's picture may show.
    pub from_vouched: bool,
    /// The newest message's recipients (To, then Cc): shown when all of it is ours.
    pub to: Vec<Addr>,
    pub message_count: u32,
    pub unread: bool,
    pub flagged: bool,
    pub has_attachments: bool,
    pub date: i64,
    pub snippet: Option<String>,
    pub latest_message_id: i64,
    /// Tags on any of the conversation's selected messages.
    pub tags: Vec<String>,
    /// The newest message from someone else was replied to (flagged \Answered, or a message
    /// of ours came after it).
    pub answered: bool,
    /// The newest message from someone else was forwarded.
    pub forwarded: bool,
    /// The newest message is ours, waiting to be sent / refused by the server.
    pub sending: bool,
    pub send_failed: bool,
    /// The newest message is ours, to be sent later (see `MessageSummary::send_at`).
    pub send_at: Option<i64>,
    /// The latest snooze time among its messages (see `MessageSummary::snoozed_until`).
    pub snoozed_until: Option<i64>,
    /// Listed in All Mail, Important or Starred: the folder its messages are otherwise in, as
    /// `MessageSummary::elsewhere`.
    pub elsewhere: Option<i64>,
}

/// A conversation as shown in the reader, plus how many of its messages the scope hid.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadView {
    pub messages: Vec<MessageSummary>,
    /// Hidden messages that are in other folders (outside Trash/Spam).
    pub hidden_other: u32,
    /// Hidden messages that are only in Trash/Spam.
    pub hidden_trash: u32,
    /// Shown as a chat: a message of it outside Trash and Spam is marked as one
    /// (`tags::CHAT_KEYWORD`).
    pub chat: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPage {
    pub total: u32,
    pub threads: Vec<ThreadSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Addr {
    pub name: Option<String>,
    pub addr: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// Position in the message's attachment list: stored attachments first, then omitted ones.
    pub index: usize,
    pub name: String,
    pub mime: String,
    pub size: usize,
    /// Available locally (in the stored message or the attachment cache).
    pub downloaded: bool,
    /// False for executable/script types, which are only saved, never opened directly.
    pub openable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDetail {
    pub id: i64,
    pub subject: String,
    pub from: Addr,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    /// Only a message of our own has these (a draft, a sent copy).
    pub bcc: Vec<Addr>,
    pub date: i64,
    pub html: Option<String>,
    pub text: Option<String>,
    pub attachments: Vec<Attachment>,
    pub has_remote_content: bool,
    /// Trackers taken out of its HTML (`trackers::remove`): never loaded, whatever's allowed.
    pub trackers: usize,
    /// The user chose "Load images" for this message before.
    pub remote_allowed: bool,
    /// The sender's own domain ("example.com", from "ann@mail.example.com"), for "Always from
    /// everyone at …"; None for mail services anyone has an address at (gmail.com…), and when
    /// the account's server checks senders and this one didn't pass (`Core::from_believed`).
    pub sender_domain: Option<String>,
    /// The topmost Authentication-Results vouches for the sender's own domain (any domain,
    /// gmail.com too); for the app's own use, not sent to the frontend.
    #[serde(skip)]
    pub sender_verified: bool,
    /// Who wrote the topmost Authentication-Results (`mime::auth_server`); the app's own use.
    #[serde(skip)]
    pub auth_server: Option<String>,
    /// The account's server checks senders and nothing vouched for this one
    /// (`Core::from_believed`): "Always load…" rules don't apply to it, and the reader says so.
    pub sender_unverified: bool,
    /// In the account's own Sent or Drafts: the user's, so not "unverified", and no sender's or
    /// domain's rule loads its images (a forwarded message there is anyone's).
    pub sender_own: bool,
    /// Its From domain is vouched for (`Store::from_vouched`): its domain's picture may show.
    pub from_vouched: bool,
    /// Whether its sender is who it says (#104), from the checks the account's server made on
    /// arrival (`mime::sender_check`); None for the user's own mail, and where the account's
    /// server can't be told to have written them (`Core::server_checks_senders`).
    pub sender_check: Option<SenderCheck>,
    /// Marked as spam (#104): it's in a Spam folder, or a spam filter on its way said so in its
    /// headers (`mime::spam_flagged`). Only ever a warning, so a header anyone could write is
    /// fine here: a forged one only adds a warning. None for the user's own mail.
    pub spam: Option<SpamMark>,
    pub tags: Vec<String>,
    /// How to leave the list it came from, by its List-Unsubscribe headers (`Core::unsubscribe`);
    /// None for mail without them, the user's own, and mail in Trash or Spam.
    pub unsubscribe: Option<UnsubscribeOffer>,
    /// The invitation it carries (`invite`), for the card over it.
    pub invite: Option<crate::invite::Invite>,
}

/// A message's sender as the account's server checked it on arrival (#104): its
/// Authentication-Results, the topmost. Shown only when it's forged (`Failed`): the checks
/// prove only the address, and a phisher's own domain passes them, so a pass vouches for
/// nothing the user should trust.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SenderCheck {
    pub state: SenderState,
    /// The From address's registrable domain.
    pub domain: String,
    /// Each check's result as the server wrote it ("pass", "fail", "softfail", "none"…).
    pub spf: Option<String>,
    pub dkim: Option<String>,
    pub dmarc: Option<String>,
    /// A forwarding server's seal: only ever keeps a forwarded message from `Failed`.
    pub arc: Option<String>,
    /// The server that checked, by the name it wrote (its authserv-id); None when it wrote none.
    pub checked_by: Option<String>,
}

/// Why a message reads as spam (#104).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SpamMark {
    /// In a Spam folder: the provider (or the user) put it there.
    Folder,
    /// Not in Spam, but a spam filter marked it in its headers.
    Filter,
}

/// Not a score: a number would suggest a precision that isn't there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SenderState {
    /// Its domain vouched for it: DMARC passed for it, or aligned DKIM or SPF (`sender_vouched`).
    Verified,
    /// Nothing vouched for it, and nothing says it's forged: much genuine mail is like this.
    NotVerified,
    /// DMARC failed for its domain, the domain asks for such mail to be quarantined or rejected,
    /// and no forwarding server's seal (ARC) passed.
    Failed,
}

/// What the reader's Unsubscribe button does for a message (#117), best method first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UnsubscribeMethod {
    /// A POST to the https: address (RFC 8058): only when the account's server checked a DKIM
    /// signature that covers List-Unsubscribe and List-Unsubscribe-Post.
    OneClick,
    /// A message to the mailto: address, sent from the account it came to.
    Mailto,
    /// The https: address opened in the browser: the sender's page takes it from there.
    Link,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsubscribeOffer {
    /// The best method the message allows.
    pub method: UnsubscribeMethod,
    /// Its https: address (one-click's, or the page to open), if it has one.
    pub https: Option<String>,
    /// The addresses its mailto: goes to (each of them, ", " between), if it has one.
    pub mailto: Option<String>,
    /// Its List-Id ("news.example.com"), which the list is known by; else its sender's address.
    pub list_id: Option<String>,
    /// When the list (or sender) was unsubscribed from in this account, Unix seconds.
    pub unsubscribed: Option<i64>,
}

/// How an unsubscribe went (`Core::unsubscribe`).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsubscribeOutcome {
    pub ok: bool,
    /// Why a one-click POST failed.
    pub failure: Option<UnsubscribeFailure>,
    /// The status the server refused it with.
    pub status: Option<u16>,
    /// The rest of the story, in English (for the log, and shown after the reason).
    pub detail: Option<String>,
    /// For a link: the address the window opens.
    pub link: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnsubscribeFailure {
    /// No connection: the name didn't resolve, or the server couldn't be reached.
    Offline,
    /// The server answered with something other than success (a redirect too: not followed).
    Refused,
    /// No answer in time.
    Timeout,
    /// Anything else: an address that isn't on the internet, a failed secure connection.
    Failed,
}

/// How much of a list's mail is in an account (`Core::unsubscribe_counts`): every message
/// from it but those in Trash or Spam, and how many of them were read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListCounts {
    pub messages: u32,
    pub read: u32,
    /// Counted by its List-Id (else by its sender's address).
    pub by_list: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncPhase {
    Idle,
    Connecting,
    Folders,
    Headers,
    Bodies,
    Error,
    /// The server rejected the stored credentials; sync is paused until they're updated.
    Auth,
    /// The server refused a connection for a temporary reason (connection limit reached by
    /// other apps/devices, bandwidth); sync retries on its own.
    Limited,
    /// The network is down or the connection broke (after sleep, a network change); sync
    /// reconnects on its own.
    Offline,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub account_id: i64,
    pub phase: SyncPhase,
    pub folder_id: Option<i64>,
    pub done: u64,
    pub total: u64,
    pub message: Option<String>,
}

/// An account's settings as Settings › Accounts shows them (servers included, unlike `Account`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDetails {
    pub id: i64,
    pub email: String,
    pub display_name: String,
    pub provider: Provider,
    pub imap_host: String,
    pub imap_port: u16,
    /// Where mail is sent from (the account's own server, or the default for its IMAP server).
    pub smtp_host: Option<String>,
    pub smtp_port: Option<u16>,
    /// The SMTP server is the default derived from the IMAP server, not one set for the account.
    pub smtp_default: bool,
    /// The outgoing server that goes with its IMAP server ("smtp.gmail.com:465"), if there's one.
    pub smtp_usual: Option<String>,
    /// Whole messages are downloaded, attachments included, for offline use.
    pub keep_attachments: bool,
    pub notifications: AccountNotifications,
}

/// How an account's notifications show (its page's Notifications tab). Within Settings ›
/// Notifications, which go for every account: an account can only hold back more.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountNotifications {
    /// New mail in its Inbox notifies. Snoozed mail coming back does either way: a reminder
    /// the user asked for.
    pub new_mail: bool,
    /// They say who it's from and the subject (off: only that there's mail).
    pub details: bool,
    /// They ask for a sound (the system's settings decide whether one plays); off: silent.
    pub sound: bool,
    /// Muted (#110): an account only kept an eye on. Nothing notifies, snoozed mail coming back
    /// neither (it comes back quietly), and the UI shows its unread counts subdued and lets Next
    /// unread pass it by. The other three stay as set, for when it's unmuted.
    pub muted: bool,
}

impl Default for AccountNotifications {
    fn default() -> Self {
        AccountNotifications { new_mail: true, details: true, sound: true, muted: false }
    }
}

/// An account's messages with attachments (Settings › Accounts › Offline); sizes are the
/// messages' sizes on the server.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentCounts {
    pub account_id: i64,
    /// Stored without their attachments: what keeping attachments (still) downloads.
    pub missing: u64,
    pub missing_bytes: u64,
    /// Stored with true attachments (what Remove takes away).
    pub kept: u64,
    pub kept_bytes: u64,
}

/// Email's databases on disk, and what compacting them would give back (Settings › Accounts).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsage {
    /// mail.db and bodies.db with their write-ahead logs.
    pub bytes: u64,
    /// About what compacting gives back: the databases' free pages (left by deleted mail, and
    /// reused by new mail meanwhile) and their write-ahead logs. At least this much.
    pub reclaimable_bytes: u64,
    /// Free space compacting needs on the way: the larger database is copied twice (a temporary
    /// copy, then into its log) before the space comes back.
    pub needed_bytes: u64,
    /// Free space on the data folder's disk (None where it can't be told).
    pub available_bytes: Option<u64>,
}

/// How much of an account is stored here (Settings › Accounts).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStorage {
    pub account_id: i64,
    pub messages: u64,
    /// Their size on the server (as it reports it).
    pub server_bytes: u64,
    /// Bodies and fetched attachments stored here.
    pub local_bytes: u64,
}

/// A message to send, as the composer has it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequest {
    pub account_id: i64,
    #[serde(default)]
    pub to: Vec<Addr>,
    #[serde(default)]
    pub cc: Vec<Addr>,
    #[serde(default)]
    pub bcc: Vec<Addr>,
    pub subject: String,
    /// The body as HTML (editor output plus any quoted original).
    pub html: String,
    /// Files to attach, by path.
    #[serde(default)]
    pub attachments: Vec<String>,
    /// The message this replies to: threading headers, then \Answered once sent.
    pub replying_to: Option<i64>,
    /// A reaction to `replying_to` (#131): this emoji goes in Gmail's format, `html` being what
    /// other mail programs show.
    #[serde(default)]
    pub reaction: Option<String>,
    /// An edit of `replying_to` (#149): it goes with a `Chat-Edit` header naming it, `html` being
    /// what's shown (the new text, under a quote of the old, for other mail programs).
    #[serde(default)]
    pub edit: bool,
    /// The message this forwards: `$Forwarded` once sent.
    pub forwarding: Option<i64>,
    /// Attachments of `forwarding` to send along (their `index`).
    #[serde(default)]
    pub forward_attachments: Vec<usize>,
    /// Whole messages to send along as attachments (.eml): forwarding several at once.
    #[serde(default)]
    pub forward_messages: Vec<i64>,
    /// The composer's own state, handed back by `cancel_send` (undo) to reopen it.
    pub draft: Option<serde_json::Value>,
    /// The draft this comes from: discarded once the message is queued.
    #[serde(default)]
    pub draft_id: Option<i64>,
    /// Send as this other address of the account (`identities`); None: its own address.
    #[serde(default)]
    pub from_identity: Option<i64>,
    /// `save_draft`: list it in Drafts (false until the user has changed something: a reply
    /// opened and closed again isn't a draft).
    #[serde(default = "yes")]
    pub listed: bool,
    /// A draft from the server (written in another app) that this one was opened from: it goes
    /// to Trash once this one is saved with a change, or sent, so Drafts shows one of them.
    #[serde(default)]
    pub replaces: Option<i64>,
    /// Seconds it waits before it goes out, for Undo (0: at once); none: `SEND_DELAY_MS`. The
    /// user's choice in Settings, for mail and for a chat's replies; at most `MAX_SEND_DELAY_MS`.
    #[serde(default)]
    pub delay_secs: Option<u32>,
    /// Send it later (#26): at this time, Unix milliseconds. It waits in Drafts till then.
    #[serde(default)]
    pub send_at: Option<i64>,
}

fn yes() -> bool {
    true
}

/// What a reply or forward starts from (see `Core::reply_context`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReplyMode {
    Reply,
    ReplyAll,
    Forward,
}

/// A reply or forward, prefilled: recipients, subject, and the quoted original to send under
/// the new text.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyContext {
    pub account_id: i64,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    pub subject: String,
    /// HTML appended under the new text (Gmail-style quote or forward block).
    pub quote_html: String,
    pub replying_to: Option<i64>,
    pub forwarding: Option<i64>,
    /// Forward: the original's attachments, sent along unless removed (`forward_attachments`).
    pub attachments: Vec<Attachment>,
    /// The address to answer from (see `identities::for_reply`); None: the account's own.
    pub from_identity: Option<i64>,
    /// Whether the original's remote pictures may load (as the reader has it): the quote shows
    /// them then, in the composer too.
    pub remote_allowed: bool,
}

/// A queued message: `id` for `cancel_send`, sent at `send_at` (ms) unless taken back.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendQueued {
    pub id: i64,
    pub send_at: i64,
    /// Its copy in Drafts or Sent.
    pub message_id: Option<i64>,
}

/// Where `next_unread` found the next unread item (a message, or a conversation in threaded lists).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextUnread {
    pub id: i64,
    /// Row index in the folder list.
    pub index: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    /// Pass to `undo_action`; None when nothing had to be sent.
    pub op_id: Option<i64>,
    /// True while the action can still be undone (moves wait a few seconds before sending).
    pub undoable: bool,
    /// Whether the messages went or changed. Without an `op_id` too: one only here (a draft not
    /// uploaded yet, a message to be sent later) is dropped with nothing for the server to do.
    pub changed: bool,
}

/// What emptying Trash or Spam did: how many messages, and the action, to undo while it waits.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEmptied {
    pub count: usize,
    #[serde(flatten)]
    pub action: ActionResult,
}

/// Events emitted by the core for the UI layer to forward.
#[derive(Debug, Clone)]
pub enum CoreEvent {
    FoldersChanged { account_id: i64 },
    MessagesChanged { folder_ids: Vec<i64> },
    MessageReady { id: i64 },
    /// Message `from`, in Drafts, is message `to` now, there (`folder_id`, in conversation
    /// `thread_id`): edited, scheduled, or put back. What showed the one shows the other.
    MessageReplaced { from: i64, to: i64, folder_id: i64, thread_id: Option<i64> },
    /// A queued action was rejected by the server and has been rolled back locally. `code`
    /// names a known cause, which the app says in the user's language (`message` is English).
    ActionFailed { message: String, code: Option<&'static str> },
    /// A queued message went out.
    Sent { account_id: i64, id: i64 },
    /// A queued message couldn't be sent; it stays queued (with its draft) as failed.
    SendFailed { account_id: i64, id: i64, message: String },
    Sync(SyncStatus),
    /// New unread mail arrived in a folder (not backfill), for notifications.
    NewMail { account_id: i64, folder_id: i64, messages: Vec<NewMessage> },
    /// Snoozed messages whose time came, set off here (back in the Inbox `folder_id`).
    SnoozeDue { account_id: i64, folder_id: i64, messages: Vec<NewMessage> },
    /// An export (`Core::export_account`) wrote `done` of `total` messages.
    ExportProgress { account_id: i64, done: u32, total: u32 },
    /// An export ended: written to `path` (a folder), or stopped (`cancelled`), or failed
    /// (`error`).
    ExportFinished(ExportResult),
}

/// How an export ended (see `CoreEvent::ExportFinished`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub account_id: i64,
    pub path: Option<String>,
    pub written: u32,
    pub partial: u32,
    pub failed: u32,
    pub cancelled: bool,
    pub error: Option<String>,
}

/// What exporting an account involves (for its dialog).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPlan {
    pub messages: u32,
    /// Not here whole: downloaded for the export.
    pub to_download: u32,
    pub download_bytes: u64,
}

/// An export under way.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportStatus {
    pub account_id: i64,
    pub done: u32,
    pub total: u32,
}

/// A new message in a conversation shown as a chat (#131), as its notification needs it.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatNote {
    /// The chat's subject (its first message's).
    pub subject: String,
    /// The user's own name for it, instead (`Store::set_chat_name`).
    pub name: Option<String>,
    /// What the message adds (its text without what it quotes), the start of it.
    pub text: Option<String>,
    /// The emoji, when it's a reaction.
    pub reaction: Option<String>,
}

/// A message that just arrived, as far as a notification needs it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewMessage {
    pub id: i64,
    pub from_name: String,
    pub from_addr: String,
    pub subject: String,
}

/// Message flag bits stored in `messages.flags`.
pub mod flags {
    pub const SEEN: i64 = 1;
    pub const FLAGGED: i64 = 2;
    pub const ANSWERED: i64 = 4;
    pub const DRAFT: i64 = 8;
    pub const DELETED: i64 = 16;
}
