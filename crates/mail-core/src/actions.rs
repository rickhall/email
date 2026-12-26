//! User actions on messages (archive, delete, move, spam, read/unread, star).
//!
//! An action is applied to the local store at once (the UI never waits) and its server side is
//! queued as [`ServerOp`]s in `pending_ops`, sent in order on the interactive connection. Moves
//! wait [`UNDO_WINDOW_MS`] first, so undo just cancels the queued ops and restores the snapshot.
//!
//! Gmail and other servers differ in what an action means on the server:
//!
//! | action  | Gmail                                             | other IMAP                       |
//! |---------|---------------------------------------------------|----------------------------------|
//! | archive | remove \Inbox and user labels ("unfiled")          | MOVE to the \Archive folder      |
//! | trash   | MOVE to [Gmail]/Trash                              | MOVE to \Trash                   |
//! | move    | remove current label, add target label             | MOVE to target                   |
//! | spam    | MOVE to [Gmail]/Spam                               | MOVE to \Junk                    |
//! | flags   | STORE once (flags are per message)                 | STORE on every copy              |
//!
//! Gmail operations address a message by its All Mail UID when it has one, since that copy
//! carries every label; messages in Trash/Spam (not in All Mail) use their copy there.

use std::collections::{HashMap, HashSet};

use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};

use crate::model::{Folder, FolderRole, flags};
use crate::store::{LocalChange, Store};

/// Moves wait this long before being sent, so they can be undone without a server round trip.
pub const UNDO_WINDOW_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Archive,
    Trash,
    /// Only from Trash or Spam: remove from the server for good.
    DeleteForever,
    #[serde(rename_all = "camelCase")]
    Move { target_folder_id: i64 },
    Spam,
    NotSpam,
    Read,
    Unread,
    Flag,
    Unflag,
    /// Add (`on`) or remove a tag keyword (Thunderbird-compatible IMAP keyword).
    Tag { keyword: String, on: bool },
    /// After sending a reply: \Answered on the original.
    MarkReplied,
    /// After forwarding: `$Forwarded` on the original (Thunderbird's keyword).
    MarkForwarded,
    /// A reminder: at `until` (Unix seconds) the message comes back unread at the top of the
    /// Inbox. It stays where it is meanwhile, with the time as a keyword on it (see
    /// `tags::SNOOZE_PREFIX`); snoozing again replaces the time.
    Snooze { until: i64 },
    /// Cancel the reminder.
    Unsnooze,
    /// The reminder went off (sent at once; see `tags::SNOOZE_PREFIX`).
    Wake,
    /// A bookkeeping keyword (not a tag) on or off.
    #[serde(skip)]
    SetKeyword { keyword: String, on: bool },
}

impl Action {
    fn is_flags(&self) -> bool {
        matches!(
            self,
            Action::Read
                | Action::Unread
                | Action::Flag
                | Action::Unflag
                | Action::Tag { .. }
                | Action::MarkReplied
                | Action::MarkForwarded
                | Action::Wake
                | Action::SetKeyword { .. }
        )
    }

    /// It needs a server that keeps keywords we make up (`Account::keywords`).
    pub fn needs_keywords(&self) -> bool {
        matches!(self, Action::Tag { on: true, .. } | Action::Snooze { .. })
    }
}

/// Several plans as one (their commands in order).
fn merge(parts: Vec<Planned>, delay_ms: i64) -> Planned {
    let mut out = Planned { change: LocalChange::default(), ops: vec![], folders: vec![], delay_ms };
    for p in parts {
        out.change.message_ids.extend(p.change.message_ids);
        out.change.remove.extend(p.change.remove);
        out.change.add.extend(p.change.add);
        out.change.add_known.extend(p.change.add_known);
        out.change.flags.extend(p.change.flags);
        out.change.tags.extend(p.change.tags);
        out.ops.extend(p.ops);
        out.folders.extend(p.folders);
    }
    out.change.message_ids.sort_unstable();
    out.change.message_ids.dedup();
    out.folders.sort_unstable();
    out.folders.dedup();
    out
}

/// The message's snooze keywords (pending and gone off) that `keep` doesn't want.
fn snooze_keywords(store: &Store, id: i64, keep: impl Fn(&str) -> bool) -> Result<Vec<String>> {
    Ok(crate::tags::parse(&store.message_keywords(id)?)
        .into_iter()
        .filter(|k| (crate::tags::snooze_time(k).is_some() || crate::tags::woke_time(k).is_some()) && !keep(k))
        .collect())
}

/// Keywords off (each on its own message), as plans.
fn keywords_off(store: &Store, account_id: i64, gmail: bool, off: Vec<(i64, String)>, context: i64) -> Result<Vec<Planned>> {
    off.into_iter()
        .map(|(id, keyword)| plan_basic(store, account_id, gmail, Action::SetKeyword { keyword, on: false }, &[id], context))
        .collect()
}

/// Snooze: the time as a keyword, replacing earlier ones (pending or gone off). Nothing moves.
fn plan_snooze(store: &Store, account_id: i64, gmail: bool, until: i64, ids: &[i64], context: i64) -> Result<Planned> {
    let keyword = crate::tags::snooze_keyword(until);
    let mut off = Vec::new();
    for &id in ids {
        off.extend(snooze_keywords(store, id, |k| k == keyword)?.into_iter().map(|k| (id, k)));
    }
    let mut parts = keywords_off(store, account_id, gmail, off, context)?;
    parts.push(plan_basic(store, account_id, gmail, Action::SetKeyword { keyword, on: true }, ids, context)?);
    Ok(merge(parts, UNDO_WINDOW_MS))
}

/// Unsnooze: the pending time goes.
fn plan_unsnooze(store: &Store, account_id: i64, gmail: bool, ids: &[i64], context: i64) -> Result<Planned> {
    let mut off = Vec::new();
    for &id in ids {
        off.extend(snooze_keywords(store, id, |k| crate::tags::snooze_time(k).is_none())?.into_iter().map(|k| (id, k)));
    }
    Ok(merge(keywords_off(store, account_id, gmail, off, context)?, UNDO_WINDOW_MS))
}

/// The time came: `$snooze-T` becomes `$woke-T` (so other clients don't do this again, and sort
/// the message by T in the Inbox), unread, and back to the Inbox if it left. The keywords go
/// first, so on servers where they belong to a folder's copy they move along.
fn plan_wake(store: &Store, account_id: i64, gmail: bool, ids: &[i64], context: i64) -> Result<Planned> {
    let folders = store.folders(account_id)?;
    let inbox = find_role(&folders, FolderRole::Inbox, gmail).ok_or_else(|| anyhow!("This account has no Inbox."))?;
    let mut parts = Vec::new();
    let mut away = Vec::new();
    for &id in ids {
        let keywords = store.message_keywords(id)?;
        let Some(at) = crate::tags::snoozed_until(&keywords) else { continue };
        let off: Vec<(i64, String)> = snooze_keywords(store, id, |_| false)?.into_iter().map(|k| (id, k)).collect();
        parts.extend(keywords_off(store, account_id, gmail, off, context)?);
        let woke = crate::tags::woke_keyword(at);
        parts.push(plan_basic(store, account_id, gmail, Action::SetKeyword { keyword: woke, on: true }, &[id], context)?);
        if !store.message_folder_ids(id)?.contains(&inbox.id) {
            away.push(id);
        }
    }
    parts.push(plan_basic(store, account_id, gmail, Action::Unread, ids, context)?);
    if !away.is_empty() && inbox.id != context {
        parts.push(plan_basic(store, account_id, gmail, Action::Move { target_folder_id: inbox.id }, &away, context)?);
    }
    Ok(merge(parts, 0))
}

/// Archive, delete, move: a message whose snooze went off loses `$woke-` on the way out (it
/// sorts by that time only while in the Inbox). A pending snooze stays (archiving something
/// to be reminded of it is the point), except into Trash or Spam: deleted, it's not wanted
/// back. The keywords go first, as for snooze.
fn plan_leaving(store: &Store, account_id: i64, gmail: bool, action: Action, ids: &[i64], context: i64) -> Result<Planned> {
    let binned = match &action {
        Action::Trash | Action::Spam => true,
        Action::Move { target_folder_id } => store
            .folders(account_id)?
            .iter()
            .any(|f| f.id == *target_folder_id && matches!(f.role, Some(FolderRole::Trash | FolderRole::Junk))),
        _ => false,
    };
    let moved = plan_basic(store, account_id, gmail, action, ids, context)?;
    let mut off = Vec::new();
    for &id in ids {
        off.extend(snooze_keywords(store, id, |k| !binned && crate::tags::snooze_time(k).is_some())?.into_iter().map(|k| (id, k)));
        // Nor is one to be sent later (#26): put back in Drafts one day, it'd go out at once.
        off.extend(crate::tags::parse(&store.message_keywords(id)?).into_iter().filter(|k| crate::tags::is_send_mark(k)).map(|k| (id, k)));
    }
    if off.is_empty() {
        return Ok(moved);
    }
    let delay = moved.delay_ms;
    let mut parts = keywords_off(store, account_id, gmail, off, context)?;
    parts.push(moved);
    Ok(merge(parts, delay))
}

/// Where a message is in its folder on the server: its IMAP UID, or the id another service
/// gives it (Microsoft Graph's). `Uid(0)` is a copy whose address isn't known yet (see
/// [`ServerOp::FindByMessageId`]). Untagged: a queued command saved before there were ids, with
/// `"uid": 5`, reads as `Uid(5)`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Remote {
    Uid(u32),
    Id(String),
}

impl Remote {
    /// A copy whose address isn't known yet.
    pub const UNKNOWN: Remote = Remote::Uid(0);

    /// A folder copy's address as the store has it: its UID, else its id (None: neither yet).
    pub fn of(uid: Option<u32>, remote_id: Option<String>) -> Option<Remote> {
        match (uid, remote_id) {
            (Some(uid), _) => Some(Remote::Uid(uid)),
            (None, Some(id)) => Some(Remote::Id(id)),
            (None, None) => None,
        }
    }

    /// Its IMAP UID (None: a service's id).
    pub fn uid(&self) -> Option<u32> {
        match self {
            Remote::Uid(uid) => Some(*uid),
            Remote::Id(_) => None,
        }
    }

    /// Its service id (None: an IMAP UID).
    pub fn id(&self) -> Option<&str> {
        match self {
            Remote::Uid(_) => None,
            Remote::Id(id) => Some(id),
        }
    }

    /// Its address is known (not [`Remote::UNKNOWN`]).
    pub fn is_known(&self) -> bool {
        *self != Remote::UNKNOWN
    }
}

impl From<u32> for Remote {
    fn from(uid: u32) -> Remote {
        Remote::Uid(uid)
    }
}

impl std::fmt::Display for Remote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Remote::Uid(uid) => write!(f, "UID {uid}"),
            Remote::Id(id) => write!(f, "id {id}"),
        }
    }
}

/// One server command, addressed by folder raw name and the message's [`Remote`] address there.
/// Saved (in `pending_ops`) under `uid` and `uids`, as before there were ids, so an older build
/// still runs the commands this one queued by UID (one by a service's id it can't read: it drops
/// it, but it can't reach a service either); `at` reads too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ServerOp {
    /// Gmail: change labels (`add`/`remove` are X-GM-LABELS values, e.g. `\Inbox`, `Work`).
    Labels {
        folder: String,
        #[serde(rename = "uid", alias = "at")]
        at: Remote,
        add: Vec<String>,
        remove: Vec<String>,
    },
    Move {
        folder: String,
        #[serde(rename = "uid", alias = "at")]
        at: Remote,
        target: String,
    },
    /// `flag` is an IMAP flag such as `\Seen`.
    Flags {
        folder: String,
        #[serde(rename = "uid", alias = "at")]
        at: Remote,
        flag: String,
        on: bool,
    },
    /// [`ServerOp::Flags`] for many messages of one folder in one command (see `batch_flags`).
    FlagsMany {
        folder: String,
        #[serde(rename = "uids", alias = "at")]
        at: Vec<Remote>,
        flag: String,
        on: bool,
    },
    /// [`ServerOp::Move`] for many messages of one folder (up to [`MANY`]; see `batch_moves`).
    MoveMany {
        folder: String,
        #[serde(rename = "uids", alias = "at")]
        at: Vec<Remote>,
        target: String,
    },
    /// Gmail: [`ServerOp::Labels`] for many messages of one folder (up to [`MANY`]; archiving
    /// many from the Inbox).
    LabelsMany {
        folder: String,
        #[serde(rename = "uids", alias = "at")]
        at: Vec<Remote>,
        add: Vec<String>,
        remove: Vec<String>,
    },
    /// \Deleted + UID EXPUNGE (permanent).
    Expunge {
        folder: String,
        #[serde(rename = "uid", alias = "at")]
        at: Remote,
    },
    /// [`ServerOp::Expunge`] for many messages of one folder (emptying Trash or Spam; see
    /// `batch_flags`).
    ExpungeMany {
        folder: String,
        #[serde(rename = "uids", alias = "at")]
        at: Vec<Remote>,
    },
    /// Gmail: run `then` on the message's copy in `folder` (All Mail), found by X-GM-MSGID when
    /// sent, because its UID there wasn't known yet. Label changes must go to All Mail: sent to
    /// the Inbox (or a label) copy, removing that folder's own label is ignored (`OK`, no change).
    Find { folder: String, gm_msgid: u64, then: Box<ServerOp> },
    /// Other servers: run `then` (addressed to [`Remote::UNKNOWN`]) on the message found in its
    /// folder by Message-ID when sent: a copy we moved there whose address wasn't known yet. It
    /// runs after the queued commands that put it there (see `Core::apply_action`).
    FindByMessageId { message_id: String, then: Box<ServerOp> },
    /// Store a message (base64 of the raw message) in `folder`, marked read: a copy of mail we
    /// sent, on servers that don't file it themselves.
    Append { folder: String, raw: String },
    /// Store a message of this account in `folder` of another, `account_id` (#107): the whole
    /// message kept as `body` (`transfer_bodies`), with its flags (an IMAP flag list) and its
    /// date (Unix seconds, as its internal date). Sent first, over a connection of that account
    /// (`sync::run_transfer`): the commands after it, removing the message here, only go once
    /// it's there. One tried before (an APPEND that may have got there without being recorded,
    /// as when the app quit meanwhile) is looked for first, by its `message_id` (no brackets)
    /// and its size (`MailSession::add_whole`).
    Transfer { account_id: i64, folder: String, body: i64, flags: String, date: i64, message_id: Option<String> },
    /// Put a draft written here in the server's Drafts, `folder` (#24): the version with this
    /// Message-ID (none: just take it away), kept as `body` (`transfer_bodies`), unless it's there
    /// already (sent before without that being recorded). Then the versions before it, `stale`
    /// (their Message-IDs), go for good; through `trash` on Gmail, where a message taken out of
    /// Drafts alone stays in All Mail.
    Draft { draft: i64, folder: String, trash: Option<String>, message_id: Option<String>, body: Option<i64>, stale: Vec<String> },
    /// Microsoft Graph, on an account whose tags and snooze go there (`crate::graph`): a tag,
    /// as the category `category` (name, colour), or else one of the app's markers, on every
    /// copy of the message with this Message-ID.
    Graph { message_id: String, keyword: String, category: Option<(String, String)>, on: bool },
    /// Microsoft Graph: report the message with this Message-ID as junk or not junk, which
    /// teaches Outlook's filter (and its blocked/safe senders). The move itself is done over
    /// IMAP; a report that fails is only logged.
    GraphReport { message_id: String, junk: bool },
}

/// A command for many messages that the server refused for some of them, `at`, and did for the
/// rest: the context of the first refusal.
#[derive(Debug)]
pub struct PartlyRefused {
    pub at: Vec<Remote>,
    pub of: usize,
}

impl std::fmt::Display for PartlyRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "refused for {} of {} messages", self.at.len(), self.of)
    }
}

impl ServerOp {
    /// A command for many messages, for only those at `these` (another command: as it is).
    pub fn only(&self, these: &[Remote]) -> ServerOp {
        let mut op = self.clone();
        if let ServerOp::FlagsMany { at, .. } | ServerOp::MoveMany { at, .. } | ServerOp::LabelsMany { at, .. } | ServerOp::ExpungeMany { at, .. } = &mut op {
            at.retain(|a| these.contains(a));
        }
        op
    }

    /// What it does, for the log: the command, its folder and address, never a message's content.
    pub fn describe(&self) -> String {
        match self {
            ServerOp::Labels { folder, at, add, remove } => format!("labels on {at} in {folder:?} (add {add:?}, remove {remove:?})"),
            ServerOp::Move { folder, at, target } => format!("move {at} from {folder:?} to {target:?}"),
            ServerOp::MoveMany { folder, at, target } => format!("move {} messages from {folder:?} to {target:?}", at.len()),
            ServerOp::LabelsMany { folder, at, add, remove } => {
                format!("labels on {} messages in {folder:?} (add {add:?}, remove {remove:?})", at.len())
            }
            ServerOp::Flags { folder, at, flag, on } => format!("{} {flag} on {at} in {folder:?}", if *on { "set" } else { "clear" }),
            ServerOp::FlagsMany { folder, at, flag, on } => {
                format!("{} {flag} on {} messages in {folder:?}", if *on { "set" } else { "clear" }, at.len())
            }
            ServerOp::Expunge { folder, at } => format!("expunge {at} in {folder:?}"),
            ServerOp::ExpungeMany { folder, at } => format!("expunge {} messages in {folder:?}", at.len()),
            ServerOp::Find { folder, gm_msgid, then } => format!("find X-GM-MSGID {gm_msgid} in {folder:?}, then {}", then.describe()),
            ServerOp::FindByMessageId { then, .. } => format!("find by Message-ID, then {}", then.describe()),
            ServerOp::Append { folder, raw } => format!("append {} bytes (base64) to {folder:?}", raw.len()),
            ServerOp::Transfer { account_id, folder, body, .. } => format!("transfer message {body} to account {account_id}'s {folder:?}"),
            ServerOp::Draft { draft, folder, message_id, stale, .. } => {
                format!("draft {draft} in {folder:?}: {}, {} version(s) before it taken out", if message_id.is_some() { "added" } else { "removed" }, stale.len())
            }
            ServerOp::Graph { keyword, on, .. } => format!("Graph: {} {keyword}", if *on { "set" } else { "clear" }),
            ServerOp::GraphReport { junk, .. } => format!("Graph: report as {}", if *junk { "junk" } else { "not junk" }),
        }
    }

    /// The same command addressed to `at` (for `Find`, once the address is known).
    pub fn addressed(&self, at: Remote) -> ServerOp {
        let mut op = self.clone();
        match &mut op {
            ServerOp::Labels { at: a, .. } | ServerOp::Move { at: a, .. } | ServerOp::Flags { at: a, .. } | ServerOp::Expunge { at: a, .. } => *a = at,
            ServerOp::Find { .. }
            | ServerOp::FindByMessageId { .. }
            | ServerOp::Append { .. }
            | ServerOp::Transfer { .. }
            | ServerOp::Draft { .. }
            | ServerOp::Graph { .. }
            | ServerOp::GraphReport { .. }
            | ServerOp::FlagsMany { .. }
            | ServerOp::MoveMany { .. }
            | ServerOp::LabelsMany { .. }
            | ServerOp::ExpungeMany { .. } => {}
        }
        op
    }

    /// The address it's sent to (None: not addressed to one message).
    pub fn at(&self) -> Option<&Remote> {
        match self {
            ServerOp::Labels { at, .. } | ServerOp::Move { at, .. } | ServerOp::Flags { at, .. } | ServerOp::Expunge { at, .. } => Some(at),
            ServerOp::Find { .. }
            | ServerOp::FindByMessageId { .. }
            | ServerOp::Append { .. }
            | ServerOp::Transfer { .. }
            | ServerOp::Draft { .. }
            | ServerOp::Graph { .. }
            | ServerOp::GraphReport { .. }
            | ServerOp::FlagsMany { .. }
            | ServerOp::MoveMany { .. }
            | ServerOp::LabelsMany { .. }
            | ServerOp::ExpungeMany { .. } => None,
        }
    }

    /// The folder it's sent to.
    pub fn folder(&self) -> &str {
        match self {
            ServerOp::Labels { folder, .. }
            | ServerOp::Move { folder, .. }
            | ServerOp::Flags { folder, .. }
            | ServerOp::FlagsMany { folder, .. }
            | ServerOp::MoveMany { folder, .. }
            | ServerOp::LabelsMany { folder, .. }
            | ServerOp::Expunge { folder, .. }
            | ServerOp::ExpungeMany { folder, .. }
            | ServerOp::Find { folder, .. }
            | ServerOp::Append { folder, .. }
            | ServerOp::Draft { folder, .. }
            | ServerOp::Transfer { folder, .. } => folder,
            ServerOp::FindByMessageId { then, .. } => then.folder(),
            ServerOp::Graph { .. } | ServerOp::GraphReport { .. } => "",
        }
    }

    /// It looks the message up when sent, so it depends on the commands queued before it.
    pub fn is_lookup(&self) -> bool {
        matches!(self, ServerOp::Find { .. } | ServerOp::FindByMessageId { .. })
    }
}

/// Teach the spam filter that message `id` is (`junk`) or isn't spam, before it's moved:
/// Thunderbird's `$Junk`/`$NotJunk` keywords on its copy `at` where the server keeps keywords
/// (filters and other clients train on them; Gmail learns from the move itself, Exchange keeps
/// none), and a report through Graph on a Microsoft account that allows it.
#[allow(clippy::too_many_arguments)]
fn spam_signals(
    store: &Store,
    account_id: i64,
    gmail: bool,
    id: i64,
    junk: bool,
    at: Option<(String, Remote)>,
    change: &mut LocalChange,
    ops: &mut Vec<ServerOp>,
    wrap: &dyn Fn(ServerOp) -> ServerOp,
) -> Result<()> {
    if store.account_uses_graph(account_id)? {
        if let Some(message_id) = store.message_header_id(id)?.filter(|m| !m.is_empty()) {
            ops.push(ServerOp::GraphReport { message_id, junk });
        }
    }
    if !gmail && store.account_keeps_keywords(account_id)? {
        if let Some((folder, at)) = at {
            for (flag, on) in [("$junk", junk), ("$notjunk", !junk)] {
                ops.push(wrap(ServerOp::Flags { folder: folder.clone(), at: at.clone(), flag: flag.into(), on }));
                change.tags.push((id, flag.into(), on));
            }
        }
    }
    Ok(())
}

/// What applying an action produced.
pub struct Planned {
    pub change: LocalChange,
    pub ops: Vec<ServerOp>,
    /// Folders touched on the server (re-synced once the ops are sent).
    pub folders: Vec<i64>,
    pub delay_ms: i64,
}

/// Gmail X-GM-LABELS value for a label-backed folder.
fn gmail_label(f: &Folder) -> Option<String> {
    Some(match f.role {
        Some(FolderRole::Inbox) => "\\Inbox".into(),
        Some(FolderRole::Sent) => "\\Sent".into(),
        Some(FolderRole::Drafts) => "\\Draft".into(),
        Some(FolderRole::Important) => "\\Important".into(),
        Some(FolderRole::Flagged) => "\\Starred".into(),
        Some(FolderRole::All | FolderRole::Trash | FolderRole::Junk) => return None,
        Some(FolderRole::Archive) | None => f.raw_name.clone(),
    })
}

fn find_role(folders: &[Folder], role: FolderRole, gmail: bool) -> Option<&Folder> {
    let mut matching = folders.iter().filter(|f| f.role == Some(role) && f.selectable);
    if gmail {
        // Prefer Gmail's own system folder if a user folder happens to share the role.
        let all: Vec<&Folder> = matching.collect();
        all.iter()
            .copied()
            .find(|f| f.raw_name.starts_with("[Gmail]/") || f.raw_name.starts_with("[Google Mail]/"))
            .or(all.first().copied())
    } else {
        matching.next()
    }
}

/// Plan an action on `message_ids`, viewed in `context` (the folder on screen).
pub fn plan(
    store: &Store,
    account_id: i64,
    gmail: bool,
    action: Action,
    message_ids: &[i64],
    context: i64,
) -> Result<Planned> {
    match action {
        Action::Snooze { until } => plan_snooze(store, account_id, gmail, until, message_ids, context),
        Action::Unsnooze => plan_unsnooze(store, account_id, gmail, message_ids, context),
        Action::Wake => plan_wake(store, account_id, gmail, message_ids, context),
        Action::Archive | Action::Trash | Action::Spam | Action::Move { .. } => {
            let mut p = plan_leaving(store, account_id, gmail, action, message_ids, context)?;
            p.ops = batch_moves(batch_flags(p.ops));
            Ok(p)
        }
        _ => {
            let mut p = plan_basic(store, account_id, gmail, action, message_ids, context)?;
            p.ops = batch_flags(p.ops);
            Ok(p)
        }
    }
}

/// The same flag change on many messages of a folder (marking a folder read, a selection of
/// messages starred), or many deleted for good (emptying Trash), as one command per folder
/// instead of one per message. Only plain commands whose address is known; the rest keep their
/// place.
pub fn batch_flags(ops: Vec<ServerOp>) -> Vec<ServerOp> {
    if ops.len() < 2 {
        return ops;
    }
    let mut out: Vec<ServerOp> = Vec::new();
    for op in ops {
        match op {
            ServerOp::Flags { folder, at, flag, on } if at.is_known() => {
                let k = out.iter().position(|o| {
                    matches!(o, ServerOp::FlagsMany { folder: f, flag: g, on: o_on, .. } if *f == folder && *g == flag && *o_on == on)
                });
                match k {
                    Some(k) => {
                        if let ServerOp::FlagsMany { at: many, .. } = &mut out[k] {
                            many.push(at);
                        }
                    }
                    None => out.push(ServerOp::FlagsMany { folder, at: vec![at], flag, on }),
                }
            }
            ServerOp::Expunge { folder, at } if at.is_known() => {
                match out.iter_mut().find(|o| matches!(o, ServerOp::ExpungeMany { folder: f, .. } if *f == folder)) {
                    Some(ServerOp::ExpungeMany { at: many, .. }) => many.push(at),
                    _ => out.push(ServerOp::ExpungeMany { folder, at: vec![at] }),
                }
            }
            other => out.push(other),
        }
    }
    // One message alone stays a plain command.
    out.into_iter()
        .map(|o| match o {
            ServerOp::FlagsMany { folder, mut at, flag, on } if at.len() == 1 => ServerOp::Flags { folder, at: at.remove(0), flag, on },
            ServerOp::FlagsMany { folder, mut at, flag, on } => {
                at.sort_unstable();
                at.dedup();
                ServerOp::FlagsMany { folder, at, flag, on }
            }
            ServerOp::ExpungeMany { folder, mut at } if at.len() == 1 => ServerOp::Expunge { folder, at: at.remove(0) },
            ServerOp::ExpungeMany { folder, mut at } => {
                at.sort_unstable();
                at.dedup();
                ServerOp::ExpungeMany { folder, at }
            }
            o => o,
        })
        .collect()
}

/// The most messages one batched move or label change is for: each is a queued command of its
/// own, so a dropped connection goes on from the next one, and a refusal puts back only its
/// messages.
pub const MANY: usize = 500;

/// Many messages leaving a folder (archived, deleted, moved) as one command per [`MANY`]
/// messages, not one each: 10,000 archived is 20 commands. The moves and label changes of
/// messages whose address is known are grouped by folder and destination, after the action's
/// other commands (a message's flags are changed before it leaves); the rest keep their place.
/// One message alone stays a plain command.
pub fn batch_moves(ops: Vec<ServerOp>) -> Vec<ServerOp> {
    let mut out: Vec<ServerOp> = Vec::new();
    let mut moves: Vec<ServerOp> = Vec::new();
    for op in ops {
        match op {
            ServerOp::Move { folder, at, target } if at.is_known() => {
                match moves.iter_mut().find(|o| matches!(o, ServerOp::MoveMany { folder: f, target: t, .. } if *f == folder && *t == target)) {
                    Some(ServerOp::MoveMany { at: many, .. }) => many.push(at),
                    _ => moves.push(ServerOp::MoveMany { folder, at: vec![at], target }),
                }
            }
            ServerOp::Labels { folder, at, add, remove } if at.is_known() => {
                let same = |o: &&mut ServerOp| matches!(o, ServerOp::LabelsMany { folder: f, add: a, remove: r, .. } if *f == folder && *a == add && *r == remove);
                match moves.iter_mut().find(same) {
                    Some(ServerOp::LabelsMany { at: many, .. }) => many.push(at),
                    _ => moves.push(ServerOp::LabelsMany { folder, at: vec![at], add, remove }),
                }
            }
            other => out.push(other),
        }
    }
    for group in moves {
        match group {
            ServerOp::MoveMany { folder, mut at, target } => {
                at.sort_unstable();
                at.dedup();
                if let [one] = &at[..] {
                    out.push(ServerOp::Move { folder, at: one.clone(), target });
                } else {
                    out.extend(at.chunks(MANY).map(|part| ServerOp::MoveMany { folder: folder.clone(), at: part.to_vec(), target: target.clone() }));
                }
            }
            ServerOp::LabelsMany { folder, mut at, add, remove } => {
                at.sort_unstable();
                at.dedup();
                if let [one] = &at[..] {
                    out.push(ServerOp::Labels { folder, at: one.clone(), add, remove });
                } else {
                    out.extend(at.chunks(MANY).map(|part| ServerOp::LabelsMany {
                        folder: folder.clone(),
                        at: part.to_vec(),
                        add: add.clone(),
                        remove: remove.clone(),
                    }));
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// [`plan`] for one action, without the snooze bookkeeping.
fn plan_basic(
    store: &Store,
    account_id: i64,
    gmail: bool,
    action: Action,
    message_ids: &[i64],
    context: i64,
) -> Result<Planned> {
    let folders = store.folders(account_id)?;
    let by_id: HashMap<i64, &Folder> = folders.iter().map(|f| (f.id, f)).collect();
    let ctx = *by_id.get(&context).ok_or_else(|| anyhow!("unknown folder"))?;
    let role = |r| find_role(&folders, r, gmail);
    let all_mail = if gmail { role(FolderRole::All) } else { None };

    let mut change = LocalChange { message_ids: message_ids.to_vec(), ..Default::default() };
    let mut ops = Vec::new();
    let mut touched: HashSet<i64> = HashSet::from([context]);

    for &id in message_ids {
        let in_folders: Vec<i64> = store.message_folder_ids(id)?;
        let mut copies = store.message_copies(id)?; // (folder id, raw, address)
        // Other servers: copies we moved that are waiting for their address, addressed as
        // `Remote::UNKNOWN` and looked up by Message-ID when sent (see `wrap`). Gmail finds them
        // by X-GM-MSGID.
        let header_id = if gmail { None } else { store.message_header_id(id)?.filter(|m| !m.is_empty()) };
        if header_id.is_some() {
            copies.extend(store.message_waiting_copies(id)?.into_iter().map(|(f, raw)| (f, raw, Remote::UNKNOWN)));
        }
        let copy_in = |fid: i64| copies.iter().find(|c| c.0 == fid).map(|c| (c.1.clone(), c.2.clone()));
        // A conversation's revealed messages may live outside the folder on screen: use the
        // copy in view when there is one, else the message's own copy (non-Trash first).
        let any_copy = || {
            let is_bin = |fid: &i64| by_id.get(fid).is_some_and(|f| matches!(f.role, Some(FolderRole::Trash | FolderRole::Junk)));
            copies.iter().find(|c| !is_bin(&c.0)).or(copies.first()).map(|c| (c.0, c.1.clone(), c.2.clone()))
        };
        // Gmail: All Mail's copy (see `ServerOp::Find`) with its UID, or found by X-GM-MSGID when
        // sent if that UID isn't known yet (new mail synced through the Inbox first).
        let all_mail_copy = all_mail.and_then(|a| copies.iter().find(|c| c.0 == a.id)).map(|c| (c.0, c.1.clone(), c.2.clone()));
        // Gmail: in All Mail on the server (its copy there has a UID), it isn't in Trash or
        // Spam there. A copy waiting in either (put there here, and the move never made) is left
        // over: it doesn't count, or the message would be looked for in Trash and never found,
        // and deleting it again would do nothing as it's "already there".
        let left_over = |f: &i64| {
            gmail
                && all_mail_copy.as_ref().is_some_and(|c| c.2.is_known())
                && by_id.get(f).is_some_and(|f| matches!(f.role, Some(FolderRole::Trash | FolderRole::Junk)))
                && !copies.iter().any(|c| c.0 == *f && c.2.is_known())
        };
        let in_folders: Vec<i64> = in_folders.iter().copied().filter(|f| !left_over(f)).collect();
        // (Messages in Trash/Spam aren't in All Mail: those use their copy there, a real folder.)
        let bin = in_folders
            .iter()
            .filter_map(|f| by_id.get(f))
            .find(|f| matches!(f.role, Some(FolderRole::Trash | FolderRole::Junk)))
            .copied();
        // Gmail, a message just put in Trash or Spam (the move still queued, or not synced
        // back): no UID there yet either, so it's found there by X-GM-MSGID too, once the
        // commands queued before have put it there.
        let bin_waiting = gmail && bin.is_some_and(|b| !copies.iter().any(|c| c.0 == b.id));
        // Where a Find looks, and for which message.
        let find: Option<(&Folder, u64)> = match (gmail, &all_mail_copy, all_mail, bin) {
            (true, None, Some(a), None) => store.message_gm_msgid(id)?.map(|g| (a, g)),
            (true, _, _, Some(b)) if bin_waiting => store.message_gm_msgid(id)?.map(|g| (b, g)),
            _ => None,
        };
        // Server commands for a Find are built against its folder with no address, then wrapped.
        let wrap = |op: ServerOp| match (find, &header_id) {
            (Some((f, gm_msgid)), _) => ServerOp::Find { folder: f.raw_name.clone(), gm_msgid, then: Box::new(op) },
            (None, Some(mid)) if op.at() == Some(&Remote::UNKNOWN) => ServerOp::FindByMessageId { message_id: mid.clone(), then: Box::new(op) },
            _ => op,
        };
        // The copy server commands address: (folder id, raw name, address).
        let primary = if gmail {
            all_mail_copy
                .clone()
                .or_else(|| find.map(|(f, _)| (f.id, f.raw_name.clone(), Remote::UNKNOWN)))
                .or_else(|| copies.iter().find(|c| c.0 == context).map(|c| (c.0, c.1.clone(), c.2.clone())))
                .or_else(any_copy)
        } else {
            let real = |c: &&(i64, String, Remote)| c.2.is_known();
            copies
                .iter()
                .filter(real)
                .find(|c| c.0 == context)
                .or_else(|| copies.iter().find(|c| c.0 == context))
                .or_else(|| copies.iter().filter(real).find(|c| !matches!(by_id.get(&c.0).and_then(|f| f.role), Some(FolderRole::Trash | FolderRole::Junk))))
                .or_else(|| copies.iter().find(|c| c.2.is_known()))
                .or(copies.first())
                .map(|c| (c.0, c.1.clone(), c.2.clone()))
        };
        let need_primary = || {
            primary
                .clone()
                .map(|(_, raw, at)| (raw, at))
                .ok_or_else(|| anyhow!("This message isn't on the server yet; try again after it syncs."))
        };
        let move_to = |target: &Folder, change: &mut LocalChange, ops: &mut Vec<ServerOp>, touched: &mut HashSet<i64>| -> Result<()> {
            // Already there (e.g. a revealed message that's in Trash): nothing to do.
            if in_folders.contains(&target.id) {
                return Ok(());
            }
            let (source, folder, at) =
                primary.clone().ok_or_else(|| anyhow!("This message isn't on the server yet; try again after it syncs."))?;
            // Graph's id goes with the message (an IMAP UID doesn't).
            if let Remote::Id(kept) = &at {
                change.add_known.push((target.id, id, kept.clone()));
            }
            ops.push(wrap(ServerOp::Move { folder, at, target: target.raw_name.clone() }));
            if gmail {
                // In Gmail a message lives in one of Inbox/labels/All Mail, Trash or Spam.
                for &f in &in_folders {
                    change.remove.push((f, id));
                    touched.insert(f);
                }
            } else {
                // Only the moved copy leaves; other copies stay where they are.
                change.remove.push((source, id));
                touched.insert(source);
            }
            change.add.push((target.id, id));
            touched.insert(target.id);
            Ok(())
        };

        match action.clone() {
            // Out of Trash/Spam, "unfiled" means back into All Mail with no labels.
            Action::Archive if gmail && in_folders.iter().any(|f| by_id.get(f).is_some_and(|f| matches!(f.role, Some(FolderRole::Trash | FolderRole::Junk)))) => {
                let target = all_mail.ok_or_else(|| anyhow!("This account has no All Mail folder."))?;
                move_to(target, &mut change, &mut ops, &mut touched)?;
            }
            Action::Archive if gmail => {
                // Unfiled: drop \Inbox and user labels; keep Sent/Drafts/Starred/Important.
                let mut remove = Vec::new();
                for &f in &in_folders {
                    let Some(folder) = by_id.get(&f) else { continue };
                    if matches!(folder.role, Some(FolderRole::Inbox) | None | Some(FolderRole::Archive)) {
                        if let Some(label) = gmail_label(folder) {
                            remove.push(label);
                            change.remove.push((f, id));
                            touched.insert(f);
                        }
                    }
                }
                if !remove.is_empty() {
                    let (folder, at) = need_primary()?;
                    ops.push(wrap(ServerOp::Labels { folder, at, add: vec![], remove }));
                }
            }
            Action::Archive => {
                let target = role(FolderRole::Archive).ok_or_else(|| anyhow!("This account has no Archive folder."))?;
                if target.id != context {
                    move_to(target, &mut change, &mut ops, &mut touched)?;
                }
            }
            Action::Trash => {
                let target = role(FolderRole::Trash).ok_or_else(|| anyhow!("This account has no Trash folder."))?;
                if target.id == context {
                    bail!("This message is already in the Trash.");
                }
                move_to(target, &mut change, &mut ops, &mut touched)?;
            }
            Action::DeleteForever => {
                if !matches!(ctx.role, Some(FolderRole::Trash | FolderRole::Junk)) {
                    bail!("Messages can only be deleted for good from Trash or Spam.");
                }
                // Only the copy in this folder; revealed messages elsewhere are left alone.
                if let Some((folder, at)) = copy_in(context) {
                    ops.push(wrap(ServerOp::Expunge { folder, at }));
                    change.remove.push((context, id));
                }
            }
            Action::Move { target_folder_id } => {
                let target = *by_id.get(&target_folder_id).ok_or_else(|| anyhow!("unknown folder"))?;
                if target.id == context {
                    continue;
                }
                match (gmail, target.role) {
                    (true, Some(FolderRole::Trash)) => return plan_basic(store, account_id, gmail, Action::Trash, message_ids, context),
                    (true, Some(FolderRole::Junk)) => return plan_basic(store, account_id, gmail, Action::Spam, message_ids, context),
                    (true, Some(FolderRole::All)) => return plan_basic(store, account_id, gmail, Action::Archive, message_ids, context),
                    (true, _) if matches!(ctx.role, Some(FolderRole::Trash | FolderRole::Junk)) => {
                        // Out of Trash/Spam: a real move, then the label applies.
                        move_to(target, &mut change, &mut ops, &mut touched)?;
                    }
                    (true, _) => {
                        let add = gmail_label(target).ok_or_else(|| anyhow!("Can't move to {}.", target.display_name))?;
                        // Drop the label being viewed only from messages that carry it.
                        let remove: Vec<String> =
                            if in_folders.contains(&context) { gmail_label(ctx).into_iter().collect() } else { vec![] };
                        let (folder, at) = need_primary()?;
                        ops.push(wrap(ServerOp::Labels { folder, at, add: vec![add], remove }));
                        if ctx.role != Some(FolderRole::All) && in_folders.contains(&context) {
                            change.remove.push((context, id));
                        }
                        change.add.push((target.id, id));
                        touched.insert(target.id);
                    }
                    (false, _) => move_to(target, &mut change, &mut ops, &mut touched)?,
                }
            }
            Action::Spam => {
                let target = role(FolderRole::Junk).ok_or_else(|| anyhow!("This account has no Spam folder."))?;
                if target.id != context && !in_folders.contains(&target.id) {
                    let at = primary.clone().map(|(_, folder, at)| (folder, at));
                    spam_signals(store, account_id, gmail, id, true, at, &mut change, &mut ops, &wrap)?;
                    move_to(target, &mut change, &mut ops, &mut touched)?;
                }
            }
            Action::NotSpam => {
                let inbox = role(FolderRole::Inbox).ok_or_else(|| anyhow!("no Inbox"))?;
                if ctx.role != Some(FolderRole::Junk) {
                    bail!("Not spam only applies to messages in Spam.");
                }
                // Revealed messages that aren't in Spam are left alone.
                if let Some((folder, at)) = copy_in(context) {
                    spam_signals(store, account_id, gmail, id, false, Some((folder.clone(), at.clone())), &mut change, &mut ops, &wrap)?;
                    if let Remote::Id(kept) = &at {
                        change.add_known.push((inbox.id, id, kept.clone()));
                    }
                    ops.push(wrap(ServerOp::Move { folder, at, target: inbox.raw_name.clone() }));
                    change.remove.push((context, id));
                    change.add.push((inbox.id, id));
                    touched.insert(inbox.id);
                }
            }
            Action::Tag { .. } | Action::MarkForwarded | Action::SetKeyword { .. } => {
                let (keyword, on) = match &action {
                    Action::Tag { keyword, on } | Action::SetKeyword { keyword, on } => (keyword.clone(), *on),
                    _ => ("$Forwarded".to_string(), true),
                };
                let keyword = &keyword;
                let k = crate::tags::normalize(keyword);
                let is_marker = matches!(action, Action::MarkForwarded | Action::SetKeyword { .. });
                if !is_marker && (!crate::tags::is_tag(&k) || k.chars().any(|c| !c.is_ascii_graphic() || "(){%*\"\\]".contains(c))) {
                    bail!("\"{keyword}\" can't be used as a tag.");
                }
                change.tags.push((id, k.clone(), on));
                let flag = k.clone();
                if crate::tags::kept_by_graph(&k) && store.account_uses_graph(account_id)? {
                    // Exchange keeps no keywords: through Graph, by Message-ID, every copy at once.
                    let message_id = store
                        .message_header_id(id)?
                        .filter(|m| !m.is_empty())
                        .ok_or_else(|| anyhow!("This message has no Message-ID, so Outlook can't keep its tags."))?;
                    let category = crate::tags::is_tag(&k).then(|| {
                        let def = store.tags().ok().and_then(|t| t.into_iter().find(|d| d.keyword == k && d.defined));
                        def.map(|d| (d.name, d.color)).unwrap_or_else(|| (k.clone(), crate::tags::generated_color(&k)))
                    });
                    ops.push(wrap(ServerOp::Graph { message_id, keyword: k.clone(), category, on }));
                    touched.extend(copies.iter().map(|c| c.0));
                } else if gmail {
                    let (folder, at) = need_primary()?;
                    ops.push(wrap(ServerOp::Flags { folder, at, flag, on }));
                } else {
                    // Each copy has its own keywords.
                    for (fid, folder, at) in &copies {
                        ops.push(wrap(ServerOp::Flags { folder: folder.clone(), at: at.clone(), flag: flag.clone(), on }));
                        touched.insert(*fid);
                    }
                }
            }
            Action::Read | Action::Unread | Action::Flag | Action::Unflag | Action::MarkReplied => {
                let (bit, flag, on) = match action {
                    Action::Read => (flags::SEEN, "\\Seen", true),
                    Action::Unread => (flags::SEEN, "\\Seen", false),
                    Action::Flag => (flags::FLAGGED, "\\Flagged", true),
                    Action::MarkReplied => (flags::ANSWERED, "\\Answered", true),
                    _ => (flags::FLAGGED, "\\Flagged", false),
                };
                change.flags.push((id, if on { bit } else { 0 }, if on { 0 } else { bit }));
                if gmail {
                    let (folder, at) = need_primary()?;
                    ops.push(wrap(ServerOp::Flags { folder, at, flag: flag.into(), on }));
                } else {
                    // Each copy has its own flags.
                    for (fid, folder, at) in &copies {
                        ops.push(wrap(ServerOp::Flags { folder: folder.clone(), at: at.clone(), flag: flag.into(), on }));
                        touched.insert(*fid);
                    }
                }
                // Starred is a Gmail folder backed by \Flagged.
                if bit == flags::FLAGGED {
                    if let Some(starred) = role(FolderRole::Flagged) {
                        if on { change.add.push((starred.id, id)) } else { change.remove.push((starred.id, id)) }
                        touched.insert(starred.id);
                    }
                }
            }
            // Planned above, from the actions here.
            Action::Snooze { .. } | Action::Unsnooze | Action::Wake => unreachable!(),
        }
    }

    Ok(Planned {
        change,
        ops,
        folders: touched.into_iter().collect(),
        delay_ms: if action.is_flags() { 0 } else { UNDO_WINDOW_MS },
    })
}

/// IMAP quoting for a label or mailbox name in a command.
pub fn quote(s: &str) -> String {
    if s.starts_with('\\') && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '\\') {
        return s.to_string(); // system label: \Inbox
    }
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The log says which command failed, where, and never a message's content.
    #[test]
    fn a_command_is_described_for_the_log() {
        let mv = ServerOp::Move { folder: "[Gmail]/All Mail".into(), at: 42.into(), target: "[Gmail]/Bin".into() };
        assert_eq!(mv.describe(), r#"move UID 42 from "[Gmail]/All Mail" to "[Gmail]/Bin""#);
        let find = ServerOp::Find { folder: "[Gmail]/All Mail".into(), gm_msgid: 7, then: Box::new(mv.addressed(Remote::UNKNOWN)) };
        assert_eq!(find.describe(), r#"find X-GM-MSGID 7 in "[Gmail]/All Mail", then move UID 0 from "[Gmail]/All Mail" to "[Gmail]/Bin""#);
        let append = ServerOp::Append { folder: "Sent".into(), raw: "U2VjcmV0".into() };
        assert!(!append.describe().contains("U2VjcmV0"), "no content");
    }
    use crate::model::Provider;
    use crate::store::{HeaderRecord, ListedFolder};

    fn rec(uid: u32, gm: Option<u64>, labels: Option<&[&str]>, mid: &str, flags: i64) -> HeaderRecord {
        HeaderRecord {
            original_message_id: None,
            uid,
            remote_id: None,
            gm_msgid: gm,
            email_id: None,
            gm_labels: labels.map(|l| l.iter().map(|s| s.to_string()).collect()),
            keywords: vec![],
            message_id: Some(mid.into()),
            in_reply_to: None,
            refs: None,
            subject: format!("m{uid}"),
            from_name: String::new(),
            from_addr: "a@b.c".into(),
            to_addrs: String::new(),
            date: uid as i64,
            size: 10,
            flags,
            has_attachments: false,
        }
    }

    fn lf(name: &str, role: Option<FolderRole>) -> ListedFolder {
        ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true }
    }

    struct Env {
        store: Store,
        acct: i64,
        dir: std::path::PathBuf,
    }
    impl Env {
        fn new(tag: &str, provider: Provider, folders: &[ListedFolder]) -> Env {
            static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("mail-core-actions-{tag}-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let store = Store::open(&dir).unwrap();
            let acct = store.insert_account("x@example.com", "x", provider, "h", 993).unwrap().id;
            store.sync_folder_list(acct, folders).unwrap();
            Env { store, acct, dir }
        }
        fn id(&self, name: &str) -> i64 {
            self.store.folders(self.acct).unwrap().into_iter().find(|f| f.raw_name == name).unwrap().id
        }
        fn folder_names(&self, msg: i64) -> Vec<String> {
            let mut v: Vec<String> = self
                .store
                .message_folder_ids(msg)
                .unwrap()
                .into_iter()
                .map(|f| self.store.folders(self.acct).unwrap().into_iter().find(|x| x.id == f).unwrap().raw_name)
                .collect();
            v.sort();
            v
        }
    }
    impl Drop for Env {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn gmail_env() -> (Env, i64) {
        let env = Env::new(
            "gmail",
            Provider::Gmail,
            &[
                lf("INBOX", Some(FolderRole::Inbox)),
                lf("[Gmail]/All Mail", Some(FolderRole::All)),
                lf("[Gmail]/Trash", Some(FolderRole::Trash)),
                lf("[Gmail]/Spam", Some(FolderRole::Junk)),
                lf("[Gmail]/Sent Mail", Some(FolderRole::Sent)),
                lf("Work", None),
                lf("Travel", None),
            ],
        );
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        let r = rec(900, Some(1), Some(&["\\Inbox", "Work", "\\Sent"]), "a@x", 0);
        env.store.upsert_headers(env.acct, env.id("[Gmail]/All Mail"), &[r.clone()], &labels).unwrap();
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[HeaderRecord { uid: 5, ..r }], &labels).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("INBOX"), &[5]).unwrap()[0];
        (env, msg)
    }

    #[test]
    fn gmail_archive_unfiles_and_undo_restores() {
        let (env, msg) = gmail_env();
        let inbox = env.id("INBOX");
        assert_eq!(env.folder_names(msg), ["INBOX", "Work", "[Gmail]/All Mail", "[Gmail]/Sent Mail"]);
        let before = env.store.snapshot(&[msg]).unwrap();

        let p = plan(&env.store, env.acct, true, Action::Archive, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Labels {
                folder: "[Gmail]/All Mail".into(),
                at: 900.into(),
                add: vec![],
                remove: vec!["\\Inbox".into(), "Work".into()]
            }]
        );
        assert_eq!(p.delay_ms, UNDO_WINDOW_MS);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), ["[Gmail]/All Mail", "[Gmail]/Sent Mail"]);

        env.store.restore(&before).unwrap();
        assert_eq!(env.folder_names(msg), ["INBOX", "Work", "[Gmail]/All Mail", "[Gmail]/Sent Mail"]);
    }

    #[test]
    fn gmail_trash_move_and_flags() {
        let (env, msg) = gmail_env();
        let inbox = env.id("INBOX");

        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "[Gmail]/All Mail".into(), at: 900.into(), target: "[Gmail]/Trash".into() }]);
        let mut c = p.change.clone();
        env.store.apply_local(&c).unwrap();
        assert_eq!(env.folder_names(msg), ["[Gmail]/Trash"]);
        c.remove.clear();

        let (env, msg) = gmail_env();
        let p = plan(&env.store, env.acct, true, Action::Move { target_folder_id: env.id("Travel") }, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Labels { folder: "[Gmail]/All Mail".into(), at: 900.into(), add: vec!["Travel".into()], remove: vec!["\\Inbox".into()] }]
        );
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), ["Travel", "Work", "[Gmail]/All Mail", "[Gmail]/Sent Mail"]);

        let p = plan(&env.store, env.acct, true, Action::Read, &[msg], env.id("Travel")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 900.into(), flag: "\\Seen".into(), on: true }]);
        // Many at once: one command per folder.
        let ops = batch_flags(vec![
            ServerOp::Flags { folder: "A".into(), at: 9.into(), flag: "\\Seen".into(), on: true },
            ServerOp::Flags { folder: "B".into(), at: 1.into(), flag: "\\Seen".into(), on: true },
            ServerOp::Flags { folder: "A".into(), at: 3.into(), flag: "\\Seen".into(), on: true },
            ServerOp::Flags { folder: "A".into(), at: 0.into(), flag: "\\Seen".into(), on: true },
        ]);
        assert_eq!(
            ops,
            vec![
                ServerOp::FlagsMany { folder: "A".into(), at: vec![3.into(), 9.into()], flag: "\\Seen".into(), on: true },
                ServerOp::Flags { folder: "B".into(), at: 1.into(), flag: "\\Seen".into(), on: true },
                ServerOp::Flags { folder: "A".into(), at: 0.into(), flag: "\\Seen".into(), on: true },
            ]
        );
        // Deleted for good (emptying Trash): one expunge per folder; one alone stays as it was.
        let ops = batch_flags(vec![
            ServerOp::Expunge { folder: "Trash".into(), at: 7.into() },
            ServerOp::Expunge { folder: "Junk".into(), at: 2.into() },
            ServerOp::Expunge { folder: "Trash".into(), at: 5.into() },
            ServerOp::Expunge { folder: "Trash".into(), at: 0.into() },
        ]);
        assert_eq!(
            ops,
            vec![
                ServerOp::ExpungeMany { folder: "Trash".into(), at: vec![5.into(), 7.into()] },
                ServerOp::Expunge { folder: "Junk".into(), at: 2.into() },
                ServerOp::Expunge { folder: "Trash".into(), at: 0.into() },
            ]
        );
        assert_eq!(p.delay_ms, 0);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.store.message_flags(msg).unwrap() & flags::SEEN, flags::SEEN);
    }

    #[test]
    fn gmail_new_mail_known_only_in_inbox_is_addressed_in_all_mail() {
        // Synced through the Inbox (IDLE) before All Mail: no All Mail UID yet. Removing \Inbox
        // from the Inbox copy is ignored by Gmail, so the command must find the All Mail copy.
        let env = gmail_env().0;
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        let r = rec(77, Some(42), Some(&["\\Inbox", "Work"]), "new@x", 0);
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[r], &labels).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("INBOX"), &[77]).unwrap()[0];
        let find = |then: ServerOp| ServerOp::Find { folder: "[Gmail]/All Mail".into(), gm_msgid: 42, then: Box::new(then) };

        let p = plan(&env.store, env.acct, true, Action::Archive, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(
            p.ops,
            vec![find(ServerOp::Labels { folder: "[Gmail]/All Mail".into(), at: 0.into(), add: vec![], remove: vec!["\\Inbox".into(), "Work".into()] })]
        );
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![find(ServerOp::Move { folder: "[Gmail]/All Mail".into(), at: 0.into(), target: "[Gmail]/Trash".into() })]);
        let p = plan(&env.store, env.acct, true, Action::Read, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![find(ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 0.into(), flag: "\\Seen".into(), on: true })]);

        // Queued as JSON in pending_ops; the UID is filled in when it's sent.
        let op = &p.ops[0];
        assert_eq!(&serde_json::from_str::<ServerOp>(&serde_json::to_string(op).unwrap()).unwrap(), op);
        let ServerOp::Find { then, .. } = op else { unreachable!() };
        assert_eq!(then.addressed(9.into()), ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 9.into(), flag: "\\Seen".into(), on: true });
    }

    #[test]
    fn sync_step_from_before_an_action_cannot_undo_it() {
        let (env, msg) = gmail_env();
        let inbox = env.id("INBOX");
        let labels = crate::sync::gmail_label_map(&env.store.folders(env.acct).unwrap());
        // A sync step starts, then the user deletes; the step's server data still has \Inbox.
        let epoch = env.store.local_epoch();
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], inbox).unwrap();
        env.store.apply_local(&p.change).unwrap();
        let stale = rec(900, Some(1), Some(&["\\Inbox", "Work", "\\Sent"]), "a@x", 0);
        let all = env.id("[Gmail]/All Mail");
        let e = env.store.upsert_headers_since(Some(epoch), env.acct, all, &[stale.clone()], &labels).unwrap_err();
        assert!(e.is::<crate::store::SyncSuperseded>());
        let change = crate::store::FlagChange { uid: 900, remote_id: None, flags: 0, keywords: vec![], labels: Some(vec!["\\Inbox".into()]) };
        let e = env.store.update_flags_since(Some(epoch), inbox, &[change], &labels).unwrap_err();
        assert!(e.is::<crate::store::SyncSuperseded>());
        assert_eq!(env.folder_names(msg), ["[Gmail]/Trash"]);
        // Queuing the server op counts too (a step may start between the two).
        let epoch = env.store.local_epoch();
        env.store.enqueue_ops(env.acct, "[]", "{}", "[]", 0).unwrap();
        assert!(env.store.upsert_headers_since(Some(epoch), env.acct, all, &[stale.clone()], &labels).is_err());
        // A step that starts afterwards writes normally.
        let epoch = env.store.local_epoch();
        env.store.upsert_headers_since(Some(epoch), env.acct, all, &[stale], &labels).unwrap();
    }

    #[test]
    fn local_copy_of_sent_mail_until_the_server_has_it() {
        let (env, orig) = gmail_env();
        let s = &env.store;
        let sent = env.id("[Gmail]/Sent Mail");
        let labels = crate::sync::gmail_label_map(&s.folders(env.acct).unwrap());
        let reply = |mid: &str| {
            let msg = crate::compose::Outgoing {
                from: Some(crate::model::Addr { name: None, addr: "x@example.com".into() }),
                to: vec![crate::model::Addr { name: None, addr: "a@b.c".into() }],
                subject: "Re: m900".into(),
                html: "<p>Sounds good</p>".into(),
                in_reply_to: Some("a@x".into()),
                references: vec!["a@x".into()],
                ..Default::default()
            };
            crate::compose::build(&msg, mid, 2_000).unwrap()
        };
        let queue = |raw: &[u8]| {
            s.enqueue_outgoing(&crate::store::NewOutgoing {
                account_id: env.acct,
                raw: raw.to_vec(),
                envelope_from: "x@example.com".into(),
                recipients: vec!["a@b.c".into()],
                not_before_ms: 0,
                replied: Some(orig),
                forwarded: None,
                draft: None,
                scheduled: None,
            })
            .unwrap()
        };
        // (The sample original carries \Sent too; leave it out.)
        let in_sent = || s.list_messages(sent, 0, 10).unwrap().messages.into_iter().filter(|m| m.id != orig).collect::<Vec<_>>();

        // Queued: in Sent at once, marked sending, in the original's conversation.
        let raw = reply("mine@example.com");
        let q = queue(&raw);
        let copy = s.insert_local_copy(env.acct, sent, &raw, q).unwrap();
        let m = in_sent().into_iter().find(|m| m.id == copy).unwrap();
        assert!(m.sending && !m.send_failed && m.has_body);
        let all = crate::model::ThreadScope { all_folders: true, include_trash: false };
        let view = s.thread_messages(s.message_thread_id(orig).unwrap().unwrap(), env.id("INBOX"), all).unwrap();
        assert!(view.messages.iter().any(|m| m.id == copy), "the reply shows in its conversation");

        // Refused by the server: shown as not sent. Taken back to edit: gone.
        s.fail_outgoing(q, "550 nope").unwrap();
        assert!(in_sent().iter().any(|m| m.id == copy && m.send_failed && !m.sending));
        let unsent = || s.folders(env.acct).unwrap().into_iter().filter(|f| f.unsent > 0).map(|f| (f.id, f.unsent)).collect::<Vec<_>>();
        assert_eq!(unsent(), [(sent, 1)], "Sent's badge");
        assert_eq!(s.unsent(copy).unwrap(), Some(crate::model::Unsent { id: q, reason: "550 nope".into(), editable: false }));
        // Sent again: due at once, dated now, one try still counted (it may have gone before).
        (0..4).for_each(|_| s.retry_outgoing(q, 0).unwrap());
        assert_eq!(s.send_again(q, 90_000_000).unwrap(), Some(env.acct));
        assert_eq!(s.send_again(q, 90_000_000).unwrap(), None, "not twice");
        assert!(unsent().is_empty() && s.unsent(copy).unwrap().is_none());
        assert!(in_sent().iter().any(|m| m.id == copy && m.sending && !m.send_failed && m.date == 90_000));
        assert!(s.claim_due_outgoing(env.acct, 89_999_999).unwrap().is_none());
        let o = s.claim_due_outgoing(env.acct, 90_000_000).unwrap().unwrap();
        assert_eq!((o.id, o.attempts), (q, 1));
        let built = crate::mime::parse_header_block(&o.raw);
        assert_eq!((built.date, built.message_id.as_deref()), (Some(90_000), Some("mine@example.com")));
        // Failed again, and taken back to edit: gone.
        s.fail_outgoing(q, "550 nope").unwrap();
        s.cancel_outgoing(q).unwrap();
        assert_eq!(s.drop_local_copy(q).unwrap(), vec![sent]);
        assert!(in_sent().is_empty());

        // Sent: a plain message, then the server's copy takes over the same row.
        let raw = reply("mine2@example.com");
        let q = queue(&raw);
        let copy = s.insert_local_copy(env.acct, sent, &raw, q).unwrap();
        s.local_copy_sent(q).unwrap();
        s.finish_outgoing(q).unwrap();
        assert!(in_sent().iter().any(|m| m.id == copy && !m.sending));
        let mut server = rec(41, Some(77), Some(&["\\Sent"]), "mine2@example.com", flags::SEEN);
        server.in_reply_to = Some("a@x".into());
        s.upsert_headers(env.acct, sent, &[server.clone()], &labels).unwrap();
        s.upsert_headers(env.acct, env.id("[Gmail]/All Mail"), &[HeaderRecord { uid: 950, ..server }], &labels).unwrap();
        let rows = in_sent();
        assert_eq!(rows.len(), 1, "no duplicate: {rows:?}");
        assert_eq!(rows[0].id, copy);
        assert_eq!(env.folder_names(copy), ["[Gmail]/All Mail", "[Gmail]/Sent Mail"]);
        assert_eq!(s.local_copy_of(q).unwrap(), None);

        // A server that gave it a new Message-ID (Exchange) keeps ours in its own header: that
        // copy takes over the local one too.
        let raw = reply("mine3@example.com");
        let q = queue(&raw);
        let copy = s.insert_local_copy(env.acct, sent, &raw, q).unwrap();
        s.local_copy_sent(q).unwrap();
        s.finish_outgoing(q).unwrap();
        let mut server = rec(42, Some(78), Some(&["\\Sent"]), "ABC123@prod.outlook.example", flags::SEEN);
        server.original_message_id = Some("mine3@example.com".into());
        s.upsert_headers(env.acct, sent, &[server], &labels).unwrap();
        let rows = in_sent();
        assert_eq!(rows.len(), 2, "no duplicate: {rows:?}");
        assert!(rows.iter().any(|m| m.id == copy));
    }

    #[test]
    fn drafts_show_in_drafts_and_update_in_place() {
        let env = Env::new("drafts", Provider::Gmail, &[lf("INBOX", Some(FolderRole::Inbox)), lf("[Gmail]/Drafts", Some(FolderRole::Drafts))]);
        let s = &env.store;
        let drafts = env.id("[Gmail]/Drafts");
        let raw = |subject: &str| {
            let msg = crate::compose::Outgoing {
                from: Some(crate::model::Addr { name: None, addr: "x@example.com".into() }),
                to: vec![crate::model::Addr { name: None, addr: "jane.doe@example.net".into() }],
                subject: subject.into(),
                html: "<p>draft</p>".into(),
                ..Default::default()
            };
            crate::compose::build(&msg, "d1@example.com", 3_000).unwrap()
        };
        let id = s.create_draft(env.acct, r#"{"subject":"Plans"}"#, "d1@example.com").unwrap();
        assert_eq!(s.upsert_draft_copy(id, env.acct, drafts, &raw("Plans")).unwrap(), (vec![drafts], None));
        let first = s.list_messages(drafts, 0, 10).unwrap().messages;
        assert_eq!(first.len(), 1);
        assert_eq!((first[0].subject.as_str(), first[0].draft_id), ("Plans", Some(id)));

        // Saving again updates the same row (no flicker in the list).
        s.update_draft(id, env.acct, r#"{"subject":"Plans for Monday"}"#).unwrap();
        let (_, rewritten) = s.upsert_draft_copy(id, env.acct, drafts, &raw("Plans for Monday")).unwrap();
        let again = s.list_messages(drafts, 0, 10).unwrap().messages;
        assert_eq!((again.len(), again[0].id, again[0].subject.as_str()), (1, first[0].id, "Plans for Monday"));
        assert_eq!(rewritten, Some(first[0].id), "its body changed under the same id: shown again");
        assert_eq!(s.draft(id).unwrap().unwrap().1, r#"{"subject":"Plans for Monday"}"#);

        // Discarded (or sent): draft and copy gone.
        assert_eq!(s.delete_draft(id).unwrap(), vec![drafts]);
        assert!(s.list_messages(drafts, 0, 10).unwrap().messages.is_empty());
        assert!(s.draft(id).unwrap().is_none());

        // The copy was the newest message; what comes next (its sent copy) doesn't get its id,
        // which the app may still have its body under.
        let sent = s.insert_local_copy(env.acct, drafts, &raw("Plans for Monday"), 1).unwrap();
        assert!(sent > first[0].id, "{sent} after {}", first[0].id);
    }

    #[test]
    fn markers_after_sending() {
        let (env, msg) = gmail_env();
        let inbox = env.id("INBOX");
        let p = plan(&env.store, env.acct, true, Action::MarkReplied, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 900.into(), flag: "\\Answered".into(), on: true }]);
        assert_eq!(p.delay_ms, 0);
        env.store.apply_local(&p.change).unwrap();
        let p = plan(&env.store, env.acct, true, Action::MarkForwarded, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 900.into(), flag: "$forwarded".into(), on: true }]);
        env.store.apply_local(&p.change).unwrap();
        let m = env.store.list_messages(inbox, 0, 5).unwrap().messages.into_iter().find(|m| m.id == msg).unwrap();
        assert!(m.answered && m.forwarded && m.tags.is_empty());
    }

    #[test]
    fn send_queue_waits_undoes_and_retries() {
        let env = Env::new("outgoing", Provider::Gmail, &[lf("INBOX", Some(FolderRole::Inbox))]);
        let q = |not_before_ms: i64, draft: &str| crate::store::NewOutgoing {
            account_id: env.acct,
            raw: b"Subject: x\r\n\r\nhi".to_vec(),
            envelope_from: "x@example.com".into(),
            recipients: vec!["jane.doe@example.net".into()],
            not_before_ms,
            replied: Some(7),
            forwarded: None,
            draft: Some(draft.into()),
            scheduled: None,
        };
        let s = &env.store;
        let a = s.enqueue_outgoing(&q(1_000, r#"{"n":1}"#)).unwrap();
        assert!(s.claim_due_outgoing(env.acct, 999).unwrap().is_none(), "not before its time");
        assert_eq!(s.next_outgoing_due(env.acct).unwrap(), Some(1_000));
        // Undo within the window: the draft comes back, nothing is left to send.
        assert_eq!(s.cancel_outgoing(a).unwrap().as_deref(), Some(r#"{"n":1}"#));
        assert!(s.claim_due_outgoing(env.acct, 5_000).unwrap().is_none());

        let b = s.enqueue_outgoing(&q(1_000, "{}")).unwrap();
        let o = s.claim_due_outgoing(env.acct, 1_000).unwrap().unwrap();
        assert_eq!((o.id, o.replied, o.recipients.len()), (b, Some(7), 1));
        assert_eq!(s.cancel_outgoing(b).unwrap(), None, "too late once sending started");
        s.retry_outgoing(b, 9_000).unwrap();
        assert!(s.claim_due_outgoing(env.acct, 8_999).unwrap().is_none());
        let o = s.claim_due_outgoing(env.acct, 9_000).unwrap().unwrap();
        assert_eq!(o.attempts, 1);
        s.fail_outgoing(b, "550 no such user").unwrap();
        assert!(s.claim_due_outgoing(env.acct, i64::MAX).unwrap().is_none(), "failed ones wait for the user");
        assert_eq!(s.next_outgoing_due(env.acct).unwrap(), None);

        // Interrupted mid-send (quit, crash): tried again after restart.
        let c = s.enqueue_outgoing(&q(0, "{}")).unwrap();
        s.claim_due_outgoing(env.acct, 0).unwrap().unwrap();
        s.reset_started_ops().unwrap();
        assert_eq!(s.claim_due_outgoing(env.acct, 0).unwrap().unwrap().id, c);
        s.finish_outgoing(c).unwrap();
    }

    #[test]
    fn replied_and_forwarded_markers() {
        let env = Env::new("marks", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox))]);
        let inbox = env.id("INBOX");
        let none = HashMap::new();
        let scope = crate::model::ThreadScope::default();
        let threads = || env.store.list_threads(inbox, scope, 0, 10).unwrap().threads;

        // Someone writes; no markers yet.
        env.store.upsert_headers(env.acct, inbox, &[rec(1, None, None, "a@x", 0)], &none).unwrap();
        assert!(!threads()[0].answered && !threads()[0].forwarded);

        // Our reply in the conversation (sent from a client that didn't set \Answered).
        let mut mine = rec(2, None, None, "b@x", flags::SEEN);
        mine.from_addr = "X@Example.com".into();
        mine.in_reply_to = Some("a@x".into());
        env.store.upsert_headers(env.acct, inbox, &[mine], &none).unwrap();
        assert!(threads()[0].answered, "a later message of ours counts as replied");

        // Another message from them: not replied to yet, until it's flagged \Answered.
        let mut next = rec(3, None, None, "c@x", 0);
        next.in_reply_to = Some("b@x".into());
        env.store.upsert_headers(env.acct, inbox, &[next.clone()], &none).unwrap();
        assert!(!threads()[0].answered);
        next.flags = flags::ANSWERED;
        next.keywords = vec!["$Forwarded".into()];
        env.store.upsert_headers(env.acct, inbox, &[next], &none).unwrap();
        let t = &threads()[0];
        assert!(t.answered && t.forwarded && t.tags.is_empty(), "markers, not tags");

        let msgs = env.store.list_messages(inbox, 0, 10).unwrap().messages;
        let m3 = msgs.iter().find(|m| m.subject == "m3").unwrap();
        assert!(m3.answered && m3.forwarded);
        let m1 = msgs.iter().find(|m| m.subject == "m1").unwrap();
        assert!(!m1.answered && !m1.forwarded);
    }

    #[test]
    fn next_unread_goes_either_way_and_wraps() {
        let env = Env::new("unread", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox))]);
        let inbox = env.id("INBOX");
        // List order is newest first: uids 5,4,3,2,1; 4 and 1 unread.
        let recs: Vec<HeaderRecord> =
            (1..=5).map(|u| rec(u, None, None, &format!("m{u}@x"), if u == 4 || u == 1 { 0 } else { flags::SEEN })).collect();
        env.store.upsert_headers(env.acct, inbox, &recs, &HashMap::new()).unwrap();
        let id = |u: u32| env.store.message_ids_for_uids(inbox, &[u]).unwrap()[0];
        // Each message is its own conversation; the list shows uid u at row 5 - u.
        let threads = env.store.list_threads(inbox, crate::model::ThreadScope::default(), 0, 10).unwrap().threads;
        for threaded in [false, true] {
            let key = |u: u32| if threaded { threads[5 - u as usize].id } else { id(u) };
            let next = |after: Option<u32>| env.store.next_unread(inbox, after.map(key), threaded, false).unwrap();
            let prev = |after: Option<u32>| env.store.next_unread(inbox, after.map(key), threaded, true).unwrap();
            assert_eq!(next(None), Some((key(4), 1)));
            assert_eq!(next(Some(5)), Some((key(4), 1)));
            assert_eq!(next(Some(4)), Some((key(1), 4)));
            assert_eq!(next(Some(2)), Some((key(1), 4)));
            assert_eq!(next(Some(1)), Some((key(4), 1)), "wraps to the top");
            assert_eq!(prev(None), Some((key(1), 4)), "from nothing: the bottom one");
            assert_eq!(prev(Some(2)), Some((key(4), 1)));
            assert_eq!(prev(Some(1)), Some((key(4), 1)));
            assert_eq!(prev(Some(5)), Some((key(1), 4)), "wraps to the bottom");
        }
        let seen = Env::new("noneunread", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox))]);
        seen.store.upsert_headers(seen.acct, seen.id("INBOX"), &[rec(1, None, None, "a@x", flags::SEEN)], &HashMap::new()).unwrap();
        assert_eq!(seen.store.next_unread(seen.id("INBOX"), None, false, false).unwrap(), None);
    }

    #[test]
    fn commands_queued_with_uids_still_read_and_ids_round_trip() {
        // As a build from before remote ids saved them in pending_ops.
        let old = r#"[{"op":"flags","folder":"INBOX","uid":5,"flag":"\\Seen","on":true},
                      {"op":"expungeMany","folder":"Trash","uids":[2,9]},
                      {"op":"findByMessageId","message_id":"a@x","then":{"op":"move","folder":"Archive","uid":0,"target":"Trash"}}]"#;
        let ops: Vec<ServerOp> = serde_json::from_str(old).unwrap();
        assert_eq!(
            ops,
            vec![
                ServerOp::Flags { folder: "INBOX".into(), at: Remote::Uid(5), flag: "\\Seen".into(), on: true },
                ServerOp::ExpungeMany { folder: "Trash".into(), at: vec![Remote::Uid(2), Remote::Uid(9)] },
                ServerOp::FindByMessageId {
                    message_id: "a@x".into(),
                    then: Box::new(ServerOp::Move { folder: "Archive".into(), at: Remote::UNKNOWN, target: "Trash".into() }),
                },
            ]
        );
        // A service's id: kept as a string, a UID as a number.
        let by_id = vec![
            ServerOp::Move { folder: "AAMk-inbox".into(), at: Remote::Id("AAMk-1".into()), target: "AAMk-trash".into() },
            ServerOp::FlagsMany { folder: "AAMk-inbox".into(), at: vec![Remote::Id("AAMk-2".into()), Remote::Uid(3)], flag: "\\Seen".into(), on: true },
        ];
        let json = serde_json::to_string(&by_id).unwrap();
        assert!(json.contains(r#""uid":"AAMk-1""#) && json.contains(r#""uids":["AAMk-2",3]"#), "{json}");
        // Saved as an older build saved it, so it still runs there.
        assert_eq!(serde_json::to_string(&ops[..2]).unwrap(), r#"[{"op":"flags","folder":"INBOX","uid":5,"flag":"\\Seen","on":true},{"op":"expungeMany","folder":"Trash","uids":[2,9]}]"#);
        let at = r#"{"op":"move","folder":"INBOX","at":7,"target":"Trash"}"#;
        assert_eq!(serde_json::from_str::<ServerOp>(at).unwrap(), ServerOp::Move { folder: "INBOX".into(), at: Remote::Uid(7), target: "Trash".into() });
        assert_eq!(serde_json::from_str::<Vec<ServerOp>>(&json).unwrap(), by_id);
        assert_eq!(by_id[0].describe(), r#"move id AAMk-1 from "AAMk-inbox" to "AAMk-trash""#);
        assert_eq!(Remote::of(None, Some("x".into())), Some(Remote::Id("x".into())));
        assert_eq!(Remote::of(Some(4), None), Some(Remote::Uid(4)));
        assert_eq!(Remote::of(None, None), None);
    }

    #[test]
    fn a_copy_with_a_remote_id_is_addressed_by_it() {
        let env = Env::new(
            "remote",
            Provider::Outlook,
            &[lf("AAMk-inbox", Some(FolderRole::Inbox)), lf("AAMk-archive", Some(FolderRole::Archive)), lf("AAMk-trash", Some(FolderRole::Trash))],
        );
        let none = HashMap::new();
        let by_id = |rid: &str, mid: &str| HeaderRecord { uid: 0, remote_id: Some(rid.into()), ..rec(1, None, None, mid, 0) };
        env.store.upsert_headers(env.acct, env.id("AAMk-inbox"), &[by_id("AAMk-1", "a@x"), by_id("AAMk-2", "b@x")], &none).unwrap();
        let ids = env.store.message_ids_for_remote_ids(env.id("AAMk-inbox"), &["AAMk-1", "AAMk-2"]).unwrap();
        let (a, b) = (ids[0], ids[1]);
        let p = plan(&env.store, env.acct, false, Action::Archive, &[a], env.id("AAMk-inbox")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "AAMk-inbox".into(), at: Remote::Id("AAMk-1".into()), target: "AAMk-archive".into() }]);
        // Read: one command for both, by their ids.
        let p = plan(&env.store, env.acct, false, Action::Read, &[a, b], env.id("AAMk-inbox")).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::FlagsMany {
                folder: "AAMk-inbox".into(),
                at: vec![Remote::Id("AAMk-1".into()), Remote::Id("AAMk-2".into())],
                flag: "\\Seen".into(),
                on: true
            }]
        );
    }

    #[test]
    fn mail_moved_through_graph_keeps_its_id_so_moving_it_back_needs_no_lookup() {
        let env = Env::new(
            "kept",
            Provider::Outlook,
            &[lf("AAMk-inbox", Some(FolderRole::Inbox)), lf("AAMk-archive", Some(FolderRole::Archive)), lf("AAMk-trash", Some(FolderRole::Trash))],
        );
        let none = HashMap::new();
        let by_id = |rid: &str, mid: &str| HeaderRecord { uid: 0, remote_id: Some(rid.into()), ..rec(1, None, None, mid, 0) };
        env.store.upsert_headers(env.acct, env.id("AAMk-archive"), &[by_id("AAMk-1", "a@x"), by_id("AAMk-2", "b@x")], &none).unwrap();
        let ids = env.store.message_ids_for_remote_ids(env.id("AAMk-archive"), &["AAMk-1", "AAMk-2"]).unwrap();
        let both = vec![Remote::Id("AAMk-1".into()), Remote::Id("AAMk-2".into())];

        let p = plan(&env.store, env.acct, false, Action::Trash, &ids, env.id("AAMk-archive")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::MoveMany { folder: "AAMk-archive".into(), at: both.clone(), target: "AAMk-trash".into() }]);
        env.store.apply_local(&p.change).unwrap();
        // Back out of Trash before Trash has synced: by the same ids, together, not each looked up.
        let p = plan(&env.store, env.acct, false, Action::Move { target_folder_id: env.id("AAMk-archive") }, &ids, env.id("AAMk-trash")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::MoveMany { folder: "AAMk-trash".into(), at: both, target: "AAMk-archive".into() }]);
        // When Trash syncs, its copies are the ones already there, not new ones.
        env.store.upsert_headers(env.acct, env.id("AAMk-trash"), &[by_id("AAMk-1", "a@x"), by_id("AAMk-2", "b@x")], &none).unwrap();
        assert_eq!(env.store.message_ids_for_remote_ids(env.id("AAMk-trash"), &["AAMk-1", "AAMk-2"]).unwrap(), ids);
        assert_eq!(env.folder_names(ids[0]), ["AAMk-trash"]);
    }

    #[test]
    fn imap_moves_the_copy_in_view_and_flags_every_copy() {
        let env = Env::new(
            "imap",
            Provider::Imap,
            &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive)), lf("Trash", Some(FolderRole::Trash)), lf("Projects", None)],
        );
        let none = HashMap::new();
        let r = rec(7, None, None, "b@x", 0);
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[r.clone()], &none).unwrap();
        env.store.upsert_headers(env.acct, env.id("Projects"), &[HeaderRecord { uid: 3, ..r }], &none).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("INBOX"), &[7]).unwrap()[0];
        assert_eq!(env.folder_names(msg), ["INBOX", "Projects"]);

        let p = plan(&env.store, env.acct, false, Action::Archive, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "INBOX".into(), at: 7.into(), target: "Archive".into() }]);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), ["Archive", "Projects"]);

        let p = plan(&env.store, env.acct, false, Action::Flag, &[msg], env.id("Projects")).unwrap();
        // Projects' copy is flagged; Archive's has no UID yet, so it's found by Message-ID when sent.
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "Projects".into(), at: 3.into(), flag: "\\Flagged".into(), on: true },
                ServerOp::FindByMessageId {
                    message_id: "b@x".into(),
                    then: Box::new(ServerOp::Flags { folder: "Archive".into(), at: 0.into(), flag: "\\Flagged".into(), on: true }),
                },
            ]
        );

        let none_archive = Env::new("noarch", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox))]);
        none_archive.store.upsert_headers(none_archive.acct, none_archive.id("INBOX"), &[rec(1, None, None, "c@x", 0)], &none).unwrap();
        let m = none_archive.store.message_ids_for_uids(none_archive.id("INBOX"), &[1]).unwrap()[0];
        assert!(plan(&none_archive.store, none_archive.acct, false, Action::Archive, &[m], none_archive.id("INBOX")).is_err());
    }

    #[test]
    fn many_messages_leave_in_one_command_per_500() {
        let env = Env::new("many", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive)), lf("Junk", Some(FolderRole::Junk))]);
        let none = HashMap::new();
        let recs: Vec<HeaderRecord> = (1..=1200).map(|u| rec(u, None, None, &format!("m{u}@x"), 0)).collect();
        env.store.upsert_headers(env.acct, env.id("INBOX"), &recs, &none).unwrap();
        let ids = env.store.message_ids_for_uids(env.id("INBOX"), &(1..=1200).collect::<Vec<u32>>()).unwrap();

        let p = plan(&env.store, env.acct, false, Action::Archive, &ids, env.id("INBOX")).unwrap();
        let sizes: Vec<(usize, &str)> = p
            .ops
            .iter()
            .map(|o| match o {
                ServerOp::MoveMany { folder, at, target } if folder == "INBOX" => (at.len(), target.as_str()),
                other => panic!("not a batched move: {other:?}"),
            })
            .collect();
        assert_eq!(sizes, [(500, "Archive"), (500, "Archive"), (200, "Archive")]);
        let mut all: Vec<Remote> = p.ops.iter().flat_map(|o| if let ServerOp::MoveMany { at, .. } = o { at.clone() } else { vec![] }).collect();
        all.dedup();
        assert_eq!(all, (1..=1200).map(Remote::Uid).collect::<Vec<_>>());

        // One alone stays a plain move, as before.
        let p = plan(&env.store, env.acct, false, Action::Archive, &ids[..1], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "INBOX".into(), at: 1.into(), target: "Archive".into() }]);

        // Spam: every message's keywords before any of them leaves.
        env.store.set_keywords_supported(env.acct, true).unwrap();
        let p = plan(&env.store, env.acct, false, Action::Spam, &ids[..3], env.id("INBOX")).unwrap();
        let three: Vec<Remote> = vec![1.into(), 2.into(), 3.into()];
        assert_eq!(
            p.ops,
            vec![
                ServerOp::FlagsMany { folder: "INBOX".into(), at: three.clone(), flag: "$junk".into(), on: true },
                ServerOp::FlagsMany { folder: "INBOX".into(), at: three.clone(), flag: "$notjunk".into(), on: false },
                ServerOp::MoveMany { folder: "INBOX".into(), at: three, target: "Junk".into() },
            ]
        );
    }

    #[test]
    fn gmail_archives_many_in_one_label_change() {
        let (env, msg) = gmail_env();
        let labels = crate::sync::gmail_label_map(&env.store.folders(env.acct).unwrap());
        let all_mail = env.id("[Gmail]/All Mail");
        let (inbox, mut ids) = (env.id("INBOX"), vec![msg]);
        for (uid, all_uid) in [(20, 901), (21, 902)] {
            let r = rec(all_uid, Some(all_uid as u64), Some(&["\\Inbox"]), &format!("g{uid}@x"), 0);
            env.store.upsert_headers(env.acct, all_mail, &[r.clone()], &labels).unwrap();
            env.store.upsert_headers(env.acct, inbox, &[HeaderRecord { uid, ..r }], &labels).unwrap();
            ids.push(env.store.message_ids_for_uids(inbox, &[uid]).unwrap()[0]);
        }
        let p = plan(&env.store, env.acct, true, Action::Archive, &ids, inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![
                // The first is in Work too, so its labels are its own.
                ServerOp::Labels { folder: "[Gmail]/All Mail".into(), at: 900.into(), add: vec![], remove: vec!["\\Inbox".into(), "Work".into()] },
                ServerOp::LabelsMany { folder: "[Gmail]/All Mail".into(), at: vec![901.into(), 902.into()], add: vec![], remove: vec!["\\Inbox".into()] },
            ]
        );
    }

    #[test]
    fn spam_and_not_spam_teach_the_filter() {
        let env = Env::new("spam", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Junk", Some(FolderRole::Junk))]);
        let none = HashMap::new();
        let (inbox, junk) = (env.id("INBOX"), env.id("Junk"));
        env.store.upsert_headers(env.acct, inbox, &[rec(7, None, None, "s@x", flags::SEEN)], &none).unwrap();
        let msg = env.store.message_ids_for_uids(inbox, &[7]).unwrap()[0];
        let flag = |f: &str, on| ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: f.into(), on };
        let to_junk = ServerOp::Move { folder: "INBOX".into(), at: 7.into(), target: "Junk".into() };

        // A server whose keywords aren't known (or kept): just the move.
        let p = plan(&env.store, env.acct, false, Action::Spam, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![to_junk.clone()]);

        // One that keeps them: Thunderbird's keywords first, on the copy that moves.
        env.store.set_keywords_supported(env.acct, true).unwrap();
        let p = plan(&env.store, env.acct, false, Action::Spam, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![flag("$junk", true), flag("$notjunk", false), to_junk.clone()]);
        env.store.apply_local(&p.change).unwrap();
        assert!(env.store.list_messages(junk, 0, 10).unwrap().messages[0].tags.is_empty(), "markers, not tags");

        // Not spam, from Spam (the copy there gets its UID at the next sync).
        env.store.upsert_headers(env.acct, junk, &[rec(3, None, None, "s@x", flags::SEEN)], &none).unwrap();
        let p = plan(&env.store, env.acct, false, Action::NotSpam, &[msg], junk).unwrap();
        let in_junk = |f: &str, on| ServerOp::Flags { folder: "Junk".into(), at: 3.into(), flag: f.into(), on };
        assert_eq!(
            p.ops,
            vec![in_junk("$junk", false), in_junk("$notjunk", true), ServerOp::Move { folder: "Junk".into(), at: 3.into(), target: "INBOX".into() }]
        );

        // Microsoft with Graph: a report too (Exchange keeps no keywords).
        env.store.set_keywords_supported(env.acct, false).unwrap();
        env.store.set_account_graph(env.acct, true).unwrap();
        let p = plan(&env.store, env.acct, false, Action::NotSpam, &[msg], junk).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::GraphReport { message_id: "s@x".into(), junk: false },
                ServerOp::Move { folder: "Junk".into(), at: 3.into(), target: "INBOX".into() }
            ]
        );
    }

    #[test]
    fn graph_accounts_keep_tags_and_snooze_through_graph() {
        let env = Env::new("graph", Provider::Outlook, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive))]);
        env.store.set_account_graph(env.acct, true).unwrap();
        let none = HashMap::new();
        let inbox = env.id("INBOX");
        env.store.upsert_headers(env.acct, inbox, &[rec(7, None, None, "s@x", flags::SEEN)], &none).unwrap();
        let msg = env.store.message_ids_for_uids(inbox, &[7]).unwrap()[0];

        // A tag: its category (name and colour), by Message-ID.
        let p = plan(&env.store, env.acct, false, Action::Tag { keyword: "$label2".into(), on: true }, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Graph {
                message_id: "s@x".into(),
                keyword: "$label2".into(),
                category: Some(("Work".into(), "#FF9900".into())),
                on: true
            }]
        );
        env.store.apply_local(&p.change).unwrap();
        // Exchange keeps no keywords (seen at its first sync): with Graph, actions still go.
        env.store.set_keywords_supported(env.acct, false).unwrap();
        let (events, _) = tokio::sync::broadcast::channel(8);
        crate::queue_action(&env.store, &events, Action::Tag { keyword: "$label3".into(), on: true }, &[msg], inbox).unwrap();
        env.store.set_account_graph(env.acct, false).unwrap();
        assert!(crate::queue_action(&env.store, &events, Action::Tag { keyword: "$label4".into(), on: true }, &[msg], inbox).is_err());
        env.store.set_account_graph(env.acct, true).unwrap();
        // Snooze: a marker of the app's own.
        let until = 1_794_236_400;
        let p = plan(&env.store, env.acct, false, Action::Snooze { until }, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Graph { message_id: "s@x".into(), keyword: "$snooze-202611091500".into(), category: None, on: true }]
        );
        env.store.apply_local(&p.change).unwrap();
        // Read/unread stay IMAP.
        let p = plan(&env.store, env.acct, false, Action::Unread, &[msg], inbox).unwrap();
        assert!(matches!(p.ops[0], ServerOp::Flags { .. }));

        // The server's flags (no keywords on Exchange) leave the tag and the snooze alone.
        let change = crate::store::FlagChange { uid: 7, remote_id: None, flags: 0, keywords: vec!["$forwarded".into()], labels: None };
        env.store.update_flags_since(None, inbox, &[change], &none).unwrap();
        let page = env.store.list_messages(inbox, 0, 10).unwrap();
        assert_eq!(page.messages[0].tags, ["$label2", "$label3"]);
        assert_eq!(page.messages[0].snoozed_until, Some(until));

        // Without Graph, the same flags replace them.
        env.store.set_account_graph(env.acct, false).unwrap();
        let change = crate::store::FlagChange { uid: 7, remote_id: None, flags: 0, keywords: vec![], labels: None };
        env.store.update_flags_since(None, inbox, &[change], &none).unwrap();
        assert!(env.store.list_messages(inbox, 0, 10).unwrap().messages[0].tags.is_empty());
    }

    #[test]
    fn snooze_is_a_reminder_on_the_message() {
        let env = Env::new(
            "snooze",
            Provider::Imap,
            &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive)), lf("Trash", Some(FolderRole::Trash))],
        );
        let none = HashMap::new();
        let (inbox, archive) = (env.id("INBOX"), env.id("Archive"));
        env.store.upsert_headers(env.acct, inbox, &[rec(7, None, None, "s@x", flags::SEEN)], &none).unwrap();
        let msg = env.store.message_ids_for_uids(inbox, &[7]).unwrap()[0];
        let until = 1_794_236_400; // 2026-11-09 15:00 UTC
        let kw = "$snooze-202611091500".to_string();

        // Snoozing sets the time; nothing moves.
        let p = plan(&env.store, env.acct, false, Action::Snooze { until }, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: kw.clone(), on: true }]);
        assert_eq!(p.delay_ms, UNDO_WINDOW_MS);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), ["INBOX"]);
        let page = env.store.list_messages(inbox, 0, 10).unwrap();
        assert_eq!(page.messages[0].snoozed_until, Some(until));
        assert!(page.messages[0].tags.is_empty(), "the time isn't a tag");

        // Snoozed again: the old time goes. Unsnoozed: it just goes.
        let p = plan(&env.store, env.acct, false, Action::Snooze { until: until + 3600 }, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: kw.clone(), on: false },
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: "$snooze-202611091600".into(), on: true },
            ]
        );
        let p = plan(&env.store, env.acct, false, Action::Unsnooze, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: kw.clone(), on: false }]);

        // Archived, the snooze stays (that's the point); deleted, it goes.
        let p = plan(&env.store, env.acct, false, Action::Archive, &[msg], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "INBOX".into(), at: 7.into(), target: "Archive".into() }]);
        let p = plan(&env.store, env.acct, false, Action::Trash, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: kw.clone(), on: false },
                ServerOp::Move { folder: "INBOX".into(), at: 7.into(), target: "Trash".into() },
            ]
        );

        // Due only at its time, acted on where it is (in the Inbox, or archived).
        let archived = HeaderRecord { keywords: vec![kw.clone()], ..rec(3, None, None, "a@x", flags::SEEN) };
        env.store.upsert_headers(env.acct, archive, &[archived], &none).unwrap();
        let away = env.store.message_ids_for_uids(archive, &[3]).unwrap()[0];
        assert!(env.store.snoozed_due(env.acct, until - 60).unwrap().is_empty());
        let mut due = env.store.snoozed_due(env.acct, until).unwrap();
        due.sort();
        assert_eq!(due, vec![(msg, inbox), (away, archive)]);

        // Going off: the time becomes when it went off, unread, back to the Inbox if it left;
        // sent at once.
        let woke = "$woke-202611091500".to_string();
        let p = plan(&env.store, env.acct, false, Action::Wake, &[away], archive).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "Archive".into(), at: 3.into(), flag: kw.clone(), on: false },
                ServerOp::Flags { folder: "Archive".into(), at: 3.into(), flag: woke.clone(), on: true },
                ServerOp::Flags { folder: "Archive".into(), at: 3.into(), flag: "\\Seen".into(), on: false },
                ServerOp::Move { folder: "Archive".into(), at: 3.into(), target: "INBOX".into() },
            ]
        );
        assert_eq!(p.delay_ms, 0);
        let p = plan(&env.store, env.acct, false, Action::Wake, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: kw.clone(), on: false },
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: woke.clone(), on: true },
                ServerOp::Flags { folder: "INBOX".into(), at: 7.into(), flag: "\\Seen".into(), on: false },
            ]
        );
        env.store.apply_local(&p.change).unwrap();
        assert!(env.store.snoozed_due(env.acct, until).unwrap().iter().all(|d| d.0 != msg), "goes off once");
    }

    #[test]
    fn gmail_snooze_is_a_keyword() {
        let env = Env::new(
            "gsnooze",
            Provider::Gmail,
            &[lf("INBOX", Some(FolderRole::Inbox)), lf("[Gmail]/All Mail", Some(FolderRole::All)), lf("[Gmail]/Trash", Some(FolderRole::Trash))],
        );
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        let r = rec(900, Some(1), Some(&["\\Inbox"]), "g@x", 0);
        env.store.upsert_headers(env.acct, env.id("[Gmail]/All Mail"), &[r], &labels).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("[Gmail]/All Mail"), &[900]).unwrap()[0];
        let p = plan(&env.store, env.acct, true, Action::Snooze { until: 1_794_236_400 }, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 900.into(), flag: "$snooze-202611091500".into(), on: true }]
        );
    }

    #[test]
    fn woken_mail_sorts_by_when_it_went_off() {
        let env = Env::new("woken", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox))]);
        let none = HashMap::new();
        let inbox = env.id("INBOX");
        // Another client set it off on 1 Nov 2026; it was sent long before.
        let r = HeaderRecord { keywords: vec!["$woke-202611010900".into()], ..rec(5, None, None, "w@x", 0) };
        env.store.upsert_headers(env.acct, inbox, &[r, rec(6, None, None, "v@x", 0)], &none).unwrap();
        let order = || env.store.list_messages(inbox, 0, 10).unwrap().messages.into_iter().map(|m| m.subject).collect::<Vec<_>>();
        assert_eq!(order(), ["m5", "m6"]);
        // Snoozed again: back at its own date until it goes off again.
        let msg = env.store.message_ids_for_uids(inbox, &[5]).unwrap()[0];
        let p = plan(&env.store, env.acct, false, Action::Snooze { until: 1_794_236_400 }, &[msg], inbox).unwrap();
        env.store.apply_local(&p.change).unwrap();
        env.store.settle_inbox_dates(&[msg]).unwrap();
        assert_eq!(order(), ["m6", "m5"]);
    }

    #[test]
    fn woken_mail_sorts_by_that_time_only_in_the_inbox() {
        let env = Env::new(
            "gwoken",
            Provider::Gmail,
            &[lf("INBOX", Some(FolderRole::Inbox)), lf("[Gmail]/All Mail", Some(FolderRole::All)), lf("Work", None)],
        );
        let labels = crate::sync::gmail_label_map(&env.store.folders(env.acct).unwrap());
        let all = env.id("[Gmail]/All Mail");
        let woken =
            HeaderRecord { keywords: vec!["$woke-202611010900".into()], ..rec(5, Some(5), Some(&["\\Inbox", "Work"]), "w@x", 0) };
        let newer = rec(6, Some(6), Some(&["\\Inbox", "Work"]), "v@x", 0);
        env.store.upsert_headers(env.acct, all, &[woken, newer], &labels).unwrap();
        let order = |f: i64| env.store.list_messages(f, 0, 10).unwrap().messages.into_iter().map(|m| m.subject).collect::<Vec<_>>();
        assert_eq!(order(env.id("INBOX")), ["m5", "m6"]);
        assert_eq!(order(all), ["m6", "m5"]);
        assert_eq!(order(env.id("Work")), ["m6", "m5"]);
    }

    #[test]
    fn woken_mail_loses_that_time_when_it_leaves() {
        let env = Env::new("leaving", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive))]);
        let none = HashMap::new();
        let inbox = env.id("INBOX");
        let r = HeaderRecord { keywords: vec!["$woke-202611010900".into()], ..rec(5, None, None, "w@x", 0) };
        env.store.upsert_headers(env.acct, inbox, &[r, rec(8, None, None, "p@x", 0)], &none).unwrap();
        let ids = env.store.message_ids_for_uids(inbox, &[5, 8]).unwrap();
        let (msg, plain) = (ids[0], ids[1]);
        let p = plan(&env.store, env.acct, false, Action::Archive, &[msg], inbox).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Flags { folder: "INBOX".into(), at: 5.into(), flag: "$woke-202611010900".into(), on: false },
                ServerOp::Move { folder: "INBOX".into(), at: 5.into(), target: "Archive".into() },
            ]
        );
        assert_eq!(p.delay_ms, UNDO_WINDOW_MS);
        let p = plan(&env.store, env.acct, false, Action::Archive, &[plain], inbox).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "INBOX".into(), at: 8.into(), target: "Archive".into() }]);
    }

    #[test]
    fn moved_copy_is_taken_over_when_the_server_reports_another_size() {
        // Exchange reports a different size for a message once it's moved, so the server's copy
        // in the target folder doesn't match the stand-in by identity (Message-ID + size).
        let env = Env::new("resized", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Deleted", Some(FolderRole::Trash))]);
        let none = HashMap::new();
        let r = rec(7, None, None, "d@x", 0);
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[r.clone()], &none).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("INBOX"), &[7]).unwrap()[0];
        let p = plan(&env.store, env.acct, false, Action::Move { target_folder_id: env.id("Deleted") }, &[msg], env.id("INBOX")).unwrap();
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), ["Deleted"]);

        let moved = HeaderRecord { uid: 50, size: 32, ..r };
        env.store.upsert_headers(env.acct, env.id("Deleted"), &[moved.clone()], &none).unwrap();
        assert_eq!(env.store.message_ids_for_uids(env.id("Deleted"), &[50]).unwrap(), vec![msg]);
        assert_eq!(env.store.list_messages(env.id("Deleted"), 0, 10).unwrap().total, 1);
        // The identity follows the server's copy: a later full resync still finds the same row.
        env.store.upsert_headers(env.acct, env.id("Deleted"), &[moved], &none).unwrap();
        assert_eq!(env.store.list_messages(env.id("Deleted"), 0, 10).unwrap().total, 1);
        assert!(env.store.drop_resolved_stand_ins(None).unwrap().is_empty());
    }

    #[test]
    fn a_moved_copy_without_a_uid_is_found_by_message_id() {
        let env = Env::new("waiting", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Deleted", Some(FolderRole::Trash))]);
        let none = HashMap::new();
        env.store.upsert_headers(env.acct, env.id("Deleted"), &[rec(4, None, None, "f@x", 0)], &none).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("Deleted"), &[4]).unwrap()[0];
        let p = plan(&env.store, env.acct, false, Action::Move { target_folder_id: env.id("INBOX") }, &[msg], env.id("Deleted")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "Deleted".into(), at: 4.into(), target: "INBOX".into() }]);
        env.store.apply_local(&p.change).unwrap();

        // Deleted again before the Inbox copy has a UID: found by Message-ID when sent.
        let p = plan(&env.store, env.acct, false, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        let in_inbox = |then: ServerOp| ServerOp::FindByMessageId { message_id: "f@x".into(), then: Box::new(then) };
        assert_eq!(p.ops, vec![in_inbox(ServerOp::Move { folder: "INBOX".into(), at: 0.into(), target: "Deleted".into() })]);
        assert!(p.ops[0].is_lookup());
        // A star there reaches the server too (it used to change only here).
        let p = plan(&env.store, env.acct, false, Action::Flag, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![in_inbox(ServerOp::Flags { folder: "INBOX".into(), at: 0.into(), flag: "\\Flagged".into(), on: true })]);
        assert_eq!(p.ops[0].folder(), "INBOX");
    }

    #[test]
    fn gmail_archived_back_before_its_delete_went_is_found_in_trash() {
        // Deleted, then (within the undo window, or before Trash syncs) archived back from
        // Trash: its copy there has no UID yet, so it's found there by X-GM-MSGID when sent.
        let (env, msg) = gmail_env();
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), vec!["[Gmail]/Trash"]);
        let p = plan(&env.store, env.acct, true, Action::Archive, &[msg], env.id("[Gmail]/Trash")).unwrap();
        assert_eq!(
            p.ops,
            vec![ServerOp::Find {
                folder: "[Gmail]/Trash".into(),
                gm_msgid: 1,
                then: Box::new(ServerOp::Move { folder: "[Gmail]/Trash".into(), at: 0.into(), target: "[Gmail]/All Mail".into() }),
            }]
        );
        assert!(p.ops[0].is_lookup(), "queued behind the delete");
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), vec!["[Gmail]/All Mail"]);
    }

    #[test]
    fn gmail_delete_that_never_reached_the_server_can_be_made_again() {
        // Deleted here, but the move never happened on the server (or another client undid it):
        // sync brings back its Inbox and All Mail copies with their UIDs, next to the Trash copy
        // still waiting. That copy doesn't count: deleting again moves it, rather than doing
        // nothing as if it were already there, and the full sweep drops it.
        let (env, msg) = gmail_env();
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(msg), vec!["[Gmail]/Trash"]);
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        let r = rec(900, Some(1), Some(&["\\Inbox", "Work", "\\Sent"]), "a@x", 0);
        env.store.upsert_headers(env.acct, env.id("[Gmail]/All Mail"), &[r.clone()], &labels).unwrap();
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[HeaderRecord { uid: 5, ..r }], &labels).unwrap();
        assert!(env.folder_names(msg).contains(&"[Gmail]/Trash".to_string()));
        assert!(env.folder_names(msg).contains(&"INBOX".to_string()));

        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "[Gmail]/All Mail".into(), at: 900.into(), target: "[Gmail]/Trash".into() }]);

        assert_eq!(env.store.drop_resolved_stand_ins(None).unwrap(), vec![env.id("[Gmail]/Trash")]);
        assert!(!env.folder_names(msg).contains(&"[Gmail]/Trash".to_string()));
        assert!(env.folder_names(msg).contains(&"INBOX".to_string()));
        // Deleted and not yet synced back: the Trash copy is the only one, and stays.
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg], env.id("INBOX")).unwrap();
        env.store.apply_local(&p.change).unwrap();
        assert!(env.store.drop_resolved_stand_ins(None).unwrap().is_empty());
        assert_eq!(env.folder_names(msg), vec!["[Gmail]/Trash"]);
    }

    #[test]
    fn stand_ins_left_beside_the_server_copy_go() {
        // Before stand-ins were matched by Message-ID alone, the server's copy of a moved message
        // could arrive as a message of its own, next to the stand-in: the stand-in goes.
        let env = Env::new("leftover", Provider::Imap, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Deleted", Some(FolderRole::Trash))]);
        let none = HashMap::new();
        let r = rec(7, None, None, "e@x", 0);
        env.store.upsert_headers(env.acct, env.id("Deleted"), &[HeaderRecord { uid: 50, size: 32, ..r.clone() }], &none).unwrap();
        let twin = env.store.message_ids_for_uids(env.id("Deleted"), &[50]).unwrap()[0];
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[r], &none).unwrap();
        let msg = env.store.message_ids_for_uids(env.id("INBOX"), &[7]).unwrap()[0];
        assert_ne!(msg, twin);
        let p = plan(&env.store, env.acct, false, Action::Move { target_folder_id: env.id("Deleted") }, &[msg], env.id("INBOX")).unwrap();
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.store.list_messages(env.id("Deleted"), 0, 10).unwrap().total, 2);

        assert_eq!(env.store.drop_resolved_stand_ins(None).unwrap(), vec![env.id("Deleted")]);
        let page = env.store.list_messages(env.id("Deleted"), 0, 10).unwrap();
        assert_eq!(page.messages.iter().map(|m| m.id).collect::<Vec<_>>(), vec![twin]);
        assert!(env.folder_names(msg).is_empty());
    }

    #[test]
    fn revealed_messages_in_other_folders() {
        // Gmail: trashing a conversation that includes a message already in Trash.
        let (env, msg) = gmail_env();
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        env.store.upsert_headers(env.acct, env.id("[Gmail]/Trash"), &[rec(44, Some(2), Some(&[]), "t@x", 0)], &labels).unwrap();
        let trashed = env.store.message_ids_for_uids(env.id("[Gmail]/Trash"), &[44]).unwrap()[0];
        let p = plan(&env.store, env.acct, true, Action::Trash, &[msg, trashed], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "[Gmail]/All Mail".into(), at: 900.into(), target: "[Gmail]/Trash".into() }]);

        // IMAP: archiving a conversation viewed in INBOX that includes a message from Sent.
        let env = Env::new(
            "reveal",
            Provider::Imap,
            &[lf("INBOX", Some(FolderRole::Inbox)), lf("Sent", Some(FolderRole::Sent)), lf("Archive", Some(FolderRole::Archive))],
        );
        let none = HashMap::new();
        env.store.upsert_headers(env.acct, env.id("INBOX"), &[rec(1, None, None, "a@x", 0)], &none).unwrap();
        env.store.upsert_headers(env.acct, env.id("Sent"), &[rec(9, None, None, "b@x", 0)], &none).unwrap();
        let a = env.store.message_ids_for_uids(env.id("INBOX"), &[1]).unwrap()[0];
        let b = env.store.message_ids_for_uids(env.id("Sent"), &[9]).unwrap()[0];
        let p = plan(&env.store, env.acct, false, Action::Archive, &[a, b], env.id("INBOX")).unwrap();
        assert_eq!(
            p.ops,
            vec![
                ServerOp::Move { folder: "INBOX".into(), at: 1.into(), target: "Archive".into() },
                ServerOp::Move { folder: "Sent".into(), at: 9.into(), target: "Archive".into() },
            ]
        );
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(a), ["Archive"]);
        assert_eq!(env.folder_names(b), ["Archive"]);
    }

    #[test]
    fn gmail_archive_from_trash_restores_to_all_mail() {
        let (env, _) = gmail_env();
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        env.store.upsert_headers(env.acct, env.id("[Gmail]/Trash"), &[rec(44, Some(2), Some(&[]), "t@x", 0)], &labels).unwrap();
        let m = env.store.message_ids_for_uids(env.id("[Gmail]/Trash"), &[44]).unwrap()[0];
        let p = plan(&env.store, env.acct, true, Action::Archive, &[m], env.id("[Gmail]/Trash")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Move { folder: "[Gmail]/Trash".into(), at: 44.into(), target: "[Gmail]/All Mail".into() }]);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.folder_names(m), ["[Gmail]/All Mail"]);
    }

    #[test]
    fn tags_sync_act_undo_search() {
        let (env, msg) = gmail_env();
        let folders = env.store.folders(env.acct).unwrap();
        let labels = crate::sync::gmail_label_map(&folders);
        let all = env.id("[Gmail]/All Mail");
        // Thunderbird tagged it "Work" plus a custom tag elsewhere; junk markers aren't tags.
        env.store
            .update_flags(
                all,
                &[crate::store::FlagChange { uid: 900, remote_id: None, flags: 0, keywords: vec!["$Label2".into(), "projectx".into(), "$Forwarded".into()], labels: Some(vec!["\\Inbox".into()]) }],
                &labels,
            )
            .unwrap();
        let row = env.store.list_messages(env.id("INBOX"), 0, 10).unwrap().messages.remove(0);
        assert_eq!(row.tags, vec!["$label2", "projectx"]);

        // Definitions: Thunderbird's five, plus the undefined custom keyword.
        let defs = env.store.tags().unwrap();
        assert_eq!(defs.iter().filter(|d| d.defined).count(), 5);
        assert!(defs.iter().any(|d| d.keyword == "projectx" && !d.defined));

        // Tag as To Do: one STORE on the All Mail copy, sent immediately.
        let before = env.store.snapshot(&[msg]).unwrap();
        let p = plan(&env.store, env.acct, true, Action::Tag { keyword: "$label4".into(), on: true }, &[msg], env.id("INBOX")).unwrap();
        assert_eq!(p.ops, vec![ServerOp::Flags { folder: "[Gmail]/All Mail".into(), at: 900.into(), flag: "$label4".into(), on: true }]);
        assert_eq!(p.delay_ms, 0);
        env.store.apply_local(&p.change).unwrap();
        assert_eq!(env.store.message_tags(msg).unwrap(), vec!["$label2", "$label4", "projectx"]);

        // Search by tag name, by keyword, and combined with text.
        let hits = |q: &str| env.store.search(env.acct, None, q, &[], 0, 10).unwrap().total;
        assert_eq!(hits("tag:work"), 1);
        assert_eq!(hits("tag:\"to do\""), 1);
        assert_eq!(hits("tag:projectx m900"), 1);
        assert_eq!(hits("tag:later"), 0);

        env.store.restore(&before).unwrap();
        assert_eq!(env.store.message_tags(msg).unwrap(), vec!["$label2", "projectx"]);

        // Custom tag definition gets Thunderbird's keyword for its name.
        assert_eq!(env.store.set_tag(None, "Waiting On", "#123456").unwrap(), "waiting_on");
        assert!(plan(&env.store, env.acct, true, Action::Tag { keyword: "bad tag".into(), on: true }, &[msg], env.id("INBOX")).is_err());
    }

    #[test]
    fn quoting() {
        assert_eq!(quote("\\Inbox"), "\\Inbox");
        assert_eq!(quote("Work/Q \"1\""), "\"Work/Q \\\"1\\\"\"");
    }
}
