//! Local SQLite store.
//!
//! Two databases: `mail.db` holds accounts, folders and message metadata (small, hot),
//! `bodies.db` holds raw RFC 822 messages (large, cold) so header queries stay fast.
//!
//! A message row is unique per account by Gmail's `X-GM-MSGID` when available, so a Gmail
//! message carrying several labels is stored (and its body downloaded) once. `entries` maps
//! messages into folders; `uid` is null when membership was derived from Gmail labels rather
//! than observed in that folder directly. For Gmail, labels are the source of truth for
//! membership in label-backed folders.

use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};

use crate::model::*;
use crate::sort::{ListFilter, ListGroup, ListSort};

/// The entries of folder `?1` a conversation list is made of: those `filter` lets through
/// (`e`, joined with their messages `m` when it needs them). Ends in a WHERE, so more
/// conditions can follow with AND.
fn thread_rows_from(filter: &ListFilter) -> String {
    let f = filter.sql(true);
    if f.is_empty() {
        "entries e WHERE e.folder_id=?1".to_string()
    } else {
        format!("entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f}")
    }
}

/// The message `m` is the user's own: in one of its account's Sent or Drafts folders.
const OWN: &str = "EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                           WHERE e.message_id = m.id AND f.role IN ('sent', 'drafts'))";

/// Whether `account`'s server checked a message with headers `raw` (`Core::server_checks_senders`)
/// and vouched for its From domain, `from_addr`'s (`mime::sender_vouched`). See `Store::from_vouched`.
fn vouched_by(account: &Account, from_addr: &str, raw: &[u8]) -> bool {
    let Some(msg) = mail_parser::MessageParser::default().parse_headers(raw) else { return false };
    crate::Core::server_checks_senders(account, crate::mime::auth_server(&msg).as_deref()) && crate::mime::sender_vouched(&msg, from_addr)
}

/// A message's sender's check as stored (`messages.sender_auth`, #104): 0 unknown (the user's
/// own, or no results its account's server wrote), 1 verified, 2 not verified, 3 failed. The
/// same as the reader's (`mime::sender_check`, kept only where `server_checks_senders`).
fn sender_auth_of(account: Option<&Account>, from_addr: &str, own: bool, raw: &[u8]) -> i64 {
    use crate::model::SenderState::*;
    let Some(account) = account.filter(|_| !own) else { return 0 };
    let Some(msg) = mail_parser::MessageParser::default().parse_headers(raw) else { return 0 };
    if !crate::Core::server_checks_senders(account, crate::mime::auth_server(&msg).as_deref()) {
        return 0;
    }
    match crate::mime::sender_check(&msg, from_addr).map(|c| c.state) {
        None => 0,
        Some(Verified) => 1,
        Some(NotVerified) => 2,
        Some(Failed) => 3,
    }
}

/// A message's send state: null, it isn't in the queue; -1, it couldn't be sent; 0, it's on its
/// way (the undo window, a retry); -2, its keywords say when it goes out (#26, one waiting in the
/// server's Drafts); else that time, Unix seconds (one only here). Read with `send_state`.
const SEND_STATE: &str = "coalesce(
                     (SELECT CASE WHEN o.failed IS NOT NULL THEN -1 WHEN o.scheduled=1 THEN max(1, o.not_before/1000) ELSE 0 END
                      FROM outgoing o WHERE o.id = m.pending_send),
                     CASE WHEN m.keywords LIKE '%$send-%' AND EXISTS (SELECT 1 FROM entries se JOIN folders sf ON sf.id = se.folder_id
                         WHERE se.message_id = m.id AND sf.role = 'drafts') THEN -2 END)";

/// `SEND_STATE` as a row has it, with the message's keywords: sending, not sent, and when it
/// goes out.
fn send_state(s: Option<i64>, keywords: &str) -> (bool, bool, Option<i64>) {
    match s {
        Some(-2) => (false, false, crate::tags::sends_at(&crate::tags::parse(keywords))),
        s => (s == Some(0), s == Some(-1), s.filter(|&at| at > 0)),
    }
}

/// A message as listed with its folder: id, folder, subject, from_name, from_addr, date, snippet,
/// flags, has_attachments, has_body, keywords, send state (`SEND_STATE`), draft_id, size, to_addrs,
/// from_vouched, sender_failed.
fn placed_summary(r: &rusqlite::Row) -> rusqlite::Result<MessageSummary> {
    let flags: i64 = r.get(7)?;
    let keywords: String = r.get(10)?;
    Ok(MessageSummary {
        id: r.get(0)?,
        folder_id: r.get(1)?,
        subject: r.get(2)?,
        from_name: r.get(3)?,
        from_addr: r.get(4)?,
        date: r.get(5)?,
        snippet: r.get(6)?,
        unread: flags & flags::SEEN == 0,
        flagged: flags & flags::FLAGGED != 0,
        has_attachments: r.get(8)?,
        has_body: r.get(9)?,
        tags: crate::tags::visible(&keywords),
        answered: flags & flags::ANSWERED != 0,
        forwarded: crate::tags::is_forwarded(&keywords),
        snoozed_until: crate::tags::snoozed_until(&keywords),
        sending: send_state(r.get(11)?, &keywords).0,
        send_failed: send_state(r.get(11)?, &keywords).1,
        send_at: send_state(r.get(11)?, &keywords).2,
        draft_id: r.get(12)?,
        size: r.get(13)?,
        to: crate::contacts::parse_list(&r.get::<_, String>(14)?),
        elsewhere: None,
        from_vouched: r.get(15)?,
        sender_failed: r.get(16)?,
        reaction: None,
        replies_to: None,
        edits: None,
    })
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS accounts (
    id           INTEGER PRIMARY KEY,
    email        TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    provider     TEXT NOT NULL,
    imap_host    TEXT NOT NULL,
    imap_port    INTEGER NOT NULL,
    smtp_host    TEXT,
    smtp_port    INTEGER,
    keep_attachments INTEGER NOT NULL DEFAULT 0, -- download whole messages (offline attachments)
    auth         TEXT NOT NULL DEFAULT 'password', -- how it signs in: password | microsoft (OAuth)
    keywords     INTEGER,               -- server keeps custom keywords (\* in PERMANENTFLAGS); NULL: not seen yet; 2: says so but drops them
    position     INTEGER,               -- the user's order (dragged in the sidebar); NULL: after the others, by id
    mark_letter  TEXT,                  -- its marker's letter, set by the user; NULL: automatic
    mark_color   TEXT,                  -- its marker's colour (a name from the app's palette); NULL: automatic
    graph        INTEGER,               -- Microsoft: tags and snooze through Graph (1), allowed by the user
    nickname     TEXT,                  -- how the app names it (sidebar, favorites…), set by the user; NULL: its address
    shared_of    INTEGER,               -- a shared mailbox opened with this account's sign-in; NULL: its own
    notify_mail    INTEGER NOT NULL DEFAULT 1, -- notifications of new mail in its Inbox (its Notifications tab)
    notify_details INTEGER NOT NULL DEFAULT 1, -- its notifications say who from and the subject
    notify_sound   INTEGER NOT NULL DEFAULT 1, -- its notifications ask for a sound (0: silent)
    notify_muted   INTEGER NOT NULL DEFAULT 0, -- muted (#110): no notifications, its counts subdued
    notify_count   INTEGER NOT NULL DEFAULT 1, -- its unread mail counts in the Dock icon's number (macOS)
    mail_graph     INTEGER NOT NULL DEFAULT 0  -- Microsoft: its mail through Graph (1), not IMAP
);

CREATE TABLE IF NOT EXISTS folders (
    id             INTEGER PRIMARY KEY,
    account_id     INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    raw_name       TEXT NOT NULL,
    path           TEXT NOT NULL,          -- JSON array of decoded segments
    role           TEXT,
    selectable     INTEGER NOT NULL,
    total          INTEGER NOT NULL DEFAULT 0,
    unread         INTEGER NOT NULL DEFAULT 0,
    uidvalidity    INTEGER NOT NULL DEFAULT 0,
    highest_modseq INTEGER NOT NULL DEFAULT 0,
    top_uid        INTEGER NOT NULL DEFAULT 0, -- highest UID whose header is stored
    low_uid        INTEGER NOT NULL DEFAULT 0, -- lowest UID whose header is stored (0 = none)
    complete       INTEGER NOT NULL DEFAULT 0, -- header backfill reached the oldest message
    present        INTEGER NOT NULL DEFAULT 1, -- seen in last LIST
    delta_link     TEXT,                   -- a service's link to the changes since (Microsoft Graph's delta)
    UNIQUE(account_id, raw_name)
);

-- The messages a service's first listing of a folder has brought so far, by remote id, while
-- `folders.delta_link` is its next page (`Store::save_listing`). Emptied once it's done.
CREATE TABLE IF NOT EXISTS listed (
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL,
    PRIMARY KEY (folder_id, remote_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY,
    account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    gm_msgid        INTEGER,
    message_id      TEXT,
    in_reply_to     TEXT,
    refs            TEXT,
    subject         TEXT NOT NULL,
    from_name       TEXT NOT NULL,
    from_addr       TEXT NOT NULL,
    to_addrs        TEXT NOT NULL,
    date            INTEGER NOT NULL,
    size            INTEGER NOT NULL DEFAULT 0,
    flags           INTEGER NOT NULL DEFAULT 0,
    has_attachments INTEGER NOT NULL DEFAULT 0,
    has_body        INTEGER NOT NULL DEFAULT 0,
    snippet         TEXT,
    omitted         TEXT,    -- JSON [OmittedPart] when the body was stored without attachments
    allow_remote    INTEGER NOT NULL DEFAULT 0, -- user chose "Load images" for this message
    thread_id       INTEGER, -- conversation; the id of one of its messages
    identity        TEXT,    -- non-Gmail: EMAILID, or Message-ID + size (copies are one message)
    keywords        TEXT NOT NULL DEFAULT '', -- IMAP keywords (tags), space-separated
    local_copy      INTEGER NOT NULL DEFAULT 0, -- our own sent mail, shown before the server has it
    pending_send    INTEGER, -- its outgoing row while queued
    draft_id        INTEGER, -- a local draft's row, while it's one
    -- whole body holding true attachments: 1 kept (Remove takes them); 2 not meant to be kept
    -- (a whole-message fallback in an account without "keep"), stripped at the next start;
    -- NULL not known yet
    attachments_stored INTEGER,
    body_indexed    INTEGER NOT NULL DEFAULT 0, -- its text is in body_fts (0: still to do, or a new body)
    head_indexed    INTEGER NOT NULL DEFAULT 0, -- its header block is in head_fts (0: still to do, or a new body)
    -- its From domain is vouched for (`Store::from_vouched`): 1 yes, 0 no, NULL no body yet
    from_vouched    INTEGER,
    -- its List-Id (`unsubscribe::list_id`), from its body's headers: '' it has none, NULL no body yet
    list_id         TEXT,
    -- its sender's check (#104, `sender_auth_of`): 0 unknown (no results its account's server
    -- wrote, or the user's own), 1 verified, 2 not verified, 3 failed; NULL no body yet
    sender_auth     INTEGER,
    -- a reaction to the message it replies to (#131, `mime::reaction_of`): its emoji; '' it isn't
    -- one, NULL no body yet
    reaction        TEXT,
    -- a chat edit (#149, `mime::edit_of`): the Message-ID of the message it corrects; '' it isn't
    -- one, NULL no body yet. Whether it counts is decided where it's shown (`thread_messages`).
    edit_of         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_gm ON messages(account_id, gm_msgid) WHERE gm_msgid IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_nobody ON messages(account_id, has_body, date DESC);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, date);
CREATE INDEX IF NOT EXISTS messages_msgid ON messages(account_id, message_id);
CREATE UNIQUE INDEX IF NOT EXISTS messages_identity ON messages(account_id, identity) WHERE identity IS NOT NULL;
-- A list's messages, counted for its Unsubscribe button (`Store::list_counts`).
CREATE INDEX IF NOT EXISTS messages_list ON messages(account_id, list_id) WHERE list_id IS NOT NULL AND list_id <> '';
-- Our own local copies (sent mail, drafts): few, looked over without a scan.
CREATE INDEX IF NOT EXISTS messages_local ON messages(account_id) WHERE local_copy = 1;
-- Messages stored without their attachments (counted for download progress without a scan).
CREATE INDEX IF NOT EXISTS messages_omitted ON messages(account_id) WHERE omitted IS NOT NULL;
-- the messages marked as a chat (#131, `tags::CHAT_KEYWORD`), looked for without reading every
-- message (which conversations are chats is in `conversations`)
CREATE INDEX IF NOT EXISTS messages_chat ON messages(thread_id) WHERE keywords LIKE '% $chat %';
-- The snoozed ones, looked for every half minute (`snoozed_due`) among all an account's messages.
CREATE INDEX IF NOT EXISTS messages_snoozed ON messages(account_id) WHERE keywords LIKE '%$snooze-%';

-- Message-IDs each message refers to (In-Reply-To + References), for threading.
CREATE TABLE IF NOT EXISTS msgrefs (
    account_id INTEGER NOT NULL,
    ref_msgid  TEXT NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS msgrefs_ref ON msgrefs(account_id, ref_msgid);
CREATE INDEX IF NOT EXISTS msgrefs_msg ON msgrefs(message_id);

-- What's recorded about a conversation as a whole, by its id (messages.thread_id): a row only for
-- one with something to record. `chat`: it's shown as a chat (#131). On the server a chat has the
-- `$chat` keyword on at least one of its messages, which is how the user's computers tell each
-- other; this is what the app goes by, so a marked message that's out of sight for a while
-- (moved elsewhere, its new folder not synced yet) doesn't make it ordinary mail, and a new
-- message is in a chat as soon as its conversation is known. The triggers keep it: on once a
-- message has the mark, off once it's taken from one that's still here and no other outside Trash
-- and Spam has it (not from a copy of ours, whose keywords are cleared to send it again). A
-- marked message that only disappears changes nothing. Two that become one: `assign_thread`.
CREATE TABLE IF NOT EXISTS conversations (
    id   INTEGER PRIMARY KEY,
    chat INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS conversations_marked AFTER UPDATE OF keywords ON messages
WHEN NEW.thread_id IS NOT NULL AND NEW.keywords LIKE '% $chat %' AND OLD.keywords NOT LIKE '% $chat %' BEGIN
    INSERT INTO conversations (id, chat) VALUES (NEW.thread_id, 1) ON CONFLICT(id) DO UPDATE SET chat=1;
END;
CREATE TRIGGER IF NOT EXISTS conversations_joined AFTER UPDATE OF thread_id ON messages
WHEN NEW.thread_id IS NOT NULL AND NEW.keywords LIKE '% $chat %' BEGIN
    INSERT INTO conversations (id, chat) VALUES (NEW.thread_id, 1) ON CONFLICT(id) DO UPDATE SET chat=1;
END;
CREATE TRIGGER IF NOT EXISTS conversations_unmarked AFTER UPDATE OF keywords ON messages
WHEN OLD.keywords LIKE '% $chat %' AND NEW.keywords NOT LIKE '% $chat %' AND NEW.local_copy = 0 BEGIN
    UPDATE conversations SET chat=0 WHERE id=NEW.thread_id AND NOT EXISTS (
        SELECT 1 FROM messages m JOIN entries e ON e.message_id = m.id JOIN folders f ON f.id = e.folder_id
        WHERE m.thread_id = NEW.thread_id AND m.keywords LIKE '% $chat %' AND coalesce(f.role, '') NOT IN ('trash', 'junk'));
END;
CREATE TRIGGER IF NOT EXISTS conversations_del AFTER DELETE ON messages
WHEN EXISTS (SELECT 1 FROM conversations WHERE id=OLD.thread_id) BEGIN
    DELETE FROM conversations WHERE id=OLD.thread_id AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id=OLD.thread_id);
END;

-- The user's own names for chats, on this computer only (`set_chat_name`). By a message's
-- Message-ID (the chat's first when it was named), not the thread's id: that changes when two
-- conversations turn out to be one, or the mail is downloaded anew. The newest has the highest id.
CREATE TABLE IF NOT EXISTS chat_names (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    name       TEXT NOT NULL,
    UNIQUE (account_id, message_id)
);

-- Server operations for user actions (archive, delete, move, flags), applied locally at once
-- and sent from here: survives restarts and offline periods. `snapshot` restores the local
-- state on undo or permanent failure; ops with `started = 0` can still be cancelled.
-- Messages being written: the composer's state, saved as it changes. Shown in Drafts as a
-- local copy (messages.draft_id) until sent or discarded.
CREATE TABLE IF NOT EXISTS drafts (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    state      TEXT NOT NULL,      -- the composer's own JSON
    message_id TEXT NOT NULL,      -- stable across saves
    updated    INTEGER NOT NULL DEFAULT (unixepoch()),
    -- on the server (#24, `ServerOp::Draft`): what it's built from, as last saved; when to upload
    -- it (ms; NULL: nothing new to upload); when it last was; and the Message-IDs, apart by
    -- spaces, its versions there may have (each upload has its own)
    request    TEXT,
    upload_due INTEGER,
    uploaded   INTEGER NOT NULL DEFAULT 0,
    server_ids TEXT NOT NULL DEFAULT '',
    on_server  INTEGER NOT NULL DEFAULT 0 -- its last change is there too
);

-- Outgoing mail: built messages waiting for their send time (the undo window), then SMTP.
CREATE TABLE IF NOT EXISTS outgoing (
    id            INTEGER PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    raw           BLOB NOT NULL,
    envelope_from TEXT NOT NULL,
    recipients    TEXT NOT NULL,     -- JSON array of addresses (To, Cc, Bcc)
    not_before    INTEGER NOT NULL,  -- ms
    started       INTEGER NOT NULL DEFAULT 0,
    attempts      INTEGER NOT NULL DEFAULT 0,
    failed        TEXT,              -- set when the server refused it for good
    replied       INTEGER,           -- message to mark replied once sent
    forwarded     INTEGER,           -- message to mark forwarded once sent
    draft         TEXT,              -- the composer's state, to reopen after undo or failure
    created       INTEGER NOT NULL DEFAULT (unixepoch()),
    -- Sent later (#26): 1 waiting for its time (`not_before`), 2 that has come, 3 being taken off
    -- the server to be sent from here (`claim`), 4 thrown away, to be taken off the server
    scheduled     INTEGER,
    -- …and where it waits: 0 only here, 1 it may have reached the server's Drafts, 2 it has,
    -- 3 only here for good (the server can't keep it); its Message-ID there; when to put it there
    -- (ms; null: another computer did)
    server        INTEGER NOT NULL DEFAULT 0,
    server_id     TEXT,
    upload_at     INTEGER,
    claim         TEXT,              -- our keyword on it while we take it (`tags::SENDING_PREFIX`)
    -- It was being sent when the app quit or the connection was lost: it may have gone out
    unsure        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pending_ops (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    ops        TEXT NOT NULL,
    snapshot   TEXT NOT NULL,
    folders    TEXT NOT NULL,
    not_before INTEGER NOT NULL,
    started    INTEGER NOT NULL DEFAULT 0,
    attempts   INTEGER NOT NULL DEFAULT 0
);

-- A message moved or copied to another account (#107), whole, while its transfer is queued
-- (`ServerOp::Transfer`'s `body`): kept apart from the action's commands, which stay small.
-- Stored as each one is downloaded (no action yet: `op_id` NULL), then given to the action
-- with it; gone with the action. `tried`: 1, its APPEND may have been sent (see `Transfer`);
-- 2, it got there, `raw` emptied (`drop_transfer_body`; counted by `transfers_done`).
CREATE TABLE IF NOT EXISTS transfer_bodies (
    id     INTEGER PRIMARY KEY,
    op_id  INTEGER REFERENCES pending_ops(id) ON DELETE CASCADE,
    raw    BLOB NOT NULL,
    tried  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS transfer_bodies_op ON transfer_bodies(op_id);

-- Tag names and colours (keywords are on the server; definitions are local, like Thunderbird's).
CREATE TABLE IF NOT EXISTS tags (
    keyword  TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    color    TEXT NOT NULL,
    position INTEGER NOT NULL
);

-- Signatures and each account's default ones (see crate::signatures).
CREATE TABLE IF NOT EXISTS signatures (
    id       INTEGER PRIMARY KEY,
    name     TEXT NOT NULL,
    html     TEXT NOT NULL,
    position INTEGER NOT NULL
);
-- What each is known by among the user's computers (see crate::settings_sync).
CREATE TABLE IF NOT EXISTS signature_ids (
    signature_id INTEGER PRIMARY KEY REFERENCES signatures(id) ON DELETE CASCADE,
    shared       TEXT NOT NULL UNIQUE
);
-- Other addresses an account sends as (see crate::identities).
CREATE TABLE IF NOT EXISTS identities (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email      TEXT NOT NULL,
    name       TEXT NOT NULL,
    new_sig    INTEGER REFERENCES signatures(id) ON DELETE SET NULL,
    reply_sig  INTEGER REFERENCES signatures(id) ON DELETE SET NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    -- None chosen (no signature) rather than the account's, for new messages / replies
    new_none   INTEGER NOT NULL DEFAULT 0,
    reply_none INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS signature_defaults (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    new_id     INTEGER REFERENCES signatures(id) ON DELETE SET NULL,
    reply_id   INTEGER REFERENCES signatures(id) ON DELETE SET NULL
);

-- The address book (see crate::addressbook); emails and phones as JSON arrays. What they are
-- ("work", "mobile"): [[value, label], …] of each, those with one. `first`, `last` and the
-- labels are NULL for a contact last saved before they were kept: its Google or Outlook contact
-- says, else the name is taken apart.
CREATE TABLE IF NOT EXISTS address_book (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    first        TEXT,
    last         TEXT,
    emails       TEXT NOT NULL,
    email_labels TEXT,
    phones       TEXT NOT NULL,
    phone_labels TEXT,
    company      TEXT NOT NULL,
    notes        TEXT NOT NULL,
    updated      INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Google Contacts linked to an account (crate::gcontacts; a Microsoft account: Outlook's): who signed in, where the last sync
-- left off, when, and what went wrong.
CREATE TABLE IF NOT EXISTS google_links (
    account_id   INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    google_email TEXT NOT NULL,
    sync_token   TEXT,
    synced       INTEGER,
    error        TEXT
);
-- An address book card that is a Google contact: its resource (NULL: still to be created),
-- etag, the person as last seen (fields the app doesn't edit are kept from it), and whether it
-- was changed here since (to send).
CREATE TABLE IF NOT EXISTS card_links (
    card_id    INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL,
    resource   TEXT,
    etag       TEXT,
    raw        TEXT,
    dirty      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS card_links_resource ON card_links(account_id, resource) WHERE resource IS NOT NULL;
-- A Google contact's picture, fetched when the contact is shown (from `url`; a new url there:
-- fetched again).
CREATE TABLE IF NOT EXISTS card_photos (
    card_id INTEGER PRIMARY KEY,
    url     TEXT NOT NULL,
    mime    TEXT NOT NULL,
    data    BLOB NOT NULL
);
-- A linked account's groups in Google Contacts (crate::gcontacts::ContactGroup), in the order
-- shown; replaced by every sync. A card's own groups are in its person (card_links.raw).
CREATE TABLE IF NOT EXISTS contact_groups (
    account_id INTEGER NOT NULL,
    position   INTEGER NOT NULL,
    resource   TEXT NOT NULL,
    name       TEXT NOT NULL,
    PRIMARY KEY (account_id, resource)
);
-- A contact's picture chosen here (a JPEG; empty: none, where there was one). Shown in place of
-- the service's until that has another; `sent`: which version it became there (NULL: not sent
-- yet, or a contact kept only here).
CREATE TABLE IF NOT EXISTS card_own_photos (
    card_id INTEGER PRIMARY KEY,
    data    BLOB NOT NULL,
    sent    TEXT
);
CREATE TRIGGER IF NOT EXISTS card_own_photos_del AFTER DELETE ON address_book BEGIN
    DELETE FROM card_own_photos WHERE card_id = OLD.id;
END;
-- The user's groups of contacts kept only here, and which contacts are in each:
-- `local/{id}`, or `local/starred` (which has no row of its own).
CREATE TABLE IF NOT EXISTS local_groups (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS card_groups (
    card_id  INTEGER NOT NULL,
    resource TEXT NOT NULL,
    PRIMARY KEY (card_id, resource)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS card_groups_del AFTER DELETE ON address_book BEGIN
    DELETE FROM card_groups WHERE card_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS local_groups_del AFTER DELETE ON local_groups BEGIN
    DELETE FROM card_groups WHERE resource = 'local/' || OLD.id;
END;
-- Google contacts deleted here, still to delete there.
CREATE TABLE IF NOT EXISTS card_tombstones (
    account_id INTEGER NOT NULL,
    resource   TEXT NOT NULL,
    PRIMARY KEY (account_id, resource)
);

-- A picture of the user's own for an account's marker (a data: URL), instead of the letter.
CREATE TABLE IF NOT EXISTS account_logos (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    data_url   TEXT NOT NULL
);

-- Senders whose remote images always load ("Always load images from …"), lowercase addresses,
-- or "@domain" for everyone there (and at its subdomains).
CREATE TABLE IF NOT EXISTS remote_senders (
    addr  TEXT PRIMARY KEY,
    added INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Lists the user unsubscribed from (#117), per account, by `unsubscribe::list_key`: the
-- List-Id in brackets, else the sender's lowercase address; when, and how (oneClick, mailto, link).
CREATE TABLE IF NOT EXISTS unsubscribed (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    list       TEXT NOT NULL,
    at         INTEGER NOT NULL,
    method     TEXT NOT NULL,
    PRIMARY KEY (account_id, list)
);

-- The user's yes/no choices the core acts on, "1" or "0" (missing: the default): "domain_rules",
-- "Always load…" can cover everyone at a domain; "http_pictures", a picture that only loads
-- over plain http may be fetched that way (`Core::http_pictures`).
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- The schema steps the database has had, by name (`MIGRATIONS`; made by `Store::open` before
-- the steps run), and whether a build that doesn't know one can use the database all the same.
CREATE TABLE IF NOT EXISTS migrations (
    name    TEXT PRIMARY KEY,
    applied INTEGER NOT NULL,
    safe    INTEGER NOT NULL DEFAULT 0
);

-- Sender pictures by domain (crate::icons): mime + data, or both NULL for "has none"; when.
CREATE TABLE IF NOT EXISTS sender_icons (
    domain  TEXT PRIMARY KEY,
    mime    TEXT,
    data    BLOB,
    fetched INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
    folder_id  INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    uid        INTEGER,
    date       INTEGER NOT NULL,
    thread_id  INTEGER, -- copy of messages.thread_id (kept exact by triggers)
    -- Its address on a server that doesn't use IMAP UIDs (Microsoft Graph's message id): the
    -- server has the copy when it has a UID or this (`actions::Remote`).
    remote_id  TEXT,
    PRIMARY KEY (folder_id, message_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS entries_list ON entries(folder_id, date DESC);
CREATE UNIQUE INDEX IF NOT EXISTS entries_uid ON entries(folder_id, uid) WHERE uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS entries_remote ON entries(folder_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS entries_msg ON entries(message_id);
-- Copies placed locally (a move, a Gmail label) that are waiting for their UID or remote id.
CREATE INDEX IF NOT EXISTS entries_waiting ON entries(folder_id) WHERE uid IS NULL AND remote_id IS NULL;
-- entries.thread_id mirrors messages.thread_id so a folder's conversations can be listed from
-- one covering index.
CREATE INDEX IF NOT EXISTS entries_thread ON entries(folder_id, thread_id, date);
CREATE TRIGGER IF NOT EXISTS entries_thread_ins AFTER INSERT ON entries BEGIN
    UPDATE entries SET thread_id=(SELECT thread_id FROM messages WHERE id=NEW.message_id)
    WHERE folder_id=NEW.folder_id AND message_id=NEW.message_id;
END;
CREATE TRIGGER IF NOT EXISTS messages_thread_upd AFTER UPDATE OF thread_id ON messages BEGIN
    UPDATE entries SET thread_id=NEW.thread_id WHERE message_id=NEW.id;
END;

-- Quick search over sender, recipients and subject. Contentless: it stores only the index, rows
-- are joined back to `messages` by rowid. Triggers keep it current.
-- addresses the user removed from the suggestions (lowercase)
CREATE TABLE IF NOT EXISTS forgotten_addresses (
    addr TEXT PRIMARY KEY
);

CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(
    subject, sender, recipients,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2', prefix='2 3');
CREATE TRIGGER IF NOT EXISTS msg_fts_ins AFTER INSERT ON messages BEGIN
    INSERT INTO msg_fts(rowid, subject, sender, recipients)
    VALUES (NEW.id, NEW.subject, NEW.from_name || ' ' || NEW.from_addr, NEW.to_addrs);
END;
CREATE TRIGGER IF NOT EXISTS msg_fts_del AFTER DELETE ON messages BEGIN
    DELETE FROM msg_fts WHERE rowid = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS msg_fts_upd AFTER UPDATE OF subject, from_name, from_addr, to_addrs ON messages BEGIN
    DELETE FROM msg_fts WHERE rowid = OLD.id;
    INSERT INTO msg_fts(rowid, subject, sender, recipients)
    VALUES (NEW.id, NEW.subject, NEW.from_name || ' ' || NEW.from_addr, NEW.to_addrs);
END;

-- The text of messages whose body is here (rowid = message id), for search. Bodies are in
-- bodies.db, so it's filled from Rust, in the background (`Store::index_bodies`), not by a
-- trigger; a message whose body comes or changes gets body_indexed=0 and is done again.
CREATE VIRTUAL TABLE IF NOT EXISTS body_fts USING fts5(
    body,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2', prefix='2 3');
CREATE TRIGGER IF NOT EXISTS body_fts_del AFTER DELETE ON messages BEGIN
    DELETE FROM body_fts WHERE rowid = OLD.id;
END;
CREATE INDEX IF NOT EXISTS messages_unindexed ON messages(id) WHERE has_body=1 AND body_indexed=0;
-- The names of a message's attachments and the text in them (PDFs, plain-text files), from
-- the same background indexing: search's Attachments field.
CREATE VIRTUAL TABLE IF NOT EXISTS file_fts USING fts5(
    files,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2', prefix='2 3');
CREATE TRIGGER IF NOT EXISTS file_fts_del AFTER DELETE ON messages BEGIN
    DELETE FROM file_fts WHERE rowid = OLD.id;
END;
-- The header block of messages whose body is here (each header's name and value, as X-Mailer
-- or a calendar's headers; not signatures, the servers' trail or anti-spam reports:
-- `header_text`), for search's Headers field. Filled in the background (`Store::index_headers`)
-- from the stored message, as body_fts is. No prefix indexes: they'd double its size, and FTS5
-- matches prefixes without them, more slowly, for an index searched only when asked.
CREATE VIRTUAL TABLE IF NOT EXISTS head_fts USING fts5(
    headers,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS head_fts_del AFTER DELETE ON messages BEGIN
    DELETE FROM head_fts WHERE rowid = OLD.id;
END;
CREATE INDEX IF NOT EXISTS messages_head_unindexed ON messages(id) WHERE has_body=1 AND head_indexed=0;

-- The highest message id used yet: a new message's id counts on from it (`NEXT_MESSAGE_ID`), so
-- no id is used twice. (SQLite would reuse the newest one's id once it's deleted: a sent
-- message taking its draft's, and the app, which remembers bodies by id, showing the draft.)
-- What AUTOINCREMENT does, without rebuilding the table.
CREATE TABLE IF NOT EXISTS message_id_floor (id INTEGER NOT NULL);
INSERT INTO message_id_floor (id)
    SELECT coalesce(max(id), 0) FROM messages WHERE NOT EXISTS (SELECT 1 FROM message_id_floor);
CREATE TRIGGER IF NOT EXISTS messages_id_floor AFTER INSERT ON messages BEGIN
    UPDATE message_id_floor SET id = NEW.id WHERE id < NEW.id;
END;

-- The chats from before `conversations`, by their marks (nothing to add at later starts).
INSERT OR IGNORE INTO conversations (id, chat)
    SELECT DISTINCT m.thread_id, 1 FROM messages m JOIN entries e ON e.message_id = m.id JOIN folders f ON f.id = e.folder_id
    WHERE m.thread_id IS NOT NULL AND m.keywords LIKE '% $chat %' AND coalesce(f.role, '') NOT IN ('trash', 'junk');
"#;

/// A new message's id, in an INSERT: past every id used before (see `message_id_floor`).
const NEXT_MESSAGE_ID: &str = "(SELECT id + 1 FROM message_id_floor)";

/// Schema versions. `SCHEMA` is always the current schema, whole: a new database gets it
/// directly. A database at `BASE_VERSION` or later is brought up to date by the steps in
/// `MIGRATIONS` it hasn't had, found by name in its `migrations` table. One older than the base
/// isn't upgraded: it's deleted, with its bodies, and its accounts sync from scratch. One that
/// has had a step this build doesn't know (a newer build's, or another branch's) is refused,
/// unless the build that ran the step marked it as safe (`SAFE_STEPS`).
///
/// `PRAGMA user_version` is still kept (the base plus the steps had), so a build from before
/// the names refuses a database a newer one has changed; and a database from before the names
/// had the first `user_version - BASE_VERSION` steps, which are recorded by name once.
///
/// While the app has one user, the steps are folded back into `SCHEMA` now and then and the
/// base moved up, once every machine has run them (the base is 4 since 2026-11-03); their names
/// then go to `FOLDED_STEPS`. With more users this needs a stricter policy.
const BASE_VERSION: i64 = 4;
/// Schema changes since the base, by name, in the order they were added. Add one per change (and
/// change `SCHEMA` too); never rename one, as databases record the names they've had. Steps
/// added on different branches can run in either order, so a step must work whichever ran
/// first, and do nothing to a database that already has its change (`add_column`, or check
/// first). A change that only adds tables (or indexes) needs no step: `SCHEMA` (all `IF NOT
/// EXISTS`) runs at every open and adds them, and an older build still opens the database (it
/// ignores tables it doesn't know). Signatures (`signatures`, `signature_defaults`), the
/// address book (`address_book`) and chats' names (`chat_names`) came that way.
const MIGRATIONS: &[(&str, fn(&Connection) -> Result<()>)] = &[
    // an account can keep its attachments for offline use
    ("accounts keep attachments", |db| add_column(db, "accounts", "keep_attachments", "INTEGER NOT NULL DEFAULT 0")),
    // which stored bodies hold true attachments (filled in by `mark_stored_attachments`)
    ("attachments stored", |db| add_column(db, "messages", "attachments_stored", "INTEGER")),
    // attachments stored by the whole-message fallback in accounts that don't keep them go
    // (`strip_unwanted_attachments`, once)
    ("attachments stored by the fallback", |db| {
        Ok(db.execute_batch(
            "UPDATE messages SET attachments_stored=2 WHERE attachments_stored=1
               AND account_id IN (SELECT id FROM accounts WHERE keep_attachments=0);",
        )?)
    }),
    // accounts can sign in with Microsoft (OAuth) instead of a password
    ("accounts sign in", |db| add_column(db, "accounts", "auth", "TEXT NOT NULL DEFAULT 'password'")),
    // whether the server keeps custom keywords (tags, snooze)
    ("accounts keywords", |db| add_column(db, "accounts", "keywords", "INTEGER")),
    // the accounts' order and markers, set by the user
    ("accounts order and markers", |db| {
        add_column(db, "accounts", "position", "INTEGER")?;
        add_column(db, "accounts", "mark_letter", "TEXT")?;
        add_column(db, "accounts", "mark_color", "TEXT")
    }),
    // subjects with HTML character references in the header decoded (`clean_subject`);
    // addresses removed from the suggestions
    ("subjects decoded, addresses forgotten", |db| {
        db.execute_batch("CREATE TABLE IF NOT EXISTS forgotten_addresses (addr TEXT PRIMARY KEY);")?;
        let rows: Vec<(i64, String)> = db
            .prepare("SELECT id, subject FROM messages WHERE subject LIKE '%&%;%'")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut update = db.prepare("UPDATE messages SET subject=?2 WHERE id=?1")?;
        for (id, subject) in rows {
            let clean = crate::mime::clean_subject(&subject);
            if clean != subject {
                update.execute(params![id, clean])?;
            }
        }
        Ok(())
    }),
    // Microsoft accounts can keep tags and snooze through Graph
    ("accounts through graph", |db| add_column(db, "accounts", "graph", "INTEGER")),
    // search in the text of messages (body_fts, filled by `index_bodies`)
    ("search in bodies", |db| add_column(db, "messages", "body_indexed", "INTEGER NOT NULL DEFAULT 0")),
    // settings; rules for a whole domain became opt-in, on for those who already had one
    ("settings, domain rules", |db| {
        db.execute_batch("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
        // `remote_senders` came by `SCHEMA`, which runs after the steps: a database from before
        // it has no such table yet (and so no rules to keep on).
        if table_exists(db, "remote_senders")? {
            db.execute_batch(
                "INSERT OR IGNORE INTO settings (key, value)
                   SELECT 'domain_rules', '1' WHERE EXISTS (SELECT 1 FROM remote_senders WHERE addr LIKE '@%');",
            )?;
        }
        Ok(())
    }),
    // another address can have no signature (None), not only its own or the account's
    ("identities without a signature", |db| {
        // (No table yet: `SCHEMA` makes it with them.)
        let cols: Vec<String> = db.prepare("SELECT name FROM pragma_table_info('identities')")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        for col in ["new_none", "reply_none"] {
            if !cols.is_empty() && !cols.iter().any(|c| c == col) {
                db.execute_batch(&format!("ALTER TABLE identities ADD COLUMN {col} INTEGER NOT NULL DEFAULT 0;"))?;
            }
        }
        Ok(())
    }),
    // an account's nickname, how the app names it apart from the sender name (kept for a
    // while in a table of its own, `account_names`, by builds that had it)
    ("accounts nickname", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name='nickname'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE accounts ADD COLUMN nickname TEXT;")?;
        }
        if table_exists(db, "account_names")? {
            db.execute_batch(
                "UPDATE accounts SET nickname = (SELECT name FROM account_names n WHERE n.account_id = accounts.id);
                 DROP TABLE account_names;",
            )?;
        }
        Ok(())
    }),
    // a shared mailbox is an account opened with another's sign-in
    ("shared mailboxes", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name='shared_of'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE accounts ADD COLUMN shared_of INTEGER;")?;
        }
        Ok(())
    }),
    // search in the headers of messages (head_fts, filled by `index_headers`)
    ("search in headers", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='head_indexed'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE messages ADD COLUMN head_indexed INTEGER NOT NULL DEFAULT 0;")?;
        }
        Ok(())
    }),
    // a folder copy's address on a server without IMAP UIDs (entries.remote_id; its index
    // is in SCHEMA). Queued commands saved with `uid` read as before (`actions::Remote`).
    ("copies remote id", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('entries') WHERE name='remote_id'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE entries ADD COLUMN remote_id TEXT;")?;
        }
        Ok(())
    }),
    // the copies waiting for an address are those without a remote id too (a copy synced
    // through a service has none of the UIDs `entries_waiting` was for)
    ("copies waiting index", |db| {
        Ok(db.execute_batch(
            "DROP INDEX IF EXISTS entries_waiting;
             CREATE INDEX entries_waiting ON entries(folder_id) WHERE uid IS NULL AND remote_id IS NULL;",
        )?)
    }),
    // whether a message's From domain is vouched for, so its domain's picture may show
    // (filled in as bodies are stored, and for those stored before by `mark_vouched_senders`)
    ("vouched senders", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='from_vouched'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE messages ADD COLUMN from_vouched INTEGER;")?;
        }
        Ok(())
    }),
    // each account's notifications (its Notifications tab): new mail, details, sound
    ("account notifications", |db| {
        for column in ["notify_mail", "notify_details", "notify_sound"] {
            let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name=?1")?.exists([column])?;
            if !has {
                db.execute_batch(&format!("ALTER TABLE accounts ADD COLUMN {column} INTEGER NOT NULL DEFAULT 1;"))?;
            }
        }
        Ok(())
    }),
    // an account's mail through Microsoft Graph (accounts.mail_graph), and where each of
    // its folders picks up again (folders.delta_link: Graph's delta link). A database that had
    // this step as 22 (builds of the Graph branch before step 22 above) is at 23 without the
    // notification columns, so they're added here too when missing.
    ("mail through graph", |db| {
        let has = |table: &str, column: &str| -> Result<bool> {
            Ok(db.prepare("SELECT 1 FROM pragma_table_info(?1) WHERE name=?2")?.exists([table, column])?)
        };
        if !has("accounts", "mail_graph")? {
            db.execute_batch("ALTER TABLE accounts ADD COLUMN mail_graph INTEGER NOT NULL DEFAULT 0;")?;
        }
        if !has("folders", "delta_link")? {
            db.execute_batch("ALTER TABLE folders ADD COLUMN delta_link TEXT;")?;
        }
        for column in ["notify_mail", "notify_details", "notify_sound"] {
            if !has("accounts", column)? {
                db.execute_batch(&format!("ALTER TABLE accounts ADD COLUMN {column} INTEGER NOT NULL DEFAULT 1;"))?;
            }
        }
        Ok(())
    }),
    // a message's List-Id, so its list's mail can be counted for Unsubscribe (#117) (filled
    // in as bodies are stored, and for those stored before by `mark_list_ids`; the lists
    // unsubscribed from are a table of their own, `unsubscribed`, which `SCHEMA` adds)
    ("list ids", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='list_id'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE messages ADD COLUMN list_id TEXT;")?;
        }
        Ok(())
    }),
    // an account muted (#110, its Notifications tab)
    ("muted accounts", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name='notify_muted'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE accounts ADD COLUMN notify_muted INTEGER NOT NULL DEFAULT 0;")?;
        }
        Ok(())
    }),
    // a message's sender's check (#104), so the list can mark a forged one (filled in as
    // bodies are stored, and for those stored before by `mark_vouched_senders`). A database that
    // had this step as 25 (builds of #104 before step 25 above) is at 25 without the muted
    // accounts' column, so it's added here too when missing.
    ("sender checks", |db| {
        let has = |table: &str, column: &str| -> Result<bool> {
            Ok(db.prepare("SELECT 1 FROM pragma_table_info(?1) WHERE name=?2")?.exists([table, column])?)
        };
        if !has("messages", "sender_auth")? {
            db.execute_batch("ALTER TABLE messages ADD COLUMN sender_auth INTEGER;")?;
        }
        if !has("accounts", "notify_muted")? {
            db.execute_batch("ALTER TABLE accounts ADD COLUMN notify_muted INTEGER NOT NULL DEFAULT 0;")?;
        }
        Ok(())
    }),
    // a reaction's emoji (#131), so a conversation shows it on the message it reacts to (filled
    // in as bodies are stored; one stored before shows as the reply it also is)
    ("reactions", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='reaction'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE messages ADD COLUMN reaction TEXT;")?;
        }
        Ok(())
    }),
    // the messages marked as a chat, indexed: Chats read every message each time (see `SCHEMA`)
    ("chat index", |db| {
        Ok(db.execute_batch("CREATE INDEX IF NOT EXISTS messages_chat ON messages(thread_id) WHERE keywords LIKE '% $chat %';")?)
    }),
    // what a chat edit corrects (#149), so a chat shows the new text in its place (filled in as
    // bodies are stored; one stored before shows as the reply it also is)
    ("chat edits", |db| {
        let has: bool = db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='edit_of'")?.exists([])?;
        if !has {
            db.execute_batch("ALTER TABLE messages ADD COLUMN edit_of TEXT;")?;
        }
        Ok(())
    }),
    // messages moved or copied to another account, kept apart from their queued action (#107)
    ("transfer bodies", |db| {
        Ok(db.execute_batch(
            "CREATE TABLE IF NOT EXISTS transfer_bodies (
                 id     INTEGER PRIMARY KEY,
                 op_id  INTEGER REFERENCES pending_ops(id) ON DELETE CASCADE,
                 raw    BLOB NOT NULL,
                 tried  INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS transfer_bodies_op ON transfer_bodies(op_id);",
        )?)
    }),
    // drafts saved on the server (#24): those from before are uploaded once they're changed
    ("drafts on the server", |db| {
        add_column(db, "drafts", "request", "TEXT")?;
        add_column(db, "drafts", "upload_due", "INTEGER")?;
        add_column(db, "drafts", "uploaded", "INTEGER NOT NULL DEFAULT 0")?;
        add_column(db, "drafts", "server_ids", "TEXT NOT NULL DEFAULT ''")?;
        add_column(db, "drafts", "on_server", "INTEGER NOT NULL DEFAULT 0")
    }),
    // a contact's first and last name, and what its addresses and numbers are
    ("contacts' names and labels", |db| {
        // (Without one yet, `SCHEMA` makes it whole.)
        if !table_exists(db, "address_book")? {
            return Ok(());
        }
        for column in ["first", "last", "email_labels", "phone_labels"] {
            add_column(db, "address_book", column, "TEXT")?;
        }
        Ok(())
    }),
    // messages to send at a time the user chose (#26)
    ("send later", |db| {
        for (column, kind) in [
            ("scheduled", "INTEGER"),
            ("server", "INTEGER NOT NULL DEFAULT 0"),
            ("server_id", "TEXT"),
            ("upload_at", "INTEGER"),
            ("claim", "TEXT"),
            ("unsure", "INTEGER NOT NULL DEFAULT 0"),
        ] {
            add_column(db, "outgoing", column, kind)?;
        }
        Ok(())
    }),
    // whether an account's unread mail counts in the Dock icon's number (its Notifications tab)
    ("accounts in the dock's number", |db| add_column(db, "accounts", "notify_count", "INTEGER NOT NULL DEFAULT 1")),
];
const SCHEMA_VERSION: i64 = BASE_VERSION + MIGRATIONS.len() as i64;
/// Steps folded into `SCHEMA` when the base moved up: a database that recorded them has their
/// changes, so their names aren't unknown.
const FOLDED_STEPS: &[&str] = &[];

/// Steps of `MIGRATIONS` that a build without them can live with: it opens the database and
/// leaves what they added alone. (The mark is kept in the database, as such a build doesn't have
/// this list.) A step belongs here if both hold:
///
/// - The older build works as before: only something added, such as a column that may be NULL or
///   has a default. Not a change of what's there already, or of what it means.
/// - This build works with what the older one wrote meanwhile. The step isn't run again, so rows
///   added by the older build have the column's default: that must be right for them, or mean
///   "not known yet" and be worked out later.
///
/// Both must hold for every build that reads the marks, not only the last release: one that
/// misses earlier marked steps too. If only builds from some step on could live with it, leave it
/// out. And if this build comes to depend on what a marked step added (so what an older one
/// writes without it is no longer right), take that step out again: `Store::open` updates the
/// marks a database has.
///
/// When in doubt, leave it out: the older build then says it can't open the mail, and nothing is
/// harmed. (The steps up to "accounts in the dock's number" needn't be here: every build that
/// reads the marks has them.)
const SAFE_STEPS: &[&str] = &[];

/// The steps a database has had, by name (see `MIGRATIONS`).
const MIGRATIONS_TABLE: &str =
    "CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied INTEGER NOT NULL, safe INTEGER NOT NULL DEFAULT 0);";

/// Mark the steps this build knows as `safe` or not, for builds that don't know them.
fn mark_safe_steps(db: &Connection, safe: &[&str]) -> Result<()> {
    // (The table is from before the marks, maybe.)
    add_column(db, "migrations", "safe", "INTEGER NOT NULL DEFAULT 0")?;
    let mut mark = db.prepare("UPDATE migrations SET safe=?2 WHERE name=?1 AND safe<>?2")?;
    for (name, _) in MIGRATIONS {
        mark.execute(params![name, safe.contains(name)])?;
    }
    Ok(())
}

/// The names of the steps the database has had that are marked as safe.
fn safe_steps(db: &Connection) -> Result<Vec<String>> {
    if !db.prepare("SELECT 1 FROM pragma_table_info('migrations') WHERE name='safe'")?.exists([])? {
        return Ok(Vec::new());
    }
    Ok(db.prepare("SELECT name FROM migrations WHERE safe=1")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
}

/// Adds a column to `table` unless it's there already (a step may meet a database that has it:
/// see `MIGRATIONS`).
fn add_column(db: &Connection, table: &str, column: &str, decl: &str) -> Result<()> {
    let exists = db
        .prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"))?
        .exists([column])?;
    if !exists {
        db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl};"))?;
    }
    Ok(())
}

/// Whether the database has the table `name`. A step that reads a table `SCHEMA` added (rather
/// than a step) must check: `SCHEMA` runs after the steps, so an older database may not have it.
fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")?.exists([name])?)
}

/// Headers left out of the header index: signatures (base64, thousands of words no one looks
/// for), the servers' trail and their checks, and Microsoft's anti-spam and Exchange reports.
/// Together they're most of an index of every header, for nothing anyone searches.
const UNINDEXED_HEADERS: &[&str] = &[
    "dkim-signature",
    "x-google-dkim-signature",
    "domainkey-signature",
    "arc-seal",
    "arc-message-signature",
    "arc-authentication-results",
    "received",
    "x-received",
    "authentication-results",
];
/// Headers starting with these are left out too (see `UNINDEXED_HEADERS`).
const UNINDEXED_HEADER_PREFIXES: &[&str] = &["x-ms-exchange-", "x-microsoft-antispam", "x-forefront-antispam-report"];

/// The header block of a raw message (up to the first empty line) as text, folded lines
/// joined, one header a line: what search's Headers field looks through, without the headers
/// `UNINDEXED_HEADERS` names.
fn header_text(raw: &[u8]) -> String {
    let crlf = raw.windows(4).position(|w| w == b"\r\n\r\n");
    let lf = raw.windows(2).position(|w| w == b"\n\n");
    let end = crlf.into_iter().chain(lf).min().unwrap_or(raw.len());
    let text = String::from_utf8_lossy(&raw[..end]);
    let text = text.replace("\r\n", "\n").replace("\n ", " ").replace("\n\t", " ");
    text.lines()
        .filter(|line| {
            let name = line.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
            !UNINDEXED_HEADERS.contains(&name.as_str()) && !UNINDEXED_HEADER_PREFIXES.iter().any(|p| name.starts_with(p))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

const BODY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS bodies (
    message_id INTEGER PRIMARY KEY,
    raw        BLOB NOT NULL
);
-- Bodies of messages that disappeared from every folder, kept briefly by identity: on servers
-- without Gmail labels a move is an expunge plus a new copy elsewhere, and if the expunge is
-- seen first the new copy picks the body up from here instead of downloading it again.
CREATE TABLE IF NOT EXISTS stash (
    account_id      INTEGER NOT NULL,
    identity        TEXT NOT NULL,
    raw             BLOB NOT NULL,
    snippet         TEXT,
    has_attachments INTEGER NOT NULL,
    omitted         TEXT,
    allow_remote    INTEGER NOT NULL,
    created         INTEGER NOT NULL,
    PRIMARY KEY (account_id, identity)
);
"#;

/// Attachments fetched on demand (omitted from the stored body), so opening one again is
/// instant and works offline. Keyed by the attachment's index in the message.
const ATTACHMENT_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS attachment_cache (
    message_id INTEGER NOT NULL,
    idx        INTEGER NOT NULL,
    data       BLOB NOT NULL,
    PRIMARY KEY (message_id, idx)
);";

/// How long a stashed body waits for its message to reappear in another folder.
const STASH_TTL_SECS: i64 = 7 * 24 * 3600;

/// A message's flags as fetched (incremental flag sync).
#[derive(Debug, Clone, Default)]
pub struct FlagChange {
    pub uid: u32,
    /// The copy's address where the server has no UIDs (`uid` is then 0).
    pub remote_id: Option<String>,
    pub flags: i64,
    pub keywords: Vec<String>,
    /// Gmail labels, when the server is Gmail.
    pub labels: Option<Vec<String>>,
}

/// Local state of some messages before an action (undo restores it).
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct Snapshot {
    pub entries: Vec<SnapEntry>,
    pub flags: Vec<(i64, i64)>,
    /// (message, stored keywords)
    pub keywords: Vec<(i64, String)>,
}

impl Snapshot {
    /// The part of it about these messages (to put back only those).
    pub fn only(&self, ids: &[i64]) -> Snapshot {
        Snapshot {
            entries: self.entries.iter().filter(|e| ids.contains(&e.message_id)).cloned().collect(),
            flags: self.flags.iter().filter(|(m, _)| ids.contains(m)).cloned().collect(),
            keywords: self.keywords.iter().filter(|(m, _)| ids.contains(m)).cloned().collect(),
        }
    }

    /// The messages it's about.
    pub fn message_ids(&self) -> Vec<i64> {
        self.flags.iter().map(|(m, _)| *m).collect()
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SnapEntry {
    pub folder_id: i64,
    pub message_id: i64,
    pub uid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_id: Option<String>,
    pub date: i64,
}

/// The local effect of an action.
#[derive(Debug, Clone, Default)]
pub struct LocalChange {
    pub message_ids: Vec<i64>,
    /// (folder, message) entries to drop / add.
    pub remove: Vec<(i64, i64)>,
    pub add: Vec<(i64, i64)>,
    /// (folder, message, id) of an added entry whose address is known already: a Microsoft
    /// Graph id, which a message keeps when it moves, so a command for the new copy needn't
    /// look it up (and can go with others in a batch).
    pub add_known: Vec<(i64, i64, String)>,
    /// (message, flag bits to set, flag bits to clear).
    pub flags: Vec<(i64, i64, i64)>,
    /// (message, keyword, add?)
    pub tags: Vec<(i64, String, bool)>,
}

#[derive(Debug, Clone)]
pub struct PendingOp {
    pub id: i64,
    pub ops: String,
    pub snapshot: String,
    pub folders: String,
    pub attempts: i64,
}

/// Header data for one message as fetched from a folder.
#[derive(Debug, Clone, Default)]
pub struct HeaderRecord {
    pub uid: u32,
    /// The copy's address where the server has no UIDs (Microsoft Graph's message id): the
    /// store keys it by this, and `uid` is then 0.
    pub remote_id: Option<String>,
    pub gm_msgid: Option<u64>,
    /// RFC 8474 EMAILID (servers with OBJECTID), identical for every copy of a message.
    pub email_id: Option<String>,
    pub gm_labels: Option<Vec<String>>,
    /// IMAP keywords (tags), lowercase.
    pub keywords: Vec<String>,
    pub message_id: Option<String>,
    /// The Message-ID the sender gave it, where the server replaced it (Exchange keeps it in
    /// X-Microsoft-Original-Message-ID): how our own sent copy is recognised there.
    pub original_message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub refs: Option<String>,
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub to_addrs: String,
    pub date: i64,
    pub size: u32,
    pub flags: i64,
    pub has_attachments: bool,
}

/// Sync bookkeeping for one folder.
#[derive(Debug, Clone, Default)]
pub struct FolderSyncState {
    pub uidvalidity: u32,
    pub highest_modseq: u64,
    pub top_uid: u32,
    pub low_uid: u32,
    pub complete: bool,
}

/// How a folder copy is addressed on the server: by its IMAP UID, or by a service's id
/// (Microsoft Graph's) where there are no UIDs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressKind {
    Uid,
    RemoteId,
}

/// Where to fetch a message body from.
#[derive(Debug, Clone)]
pub struct BodyLocation {
    pub message_id: i64,
    pub folder_id: i64,
    pub raw_name: String,
    /// 0 where the copy has a `remote_id` instead.
    pub uid: u32,
    pub remote_id: Option<String>,
    pub size: u32,
}

/// A folder as returned by IMAP LIST.
#[derive(Debug, Clone)]
pub struct ListedFolder {
    pub raw_name: String,
    pub path: Vec<String>,
    pub role: Option<FolderRole>,
    pub selectable: bool,
}

/// Message-IDs mentioned in In-Reply-To / References, without angle brackets.
/// The folder a search result shows in (`m` the message), when the search isn't of one
/// folder: its most specific, the Inbox first, then labels and folders, then Trash and Spam,
/// and Gmail's All Mail last.
const RESULT_FOLDER: &str = "(SELECT e.folder_id FROM entries e JOIN folders f ON f.id = e.folder_id
     WHERE e.message_id = m.id
     ORDER BY CASE f.role WHEN 'inbox' THEN 0 WHEN 'all' THEN 3 WHEN 'trash' THEN 2 WHEN 'junk' THEN 2 ELSE 1 END LIMIT 1)";

/// Message `m` is in a folder other than Trash and Spam (what a search of every folder shows
/// unless asked for those too).
const OUTSIDE_TRASH: &str = "EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
     WHERE e.message_id = m.id AND coalesce(f.role, '') NOT IN ('trash', 'junk'))";

/// Folders that hold copies of mail kept elsewhere (Gmail's All Mail, Important and Starred):
/// their lists show each message's other folder (`elsewhere`).
const VIEW_ROLES: &str = "('all', 'important', 'flagged')";

/// The folder a message (or, with `thread`, a conversation) listed in one of `VIEW_ROLES`
/// shows on its row: the Inbox first, then labels and folders, then Sent and Drafts, then
/// Trash and Spam; not those views themselves. `?1` is the list's folder; `of` the message id
/// (or the conversation id) column.
fn elsewhere_sql(of: &str, thread: bool) -> String {
    let (join, cond) = if thread {
        ("JOIN messages x ON x.id = o.message_id", format!("x.thread_id = {of}"))
    } else {
        ("", format!("o.message_id = {of}"))
    };
    format!(
        "(SELECT o.folder_id FROM entries o JOIN folders g ON g.id = o.folder_id {join}
          WHERE {cond} AND o.folder_id <> ?1 AND coalesce(g.role, '') NOT IN {VIEW_ROLES}
          ORDER BY CASE g.role WHEN 'inbox' THEN 0 WHEN 'sent' THEN 2 WHEN 'drafts' THEN 2
                   WHEN 'trash' THEN 3 WHEN 'junk' THEN 3 ELSE 1 END, o.date DESC LIMIT 1)"
    )
}

/// Cross-folder identity of a message on servers without Gmail ids: the server's EMAILID
/// (RFC 8474) when it has one, else Message-ID plus size (copies of a message are byte-for-byte
/// identical). Gmail messages use `gm_msgid` instead; messages with neither stay per-folder.
pub fn message_identity(rec: &HeaderRecord) -> Option<String> {
    if rec.gm_msgid.is_some() {
        return None;
    }
    if let Some(e) = &rec.email_id {
        return Some(format!("e:{e}"));
    }
    rec.message_id.as_ref().filter(|m| !m.is_empty()).map(|m| format!("m:{m}:{}", rec.size))
}

/// The UIDs of a folder's messages that are on the server and in no list here: those that keep the
/// settings in step (`settings_sync`), in Gmail's All Mail. Counted as here, or every pass would
/// find them missing and fetch them again.
fn unlisted(db: &Connection, folder_id: i64) -> Result<Vec<u32>> {
    let uids: Option<String> = db.prepare_cached("SELECT value FROM settings WHERE key=?1")?.query_row([unlisted_key(folder_id)], |r| r.get(0)).optional()?;
    Ok(uids.map(|s| s.split(' ').filter_map(|u| u.parse().ok()).collect()).unwrap_or_default())
}

fn set_unlisted(db: &Connection, folder_id: i64, uids: &[u32]) -> Result<()> {
    if uids.is_empty() {
        db.execute("DELETE FROM settings WHERE key=?1", [unlisted_key(folder_id)])?;
        return Ok(());
    }
    let uids: Vec<String> = uids.iter().map(u32::to_string).collect();
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![unlisted_key(folder_id), uids.join(" ")],
    )?;
    Ok(())
}

fn unlisted_key(folder_id: i64) -> String {
    format!("unlisted_uids.{folder_id}")
}

/// In `settings` while an account's next folder list takes its folders over (`Store::begin_switch`).
fn switching_key(account_id: i64) -> String {
    format!("switching.{account_id}")
}

/// In `settings` until a folder's first listing after a switch is whole.
fn switching_folder_key(folder_id: i64) -> String {
    format!("switching.folder.{folder_id}")
}

/// Stored id lists are clean (see `mime::parse_msg_ids`): space-separated ids. Brackets are
/// tolerated in case a caller passes header-style values.
fn referenced_ids(in_reply_to: Option<&str>, refs: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in [refs, in_reply_to].into_iter().flatten() {
        for id in s.split_whitespace().map(|t| t.trim_matches(['<', '>'])).filter(|t| !t.is_empty()) {
            if !out.iter().any(|o| o == id) {
                out.push(id.to_string());
            }
        }
    }
    out
}

/// Uploads of draft ?1 still waiting (see `Store::cancel_draft_uploads`).
const CANCEL_DRAFT_UPLOADS: &str = "DELETE FROM pending_ops WHERE started=0 AND json_extract(ops, '$[0].draft')=?1
    AND json_extract(ops, '$[0].message_id') IS NOT NULL";

/// Message `id`'s copy in `folder_id` has no address any more: it's kept as a local one, which the
/// server's copy takes over when it comes.
fn detach(db: &Connection, folder_id: i64, id: i64) -> Result<()> {
    db.execute("UPDATE entries SET uid=NULL, remote_id=NULL WHERE folder_id=?1 AND message_id=?2", params![folder_id, id])?;
    // (And its own Message-ID again: a version another app saved with the server's isn't it.)
    db.execute(
        "UPDATE messages SET local_copy=1, gm_msgid=NULL, identity=NULL,
            message_id=coalesce((SELECT d.message_id FROM drafts d WHERE d.id=messages.draft_id), message_id) WHERE id=?1",
        [id],
    )?;
    Ok(())
}

/// Whether message `id`, gone from `folder_id` on the server, is a draft changed here since it
/// was uploaded (#24): then it stays, what was written with it, and is uploaded again.
fn keep_changed_draft(db: &Connection, folder_id: i64, id: i64) -> Result<bool> {
    let changed = db
        .prepare_cached("SELECT 1 FROM messages m JOIN drafts d ON d.id=m.draft_id WHERE m.id=?1 AND d.on_server=0")?
        .exists([id])?;
    if changed {
        // A message there with the Message-ID that went isn't ours any more: another app's
        // version. (One being uploaded has its own, still ours.)
        db.execute(
            "UPDATE drafts SET server_ids=trim(replace(' ' || server_ids || ' ', ' ' || m.message_id || ' ', ' '))
             FROM messages m WHERE m.id=?1 AND drafts.id=m.draft_id AND m.message_id IS NOT NULL",
            [id],
        )?;
        detach(db, folder_id, id)?;
    }
    Ok(changed)
}

/// After a switch (`Store::begin_switch`), the folders as the other way names them: each listed
/// folder not stored by its name takes over a stored one the listing doesn't name, of the same
/// role, else of the same path (case aside).
fn take_folders_over(tx: &rusqlite::Transaction, account_id: i64, listed: &[ListedFolder]) -> Result<()> {
    let stored: Vec<(i64, String, Vec<String>, Option<String>)> = tx
        .prepare("SELECT id, raw_name, path, role FROM folders WHERE account_id=?1")?
        .query_map([account_id], |r| {
            Ok((r.get(0)?, r.get(1)?, serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(), r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let names: std::collections::HashSet<&str> = listed.iter().map(|f| f.raw_name.as_str()).collect();
    let mut free: Vec<&(i64, String, Vec<String>, Option<String>)> = stored.iter().filter(|s| !names.contains(s.1.as_str())).collect();
    let lower = |p: &[String]| p.iter().map(|s| s.to_lowercase()).collect::<Vec<_>>();
    for f in listed.iter().filter(|f| !stored.iter().any(|s| s.1 == f.raw_name)) {
        let by_role = f.role.and_then(|role| free.iter().position(|s| s.3.as_deref() == Some(role.as_str())));
        let at = by_role.or_else(|| free.iter().position(|s| s.3.is_none() && lower(&s.2) == lower(&f.path)));
        if let Some(i) = at {
            let s = free.remove(i);
            tracing::info!(from = s.1, to = f.raw_name, "folder taken over after a switch");
            tx.execute("UPDATE folders SET raw_name=?2 WHERE id=?1", params![s.0, f.raw_name])?;
        }
    }
    Ok(())
}

/// Put a newly inserted message into a conversation (JWZ-style, without subject matching):
/// it joins every thread that contains a message it references, a message referencing it,
/// a message sharing one of its references (siblings under a missing parent), or a copy
/// with the same Message-ID. Threads it connects are merged into the oldest one.
fn assign_thread(
    tx: &rusqlite::Transaction,
    account_id: i64,
    id: i64,
    message_id: Option<&str>,
    in_reply_to: Option<&str>,
    refs: Option<&str>,
) -> Result<()> {
    let own = message_id.map(|m| m.trim().trim_matches(['<', '>'])).filter(|m| !m.is_empty());
    let mut referenced = referenced_ids(in_reply_to, refs);
    referenced.retain(|r| Some(r.as_str()) != own);

    let mut threads = std::collections::BTreeSet::new();
    {
        let mut by_msgid = tx.prepare_cached(
            "SELECT thread_id FROM messages WHERE account_id=?1 AND message_id=?2 AND thread_id IS NOT NULL",
        )?;
        let mut by_ref = tx.prepare_cached(
            "SELECT m.thread_id FROM msgrefs r JOIN messages m ON m.id=r.message_id
             WHERE r.account_id=?1 AND r.ref_msgid=?2 AND m.thread_id IS NOT NULL",
        )?;
        for key in referenced.iter().map(String::as_str).chain(own) {
            for t in by_msgid.query_map(params![account_id, key], |r| r.get::<_, i64>(0))? {
                threads.insert(t?);
            }
            for t in by_ref.query_map(params![account_id, key], |r| r.get::<_, i64>(0))? {
                threads.insert(t?);
            }
        }
    }
    let thread = threads.first().copied().unwrap_or(id);
    {
        let mut merge = tx.prepare_cached("UPDATE messages SET thread_id=?1 WHERE thread_id=?2")?;
        // What was recorded about either: a chat and a conversation that turn out to be one are a chat.
        let mut record = tx.prepare_cached(
            "INSERT INTO conversations (id, chat) SELECT ?1, chat FROM conversations WHERE id=?2
             ON CONFLICT(id) DO UPDATE SET chat=max(chat, excluded.chat)",
        )?;
        let mut forget = tx.prepare_cached("DELETE FROM conversations WHERE id=?1")?;
        for other in threads.iter().skip(1) {
            record.execute(params![thread, other])?;
            forget.execute([other])?;
            merge.execute(params![thread, other])?;
        }
    }
    tx.execute("UPDATE messages SET thread_id=?2 WHERE id=?1", params![id, thread])?;
    let mut ins = tx.prepare_cached("INSERT INTO msgrefs (account_id, ref_msgid, message_id) VALUES (?1,?2,?3)")?;
    for r in &referenced {
        ins.execute(params![account_id, r, id])?;
    }
    Ok(())
}

/// A message whose snooze went off sorts in the Inbox by that time (its `$woke-` keyword, on
/// every client); otherwise, and everywhere else, by its own date.
/// A message's keywords as its server reports them (`server`), to store: on an account whose
/// tags and snooze go through Graph, those it has now stay (the server has none of them).
/// `folder_id`: the folder it's reported in, `gmail`: with Gmail's labels. There a chat's mark is
/// gone only when All Mail says so (see `mark_waits_for_all_mail`).
fn server_keywords(db: &Connection, message_id: i64, folder_id: i64, gmail: bool, server: &[String]) -> Result<String> {
    let (stored, graph): (String, bool) = db
        .prepare_cached("SELECT m.keywords, coalesce(a.graph, 0) FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id=?1")?
        .query_row([message_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .unwrap_or_default();
    if !graph {
        let is_mark = |k: &String| k == crate::tags::CHAT_KEYWORD;
        if gmail
            && crate::tags::parse(&stored).iter().any(is_mark)
            && !server.iter().any(is_mark)
            && mark_waits_for_all_mail(db, message_id, folder_id)?
        {
            let mut kept = server.to_vec();
            kept.push(crate::tags::CHAT_KEYWORD.into());
            return Ok(crate::tags::join(&kept));
        }
        return Ok(crate::tags::join(server));
    }
    let mut all: Vec<String> = crate::tags::parse(&stored).into_iter().filter(|k| crate::tags::kept_by_graph(k)).collect();
    all.extend(server.iter().filter(|k| !crate::tags::kept_by_graph(k)).cloned());
    Ok(crate::tags::join(&all))
}

/// Whether a chat's mark missing from a Gmail message in `folder_id` is to be believed only once
/// All Mail, which has the message, says so too. A chat has the mark on at least one message, often
/// only one, and on another once Chat is turned off and on again: the Inbox shows it gone from the old
/// one at once, but the new one may be a reply in Sent, seen only when All Mail is synced, minutes
/// later. In between, the conversation would be ordinary mail. All Mail has both changes together.
fn mark_waits_for_all_mail(db: &Connection, message_id: i64, folder_id: i64) -> Result<bool> {
    Ok(db
        .prepare_cached(
            "SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
             WHERE e.message_id=?1 AND f.role='all' AND e.uid IS NOT NULL AND f.id<>?2",
        )?
        .exists([message_id, folder_id])?)
}

fn settle_inbox_date(db: &Connection, message_id: i64) -> Result<()> {
    let row: Option<(i64, String)> = db
        .prepare_cached("SELECT date, keywords FROM messages WHERE id=?1")?
        .query_row([message_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((date, keywords)) = row else { return Ok(()) };
    let date = crate::tags::woken_at(&keywords).map_or(date, |t| date.max(t));
    db.prepare_cached(
        "UPDATE entries SET date=?2 WHERE message_id=?1 AND date<>?2
           AND folder_id IN (SELECT id FROM folders WHERE role='inbox')",
    )?
    .execute(params![message_id, date])?;
    Ok(())
}

/// Make a message's membership in label-backed folders match its Gmail labels exactly.
/// `current` (the folder being synced) is left alone; folders not in `label_folders`
/// (All Mail, Trash, Spam) are never touched. A message in Trash or Spam keeps its labels
/// (restoring it brings them back) but Gmail shows it under none of them: it's in no label
/// folder while it's there.
fn apply_gmail_labels(
    tx: &rusqlite::Transaction,
    message_id: i64,
    current: i64,
    date: i64,
    labels: &[String],
    label_folders: &std::collections::HashMap<String, i64>,
    changed: &mut std::collections::BTreeSet<i64>,
) -> Result<()> {
    let managed: std::collections::HashSet<i64> = label_folders.values().copied().collect();
    let binned: bool = tx
        .prepare_cached("SELECT 1 FROM folders WHERE id=?1 AND role IN ('trash','junk')")?
        .exists([current])?;
    let wanted: std::collections::HashSet<i64> = if binned {
        Default::default()
    } else {
        labels.iter().filter_map(|l| label_folders.get(l).copied()).filter(|&f| f != current).collect()
    };
    let existing: Vec<i64> = {
        let mut stmt = tx.prepare_cached("SELECT folder_id FROM entries WHERE message_id=?1")?;
        stmt.query_map([message_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
    };
    let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND message_id=?2")?;
    for fid in &existing {
        if *fid != current && managed.contains(fid) && !wanted.contains(fid) {
            del.execute(params![fid, message_id])?;
            changed.insert(*fid);
        }
    }
    let mut ins = tx.prepare_cached(
        "INSERT INTO entries (folder_id, message_id, uid, date) VALUES (?1,?2,NULL,?3)
         ON CONFLICT(folder_id, message_id) DO NOTHING",
    )?;
    for fid in wanted {
        if !existing.contains(&fid) {
            ins.execute(params![fid, message_id, date])?;
            changed.insert(fid);
        }
    }
    Ok(())
}

/// A conversation's row in a list, from its messages `scope` shows (`members` reads them; see
/// `Member`), seen from `folder_id`, its newest `date`; `me`: the account's address, lowercase.
/// None when the scope shows none of its messages.
fn thread_summary(
    members: &mut rusqlite::CachedStatement<'_>,
    elsewhere: Option<&mut rusqlite::CachedStatement<'_>>,
    thread_id: i64,
    date: i64,
    folder_id: i64,
    scope: ThreadScope,
    me: &str,
) -> Result<Option<ThreadSummary>> {
    let rows: Vec<Member> = members
        .query_map(params![thread_id, folder_id, scope.all_folders, scope.include_trash], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let Some(first) = rows.first() else { return Ok(None) };
    let latest = rows.last().unwrap();
    // Each person once, by address: the name they last wrote under (one address can come with
    // several, "Jane Doe" and "Jane M. Doe").
    let mut participants: Vec<String> = Vec::new();
    let mut seen_addrs = std::collections::HashSet::new();
    for r in rows.iter().rev() {
        let who = if r.2.is_empty() { r.3.clone() } else { r.2.clone() };
        if !who.is_empty() && seen_addrs.insert(r.3.to_lowercase()) && !participants.contains(&who) {
            participants.push(who);
        }
    }
    participants.truncate(4);
    // Everyone but the user, recipients too (one who hasn't written yet is in it all the same).
    let mut members: Vec<Addr> = Vec::new();
    let mut at = std::collections::HashMap::new();
    at.insert(me.to_string(), usize::MAX);
    for r in rows.iter().rev() {
        let from = Addr { name: (!r.2.is_empty()).then(|| r.2.clone()), addr: r.3.clone() };
        for a in std::iter::once(from).chain(crate::contacts::parse_list(&r.10)) {
            if a.addr.is_empty() {
                continue;
            }
            match at.get(&a.addr.to_lowercase()) {
                Some(&i) if i != usize::MAX => {
                    if members[i].name.is_none() {
                        members[i].name = a.name;
                    }
                }
                Some(_) => {}
                None => {
                    at.insert(a.addr.to_lowercase(), members.len());
                    members.push(a);
                }
            }
        }
    }
    members.truncate(8);
    let mut seen_ids = std::collections::HashSet::new();
    let count = rows.iter().filter(|r| r.7.as_ref().is_none_or(|m| seen_ids.insert(m.clone()))).count();
    // Replied/forwarded describe the newest message from someone else.
    let mine = |r: &Member| r.3.to_lowercase() == me;
    let incoming = rows.iter().rposition(|r| !mine(r));
    let answered = incoming.is_some_and(|i| rows[i].4 & flags::ANSWERED != 0 || rows[i + 1..].iter().any(mine));
    let forwarded = incoming.is_some_and(|i| crate::tags::is_forwarded(&rows[i].8));
    Ok(Some(ThreadSummary {
        id: thread_id,
        folder_id,
        subject: first.1.clone(),
        chat_name: None,
        participants,
        members,
        latest_from: Addr { name: (!latest.2.is_empty()).then(|| latest.2.clone()), addr: latest.3.clone() },
        from_addr: incoming.map(|i| rows[i].3.clone()).unwrap_or_else(|| latest.3.clone()),
        from_vouched: incoming.map_or(latest.11, |i| rows[i].11),
        to: crate::contacts::parse_list(&latest.10),
        message_count: count as u32,
        unread: rows.iter().any(|r| r.4 & flags::SEEN == 0),
        flagged: rows.iter().any(|r| r.4 & flags::FLAGGED != 0),
        has_attachments: rows.iter().any(|r| r.5),
        date,
        snippet: latest.6.clone(),
        latest_message_id: latest.0,
        tags: {
            let mut t: Vec<String> = Vec::new();
            for r in &rows {
                for k in crate::tags::visible(&r.8) {
                    if !t.contains(&k) {
                        t.push(k);
                    }
                }
            }
            t
        },
        answered,
        forwarded,
        sending: send_state(latest.9, &latest.8).0,
        send_failed: send_state(latest.9, &latest.8).1,
        send_at: send_state(latest.9, &latest.8).2,
        snoozed_until: rows.iter().filter_map(|r| crate::tags::snoozed_until(&r.8)).max(),
        elsewhere: match elsewhere {
            Some(q) => q.query_row(params![folder_id, thread_id], |r| r.get(0)).optional()?.flatten(),
            None => None,
        },
    }))
}

/// The names given to chats (`chat_names`), each with the conversation it's for (`?1`, or all):
/// the one with the message it's kept by, or with one that refers to it (that message may have
/// been deleted since), the newest last. From the few names to their messages, by the indexes.
const CHAT_NAMES: &str = "SELECT m.thread_id, n.id, n.name FROM chat_names n
                      CROSS JOIN messages m ON m.account_id = n.account_id AND m.message_id = n.message_id
                    WHERE m.thread_id IS NOT NULL AND (?1 IS NULL OR m.thread_id = ?1)
                    UNION
                    SELECT m.thread_id, n.id, n.name FROM chat_names n
                      CROSS JOIN msgrefs r ON r.account_id = n.account_id AND r.ref_msgid = n.message_id
                      CROSS JOIN messages m ON m.id = r.message_id
                    WHERE m.thread_id IS NOT NULL AND (?1 IS NULL OR m.thread_id = ?1)
                    ORDER BY 2";

/// Each named chat's name, by conversation (see `CHAT_NAMES`): of two, the one given last.
fn chat_names(db: &Connection, thread_id: Option<i64>) -> Result<std::collections::HashMap<i64, String>> {
    let mut stmt = db.prepare_cached(CHAT_NAMES)?;
    Ok(stmt.query_map([thread_id], |r| Ok((r.get(0)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?)
}

/// A message `{m}` is somewhere outside Trash and Spam.
const LIVE: &str = "EXISTS (SELECT 1 FROM entries le JOIN folders lf ON lf.id = le.folder_id
                    WHERE le.message_id = {m}.id AND coalesce(lf.role, '') NOT IN ('trash', 'junk'))";

/// The snoozed messages of account ?1, each with a folder it's in: from their index
/// (`messages_snoozed`), whose condition this one must repeat word for word.
const SNOOZED: &str = "SELECT m.id, m.keywords,
            (SELECT e.folder_id FROM entries e JOIN folders f ON f.id = e.folder_id
             WHERE e.message_id = m.id AND (e.uid IS NOT NULL OR e.remote_id IS NOT NULL)
               AND coalesce(f.role, '') NOT IN ('trash', 'junk')
             ORDER BY CASE f.role WHEN 'inbox' THEN 0 WHEN 'all' THEN 1 ELSE 2 END LIMIT 1)
     FROM messages m
     WHERE m.account_id=?1 AND m.keywords LIKE '%$snooze-%'";

/// Not a draft (`{m}` the messages alias): not one written here, not flagged \Draft (8,
/// `flags::DRAFT`), not in Drafts. A chat's order, its newest message and its mark leave drafts out: a reply being
/// written (a chat's box is saved as one, #164) isn't something said yet.
const NOT_DRAFT: &str = "({m}.flags & 8) = 0 AND {m}.draft_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM entries de JOIN folders df ON df.id = de.folder_id
                                    WHERE de.message_id = {m}.id AND df.role = 'drafts')";

/// Not a chat edit that counts (#149, `{m}` the messages alias; the rule `thread_messages`
/// applies: vouched for, of a message in the conversation from the same address): it changes
/// what was said, so a chat's order, its newest message and its mark leave it out, as they do
/// drafts. One that doesn't count is shown as the reply it is, and counts as one here too.
const NOT_EDIT: &str = "NOT (coalesce({m}.edit_of, '') <> '' AND {m}.from_vouched IS 1
                    AND EXISTS (SELECT 1 FROM messages et WHERE et.thread_id = {m}.thread_id AND et.id <> {m}.id
                                AND et.message_id = {m}.edit_of AND lower(et.from_addr) = lower({m}.from_addr)))";

/// Conversation scope filter over `messages m`; params ?2 = current folder, ?3 = all folders,
/// ?4 = include Trash/Spam. See [`ThreadScope`].
const SCOPE_FILTER: &str = "(
    EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id AND e.folder_id = ?2)
    OR (?3 AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
            WHERE e.message_id = m.id AND coalesce(f.role, '') NOT IN ('trash', 'junk')))
    OR (?4 AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
            WHERE e.message_id = m.id AND f.role IN ('trash', 'junk'))))";

thread_local! {
    /// Time this thread spent waiting for a connection to read with, and how often it took one,
    /// since [`take_read_wait`].
    static READ_WAIT: std::cell::Cell<(std::time::Duration, u32)> = const { std::cell::Cell::new((std::time::Duration::ZERO, 0)) };
}

/// How long this thread waited for a connection to read with, and how many times it took one,
/// since the last call: a slow read logs it, to tell other reads holding them from a slow query.
pub fn take_read_wait() -> (std::time::Duration, u32) {
    READ_WAIT.with(|w| w.replace((std::time::Duration::ZERO, 0)))
}

thread_local! {
    /// This thread runs a read a window waits on: see [`for_window`].
    static FOR_WINDOW: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f`, a read a window waits on: what it reads comes over the connections kept for that
/// (`Store::window`), never waiting for a read or a write made in the background.
pub fn for_window<T>(f: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            FOR_WINDOW.set(self.0);
        }
    }
    let _restore = Restore(FOR_WINDOW.replace(true));
    f()
}

/// Connections to one database, for reads only: each read takes a free one, or waits for the
/// first given back. A read must not take a second while it has one: two doing so could wait
/// for each other for good.
struct Pool {
    free: Mutex<Vec<Connection>>,
    given_back: std::sync::Condvar,
    /// The threads that have one, to catch a read taking a second.
    #[cfg(debug_assertions)]
    holders: Mutex<Vec<std::thread::ThreadId>>,
}

impl Pool {
    /// `n` connections to the database at `path`. Each keeps 8 MB of its pages at most: the
    /// system keeps the file's too, and with more a list came up no faster.
    fn open(path: &Path, n: usize) -> Result<Pool> {
        let mut free = Vec::with_capacity(n);
        for _ in 0..n {
            let conn = open(path)?;
            conn.execute_batch("PRAGMA cache_size=-8192; PRAGMA query_only=ON;")?;
            free.push(conn);
        }
        Ok(Pool { free: Mutex::new(free), given_back: std::sync::Condvar::new(), #[cfg(debug_assertions)] holders: Mutex::new(Vec::new()) })
    }

    fn take(&self) -> Pooled<'_> {
        #[cfg(debug_assertions)]
        {
            let me = std::thread::current().id();
            let mut holders = self.holders.lock().unwrap_or_else(|e| e.into_inner());
            assert!(!holders.contains(&me), "a window's read took a second connection while it has one");
            holders.push(me);
        }
        let mut free = self.free.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(conn) = free.pop() {
                return Pooled { conn: Some(conn), pool: self };
            }
            free = self.given_back.wait(free).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// A connection of a [`Pool`], given back when dropped.
struct Pooled<'a> {
    conn: Option<Connection>,
    pool: &'a Pool,
}

impl Drop for Pooled<'_> {
    fn drop(&mut self) {
        #[cfg(debug_assertions)]
        self.pool.holders.lock().unwrap_or_else(|e| e.into_inner()).retain(|t| *t != std::thread::current().id());
        if let Some(conn) = self.conn.take() {
            self.pool.free.lock().unwrap_or_else(|e| e.into_inner()).push(conn);
            self.pool.given_back.notify_one();
        }
    }
}

/// A connection to read with: the shared one, or one of those kept for the windows.
enum ReadConn<'a> {
    Shared(std::sync::MutexGuard<'a, Connection>),
    Window(Pooled<'a>),
}

impl std::ops::Deref for ReadConn<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            ReadConn::Shared(c) => c,
            ReadConn::Window(p) => p.conn.as_ref().expect("held until dropped"),
        }
    }
}

/// Writers (sync) and readers (UI) use separate connections so that WAL lets the UI read
/// while a large header batch is being written.
/// A conversation member as `list_threads` reads it: id, subject, from name, from address,
/// flags, has attachments, snippet, Message-ID, keywords, send state (`SEND_STATE`), To,
/// From domain vouched for.
type Member = (i64, String, String, String, i64, bool, Option<String>, Option<String>, String, Option<i64>, String, bool);

/// A message to queue for sending (see `Store::enqueue_outgoing`).
pub struct NewOutgoing {
    pub account_id: i64,
    pub raw: Vec<u8>,
    pub envelope_from: String,
    pub recipients: Vec<String>,
    pub not_before_ms: i64,
    pub replied: Option<i64>,
    pub forwarded: Option<i64>,
    pub draft: Option<String>,
    /// Sent later: `not_before_ms` is a time the user chose, not the undo window's end. Put in
    /// the server's Drafts from this time on (ms).
    pub scheduled: Option<i64>,
}

/// A message to be sent later (#26) that this computer has to do something about on the server
/// (see `sync::later`).
#[derive(Debug, Clone, PartialEq)]
pub struct WaitingSend {
    pub id: i64,
    /// 1 waiting, 3 being taken off the server, 4 thrown away (`outgoing.scheduled`).
    pub state: i64,
    /// 0 only here, 1 it may be on the server, 2 it is (`outgoing.server`).
    pub server: i64,
    pub server_id: Option<String>,
    pub not_before: i64,
    pub upload_at: Option<i64>,
    pub claim: Option<String>,
    /// Shown by its copy here still (the server's hasn't taken over).
    pub local: bool,
}

/// Where a message to be sent later waits (`Store::waiting`).
#[derive(Debug, Clone, PartialEq)]
pub enum Waiting {
    /// Only on this computer: its queue entry.
    Here(i64),
    /// In the server's Drafts (or on its way there), under this Message-ID; with its queue entry,
    /// if it was written here.
    Server(String, Option<i64>),
}

/// A queued message claimed for sending.
#[derive(Debug)]
pub struct OutgoingRow {
    pub id: i64,
    pub raw: Vec<u8>,
    pub envelope_from: String,
    pub recipients: Vec<String>,
    pub attempts: i64,
    pub replied: Option<i64>,
    pub forwarded: Option<i64>,
    /// Sent later (#26): nobody may be there to see it fail, so it's tried for longer; and never
    /// again once it may have gone.
    pub scheduled: bool,
    /// It may have gone out already: only looked for in Sent, not sent.
    pub unsure: bool,
    /// The folders its copy left and went to, its time having come just now.
    pub moved: Vec<i64>,
}

/// The starred contacts among those kept only here (`Store::set_card_group`).
const LOCAL_STARRED: &str = "local/starred";

/// Save a card (new when its id is 0) on `db`; returns its id.
fn write_card(db: &Connection, card: crate::addressbook::Card) -> Result<i64> {
    let mut c = card.cleaned();
    if c.title().is_empty() {
        anyhow::bail!("Give the contact a name, a company or an address.");
    }
    if c.first.is_empty() && c.last.is_empty() {
        (c.first, c.last) = crate::addressbook::split_name(&c.name);
    }
    let labels = |values: &[String], labels: &[String]| {
        serde_json::to_string(&values.iter().zip(labels).filter(|(_, l)| !l.is_empty()).collect::<Vec<_>>())
    };
    let (email_labels, phone_labels) = (labels(&c.emails, &c.email_labels)?, labels(&c.phones, &c.phone_labels)?);
    let (emails, phones) = (serde_json::to_string(&c.emails)?, serde_json::to_string(&c.phones)?);
    if c.id == 0 {
        db.execute(
            "INSERT INTO address_book (name, first, last, emails, email_labels, phones, phone_labels, company, notes)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![c.name, c.first, c.last, emails, email_labels, phones, phone_labels, c.company, c.notes],
        )?;
        return Ok(db.last_insert_rowid());
    }
    let n = db.execute(
        "UPDATE address_book SET name=?2, first=?3, last=?4, emails=?5, email_labels=?6, phones=?7, phone_labels=?8, company=?9, notes=?10,
                updated=unixepoch()
         WHERE id=?1",
        params![c.id, c.name, c.first, c.last, emails, email_labels, phones, phone_labels, c.company, c.notes],
    )?;
    if n == 0 {
        anyhow::bail!("That contact no longer exists.");
    }
    Ok(c.id)
}

/// The mail here from a sender, or from a domain (`Store::mail_from`).
#[derive(Debug, Clone, Default)]
pub struct SenderMail {
    pub messages: i64,
    /// The newest one's date, and the name it gives.
    pub latest: i64,
    pub name: String,
}

pub struct Store {
    db: Mutex<Connection>,
    /// The reads of sync and the rest that no window waits on.
    read: Mutex<Connection>,
    bodies: Mutex<Connection>,
    bodies_read: Mutex<Connection>,
    /// The reads a window waits on ([`for_window`]): on connections of their own, so a sync
    /// step, the indexing or the address suggestions reading for a second don't hold them up.
    window: Pool,
    window_bodies: Pool,
    dir: std::path::PathBuf,
    /// Bumped by every local change (an action applied or undone). A sync step that read the
    /// server before the change must not write its results over it: see [`SyncSuperseded`].
    local_epoch: AtomicU64,
    /// Folders this app renamed or moved lately, until the server lists them by their new names
    /// (see [`Self::behind_renames`]).
    renamed: Mutex<Vec<Renamed>>,
}

/// A folder renamed here: `from` became `to` (raw names, `sep` the server's separator), `at`.
struct Renamed {
    account_id: i64,
    from: String,
    to: String,
    sep: String,
    at: std::time::Instant,
}

/// How long after a rename a listing by the old name is taken as the server not caught up yet:
/// Gmail lists a renamed label by its old name for a moment, on another connection too.
const RENAME_LAG: std::time::Duration = std::time::Duration::from_secs(120);

/// `raw`'s path from its raw name: decoded, split at `sep`.
fn path_of(raw: &str, sep: &str) -> Vec<String> {
    let decoded = crate::imap::decode_mutf7(raw);
    if sep.is_empty() { vec![decoded] } else { decoded.split(sep).map(str::to_string).collect() }
}

/// `raw` is `from` or a folder under it: its name with `to` in place of `from`.
fn renamed_under(raw: &str, from: &str, to: &str, sep: &str) -> Option<String> {
    let under = !sep.is_empty() && raw.strip_prefix(from).is_some_and(|rest| rest.starts_with(sep));
    (raw == from || under).then(|| format!("{to}{}", &raw[from.len()..]))
}

/// A sync step's server data predates a local change (the user acted while it ran), so writing
/// it would undo that change on screen until the next sync. Nothing was written; the folder is
/// synced again once the action has reached the server.
#[derive(Debug)]
pub struct SyncSuperseded;

impl std::fmt::Display for SyncSuperseded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("local change during sync step")
    }
}

impl std::error::Error for SyncSuperseded {}

fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
         PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536; PRAGMA journal_size_limit=67108864;",
    )?;
    // Sort keys for lists ordered by sender / recipient (see `crate::sort`).
    crate::sort::register(&conn)?;
    Ok(conn)
}

/// Free space on the disk holding `dir`, if it can be told.
#[cfg(unix)]
fn free_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: a NUL-terminated path and a struct of the right type to fill.
    if unsafe { libc::statvfs(path.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}
#[cfg(not(unix))]
fn free_space(_dir: &Path) -> Option<u64> {
    None
}

/// The mail database was last opened by a newer version of the app (its schema is ahead of this
/// build's), or by a build with a schema change this one doesn't have (`step`): refused,
/// untouched. The app tells the user to update.
#[derive(Debug)]
pub struct NewerDatabase {
    pub dir: std::path::PathBuf,
    pub version: i64,
    pub supported: i64,
    /// A step the database has had that this build doesn't know.
    pub step: Option<String>,
}

impl std::fmt::Display for NewerDatabase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.step {
            Some(step) => write!(
                f,
                "The mail database in {} has a schema change this version doesn't know (\"{step}\"): \
                 it was opened by a newer version of the app, or by a build with changes this one doesn't have.",
                self.dir.display()
            ),
            None => write!(
                f,
                "The mail database in {} is from a newer version of the app (schema {}; this version knows up to {}).",
                self.dir.display(),
                self.version,
                self.supported
            ),
        }
    }
}

impl std::error::Error for NewerDatabase {}

impl Store {
    /// The data folder it's in.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn open(dir: &Path) -> Result<Store> {
        std::fs::create_dir_all(dir)?;
        // Mail, the log and the rest are the user's alone: the folder opens to no one else on a
        // shared computer, whatever the home folder allows (Windows: a profile's own folders
        // already are).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .with_context(|| format!("making {} private", dir.display()))?;
        }
        let mut db = open(&dir.join("mail.db"))?;
        let fresh = !db.prepare("SELECT 1 FROM sqlite_master")?.exists([])?;
        let mut version: i64 = if fresh { SCHEMA_VERSION } else { db.query_row("PRAGMA user_version", [], |r| r.get(0))? };
        let mut had: Vec<String> = if table_exists(&db, "migrations")? {
            db.prepare("SELECT name FROM migrations")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        } else {
            Vec::new()
        };
        let unknown: Vec<&String> =
            had.iter().filter(|n| !MIGRATIONS.iter().any(|(m, _)| m == n) && !FOLDED_STEPS.contains(&n.as_str())).collect();
        if !unknown.is_empty() {
            let safe = safe_steps(&db)?;
            if let Some(&step) = unknown.iter().find(|n| !safe.contains(n)) {
                return Err(NewerDatabase { dir: dir.to_path_buf(), version, supported: SCHEMA_VERSION, step: Some(step.clone()) }.into());
            }
            tracing::info!(steps = ?unknown, "the mail database has changes from a newer build, all safe to leave alone");
        }
        // (With unknown steps its version is higher for them.)
        let newest = if unknown.is_empty() { SCHEMA_VERSION } else { version.max(SCHEMA_VERSION) };
        if version > newest {
            return Err(NewerDatabase { dir: dir.to_path_buf(), version, supported: SCHEMA_VERSION, step: None }.into());
        }
        if version < BASE_VERSION {
            tracing::warn!(version, "mail database older than the base schema; starting over");
            drop(db);
            for f in ["mail.db", "mail.db-wal", "mail.db-shm", "bodies.db", "bodies.db-wal", "bodies.db-shm"] {
                let p = dir.join(f);
                if p.exists() {
                    std::fs::remove_file(&p).with_context(|| format!("removing {}", p.display()))?;
                }
            }
            db = open(&dir.join("mail.db"))?;
            version = SCHEMA_VERSION;
            had.clear();
        }
        if had.is_empty() {
            // New, or from before the steps had names: it has had the first steps, as many as
            // its version says (all of them, new).
            let tx = db.transaction()?;
            tx.execute_batch(MIGRATIONS_TABLE)?;
            for (name, _) in &MIGRATIONS[..(version - BASE_VERSION) as usize] {
                tx.execute("INSERT INTO migrations (name, applied) VALUES (?1, unixepoch())", [name])?;
                had.push(name.to_string());
            }
            tx.commit()?;
        }
        for (name, step) in MIGRATIONS {
            if had.iter().any(|n| n == name) {
                continue;
            }
            let tx = db.transaction()?;
            step(&tx)?;
            tx.execute("INSERT INTO migrations (name, applied) VALUES (?1, unixepoch())", [name])?;
            had.push(name.to_string());
            let version = version.max(BASE_VERSION + MIGRATIONS.iter().filter(|(m, _)| had.iter().any(|n| n == m)).count() as i64);
            tx.execute_batch(&format!("PRAGMA user_version={version};"))?;
            tx.commit()?;
            tracing::info!(step = name, "mail database upgraded");
        }
        mark_safe_steps(&db, SAFE_STEPS)?;
        db.execute_batch(SCHEMA)?;
        db.execute_batch(&format!("PRAGMA user_version={newest};"))?;
        let bodies = open(&dir.join("bodies.db"))?;
        bodies.execute_batch(BODY_SCHEMA)?;
        bodies.execute_batch(ATTACHMENT_SCHEMA)?;
        bodies.execute(
            "DELETE FROM stash WHERE created < unixepoch() - ?1",
            [STASH_TTL_SECS],
        )?;
        let have_tags: bool = db.prepare("SELECT 1 FROM tags LIMIT 1")?.exists([])?;
        if !have_tags {
            for (i, (k, n, c)) in crate::tags::DEFAULTS.iter().enumerate() {
                db.execute("INSERT INTO tags (keyword, name, color, position) VALUES (?1,?2,?3,?4)", params![k, n, c, i as i64])?;
            }
        }
        let store = Store {
            db: Mutex::new(db),
            read: Mutex::new(open(&dir.join("mail.db"))?),
            bodies: Mutex::new(bodies),
            bodies_read: Mutex::new(open(&dir.join("bodies.db"))?),
            window: Pool::open(&dir.join("mail.db"), 2)?,
            window_bodies: Pool::open(&dir.join("bodies.db"), 1)?,
            dir: dir.to_path_buf(),
            local_epoch: AtomicU64::new(0),
            renamed: Mutex::new(Vec::new()),
        };
        store.mark_stored_attachments()?;
        store.strip_unwanted_attachments()?;
        store.drop_matched_local_copies(None)?;
        store.drop_resolved_stand_ins(None)?;
        Ok(store)
    }

    /// Per account: messages, their size on the server, and the space their bodies and
    /// separately fetched attachments take here. Reads every stored body's length, which takes
    /// seconds on a cold disk, so on connections of its own (the app's reads aren't held up).
    pub fn account_storage(&self) -> Result<Vec<AccountStorage>> {
        let db = Connection::open_with_flags(self.dir.join("mail.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.execute("ATTACH DATABASE ?1 AS b", [self.dir.join("bodies.db").to_string_lossy()])?;
        let mut stmt = db.prepare(
            "SELECT m.account_id, count(*), coalesce(sum(m.size), 0),
                    coalesce(sum(length(x.raw)), 0)
                      + coalesce((SELECT sum(length(c.data)) FROM b.attachment_cache c
                                  JOIN messages n ON n.id = c.message_id WHERE n.account_id = m.account_id), 0)
             FROM messages m LEFT JOIN b.bodies x ON x.message_id = m.id
             GROUP BY m.account_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AccountStorage {
                account_id: r.get(0)?,
                messages: r.get::<_, i64>(1)? as u64,
                server_bytes: r.get::<_, i64>(2)? as u64,
                local_bytes: r.get::<_, i64>(3)? as u64,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The writer, for a sync step that started at local epoch `epoch` (None: unconditional).
    /// Checked under the writer lock, which local changes also hold, so no change slips between.
    fn db_for_sync(&self, epoch: Option<u64>) -> Result<std::sync::MutexGuard<'_, Connection>> {
        let db = self.db();
        if epoch.is_some_and(|e| e != self.local_epoch()) {
            return Err(SyncSuperseded.into());
        }
        Ok(db)
    }

    /// See [`SyncSuperseded`]; sync steps capture this when they start.
    pub fn local_epoch(&self) -> u64 {
        self.local_epoch.load(Ordering::SeqCst)
    }

    /// The connection to read mail.db with: the windows' own for a read one waits on.
    fn rdb(&self) -> ReadConn<'_> {
        Self::read_conn(&self.window, &self.read)
    }

    /// [`Self::rdb`], for the stored messages (bodies.db).
    fn read_bodies(&self) -> ReadConn<'_> {
        Self::read_conn(&self.window_bodies, &self.bodies_read)
    }

    /// Holds every connection but the windows' own, as background work does, until dropped.
    #[cfg(test)]
    pub(crate) fn hold_background(&self) -> [std::sync::MutexGuard<'_, Connection>; 4] {
        [&self.db, &self.read, &self.bodies, &self.bodies_read].map(|c| c.lock().unwrap())
    }

    /// For a read that otherwise goes over the writer's connection: a window's doesn't wait for
    /// what's being written.
    fn db_or_window(&self) -> ReadConn<'_> {
        Self::read_conn(&self.window, &self.db)
    }

    fn read_conn<'a>(window: &'a Pool, shared: &'a Mutex<Connection>) -> ReadConn<'a> {
        let started = std::time::Instant::now();
        let conn = if FOR_WINDOW.get() {
            ReadConn::Window(window.take())
        } else {
            ReadConn::Shared(shared.lock().unwrap_or_else(|e| e.into_inner()))
        };
        READ_WAIT.with(|w| {
            let (wait, n) = w.get();
            w.set((wait + started.elapsed(), n + 1));
        });
        conn
    }

    // ---- accounts -------------------------------------------------------------------------

    pub fn insert_account(
        &self,
        email: &str,
        display_name: &str,
        provider: Provider,
        host: &str,
        port: u16,
    ) -> Result<Account> {
        let db = self.db();
        db.execute(
            "INSERT INTO accounts (email, display_name, provider, imap_host, imap_port)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(email) DO UPDATE SET display_name=excluded.display_name,
                provider=excluded.provider, imap_host=excluded.imap_host, imap_port=excluded.imap_port",
            params![email, display_name, provider.as_str(), host, port],
        )?;
        let id: i64 = db.query_row("SELECT id FROM accounts WHERE email=?1", [email], |r| r.get(0))?;
        let (smtp_host, smtp_port, auth, keywords, mark_letter, mark_color, graph, nickname, shared_of, shared_via, mail_graph, muted) = db.query_row(
            "SELECT smtp_host, smtp_port, auth, CASE keywords WHEN 2 THEN 0 ELSE keywords END, mark_letter, mark_color, coalesce(graph, 0), nickname, shared_of,
                    (SELECT p.email FROM accounts p WHERE p.id = accounts.shared_of), mail_graph, notify_muted
             FROM accounts WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, AuthKind::parse(&r.get::<_, String>(2)?), r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?)),
        )?;
        Ok(Account {
            id,
            email: email.into(),
            display_name: display_name.into(),
            provider,
            imap_host: host.into(),
            imap_port: port,
            smtp_host,
            smtp_port,
            auth,
            keywords,
            graph,
            mail_graph,
            mark_letter,
            mark_color,
            nickname,
            shared_of,
            shared_via,
            muted,
        })
    }

    /// Record whether the account's server keeps custom keywords (from its PERMANENTFLAGS);
    /// true if that changed. One found to drop them (`set_keywords_not_kept`) stays so while it
    /// says it keeps them.
    pub fn set_keywords_supported(&self, account_id: i64, yes: bool) -> Result<bool> {
        Ok(self.db().execute(
            "UPDATE accounts SET keywords=?2 WHERE id=?1 AND keywords IS NOT ?2 AND NOT (coalesce(keywords, 0) = 2 AND ?2)",
            params![account_id, yes],
        )? > 0)
    }

    /// The account's server took a keyword without keeping it: no tags or snooze for it, though
    /// its PERMANENTFLAGS say otherwise. True if that's news.
    pub fn set_keywords_not_kept(&self, account_id: i64) -> Result<bool> {
        Ok(self.db().execute("UPDATE accounts SET keywords=2 WHERE id=?1 AND keywords IS NOT 2", [account_id])? > 0)
    }

    pub fn accounts(&self) -> Result<Vec<Account>> {
        let db = self.db_or_window();
        let mut stmt = db.prepare(
            "SELECT id, email, display_name, provider, imap_host, imap_port, smtp_host, smtp_port, auth,
                    CASE keywords WHEN 2 THEN 0 ELSE keywords END, mark_letter, mark_color, coalesce(graph, 0), nickname, shared_of,
                    (SELECT p.email FROM accounts p WHERE p.id = accounts.shared_of), mail_graph, notify_muted
             FROM accounts ORDER BY position IS NULL, position, id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Account {
                id: r.get(0)?,
                email: r.get(1)?,
                display_name: r.get(2)?,
                provider: Provider::parse(&r.get::<_, String>(3)?),
                imap_host: r.get(4)?,
                imap_port: r.get(5)?,
                smtp_host: r.get(6)?,
                smtp_port: r.get(7)?,
                auth: AuthKind::parse(&r.get::<_, String>(8)?),
                keywords: r.get(9)?,
                mark_letter: r.get(10)?,
                mark_color: r.get(11)?,
                graph: r.get(12)?,
                nickname: r.get(13)?,
                shared_of: r.get(14)?,
                shared_via: r.get(15)?,
                mail_graph: r.get(16)?,
                muted: r.get(17)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Give back the space of data deleted in bulk (an account removed): both databases rebuilt
    /// (VACUUM), with their temporary copies on disk. Slow on a large mailbox.
    /// Both databases' size on disk and what compacting them would give back ([`DiskUsage`]).
    /// Quick: a few pragmas on the read connections and the files' sizes.
    pub fn disk_usage(&self) -> Result<DiskUsage> {
        let mut u = DiskUsage { available_bytes: free_space(&self.dir), ..Default::default() };
        let len = |f: &str| std::fs::metadata(self.dir.join(f)).map(|m| m.len()).unwrap_or(0);
        for (name, conn) in [("mail.db", &self.read), ("bodies.db", &self.bodies_read)] {
            let (page, free) = {
                let c = conn.lock().unwrap_or_else(|e| e.into_inner());
                let page: i64 = c.query_row("PRAGMA page_size", [], |r| r.get(0))?;
                let free: i64 = c.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
                (page.max(0) as u64, free.max(0) as u64)
            };
            let (file, wal) = (len(name), len(&format!("{name}-wal")));
            u.bytes += file + wal;
            u.reclaimable_bytes += (free * page).min(file) + wal;
            u.needed_bytes = u.needed_bytes.max(2 * file.saturating_sub(free * page));
        }
        Ok(u)
    }

    /// VACUUM both databases (bodies.db first: the larger), giving back their free pages. Every
    /// write waits until it's done, minutes for a large mailbox, so only when the user asks.
    pub fn compact(&self) -> Result<()> {
        let sql = "PRAGMA temp_store=FILE; VACUUM; PRAGMA temp_store=MEMORY; PRAGMA wal_checkpoint(TRUNCATE);";
        self.bodies.lock().unwrap_or_else(|e| e.into_inner()).execute_batch(sql)?;
        self.db().execute_batch(sql)?;
        Ok(())
    }

    pub fn delete_account(&self, account_id: i64) -> Result<()> {
        let db = self.db();
        let ids: Vec<i64> = {
            let mut stmt = db.prepare("SELECT id FROM messages WHERE account_id=?1")?;
            stmt.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        // (A folder's id may be another's later: what's noted by it goes too.)
        db.execute("DELETE FROM settings WHERE key IN (SELECT 'unlisted_uids.' || id FROM folders WHERE account_id=?1)", [account_id])?;
        db.execute("DELETE FROM accounts WHERE id=?1", [account_id])?;
        drop(db);
        let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
        let tx = bodies.unchecked_transaction()?;
        tx.execute("DELETE FROM stash WHERE account_id=?1", [account_id])?;
        for id in ids {
            tx.execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
            tx.execute("DELETE FROM attachment_cache WHERE message_id=?1", [id])?;
        }
        tx.commit()?;
        Ok(())
    }

    // ---- folders --------------------------------------------------------------------------

    /// Replace the folder list with the result of LIST, keeping sync state of existing folders.
    pub fn sync_folder_list(&self, account_id: i64, listed: &[ListedFolder]) -> Result<()> {
        self.sync_folder_list_from(account_id, listed, false)
    }

    /// [`Self::sync_folder_list`] for a service that says whether its listing is complete
    /// (`MailService::lists_every_folder`). Every IMAP server lists INBOX, and a service's
    /// complete listing has a folder in the Inbox's role (Graph's folders are named by their
    /// ids): a listing without it is a server glitch, not a mass deletion, so what's listed is
    /// updated but nothing is removed.
    pub fn sync_folder_list_from(&self, account_id: i64, listed: &[ListedFolder], complete: bool) -> Result<()> {
        // (The one that keeps the settings in step is no folder of mail.)
        let mut listed = self.behind_renames(account_id, listed);
        listed.retain(|f| {
            // (At the top, or in the Inbox where the server has folders only there.)
            let (last, under) = (f.path.last(), &f.path[..f.path.len().saturating_sub(1)]);
            f.role.is_some() || last.is_none_or(|n| n != crate::settings_sync::FOLDER) || !matches!(under, [] | [_]) || under.iter().any(|p| !p.eq_ignore_ascii_case("INBOX"))
        });
        let listed = &listed[..];
        let trustworthy = if complete {
            listed.iter().any(|f| f.role == Some(crate::model::FolderRole::Inbox))
        } else {
            listed.iter().any(|f| f.raw_name.eq_ignore_ascii_case("INBOX"))
        };
        let switching = trustworthy && self.choice(&switching_key(account_id), false)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        if switching {
            take_folders_over(&tx, account_id, listed)?;
            tx.execute("DELETE FROM settings WHERE key=?1", [switching_key(account_id)])?;
        }
        if trustworthy {
            tx.execute("UPDATE folders SET present=0 WHERE account_id=?1", [account_id])?;
        } else {
            tracing::warn!(account_id, n = listed.len(), "folder list without INBOX; not removing any folders");
        }
        {
            let mut stmt = tx.prepare(
                "INSERT INTO folders (account_id, raw_name, path, role, selectable, present)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1)
                 ON CONFLICT(account_id, raw_name) DO UPDATE SET path=excluded.path,
                    role=excluded.role, selectable=excluded.selectable, present=1",
            )?;
            for f in listed {
                stmt.execute(params![
                    account_id,
                    f.raw_name,
                    serde_json::to_string(&f.path)?,
                    f.role.map(|r| r.as_str()),
                    f.selectable,
                ])?;
            }
        }
        // Folders deleted on the server (by another client): their entries go with them
        // (ON DELETE CASCADE); messages that were only there are then dropped below.
        let candidates: Vec<i64> = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT e.message_id FROM entries e JOIN folders f ON f.id = e.folder_id
                 WHERE f.account_id=?1 AND f.present=0",
            )?;
            stmt.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        let gone: Vec<String> = {
            let mut stmt = tx.prepare("SELECT raw_name FROM folders WHERE account_id=?1 AND present=0")?;
            stmt.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        tx.execute("DELETE FROM settings WHERE key IN (SELECT 'unlisted_uids.' || id FROM folders WHERE account_id=?1 AND present=0)", [account_id])?;
        tx.execute("DELETE FROM folders WHERE account_id=?1 AND present=0", [account_id])?;
        tx.commit()?;
        drop(db);
        if !gone.is_empty() {
            let dropped = self.drop_orphans(&candidates)?;
            tracing::info!(?gone, messages_dropped = dropped, "folders removed on the server");
        }
        Ok(())
    }

    pub fn folders(&self, account_id: i64) -> Result<Vec<Folder>> {
        let db = self.rdb();
        // (CROSS JOIN: from the queue, nearly always empty, not from every message.)
        let unsent: std::collections::HashMap<i64, (u32, u32)> = db
            .prepare_cached(
                "SELECT e.folder_id, sum(o.failed IS NOT NULL), sum(o.failed IS NULL) FROM outgoing o
                 CROSS JOIN messages m ON m.account_id=o.account_id AND m.local_copy=1 AND m.pending_send=o.id
                 CROSS JOIN entries e ON e.message_id=m.id
                 WHERE o.account_id=?1 AND (o.failed IS NOT NULL OR o.scheduled=1) GROUP BY e.folder_id",
            )?
            .query_map([account_id], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
            .collect::<rusqlite::Result<_>>()?;
        // Those waiting in the server's Drafts.
        let waiting: std::collections::HashMap<i64, u32> = db
            .prepare_cached(
                "SELECT e.folder_id, count(*) FROM folders f CROSS JOIN entries e ON e.folder_id=f.id CROSS JOIN messages m ON m.id=e.message_id
                 WHERE f.account_id=?1 AND f.role='drafts' AND m.local_copy=0 AND m.keywords LIKE '%$send-%' GROUP BY e.folder_id",
            )?
            .query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut stmt = db.prepare(
            "SELECT f.id, f.account_id, f.raw_name, f.path, f.role, f.selectable, f.total, f.unread,
                    (SELECT count(*) FROM entries e WHERE e.folder_id = f.id)
             FROM folders f WHERE f.account_id=?1 ORDER BY f.raw_name",
        )?;
        let rows = stmt.query_map([account_id], |r| {
            let path: Vec<String> = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default();
            let role = r.get::<_, Option<String>>(4)?.and_then(|s| FolderRole::parse(&s));
            let display_name = match role {
                Some(role) => role.friendly_name().to_string(),
                None => path.last().cloned().unwrap_or_default(),
            };
            Ok(Folder {
                id: r.get(0)?,
                account_id: r.get(1)?,
                raw_name: r.get(2)?,
                path,
                display_name,
                role,
                selectable: r.get(5)?,
                total: r.get(6)?,
                unread: r.get(7)?,
                synced_count: r.get(8)?,
                unsent: unsent.get(&r.get(0)?).map_or(0, |n| n.0),
                scheduled: unsent.get(&r.get(0)?).map_or(0, |n| n.1) + waiting.get(&r.get(0)?).copied().unwrap_or(0),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// A listing taken just after a rename of ours, by a server that still lists the folder by
    /// its old name and not the new one (Gmail, for a moment): read with the new names, or the
    /// folder would be dropped and made again, its mail downloaded again. Once the server lists
    /// the new name (or `RENAME_LAG` has passed) the rename is forgotten, so a later listing by
    /// the old name is another client's rename back.
    fn behind_renames(&self, account_id: i64, listed: &[ListedFolder]) -> Vec<ListedFolder> {
        let mut listed = listed.to_vec();
        let mut renamed = self.renamed.lock().unwrap();
        renamed.retain(|r| {
            if r.account_id != account_id {
                return r.at.elapsed() < RENAME_LAG;
            }
            if r.at.elapsed() >= RENAME_LAG || listed.iter().any(|f| f.raw_name == r.to) {
                return false;
            }
            if listed.iter().any(|f| f.raw_name == r.from) {
                tracing::info!(from = r.from, to = r.to, "the server still lists a renamed folder by its old name");
                for f in &mut listed {
                    if let Some(raw) = renamed_under(&f.raw_name, &r.from, &r.to, &r.sep) {
                        f.path = path_of(&raw, &r.sep);
                        f.raw_name = raw;
                    }
                }
            }
            true
        });
        listed
    }

    /// A folder renamed on the server from `from` to `to` (raw names; `sep` the server's
    /// separator), its subfolders with it: their rows take the new names and paths, keeping their
    /// ids, messages and sync state.
    pub fn rename_folder_rows(&self, account_id: i64, from: &str, to: &str, sep: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let rows: Vec<(i64, String)> = {
            let mut stmt = tx.prepare("SELECT id, raw_name FROM folders WHERE account_id=?1")?;
            stmt.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?
        };
        for (id, raw) in rows {
            let Some(new_raw) = renamed_under(&raw, from, to, sep) else { continue };
            let path = path_of(&new_raw, sep);
            tx.execute("UPDATE folders SET raw_name=?2, path=?3 WHERE id=?1", params![id, new_raw, serde_json::to_string(&path)?])?;
        }
        tx.commit()?;
        let mut renamed = self.renamed.lock().unwrap();
        renamed.retain(|r| r.account_id != account_id || r.to != from);
        renamed.push(Renamed { account_id, from: from.into(), to: to.into(), sep: sep.into(), at: std::time::Instant::now() });
        Ok(())
    }

    pub fn folder(&self, folder_id: i64) -> Result<Option<(i64, String)>> {
        Ok(self
            .db_or_window()
            .query_row("SELECT account_id, raw_name FROM folders WHERE id=?1", [folder_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?)
    }

    /// A message's Message-ID header as stored (to find it again if its row goes).
    pub fn message_id_header(&self, id: i64) -> Result<Option<String>> {
        Ok(self
            .rdb()
            .query_row("SELECT message_id FROM messages WHERE id=?1", [id], |r| r.get::<_, Option<String>>(0))
            .optional()?
            .flatten()
            .filter(|m| !m.is_empty()))
    }

    /// Where message `id`, last seen in `folder_id`, is now: that folder if it's still there;
    /// else another folder of its account (the Inbox first, the all-mail and flagged views
    /// last); and if the message itself is gone (moved by another app, and its row made anew
    /// in the folder it went to), the message with the same Message-ID header. None: nowhere.
    pub fn whereabouts(&self, folder_id: i64, id: i64, header: Option<&str>) -> Result<Option<(i64, i64)>> {
        let db = self.rdb();
        let mut pick = db.prepare_cached(
            "SELECT e.folder_id, e.message_id FROM entries e JOIN folders f ON f.id = e.folder_id
             WHERE e.message_id = ?2
             ORDER BY e.folder_id = ?1 DESC,
                      CASE f.role WHEN 'inbox' THEN 0 WHEN 'all' THEN 2 WHEN 'flagged' THEN 3 WHEN 'important' THEN 3 ELSE 1 END,
                      f.id
             LIMIT 1",
        )?;
        if let Some(found) = pick.query_row(params![folder_id, id], |r| Ok((r.get(0)?, r.get(1)?))).optional()? {
            return Ok(Some(found));
        }
        let Some(header) = header else { return Ok(None) };
        let mut same = db.prepare_cached(
            "SELECT m.id FROM messages m JOIN folders f ON f.account_id = m.account_id
             WHERE f.id = ?1 AND m.message_id = ?2 ORDER BY m.id DESC",
        )?;
        let ids: Vec<i64> = same.query_map(params![folder_id, header], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        for other in ids {
            if let Some(found) = pick.query_row(params![folder_id, other], |r| Ok((r.get(0)?, r.get(1)?))).optional()? {
                return Ok(Some(found));
            }
        }
        Ok(None)
    }

    pub fn set_folder_counts(&self, folder_id: i64, total: u32, unread: u32) -> Result<()> {
        self.db().execute(
            // (Messages to be sent later that are only here, for days maybe: counted beside the server's.)
            "UPDATE folders SET unread=?3, total=?2 + (
                 SELECT count(*) FROM outgoing o
                 CROSS JOIN messages m ON m.account_id=o.account_id AND m.local_copy=1 AND m.pending_send=o.id
                 CROSS JOIN entries e ON e.message_id=m.id AND e.folder_id=?1
                 WHERE o.scheduled=1 AND o.server IN (0, 3))
             WHERE id=?1",
            params![folder_id, total, unread],
        )?;
        Ok(())
    }

    pub fn folder_sync_state(&self, folder_id: i64) -> Result<FolderSyncState> {
        Ok(self.db().query_row(
            "SELECT uidvalidity, highest_modseq, top_uid, low_uid, complete FROM folders WHERE id=?1",
            [folder_id],
            |r| {
                Ok(FolderSyncState {
                    uidvalidity: r.get(0)?,
                    highest_modseq: r.get::<_, i64>(1)? as u64,
                    top_uid: r.get(2)?,
                    low_uid: r.get(3)?,
                    complete: r.get(4)?,
                })
            },
        )?)
    }

    /// `top_uid` only ever grows here: the IDLE fast path may have advanced it concurrently.
    pub fn set_folder_sync_state(&self, folder_id: i64, s: &FolderSyncState) -> Result<()> {
        self.db().execute(
            "UPDATE folders SET uidvalidity=?2, highest_modseq=?3,
                top_uid=CASE WHEN uidvalidity=?2 THEN max(top_uid, ?4) ELSE ?4 END,
                low_uid=?5, complete=?6
             WHERE id=?1",
            params![folder_id, s.uidvalidity, s.highest_modseq as i64, s.top_uid, s.low_uid, s.complete],
        )?;
        Ok(())
    }

    /// Where a folder synced through a service picks up again (Microsoft Graph's delta link,
    /// or its next page while a listing is under way); None: from the start.
    pub fn delta_link(&self, folder_id: i64) -> Result<Option<String>> {
        Ok(self.rdb().query_row("SELECT delta_link FROM folders WHERE id=?1", [folder_id], |r| r.get(0))?)
    }

    pub fn set_delta_link(&self, folder_id: i64, link: Option<&str>) -> Result<()> {
        self.db().execute("UPDATE folders SET delta_link=?2 WHERE id=?1", params![folder_id, link])?;
        Ok(())
    }

    /// A first listing's place, so one broken off goes on from there: `brought` by the page just
    /// stored, and the `next` one. `from`: the page's own link as kept (None: the first). False,
    /// and nothing kept, if the folder was reset meanwhile: what the listing brought is gone.
    pub fn save_listing(&self, folder_id: i64, from: Option<&str>, brought: &[&str], next: &str) -> Result<bool> {
        let mut db = self.db();
        let tx = db.transaction()?;
        if tx.execute("UPDATE folders SET delta_link=?3 WHERE id=?1 AND delta_link IS ?2", params![folder_id, from, next])? == 0 {
            return Ok(false);
        }
        {
            let mut add = tx.prepare("INSERT OR IGNORE INTO listed (folder_id, remote_id) VALUES (?1, ?2)")?;
            for id in brought {
                add.execute(params![folder_id, id])?;
            }
        }
        tx.commit()?;
        Ok(true)
    }

    /// The remote ids a broken-off first listing had brought (`save_listing`).
    pub fn listed(&self, folder_id: i64) -> Result<Vec<String>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT remote_id FROM listed WHERE folder_id=?1")?;
        let rows = stmt.query_map([folder_id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Forget a first listing's place: the next one starts from the first page.
    pub fn forget_listing(&self, folder_id: i64) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("UPDATE folders SET delta_link=NULL WHERE id=?1", [folder_id])?;
        tx.execute("DELETE FROM listed WHERE folder_id=?1", [folder_id])?;
        tx.commit()?;
        Ok(())
    }

    /// A first listing is done: its `link` to the changes since, and its place forgotten.
    pub fn finish_listing(&self, folder_id: i64, link: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("UPDATE folders SET delta_link=?2, complete=1 WHERE id=?1", params![folder_id, link])?;
        tx.execute("DELETE FROM listed WHERE folder_id=?1", [folder_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn bump_top_uid(&self, folder_id: i64, uid: u32) -> Result<()> {
        self.db().execute("UPDATE folders SET top_uid=max(top_uid, ?2) WHERE id=?1", params![folder_id, uid])?;
        Ok(())
    }

    /// UIDVALIDITY changed: every UID we know for this folder is meaningless.
    pub fn reset_folder(&self, folder_id: i64) -> Result<()> {
        let db = self.db();
        // (A draft written here waits for its copy again, rather than going with the others.)
        let drafts: Vec<i64> = db
            .prepare("SELECT m.id FROM entries e JOIN messages m ON m.id=e.message_id WHERE e.folder_id=?1 AND m.draft_id IS NOT NULL")?
            .query_map([folder_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for id in drafts {
            detach(&db, folder_id, id)?;
        }
        db.execute(
            "DELETE FROM entries WHERE folder_id=?1 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=entries.message_id AND m.draft_id IS NOT NULL)",
            [folder_id],
        )?;
        db.execute(
            "UPDATE folders SET uidvalidity=0, highest_modseq=0, top_uid=0, low_uid=0, complete=0, delta_link=NULL WHERE id=?1",
            [folder_id],
        )?;
        db.execute("DELETE FROM listed WHERE folder_id=?1", [folder_id])?;
        set_unlisted(&db, folder_id, &[])
    }

    pub fn local_uid_count(&self, folder_id: i64) -> Result<u32> {
        let db = self.db();
        let n: u32 = db.query_row("SELECT count(*) FROM entries WHERE folder_id=?1 AND uid IS NOT NULL", [folder_id], |r| r.get(0))?;
        Ok(n + unlisted(&db, folder_id)?.len() as u32)
    }

    /// (messages, unread) stored for `folder_id` with a server address (a UID, or a service's
    /// remote id): what the server's count of it should say.
    pub fn local_counts(&self, folder_id: i64) -> Result<(u32, u32)> {
        Ok(self.db().query_row(
            "SELECT count(*), coalesce(sum((m.flags & 1) = 0), 0)
             FROM entries e JOIN messages m ON m.id = e.message_id
             WHERE e.folder_id=?1 AND (e.uid IS NOT NULL OR e.remote_id IS NOT NULL)",
            [folder_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn local_uids(&self, folder_id: i64) -> Result<Vec<u32>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT uid FROM entries WHERE folder_id=?1 AND uid IS NOT NULL")?;
        let rows = stmt.query_map([folder_id], |r| r.get(0))?;
        let mut uids: Vec<u32> = rows.collect::<rusqlite::Result<_>>()?;
        uids.extend(unlisted(&db, folder_id)?);
        Ok(uids)
    }

    /// [`Self::local_uids`] for a server without UIDs: the remote ids stored for `folder_id` (to
    /// remove those a full listing no longer has).
    pub fn local_remote_ids(&self, folder_id: i64) -> Result<Vec<String>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT remote_id FROM entries WHERE folder_id=?1 AND remote_id IS NOT NULL")?;
        let rows = stmt.query_map([folder_id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Whether the message stored as `remote_id` in `folder_id` is marked replied and forwarded
    /// (false, false when it isn't there).
    pub fn stored_marks(&self, folder_id: i64, remote_id: &str) -> Result<(bool, bool)> {
        let db = self.rdb();
        let row: Option<(i64, String)> = db
            .prepare_cached("SELECT m.flags, m.keywords FROM entries e JOIN messages m ON m.id=e.message_id WHERE e.folder_id=?1 AND e.remote_id=?2")?
            .query_row(params![folder_id, remote_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(row.map_or((false, false), |(f, k)| (f & crate::model::flags::ANSWERED != 0, crate::tags::parse(&k).iter().any(|x| x == "$forwarded"))))
    }

    // ---- messages -------------------------------------------------------------------------

    /// Store a batch of headers fetched from `folder_id`. With Gmail labels, also records
    /// membership in every labelled folder (`label_folders` maps label -> folder id).
    /// Returns the set of folder ids whose contents changed.
    pub fn upsert_headers(
        &self,
        account_id: i64,
        folder_id: i64,
        records: &[HeaderRecord],
        label_folders: &std::collections::HashMap<String, i64>,
    ) -> Result<Vec<i64>> {
        self.upsert_headers_since(None, account_id, folder_id, records, label_folders)
    }

    /// [`Self::upsert_headers`] for a sync step that started at local epoch `epoch`: fails with
    /// [`SyncSuperseded`], writing nothing, if a local change happened since.
    pub fn upsert_headers_since(
        &self,
        epoch: Option<u64>,
        account_id: i64,
        folder_id: i64,
        records: &[HeaderRecord],
        label_folders: &std::collections::HashMap<String, i64>,
    ) -> Result<Vec<i64>> {
        let mut changed = std::collections::BTreeSet::from([folder_id]);
        // New rows whose body may be waiting in the stash (moved between folders).
        let mut restore: Vec<(i64, String)> = Vec::new();
        let mut db = self.db_for_sync(epoch)?;
        let tx = db.transaction()?;
        {
            let mut by_gm = tx.prepare_cached(
                "SELECT id FROM messages WHERE account_id=?1 AND gm_msgid=?2",
            )?;
            let mut by_identity =
                tx.prepare_cached("SELECT id FROM messages WHERE account_id=?1 AND identity=?2")?;
            let mut uid_here = tx.prepare_cached(
                "SELECT uid, remote_id FROM entries WHERE folder_id=?1 AND message_id=?2
                 AND (uid IS NOT NULL OR remote_id IS NOT NULL)",
            )?;
            let mut by_uid =
                tx.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND uid=?2")?;
            let mut by_remote =
                tx.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND remote_id=?2")?;
            let mut insert = tx.prepare_cached(&format!(
                "INSERT INTO messages (id, account_id, gm_msgid, message_id, in_reply_to, refs, subject,
                    from_name, from_addr, to_addrs, date, size, flags, has_attachments, identity, keywords)
                 VALUES ({NEXT_MESSAGE_ID},?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)"
            ))?;
            let mut update_flags = tx.prepare_cached("UPDATE messages SET flags=?2, keywords=?3 WHERE id=?1")?;
            let mut missing_refs =
                tx.prepare_cached("SELECT 1 FROM messages WHERE id=?1 AND in_reply_to IS NULL AND refs IS NULL")?;
            let mut fill_refs = tx.prepare_cached("UPDATE messages SET in_reply_to=?2, refs=?3 WHERE id=?1")?;
            let mut fill_size = tx.prepare_cached("UPDATE messages SET size=?2 WHERE id=?1 AND size=0")?;
            // Our local copy of a message we sent: the server's copy takes it over (same row, so
            // no duplicate and the conversation keeps its place).
            let mut by_local = tx.prepare_cached(
                "SELECT id FROM messages WHERE account_id=?1 AND local_copy=1 AND gm_msgid IS NULL AND message_id=?2",
            )?;
            let mut adopt = tx.prepare_cached(
                "UPDATE messages SET local_copy=0, pending_send=NULL, gm_msgid=coalesce(gm_msgid, ?2),
                    identity=coalesce(identity, ?3)
                 WHERE id=?1 AND local_copy=1",
            )?;
            // A message we moved (or restored) here locally waits as an entry without a UID. Its
            // server copy takes that row over by Message-ID alone: some servers (Exchange) report
            // a different size after a move, so the identity (Message-ID + size) wouldn't match.
            let mut stand_in = tx.prepare_cached(
                "SELECT e.message_id FROM entries e JOIN messages m ON m.id = e.message_id
                 WHERE e.folder_id=?1 AND e.uid IS NULL AND e.remote_id IS NULL AND m.account_id=?2 AND m.message_id=?3
                   AND m.gm_msgid IS NULL
                 LIMIT 1",
            )?;
            let mut reidentify =
                tx.prepare_cached("UPDATE messages SET identity=coalesce(?2, identity), size=?3 WHERE id=?1")?;
            let mut entry = tx.prepare_cached(
                "INSERT INTO entries (folder_id, message_id, uid, remote_id, date) VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(folder_id, message_id) DO UPDATE SET uid=coalesce(excluded.uid, entries.uid),
                     remote_id=coalesce(excluded.remote_id, entries.remote_id)",
            )?;
            let mut draft_with = tx.prepare_cached(
                "SELECT id FROM drafts WHERE account_id=?1 AND server_ids<>'' AND instr(' ' || server_ids || ' ', ' ' || ?2 || ' ') > 0",
            )?;
            // (Only while it waits for the server's copy: with that known, another message with its
            // Message-ID is a version some other app saved, a draft of its own.)
            let mut draft_row = tx.prepare_cached("SELECT id FROM messages WHERE account_id=?1 AND draft_id=?2 AND local_copy=1")?;
            let drafts_here: bool = tx.query_row("SELECT coalesce(role='drafts', 0) FROM folders WHERE id=?1", [folder_id], |r| r.get(0)).optional()?.unwrap_or(false);
            let mut adopt_draft = tx.prepare_cached(
                "UPDATE messages SET local_copy=0, gm_msgid=?2, identity=?3, message_id=?4, size=?5 WHERE id=?1",
            )?;
            // What keeps the settings in step isn't mail, though Gmail has it in All Mail too: only
            // its UID is noted, as one that's here. By its folder's label, not its Message-ID
            // alone, which anyone can give a message they send.
            let settings_too: bool = tx
                .query_row("SELECT coalesce(role = 'all', 0) FROM folders WHERE id=?1", [folder_id], |r| r.get(0))
                .optional()?
                .unwrap_or(false);
            for rec in records {
                if settings_too && rec.gm_labels.iter().flatten().any(|l| l == crate::settings_sync::FOLDER) && rec.message_id.as_deref().is_some_and(|m| m.starts_with(crate::settings_sync::MESSAGE_ID)) {
                    let mut uids = unlisted(&tx, folder_id)?;
                    if !uids.contains(&rec.uid) {
                        uids.push(rec.uid);
                        set_unlisted(&tx, folder_id, &uids)?;
                    }
                    continue;
                }
                let mut identity = message_identity(rec);
                // Its address here: a UID, or (no UIDs on this server) its remote id.
                let (uid, remote) = match &rec.remote_id {
                    Some(r) => (None, Some(r.as_str())),
                    None => (Some(rec.uid), None),
                };
                let existing: Option<i64> = match rec.gm_msgid {
                    Some(gm) => match by_gm.query_row(params![account_id, gm as i64], |r| r.get(0)).optional()? {
                        Some(id) => Some(id),
                        None => match &rec.message_id {
                            Some(mid) => by_local.query_row(params![account_id, mid], |r| r.get(0)).optional()?,
                            None => None,
                        },
                    },
                    None => match match remote {
                        Some(r) => by_remote.query_row(params![folder_id, r], |r| r.get(0)).optional()?,
                        None => by_uid.query_row(params![folder_id, rec.uid], |r| r.get(0)).optional()?,
                    } {
                        Some(id) => Some(id),
                        None => match &identity {
                            Some(key) => {
                                let found: Option<i64> =
                                    by_identity.query_row(params![account_id, key], |r| r.get(0)).optional()?;
                                // Two copies in the *same* folder (a duplicate delivery) can't share a
                                // row: each needs its own UID entry. Keep this one separate.
                                let dup_here = match found {
                                    Some(id) => uid_here
                                        .query_row(params![folder_id, id], |r| Ok((r.get::<_, Option<u32>>(0)?, r.get::<_, Option<String>>(1)?)))
                                        .optional()?
                                        .is_some_and(|(u, r)| (u, r.as_deref()) != (uid, remote)),
                                    None => false,
                                };
                                if dup_here {
                                    identity = None;
                                    None
                                } else {
                                    found
                                }
                            }
                            None => None,
                        },
                    },
                };
                // Not known yet: maybe a copy we moved here that's waiting for its UID.
                let existing = match existing {
                    Some(id) => Some(id),
                    None if rec.gm_msgid.is_none() => match rec.message_id.as_deref().filter(|m| !m.is_empty()) {
                        Some(mid) => {
                            let found: Option<i64> =
                                stand_in.query_row(params![folder_id, account_id, mid], |r| r.get(0)).optional()?;
                            if let Some(id) = found {
                                reidentify.execute(params![id, identity, rec.size])?;
                            }
                            found
                        }
                        None => None,
                    },
                    None => None,
                };
                // Not known yet: maybe it's our local copy of a message we sent (on any server), by
                // its Message-ID or, where the server replaced that, the original.
                let existing = match existing {
                    Some(id) => Some(id),
                    None => {
                        let mut found = None;
                        for mid in [&rec.message_id, &rec.original_message_id].into_iter().flatten() {
                            found = by_local.query_row(params![account_id, mid], |r| r.get(0)).optional()?;
                            if found.is_some() {
                                break;
                            }
                        }
                        found
                    }
                };
                // Not known yet: maybe a draft written here, uploaded (#24): its row, whichever of
                // its versions this is, so the list keeps it and it still opens as it was written.
                let existing = match (existing, rec.message_id.as_deref().filter(|m| !m.is_empty())) {
                    // (A draft still: sent from elsewhere, it may keep the Message-ID. In Gmail's All
                    // Mail, which may be read first, its label says so too.)
                    (None, Some(mid)) if drafts_here || rec.flags & flags::DRAFT != 0 || rec.gm_labels.iter().flatten().any(|l| l.eq_ignore_ascii_case("\\Draft")) => match draft_with.query_row(params![account_id, mid], |r| r.get::<_, i64>(0)).optional()? {
                        Some(draft) => {
                            let row: Option<i64> = draft_row.query_row(params![account_id, draft], |r| r.get(0)).optional()?;
                            if let Some(id) = row {
                                adopt_draft.execute(params![id, rec.gm_msgid.map(|g| g as i64), identity, mid, rec.size])?;
                            }
                            row
                        }
                        None => None,
                    },
                    (known, _) => known,
                };
                let id = match existing {
                    Some(id) => {
                        update_flags.execute(params![id, rec.flags, server_keywords(&tx, id, folder_id, rec.gm_labels.is_some(), &rec.keywords)?])?;
                        adopt.execute(params![id, rec.gm_msgid.map(|g| g as i64), identity])?;
                        // Stored without what puts it in its conversation (Microsoft Graph's
                        // listings before they asked for it): it joins its conversation now.
                        if (rec.in_reply_to.is_some() || rec.refs.is_some())
                            && missing_refs.query_row([id], |r| r.get::<_, i64>(0)).optional()?.is_some()
                        {
                            fill_refs.execute(params![id, rec.in_reply_to, rec.refs])?;
                            assign_thread(&tx, account_id, id, rec.message_id.as_deref(), rec.in_reply_to.as_deref(), rec.refs.as_deref())?;
                        }
                        if rec.size > 0 {
                            fill_size.execute(params![id, rec.size])?;
                        }
                        id
                    }
                    None => {
                        insert.execute(params![
                            account_id,
                            rec.gm_msgid.map(|g| g as i64),
                            rec.message_id,
                            rec.in_reply_to,
                            rec.refs,
                            rec.subject,
                            rec.from_name,
                            rec.from_addr,
                            rec.to_addrs,
                            rec.date,
                            rec.size,
                            rec.flags,
                            rec.has_attachments,
                            identity,
                            crate::tags::join(&rec.keywords),
                        ])?;
                        let id = tx.last_insert_rowid();
                        if let Some(key) = identity {
                            restore.push((id, key));
                        }
                        assign_thread(
                            &tx,
                            account_id,
                            id,
                            rec.message_id.as_deref(),
                            rec.in_reply_to.as_deref(),
                            rec.refs.as_deref(),
                        )?;
                        id
                    }
                };
                entry.execute(params![folder_id, id, uid, remote, rec.date])?;

                if let Some(labels) = &rec.gm_labels {
                    apply_gmail_labels(&tx, id, folder_id, rec.date, labels, label_folders, &mut changed)?;
                }
                if crate::tags::woken_at(&crate::tags::join(&rec.keywords)).is_some() {
                    settle_inbox_date(&tx, id)?;
                }
            }
        }
        tx.commit()?;
        drop(db);
        if !restore.is_empty() {
            self.restore_stashed(account_id, &restore)?;
        }
        Ok(changed.into_iter().collect())
    }

    /// Give newly inserted messages the bodies of identical messages that recently left
    /// another folder (a move seen as expunge-then-new), instead of downloading them again.
    fn restore_stashed(&self, account_id: i64, new_rows: &[(i64, String)]) -> Result<()> {
        let mut found = Vec::new();
        {
            let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
            let tx = bodies.unchecked_transaction()?;
            {
                let mut get = tx.prepare_cached(
                    "SELECT snippet, has_attachments, omitted, allow_remote FROM stash
                     WHERE account_id=?1 AND identity=?2",
                )?;
                let mut take = tx.prepare_cached(
                    "INSERT OR REPLACE INTO bodies (message_id, raw)
                     SELECT ?3, raw FROM stash WHERE account_id=?1 AND identity=?2",
                )?;
                let mut del = tx.prepare_cached("DELETE FROM stash WHERE account_id=?1 AND identity=?2")?;
                for (id, key) in new_rows {
                    let meta: Option<(Option<String>, bool, Option<String>, bool)> = get
                        .query_row(params![account_id, key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                        .optional()?;
                    if let Some(meta) = meta {
                        take.execute(params![account_id, key, id])?;
                        del.execute(params![account_id, key])?;
                        found.push((*id, meta));
                    }
                }
            }
            tx.commit()?;
        }
        if !found.is_empty() {
            let db = self.db();
            let mut set = db.prepare_cached(
                "UPDATE messages SET has_body=1, snippet=?2, has_attachments=?3, omitted=?4, allow_remote=?5
                 WHERE id=?1",
            )?;
            for (id, (snippet, att, omitted, remote)) in found {
                set.execute(params![id, snippet, att, omitted, remote])?;
            }
        }
        Ok(())
    }

    /// Apply flag (and Gmail label) changes for UIDs already known in this folder.
    pub fn update_flags(
        &self,
        folder_id: i64,
        changes: &[FlagChange],
        label_folders: &std::collections::HashMap<String, i64>,
    ) -> Result<Vec<i64>> {
        self.update_flags_since(None, folder_id, changes, label_folders)
    }

    /// [`Self::update_flags`] for a sync step that started at local epoch `epoch` (see
    /// [`Self::upsert_headers_since`]).
    pub fn update_flags_since(
        &self,
        epoch: Option<u64>,
        folder_id: i64,
        changes: &[FlagChange],
        label_folders: &std::collections::HashMap<String, i64>,
    ) -> Result<Vec<i64>> {
        // Only folders where something changed: without CONDSTORE every message's flags come on
        // every pass, mostly as they were, and a change reported for each folder each time keeps
        // every window reloading.
        let mut changed = std::collections::BTreeSet::new();
        let mut db = self.db_for_sync(epoch)?;
        let tx = db.transaction()?;
        {
            let mut find = tx.prepare_cached(
                "SELECT e.message_id, e.date FROM entries e WHERE e.folder_id=?1 AND e.uid=?2",
            )?;
            let mut find_remote = tx.prepare_cached(
                "SELECT e.message_id, e.date FROM entries e WHERE e.folder_id=?1 AND e.remote_id=?2",
            )?;
            let mut set =
                tx.prepare_cached("UPDATE messages SET flags=?2, keywords=?3 WHERE id=?1 AND (flags IS NOT ?2 OR keywords IS NOT ?3)")?;
            for c in changes {
                let found: Option<(i64, i64)> = match &c.remote_id {
                    Some(r) => find_remote.query_row(params![folder_id, r], |r| Ok((r.get(0)?, r.get(1)?))).optional()?,
                    None => find.query_row(params![folder_id, c.uid], |r| Ok((r.get(0)?, r.get(1)?))).optional()?,
                };
                let Some((id, date)) = found else {
                    continue;
                };
                if set.execute(params![id, c.flags, server_keywords(&tx, id, folder_id, c.labels.is_some(), &c.keywords)?])? > 0 {
                    changed.insert(folder_id);
                }
                if let Some(labels) = &c.labels {
                    apply_gmail_labels(&tx, id, folder_id, date, labels, label_folders, &mut changed)?;
                }
                // A snooze that went off (or was snoozed again) on another client.
                settle_inbox_date(&tx, id)?;
            }
        }
        tx.commit()?;
        Ok(changed.into_iter().collect())
    }

    /// Remove entries for UIDs that no longer exist on the server, then drop orphaned messages.
    pub fn remove_uids(&self, folder_id: i64, uids: &[u32]) -> Result<()> {
        let mut candidates = Vec::new();
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            {
                let mut find = tx.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND uid=?2")?;
                let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND uid=?2")?;
                for uid in uids {
                    if let Some(id) = find.query_row(params![folder_id, uid], |r| r.get::<_, i64>(0)).optional()? {
                        if keep_changed_draft(&tx, folder_id, id)? {
                            continue;
                        }
                        del.execute(params![folder_id, uid])?;
                        candidates.push(id);
                    }
                }
                let mut left = unlisted(&tx, folder_id)?;
                let before = left.len();
                left.retain(|u| !uids.contains(u));
                if left.len() != before {
                    set_unlisted(&tx, folder_id, &left)?;
                }
            }
            tx.commit()?;
        }
        self.drop_orphans(&candidates)?;
        Ok(())
    }

    /// [`Self::remove_uids`] for copies addressed by remote id (a server without UIDs).
    pub fn remove_remote_ids(&self, folder_id: i64, ids: &[String]) -> Result<()> {
        let mut candidates = Vec::new();
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            {
                let mut find = tx.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND remote_id=?2")?;
                let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND remote_id=?2")?;
                for rid in ids {
                    if let Some(id) = find.query_row(params![folder_id, rid], |r| r.get::<_, i64>(0)).optional()? {
                        if keep_changed_draft(&tx, folder_id, id)? {
                            continue;
                        }
                        del.execute(params![folder_id, rid])?;
                        candidates.push(id);
                    }
                }
            }
            tx.commit()?;
        }
        self.drop_orphans(&candidates)?;
        Ok(())
    }

    /// Delete those of `candidates` that no longer exist on the server in any folder (no entry
    /// with a UID or remote id), with their bodies and cached attachments. Bodies of messages with a
    /// cross-folder identity are stashed first: they may reappear in a folder we haven't synced
    /// yet (a move, or a folder rename seen as delete + create). Returns how many were dropped.
    pub fn drop_orphans(&self, candidates: &[i64]) -> Result<usize> {
        type Meta = (i64, Option<String>, bool, Option<String>, bool, Option<String>, bool);
        let mut orphans: Vec<(i64, Meta)> = Vec::new();
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            {
                let mut has_uid_entry =
                    tx.prepare_cached("SELECT 1 FROM entries WHERE message_id=?1 AND (uid IS NOT NULL OR remote_id IS NOT NULL) LIMIT 1")?;
                let mut meta = tx.prepare_cached(
                    "SELECT account_id, identity, has_body, snippet, has_attachments, omitted, allow_remote
                     FROM messages WHERE id=?1",
                )?;
                let mut del_msg = tx.prepare_cached("DELETE FROM messages WHERE id=?1")?;
                let mut seen = std::collections::HashSet::new();
                for &id in candidates {
                    if !seen.insert(id) || has_uid_entry.exists([id])? {
                        continue;
                    }
                    let Some(m) = meta
                        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
                        .optional()?
                    else {
                        continue;
                    };
                    del_msg.execute([id])?;
                    orphans.push((id, m));
                }
            }
            tx.commit()?;
        }
        if orphans.is_empty() {
            return Ok(0);
        }
        let n = orphans.len();
        let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
        let tx = bodies.unchecked_transaction()?;
        for (id, (account_id, identity, has_body, snippet, att, omitted, remote)) in orphans {
            if let (Some(key), true) = (identity, has_body) {
                tx.execute(
                    "INSERT OR REPLACE INTO stash
                         (account_id, identity, raw, snippet, has_attachments, omitted, allow_remote, created)
                     SELECT ?2, ?3, raw, ?4, ?5, ?6, ?7, unixepoch() FROM bodies WHERE message_id=?1",
                    params![id, account_id, key, snippet, att, omitted, remote],
                )?;
            }
            tx.execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
            tx.execute("DELETE FROM attachment_cache WHERE message_id=?1", [id])?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// `folder_id` is All Mail, Important or Starred (`VIEW_ROLES`): its rows say where each
    /// message otherwise is.
    fn is_view(db: &Connection, folder_id: i64) -> Result<bool> {
        Ok(db
            .query_row(&format!("SELECT coalesce(role, '') IN {VIEW_ROLES} FROM folders WHERE id=?1"), [folder_id], |r| r.get(0))
            .optional()?
            .unwrap_or(false))
    }

    pub fn list_messages(&self, folder_id: i64, offset: u32, limit: u32) -> Result<MessagePage> {
        self.list_messages_by(folder_id, ListSort::Received, &ListFilter::default(), offset, limit)
    }

    /// A page of the folder's messages in `sort`'s order: newest first, or by sender /
    /// recipient (`crate::sort`) and newest first within each.
    pub fn list_messages_by(&self, folder_id: i64, sort: ListSort, filter: &ListFilter, offset: u32, limit: u32) -> Result<MessagePage> {
        let db = self.rdb();
        let f = filter.sql(false);
        let total: u32 = if f.is_empty() {
            db.query_row("SELECT count(*) FROM entries WHERE folder_id=?1", [folder_id], |r| r.get(0))?
        } else {
            db.query_row(
                &format!("SELECT count(*) FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f}"),
                [folder_id],
                |r| r.get(0),
            )?
        };
        let order = match sort.key_sql() {
            None => "e.date DESC, e.message_id DESC".to_string(),
            Some(k) => format!("{k}, e.date DESC, e.message_id DESC"),
        };
        let elsewhere = if Self::is_view(&db, folder_id)? { elsewhere_sql("m.id", false) } else { "NULL".into() };
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, m.subject, m.from_name, m.from_addr, m.date, m.snippet, m.flags,
                    m.has_attachments, m.has_body, m.keywords,
                    {SEND_STATE}, m.draft_id, m.size, m.to_addrs,
                    {elsewhere}, m.from_vouched IS 1, m.sender_auth IS 3
             FROM entries e JOIN messages m ON m.id = e.message_id
             WHERE e.folder_id=?1{f} ORDER BY {order} LIMIT ?2 OFFSET ?3"
        ))?;
        let rows = stmt.query_map(params![folder_id, limit, offset], |r| {
            let flags: i64 = r.get(6)?;
            Ok(MessageSummary {
                id: r.get(0)?,
                folder_id,
                subject: r.get(1)?,
                from_name: r.get(2)?,
                from_addr: r.get(3)?,
                date: r.get(4)?,
                snippet: r.get(5)?,
                unread: flags & flags::SEEN == 0,
                flagged: flags & flags::FLAGGED != 0,
                has_attachments: r.get(7)?,
                has_body: r.get(8)?,
                tags: crate::tags::visible(&r.get::<_, String>(9)?),
                answered: flags & flags::ANSWERED != 0,
                forwarded: crate::tags::is_forwarded(&r.get::<_, String>(9)?),
                snoozed_until: crate::tags::snoozed_until(&r.get::<_, String>(9)?),
                sending: send_state(r.get(10)?, &r.get::<_, String>(9)?).0,
                send_failed: send_state(r.get(10)?, &r.get::<_, String>(9)?).1,
                send_at: send_state(r.get(10)?, &r.get::<_, String>(9)?).2,
                draft_id: r.get(11)?,
                size: r.get(12)?,
                to: crate::contacts::parse_list(&r.get::<_, String>(13)?),
                elsewhere: r.get(14)?,
                from_vouched: r.get(15)?,
                sender_failed: r.get(16)?,
                reaction: None,
                replies_to: None,
                edits: None,
            })
        })?;
        Ok(MessagePage { total, messages: rows.collect::<rusqlite::Result<_>>()?, hidden_trash: 0 })
    }

    /// Conversations with at least one message in `folder_id`, newest first.
    pub fn list_threads(&self, folder_id: i64, scope: ThreadScope, offset: u32, limit: u32) -> Result<ThreadPage> {
        self.list_threads_filtered(folder_id, scope, &ListFilter::default(), offset, limit)
    }

    /// [`Store::list_threads`], only conversations with a message here that `filter` lets
    /// through (placed by those messages' newest date).
    pub fn list_threads_filtered(&self, folder_id: i64, scope: ThreadScope, filter: &ListFilter, offset: u32, limit: u32) -> Result<ThreadPage> {
        let db = self.rdb();
        let from = thread_rows_from(filter);
        let total: u32 = db.query_row(
            &format!("SELECT count(DISTINCT e.thread_id) FROM {from}"),
            [folder_id],
            |r| r.get(0),
        )?;
        let page: Vec<(i64, i64)> = {
            let mut stmt = db.prepare_cached(&format!(
                "SELECT e.thread_id, max(e.date) AS d FROM {from}
                 GROUP BY e.thread_id ORDER BY d DESC, e.thread_id DESC LIMIT ?2 OFFSET ?3"
            ))?;
            stmt.query_map(params![folder_id, limit, offset], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        // In All Mail, Important or Starred: where each conversation otherwise is.
        let mut elsewhere = if Self::is_view(&db, folder_id)? {
            Some(db.prepare_cached(&format!("SELECT {}", elsewhere_sql("?2", true)))?)
        } else {
            None
        };
        // The account's own address, to tell our messages from others' (replied markers).
        let me: String = db
            .query_row(
                "SELECT lower(a.email) FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id=?1",
                [folder_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_default();
        let mut members = db.prepare_cached(&format!(
            "SELECT m.id, m.subject, m.from_name, m.from_addr, m.flags, m.has_attachments, m.snippet, m.message_id,
                    m.keywords, {SEND_STATE}, m.to_addrs,
                    m.from_vouched IS 1, m.sender_auth IS 3
             FROM messages m WHERE m.thread_id=?1 AND {SCOPE_FILTER} ORDER BY m.date, m.id"
        ))?;
        let mut threads = Vec::with_capacity(page.len());
        for (thread_id, date) in page {
            if let Some(t) = thread_summary(&mut members, elsewhere.as_mut(), thread_id, date, folder_id, scope, &me)? {
                threads.push(t);
            }
        }
        Ok(ThreadPage { total, threads })
    }

    /// The conversations shown as chats (#131), of `account_id` or every account, newest first:
    /// those recorded as one (`conversations`), and
    /// `extra` (marked on this computer: their server keeps no keywords). Each with its messages
    /// outside Trash and Spam, seen from the folder its newest one is in (the Inbox, if one is).
    pub fn list_chats(&self, account_id: Option<i64>, extra: &[i64], offset: u32, limit: u32) -> Result<ThreadPage> {
        let db = self.rdb();
        let extra = serde_json::to_string(extra)?;
        let from = format!(
            "messages m WHERE (?1 IS NULL OR m.account_id = ?1) AND {live} AND {not_draft} AND {not_edit}
               AND m.thread_id IN (SELECT id FROM conversations WHERE chat = 1
                                   UNION SELECT value FROM json_each(?2))",
            live = LIVE.replace("{m}", "m"),
            not_draft = NOT_DRAFT.replace("{m}", "m"),
            not_edit = NOT_EDIT.replace("{m}", "m"),
        );
        let page: Vec<(i64, i64)> = {
            let mut stmt = db.prepare_cached(&format!(
                "SELECT m.thread_id, max(m.date) AS d FROM {from}
                 GROUP BY m.thread_id ORDER BY d DESC, m.thread_id DESC LIMIT ?3 OFFSET ?4"
            ))?;
            stmt.query_map(params![account_id, extra, limit, offset], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        // Counted only when this page may not hold them all (it nearly always does).
        let total: u32 = if offset == 0 && (page.len() as u32) < limit {
            page.len() as u32
        } else {
            db.query_row(&format!("SELECT count(DISTINCT m.thread_id) FROM {from}"), params![account_id, extra], |r| r.get(0))?
        };
        let mut place = db.prepare_cached(&format!(
            "SELECT e.folder_id, lower(a.email) FROM messages m
               JOIN entries e ON e.message_id = m.id JOIN folders f ON f.id = e.folder_id JOIN accounts a ON a.id = f.account_id
             WHERE m.thread_id = ?1 AND coalesce(f.role, '') NOT IN ('trash', 'junk') AND {} AND {}
             ORDER BY coalesce(f.role, '') = 'inbox' DESC, m.date DESC, m.id DESC LIMIT 1",
            NOT_DRAFT.replace("{m}", "m"),
            NOT_EDIT.replace("{m}", "m"),
        ))?;
        let mut members = db.prepare_cached(&format!(
            "SELECT m.id, m.subject, m.from_name, m.from_addr, m.flags, m.has_attachments, m.snippet, m.message_id,
                    m.keywords, {SEND_STATE}, m.to_addrs,
                    m.from_vouched IS 1, m.sender_auth IS 3
             FROM messages m WHERE m.thread_id=?1 AND {SCOPE_FILTER} AND {} AND {} ORDER BY m.date, m.id",
            NOT_DRAFT.replace("{m}", "m"),
            NOT_EDIT.replace("{m}", "m"),
        ))?;
        let scope = ThreadScope { all_folders: true, include_trash: false };
        let mut names = chat_names(&db, None)?;
        let mut threads = Vec::with_capacity(page.len());
        for (thread_id, date) in page {
            let Some((folder_id, me)) = place.query_row([thread_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional()? else { continue };
            if let Some(mut t) = thread_summary(&mut members, None, thread_id, date, folder_id, scope, &me)? {
                t.chat_name = names.remove(&thread_id);
                threads.push(t);
            }
        }
        Ok(ThreadPage { total, threads })
    }

    /// Name a chat, for the user only and on this computer: shown instead of its subject, which
    /// its mail keeps. Empty: its subject again.
    pub fn set_chat_name(&self, thread_id: i64, name: &str) -> Result<()> {
        let name = name.trim();
        let mut db = self.db();
        let tx = db.transaction()?;
        let first: Option<(i64, String)> = tx
            .query_row(
                &format!(
                    "SELECT m.account_id, m.message_id FROM messages m
                     WHERE m.thread_id = ?1 AND coalesce(m.message_id, '') <> '' AND {} ORDER BY m.date, m.id LIMIT 1",
                    NOT_DRAFT.replace("{m}", "m"),
                ),
                [thread_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        // Every name it has: two, when two named chats turned out to be one.
        tx.execute(&format!("DELETE FROM chat_names WHERE id IN (SELECT id FROM ({CHAT_NAMES}))"), [thread_id])?;
        if !name.is_empty() {
            let Some((account_id, message_id)) = first else {
                anyhow::bail!("This chat can't be renamed: a name is kept by a message's Message-ID, and none of its messages has one, or they're no longer on this computer.");
            };
            tx.execute("INSERT INTO chat_names (account_id, message_id, name) VALUES (?1, ?2, ?3)", params![account_id, message_id, name])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// The conversation's messages marked as a chat (`tags::CHAT_KEYWORD`) outside Trash and
    /// Spam, each with a folder it's in there.
    pub fn chat_marks(&self, thread_id: i64) -> Result<Vec<(i64, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, min(e.folder_id) FROM messages m JOIN entries e ON e.message_id = m.id JOIN folders f ON f.id = e.folder_id
             WHERE m.thread_id = ?1 AND m.keywords LIKE '% {} %' AND coalesce(f.role, '') NOT IN ('trash', 'junk')
             GROUP BY m.id ORDER BY m.id",
            crate::tags::CHAT_KEYWORD,
        ))?;
        Ok(stmt.query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// The conversation's marked messages in Trash or Spam only, each with a folder it's in there.
    pub fn binned_chat_marks(&self, thread_id: i64) -> Result<Vec<(i64, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, min(e.folder_id) FROM messages m JOIN entries e ON e.message_id = m.id
             WHERE m.thread_id = ?1 AND m.keywords LIKE '% {} %' AND NOT {}
             GROUP BY m.id ORDER BY m.id",
            crate::tags::CHAT_KEYWORD,
            LIVE.replace("{m}", "m"),
        ))?;
        Ok(stmt.query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Record the conversation as shown as a chat, or not (`conversations`).
    pub fn record_chat(&self, thread_id: i64, on: bool) -> Result<()> {
        self.db().execute(
            "INSERT INTO conversations (id, chat) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET chat=excluded.chat",
            params![thread_id, on],
        )?;
        Ok(())
    }

    /// A new message's chat, for its notification: None unless its conversation is shown as
    /// one (`conversations`).
    pub fn chat_note(&self, message_id: i64) -> Result<Option<ChatNote>> {
        let db = self.rdb();
        let note = db
            .query_row(
                &format!(
                    "SELECT (SELECT f.subject FROM messages f WHERE f.thread_id = m.thread_id ORDER BY f.date, f.id LIMIT 1), m.snippet,
                            nullif(m.reaction, ''), m.thread_id
                     FROM messages m WHERE m.id = ?1
                       AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.thread_id AND c.chat = 1)",
                ),
                [message_id],
                |r| Ok((ChatNote { subject: r.get(0)?, name: None, text: r.get(1)?, reaction: r.get(2)? }, r.get::<_, i64>(3)?)),
            )
            .optional()?;
        let Some((mut note, thread_id)) = note else { return Ok(None) };
        note.name = chat_names(&db, Some(thread_id))?.remove(&thread_id);
        Ok(Some(note))
    }

    /// The message of the conversation to mark as a chat, and a folder it's in: its newest
    /// outside Trash and Spam, other than `except` (being deleted).
    pub fn chat_mark_place(&self, thread_id: i64, except: &[i64]) -> Result<Option<(i64, i64)>> {
        let db = self.rdb();
        Ok(db
            .query_row(
                &format!(
                    "SELECT m.id, e.folder_id FROM messages m JOIN entries e ON e.message_id = m.id JOIN folders f ON f.id = e.folder_id
                     WHERE m.thread_id = ?1 AND coalesce(f.role, '') NOT IN ('trash', 'junk') AND {} AND {}
                       AND m.id NOT IN (SELECT value FROM json_each(?2))
                     ORDER BY m.date DESC, m.id DESC, coalesce(f.role, '') = 'all' DESC LIMIT 1",
                    NOT_DRAFT.replace("{m}", "m"),
                    NOT_EDIT.replace("{m}", "m"),
                ),
                params![thread_id, serde_json::to_string(except)?],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// A conversation's messages selected by `scope`, oldest first, and how many the scope hid.
    /// Copies sharing a Message-ID appear once. Each message reports `folder_id` when it's in
    /// it, otherwise its most specific other folder (labels before All Mail).
    pub fn thread_messages(&self, thread_id: i64, folder_id: i64, scope: ThreadScope) -> Result<ThreadView> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id,
                    (SELECT e.folder_id FROM entries e JOIN folders f ON f.id = e.folder_id
                     WHERE e.message_id = m.id
                     ORDER BY e.folder_id = ?2 DESC,
                              CASE f.role WHEN 'all' THEN 2 WHEN 'trash' THEN 1 WHEN 'junk' THEN 1 ELSE 0 END
                     LIMIT 1),
                    m.subject, m.from_name, m.from_addr, m.date, m.snippet, m.flags,
                    m.has_attachments, m.has_body, m.message_id,
                    EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id AND e.folder_id = ?2),
                    EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                            WHERE e.message_id = m.id AND coalesce(f.role, '') NOT IN ('trash', 'junk')),
                    EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                            WHERE e.message_id = m.id AND f.role IN ('trash', 'junk')),
                    m.keywords,
                    {SEND_STATE}, m.draft_id, m.size, m.to_addrs,
                    m.from_vouched IS 1, m.sender_auth IS 3,
                    nullif(m.reaction, ''),
                    (SELECT t.id FROM messages t WHERE t.thread_id = m.thread_id AND t.id <> m.id
                        AND t.message_id = CASE WHEN instr(m.in_reply_to, ' ') > 0 THEN substr(m.in_reply_to, 1, instr(m.in_reply_to, ' ') - 1) ELSE m.in_reply_to END
                        ORDER BY t.id LIMIT 1),
                    nullif(m.edit_of, '')
             FROM messages m WHERE m.thread_id = ?1
             ORDER BY m.date, m.has_body DESC, m.id"
        ))?;
        let rows = stmt.query_map(params![thread_id, folder_id], |r| {
            let flags: i64 = r.get(7)?;
            Ok((
                r.get::<_, Option<String>>(10)?,
                (r.get::<_, bool>(11)?, r.get::<_, bool>(12)?, r.get::<_, bool>(13)?),
                MessageSummary {
                    id: r.get(0)?,
                    folder_id: r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    subject: r.get(2)?,
                    from_name: r.get(3)?,
                    from_addr: r.get(4)?,
                    date: r.get(5)?,
                    snippet: r.get(6)?,
                    unread: flags & flags::SEEN == 0,
                    flagged: flags & flags::FLAGGED != 0,
                    has_attachments: r.get(8)?,
                    has_body: r.get(9)?,
                    tags: crate::tags::visible(&r.get::<_, String>(14)?),
                    answered: flags & flags::ANSWERED != 0,
                    forwarded: crate::tags::is_forwarded(&r.get::<_, String>(14)?),
                snoozed_until: crate::tags::snoozed_until(&r.get::<_, String>(14)?),
                    sending: send_state(r.get(15)?, &r.get::<_, String>(14)?).0,
                    send_failed: send_state(r.get(15)?, &r.get::<_, String>(14)?).1,
                    send_at: send_state(r.get(15)?, &r.get::<_, String>(14)?).2,
                    draft_id: r.get(16)?,
                    size: r.get(17)?,
                    to: crate::contacts::parse_list(&r.get::<_, String>(18)?),
                    elsewhere: None,
                    from_vouched: r.get(19)?,
                    sender_failed: r.get(20)?,
                    reaction: r.get(21)?,
                    replies_to: r.get(22)?,
                    edits: None,
                },
                r.get::<_, Option<String>>(23)?,
            ))
        })?;
        let rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        // Edits (#149), by Message-ID: each message's id here (the copy shown), sender and what it
        // edits. An edit counts only from the address the message it edits came from, vouched for
        // (the user's own are), so nobody outside the sender's domain can put words in their
        // mouth (the domain is what's vouched for, not the person); one of an edit names the
        // message first edited.
        let mut by_mid: std::collections::HashMap<&str, (i64, String, Option<&str>)> = std::collections::HashMap::new();
        for (mid, _, s, edit_of) in &rows {
            if let Some(m) = mid {
                by_mid.entry(m.as_str()).or_insert((s.id, s.from_addr.to_ascii_lowercase(), edit_of.as_deref()));
            }
        }
        let edits_of = |s: &MessageSummary, edit_of: Option<&str>| -> Option<i64> {
            if !s.from_vouched {
                return None;
            }
            // (ASCII case, as SQL's `lower` in `NOT_EDIT`.)
            let from = s.from_addr.to_ascii_lowercase();
            let (mut id, mut next) = (None, edit_of);
            for _ in 0..16 {
                let Some(target) = next.and_then(|m| by_mid.get(m)) else { break };
                // A link that doesn't count ends the chain at the one before: whether it's an
                // edit at all goes by the message it names, as Chats has it (`NOT_EDIT`).
                if target.1 != from || target.0 == s.id {
                    break;
                }
                id = Some(target.0);
                next = target.2;
            }
            id
        };
        let edits: Vec<Option<i64>> = rows.iter().map(|(_, _, s, edit_of)| edits_of(s, edit_of.as_deref())).collect();
        let mut seen = std::collections::HashSet::new();
        let mut view = ThreadView { messages: Vec::new(), hidden_other: 0, hidden_trash: 0, chat: false };
        for ((mid, (in_folder, in_other, in_trash), mut summary, _), edits) in rows.into_iter().zip(edits) {
            summary.edits = edits;
            if !mid.is_none_or(|m| seen.insert(m)) {
                continue;
            }
            // Same rule as SCOPE_FILTER.
            if in_folder || (scope.all_folders && in_other) || (scope.include_trash && in_trash) {
                view.messages.push(summary);
            } else if in_other {
                view.hidden_other += 1;
            } else if in_trash {
                view.hidden_trash += 1;
            }
        }
        view.chat = db.query_row(
            "SELECT EXISTS (SELECT 1 FROM conversations WHERE id = ?1 AND chat = 1)",
            [thread_id],
            |r| r.get(0),
        )?;
        Ok(view)
    }

    /// The ids of a search's results from `offset` on (at most `limit`), in the order its pages
    /// show them: for picking several (a range, or all of them) before their rows are loaded.
    #[allow(clippy::too_many_arguments)]
    pub fn search_ids_with(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &ListFilter,
        sort: ListSort,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<i64>> {
        let order = match sort.key_sql() {
            None => "m.date DESC, m.id DESC".to_string(),
            Some(k) => format!("{k}, m.date DESC, m.id DESC"),
        };
        let Some((scope, args)) = self.search_scope(account_id.into(), folder_id, query, fields, filter, limit, offset)? else {
            return Ok(vec![]);
        };
        let db = self.rdb();
        let mut stmt = db.prepare(&format!("SELECT m.id FROM messages m WHERE {scope} ORDER BY {order} LIMIT ?3 OFFSET ?4"))?;
        let ids = stmt.query_map(rusqlite::params_from_iter(args.iter().map(|b| b.as_ref())), |r| r.get(0))?;
        Ok(ids.collect::<rusqlite::Result<_>>()?)
    }

    /// A search's groups, as `list_groups` gives a folder's, in the order its pages show the
    /// results: by `sort`, the count in each of the date periods `bounds` mark (newest first),
    /// or a group per sender or recipient (A to Z, labelled from its newest message), or per
    /// size range (largest first).
    #[allow(clippy::too_many_arguments)]
    pub fn search_groups(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &ListFilter,
        sort: ListSort,
        bounds: &[i64],
    ) -> Result<Vec<ListGroup>> {
        let Some((scope, args)) = self.search_scope(account_id.into(), folder_id, query, fields, filter, 0, 0)? else {
            return Ok(vec![]);
        };
        let db = self.rdb();
        // ?3/?4 unused here but kept, so the numbering is the same as the search's.
        let scope = format!("{scope} AND ?3 IS NOT NULL AND ?4 IS NOT NULL");
        let params = || rusqlite::params_from_iter(args.iter().map(|b| b.as_ref()));
        match sort {
            ListSort::Received => {
                let mut counts = vec![0u32; bounds.len() + 1];
                let mut stmt = db.prepare(&format!("SELECT m.date FROM messages m WHERE {scope}"))?;
                let mut rows = stmt.query(params())?;
                while let Some(r) = rows.next()? {
                    let d: i64 = r.get(0)?;
                    counts[bounds.partition_point(|&b| b > d)] += 1;
                }
                Ok(counts.into_iter().map(|count| ListGroup { label: None, count }).collect())
            }
            ListSort::Size => {
                let mut counts = [0u32; crate::sort::SIZE_RANGES.len()];
                let mut stmt = db.prepare(&format!("SELECT m.size FROM messages m WHERE {scope}"))?;
                let mut rows = stmt.query(params())?;
                while let Some(r) = rows.next()? {
                    counts[crate::sort::size_range(r.get(0)?)] += 1;
                }
                Ok(counts
                    .into_iter()
                    .zip(crate::sort::SIZE_RANGES)
                    .filter(|(count, _)| *count > 0)
                    .map(|(count, (_, label))| ListGroup { label: Some(label.to_string()), count })
                    .collect())
            }
            ListSort::From | ListSort::To => {
                let k = sort.key_sql().unwrap_or_default();
                // The label comes from the group's newest message (bare columns go with max()).
                let mut stmt = db.prepare(&format!(
                    "SELECT {k} AS k, m.from_name, m.from_addr, m.to_addrs, max(m.date), count(*)
                     FROM messages m WHERE {scope} GROUP BY k ORDER BY k"
                ))?;
                let rows = stmt.query_map(params(), |r| {
                    let key: String = r.get(0)?;
                    let (name, addr, to): (String, String, String) = (r.get(1)?, r.get(2)?, r.get(3)?);
                    let shown = if key == crate::sort::NOBODY {
                        String::new()
                    } else if sort == ListSort::From {
                        crate::sort::sender_shown(&name, &addr).to_string()
                    } else {
                        crate::sort::recipient_shown(&to)
                    };
                    Ok(ListGroup { label: Some(shown), count: r.get(5)? })
                })?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            }
        }
    }

    /// The folder each search result shows in (the one a search started in, `folder_id`, or
    /// else its most specific: see `RESULT_FOLDER`), for acting on several results at once:
    /// (message, folder) pairs, in `ids`' order; a message in no folder anymore is left out.
    pub fn result_folders(&self, ids: &[i64], folder_id: Option<i64>) -> Result<Vec<(i64, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT coalesce(?2, {RESULT_FOLDER}) FROM messages m WHERE m.id = ?1
               AND EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id AND (?2 IS NULL OR e.folder_id = ?2))"
        ))?;
        let mut out = Vec::with_capacity(ids.len());
        for &id in ids {
            if let Some(Some(f)) = stmt.query_row(params![id, folder_id], |r| r.get::<_, Option<i64>>(0)).optional()? {
                out.push((id, f));
            }
        }
        Ok(out)
    }

    /// A search's condition on `messages m` and its parameters: ?1 account (NULL: every
    /// account), ?2 folder, ?3 limit, ?4 offset, then each term's expressions and each tag. None
    /// when it finds nothing. `filter`: View options › Show (unread, starred, with attachments).
    #[allow(clippy::type_complexity, clippy::too_many_arguments)]
    fn search_scope(
        &self,
        account_id: Option<i64>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &ListFilter,
        limit: u32,
        offset: u32,
    ) -> Result<Option<(String, Vec<Box<dyn rusqlite::ToSql>>)>> {
        let Some(node) = crate::search::parse_query(query, fields) else { return Ok(None) };
        let mut args: Vec<Box<dyn rusqlite::ToSql>> =
            vec![Box::new(account_id), Box::new(folder_id), Box::new(limit), Box::new(offset)];
        let mut scope = String::from(
            "(?1 IS NULL OR m.account_id = ?1)
             AND (?2 IS NULL OR EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id AND e.folder_id = ?2))
             AND EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id)",
        );
        scope.push_str(&filter.sql_keeping("m.id"));
        // Every folder's: what's only in Trash or Spam stays out (an opened one too: deleting it
        // takes it out of the results, as out of a folder).
        if filter.hide_trash && folder_id.is_none() {
            scope.push_str(&format!(" AND {OUTSIDE_TRASH}"));
        }
        // The query's own conditions: the parts of a top-level AND each on their own, as before
        // OR came, so a plain search is the same SQL.
        let parts = match node {
            crate::search::Node::And(v) => v,
            n => vec![n],
        };
        for n in &parts {
            let cond = self.search_condition(n, filter, &mut args)?;
            scope.push_str(&format!(" AND {cond}"));
        }
        Ok(Some((scope, args)))
    }

    /// One node of a search's tree as a condition on `messages m`, its values added to `args`.
    fn search_condition(&self, node: &crate::search::Node, filter: &ListFilter, args: &mut Vec<Box<dyn rusqlite::ToSql>>) -> Result<String> {
        use crate::search::{Leaf, Node};
        // `is:starred`, `-is:read`…: as the Show filter, one opened since stays (read now, say).
        let state = |cond: String| match filter.keep.is_empty() {
            true => cond,
            false => {
                let ids = filter.keep.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
                format!("({cond} OR m.id IN ({ids}))")
            }
        };
        Ok(match node {
            // A term matches in any of its indexes: the union of them.
            Node::Leaf(Leaf::Text(t)) => {
                let mut sets = Vec::new();
                for (table, expr) in [("msg_fts", &t.head), ("body_fts", &t.body), ("file_fts", &t.files), ("head_fts", &t.headers)] {
                    if let Some(expr) = expr {
                        args.push(Box::new(expr.clone()));
                        sets.push(format!("SELECT rowid FROM {table} WHERE {table} MATCH ?{}", args.len()));
                    }
                }
                if sets.is_empty() { "0".to_string() } else { format!("m.id IN ({})", sets.join(" UNION ")) }
            }
            // `tag:work` / `tag:"to do"` / `tag:$label2`: by keyword.
            Node::Leaf(Leaf::Tag(name)) => {
                let k = self.tag_keyword(name)?;
                args.push(Box::new(format!("% {} %", k.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))));
                format!("m.keywords LIKE ?{} ESCAPE '\\'", args.len())
            }
            Node::Leaf(Leaf::State(s)) => state(s.sql().to_string()),
            Node::Not(inner) => match inner.as_ref() {
                // (Kept when opened, as the Show filter's.)
                Node::Leaf(Leaf::State(s)) => state(format!("NOT ({})", s.sql())),
                n => format!("NOT ({})", self.search_condition(n, filter, args)?),
            },
            Node::And(v) | Node::Or(v) => {
                let op = if matches!(node, Node::And(_)) { " AND " } else { " OR " };
                let conds = v.iter().map(|n| self.search_condition(n, filter, args)).collect::<Result<Vec<_>>>()?;
                format!("({})", conds.join(op))
            }
        })
    }

    /// Where message `id` is among a search's results (newest first), or None if it isn't one:
    /// so a list can keep it selected before its page has loaded.
    pub fn search_index_of(&self, account_id: impl Into<Option<i64>>, folder_id: Option<i64>, query: &str, fields: &[&str], id: i64) -> Result<Option<u32>> {
        self.search_index_of_with(account_id, folder_id, query, fields, &ListFilter::default(), ListSort::Received, id)
    }

    /// `search_index_of`, among only the mail `filter` shows, in `sort`'s order.
    pub fn search_index_of_with(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &ListFilter,
        sort: ListSort,
        id: i64,
    ) -> Result<Option<u32>> {
        let Some((scope, mut args)) = self.search_scope(account_id.into(), folder_id, query, fields, filter, 0, 0)? else { return Ok(None) };
        args.push(Box::new(id));
        let n = args.len();
        // ?3/?4 unused here but kept, so the numbering is the same as the search's.
        let sql = match sort.key_sql() {
            None => format!(
                "SELECT (SELECT count(*) FROM messages m WHERE {scope}
                           AND (m.date > t.date OR (m.date = t.date AND m.id > t.id)))
                 FROM messages t WHERE t.id = ?{n} AND ?3 IS NOT NULL AND ?4 IS NOT NULL
                   AND EXISTS (SELECT 1 FROM messages m WHERE {scope} AND m.id = ?{n})"
            ),
            // By a key: its place among the results in the same order as the page's.
            Some(k) => format!(
                "SELECT i FROM (SELECT m.id, row_number() OVER (ORDER BY {k}, m.date DESC, m.id DESC) - 1 AS i
                                FROM messages m WHERE {scope} AND ?3 IS NOT NULL AND ?4 IS NOT NULL)
                 WHERE id = ?{n}"
            ),
        };
        let db = self.rdb();
        Ok(db.query_row(&sql, rusqlite::params_from_iter(args.iter().map(|b| b.as_ref())), |r| r.get(0)).optional()?)
    }

    /// Quick search over sender, recipients, subject and the text of messages whose body is
    /// here (see `crate::search`), newest first.
    /// `folder_id` restricts to one folder; otherwise the whole account; `account_id` None:
    /// every account.
    pub fn search(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage> {
        self.search_with(account_id, folder_id, query, fields, &ListFilter::default(), ListSort::Received, offset, limit)
    }

    /// `search`, of only the mail `filter` shows, in `sort`'s order (newest first within each
    /// sender, recipient or size).
    #[allow(clippy::too_many_arguments)]
    pub fn search_with(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &ListFilter,
        sort: ListSort,
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage> {
        let order = match sort.key_sql() {
            None => "m.date DESC, m.id DESC".to_string(),
            Some(k) => format!("{k}, m.date DESC, m.id DESC"),
        };
        let account_id = account_id.into();
        let Some((scope, args)) = self.search_scope(account_id, folder_id, query, fields, filter, limit, offset)? else {
            return Ok(MessagePage { total: 0, messages: vec![], hidden_trash: 0 });
        };
        // The same search with Trash and Spam, for counting what's only there (see below).
        let search_args = if filter.hide_trash && folder_id.is_none() && offset == 0 && limit > 0 {
            let all = ListFilter { hide_trash: false, ..filter.clone() };
            self.search_scope(account_id, folder_id, query, fields, &all, limit, offset)?
        } else {
            None
        };
        let db = self.rdb();
        let from = "messages m";
        let total: u32 = {
            // Same numbering as the page query; ?3/?4 are unused here but keep positions aligned.
            let sql = format!("SELECT count(*) FROM {from} WHERE {scope} AND ?3 IS NOT NULL AND ?4 IS NOT NULL");
            db.query_row(&sql, rusqlite::params_from_iter(args.iter().map(|b| b.as_ref())), |r| r.get(0))?
        };
        // What it left out: found only in Trash or Spam. With the first page only (a count with
        // no page, as a saved search's badge, doesn't show it).
        let hidden_trash: u32 = match (filter.hide_trash && folder_id.is_none() && offset == 0 && limit > 0, &search_args) {
            (true, Some((all, all_args))) => db.query_row(
                &format!("SELECT count(*) FROM {from} WHERE {all} AND NOT {OUTSIDE_TRASH} AND ?3 IS NOT NULL AND ?4 IS NOT NULL"),
                rusqlite::params_from_iter(all_args.iter().map(|b| b.as_ref())),
                |r| r.get(0),
            )?,
            _ => 0,
        };
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, coalesce(?2, {RESULT_FOLDER}, 0),
                    m.subject, m.from_name, m.from_addr, m.date, m.snippet, m.flags,
                    m.has_attachments, m.has_body, m.keywords,
                    {SEND_STATE}, m.draft_id, m.size, m.to_addrs,
                    m.from_vouched IS 1, m.sender_auth IS 3
             FROM {from} WHERE {scope} ORDER BY {order} LIMIT ?3 OFFSET ?4"
        ))?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args.iter().map(|b| b.as_ref())), placed_summary)?;
        Ok(MessagePage { total, messages: rows.collect::<rusqlite::Result<_>>()?, hidden_trash })
    }

    /// A message's sender: (account, name, address). For one of our own, the newest someone else
    /// in its conversation (if any), as that's whom it's with.
    pub fn sender_of(&self, message_id: i64) -> Result<Option<(i64, String, String)>> {
        let db = self.rdb();
        let Some((account_id, mut name, mut addr, thread_id)): Option<(i64, String, String, Option<i64>)> = db
            .query_row(
                "SELECT account_id, from_name, from_addr, thread_id FROM messages WHERE id=?1",
                [message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let me: String =
            db.query_row("SELECT email FROM accounts WHERE id=?1", [account_id], |r| r.get(0)).optional()?.unwrap_or_default();
        if addr.eq_ignore_ascii_case(&me) {
            if let Some(t) = thread_id {
                if let Some((n, a)) = db
                    .query_row(
                        "SELECT from_name, from_addr FROM messages WHERE thread_id=?1 AND lower(from_addr) <> lower(?2)
                         ORDER BY date DESC LIMIT 1",
                        params![t, me],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
                {
                    (name, addr) = (n, a);
                }
            }
        }
        Ok(Some((account_id, name, addr)))
    }

    /// The messages from `addr` (any case) in an account, newest first, each in its most specific
    /// folder (as search reports them), leaving out what's only in Trash or Spam. Named as on
    /// the newest of them (else `name`).
    pub fn messages_from(&self, account_id: i64, name: &str, addr: &str, offset: u32, limit: u32) -> Result<SenderPage> {
        let db = self.rdb();
        let scope = "m.account_id = ?1 AND lower(m.from_addr) = lower(?2)
             AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                         WHERE e.message_id = m.id AND coalesce(f.role, '') NOT IN ('trash', 'junk'))";
        let total: u32 = db.query_row(&format!("SELECT count(*) FROM messages m WHERE {scope}"), params![account_id, addr], |r| r.get(0))?;
        let newest: Option<String> = db
            .query_row(
                &format!("SELECT m.from_name FROM messages m WHERE {scope} AND m.from_name <> '' ORDER BY m.date DESC LIMIT 1"),
                params![account_id, addr],
                |r| r.get(0),
            )
            .optional()?;
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, coalesce((SELECT e.folder_id FROM entries e JOIN folders f ON f.id = e.folder_id
                        WHERE e.message_id = m.id
                        ORDER BY CASE f.role WHEN 'inbox' THEN 0 WHEN 'all' THEN 3
                                 WHEN 'trash' THEN 4 WHEN 'junk' THEN 4 ELSE 1 END LIMIT 1), 0),
                    m.subject, m.from_name, m.from_addr, m.date, m.snippet, m.flags,
                    m.has_attachments, m.has_body, m.keywords,
                    {SEND_STATE}, m.draft_id, m.size, m.to_addrs,
                    m.from_vouched IS 1, m.sender_auth IS 3
             FROM messages m WHERE {scope} ORDER BY m.date DESC, m.id DESC LIMIT ?3 OFFSET ?4"
        ))?;
        let messages = stmt
            .query_map(params![account_id, addr, limit, offset], placed_summary)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(SenderPage { account_id, name: newest.unwrap_or_else(|| name.to_string()), addr: addr.to_string(), total, messages })
    }

    /// [`Store::messages_from`] the sender of `message_id` ([`Store::sender_of`]).
    pub fn sender_messages(&self, message_id: i64, offset: u32, limit: u32) -> Result<Option<SenderPage>> {
        let Some((account_id, name, addr)) = self.sender_of(message_id)? else { return Ok(None) };
        Ok(Some(self.messages_from(account_id, &name, &addr, offset, limit)?))
    }

    /// Position of a message (`threaded` = false) or conversation (`threaded` = true, `id` is a
    /// thread id) in the folder's list, using exactly the list queries' ordering; None if it
    /// isn't in the folder. Lets the UI open a remembered item and scroll to it at any depth.
    pub fn index_of(&self, folder_id: i64, id: i64, threaded: bool) -> Result<Option<u32>> {
        self.index_of_by(folder_id, id, threaded, ListSort::Received, &ListFilter::default())
    }

    /// [`Store::index_of`] in a list sorted by `sort` (conversations are only ever by date).
    pub fn index_of_by(&self, folder_id: i64, id: i64, threaded: bool, sort: ListSort, filter: &ListFilter) -> Result<Option<u32>> {
        let db = self.rdb();
        let f = filter.sql(threaded);
        if let (false, Some(k)) = (threaded, sort.key_sql()) {
            // list_messages_by: ORDER BY key, e.date DESC, e.message_id DESC
            let at: Option<(rusqlite::types::Value, i64)> = db
                .query_row(
                    &format!(
                        "SELECT {k}, e.date FROM entries e JOIN messages m ON m.id = e.message_id
                         WHERE e.folder_id=?1 AND e.message_id=?2{f}"
                    ),
                    params![folder_id, id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((key, d)) = at else { return Ok(None) };
            return Ok(Some(db.query_row(
                &format!(
                    "SELECT count(*) FROM (SELECT {k} AS k, e.date AS d, e.message_id AS id
                       FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f})
                     WHERE k < ?2 OR (k = ?2 AND (d > ?3 OR (d = ?3 AND id > ?4)))"
                ),
                params![folder_id, key, d, id],
                |r| r.get(0),
            )?));
        }
        if threaded {
            let from = thread_rows_from(filter);
            let newest: Option<i64> = db.query_row(
                &format!("SELECT max(e.date) FROM {from} AND e.thread_id=?2"),
                params![folder_id, id],
                |r| r.get(0),
            )?;
            let Some(d) = newest else { return Ok(None) };
            // list_threads: ORDER BY max(date) DESC, thread_id DESC
            Ok(Some(db.query_row(
                &format!(
                    "SELECT count(*) FROM (SELECT e.thread_id AS t, max(e.date) AS d FROM {from}
                     GROUP BY e.thread_id) WHERE d > ?2 OR (d = ?2 AND t > ?3)"
                ),
                params![folder_id, d, id],
                |r| r.get(0),
            )?))
        } else if f.is_empty() {
            let date: Option<i64> = db
                .query_row("SELECT date FROM entries WHERE folder_id=?1 AND message_id=?2", params![folder_id, id], |r| r.get(0))
                .optional()?;
            let Some(d) = date else { return Ok(None) };
            // list_messages: ORDER BY e.date DESC, e.message_id DESC
            Ok(Some(db.query_row(
                "SELECT count(*) FROM entries WHERE folder_id=?1 AND (date > ?2 OR (date = ?2 AND message_id > ?3))",
                params![folder_id, d, id],
                |r| r.get(0),
            )?))
        } else {
            let date: Option<i64> = db
                .query_row(
                    &format!("SELECT e.date FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1 AND e.message_id=?2{f}"),
                    params![folder_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(d) = date else { return Ok(None) };
            Ok(Some(db.query_row(
                &format!(
                    "SELECT count(*) FROM entries e JOIN messages m ON m.id = e.message_id
                     WHERE e.folder_id=?1{f} AND (e.date > ?2 OR (e.date = ?2 AND e.message_id > ?3))"
                ),
                params![folder_id, d, id],
                |r| r.get(0),
            )?))
        }
    }

    /// The first unread item (message, or conversation with an unread message here) below `after`
    /// in the list's order, wrapping to the top; with its index. None if nothing is unread.
    pub fn next_unread(&self, folder_id: i64, after: Option<i64>, threaded: bool, back: bool) -> Result<Option<(i64, u32)>> {
        self.next_unread_by(folder_id, after, threaded, back, ListSort::Received, &ListFilter::default())
    }

    /// [`Store::next_unread`] in a list sorted by `sort` (conversations are only ever by date).
    pub fn next_unread_by(
        &self,
        folder_id: i64,
        after: Option<i64>,
        threaded: bool,
        back: bool,
        sort: ListSort,
        filter: &ListFilter,
    ) -> Result<Option<(i64, u32)>> {
        let sort = if threaded { ListSort::Received } else { sort };
        // Unread ones pass any filter but "read only" (where there are none, but the kept one).
        if filter.read == Some(true) {
            return Ok(None);
        }
        let f = filter.sql(threaded);
        if let Some(k) = sort.key_sql() {
            return self.next_unread_keyed(folder_id, after, back, k, sort, filter);
        }
        let found: Option<i64> = {
            let db = self.rdb();
            // The unread rows with their list sort key (date DESC, id DESC); `?2`/`?3` = position.
            // Conversations: only those holding unread mail get their newest date computed
            // (~50 ms on a 113k-message folder, vs ~220 ms grouping every conversation).
            let rows = if threaded && f.is_empty() {
                "SELECT t.thread_id AS id,
                        (SELECT max(x.date) FROM entries x WHERE x.folder_id = ?1 AND x.thread_id = t.thread_id) AS d
                 FROM (SELECT DISTINCT e.thread_id FROM entries e JOIN messages m ON m.id = e.message_id
                       WHERE e.folder_id = ?1 AND (m.flags & 1) = 0) t"
                    .to_string()
            } else if threaded {
                // Placed by the newest of their messages the filter lets through.
                format!(
                    "SELECT t.thread_id AS id,
                            (SELECT max(e.date) FROM entries e JOIN messages m ON m.id = e.message_id
                             WHERE e.folder_id = ?1 AND e.thread_id = t.thread_id{f}) AS d
                     FROM (SELECT DISTINCT e.thread_id FROM entries e JOIN messages m ON m.id = e.message_id
                           WHERE e.folder_id = ?1 AND (m.flags & 1) = 0{f}) t"
                )
            } else {
                format!(
                    "SELECT e.message_id AS id, e.date AS d
                     FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id = ?1 AND (m.flags & 1) = 0{f}"
                )
            };
            let thread_from = thread_rows_from(filter);
            let pos: Option<i64> = match after {
                Some(id) if threaded => db.query_row(
                    &format!("SELECT max(e.date) FROM {thread_from} AND e.thread_id=?2"),
                    params![folder_id, id],
                    |r| r.get(0),
                )?,
                Some(id) => db
                    .query_row("SELECT date FROM entries WHERE folder_id=?1 AND message_id=?2", params![folder_id, id], |r| r.get(0))
                    .optional()?,
                None => None,
            };
            // `back`: the nearest one above instead (wrapping to the bottom).
            let first = |past: bool| -> Result<Option<i64>> {
                let cond = match (past, back) {
                    (false, _) => "",
                    (true, false) => "WHERE d < ?2 OR (d = ?2 AND id < ?3)",
                    (true, true) => "WHERE d > ?2 OR (d = ?2 AND id > ?3)",
                };
                let order = if back { "ASC" } else { "DESC" };
                let sql = format!("SELECT id FROM ({rows}) {cond} ORDER BY d {order}, id {order} LIMIT 1");
                let mut stmt = db.prepare_cached(&sql)?;
                Ok(if past {
                    stmt.query_row(params![folder_id, pos, after], |r| r.get(0)).optional()?
                } else {
                    stmt.query_row(params![folder_id], |r| r.get(0)).optional()?
                })
            };
            match pos {
                Some(_) => match first(true)? {
                    Some(id) => Some(id),
                    None => first(false)?,
                },
                None => first(false)?,
            }
        };
        let Some(id) = found else { return Ok(None) };
        Ok(self.index_of_by(folder_id, id, threaded, ListSort::Received, filter)?.map(|i| (id, i)))
    }

    /// next_unread in a message list sorted by key `k` (SQL), then newest first.
    fn next_unread_keyed(
        &self,
        folder_id: i64,
        after: Option<i64>,
        back: bool,
        k: &str,
        sort: ListSort,
        filter: &ListFilter,
    ) -> Result<Option<(i64, u32)>> {
        let f = filter.sql(false);
        let found: Option<i64> = {
            let db = self.rdb();
            let rows = format!(
                "SELECT e.message_id AS id, {k} AS k, e.date AS d
                 FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id = ?1 AND (m.flags & 1) = 0{f}"
            );
            let pos: Option<(rusqlite::types::Value, i64)> = match after {
                Some(id) => db
                    .query_row(
                        &format!(
                            "SELECT {k}, e.date FROM entries e JOIN messages m ON m.id = e.message_id
                             WHERE e.folder_id=?1 AND e.message_id=?2"
                        ),
                        params![folder_id, id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?,
                None => None,
            };
            // Order: k ASC, d DESC, id DESC; `back` walks it the other way.
            let order = if back { "k DESC, d ASC, id ASC" } else { "k ASC, d DESC, id DESC" };
            let first = |past: bool| -> Result<Option<i64>> {
                let cond = match (past, back) {
                    (false, _) => "",
                    (true, false) => "WHERE k > ?4 OR (k = ?4 AND (d < ?2 OR (d = ?2 AND id < ?3)))",
                    (true, true) => "WHERE k < ?4 OR (k = ?4 AND (d > ?2 OR (d = ?2 AND id > ?3)))",
                };
                let sql = format!("SELECT id FROM ({rows}) {cond} ORDER BY {order} LIMIT 1");
                let mut stmt = db.prepare_cached(&sql)?;
                Ok(match (&pos, past) {
                    (Some((key, d)), true) => stmt.query_row(params![folder_id, d, after, key], |r| r.get(0)).optional()?,
                    _ => stmt.query_row(params![folder_id], |r| r.get(0)).optional()?,
                })
            };
            match pos {
                Some(_) => match first(true)? {
                    Some(id) => Some(id),
                    None => first(false)?,
                },
                None => first(false)?,
            }
        };
        let Some(id) = found else { return Ok(None) };
        Ok(self.index_of_by(folder_id, id, false, sort, filter)?.map(|i| (id, i)))
    }

    /// The groups of a folder's list, in its order; their counts add up to the list's rows.
    /// Sorted by date, `bounds` (Unix seconds, newest first) split it into periods: one count
    /// per period (`date >= bounds[0]`, then each below the one before), the last for what's
    /// older than every bound. Conversations go by their newest message here. Sorted by sender or
    /// recipient (messages only), one group per sender / recipient, labelled as shown.
    pub fn list_groups(&self, folder_id: i64, threaded: bool, sort: ListSort, filter: &ListFilter, bounds: &[i64]) -> Result<Vec<ListGroup>> {
        let db = self.rdb();
        let f = filter.sql(threaded);
        match (threaded, sort) {
            (true, _) | (_, ListSort::Received) => {
                let sql = match (threaded, f.is_empty()) {
                    (true, _) => format!("SELECT max(e.date) FROM {} GROUP BY e.thread_id", thread_rows_from(filter)),
                    (false, true) => "SELECT date FROM entries WHERE folder_id=?1".to_string(),
                    (false, false) => {
                        format!("SELECT e.date FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f}")
                    }
                };
                let mut counts = vec![0u32; bounds.len() + 1];
                let mut stmt = db.prepare_cached(&sql)?;
                let mut rows = stmt.query([folder_id])?;
                while let Some(r) = rows.next()? {
                    let d: i64 = r.get(0)?;
                    counts[bounds.partition_point(|&b| b > d)] += 1;
                }
                Ok(counts.into_iter().map(|count| ListGroup { label: None, count }).collect())
            }
            (false, ListSort::Size) => {
                let mut counts = [0u32; crate::sort::SIZE_RANGES.len()];
                let mut stmt = db.prepare_cached(&format!(
                    "SELECT m.size FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f}"
                ))?;
                let mut rows = stmt.query([folder_id])?;
                while let Some(r) = rows.next()? {
                    counts[crate::sort::size_range(r.get(0)?)] += 1;
                }
                Ok(counts
                    .into_iter()
                    .zip(crate::sort::SIZE_RANGES)
                    .filter(|(count, _)| *count > 0)
                    .map(|(count, (_, label))| ListGroup { label: Some(label.to_string()), count })
                    .collect())
            }
            (false, ListSort::From | ListSort::To) => {
                let k = sort.key_sql().unwrap_or_default();
                // The label comes from the group's newest message (bare columns go with max()).
                let mut stmt = db.prepare_cached(&format!(
                    "SELECT {k} AS k, m.from_name, m.from_addr, m.to_addrs, max(e.date), count(*)
                     FROM entries e JOIN messages m ON m.id = e.message_id WHERE e.folder_id=?1{f}
                     GROUP BY k ORDER BY k"
                ))?;
                let rows = stmt.query_map([folder_id], |r| {
                    let key: String = r.get(0)?;
                    let (name, addr, to): (String, String, String) = (r.get(1)?, r.get(2)?, r.get(3)?);
                    let shown = if key == crate::sort::NOBODY {
                        String::new()
                    } else if sort == ListSort::From {
                        crate::sort::sender_shown(&name, &addr).to_string()
                    } else {
                        crate::sort::recipient_shown(&to)
                    };
                    Ok(ListGroup { label: Some(shown), count: r.get(5)? })
                })?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            }
        }
    }

    /// Where mail from these messages' senders is kept: (folder, how many of theirs), most
    /// first. The Move list puts those folders on top.
    pub fn sender_folder_counts(&self, message_ids: &[i64]) -> Result<Vec<(i64, u32)>> {
        let db = self.rdb();
        let mut senders: Vec<(i64, String)> = Vec::new();
        let mut stmt = db.prepare_cached("SELECT account_id, lower(from_addr) FROM messages WHERE id=?1")?;
        for &id in message_ids.iter().take(200) {
            if let Some(s) = stmt.query_row([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional()?
                && !s.1.is_empty()
                && !senders.contains(&s)
            {
                senders.push(s);
            }
        }
        let Some(&(account_id, _)) = senders.first() else { return Ok(vec![]) };
        let addrs: Vec<String> = senders.into_iter().filter(|s| s.0 == account_id).map(|s| s.1).take(50).collect();
        let marks = vec!["?"; addrs.len()].join(",");
        let mut stmt = db.prepare(&format!(
            "SELECT e.folder_id, count(*) AS n FROM messages m JOIN entries e ON e.message_id = m.id
             WHERE m.account_id = {account_id} AND lower(m.from_addr) IN ({marks})
             GROUP BY e.folder_id ORDER BY n DESC"
        ))?;
        Ok(stmt.query_map(rusqlite::params_from_iter(addrs.iter()), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// A domain's kept picture: Some((icon or None for "has none", when looked up)).
    pub fn sender_icon(&self, domain: &str) -> Result<Option<(Option<crate::icons::Icon>, i64)>> {
        let db = self.rdb();
        Ok(db
            .query_row("SELECT mime, data, fetched FROM sender_icons WHERE domain=?1", [domain], |r| {
                let mime: Option<String> = r.get(0)?;
                let data: Option<Vec<u8>> = r.get(1)?;
                Ok((mime.zip(data).map(|(mime, data)| crate::icons::Icon { mime, data }), r.get(2)?))
            })
            .optional()?)
    }

    pub fn save_sender_icon(&self, domain: &str, icon: Option<&crate::icons::Icon>, fetched: i64) -> Result<()> {
        self.db().execute(
            "INSERT OR REPLACE INTO sender_icons (domain, mime, data, fetched) VALUES (?1, ?2, ?3, ?4)",
            params![domain, icon.map(|i| i.mime.as_str()), icon.map(|i| i.data.as_slice()), fetched],
        )?;
        Ok(())
    }

    /// A folder's name as shown (its path, "/"-joined), for AI apps' answers.
    pub fn folder_name(&self, folder_id: i64) -> Result<Option<String>> {
        let db = self.rdb();
        let path: Option<String> = db.query_row("SELECT path FROM folders WHERE id=?1", [folder_id], |r| r.get(0)).optional()?;
        Ok(path.map(|p| serde_json::from_str::<Vec<String>>(&p).map(|v| v.join("/")).unwrap_or(p)))
    }

    /// The local draft a message is the copy in Drafts of, if it is one.
    pub fn message_draft(&self, id: i64) -> Result<Option<i64>> {
        let db = self.rdb();
        Ok(db.query_row("SELECT draft_id FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?.flatten())
    }

    pub fn message_subject(&self, id: i64) -> Result<Option<String>> {
        let db = self.rdb();
        Ok(db.query_row("SELECT subject FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?)
    }

    /// The list's rows (message ids, or conversation ids with `threaded`) from `offset` on, in
    /// the order `list_messages_by` / `list_threads_filtered` show them: what a ⇧-click range
    /// or Select All covers, most of it not loaded.
    pub fn list_item_ids(&self, folder_id: i64, threaded: bool, sort: ListSort, filter: &ListFilter, offset: u32, limit: u32) -> Result<Vec<i64>> {
        let db = self.rdb();
        let sql = if threaded {
            format!(
                "SELECT e.thread_id, max(e.date) AS d FROM {} GROUP BY e.thread_id
                 ORDER BY d DESC, e.thread_id DESC LIMIT ?2 OFFSET ?3",
                thread_rows_from(filter)
            )
        } else {
            let order = match sort.key_sql() {
                None => "e.date DESC, e.message_id DESC".to_string(),
                Some(k) => format!("{k}, e.date DESC, e.message_id DESC"),
            };
            format!(
                "SELECT e.message_id FROM entries e JOIN messages m ON m.id = e.message_id
                 WHERE e.folder_id=?1{} ORDER BY {order} LIMIT ?2 OFFSET ?3",
                filter.sql(false)
            )
        };
        let mut stmt = db.prepare_cached(&sql)?;
        Ok(stmt.query_map(params![folder_id, limit, offset], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// The messages behind a list's rows (`items`: message ids, or conversation ids with
    /// `threaded`: their messages in this folder), with what the actions need: (id, flags,
    /// keywords, size, subject).
    pub fn selection_messages(&self, folder_id: i64, items: &[i64], threaded: bool) -> Result<Vec<(i64, i64, String, i64, String)>> {
        let db = self.rdb();
        let mut out = Vec::with_capacity(items.len());
        for chunk in items.chunks(500) {
            let marks = vec!["?"; chunk.len()].join(",");
            let sql = if threaded {
                format!(
                    "SELECT m.id, m.flags, m.keywords, m.size, m.subject FROM entries e JOIN messages m ON m.id = e.message_id
                     WHERE e.folder_id = {folder_id} AND e.thread_id IN ({marks}) ORDER BY e.date DESC, m.id DESC"
                )
            } else {
                format!(
                    "SELECT m.id, m.flags, m.keywords, m.size, m.subject FROM entries e JOIN messages m ON m.id = e.message_id
                     WHERE e.folder_id = {folder_id} AND e.message_id IN ({marks}) ORDER BY e.date DESC, m.id DESC"
                )
            };
            let mut stmt = db.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
            for r in rows {
                out.push(r?);
            }
        }
        Ok(out)
    }

    /// The unread messages in a folder (Mark all as read).
    pub fn unread_in_folder(&self, folder_id: i64) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT e.message_id FROM entries e JOIN messages m ON m.id = e.message_id
             WHERE e.folder_id=?1 AND (m.flags & 1) = 0",
        )?;
        Ok(stmt.query_map([folder_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Every message in a folder (emptying Trash or Spam).
    pub fn all_in_folder(&self, folder_id: i64) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1")?;
        Ok(stmt.query_map([folder_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Whether message `id` is still in `folder_id`, or (with `None`) still exists at all.
    pub fn message_in_folder(&self, id: i64, folder_id: Option<i64>) -> Result<bool> {
        let db = self.rdb();
        Ok(match folder_id {
            Some(f) => db
                .prepare_cached("SELECT 1 FROM entries WHERE message_id=?1 AND folder_id=?2")?
                .exists(params![id, f])?,
            None => db.prepare_cached("SELECT 1 FROM messages WHERE id=?1")?.exists([id])?,
        })
    }

    pub fn message_ids_for_uids(&self, folder_id: i64, uids: &[u32]) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND uid=?2")?;
        let mut out = Vec::with_capacity(uids.len());
        for uid in uids {
            if let Some(id) = stmt.query_row(params![folder_id, uid], |r| r.get(0)).optional()? {
                out.push(id);
            }
        }
        Ok(out)
    }

    /// [`Self::message_ids_for_uids`] for copies addressed by remote id.
    pub fn message_ids_for_remote_ids(&self, folder_id: i64, ids: &[&str]) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT message_id FROM entries WHERE folder_id=?1 AND remote_id=?2")?;
        let mut out = Vec::with_capacity(ids.len());
        for rid in ids {
            if let Some(id) = stmt.query_row(params![folder_id, rid], |r| r.get(0)).optional()? {
                out.push(id);
            }
        }
        Ok(out)
    }

    /// Of these messages, the unread ones (in the order given), for new-mail notifications.
    pub fn unread_new_messages(&self, ids: &[i64]) -> Result<Vec<NewMessage>> {
        let db = self.rdb();
        let mut stmt =
            db.prepare_cached("SELECT from_name, from_addr, subject, flags FROM messages WHERE id=?1")?;
        let mut out = Vec::new();
        for &id in ids {
            let row = stmt
                .query_row([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?)))
                .optional()?;
            if let Some((from_name, from_addr, subject, f)) = row
                && f & flags::SEEN == 0
            {
                out.push(NewMessage { id, from_name, from_addr, subject });
            }
        }
        Ok(out)
    }

    pub fn message_account(&self, id: i64) -> Result<Option<i64>> {
        Ok(self
            .rdb()
            .query_row("SELECT account_id FROM messages WHERE id=?1", [id], |r| r.get(0))
            .optional()?)
    }

    /// Whether the message is only here: the server doesn't have it, or not that we know.
    pub fn is_local_copy(&self, id: i64) -> Result<bool> {
        Ok(self.rdb().query_row("SELECT local_copy FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?.unwrap_or(false))
    }

    /// The message here that `id` answers (its In-Reply-To).
    pub fn answered_by(&self, id: i64) -> Result<Option<i64>> {
        let db = self.rdb();
        let row: Option<(i64, Option<String>)> =
            db.query_row("SELECT account_id, in_reply_to FROM messages WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let Some((account_id, Some(reply_to))) = row else { return Ok(None) };
        let Some(first) = reply_to.split_whitespace().next() else { return Ok(None) };
        Ok(db
            .query_row("SELECT id FROM messages WHERE account_id=?1 AND message_id=?2 ORDER BY id LIMIT 1", params![account_id, first.trim_matches(['<', '>'])], |r| r.get(0))
            .optional()?)
    }

    pub fn message_date(&self, id: i64) -> Result<i64> {
        Ok(self.rdb().query_row("SELECT date FROM messages WHERE id=?1", [id], |r| r.get(0))?)
    }

    pub fn folders_of_message(&self, id: i64) -> Result<Vec<i64>> {
        let db = self.db();
        let mut stmt = db.prepare_cached("SELECT folder_id FROM entries WHERE message_id=?1")?;
        let rows = stmt.query_map([id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Where to download a body from, over IMAP (a copy with a UID) or from a service (one with
    /// its id): `by`. Prefers `preferred_folder` (e.g. Gmail's All Mail).
    pub fn body_location(&self, id: i64, preferred_folder: Option<i64>, by: AddressKind) -> Result<Option<BodyLocation>> {
        let has = match by {
            AddressKind::Uid => "e.uid IS NOT NULL",
            AddressKind::RemoteId => "e.remote_id IS NOT NULL",
        };
        Ok(self
            .db()
            .query_row(
                &format!(
                    "SELECT e.message_id, e.folder_id, f.raw_name, coalesce(e.uid, 0), m.size, e.remote_id
                     FROM entries e JOIN folders f ON f.id=e.folder_id JOIN messages m ON m.id=e.message_id
                     WHERE e.message_id=?1 AND {has}
                     ORDER BY (e.folder_id = ?2) DESC LIMIT 1"
                ),
                params![id, preferred_folder.unwrap_or(-1)],
                |r| {
                    Ok(BodyLocation {
                        message_id: r.get(0)?,
                        folder_id: r.get(1)?,
                        raw_name: r.get(2)?,
                        uid: r.get(3)?,
                        size: r.get(4)?,
                        remote_id: r.get(5)?,
                    })
                },
            )
            .optional()?)
    }

    /// How the account signs in.
    pub fn set_account_auth(&self, account_id: i64, auth: AuthKind) -> Result<()> {
        self.db().execute("UPDATE accounts SET auth=?2 WHERE id=?1", params![account_id, auth.as_str()])?;
        Ok(())
    }

    /// The account's IMAP server. Another host is another mailbox, whatever its UIDVALIDITY
    /// says: every folder is synced again from the start.
    pub fn set_imap_server(&self, account_id: i64, host: &str, port: u16) -> Result<()> {
        let old: String = self.rdb().query_row("SELECT imap_host FROM accounts WHERE id=?1", [account_id], |r| r.get(0))?;
        self.db().execute("UPDATE accounts SET imap_host=?2, imap_port=?3 WHERE id=?1", params![account_id, host, port])?;
        if !old.eq_ignore_ascii_case(host) {
            self.addresses_changed(account_id)?;
        }
        Ok(())
    }

    /// Every address stored for the account's mail means nothing now: it's on another server, or
    /// it goes through IMAP instead of a service (Microsoft Graph), or the other way round. As for
    /// a UIDVALIDITY change, each folder syncs again from the start: its copies go, their messages
    /// stay (bodies too) and come back by identity with their new addresses. So a copy is never
    /// addressed both ways, nor kept twice.
    pub fn addresses_changed(&self, account_id: i64) -> Result<()> {
        for f in self.folders(account_id)? {
            self.reset_folder(f.id)?;
        }
        Ok(())
    }

    /// The account's own SMTP server; `None` falls back to the default for its IMAP server.
    pub fn set_smtp_server(&self, account_id: i64, server: Option<(&str, u16)>) -> Result<()> {
        self.db().execute(
            "UPDATE accounts SET smtp_host=?2, smtp_port=?3 WHERE id=?1",
            params![account_id, server.map(|s| s.0), server.map(|s| s.1)],
        )?;
        Ok(())
    }

    /// Whether `account_id` downloads whole messages, attachments included (offline use).
    pub fn keeps_attachments(&self, account_id: i64) -> Result<bool> {
        Ok(self
            .rdb()
            .query_row("SELECT keep_attachments FROM accounts WHERE id=?1", [account_id], |r| r.get(0))
            .optional()?
            .unwrap_or(false))
    }

    /// Every account's other addresses, each account's in the order added.
    pub fn identities(&self) -> Result<Vec<crate::identities::Identity>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT id, account_id, email, name, new_sig, reply_sig, is_default, new_none, reply_none FROM identities ORDER BY account_id, id",
        )?;
        // None chosen reads as signature 0 (`Identity::new_signature_id`).
        let sig = |id: Option<i64>, none: bool| if none { Some(0) } else { id };
        let rows = stmt.query_map([], |r| {
            Ok(crate::identities::Identity {
                id: r.get(0)?,
                account_id: r.get(1)?,
                email: r.get(2)?,
                name: r.get(3)?,
                new_signature_id: sig(r.get(4)?, r.get(7)?),
                reply_signature_id: sig(r.get(5)?, r.get(8)?),
                is_default: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Add (`id` 0) or change an identity, already checked. Returns its id. As the default, the
    /// account's others stop being it.
    pub fn save_identity(&self, i: &crate::identities::Identity) -> Result<i64> {
        let mut db = self.db();
        let tx = db.transaction()?;
        // Signature 0 (None chosen) is stored as its flag: the columns name real signatures.
        let sig = |id: Option<i64>| (id.filter(|&id| id != 0), id == Some(0));
        let (new_sig, new_none) = sig(i.new_signature_id);
        let (reply_sig, reply_none) = sig(i.reply_signature_id);
        let id = if i.id == 0 {
            tx.execute(
                "INSERT INTO identities (account_id, email, name, new_sig, reply_sig, is_default, new_none, reply_none)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![i.account_id, i.email, i.name, new_sig, reply_sig, i.is_default, new_none, reply_none],
            )?;
            tx.last_insert_rowid()
        } else {
            tx.execute(
                "UPDATE identities SET email=?2, name=?3, new_sig=?4, reply_sig=?5, is_default=?6, new_none=?8, reply_none=?9
                 WHERE id=?1 AND account_id=?7",
                params![i.id, i.email, i.name, new_sig, reply_sig, i.is_default, i.account_id, new_none, reply_none],
            )?;
            i.id
        };
        if i.is_default {
            tx.execute("UPDATE identities SET is_default=0 WHERE account_id=?1 AND id<>?2", params![i.account_id, id])?;
        }
        tx.commit()?;
        Ok(id)
    }

    pub fn delete_identity(&self, id: i64) -> Result<()> {
        self.db().execute("DELETE FROM identities WHERE id=?1", [id])?;
        Ok(())
    }

    pub fn set_display_name(&self, account_id: i64, name: &str) -> Result<()> {
        self.db().execute("UPDATE accounts SET display_name=?2 WHERE id=?1", params![account_id, name])?;
        Ok(())
    }

    /// Its server keeps keywords of our own (seen at its first sync).
    pub fn account_keeps_keywords(&self, account_id: i64) -> Result<bool> {
        Ok(self
            .rdb()
            .prepare_cached("SELECT coalesce(keywords, 0) = 1 FROM accounts WHERE id=?1")?
            .query_row([account_id], |r| r.get(0))
            .optional()?
            .unwrap_or(false))
    }

    pub fn account_uses_graph(&self, account_id: i64) -> Result<bool> {
        Ok(self
            .rdb()
            .prepare_cached("SELECT coalesce(graph, 0) FROM accounts WHERE id=?1")?
            .query_row([account_id], |r| r.get(0))
            .optional()?
            .unwrap_or(false))
    }

    /// An account's messages for an export: (message id, UID or 0 while unknown, date) per
    /// folder id, newest last.
    pub fn export_entries(&self, account_id: i64) -> Result<Vec<(i64, Vec<(i64, u32, i64)>)>> {
        let db = self.rdb();
        let mut stmt = db.prepare(
            "SELECT e.folder_id, e.message_id, coalesce(e.uid, 0), e.date
             FROM entries e JOIN folders f ON f.id = e.folder_id
             WHERE f.account_id=?1 AND f.selectable=1
             ORDER BY e.folder_id, e.date, e.message_id",
        )?;
        let mut out: Vec<(i64, Vec<(i64, u32, i64)>)> = Vec::new();
        for row in stmt.query_map([account_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, u32>(2)?, r.get::<_, i64>(3)?)))? {
            let (f, m, uid, date) = row?;
            match out.last_mut() {
                Some((last, list)) if *last == f => list.push((m, uid, date)),
                _ => out.push((f, vec![(m, uid, date)])),
            }
        }
        Ok(out)
    }

    /// Whether the message is here whole: a body stored, with no attachment left on the server.
    pub fn stored_whole(&self, id: i64) -> Result<bool> {
        let omitted = self.omitted(id)?;
        if omitted.as_deref().is_some_and(|o| !o.trim().is_empty() && o.trim() != "[]") {
            return Ok(false);
        }
        let bodies = self.read_bodies();
        Ok(bodies.prepare_cached("SELECT 1 FROM bodies WHERE message_id=?1")?.exists([id])?)
    }

    /// For the export dialog: (messages, of which not here whole, their size in bytes).
    pub fn export_plan(&self, account_id: i64) -> Result<(u32, u32, u64)> {
        let ids: Vec<(i64, i64)> = {
            let db = self.rdb();
            let mut stmt = db.prepare(
                "SELECT DISTINCT m.id, m.size FROM messages m JOIN entries e ON e.message_id = m.id
                 JOIN folders f ON f.id = e.folder_id WHERE f.account_id=?1 AND f.selectable=1",
            )?;
            stmt.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?
        };
        let (mut missing, mut bytes) = (0u32, 0u64);
        for (id, size) in &ids {
            if !self.stored_whole(*id)? {
                missing += 1;
                bytes += (*size).max(0) as u64;
            }
        }
        Ok((ids.len() as u32, missing, bytes))
    }

    /// Save `email` as a shared mailbox of `parent` (a Microsoft account opened with its sign-in),
    /// all at once: `None`, and nothing saved, if `parent` is gone or `email` is already an account.
    pub fn insert_shared_account(&self, email: &str, parent: i64, host: &str, port: u16) -> Result<Option<i64>> {
        let db = self.db();
        let added = db.execute(
            "INSERT INTO accounts (email, display_name, provider, imap_host, imap_port, auth, shared_of)
             SELECT ?1, ?1, ?2, ?3, ?4, ?5, ?6
             WHERE EXISTS (SELECT 1 FROM accounts WHERE id=?6 AND shared_of IS NULL)
               AND NOT EXISTS (SELECT 1 FROM accounts WHERE lower(email)=lower(?1))",
            params![email, Provider::Outlook.as_str(), host, port, AuthKind::Microsoft.as_str(), parent],
        )?;
        Ok((added == 1).then(|| db.last_insert_rowid()))
    }

    /// Whether an account's tags and snooze go through Microsoft Graph.
    pub fn set_account_graph(&self, account_id: i64, on: bool) -> Result<()> {
        self.db().execute("UPDATE accounts SET graph=?2 WHERE id=?1", params![account_id, on])?;
        Ok(())
    }

    /// Whether a Microsoft account's mail goes through Microsoft Graph (`on`) or IMAP. A change
    /// lists every folder again (`begin_switch`): the copies' addresses are the other kind's.
    /// True if it changed.
    pub fn set_mail_graph(&self, account_id: i64, on: bool) -> Result<bool> {
        let changed = self.db().execute("UPDATE accounts SET mail_graph=?2 WHERE id=?1 AND mail_graph IS NOT ?2", params![account_id, on])? > 0;
        if changed {
            self.begin_switch(account_id)?;
        }
        Ok(changed)
    }

    /// An account's mail moving to the other way of reaching it (Graph or IMAP), which names
    /// folders and messages its own way. Nothing is thrown away: every copy waits in its folder
    /// for its address as a moved copy does (no UID, no remote id), shown meanwhile, and the
    /// listings match it by Message-ID (`upsert_headers`), so its body, tags and conversation
    /// stay; the next folder list takes the folders over by role, else by path
    /// (`sync_folder_list_from`); once a folder's listing is whole, the copies it didn't bring
    /// go (`drop_switch_leftovers`).
    /// The account's mail was switched and its next folder list hasn't taken its folders over
    /// yet (`begin_switch`): its folders still have the other way's names.
    pub fn switch_pending(&self, account_id: i64) -> Result<bool> {
        self.choice(&switching_key(account_id), false)
    }

    fn begin_switch(&self, account_id: i64) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE entries SET uid=NULL, remote_id=NULL WHERE folder_id IN (SELECT id FROM folders WHERE account_id=?1)",
            [account_id],
        )?;
        tx.execute(
            "UPDATE folders SET uidvalidity=0, highest_modseq=0, top_uid=0, low_uid=0, complete=0, delta_link=NULL WHERE account_id=?1",
            [account_id],
        )?;
        tx.execute("DELETE FROM listed WHERE folder_id IN (SELECT id FROM folders WHERE account_id=?1)", [account_id])?;
        let folders: Vec<i64> =
            tx.prepare("SELECT id FROM folders WHERE account_id=?1")?.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        {
            let mut set = tx.prepare("INSERT INTO settings (key, value) VALUES (?1, '1') ON CONFLICT(key) DO UPDATE SET value='1'")?;
            set.execute([switching_key(account_id)])?;
            for f in folders {
                set.execute([switching_folder_key(f)])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Copies a folder's listing didn't bring after a switch (`begin_switch`): gone, once the
    /// listing is whole and no action of the account's is on its way (whose copies would be
    /// waiting too). Returns the folders that changed.
    pub fn drop_switch_leftovers(&self, account_id: i64) -> Result<Vec<i64>> {
        if self.has_pending_ops(account_id)? {
            return Ok(Vec::new());
        }
        let mut changed = Vec::new();
        for f in self.folders(account_id)? {
            if !self.choice(&switching_folder_key(f.id), false)? || !self.folder_sync_state(f.id)?.complete {
                continue;
            }
            let ids: Vec<i64> = {
                let mut db = self.db();
                let tx = db.transaction()?;
                let ids: Vec<i64> = tx
                    .prepare(
                        "SELECT e.message_id FROM entries e INDEXED BY entries_waiting JOIN messages m ON m.id = e.message_id
                         WHERE e.folder_id=?1 AND e.uid IS NULL AND e.remote_id IS NULL
                           AND m.local_copy = 0 AND m.pending_send IS NULL AND m.draft_id IS NULL",
                    )?
                    .query_map([f.id], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                {
                    let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND message_id=?2")?;
                    for id in &ids {
                        del.execute(params![f.id, id])?;
                    }
                }
                tx.execute("DELETE FROM settings WHERE key=?1", [switching_folder_key(f.id)])?;
                tx.commit()?;
                ids
            };
            if !ids.is_empty() {
                let dropped = self.drop_orphans(&ids)?;
                tracing::info!(folder = f.raw_name, n = ids.len(), dropped, "copies the listing after a switch didn't bring");
                changed.push(f.id);
            }
        }
        Ok(changed)
    }

    /// Messages left in no folder: a copy's removal and the message's own are two steps, and
    /// quitting between them leaves the message, in search and its conversation, with nothing
    /// to take it away. Dropped once two sweeps in a row found them (`seen`: what the last one
    /// found), so not one that's between two steps now; and none while an action is on its way
    /// (one being deleted for good is in no folder until the server has done it). Returns how
    /// many were dropped.
    pub fn drop_strays(&self, account_id: i64, seen: &mut std::collections::HashSet<i64>) -> Result<usize> {
        let before = std::mem::take(seen);
        if self.has_pending_ops(account_id)? {
            return Ok(0);
        }
        let now: std::collections::HashSet<i64> = self
            .rdb()
            .prepare_cached(
                "SELECT id FROM messages m WHERE account_id=?1 AND local_copy = 0 AND pending_send IS NULL AND draft_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.message_id = m.id)",
            )?
            .query_map([account_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let strays: Vec<i64> = now.intersection(&before).copied().collect();
        *seen = now;
        let dropped = self.drop_orphans(&strays)?;
        if dropped > 0 {
            tracing::info!(account_id, dropped, "messages left in no folder");
        }
        Ok(dropped)
    }

    /// (id, Message-ID, stored keywords) of an account's messages that have a Message-ID: what
    /// Graph's tags and markers are matched against.
    pub fn account_message_keywords(&self, account_id: i64) -> Result<Vec<(i64, String, String)>> {
        let db = self.rdb();
        let mut stmt = db.prepare(
            "SELECT id, message_id, keywords FROM messages WHERE account_id=?1 AND message_id IS NOT NULL AND message_id <> ''",
        )?;
        Ok(stmt.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// New keywords for messages (id, stored form), from a sync step that started at `epoch`;
    /// the folders they're in.
    pub fn set_keywords_since(&self, epoch: Option<u64>, updates: &[(i64, String)]) -> Result<Vec<i64>> {
        let mut db = self.db_for_sync(epoch)?;
        let tx = db.transaction()?;
        let mut folders = std::collections::BTreeSet::new();
        {
            let mut set = tx.prepare_cached("UPDATE messages SET keywords=?2 WHERE id=?1")?;
            let mut where_ = tx.prepare_cached("SELECT folder_id FROM entries WHERE message_id=?1")?;
            for (id, keywords) in updates {
                set.execute(params![id, keywords])?;
                settle_inbox_date(&tx, *id)?;
                for f in where_.query_map([id], |r| r.get::<_, i64>(0))? {
                    folders.insert(f?);
                }
            }
        }
        tx.commit()?;
        Ok(folders.into_iter().collect())
    }

    /// Leave `addr` out of the address suggestions from now on.
    pub fn forget_address(&self, addr: &str) -> Result<()> {
        self.db().execute("INSERT OR IGNORE INTO forgotten_addresses (addr) VALUES (?1)", [addr.trim().to_ascii_lowercase()])?;
        Ok(())
    }

    /// Suggest `addr` again.
    pub fn unforget_address(&self, addr: &str) -> Result<()> {
        self.db().execute("DELETE FROM forgotten_addresses WHERE addr=?1", [addr.trim().to_ascii_lowercase()])?;
        Ok(())
    }

    pub fn forgotten_addresses(&self) -> Result<Vec<String>> {
        let db = self.rdb();
        let mut stmt = db.prepare("SELECT addr FROM forgotten_addresses")?;
        Ok(stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// The accounts' order: `ids` first to last (others after them, by id).
    pub fn set_account_order(&self, ids: &[i64]) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("UPDATE accounts SET position=NULL", [])?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute("UPDATE accounts SET position=?2 WHERE id=?1", params![id, i as i64])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// An account's nickname, how the app names it; empty or None: none (its address).
    pub fn set_account_nickname(&self, account_id: i64, nickname: Option<&str>) -> Result<()> {
        let nickname = nickname.map(str::trim).filter(|n| !n.is_empty());
        self.db().execute("UPDATE accounts SET nickname=?2 WHERE id=?1", params![account_id, nickname])?;
        Ok(())
    }

    /// An account's marker as the user set it (None: automatic).
    pub fn set_account_mark(&self, account_id: i64, letter: Option<&str>, color: Option<&str>) -> Result<()> {
        self.db().execute(
            "UPDATE accounts SET mark_letter=?2, mark_color=?3 WHERE id=?1",
            params![account_id, letter, color],
        )?;
        Ok(())
    }

    pub fn set_keep_attachments(&self, account_id: i64, keep: bool) -> Result<()> {
        self.db().execute("UPDATE accounts SET keep_attachments=?2 WHERE id=?1", params![account_id, keep])?;
        Ok(())
    }

    /// Unread mail in every account's Inbox, without the muted accounts and those left out of it
    /// (their Notifications tab): the number on the Dock icon.
    pub fn unread_in_inboxes(&self) -> Result<u64> {
        Ok(self.rdb().query_row(
            "SELECT coalesce(sum(f.unread), 0) FROM folders f JOIN accounts a ON a.id = f.account_id
             WHERE a.notify_muted=0 AND a.notify_count=1 AND (f.role='inbox' OR upper(f.raw_name)='INBOX')",
            [],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// How `account_id`'s notifications show (its Notifications tab); the defaults for an
    /// account that's gone.
    pub fn account_notifications(&self, account_id: i64) -> Result<AccountNotifications> {
        Ok(self
            .rdb()
            .query_row(
                "SELECT notify_mail, notify_details, notify_sound, notify_muted, notify_count FROM accounts WHERE id=?1",
                [account_id],
                |r| Ok(AccountNotifications { new_mail: r.get(0)?, details: r.get(1)?, sound: r.get(2)?, muted: r.get(3)?, dock_count: r.get(4)? }),
            )
            .optional()?
            .unwrap_or_default())
    }

    pub fn set_account_notifications(&self, account_id: i64, n: AccountNotifications) -> Result<()> {
        self.db().execute(
            "UPDATE accounts SET notify_mail=?2, notify_details=?3, notify_sound=?4, notify_muted=?5, notify_count=?6 WHERE id=?1",
            params![account_id, n.new_mail, n.details, n.sound, n.muted, n.dock_count],
        )?;
        Ok(())
    }

    /// Messages stored without their attachments, and their size on the server (bytes).
    pub fn attachments_missing(&self, account_id: i64) -> Result<(u64, u64)> {
        Ok(self.rdb().query_row(
            "SELECT count(*), coalesce(sum(size), 0) FROM messages WHERE account_id=?1 AND omitted IS NOT NULL",
            [account_id],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// Bodies marked as holding attachments their account doesn't keep (`attachments_stored = 2`)
    /// become the partial copies a download would have stored. No compaction: the space is
    /// reused by new mail.
    fn strip_unwanted_attachments(&self) -> Result<()> {
        let ids: Vec<i64> = {
            let db = self.rdb();
            let mut stmt = db.prepare("SELECT id FROM messages WHERE attachments_stored=2")?;
            stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        for &id in &ids {
            match self.body(id)?.and_then(|raw| crate::partial::strip_local(&raw, id as u32)) {
                Some((stripped, omitted)) => {
                    let (snippet, _) = crate::mime::body_summary(&stripped);
                    self.store_body(id, &stripped, snippet.as_deref(), true, Some(&serde_json::to_string(&omitted)?))?;
                }
                None => {
                    self.db().execute("UPDATE messages SET attachments_stored=0 WHERE id=?1", [id])?;
                }
            }
        }
        if !ids.is_empty() {
            tracing::info!(n = ids.len(), "left out attachments stored by the whole-message fallback");
        }
        Ok(())
    }

    /// Make an account's stored messages attachment-free again (Settings › Accounts › Offline ›
    /// Remove): each whole message with attachments becomes the copy a download without them
    /// would have stored (`partial::strip_local`), its attachments fetched again when opened.
    /// Returns the messages changed. The space is free inside the database (new mail reuses it)
    /// and goes back to the disk when the user compacts ([`Self::compact`]).
    pub fn remove_attachments(&self, account_id: i64) -> Result<u64> {
        let ids: Vec<i64> = {
            let db = self.rdb();
            let mut stmt = db.prepare(
                "SELECT id FROM messages WHERE account_id=?1 AND attachments_stored=1",
            )?;
            stmt.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        let mut changed = 0u64;
        for id in ids {
            let Some(raw) = self.body(id)? else { continue };
            let Some((stripped, omitted)) = crate::partial::strip_local(&raw, id as u32) else { continue };
            let (snippet, _) = crate::mime::body_summary(&stripped);
            self.store_body(id, &stripped, snippet.as_deref(), true, Some(&serde_json::to_string(&omitted)?))?;
            changed += 1;
        }
        // The space comes back when the user compacts (asked afterwards; see `compact`).
        Ok(changed)
    }

    /// Per account: messages with attachments still to download (stored without them) and
    /// those stored with them, with their sizes on the server. One pass over the messages.
    pub fn attachment_counts(&self) -> Result<Vec<AttachmentCounts>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT account_id,
                    coalesce(sum(omitted IS NOT NULL), 0),
                    coalesce(sum(CASE WHEN omitted IS NOT NULL THEN size END), 0),
                    coalesce(sum(attachments_stored = 1), 0),
                    coalesce(sum(CASE WHEN attachments_stored = 1 THEN size END), 0)
             FROM messages GROUP BY account_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AttachmentCounts {
                account_id: r.get(0)?,
                missing: r.get::<_, i64>(1)? as u64,
                missing_bytes: r.get::<_, i64>(2)? as u64,
                kept: r.get::<_, i64>(3)? as u64,
                kept_bytes: r.get::<_, i64>(4)? as u64,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Newest messages still missing a body, preferring `focus_folder`; then, for an account
    /// that keeps attachments, the newest stored without them.
    pub fn messages_missing_body(
        &self,
        account_id: i64,
        focus_folder: Option<i64>,
        limit: u32,
    ) -> Result<Vec<i64>> {
        let db = self.db();
        let mut out = Vec::new();
        if let Some(fid) = focus_folder {
            let mut stmt = db.prepare_cached(
                "SELECT m.id FROM entries e JOIN messages m ON m.id=e.message_id
                 WHERE e.folder_id=?1 AND m.has_body=0 ORDER BY e.date DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![fid, limit], |r| r.get(0))?;
            out = rows.collect::<rusqlite::Result<Vec<i64>>>()?;
        }
        if out.len() < limit as usize {
            let mut stmt = db.prepare_cached(
                "SELECT id FROM messages WHERE account_id=?1 AND has_body=0 ORDER BY date DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![account_id, limit], |r| r.get::<_, i64>(0))?;
            for id in rows {
                let id = id?;
                if !out.contains(&id) {
                    out.push(id);
                }
            }
        }
        let keep: bool = db
            .query_row("SELECT keep_attachments FROM accounts WHERE id=?1", [account_id], |r| r.get(0))
            .optional()?
            .unwrap_or(false);
        if keep && out.len() < limit as usize {
            let mut stmt = db.prepare_cached(
                "SELECT id FROM messages WHERE account_id=?1 AND has_body=1 AND omitted IS NOT NULL
                 ORDER BY date DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![account_id, limit - out.len() as u32], |r| r.get::<_, i64>(0))?;
            for id in rows {
                out.push(id?);
            }
        }
        Ok(out)
    }

    /// (messages, messages with everything they should have downloaded): a body, and for an
    /// account that keeps attachments, the attachments too. From indexes only (it's polled for
    /// progress): a scan of the messages took 0.18 s on a 113k-message account.
    pub fn count_missing_bodies(&self, account_id: i64) -> Result<(u64, u64)> {
        let db = self.rdb();
        let count = |sql: &str| -> Result<u64> { Ok(db.prepare_cached(sql)?.query_row([account_id], |r| r.get::<_, i64>(0))? as u64) };
        let total = count("SELECT count(*) FROM messages WHERE account_id=?1")?;
        let no_body = count("SELECT count(*) FROM messages WHERE account_id=?1 AND has_body=0")?;
        let keep = count("SELECT keep_attachments FROM accounts WHERE id=?1")? != 0;
        let partial = if keep { count("SELECT count(*) FROM messages WHERE account_id=?1 AND omitted IS NOT NULL")? } else { 0 };
        Ok((total, total.saturating_sub(no_body + partial)))
    }

    pub fn store_body(
        &self,
        id: i64,
        raw: &[u8],
        snippet: Option<&str>,
        has_attachments: bool,
        omitted: Option<&str>,
    ) -> Result<()> {
        {
            let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
            bodies.execute(
                "INSERT OR REPLACE INTO bodies (message_id, raw) VALUES (?1, ?2)",
                params![id, raw],
            )?;
            // A whole message holds its attachments: separately fetched copies are spares now.
            if omitted.is_none() {
                bodies.execute("DELETE FROM attachment_cache WHERE message_id=?1", [id])?;
            }
        }
        // Whether Remove would have something to take (true attachments, not text parts or
        // inline pictures): parsed only for whole bodies the parser says have attachments.
        let stored = omitted.is_none() && has_attachments && crate::partial::has_omittable(raw);
        let (vouched, auth) = self.sender_marks(id, raw)?;
        let list_id = crate::unsubscribe::list_headers_of(raw).list_id.unwrap_or_default();
        let reaction = crate::mime::reaction_of(raw).unwrap_or_default();
        let edit_of = crate::mime::edit_of(raw).unwrap_or_default();
        self.db().execute(
            "UPDATE messages SET has_body=1, snippet=?2, has_attachments=?3, omitted=?4, attachments_stored=?5, body_indexed=0, head_indexed=0,
                                 from_vouched=?6, list_id=?7, sender_auth=?8, reaction=?9, edit_of=?10
             WHERE id=?1",
            params![id, snippet, has_attachments, omitted, stored, vouched, list_id, auth, reaction, edit_of],
        )?;
        Ok(())
    }

    /// Make the text of up to `batch` messages whose body is here searchable (body_fts), newest
    /// first. Returns how many were done: 0 when none are waiting. Each body is read and parsed
    /// with no lock held but the moment's, and the batch is written in one short transaction.
    pub fn index_bodies(&self, batch: usize) -> Result<usize> {
        let ids: Vec<i64> = {
            let db = self.rdb();
            let mut stmt = db.prepare_cached("SELECT id FROM messages WHERE has_body=1 AND body_indexed=0 ORDER BY id DESC LIMIT ?1")?;
            stmt.query_map([batch as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        if ids.is_empty() {
            return Ok(0);
        }
        let read_files = self.attachment_search()?;
        // (id, the body's length and how many attachments were downloaded apart, as read; its text)
        let mut texts: Vec<(i64, Option<usize>, usize, Option<(String, String)>)> = Vec::with_capacity(ids.len());
        for id in &ids {
            let (raw, cached): (Option<Vec<u8>>, Vec<(usize, Vec<u8>)>) = {
                let bodies = self.read_bodies();
                let raw = bodies.prepare_cached("SELECT raw FROM bodies WHERE message_id=?1")?.query_row([id], |r| r.get(0)).optional()?;
                let mut stmt = bodies.prepare_cached("SELECT idx, data FROM attachment_cache WHERE message_id=?1 ORDER BY idx")?;
                let cached = stmt.query_map([id], |r| Ok((r.get::<_, i64>(0)? as usize, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
                (raw, cached)
            };
            let fetched = match &raw {
                Some(raw) => self.fetched_attachments(*id, raw, cached.iter().filter(|_| read_files).cloned())?,
                None => Vec::new(),
            };
            let text = raw.as_deref().and_then(|r| crate::mime::search_text(r, &fetched, read_files));
            texts.push((*id, raw.as_ref().map(Vec::len), cached.len(), text));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        let mut done_n = 0;
        {
            let mut del = tx.prepare_cached("DELETE FROM body_fts WHERE rowid=?1")?;
            let mut add = tx.prepare_cached("INSERT INTO body_fts (rowid, body) VALUES (?1, ?2)")?;
            let mut del_files = tx.prepare_cached("DELETE FROM file_fts WHERE rowid=?1")?;
            let mut add_files = tx.prepare_cached("INSERT INTO file_fts (rowid, files) VALUES (?1, ?2)")?;
            let mut done = tx.prepare_cached("UPDATE messages SET body_indexed=1 WHERE id=?1")?;
            let mut waiting = tx.prepare_cached("SELECT 1 FROM messages WHERE id=?1 AND has_body=1 AND body_indexed=0")?;
            let bodies = self.read_bodies();
            let mut len_now = bodies.prepare_cached("SELECT length(raw) FROM bodies WHERE message_id=?1")?;
            let mut cached_now = bodies.prepare_cached("SELECT count(*) FROM attachment_cache WHERE message_id=?1")?;
            for (id, len, cached, text) in &texts {
                // Read without a lock: the message may have gone since (its id could come back
                // for another), or got a new body (which marked it to do again after writing
                // the body, so the body here is already the new one). Then it's left as it is.
                if !waiting.exists([id])? {
                    continue;
                }
                let now: Option<i64> = len_now.query_row([id], |r| r.get(0)).optional()?;
                if now.map(|n| n as usize) != *len || cached_now.query_row([id], |r| r.get::<_, i64>(0))? as usize != *cached {
                    continue;
                }
                done_n += 1;
                del.execute([id])?;
                del_files.execute([id])?;
                let (body, files) = text.as_ref().map_or(("", ""), |(b, f)| (b.as_str(), f.as_str()));
                if !body.trim().is_empty() {
                    add.execute(params![id, body])?;
                }
                if !files.trim().is_empty() {
                    add_files.execute(params![id, files])?;
                }
                done.execute([id])?;
            }
        }
        tx.commit()?;
        // Those passed over are still waiting (a later batch takes them); a batch that only
        // passed over still counts as work, so the caller asks again.
        Ok(done_n.max(usize::from(!texts.is_empty())))
    }

    /// Make the headers of up to `batch` messages whose body is here searchable (head_fts),
    /// newest first: only the header block is read. Returns how many were done: 0 when none
    /// are waiting.
    pub fn index_headers(&self, batch: usize) -> Result<usize> {
        let ids: Vec<i64> = {
            let db = self.rdb();
            let mut stmt = db.prepare_cached("SELECT id FROM messages WHERE has_body=1 AND head_indexed=0 ORDER BY id DESC LIMIT ?1")?;
            stmt.query_map([batch as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        if ids.is_empty() {
            return Ok(0);
        }
        // (id, the body's length as read, its headers)
        let mut heads: Vec<(i64, Option<i64>, String)> = Vec::with_capacity(ids.len());
        {
            let bodies = self.read_bodies();
            // The headers are at the start: no need to read a big message whole.
            let mut stmt = bodies.prepare_cached("SELECT length(raw), substr(raw, 1, 65536) FROM bodies WHERE message_id=?1")?;
            for id in &ids {
                let row: Option<(i64, Vec<u8>)> = stmt.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
                heads.push(match row {
                    Some((len, start)) => (*id, Some(len), header_text(&start)),
                    None => (*id, None, String::new()),
                });
            }
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        {
            let mut del = tx.prepare_cached("DELETE FROM head_fts WHERE rowid=?1")?;
            let mut add = tx.prepare_cached("INSERT INTO head_fts (rowid, headers) VALUES (?1, ?2)")?;
            let mut done = tx.prepare_cached("UPDATE messages SET head_indexed=1 WHERE id=?1")?;
            let mut waiting = tx.prepare_cached("SELECT 1 FROM messages WHERE id=?1 AND has_body=1 AND head_indexed=0")?;
            let bodies = self.read_bodies();
            let mut len_now = bodies.prepare_cached("SELECT length(raw) FROM bodies WHERE message_id=?1")?;
            for (id, len, text) in &heads {
                // As in `index_bodies`: a message gone or given a new body since is left for later.
                if !waiting.exists([id])? || len_now.query_row([id], |r| r.get::<_, i64>(0)).optional()? != *len {
                    continue;
                }
                del.execute([id])?;
                if !text.trim().is_empty() {
                    add.execute(params![id, text])?;
                }
                done.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(heads.len())
    }

    /// The attachments of a message stored without them, as (name, mime, bytes) from the
    /// omitted parts' descriptions: with the bytes of those in `cached` (downloaded later, the
    /// cache's `(idx, bytes)`), none for the others (their names are searched all the same).
    fn fetched_attachments(&self, id: i64, raw: &[u8], cached: impl Iterator<Item = (usize, Vec<u8>)>) -> Result<Vec<(String, String, Vec<u8>)>> {
        let omitted: Vec<crate::partial::OmittedPart> = self.omitted(id)?.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        if omitted.is_empty() {
            return Ok(Vec::new());
        }
        let mut out: Vec<(String, String, Vec<u8>)> = omitted.iter().map(|p| (p.name.clone(), p.mime.clone(), Vec::new())).collect();
        // Omitted attachments are numbered after those in the body.
        let stored = crate::mime::stored_attachment_count(raw);
        for (idx, data) in cached {
            if let Some(slot) = idx.checked_sub(stored).and_then(|o| out.get_mut(o)) {
                slot.2 = data;
            }
        }
        Ok(out)
    }

    /// Once, after the upgrade that made attachments searchable on their own (file_fts):
    /// messages with attachments indexed before that are indexed again. Returns how many.
    pub fn index_attachment_text_once(&self) -> Result<usize> {
        if self.choice("attachment_fts_indexed", false)? {
            return Ok(0);
        }
        let n = self.db().execute("UPDATE messages SET body_indexed=0 WHERE has_body=1 AND body_indexed=1 AND has_attachments=1", [])?;
        self.set_choice("attachment_fts_indexed", true)?;
        Ok(n)
    }

    /// Messages whose body is here and still to be made searchable.
    pub fn bodies_to_index(&self) -> Result<u64> {
        let db = self.rdb();
        Ok(db.query_row("SELECT count(*) FROM messages WHERE has_body=1 AND body_indexed=0", [], |r| r.get::<_, i64>(0))? as u64)
    }

    /// Fill in `attachments_stored` for bodies stored before it was recorded (once, after the
    /// upgrade that added it): only whole bodies with attachments need a look. In an account
    /// that doesn't keep attachments they came by the whole-message fallback: marked to go.
    fn mark_stored_attachments(&self) -> Result<()> {
        let ids: Vec<(i64, bool)> = {
            let db = self.db();
            db.execute(
                "UPDATE messages SET attachments_stored=0
                 WHERE attachments_stored IS NULL AND NOT (has_body=1 AND omitted IS NULL AND has_attachments=1)",
                [],
            )?;
            let mut stmt = db.prepare(
                "SELECT m.id, a.keep_attachments FROM messages m JOIN accounts a ON a.id = m.account_id
                 WHERE m.attachments_stored IS NULL",
            )?;
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(i64, bool)>>>()?
        };
        if ids.is_empty() {
            return Ok(());
        }
        let started = std::time::Instant::now();
        for &(id, keep) in &ids {
            let stored = self.body(id)?.is_some_and(|raw| crate::partial::has_omittable(&raw));
            let flag = match (stored, keep) {
                (false, _) => 0,
                (true, true) => 1,
                (true, false) => 2,
            };
            self.db().execute("UPDATE messages SET attachments_stored=?2 WHERE id=?1", params![id, flag])?;
        }
        tracing::info!(n = ids.len(), ms = started.elapsed().as_millis() as u64, "looked for stored attachments");
        Ok(())
    }

    /// "Load images" chosen for this message, or always for its sender or the sender's domain
    /// ("@example.com" takes ann@example.com and ann@mail.example.com, not ann@xexample.com).
    /// `domain_verified`: a domain's rule counts (domain rules are on, and the From address is
    /// believed, `Core::from_believed`). `sender_verified`: a rule for the sender's own address
    /// counts (false where the server checks senders and didn't vouch for this one).
    pub fn allow_remote(&self, id: i64, domain_verified: bool, sender_verified: bool) -> Result<bool> {
        Ok(self
            .rdb()
            .query_row(
                "SELECT m.allow_remote != 0 OR EXISTS (SELECT 1 FROM remote_senders r WHERE (?3 AND r.addr = lower(m.from_addr))
                   OR (?2 AND substr(r.addr, 1, 1) = '@'
                       AND substr(lower(m.from_addr), -length(r.addr)) IN (r.addr, '.' || substr(r.addr, 2))))
                 FROM messages m WHERE m.id=?1",
                rusqlite::params![id, domain_verified, sender_verified],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(false))
    }

    /// Every account's own marker picture (data: URLs).
    pub fn account_logos(&self) -> Result<Vec<(i64, String)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT account_id, data_url FROM account_logos")?;
        Ok(stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Set (or with None take away) an account's marker picture: a data: URL of a PNG, JPEG,
    /// GIF, WebP or SVG image, small (the app scales it down first).
    pub fn set_account_logo(&self, account_id: i64, data_url: Option<&str>) -> Result<()> {
        match data_url {
            Some(url) => {
                let ok = ["data:image/png;", "data:image/jpeg;", "data:image/gif;", "data:image/webp;", "data:image/svg+xml;"]
                    .iter()
                    .any(|p| url.starts_with(p));
                if !ok || !url.contains(";base64,") {
                    anyhow::bail!("That isn't a picture the app can show.");
                }
                if url.len() > 512 * 1024 {
                    anyhow::bail!("That picture is too big.");
                }
                self.db().execute(
                    "INSERT OR REPLACE INTO account_logos (account_id, data_url) VALUES (?1, ?2)",
                    params![account_id, url],
                )?;
            }
            None => {
                self.db().execute("DELETE FROM account_logos WHERE account_id=?1", [account_id])?;
            }
        }
        Ok(())
    }

    /// Always (or no longer) load remote images in mail from `addr` (or "@domain": everyone there).
    pub fn set_remote_sender(&self, addr: &str, on: bool) -> Result<()> {
        let addr = addr.trim().to_lowercase();
        if addr.is_empty() {
            return Ok(());
        }
        if on {
            self.db().execute("INSERT OR IGNORE INTO remote_senders (addr) VALUES (?1)", [&addr])?;
        } else {
            self.db().execute("DELETE FROM remote_senders WHERE addr=?1", [&addr])?;
        }
        Ok(())
    }

    /// One of the user's yes/no choices in `settings` ("1" or "0"), or `default` when unset.
    pub fn choice(&self, key: &str, default: bool) -> Result<bool> {
        Ok(self
            .rdb()
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get::<_, String>(0))
            .optional()?
            .map_or(default, |v| v == "1"))
    }

    pub fn set_choice(&self, key: &str, on: bool) -> Result<()> {
        self.db().execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [key, if on { "1" } else { "0" }],
        )?;
        Ok(())
    }

    /// What this computer knows of the settings kept in step with the user's other ones (#146).
    pub fn settings_sync(&self) -> Result<crate::settings_sync::State> {
        let kept: Option<String> = self.rdb().query_row("SELECT value FROM settings WHERE key='settings_sync'", [], |r| r.get(0)).optional()?;
        Ok(kept.map(|s| serde_json::from_str(&s)).transpose().context("reading what's known of the settings kept in step")?.unwrap_or_default())
    }

    pub fn set_settings_sync(&self, state: &crate::settings_sync::State) -> Result<()> {
        self.db().execute(
            "INSERT INTO settings (key, value) VALUES ('settings_sync', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(state)?],
        )?;
        Ok(())
    }

    /// Whether search reads the text in attachments (PDFs, plain-text files): off unless the
    /// user turns it on (Settings › General › Privacy). Off, only their names are searched.
    pub fn attachment_search(&self) -> Result<bool> {
        self.choice("attachment_search", false)
    }

    /// Turn reading attachments for search on or off: messages with attachments are indexed
    /// again, so their text comes into the index, or goes from it.
    pub fn set_attachment_search(&self, on: bool) -> Result<()> {
        if self.attachment_search()? == on {
            return Ok(());
        }
        self.set_choice("attachment_search", on)?;
        self.db().execute("UPDATE messages SET body_indexed=0 WHERE has_body=1 AND has_attachments=1", [])?;
        Ok(())
    }

    /// Whether "Always load…" can cover everyone at a domain (off by default).
    pub fn domain_rules(&self) -> Result<bool> {
        self.choice("domain_rules", false)
    }

    pub fn set_domain_rules(&self, on: bool) -> Result<()> {
        self.set_choice("domain_rules", on)
    }

    /// The senders whose images always load, A to Z.
    pub fn remote_senders(&self) -> Result<Vec<String>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT addr FROM remote_senders ORDER BY addr")?;
        Ok(stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Put back a rule just taken off, with the date it was first added.
    pub fn restore_remote_sender(&self, addr: &str, added: i64) -> Result<()> {
        self.db().execute("INSERT OR IGNORE INTO remote_senders (addr, added) VALUES (?1, ?2)", params![addr.trim().to_lowercase(), added])?;
        Ok(())
    }

    /// When each of `remote_senders` was added.
    pub fn remote_senders_added(&self) -> Result<Vec<(String, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT addr, added FROM remote_senders ORDER BY addr")?;
        Ok(stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// The mail here from each of `rules` (addresses, and "@domain"s with their subdomains, as
    /// `allow_remote` matches them); one with none isn't in it. One pass over the messages,
    /// however many rules.
    pub fn mail_from(&self, rules: &[String]) -> Result<std::collections::HashMap<String, SenderMail>> {
        let rules: std::collections::HashSet<&str> = rules.iter().map(String::as_str).collect();
        let mut out: std::collections::HashMap<String, SenderMail> = std::collections::HashMap::new();
        if rules.is_empty() {
            return Ok(out);
        }
        let db = self.rdb();
        // (The name is the newest message's: SQLite takes the other columns from max()'s row.)
        let mut stmt = db.prepare_cached("SELECT lower(from_addr) AS a, count(*), max(date), from_name FROM messages GROUP BY a")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let addr: String = r.get(0)?;
            let (messages, latest): (i64, i64) = (r.get(1)?, r.get(2)?);
            // The address, then its domain and each one that's under.
            let mut keys = vec![addr.clone()];
            let mut domain = addr.rsplit_once('@').map(|(_, d)| d);
            while let Some(d) = domain {
                keys.push(format!("@{d}"));
                domain = d.split_once('.').map(|(_, up)| up);
            }
            for key in keys.into_iter().filter(|k| rules.contains(k.as_str())) {
                let sum = out.entry(key).or_default();
                sum.messages += messages;
                if latest >= sum.latest {
                    sum.latest = latest;
                    sum.name = r.get::<_, Option<String>>(3)?.unwrap_or_default();
                }
            }
        }
        Ok(out)
    }

    pub fn message_from_addr(&self, id: i64) -> Result<Option<String>> {
        Ok(self.rdb().query_row("SELECT from_addr FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?)
    }

    pub fn set_allow_remote(&self, id: i64, allow: bool) -> Result<()> {
        self.db().execute("UPDATE messages SET allow_remote=?2 WHERE id=?1", params![id, allow])?;
        Ok(())
    }

    pub fn cached_attachment(&self, id: i64, idx: usize) -> Result<Option<Vec<u8>>> {
        let bodies = self.read_bodies();
        Ok(bodies
            .query_row("SELECT data FROM attachment_cache WHERE message_id=?1 AND idx=?2", params![id, idx as i64], |r| r.get(0))
            .optional()?)
    }

    pub fn cached_attachment_indices(&self, id: i64) -> Result<Vec<usize>> {
        let bodies = self.read_bodies();
        let mut stmt = bodies.prepare_cached("SELECT idx FROM attachment_cache WHERE message_id=?1")?;
        let rows = stmt.query_map([id], |r| r.get::<_, i64>(0).map(|i| i as usize))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn cache_attachment(&self, id: i64, idx: usize, data: &[u8]) -> Result<()> {
        let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
        bodies.execute(
            "INSERT OR REPLACE INTO attachment_cache (message_id, idx, data) VALUES (?1, ?2, ?3)",
            params![id, idx as i64, data],
        )?;
        drop(bodies);
        // Its text is searchable too, if the user chose that: the message is indexed again
        // (after the write, as in `store_body`).
        if self.attachment_search()? {
            self.db().execute("UPDATE messages SET body_indexed=0 WHERE id=?1 AND has_body=1", [id])?;
        }
        Ok(())
    }

    /// Attachments left on the server when the body was downloaded (JSON), if any.
    pub fn omitted(&self, id: i64) -> Result<Option<String>> {
        Ok(self
            .rdb()
            .query_row("SELECT omitted FROM messages WHERE id=?1", [id], |r| r.get(0))
            .optional()?
            .flatten())
    }

    /// Whether a body is stored for the message.
    pub fn has_body(&self, id: i64) -> Result<bool> {
        Ok(self.read_bodies().prepare_cached("SELECT 1 FROM bodies WHERE message_id=?1")?.exists([id])?)
    }

    pub fn body(&self, id: i64) -> Result<Option<Vec<u8>>> {
        let bodies = self.read_bodies();
        Ok(bodies
            .query_row("SELECT raw FROM bodies WHERE message_id=?1", [id], |r| r.get(0))
            .optional()?)
    }

    /// Set or clear flag bits locally, adjusting cached unread counts for SEEN changes.
    /// Returns the folders containing the message, or None if nothing changed.
    pub fn set_flag(&self, id: i64, bit: i64, on: bool) -> Result<Option<Vec<i64>>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let old: i64 = tx.query_row("SELECT flags FROM messages WHERE id=?1", [id], |r| r.get(0))?;
        let new = if on { old | bit } else { old & !bit };
        if new == old {
            return Ok(None);
        }
        tx.execute("UPDATE messages SET flags=?2 WHERE id=?1", params![id, new])?;
        let folders: Vec<i64> = {
            let mut stmt = tx.prepare_cached("SELECT folder_id FROM entries WHERE message_id=?1")?;
            stmt.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        if bit == flags::SEEN {
            let delta = if on { -1 } else { 1 };
            for f in &folders {
                tx.execute("UPDATE folders SET unread=max(0, unread+?2) WHERE id=?1", params![f, delta])?;
            }
        }
        tx.commit()?;
        Ok(Some(folders))
    }

    // ---- user actions -----------------------------------------------------------------------

    /// Folder membership and flags of these messages, for undo.
    pub fn snapshot(&self, ids: &[i64]) -> Result<Snapshot> {
        let db = self.rdb();
        let mut snap = Snapshot::default();
        let mut ent = db.prepare_cached("SELECT folder_id, uid, date, remote_id FROM entries WHERE message_id=?1")?;
        let mut fl = db.prepare_cached("SELECT flags, keywords FROM messages WHERE id=?1")?;
        for &id in ids {
            for row in ent.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<u32>>(1)?, r.get::<_, i64>(2)?, r.get::<_, Option<String>>(3)?)))? {
                let (folder_id, uid, date, remote_id) = row?;
                snap.entries.push(SnapEntry { folder_id, message_id: id, uid, remote_id, date });
            }
            if let Some((f, k)) = fl.query_row([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional()? {
                snap.flags.push((id, f));
                snap.keywords.push((id, k));
            }
        }
        Ok(snap)
    }

    /// Apply an action's local effect: drop/add folder entries and set flags, keeping folder
    /// counts in step. Returns the folders whose contents changed.
    pub fn apply_local(&self, change: &LocalChange) -> Result<Vec<i64>> {
        let ids: Vec<i64> = change.message_ids.clone();
        self.mutate_counted(&ids, |tx| {
            let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND message_id=?2")?;
            for (f, m) in &change.remove {
                del.execute(params![f, m])?;
            }
            let mut add = tx.prepare_cached(
                "INSERT INTO entries (folder_id, message_id, uid, date)
                 SELECT ?1, ?2, NULL, date FROM messages WHERE id=?2
                 ON CONFLICT(folder_id, message_id) DO NOTHING",
            )?;
            for (f, m) in &change.add {
                add.execute(params![f, m])?;
            }
            let mut known = tx.prepare_cached(
                "UPDATE entries SET remote_id=?3 WHERE folder_id=?1 AND message_id=?2 AND uid IS NULL AND remote_id IS NULL
                 AND NOT EXISTS (SELECT 1 FROM entries WHERE folder_id=?1 AND remote_id=?3)",
            )?;
            for (f, m, id) in &change.add_known {
                known.execute(params![f, m, id])?;
            }
            let mut set = tx.prepare_cached("UPDATE messages SET flags=(flags | ?2) & ~?3 WHERE id=?1")?;
            for (m, on, off) in &change.flags {
                set.execute(params![m, on, off])?;
            }
            let mut get = tx.prepare_cached("SELECT keywords FROM messages WHERE id=?1")?;
            let mut put = tx.prepare_cached("UPDATE messages SET keywords=?2 WHERE id=?1")?;
            for (m, keyword, add) in &change.tags {
                let Some(cur): Option<String> = get.query_row([m], |r| r.get(0)).optional()? else { continue };
                let mut ks = crate::tags::parse(&cur);
                let k = crate::tags::normalize(keyword);
                ks.retain(|x| *x != k);
                if *add {
                    ks.push(k);
                }
                put.execute(params![m, crate::tags::join(&ks)])?;
            }
            Ok(())
        })
    }

    /// Put messages back exactly as snapshotted (undo, or a failed action).
    pub fn restore(&self, snap: &Snapshot) -> Result<Vec<i64>> {
        let ids: Vec<i64> = snap.flags.iter().map(|(m, _)| *m).collect();
        self.mutate_counted(&ids, |tx| {
            let mut clear = tx.prepare_cached("DELETE FROM entries WHERE message_id=?1")?;
            for m in &ids {
                clear.execute([m])?;
            }
            let mut ins = tx.prepare_cached(
                "INSERT INTO entries (folder_id, message_id, uid, remote_id, date) VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(folder_id, message_id) DO UPDATE SET uid=excluded.uid, remote_id=excluded.remote_id",
            )?;
            for e in &snap.entries {
                ins.execute(params![e.folder_id, e.message_id, e.uid, e.remote_id, e.date])?;
            }
            let mut set = tx.prepare_cached("UPDATE messages SET flags=?2 WHERE id=?1")?;
            for (m, f) in &snap.flags {
                set.execute(params![m, f])?;
            }
            let mut kw = tx.prepare_cached("UPDATE messages SET keywords=?2 WHERE id=?1")?;
            for (m, k) in &snap.keywords {
                kw.execute(params![m, k])?;
            }
            Ok(())
        })
    }

    /// Run `f` on these messages and adjust the cached total/unread of every folder whose
    /// membership or unread state changed, so the sidebar updates before the next STATUS.
    fn mutate_counted(
        &self,
        ids: &[i64],
        f: impl FnOnce(&rusqlite::Transaction) -> Result<()>,
    ) -> Result<Vec<i64>> {
        type Counts = std::collections::HashMap<i64, (i64, i64)>;
        fn counts(tx: &rusqlite::Transaction, ids: &[i64]) -> Result<Counts> {
            let mut out = Counts::new();
            let mut stmt = tx.prepare_cached(
                "SELECT e.folder_id, (m.flags & 1) = 0 FROM entries e JOIN messages m ON m.id=e.message_id
                 WHERE e.message_id=?1",
            )?;
            for id in ids {
                for row in stmt.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)))? {
                    let (folder, unread) = row?;
                    let c = out.entry(folder).or_default();
                    c.0 += 1;
                    c.1 += unread as i64;
                }
            }
            Ok(out)
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        let before = counts(&tx, ids)?;
        f(&tx)?;
        let after = counts(&tx, ids)?;
        let mut changed = Vec::new();
        {
            let mut adj = tx.prepare_cached(
                "UPDATE folders SET total=max(0, total+?2), unread=max(0, unread+?3) WHERE id=?1",
            )?;
            let folders: std::collections::BTreeSet<i64> = before.keys().chain(after.keys()).copied().collect();
            for folder in folders {
                let (bt, bu) = before.get(&folder).copied().unwrap_or_default();
                let (at, au) = after.get(&folder).copied().unwrap_or_default();
                if (bt, bu) != (at, au) {
                    adj.execute(params![folder, at - bt, au - bu])?;
                    changed.push(folder);
                }
            }
        }
        tx.commit()?;
        // Still under the writer lock: a sync write either landed before this or sees the bump.
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(changed)
    }

    pub fn enqueue_ops(&self, account_id: i64, ops: &str, snapshot: &str, folders: &str, not_before_ms: i64) -> Result<i64> {
        let db = self.db();
        db.execute(
            "INSERT INTO pending_ops (account_id, ops, snapshot, folders, not_before) VALUES (?1,?2,?3,?4,?5)",
            params![account_id, ops, snapshot, folders, not_before_ms],
        )?;
        // Also bumped here: a step that started between the local change and this (seeing no
        // pending op yet) read the server before the action reached it.
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(db.last_insert_rowid())
    }

    /// Keep a message to be moved or copied to another account (#107) until its action is queued
    /// (`enqueue_transfer`): its id, for `ServerOp::Transfer`'s `body`.
    pub fn stage_transfer_body(&self, raw: &[u8]) -> Result<i64> {
        let db = self.db();
        db.execute("INSERT INTO transfer_bodies (raw) VALUES (?1)", [raw])?;
        Ok(db.last_insert_rowid())
    }

    /// Messages staged for an action that won't be queued after all.
    pub fn drop_staged_transfer_bodies(&self, ids: &[i64]) -> Result<()> {
        let db = self.db();
        let mut del = db.prepare_cached("DELETE FROM transfer_bodies WHERE id=?1 AND op_id IS NULL")?;
        for id in ids {
            del.execute([id])?;
        }
        Ok(())
    }

    /// Queue an action (as `enqueue_ops`) with the staged messages its transfers send, in one
    /// transaction: queued with them, or not at all.
    pub fn enqueue_transfer(&self, account_id: i64, ops: &str, snapshot: &str, folders: &str, not_before_ms: i64, bodies: &[i64]) -> Result<i64> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO pending_ops (account_id, ops, snapshot, folders, not_before) VALUES (?1,?2,?3,?4,?5)",
            params![account_id, ops, snapshot, folders, not_before_ms],
        )?;
        let op_id = tx.last_insert_rowid();
        {
            let mut link = tx.prepare_cached("UPDATE transfer_bodies SET op_id=?1 WHERE id=?2 AND op_id IS NULL")?;
            for id in bodies {
                if link.execute(params![op_id, id])? != 1 {
                    anyhow::bail!("a message to send was no longer kept");
                }
            }
        }
        tx.commit()?;
        // As in `enqueue_ops`.
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(op_id)
    }

    /// A queued transfer's message (None: not kept, as for an action queued before they were),
    /// and whether it was tried: its APPEND may have been sent.
    pub fn transfer_body(&self, id: i64) -> Result<Option<(Vec<u8>, bool)>> {
        Ok(self.db().query_row("SELECT raw, tried FROM transfer_bodies WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
    }

    /// Noted before its APPEND is sent, so an attempt after a quit or crash looks for it first.
    pub fn mark_transfer_tried(&self, id: i64) -> Result<()> {
        self.db().execute("UPDATE transfer_bodies SET tried=1 WHERE id=?1", [id])?;
        Ok(())
    }

    /// A transfer done (recorded in its action first): its message isn't needed any more. The
    /// row stays, empty, until the action is done, to count what got there (`transfers_done`).
    pub fn drop_transfer_body(&self, id: i64) -> Result<()> {
        self.db().execute("UPDATE transfer_bodies SET raw=x'', tried=2 WHERE id=?1", [id])?;
        Ok(())
    }

    /// Of an action's transfers, how many are done, and how many it has.
    pub fn transfers_done(&self, op_id: i64) -> Result<(usize, usize)> {
        Ok(self.db().query_row(
            "SELECT coalesce(sum(tried=2), 0), count(*) FROM transfer_bodies WHERE op_id=?1",
            [op_id],
            |r| Ok((r.get::<_, i64>(0)? as usize, r.get::<_, i64>(1)? as usize)),
        )?)
    }

    /// How many bytes a selection holds, by the sizes its servers gave (0 for one not known).
    pub fn messages_size(&self, ids: &[i64]) -> Result<u64> {
        let db = self.rdb();
        let mut get = db.prepare_cached("SELECT size FROM messages WHERE id=?1")?;
        let mut total = 0u64;
        for id in ids {
            total += get.query_row([id], |r| r.get::<_, i64>(0)).optional()?.unwrap_or(0).max(0) as u64;
        }
        Ok(total)
    }

    /// Cancel an op that hasn't been sent yet; returns its snapshot JSON.
    pub fn cancel_op(&self, op_id: i64) -> Result<Option<String>> {
        let db = self.db();
        let snap: Option<String> = db
            .query_row("SELECT snapshot FROM pending_ops WHERE id=?1 AND started=0", [op_id], |r| r.get(0))
            .optional()?;
        if snap.is_some() {
            db.execute("DELETE FROM pending_ops WHERE id=?1", [op_id])?;
        }
        Ok(snap)
    }

    /// Per account, the commands of queued actions still to go to the server: those under way or
    /// due, and those waiting to try again; not those in their undo window (just made).
    pub fn pending_action_counts(&self, now_ms: i64) -> Result<Vec<(i64, u32)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT account_id, sum(json_array_length(ops)) FROM pending_ops
             WHERE started=1 OR attempts>0 OR not_before<=?1 GROUP BY account_id ORDER BY account_id",
        )?;
        let rows = stmt.query_map([now_ms], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The queued actions (op ids, in queue order) that touch any of `folder_ids` on the server
    /// (as their source or target), whatever their state: due, under way, waiting to try again,
    /// or in their undo window. A folder change sends these first (`FolderRequest::touches`).
    pub fn ops_touching(&self, account_id: i64, folder_ids: &[i64]) -> Result<Vec<i64>> {
        if folder_ids.is_empty() {
            return Ok(Vec::new());
        }
        let db = self.rdb();
        let wanted = serde_json::to_string(folder_ids)?;
        let mut stmt = db.prepare_cached(
            "SELECT id FROM pending_ops p WHERE account_id=?1
               AND EXISTS (SELECT 1 FROM json_each(p.folders) f WHERE f.value IN (SELECT value FROM json_each(?2)))
             ORDER BY id",
        )?;
        let rows = stmt.query_map(params![account_id, wanted], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The first of these ops still queued (see `ops_touching`), marked started (no longer
    /// cancellable), whether it's due yet or not.
    pub fn claim_op_among(&self, account_id: i64, ids: &[i64]) -> Result<Option<PendingOp>> {
        let db = self.db();
        let wanted = serde_json::to_string(ids)?;
        let row: Option<PendingOp> = db
            .query_row(
                "SELECT id, ops, snapshot, folders, attempts FROM pending_ops
                 WHERE account_id=?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id LIMIT 1",
                params![account_id, wanted],
                |r| Ok(PendingOp { id: r.get(0)?, ops: r.get(1)?, snapshot: r.get(2)?, folders: r.get(3)?, attempts: r.get(4)? }),
            )
            .optional()?;
        if let Some(op) = &row {
            db.execute("UPDATE pending_ops SET started=1 WHERE id=?1", [op.id])?;
        }
        Ok(row)
    }

    /// The next due op for an account, marked started (no longer cancellable).
    pub fn claim_due_op(&self, account_id: i64, now_ms: i64) -> Result<Option<PendingOp>> {
        let db = self.db();
        let row: Option<PendingOp> = db
            .query_row(
                "SELECT id, ops, snapshot, folders, attempts FROM pending_ops
                 WHERE account_id=?1 AND not_before<=?2 ORDER BY id LIMIT 1",
                params![account_id, now_ms],
                |r| Ok(PendingOp { id: r.get(0)?, ops: r.get(1)?, snapshot: r.get(2)?, folders: r.get(3)?, attempts: r.get(4)? }),
            )
            .optional()?;
        if let Some(op) = &row {
            db.execute("UPDATE pending_ops SET started=1 WHERE id=?1", [op.id])?;
        }
        Ok(row)
    }

    /// Record progress: the commands still to send. The tries are counted from here again: an
    /// action is given up when it's stuck, not for being long.
    pub fn update_op(&self, op_id: i64, ops: &str) -> Result<()> {
        self.db().execute("UPDATE pending_ops SET ops=?2, attempts=0 WHERE id=?1", params![op_id, ops])?;
        Ok(())
    }

    pub fn finish_op(&self, op_id: i64) -> Result<()> {
        self.db().execute("DELETE FROM pending_ops WHERE id=?1", [op_id])?;
        Ok(())
    }

    /// Put an op back for a later retry.
    pub fn retry_op(&self, op_id: i64, not_before_ms: i64) -> Result<()> {
        self.db().execute(
            "UPDATE pending_ops SET started=0, attempts=attempts+1, not_before=?2 WHERE id=?1",
            params![op_id, not_before_ms],
        )?;
        Ok(())
    }

    /// When the last queued op for the account is due (None: nothing queued).
    pub fn last_op_due(&self, account_id: i64) -> Result<Option<i64>> {
        Ok(self.rdb().query_row("SELECT max(not_before) FROM pending_ops WHERE account_id=?1", [account_id], |r| r.get(0))?)
    }

    pub fn next_op_due(&self, account_id: i64) -> Result<Option<i64>> {
        Ok(self.rdb().query_row("SELECT min(not_before) FROM pending_ops WHERE account_id=?1", [account_id], |r| r.get(0))?)
    }

    /// An action queued for the account that sync waits for: one that changed something here,
    /// which syncing before it's sent would undo on screen. Not one that changed nothing here
    /// (no snapshot, no folders: a copy to another account, #107), so a copy to a slow or
    /// unanswering account holds back no new mail.
    pub fn has_pending_ops(&self, account_id: i64) -> Result<bool> {
        let nothing = serde_json::to_string(&Snapshot::default())?;
        Ok(self
            .rdb()
            .prepare_cached("SELECT 1 FROM pending_ops WHERE account_id=?1 AND NOT (folders='[]' AND snapshot=?2)")?
            .exists(params![account_id, nothing])?)
    }

    /// Ops interrupted by a crash or quit mid-send are retried, not lost.
    pub fn reset_started_ops(&self) -> Result<()> {
        self.db().execute("UPDATE pending_ops SET started=0 WHERE started=1", [])?;
        // Messages downloaded for a move or copy that wasn't queued (a quit meanwhile).
        self.db().execute("DELETE FROM transfer_bodies WHERE op_id IS NULL", [])?;
        // A send interrupted mid-SMTP is tried again: SMTP has no "did it arrive?", so a rare
        // duplicate beats a lost message. Not one sent later (#26), with nobody there to have
        // seen it: that's looked for in Sent, else the user is asked.
        self.db().execute("UPDATE outgoing SET unsure=1 WHERE started=1 AND scheduled=2", [])?;
        self.db().execute("UPDATE outgoing SET started=0 WHERE started=1", [])?;
        Ok(())
    }

    // ---- outgoing mail ---------------------------------------------------------------------

    /// Queue a built message to be sent at `not_before_ms` (after the undo window).
    pub fn enqueue_outgoing(&self, q: &NewOutgoing) -> Result<i64> {
        let db = self.db();
        db.execute(
            "INSERT INTO outgoing (account_id, raw, envelope_from, recipients, not_before, replied, forwarded, draft, scheduled, upload_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                q.account_id,
                q.raw,
                q.envelope_from,
                serde_json::to_string(&q.recipients)?,
                q.not_before_ms,
                q.replied,
                q.forwarded,
                q.draft,
                q.scheduled.map(|_| 1),
                q.scheduled
            ],
        )?;
        Ok(db.last_insert_rowid())
    }

    /// The built message of a queue entry.
    pub fn outgoing_raw(&self, id: i64) -> Result<Option<Vec<u8>>> {
        Ok(self.rdb().query_row("SELECT raw FROM outgoing WHERE id=?1", [id], |r| r.get(0)).optional()?)
    }

    /// Take back a message that hasn't started sending (undo): returns its draft state, or None
    /// if it's already on its way (or gone).
    pub fn cancel_outgoing(&self, id: i64) -> Result<Option<String>> {
        let db = self.db();
        let draft: Option<Option<String>> = db
            // (One in the server's Drafts is taken back there, `sync::later`.)
            .query_row("SELECT draft FROM outgoing WHERE id=?1 AND started=0 AND NOT (server IN (1, 2) OR coalesce(scheduled, 0) IN (3, 4))", [id], |r| r.get(0))
            .optional()?;
        let Some(draft) = draft else { return Ok(None) };
        db.execute("DELETE FROM outgoing WHERE id=?1 AND started=0", [id])?;
        Ok(Some(draft.unwrap_or_default()))
    }

    /// The next message due to be sent (not failed), marked as started; not one waiting in the
    /// server's Drafts, which is taken off there first (`sync::later`). One sent later (#26) is
    /// dated now and its copy goes from Drafts to Sent, as if it had been sent just then.
    pub fn claim_due_outgoing(&self, account_id: i64, now_ms: i64) -> Result<Option<OutgoingRow>> {
        self.claim_outgoing(account_id, now_ms, None)
    }

    /// The same, or only the entry `only`.
    fn claim_outgoing(&self, account_id: i64, now_ms: i64, only: Option<i64>) -> Result<Option<OutgoingRow>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let row: Option<(OutgoingRow, bool)> = tx
            .query_row(
                "SELECT id, raw, envelope_from, recipients, attempts, replied, forwarded, scheduled, unsure FROM outgoing
                 WHERE account_id=?1 AND not_before<=?2 AND failed IS NULL AND started=0
                   AND server IN (0, 3) AND coalesce(scheduled, 0) NOT IN (3, 4) AND (?3 IS NULL OR id=?3) ORDER BY id LIMIT 1",
                params![account_id, now_ms, only],
                |r| {
                    let scheduled: Option<i64> = r.get(7)?;
                    let o = OutgoingRow {
                        id: r.get(0)?,
                        raw: r.get(1)?,
                        envelope_from: r.get(2)?,
                        recipients: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
                        attempts: r.get(4)?,
                        replied: r.get(5)?,
                        forwarded: r.get(6)?,
                        scheduled: scheduled.is_some(),
                        unsure: r.get(8)?,
                        moved: Vec::new(),
                    };
                    Ok((o, scheduled == Some(1)))
                },
            )
            .optional()?;
        let Some((mut o, waiting)) = row else { return Ok(None) };
        tx.execute("UPDATE outgoing SET started=1 WHERE id=?1", [o.id])?;
        if waiting {
            let now = now_ms / 1000;
            o.raw = crate::compose::redated(&o.raw, now);
            tx.execute("UPDATE outgoing SET raw=?2, scheduled=2 WHERE id=?1", params![o.id, o.raw])?;
            let copy: Option<i64> = tx
                .query_row("SELECT id FROM messages WHERE account_id=?1 AND local_copy=1 AND pending_send=?2", [account_id, o.id], |r| r.get(0))
                .optional()?;
            let sent: Option<i64> =
                tx.query_row("SELECT id FROM folders WHERE account_id=?1 AND role='sent' LIMIT 1", [account_id], |r| r.get(0)).optional()?;
            if let Some(copy) = copy {
                let from: Vec<i64> =
                    tx.prepare("SELECT folder_id FROM entries WHERE message_id=?1")?.query_map([copy], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
                for f in &from {
                    tx.execute("UPDATE folders SET total=max(0, total-1) WHERE id=?1", [f])?;
                }
                tx.execute("DELETE FROM entries WHERE message_id=?1", [copy])?;
                o.moved = from;
                match sent {
                    Some(sent) => {
                        tx.execute("INSERT INTO entries (folder_id, message_id, uid, date) VALUES (?1, ?2, NULL, ?3)", params![sent, copy, now])?;
                        tx.execute("UPDATE folders SET total=total+1 WHERE id=?1", [sent])?;
                        tx.execute("UPDATE messages SET date=?2, flags=flags & ~?3 WHERE id=?1", params![copy, now, flags::DRAFT])?;
                        o.moved.push(sent);
                    }
                    // (No Sent folder: no copy of it while it goes, as for any message.)
                    None => {
                        tx.execute("DELETE FROM messages WHERE id=?1", [copy])?;
                    }
                }
            }
        }
        tx.commit()?;
        Ok(Some(o))
    }

    /// Where message `message_id` waits to be sent later (#26), and until when (Unix seconds),
    /// unless its time has come here.
    pub fn waiting(&self, message_id: i64) -> Result<Option<(Waiting, i64)>> {
        let db = self.rdb();
        let here: Option<(i64, i64, i64, Option<String>)> = db
            .query_row(
                "SELECT o.id, o.not_before/1000, o.server, o.server_id FROM messages m JOIN outgoing o ON o.id = m.pending_send
                 WHERE m.id=?1 AND m.local_copy=1 AND o.scheduled=1 AND o.failed IS NULL AND o.started=0",
                [message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        match here {
            Some((id, at, 1 | 2, Some(server_id))) => return Ok(Some((Waiting::Server(server_id, Some(id)), at))),
            Some((id, at, ..)) => return Ok(Some((Waiting::Here(id), at))),
            None => {}
        }
        let there: Option<(String, String, Option<i64>)> = db
            .query_row(
                "SELECT m.message_id, m.keywords,
                        (SELECT o.id FROM outgoing o WHERE o.account_id=m.account_id AND o.server_id=m.message_id AND o.scheduled=1)
                 FROM messages m WHERE m.id=?1 AND m.local_copy=0 AND m.message_id <> '' AND m.keywords LIKE '%$send-%'
                   AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id=e.folder_id WHERE e.message_id=m.id AND f.role='drafts')",
                [message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        Ok(there.and_then(|(server_id, keywords, id)| {
            let at = crate::tags::sends_at(&crate::tags::parse(&keywords))?;
            Some((Waiting::Server(server_id, id), at))
        }))
    }

    /// When message `server_id` in the server's Drafts goes out (Unix seconds), as last synced.
    pub fn waiting_time(&self, account_id: i64, server_id: &str) -> Result<Option<i64>> {
        let keywords: Vec<String> = {
            let db = self.rdb();
            let mut stmt = db.prepare("SELECT coalesce(keywords, '') FROM messages WHERE account_id=?1 AND message_id=?2")?;
            stmt.query_map(params![account_id, server_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        Ok(keywords.iter().filter_map(|k| crate::tags::sends_at(&k.split_whitespace().collect::<Vec<_>>())).min())
    }

    /// What the composer had of a message in the queue.
    pub fn outgoing_draft(&self, id: i64) -> Result<Option<String>> {
        Ok(self.rdb().query_row("SELECT draft FROM outgoing WHERE id=?1", [id], |r| r.get(0)).optional()?.flatten())
    }

    /// The same for the UI: its queue entry (0: another computer's) and its time.
    pub fn scheduled(&self, message_id: i64) -> Result<Option<crate::model::Scheduled>> {
        Ok(self.waiting(message_id)?.map(|(w, send_at)| crate::model::Scheduled {
            id: match w {
                Waiting::Here(id) => id,
                Waiting::Server(_, id) => id.unwrap_or(0),
            },
            send_at,
        }))
    }

    /// Another time for a message to be sent later that's only here. Its account, or None: its
    /// time has come, or it's on the server.
    pub fn reschedule(&self, id: i64, at_ms: i64) -> Result<Option<i64>> {
        Ok(self
            .db()
            .query_row(
                "UPDATE outgoing SET not_before=?2 WHERE id=?1 AND scheduled=1 AND server IN (0, 3) AND failed IS NULL AND started=0 RETURNING account_id",
                [id, at_ms],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The account's messages to be sent later that this computer has to see to on the server.
    pub fn waiting_sends(&self, account_id: i64) -> Result<Vec<WaitingSend>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT id, scheduled, server, server_id, not_before, upload_at, claim,
                    EXISTS (SELECT 1 FROM messages m WHERE m.pending_send=o.id AND m.local_copy=1)
             FROM outgoing o WHERE account_id=?1 AND scheduled IN (1, 3, 4) AND server <> 3 AND failed IS NULL AND started=0 ORDER BY id",
        )?;
        let rows = stmt.query_map([account_id], |r| {
            Ok(WaitingSend {
                id: r.get(0)?,
                state: r.get(1)?,
                server: r.get(2)?,
                server_id: r.get(3)?,
                not_before: r.get(4)?,
                upload_at: r.get(5)?,
                claim: r.get(6)?,
                local: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The messages in the server's Drafts with a time to be sent at (Unix seconds), as last
    /// synced: their Message-ID there, and whether they were written here.
    pub fn tagged_sends(&self, account_id: i64) -> Result<Vec<(String, i64, bool)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT DISTINCT m.message_id, m.keywords, EXISTS (SELECT 1 FROM outgoing o WHERE o.account_id=?1 AND o.server_id=m.message_id AND o.upload_at IS NOT NULL)
             FROM folders f CROSS JOIN entries e ON e.folder_id=f.id CROSS JOIN messages m ON m.id=e.message_id
             WHERE f.account_id=?1 AND f.role='drafts' AND m.local_copy=0 AND m.message_id <> '' AND m.keywords LIKE '%$send-%'",
        )?;
        let rows = stmt.query_map([account_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get(2)?)))?;
        let mut out = Vec::new();
        for row in rows {
            let (id, keywords, own) = row?;
            if let Some(at) = crate::tags::sends_at(&crate::tags::parse(&keywords)) {
                out.push((id, at, own));
            }
        }
        Ok(out)
    }

    /// Message `id` is about to go to the server's Drafts as `server_id`: from now on it may be
    /// there, so it's only sent once it's been taken off. What to put there and whom it goes to,
    /// or None: it was sent, taken back or changed meanwhile, or is due before `after_ms`. Its copy
    /// here waits for the server's under that Message-ID, with the same time.
    pub fn begin_waiting_upload(&self, id: i64, server_id: &str, after_ms: i64) -> Result<Option<(Vec<u8>, Vec<String>, i64)>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let row: Option<(Vec<u8>, String, i64)> = tx
            .query_row(
                "UPDATE outgoing SET server=1, server_id=?2
                 WHERE id=?1 AND scheduled=1 AND failed IS NULL AND started=0 AND (server=1 OR (server=0 AND not_before > ?3))
                 RETURNING raw, recipients, not_before",
                params![id, server_id, after_ms],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((raw, recipients, at)) = row else { return Ok(None) };
        let keywords = crate::tags::join(&[crate::tags::send_keyword(at / 1000)]);
        tx.execute("UPDATE messages SET message_id=?2, keywords=?3 WHERE pending_send=?1 AND local_copy=1", params![id, server_id, keywords])?;
        tx.commit()?;
        Ok(Some((raw, serde_json::from_str(&recipients).unwrap_or_default(), at)))
    }

    /// The server gave it a Message-ID of its own.
    pub fn waiting_given(&self, id: i64, server_id: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("UPDATE outgoing SET server_id=?2 WHERE id=?1", params![id, server_id])?;
        tx.execute("UPDATE messages SET message_id=?2 WHERE pending_send=?1 AND local_copy=1", params![id, server_id])?;
        tx.commit()?;
        Ok(())
    }

    /// The server has it, with its time.
    pub fn waiting_uploaded(&self, id: i64) -> Result<()> {
        self.db().execute("UPDATE outgoing SET server=2 WHERE id=?1 AND server=1", [id])?;
        Ok(())
    }

    /// The server can't keep it (and hasn't got it): it waits here, and this computer sends it.
    pub fn waiting_stays_here(&self, id: i64) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let server_id: Option<Option<String>> = tx
            .query_row("SELECT server_id FROM outgoing WHERE id=?1 AND scheduled=1 AND server IN (0, 1)", [id], |r| r.get(0))
            .optional()?;
        let Some(server_id) = server_id else { return Ok(()) };
        tx.execute("UPDATE outgoing SET server=3, server_id=NULL WHERE id=?1", [id])?;
        if let Some(s) = server_id {
            tx.execute(
                "UPDATE messages SET message_id=?2, keywords='' WHERE pending_send=?1 AND local_copy=1",
                params![id, crate::compose::sent_id(&s)],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// About to take message `server_id` off the server's Drafts, to send it from here: kept
    /// first, as `raw`, so it can't be lost in between. None: it was deleted here meanwhile.
    /// `reply_to`: the Message-ID it answers, for the answered mark.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_taking(&self, account_id: i64, server_id: &str, from: &str, raw: &[u8], recipients: &[String], claim: &str, now_ms: i64, reply_to: Option<&str>) -> Result<Option<i64>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let wanted: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM messages m JOIN entries e ON e.message_id=m.id JOIN folders f ON f.id=e.folder_id
                            WHERE m.account_id=?1 AND m.message_id=?2 AND f.role='drafts')",
            params![account_id, server_id],
            |r| r.get(0),
        )?;
        if !wanted {
            return Ok(None);
        }
        let to = serde_json::to_string(recipients)?;
        let own: Option<i64> = tx
            .query_row(
                "UPDATE outgoing SET scheduled=3, claim=?3, raw=?4, recipients=?5 WHERE account_id=?1 AND server_id=?2 AND scheduled=1 AND started=0 RETURNING id",
                params![account_id, server_id, claim, raw, to],
                |r| r.get(0),
            )
            .optional()?;
        let id = match own {
            Some(id) => id,
            None => {
                let replied: Option<i64> = match reply_to {
                    Some(r) => tx
                        .query_row("SELECT id FROM messages WHERE account_id=?1 AND message_id=?2 ORDER BY id LIMIT 1", params![account_id, r], |r| r.get(0))
                        .optional()?,
                    None => None,
                };
                tx.execute(
                    "INSERT INTO outgoing (account_id, raw, envelope_from, recipients, not_before, replied, scheduled, server, server_id, claim)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 3, 2, ?7, ?8)",
                    params![account_id, raw, from, to, now_ms, replied, server_id, claim],
                )?;
                tx.last_insert_rowid()
            }
        };
        tx.commit()?;
        Ok(Some(id))
    }

    /// It's off the server, and ours alone: due now, from here (`claim_due_outgoing`), under
    /// the Message-ID it goes out with. Its row in Drafts, whoever's it was, becomes our copy.
    pub fn taken(&self, id: i64, now_ms: i64) -> Result<()> {
        let row: Option<(i64, String, Vec<u8>)> = self
            .db()
            .query_row("SELECT account_id, server_id, raw FROM outgoing WHERE id=?1 AND scheduled=3", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((account_id, server_id, raw)) = row else { return Ok(()) };
        let (copy, drafts) = {
            let mut db = self.db();
            let tx = db.transaction()?;
            let copy: Option<i64> = tx
                .query_row(
                    "SELECT m.id FROM messages m JOIN entries e ON e.message_id=m.id JOIN folders f ON f.id=e.folder_id
                     WHERE m.account_id=?1 AND m.message_id=?2 AND f.role='drafts' ORDER BY m.id LIMIT 1",
                    params![account_id, server_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(copy) = copy {
                tx.execute(
                    "DELETE FROM entries WHERE message_id=?1 AND folder_id NOT IN (SELECT id FROM folders WHERE role='drafts')",
                    [copy],
                )?;
                tx.execute("UPDATE entries SET uid=NULL, remote_id=NULL WHERE message_id=?1", [copy])?;
                tx.execute(
                    "UPDATE messages SET local_copy=1, pending_send=?2, message_id=?3, keywords='', gm_msgid=NULL, identity=NULL, flags=flags | ?4 WHERE id=?1",
                    params![copy, id, crate::compose::sent_id(&server_id), flags::DRAFT | flags::SEEN],
                )?;
            }
            let drafts: Option<i64> =
                tx.query_row("SELECT id FROM folders WHERE account_id=?1 AND role='drafts' LIMIT 1", [account_id], |r| r.get(0)).optional()?;
            // (Together: with its row here due before it's a copy of ours, it'd go without one.)
            if copy.is_some() || drafts.is_none() {
                tx.execute("UPDATE outgoing SET scheduled=1, server=0, server_id=NULL, claim=NULL, not_before=?2 WHERE id=?1", [id, now_ms])?;
            }
            tx.commit()?;
            (copy, drafts)
        };
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        match (copy, drafts) {
            (Some(copy), _) => {
                let (snippet, has_attachments) = crate::mime::body_summary(&raw);
                self.store_body(copy, &raw, snippet.as_deref(), has_attachments, None)?;
            }
            (None, Some(drafts)) => {
                self.insert_scheduled_copy(account_id, drafts, &raw, id)?;
                self.db().execute("UPDATE outgoing SET scheduled=1, server=0, server_id=NULL, claim=NULL, not_before=?2 WHERE id=?1", [id, now_ms])?;
            }
            (None, None) => {}
        }
        Ok(())
    }

    /// It wasn't taken after all: it waits on the server as before.
    pub fn not_taken(&self, id: i64) -> Result<()> {
        let db = self.db();
        // Another computer's: nothing of it is kept here.
        db.execute("DELETE FROM outgoing WHERE id=?1 AND scheduled=3 AND upload_at IS NULL", [id])?;
        db.execute("UPDATE outgoing SET scheduled=1, server=2, claim=NULL WHERE id=?1 AND scheduled=3", [id])?;
        Ok(())
    }

    /// The server's Drafts no longer have `server_id`, though it may have gone out from here
    /// or elsewhere: kept as not sent, for the user to say (`fail_outgoing`).
    pub fn lost_track(&self, id: i64, message: &str) -> Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        self.db().execute("UPDATE outgoing SET scheduled=3 WHERE id=?1 AND scheduled=1", [id])?;
        self.taken(id, now)?;
        // (To Sent, as any message that was to go: nothing is sent.)
        let account: Option<i64> = self.db().query_row("SELECT account_id FROM outgoing WHERE id=?1", [id], |r| r.get(0)).optional()?;
        if let Some(a) = account {
            let _ = self.claim_outgoing(a, now, Some(id))?;
        }
        self.fail_outgoing(id, message)
    }

    /// Message `server_id` isn't waiting any more (sent or deleted elsewhere, or edited): its
    /// queue entry here goes. What the composer had of it, if it was written here.
    pub fn forget_waiting(&self, account_id: i64, server_id: &str) -> Result<Option<String>> {
        let draft: Option<Option<String>> = self
            .db()
            .query_row(
                "DELETE FROM outgoing WHERE account_id=?1 AND server_id=?2 AND scheduled IN (1, 3, 4) RETURNING draft",
                params![account_id, server_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(draft.flatten())
    }

    /// Message `server_id` isn't to be sent any more, and stays in Drafts as a plain draft: its
    /// queue entry goes. What the composer had of it, if it was written here.
    pub fn stop_waiting(&self, account_id: i64, server_id: &str) -> Result<Option<String>> {
        // (Our copy, if the server's hasn't taken over yet, waits for it still.)
        self.db().execute("UPDATE messages SET pending_send=NULL WHERE account_id=?1 AND message_id=?2 AND local_copy=1", params![account_id, server_id])?;
        self.forget_waiting(account_id, server_id)
    }

    /// The copies in Drafts of a message that's gone from there, where the server's hadn't taken
    /// over yet. The folders they were in.
    pub fn drop_waiting_copy(&self, account_id: i64, server_id: &str) -> Result<Vec<i64>> {
        let ids: Vec<i64> = {
            let db = self.db();
            let mut stmt = db.prepare("SELECT id FROM messages WHERE account_id=?1 AND message_id=?2 AND local_copy=1 AND draft_id IS NULL")?;
            stmt.query_map(params![account_id, server_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        let mut folders = Vec::new();
        for &id in &ids {
            folders.extend(self.message_folder_ids(id)?);
            let db = self.db();
            db.execute("UPDATE folders SET total=max(0, total-1) WHERE id IN (SELECT folder_id FROM entries WHERE message_id=?1)", [id])?;
            db.execute("DELETE FROM entries WHERE message_id=?1", [id])?;
        }
        self.purge_orphans(&ids)?;
        Ok(folders)
    }

    /// Another time (Unix ms) for a message waiting on the server, or none any more: as the
    /// server has it now. The folders it's in.
    pub fn set_waiting_time(&self, account_id: i64, server_id: &str, at_ms: Option<i64>) -> Result<Vec<i64>> {
        let ids: Vec<(i64, String)> = {
            let db = self.db();
            if let Some(at) = at_ms {
                db.execute("UPDATE outgoing SET not_before=?3 WHERE account_id=?1 AND server_id=?2 AND scheduled=1", params![account_id, server_id, at])?;
            }
            let mut stmt = db.prepare("SELECT id, keywords FROM messages WHERE account_id=?1 AND message_id=?2")?;
            stmt.query_map(params![account_id, server_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?
        };
        let mut folders = Vec::new();
        for (id, keywords) in ids {
            let mut k: Vec<String> = crate::tags::parse(&keywords).into_iter().filter(|k| !crate::tags::is_send_mark(k)).collect();
            k.extend(at_ms.map(|at| crate::tags::send_keyword(at / 1000)));
            self.db().execute("UPDATE messages SET keywords=?2 WHERE id=?1", params![id, crate::tags::join(&k)])?;
            folders.extend(self.message_folder_ids(id)?);
        }
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(folders)
    }

    /// Deleted here before the server's copy took over from ours: its queue entry stays until
    /// it's off the server too. The folders its copy was in.
    pub fn throw_away_waiting(&self, id: i64) -> Result<Vec<i64>> {
        self.db().execute("UPDATE outgoing SET scheduled=4 WHERE id=?1 AND scheduled=1", [id])?;
        self.drop_local_copy(id)
    }

    /// Queue entries of messages the server's Drafts had, that are in no folder here any more:
    /// sent or deleted elsewhere.
    pub fn forget_gone_waiting(&self, account_id: i64) -> Result<usize> {
        Ok(self.db().execute(
            "DELETE FROM outgoing WHERE account_id=?1 AND scheduled=1 AND server=2 AND started=0 AND failed IS NULL
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=?1 AND (m.message_id=outgoing.server_id OR m.pending_send=outgoing.id))",
            [account_id],
        )?)
    }

    /// Sent: gone from the queue.
    pub fn finish_outgoing(&self, id: i64) -> Result<()> {
        self.db().execute("DELETE FROM outgoing WHERE id=?1", [id])?;
        Ok(())
    }

    /// Couldn't send this time: try again at `at_ms`.
    pub fn retry_outgoing(&self, id: i64, at_ms: i64) -> Result<()> {
        self.db()
            .execute("UPDATE outgoing SET started=0, attempts=attempts+1, not_before=?2 WHERE id=?1", params![id, at_ms])?;
        Ok(())
    }

    /// It may have gone out: looked for in Sent at `at_ms`, never sent again by itself.
    pub fn unsure_outgoing(&self, id: i64, at_ms: i64) -> Result<()> {
        self.db().execute("UPDATE outgoing SET started=0, unsure=1, attempts=attempts+1, not_before=?2 WHERE id=?1", params![id, at_ms])?;
        Ok(())
    }

    /// The server refused it: kept (with its draft) for the user to fix or retry.
    pub fn fail_outgoing(&self, id: i64, message: &str) -> Result<()> {
        self.db().execute("UPDATE outgoing SET started=0, failed=?2 WHERE id=?1", params![id, message])?;
        Ok(())
    }

    /// Why message `message_id` (its copy in Sent) wasn't sent, if it failed.
    pub fn unsent(&self, message_id: i64) -> Result<Option<crate::model::Unsent>> {
        Ok(self
            .rdb()
            .query_row(
                "SELECT o.id, o.failed, coalesce(o.draft, '') <> '' FROM messages m JOIN outgoing o ON o.id = m.pending_send
                 WHERE m.id=?1 AND m.local_copy=1 AND o.failed IS NOT NULL AND o.started=0",
                [message_id],
                |r| Ok(crate::model::Unsent { id: r.get(0)?, reason: r.get(1)?, editable: r.get(2)? }),
            )
            .optional()?)
    }

    /// Queue a message that failed to go out now, dated now (its copy in Sent too): days may have
    /// passed, and it would arrive under the old date. One tried before keeps a try counted, so
    /// Sent Items is looked in first where that's possible (`send_one`): it may have gone after
    /// all. Its account, or None if it didn't fail or is gone.
    pub fn send_again(&self, id: i64, now_ms: i64) -> Result<Option<i64>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let row: Option<(i64, Vec<u8>)> = tx
            .query_row("SELECT account_id, raw FROM outgoing WHERE id=?1 AND failed IS NOT NULL AND started=0", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((account_id, raw)) = row else { return Ok(None) };
        let now = now_ms / 1000;
        tx.execute(
            "UPDATE outgoing SET raw=?2, failed=NULL, unsure=0, attempts=min(attempts, 1), not_before=?3 WHERE id=?1",
            params![id, crate::compose::redated(&raw, now), now_ms],
        )?;
        let copy: Option<i64> = tx
            .query_row("SELECT id FROM messages WHERE account_id=?1 AND local_copy=1 AND pending_send=?2", [account_id, id], |r| r.get(0))
            .optional()?;
        if let Some(copy) = copy {
            tx.execute("UPDATE messages SET date=?2 WHERE id=?1", [copy, now])?;
            tx.execute("UPDATE entries SET date=?2 WHERE message_id=?1", [copy, now])?;
        }
        tx.commit()?;
        Ok(Some(account_id))
    }

    /// When the next waiting message is due (ms), if any.
    pub fn next_outgoing_due(&self, account_id: i64) -> Result<Option<i64>> {
        Ok(self.rdb().query_row(
            "SELECT min(not_before) FROM outgoing WHERE account_id=?1 AND failed IS NULL AND started=0
               AND server IN (0, 3) AND coalesce(scheduled, 0) NOT IN (3, 4)",
            [account_id],
            |r| r.get(0),
        )?)
    }

    /// Drop messages that are in no folder any more, with their body.
    pub fn purge_orphans(&self, ids: &[i64]) -> Result<()> {
        let mut gone = Vec::new();
        {
            let db = self.db();
            let mut has = db.prepare_cached("SELECT 1 FROM entries WHERE message_id=?1")?;
            let mut del = db.prepare_cached("DELETE FROM messages WHERE id=?1")?;
            for id in ids {
                if !has.exists([id])? {
                    del.execute([id])?;
                    gone.push(*id);
                }
            }
        }
        let bodies = self.bodies.lock().unwrap_or_else(|e| e.into_inner());
        for id in gone {
            bodies.execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
            bodies.execute("DELETE FROM attachment_cache WHERE message_id=?1", [id])?;
        }
        Ok(())
    }

    /// (folder id, folder raw name, address) for every copy of a message the server has: its UID,
    /// or its remote id where the server has no UIDs.
    pub fn message_copies(&self, id: i64) -> Result<Vec<(i64, String, crate::actions::Remote)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT f.id, f.raw_name, e.uid, e.remote_id FROM entries e JOIN folders f ON f.id=e.folder_id
             WHERE e.message_id=?1 AND (e.uid IS NOT NULL OR e.remote_id IS NOT NULL)",
        )?;
        let rows = stmt.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<u32>>(2)?, r.get::<_, Option<String>>(3)?)))?;
        let mut out = Vec::new();
        for row in rows {
            let (fid, raw, uid, remote_id) = row?;
            if let Some(at) = crate::actions::Remote::of(uid, remote_id) {
                out.push((fid, raw, at));
            }
        }
        Ok(out)
    }

    /// Show a message we're sending at once, in `folder_id` (Sent) and its conversation, before
    /// the server has it: a local copy, linked to its queue entry. The server's copy takes the
    /// row over when it syncs (see `upsert_headers_since`). Returns the message id.
    pub fn insert_local_copy(&self, account_id: i64, folder_id: i64, raw: &[u8], outgoing_id: i64) -> Result<i64> {
        self.insert_local(account_id, folder_id, raw, Some(outgoing_id), None)
    }

    /// The same for a message to be sent later (#26), in `folder_id` (Drafts): a draft in every
    /// view until its time comes.
    pub fn insert_scheduled_copy(&self, account_id: i64, folder_id: i64, raw: &[u8], outgoing_id: i64) -> Result<i64> {
        let id = self.insert_local_copy(account_id, folder_id, raw, outgoing_id)?;
        self.db().execute("UPDATE messages SET flags=flags | ?2 WHERE id=?1", params![id, flags::DRAFT])?;
        Ok(id)
    }

    fn insert_local(
        &self,
        account_id: i64,
        folder_id: i64,
        raw: &[u8],
        outgoing_id: Option<i64>,
        draft_id: Option<i64>,
    ) -> Result<i64> {
        let parsed = crate::mime::parse_header_block(raw);
        let date = parsed.date.unwrap_or_else(|| chrono::Utc::now().timestamp());
        let rec = HeaderRecord {
            original_message_id: None,
            uid: 0,
            remote_id: None,
            gm_msgid: None,
            email_id: None,
            gm_labels: None,
            keywords: vec![],
            message_id: parsed.message_id,
            in_reply_to: parsed.in_reply_to,
            refs: parsed.refs,
            subject: parsed.subject,
            from_name: parsed.from_name,
            from_addr: parsed.from_addr,
            to_addrs: parsed.to_addrs,
            date,
            size: raw.len() as u32,
            flags: flags::SEEN | if draft_id.is_some() { flags::DRAFT } else { 0 },
            has_attachments: parsed.likely_attachments,
        };
        let id = {
            let mut db = self.db();
            let tx = db.transaction()?;
            tx.execute(
                &format!(
                    "INSERT INTO messages (id, account_id, message_id, in_reply_to, refs, subject, from_name, from_addr,
                    to_addrs, date, size, flags, has_attachments, identity, keywords, local_copy, pending_send, draft_id)
                 VALUES ({NEXT_MESSAGE_ID},?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'',1,?14,?15)"
                ),
                params![
                    account_id,
                    rec.message_id,
                    rec.in_reply_to,
                    rec.refs,
                    rec.subject,
                    rec.from_name,
                    rec.from_addr,
                    rec.to_addrs,
                    rec.date,
                    rec.size,
                    rec.flags,
                    rec.has_attachments,
                    message_identity(&rec),
                    outgoing_id,
                    draft_id
                ],
            )?;
            let id = tx.last_insert_rowid();
            assign_thread(&tx, account_id, id, rec.message_id.as_deref(), rec.in_reply_to.as_deref(), rec.refs.as_deref())?;
            tx.execute("INSERT INTO entries (folder_id, message_id, uid, date) VALUES (?1, ?2, NULL, ?3)", params![folder_id, id, date])?;
            tx.execute("UPDATE folders SET total=total+1 WHERE id=?1", [folder_id])?;
            tx.commit()?;
            id
        };
        let (snippet, has_attachments) = crate::mime::body_summary(raw);
        self.store_body(id, raw, snippet.as_deref(), has_attachments, None)?;
        Ok(id)
    }

    // ---- drafts ------------------------------------------------------------------------------

    pub fn create_draft(&self, account_id: i64, state: &str, message_id: &str) -> Result<i64> {
        let db = self.db();
        db.execute("INSERT INTO drafts (account_id, state, message_id) VALUES (?1, ?2, ?3)", params![account_id, state, message_id])?;
        Ok(db.last_insert_rowid())
    }

    /// (account, state, Message-ID) of a draft.
    pub fn draft(&self, id: i64) -> Result<Option<(i64, String, String)>> {
        Ok(self
            .rdb()
            .query_row("SELECT account_id, state, message_id FROM drafts WHERE id=?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?)
    }

    pub fn update_draft(&self, id: i64, account_id: i64, state: &str) -> Result<()> {
        self.db().execute(
            "UPDATE drafts SET account_id=?2, state=?3, updated=unixepoch() WHERE id=?1",
            params![id, account_id, state],
        )?;
        Ok(())
    }

    /// A draft saved with something new in it (`request`): to upload `wait_ms` from now, and at
    /// least `apart_ms` after the last time, unless a file was attached or taken off (someone
    /// looking on another device would miss it). Saved as it was: nothing to do.
    pub fn draft_changed(&self, id: i64, request: &str, now_ms: i64, wait_ms: i64, apart_ms: i64) -> Result<()> {
        self.db().execute(
            // (Due sooner than `apart_ms` already, for a file: still so.)
            "UPDATE drafts SET request=?2, on_server=0, upload_due=CASE
                 WHEN upload_due < uploaded + ?5 OR json_extract(request, '$.attachments') IS NOT json_extract(?2, '$.attachments') THEN ?3 + ?4
                 ELSE max(?3 + ?4, uploaded + ?5) END
             WHERE id=?1 AND request IS NOT ?2",
            params![id, request, now_ms, wait_ms, apart_ms],
        )?;
        Ok(())
    }

    /// Drafts changed since they were uploaded with nothing under way (the app quit while one was
    /// being put together): due now. At start.
    pub fn resume_draft_uploads(&self, now_ms: i64) -> Result<()> {
        self.db().execute(
            "UPDATE drafts SET upload_due=?1 WHERE on_server=0 AND upload_due IS NULL AND request IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM pending_ops p WHERE json_extract(p.ops, '$[0].draft')=drafts.id)",
            [now_ms],
        )?;
        Ok(())
    }

    /// Queue the upload of draft `draft` as `message_id` (`ops`, with its message `body`), in
    /// place of one still waiting: the action's id. Not (None) if, while it was put together, the draft was thrown
    /// away, emptied, moved to another account or out of Drafts.
    pub fn enqueue_draft_upload(&self, draft: i64, account_id: i64, message_id: &str, ops: &str, folder_id: i64, body: i64) -> Result<Option<i64>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let still = tx
            .prepare(
                "SELECT 1 FROM drafts d JOIN messages m ON m.draft_id=d.id JOIN entries e ON e.message_id=m.id
                 WHERE d.id=?1 AND d.account_id=?2 AND e.folder_id=?4 AND instr(' ' || d.server_ids || ' ', ' ' || ?3 || ' ') > 0",
            )?
            .exists(params![draft, account_id, message_id, folder_id])?;
        let op = if still {
            tx.execute(CANCEL_DRAFT_UPLOADS, [draft])?;
            tx.execute(
                "INSERT INTO pending_ops (account_id, ops, snapshot, folders, not_before) VALUES (?1,?2,?3,json_array(?4),0)",
                params![account_id, ops, serde_json::to_string(&Snapshot::default())?, folder_id],
            )?;
            let op = tx.last_insert_rowid();
            tx.execute("UPDATE transfer_bodies SET op_id=?1 WHERE id=?2", params![op, body])?;
            Some(op)
        } else {
            tx.execute("DELETE FROM transfer_bodies WHERE id=?1", [body])?;
            None
        };
        tx.commit()?;
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(op)
    }

    /// Whether a later action for draft `draft` waits behind `op_id`, an upload of it that
    /// failed: that one takes this version away too, so trying again after it would bring back a
    /// draft sent or thrown away, or an old version.
    pub fn draft_op_after(&self, op_id: i64, draft: i64) -> Result<bool> {
        Ok(self
            .db()
            .prepare_cached("SELECT 1 FROM pending_ops WHERE id>?1 AND json_extract(ops, '$[0].draft')=?2")?
            .exists(params![op_id, draft])?)
    }

    /// A draft's removal that keeps failing: again at `at_ms`, holding back no sync meanwhile.
    pub fn put_off_op(&self, op_id: i64, at_ms: i64) -> Result<()> {
        self.db().execute("UPDATE pending_ops SET started=0, attempts=0, folders='[]', not_before=?2 WHERE id=?1", params![op_id, at_ms])?;
        Ok(())
    }

    /// The Message-IDs of draft `id`'s versions the server may have.
    pub fn draft_server_ids(&self, id: i64) -> Result<Vec<String>> {
        let ids: Option<String> = self.db().query_row("SELECT server_ids FROM drafts WHERE id=?1", [id], |r| r.get(0)).optional()?;
        Ok(ids.unwrap_or_default().split_whitespace().map(str::to_string).collect())
    }

    /// The Message-ID the server gave draft `id`'s version instead of its own, noted at once.
    /// False: the draft is gone, so that version has to go too.
    pub fn draft_given(&self, id: i64, given: &str) -> Result<bool> {
        Ok(self.db().execute("UPDATE drafts SET server_ids=trim(server_ids || ' ' || ?2) WHERE id=?1 AND server_ids<>''", params![id, given])? > 0)
    }

    /// Upload draft `id` at `at_ms` (again), if it isn't due already.
    pub fn draft_upload_again(&self, id: i64, at_ms: i64) -> Result<()> {
        self.db().execute("UPDATE drafts SET upload_due=?2 WHERE id=?1 AND upload_due IS NULL AND request IS NOT NULL", params![id, at_ms])?;
        Ok(())
    }

    /// Drafts to upload, the soonest first: (draft, account, due).
    pub fn drafts_to_upload(&self) -> Result<Vec<(i64, i64, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT id, account_id, upload_due FROM drafts WHERE upload_due IS NOT NULL ORDER BY upload_due")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Start uploading draft `id` as the version `message_id`: what it's built from, and the
    /// Message-IDs of those before it. Changed from here on, it's due again.
    pub fn begin_draft_upload(&self, id: i64, message_id: &str, now_ms: i64) -> Result<Option<(String, Vec<String>)>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let row: Option<(Option<String>, String)> =
            tx.query_row("SELECT request, server_ids FROM drafts WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let Some((Some(request), before)) = row else { return Ok(None) };
        tx.execute(
            "UPDATE drafts SET upload_due=NULL, uploaded=?3, server_ids=trim(server_ids || ' ' || ?2) WHERE id=?1",
            params![id, message_id, now_ms],
        )?;
        tx.commit()?;
        Ok(Some((request, before.split_whitespace().map(str::to_string).collect())))
    }

    /// Draft `id`'s version is on the server and those before it, `stale`, aren't: its row waits
    /// for the server's copy.
    pub fn draft_uploaded(&self, id: i64, stale: &[String]) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let ids: Option<String> = tx.query_row("SELECT server_ids FROM drafts WHERE id=?1", [id], |r| r.get(0)).optional()?;
        // (Thrown away meanwhile: its removal is queued after this.)
        let Some(ids) = ids else { return Ok(()) };
        let left: Vec<&str> = ids.split_whitespace().filter(|i| !stale.iter().any(|s| s == i)).collect();
        // (Changed while it went, it's due again.)
        tx.execute("UPDATE drafts SET server_ids=?2, on_server=(upload_due IS NULL AND ?2<>'') WHERE id=?1", params![id, left.join(" ")])?;
        let row: Option<(i64, i64)> = tx
            .query_row(
                "SELECT m.id, e.folder_id FROM messages m JOIN entries e ON e.message_id=m.id JOIN folders f ON f.id=e.folder_id
                 WHERE m.draft_id=?1 AND f.role='drafts'",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((message, folder)) = row {
            tx.execute("DELETE FROM entries WHERE message_id=?1 AND folder_id<>?2", params![message, folder])?;
            detach(&tx, folder, message)?;
        }
        tx.commit()?;
        self.local_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    /// The Message-IDs draft `id`'s versions on the server may have, forgotten here: to take them
    /// away there. An upload of it that hasn't started won't.
    pub fn take_draft_server_ids(&self, id: i64) -> Result<Vec<String>> {
        self.cancel_draft_uploads(id)?;
        let db = self.db();
        let ids: Option<String> = db.query_row("SELECT server_ids FROM drafts WHERE id=?1", [id], |r| r.get(0)).optional()?;
        db.execute("UPDATE drafts SET server_ids='', upload_due=NULL, request=NULL, on_server=0 WHERE id=?1", [id])?;
        Ok(ids.unwrap_or_default().split_whitespace().map(str::to_string).collect())
    }

    /// Uploads of draft `id` still waiting in the queue go: a newer one takes their place. (One
    /// tried before may have got there; its Message-ID is among the next one's `stale`.)
    pub fn cancel_draft_uploads(&self, id: i64) -> Result<()> {
        self.db().execute(
            CANCEL_DRAFT_UPLOADS,
            [id],
        )?;
        Ok(())
    }

    /// Whether draft `id`, as it is here, is the server's too, at a known address: it can be moved
    /// like any message.
    pub fn draft_is_on_server(&self, id: i64) -> Result<bool> {
        let db = self.rdb();
        let there = db
            .prepare_cached(
                "SELECT 1 FROM drafts d JOIN messages m ON m.draft_id=d.id JOIN entries e ON e.message_id=m.id
                 WHERE d.id=?1 AND d.on_server=1 AND (e.uid IS NOT NULL OR e.remote_id IS NOT NULL)",
            )?
            .exists([id])?;
        let waiting = db.prepare_cached("SELECT 1 FROM pending_ops WHERE json_extract(ops, '$[0].draft')=?1")?.exists([id])?;
        Ok(there && !waiting)
    }

    /// Draft `id`'s row left Drafts (deleted, or moved, while its window was open): it stays there
    /// as a message, and the draft goes on without it. Returns whether that was so.
    pub fn let_go_moved_draft(&self, id: i64) -> Result<bool> {
        let db = self.db();
        let n = db.execute(
            "UPDATE messages SET draft_id=NULL WHERE draft_id=?1
               AND NOT EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id=e.folder_id WHERE e.message_id=messages.id AND f.role='drafts')",
            [id],
        )?;
        if n > 0 {
            db.execute("UPDATE drafts SET server_ids='', request=NULL, on_server=0 WHERE id=?1", [id])?;
        }
        Ok(n > 0)
    }

    /// Drafts that were on the server and went there (sent, deleted or changed on another
    /// computer): what was kept here to open them goes too. At start, when no window has one.
    pub fn forget_gone_drafts(&self) -> Result<usize> {
        Ok(self.db().execute(
            "DELETE FROM drafts WHERE on_server=1 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.draft_id=drafts.id)
               AND NOT EXISTS (SELECT 1 FROM pending_ops p WHERE json_extract(p.ops, '$[0].draft')=drafts.id)",
            [],
        )?)
    }

    /// The draft's copy in `folder_id` (Drafts): updated in place, so its row doesn't flicker
    /// while being written; created the first time. Returns the folders it's in.
    /// Returns the folders it's in, and the copy's id when it was there already (its body
    /// rewritten under the same id: what's shown of it has to be read again).
    pub fn upsert_draft_copy(&self, draft_id: i64, account_id: i64, folder_id: i64, raw: &[u8]) -> Result<(Vec<i64>, Option<i64>)> {
        let existing: Option<i64> =
            self.rdb().query_row("SELECT id FROM messages WHERE draft_id=?1", [draft_id], |r| r.get(0)).optional()?;
        let id = match existing {
            None => self.insert_local(account_id, folder_id, raw, None, Some(draft_id))?,
            Some(id) => {
                let p = crate::mime::parse_header_block(raw);
                let date = p.date.unwrap_or_else(|| chrono::Utc::now().timestamp());
                {
                    let db = self.db();
                    db.execute(
                        "UPDATE messages SET subject=?2, from_name=?3, from_addr=?4, to_addrs=?5, date=?6, size=?7 WHERE id=?1",
                        params![id, p.subject, p.from_name, p.from_addr, p.to_addrs, date, raw.len() as u32],
                    )?;
                    db.execute("UPDATE entries SET date=?2 WHERE message_id=?1", params![id, date])?;
                }
                let (snippet, has_attachments) = crate::mime::body_summary(raw);
                self.store_body(id, raw, snippet.as_deref(), has_attachments, None)?;
                return Ok((self.message_folder_ids(id)?, Some(id)));
            }
        };
        Ok((self.message_folder_ids(id)?, None))
    }

    /// Every draft's and every queued message's composer state (to see which files they use).
    pub fn draft_states(&self) -> Result<Vec<String>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT state FROM drafts UNION ALL SELECT draft FROM outgoing WHERE draft IS NOT NULL")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// A message in `folder_id` with this Message-ID header, if there's one.
    pub fn message_in_folder_by_header(&self, folder_id: i64, header_id: &str) -> Result<Option<i64>> {
        Ok(self
            .rdb()
            .query_row(
                "SELECT m.id FROM messages m JOIN entries e ON e.message_id=m.id WHERE e.folder_id=?1 AND m.message_id=?2 LIMIT 1",
                params![folder_id, header_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The draft's copy in Drafts.
    pub fn draft_copy(&self, draft_id: i64) -> Result<Option<i64>> {
        Ok(self.rdb().query_row("SELECT id FROM messages WHERE draft_id=?1", [draft_id], |r| r.get(0)).optional()?)
    }

    /// Discard (or sent): the draft and its copy in Drafts go. Returns the folders it was in.
    pub fn delete_draft(&self, draft_id: i64) -> Result<Vec<i64>> {
        let folders = self.delete_draft_copy(draft_id)?;
        self.db().execute("DELETE FROM drafts WHERE id=?1", [draft_id])?;
        Ok(folders)
    }

    /// Just the copy in Drafts (an empty draft isn't shown). Returns the folders it was in.
    pub fn delete_draft_copy(&self, draft_id: i64) -> Result<Vec<i64>> {
        let copy: Option<i64> =
            self.rdb().query_row("SELECT id FROM messages WHERE draft_id=?1", [draft_id], |r| r.get(0)).optional()?;
        let mut folders = Vec::new();
        if let Some(id) = copy {
            folders = self.message_folder_ids(id)?;
            {
                let mut db = self.db();
                let tx = db.transaction()?;
                for f in &folders {
                    tx.execute("UPDATE folders SET total=max(0, total-1) WHERE id=?1", [f])?;
                }
                tx.execute("DELETE FROM entries WHERE message_id=?1", [id])?;
                tx.execute("DELETE FROM messages WHERE id=?1", [id])?;
                tx.commit()?;
            }
            self.bodies.lock().unwrap_or_else(|e| e.into_inner()).execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
        }
        Ok(folders)
    }

    /// (from name, from address, To+Cc, date) of every message: the input for address
    /// suggestions (`contacts::build`). To+Cc only for a message in a Sent folder: they count as
    /// people written to (`build` reads them only for mail from the user), and anyone can send
    /// mail that claims to be from the user's own address; in Sent, it really was sent.
    pub fn contact_rows(&self) -> Result<Vec<(String, String, String, i64)>> {
        self.contact_rows_in(None)
    }

    /// [`Self::contact_rows`] from these accounts' mail alone (None: from all).
    pub fn contact_rows_in(&self, accounts: Option<&[i64]>) -> Result<Vec<(String, String, String, i64)>> {
        let only = accounts.map(serde_json::to_string).transpose()?;
        let db = self.rdb();
        // Not from Spam: spammers borrow familiar names ("Ya Hall" on a throwaway address).
        let mut stmt = db.prepare(
            "SELECT m.from_name, m.from_addr,
                    CASE WHEN EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                                      WHERE e.message_id = m.id AND f.role = 'sent')
                         THEN m.to_addrs ELSE '' END,
                    m.date FROM messages m
             WHERE m.id NOT IN (SELECT e.message_id FROM entries e JOIN folders f ON f.id = e.folder_id
                                WHERE f.role = 'junk')
               AND (?1 IS NULL OR m.account_id IN (SELECT value FROM json_each(?1)))",
        )?;
        let rows = stmt.query_map([only], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The conversation a message belongs to.
    pub fn message_thread_id(&self, id: i64) -> Result<Option<i64>> {
        Ok(self.rdb().query_row("SELECT thread_id FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?.flatten())
    }

    /// The local copy of queue entry `outgoing_id`, if it's still local.
    pub fn local_copy_of(&self, outgoing_id: i64) -> Result<Option<i64>> {
        Ok(self
            .rdb()
            .query_row("SELECT id FROM messages WHERE pending_send=?1 AND local_copy=1", [outgoing_id], |r| r.get(0))
            .optional()?)
    }

    /// The queued message behind this copy in Sent, when the server refused to send it: the
    /// copy is only here (it never went out, so the server has none to move).
    pub fn failed_send_of(&self, message_id: i64) -> Result<Option<i64>> {
        Ok(self
            .rdb()
            .query_row(
                "SELECT o.id FROM messages m JOIN outgoing o ON o.id = m.pending_send
                 WHERE m.id=?1 AND m.local_copy=1 AND o.failed IS NOT NULL AND o.started=0",
                [message_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Sent: the local copy stays (now a plain message) until the server's copy takes it over.
    pub fn local_copy_sent(&self, outgoing_id: i64) -> Result<()> {
        self.db().execute("UPDATE messages SET pending_send=NULL WHERE pending_send=?1", [outgoing_id])?;
        Ok(())
    }

    /// A safety net behind the takeover by Message-ID (`upsert_headers_since`): a local copy of
    /// sent mail still there a day later, while its folder holds the server's copy of the same
    /// message (subject, sender, the same recipients, sent within 10 minutes), is dropped. A
    /// server that changed the Message-ID in a way we don't recognise would otherwise leave it
    /// beside the real one for good; one that never filed it keeps it (the only record).
    /// `account`: one account (None: all). Returns the folders that changed.
    pub fn drop_matched_local_copies(&self, account: Option<i64>) -> Result<Vec<i64>> {
        let day_ago = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64 - 86_400;
        // Two index lookups instead of one join (left to the planner, that took minutes on a
        // large mailbox): the few old local copies, then each one's folder around its date.
        let pairs: Vec<(i64, String, String)> = {
            let db = self.rdb();
            let locals: Vec<(i64, i64, i64, String, String, String)> = db
                .prepare_cached(
                    "SELECT l.id, e.folder_id, e.date, l.subject, lower(l.from_addr), l.to_addrs
                     FROM messages l INDEXED BY messages_local JOIN entries e ON e.message_id = l.id
                     WHERE l.local_copy = 1 AND l.pending_send IS NULL AND l.draft_id IS NULL AND l.date < ?1
                       AND (?2 IS NULL OR l.account_id = ?2)",
                )?
                .query_map(params![day_ago, account], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
                .collect::<rusqlite::Result<_>>()?;
            let mut near = db.prepare_cached(
                "SELECT m.to_addrs FROM entries e INDEXED BY entries_list JOIN messages m ON m.id = e.message_id
                 WHERE e.folder_id = ?1 AND e.date BETWEEN ?2 - 600 AND ?2 + 600 AND (e.uid IS NOT NULL OR e.remote_id IS NOT NULL)
                   AND m.local_copy = 0 AND m.subject = ?3 AND lower(m.from_addr) = ?4",
            )?;
            let mut out = Vec::new();
            for (id, folder, date, subject, from, to) in locals {
                for theirs in near.query_map(params![folder, date, subject, from], |r| r.get::<_, String>(0))? {
                    out.push((id, to.clone(), theirs?));
                }
            }
            out
        };
        let addrs = |list: &str| {
            let mut v: Vec<String> = crate::contacts::parse_list(list).into_iter().map(|a| a.addr.to_ascii_lowercase()).collect();
            v.sort();
            v
        };
        let mut drop: Vec<i64> = pairs.iter().filter(|(_, l, s)| addrs(l) == addrs(s)).map(|p| p.0).collect();
        drop.sort_unstable();
        drop.dedup();
        let mut changed = Vec::new();
        for id in drop {
            let folders = self.message_folder_ids(id)?;
            {
                let mut db = self.db();
                let tx = db.transaction()?;
                tx.execute("DELETE FROM entries WHERE message_id=?1", [id])?;
                tx.execute("DELETE FROM messages WHERE id=?1 AND local_copy=1", [id])?;
                tx.commit()?;
            }
            self.bodies.lock().unwrap_or_else(|e| e.into_inner()).execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
            tracing::info!(id, "dropped a local copy of sent mail: the server's copy is there");
            changed.extend(folders);
        }
        changed.sort_unstable();
        changed.dedup();
        Ok(changed)
    }

    /// Copies moved into a folder locally whose server copy arrived as a message of its own
    /// (before stand-ins were matched by Message-ID alone; see `upsert_headers_since`): the
    /// stand-in goes, the server's copy stays. Not while the account has actions queued, whose
    /// copies are still on their way. Gmail's copies are matched exactly, but one waiting in
    /// Trash or Spam goes when All Mail has the message with its UID: on the server it's in
    /// neither, so the move that put it there never happened.
    /// `account`: one account (None: all). Returns the folders that changed.
    pub fn drop_resolved_stand_ins(&self, account: Option<i64>) -> Result<Vec<i64>> {
        let pairs: Vec<(i64, i64)> = {
            let db = self.rdb();
            db.prepare_cached(
                "SELECT p.folder_id, p.message_id FROM entries p INDEXED BY entries_waiting
                 JOIN messages m ON m.id = p.message_id
                 WHERE p.uid IS NULL AND p.remote_id IS NULL AND m.gm_msgid IS NULL AND m.local_copy = 0
                   AND m.pending_send IS NULL AND m.draft_id IS NULL AND m.message_id <> ''
                   AND (?1 IS NULL OR m.account_id = ?1)
                   AND NOT EXISTS (SELECT 1 FROM pending_ops o WHERE o.account_id = m.account_id)
                   AND EXISTS (
                       SELECT 1 FROM messages t INDEXED BY messages_msgid JOIN entries te ON te.message_id = t.id
                       WHERE t.account_id = m.account_id AND t.message_id = m.message_id AND t.id <> m.id
                         AND te.folder_id = p.folder_id AND (te.uid IS NOT NULL OR te.remote_id IS NOT NULL))",
            )?
            .query_map(params![account], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(i64, i64)>>>()?
        };
        // Gmail: a copy waiting in Trash or Spam for a move that never happened, while All Mail
        // has the message with its UID (so on the server it's in neither) and nothing is queued.
        let gmail: Vec<(i64, i64)> = {
            let db = self.rdb();
            db.prepare_cached(
                "SELECT p.folder_id, p.message_id FROM entries p INDEXED BY entries_waiting
                 JOIN folders f ON f.id = p.folder_id
                 JOIN messages m ON m.id = p.message_id
                 WHERE p.uid IS NULL AND p.remote_id IS NULL AND m.gm_msgid IS NOT NULL
                   AND f.role IN ('trash', 'junk')
                   AND (?1 IS NULL OR m.account_id = ?1)
                   AND NOT EXISTS (SELECT 1 FROM pending_ops o WHERE o.account_id = m.account_id)
                   AND EXISTS (
                       SELECT 1 FROM entries a JOIN folders af ON af.id = a.folder_id
                       WHERE a.message_id = m.id AND af.role = 'all' AND a.uid IS NOT NULL)",
            )?
            .query_map(params![account], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?
        };
        if !gmail.is_empty() {
            // Not expected: a move made here that Gmail doesn't show, so a cause to look for.
            let ids: Vec<i64> = gmail.iter().map(|p| p.1).collect();
            tracing::warn!(?ids, "Gmail: copies in Trash or Spam for moves the server doesn't show, dropped");
        }
        let pairs: Vec<(i64, i64)> = pairs.into_iter().chain(gmail).collect();
        if pairs.is_empty() {
            return Ok(vec![]);
        }
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            {
                let mut del = tx.prepare_cached("DELETE FROM entries WHERE folder_id=?1 AND message_id=?2")?;
                for (folder, id) in &pairs {
                    del.execute(params![folder, id])?;
                }
            }
            tx.commit()?;
        }
        let ids: Vec<i64> = pairs.iter().map(|p| p.1).collect();
        self.drop_orphans(&ids)?;
        tracing::info!(n = pairs.len(), "dropped moved copies the server's copy replaced");
        let mut folders: Vec<i64> = pairs.into_iter().map(|p| p.0).collect();
        folders.sort_unstable();
        folders.dedup();
        Ok(folders)
    }

    /// Taken back (undo, edit after a failure): the local copy goes. Returns its folders.
    pub fn drop_local_copy(&self, outgoing_id: i64) -> Result<Vec<i64>> {
        let Some(id) = self.local_copy_of(outgoing_id)? else { return Ok(vec![]) };
        let folders = self.message_folder_ids(id)?;
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            for f in &folders {
                tx.execute("UPDATE folders SET total=max(0, total-1) WHERE id=?1", [f])?;
            }
            tx.execute("DELETE FROM entries WHERE message_id=?1", [id])?;
            tx.execute("DELETE FROM messages WHERE id=?1", [id])?;
            tx.commit()?;
        }
        self.bodies.lock().unwrap_or_else(|e| e.into_inner()).execute("DELETE FROM bodies WHERE message_id=?1", [id])?;
        Ok(folders)
    }

    /// A message's own Message-ID, In-Reply-To and References (for replying to it).
    pub fn threading_of(&self, id: i64) -> Result<Option<crate::compose::Original>> {
        let row: Option<(Option<String>, Option<String>, Option<String>)> = self
            .rdb()
            .query_row("SELECT message_id, in_reply_to, refs FROM messages WHERE id=?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        Ok(row.map(|(message_id, in_reply_to, refs)| crate::compose::Original {
            message_id,
            in_reply_to,
            references: refs.map(|r| r.split_whitespace().map(String::from).collect()).unwrap_or_default(),
            ..Default::default()
        }))
    }

    /// Gmail's X-GM-MSGID for a message, if known.
    /// The message's Message-ID header (without brackets).
    pub fn message_header_id(&self, id: i64) -> Result<Option<String>> {
        let v: Option<Option<String>> =
            self.rdb().query_row("SELECT message_id FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?;
        Ok(v.flatten())
    }

    /// Copies placed locally (a move) still waiting for their address: (folder id, raw name).
    pub fn message_waiting_copies(&self, id: i64) -> Result<Vec<(i64, String)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT f.id, f.raw_name FROM entries e JOIN folders f ON f.id=e.folder_id
             WHERE e.message_id=?1 AND e.uid IS NULL AND e.remote_id IS NULL",
        )?;
        let rows = stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Which of `among` (an action's messages) a server command was for: by the folder and address
    /// it was sent to (as they were before the action: `snap`), its Gmail id, or its
    /// Message-ID. Empty when it can't be told (an append, or a message not among them).
    pub fn messages_of_op(&self, account_id: i64, op: &crate::actions::ServerOp, snap: &Snapshot) -> Result<Vec<i64>> {
        use crate::actions::ServerOp;
        let among = snap.message_ids();
        let db = self.rdb();
        let by_address = |folder: &str, at: &[crate::actions::Remote]| -> Result<Vec<i64>> {
            let fid: Option<i64> = db
                .query_row("SELECT id FROM folders WHERE account_id=?1 AND raw_name=?2", params![account_id, folder], |r| r.get(0))
                .optional()?;
            let Some(fid) = fid else { return Ok(vec![]) };
            let mut out: Vec<i64> = snap
                .entries
                .iter()
                .filter(|e| e.folder_id == fid && crate::actions::Remote::of(e.uid, e.remote_id.clone()).is_some_and(|a| at.contains(&a)))
                .map(|e| e.message_id)
                .collect();
            out.dedup();
            Ok(out)
        };
        let by_header = |header: &str| -> Result<Vec<i64>> {
            let h = header.trim().trim_matches(['<', '>']);
            let mut stmt = db.prepare_cached("SELECT id FROM messages WHERE account_id=?1 AND message_id=?2")?;
            let ids: Vec<i64> = stmt.query_map(params![account_id, h], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            Ok(ids.into_iter().filter(|id| among.contains(id)).collect())
        };
        match op {
            ServerOp::Labels { folder, at, .. } | ServerOp::Move { folder, at, .. } | ServerOp::Flags { folder, at, .. } | ServerOp::Expunge { folder, at } => {
                by_address(folder, std::slice::from_ref(at))
            }
            ServerOp::FlagsMany { folder, at, .. }
            | ServerOp::MoveMany { folder, at, .. }
            | ServerOp::LabelsMany { folder, at, .. }
            | ServerOp::ExpungeMany { folder, at } => by_address(folder, at),
            ServerOp::Find { gm_msgid, .. } => {
                let mut stmt = db.prepare_cached("SELECT id FROM messages WHERE account_id=?1 AND gm_msgid=?2")?;
                let ids: Vec<i64> = stmt.query_map(params![account_id, *gm_msgid as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
                Ok(ids.into_iter().filter(|id| among.contains(id)).collect())
            }
            ServerOp::FindByMessageId { message_id, .. } | ServerOp::Graph { message_id, .. } | ServerOp::GraphReport { message_id, .. } => {
                by_header(message_id)
            }
            // A transfer refused puts back the whole action: the removal after it may be one
            // command for several messages (`batch_moves`).
            ServerOp::Append { .. } | ServerOp::Transfer { .. } | ServerOp::Draft { .. } => Ok(vec![]),
        }
    }

    /// The messages of an action that `ops`, its commands not sent, were for. None when one of
    /// them can't be tied to its messages: then it's all of them.
    pub fn messages_of_ops(&self, account_id: i64, ops: &[crate::actions::ServerOp], snap: &Snapshot) -> Result<Option<Vec<i64>>> {
        let mut out = std::collections::BTreeSet::new();
        for op in ops {
            let these = self.messages_of_op(account_id, op, snap)?;
            if these.is_empty() {
                return Ok(None);
            }
            out.extend(these);
        }
        Ok(Some(out.into_iter().collect()))
    }

    pub fn message_gm_msgid(&self, id: i64) -> Result<Option<u64>> {
        let v: Option<Option<i64>> =
            self.rdb().query_row("SELECT gm_msgid FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?;
        Ok(v.flatten().map(|v| v as u64))
    }

    /// Folder ids a message is in (with or without a UID).
    /// The message `id` replies to (its In-Reply-To), when that's stored in the same account.
    pub fn replied_to(&self, id: i64) -> Result<Option<i64>> {
        let db = self.rdb();
        let row: Option<(i64, Option<String>)> = db
            .query_row("SELECT account_id, in_reply_to FROM messages WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((account_id, Some(in_reply_to))) = row else { return Ok(None) };
        // One message, as the header means; a sender that put several there: the first.
        let Some(original) = referenced_ids(Some(&in_reply_to), None).into_iter().next() else { return Ok(None) };
        Ok(db
            .query_row(
                "SELECT id FROM messages WHERE account_id=?1 AND message_id=?2 AND id<>?3 ORDER BY id LIMIT 1",
                params![account_id, original, id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The user's own replies to message `id` (in Sent, one on its way too), newest first.
    pub fn own_replies_to(&self, id: i64) -> Result<Vec<i64>> {
        let db = self.rdb();
        let row: Option<(i64, Option<i64>, Option<String>)> = db
            .query_row("SELECT account_id, thread_id, message_id FROM messages WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((account_id, Some(thread), Some(message_id))) = row else { return Ok(Vec::new()) };
        let mut stmt = db.prepare_cached(
            "SELECT m.id, m.in_reply_to FROM messages m WHERE m.thread_id=?1 AND m.account_id=?2 AND m.in_reply_to IS NOT NULL
               AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id WHERE e.message_id = m.id AND f.role = 'sent')
             ORDER BY m.date DESC, m.id DESC",
        )?;
        let rows = stmt.query_map(params![thread, account_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = Vec::new();
        for row in rows {
            let (reply, to) = row?;
            if referenced_ids(Some(&to), None).contains(&message_id) {
                out.push(reply);
            }
        }
        Ok(out)
    }

    /// Whether message `id`'s From domain is vouched for, from its stored headers `raw`: the
    /// account's server checks senders (`Core::server_checks_senders`) and its topmost
    /// Authentication-Results passes for that domain (`mime::sender_vouched`); or it's the
    /// user's own, in Sent or Drafts. Only then is the domain's picture shown (#103): a forged
    /// message doesn't get the company's logo.
    /// And its sender's check as stored (`sender_auth_of`): (from_vouched, sender_auth).
    fn sender_marks(&self, id: i64, raw: &[u8]) -> Result<(bool, i64)> {
        let row: Option<(i64, String, bool)> = self
            .rdb()
            .query_row(&format!("SELECT account_id, from_addr, {OWN} FROM messages m WHERE id=?1"), [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        let Some((account_id, from_addr, own)) = row else { return Ok((false, 0)) };
        let account = self.accounts()?.into_iter().find(|a| a.id == account_id);
        let vouched = own || account.as_ref().is_some_and(|a| vouched_by(a, &from_addr, raw));
        Ok((vouched, sender_auth_of(account.as_ref(), &from_addr, own, raw)))
    }

    /// Whether message `id`'s From domain is vouched for, as recorded (false: not, or not known).
    pub fn is_from_vouched(&self, id: i64) -> Result<bool> {
        Ok(self.rdb().query_row("SELECT from_vouched IS 1 FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?.unwrap_or(false))
    }

    /// Fill in `from_vouched` and `sender_auth` (#104) for up to `batch` bodies stored before
    /// they were recorded, from the message after `after` on: the last one done, None once there
    /// are none left. Run in the background after an upgrade (`Core::mark_vouched_senders`), so
    /// it reads only the start of each body (the headers are there), and writes a batch at a
    /// time. Each is set only where it's missing: a domain's picture doesn't go and come back.
    pub fn mark_vouched_senders(&self, after: i64, batch: u32) -> Result<Option<i64>> {
        let rows: Vec<(i64, i64, String, bool)> = self
            .rdb()
            .prepare(&format!(
                "SELECT id, account_id, from_addr, {OWN} FROM messages m
                 WHERE id > ?1 AND has_body=1 AND (from_vouched IS NULL OR sender_auth IS NULL) ORDER BY id LIMIT ?2"
            ))?
            .query_map(params![after, batch], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let Some(last) = rows.last().map(|r| r.0) else { return Ok(None) };
        let accounts = self.accounts()?;
        let mut found = Vec::with_capacity(rows.len());
        {
            let bodies = self.read_bodies();
            let mut head = bodies.prepare_cached("SELECT substr(raw, 1, 65536) FROM bodies WHERE message_id=?1")?;
            for (id, account_id, from_addr, own) in rows {
                let raw: Option<Vec<u8>> = head.query_row([id], |r| r.get(0)).optional()?;
                let account = accounts.iter().find(|a| a.id == account_id);
                let vouched = own || matches!((&raw, account), (Some(raw), Some(a)) if vouched_by(a, &from_addr, raw));
                let auth = raw.as_deref().map_or(0, |raw| sender_auth_of(account, &from_addr, own, raw));
                found.push((id, vouched, auth));
            }
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        {
            let mut set = tx.prepare_cached(
                "UPDATE messages SET from_vouched=coalesce(from_vouched, ?2), sender_auth=coalesce(sender_auth, ?3) WHERE id=?1",
            )?;
            for (id, vouched, auth) in found {
                set.execute(params![id, vouched, auth])?;
            }
        }
        tx.commit()?;
        Ok(Some(last))
    }

    /// Fill in `list_id` for up to `batch` bodies stored before it was recorded, from the
    /// message after `after` on: the last one done, None once there are none left. As
    /// `mark_vouched_senders`: in the background after an upgrade, the start of each body only.
    pub fn mark_list_ids(&self, after: i64, batch: u32) -> Result<Option<i64>> {
        let ids: Vec<i64> = self
            .rdb()
            .prepare("SELECT id FROM messages WHERE id > ?1 AND has_body=1 AND list_id IS NULL ORDER BY id LIMIT ?2")?
            .query_map(params![after, batch], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let Some(&last) = ids.last() else { return Ok(None) };
        let mut found = Vec::with_capacity(ids.len());
        {
            let bodies = self.read_bodies();
            let mut head = bodies.prepare_cached("SELECT substr(raw, 1, 65536) FROM bodies WHERE message_id=?1")?;
            for id in ids {
                let raw: Option<Vec<u8>> = head.query_row([id], |r| r.get(0)).optional()?;
                let list = raw.and_then(|raw| crate::unsubscribe::list_headers_of(&raw).list_id).unwrap_or_default();
                found.push((id, list));
            }
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        {
            let mut set = tx.prepare_cached("UPDATE messages SET list_id=?2 WHERE id=?1 AND list_id IS NULL")?;
            for (id, list) in found {
                set.execute(params![id, list])?;
            }
        }
        tx.commit()?;
        Ok(Some(last))
    }

    /// How many messages of a list an account has, and how many of them were read, leaving out
    /// what's only in Trash or Spam: by its List-Id (`list_id`), counting the sender's messages
    /// whose List-Id isn't known yet (their body isn't here) as the list's; else every message
    /// from `from`.
    pub fn list_counts(&self, account_id: i64, list_id: Option<&str>, from: &str) -> Result<(u32, u32)> {
        let which = match list_id {
            Some(_) => "(m.list_id = ?2 OR (m.list_id IS NULL AND lower(m.from_addr) = lower(?3)))",
            None => "lower(m.from_addr) = lower(?3)",
        };
        Ok(self.rdb().query_row(
            &format!(
                "SELECT count(*), coalesce(sum(m.flags & ?4 <> 0), 0) FROM messages m
                 WHERE m.account_id = ?1 AND {which}
                   AND EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                               WHERE e.message_id = m.id AND coalesce(f.role, '') NOT IN ('trash', 'junk'))"
            ),
            params![account_id, list_id, from, flags::SEEN],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    /// Remember that the user unsubscribed from `list` (`unsubscribe::list_key`) in an account.
    pub fn set_unsubscribed(&self, account_id: i64, list: &str, method: &str, at: i64) -> Result<()> {
        self.db().execute(
            "INSERT INTO unsubscribed (account_id, list, at, method) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(account_id, list) DO UPDATE SET at=excluded.at, method=excluded.method",
            params![account_id, list, at, method],
        )?;
        Ok(())
    }

    /// When the user unsubscribed from `list` in an account, if they did.
    pub fn unsubscribed_at(&self, account_id: i64, list: &str) -> Result<Option<i64>> {
        Ok(self
            .rdb()
            .query_row("SELECT at FROM unsubscribed WHERE account_id=?1 AND list=?2", params![account_id, list], |r| r.get(0))
            .optional()?)
    }

    /// Whether message `id` is only in Trash or Spam (or in no folder).
    pub fn only_in_trash_or_spam(&self, id: i64) -> Result<bool> {
        Ok(self.rdb().query_row(
            "SELECT NOT EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                                WHERE e.message_id = ?1 AND coalesce(f.role, '') NOT IN ('trash', 'junk'))",
            [id],
            |r| r.get(0),
        )?)
    }

    /// Whether message `id` is in a Spam folder.
    pub fn in_junk(&self, id: i64) -> Result<bool> {
        Ok(self.rdb().query_row(
            "SELECT EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                            WHERE e.message_id = ?1 AND f.role = 'junk')",
            [id],
            |r| r.get(0),
        )?)
    }

    /// Whether message `id` is in a Sent or Drafts folder: the user's own, sent or being written.
    pub fn in_sent_or_drafts(&self, id: i64) -> Result<bool> {
        Ok(self.rdb().query_row(
            "SELECT EXISTS (SELECT 1 FROM entries e JOIN folders f ON f.id = e.folder_id
                            WHERE e.message_id = ?1 AND f.role IN ('sent', 'drafts'))",
            [id],
            |r| r.get(0),
        )?)
    }

    pub fn message_folder_ids(&self, id: i64) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT folder_id FROM entries WHERE message_id=?1")?;
        let rows = stmt.query_map([id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // ---- tags --------------------------------------------------------------------------------

    /// Tag definitions plus keywords seen on messages that have none (shown under their keyword).
    pub fn tags(&self) -> Result<Vec<crate::tags::TagDef>> {
        let db = self.rdb();
        let mut out: Vec<crate::tags::TagDef> = {
            let mut stmt = db.prepare_cached("SELECT keyword, name, color, position FROM tags ORDER BY position, name")?;
            stmt.query_map([], |r| {
                Ok(crate::tags::TagDef { keyword: r.get(0)?, name: r.get(1)?, color: r.get(2)?, position: r.get(3)?, defined: true })
            })?
            .collect::<rusqlite::Result<_>>()?
        };
        let mut stmt = db.prepare_cached("SELECT DISTINCT keywords FROM messages WHERE keywords != ''")?;
        let combos: Vec<String> = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        let mut extra: Vec<String> = Vec::new();
        for c in combos {
            for k in crate::tags::visible(&c) {
                if !out.iter().any(|t| t.keyword == k) && !extra.contains(&k) {
                    extra.push(k);
                }
            }
        }
        extra.sort();
        let base = out.len() as i64;
        for (i, k) in extra.into_iter().enumerate() {
            out.push(crate::tags::TagDef {
                color: crate::tags::generated_color(&k),
                name: k.clone(),
                keyword: k,
                position: base + i as i64,
                defined: false,
            });
        }
        Ok(out)
    }

    /// Create or update a tag definition. A new tag without a keyword gets Thunderbird's keyword
    /// for its name. Returns the keyword.
    pub fn set_tag(&self, keyword: Option<&str>, name: &str, color: &str) -> Result<String> {
        let name = name.trim();
        if name.is_empty() {
            anyhow::bail!("A tag needs a name.");
        }
        let db = self.db();
        let keyword = match keyword {
            Some(k) => crate::tags::normalize(k),
            None => {
                let k = crate::tags::keyword_for_name(name);
                let taken: bool = db.prepare_cached("SELECT 1 FROM tags WHERE keyword=?1")?.exists([&k])?;
                if taken {
                    anyhow::bail!("A tag with that name already exists.");
                }
                k
            }
        };
        let position: i64 = db
            .query_row("SELECT position FROM tags WHERE keyword=?1", [&keyword], |r| r.get(0))
            .optional()?
            .unwrap_or(db.query_row("SELECT coalesce(max(position), -1) + 1 FROM tags", [], |r| r.get(0))?);
        db.execute(
            "INSERT INTO tags (keyword, name, color, position) VALUES (?1,?2,?3,?4)
             ON CONFLICT(keyword) DO UPDATE SET name=excluded.name, color=excluded.color",
            params![keyword, name, color, position],
        )?;
        Ok(keyword)
    }

    // ---- address book -----------------------------------------------------------------------

    pub fn cards(&self) -> Result<Vec<crate::addressbook::Card>> {
        let mut cards = self.cards_where(None)?;
        cards.sort_by(|a, b| a.title().to_lowercase().cmp(&b.title().to_lowercase()).then(a.id.cmp(&b.id)));
        Ok(cards)
    }

    /// Every card, or (`Some(id)`) just that one.
    fn cards_where(&self, id: Option<i64>) -> Result<Vec<crate::addressbook::Card>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT b.id, b.name, b.emails, b.phones, b.company, b.notes, l.account_id,
                    -- As gcontacts::groups_of: Google's memberships, Outlook's categories. Kept
                    -- only here: its groups here.
                    (SELECT json_group_array(g) FROM (
                       SELECT json_extract(m.value, '$.contactGroupMembership.contactGroupResourceName') AS g
                       FROM json_each(l.raw, '$.memberships') m
                       UNION ALL
                       SELECT 'category/' || c.value FROM json_each(l.raw, '$.categories') c
                       UNION ALL
                       SELECT k.resource FROM card_groups k WHERE k.card_id = b.id AND l.card_id IS NULL)
                     WHERE g IS NOT NULL),
                    b.first, b.last,
                    -- Not kept yet: as Google or Outlook has it, unless changed here since
                    l.resource IS NOT NULL AND l.dirty = 0,
                    coalesce(json_extract(l.raw, '$.names[0].givenName'), json_extract(l.raw, '$.givenName'), ''),
                    coalesce(json_extract(l.raw, '$.names[0].middleName'), json_extract(l.raw, '$.middleName'), ''),
                    coalesce(json_extract(l.raw, '$.names[0].familyName'), json_extract(l.raw, '$.surname'), ''),
                    b.email_labels, b.phone_labels, CASE WHEN b.email_labels IS NULL THEN l.raw END
             FROM address_book b LEFT JOIN card_links l ON l.card_id = b.id
             WHERE ?1 IS NULL OR b.id = ?1",
        )?;
        let cards: Vec<crate::addressbook::Card> = stmt
            .query_map([id], |r| {
                let name: String = r.get(1)?;
                let (first, last) = match (r.get::<_, Option<String>>(8)?, r.get::<_, Option<String>>(9)?) {
                    (Some(first), Some(last)) => (first, last),
                    _ if r.get(10)? => {
                        let part = |i| r.get::<_, String>(i).map(|s| s.trim().to_string());
                        crate::gcontacts::name_parts(&name, [part(11)?, part(12)?], part(13)?)
                    }
                    _ => crate::addressbook::split_name(&name),
                };
                let (emails, phones): (Vec<String>, Vec<String>) =
                    (serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(), serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default());
                let known = |i| Ok::<_, rusqlite::Error>(r.get::<_, Option<String>>(i)?.and_then(|j| serde_json::from_str::<Vec<(String, String)>>(&j).ok()).unwrap_or_default());
                let (email_labels, phone_labels) = match r.get::<_, Option<String>>(16)?.and_then(|raw| serde_json::from_str(&raw).ok()) {
                    Some(raw) => crate::gcontacts::labels_there(&raw),
                    None => (known(14)?, known(15)?),
                };
                // (Two the same: each its own.)
                let of = |values: &[String], mut labels: Vec<(String, String)>| -> Vec<String> {
                    values.iter().map(|v| labels.iter().position(|l| l.0.eq_ignore_ascii_case(v)).map(|i| labels.remove(i).1).unwrap_or_default()).collect()
                };
                Ok(crate::addressbook::Card {
                    id: r.get(0)?,
                    email_labels: of(&emails, email_labels),
                    phone_labels: of(&phones, phone_labels),
                    name,
                    first,
                    last,
                    emails,
                    phones,
                    company: r.get(4)?,
                    notes: r.get(5)?,
                    google: r.get(6)?,
                    groups: r.get::<_, Option<String>>(7)?.and_then(|g| serde_json::from_str(&g).ok()).unwrap_or_default(),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(cards)
    }

    /// Save a card (new when its id is 0); returns its id.
    pub fn save_card(&self, card: crate::addressbook::Card) -> Result<i64> {
        let was = if card.id == 0 { None } else { self.card(card.id)? };
        let mut card = card.with_name(was.as_ref());
        if let Some(was) = &was {
            card = card.with_labels(was);
        }
        write_card(&self.db(), card)
    }
    pub fn delete_card(&self, id: i64) -> Result<()> {
        let db = self.db();
        db.execute("DELETE FROM address_book WHERE id=?1", [id])?;
        db.execute("DELETE FROM card_links WHERE card_id=?1", [id])?;
        db.execute("DELETE FROM card_photos WHERE card_id=?1", [id])?;
        Ok(())
    }

    /// The groups of contacts kept only here, by name.
    pub fn local_groups(&self) -> Result<Vec<crate::gcontacts::ContactGroup>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT id, name FROM local_groups")?;
        let mut groups: Vec<crate::gcontacts::ContactGroup> = stmt
            .query_map([], |r| Ok(crate::gcontacts::ContactGroup { resource: format!("local/{}", r.get::<_, i64>(0)?), name: r.get(1)? }))?
            .collect::<rusqlite::Result<_>>()?;
        groups.sort_by_cached_key(|g| g.name.to_lowercase());
        Ok(groups)
    }

    /// Make a group (`resource` None) or rename one; returns its resource.
    pub fn save_local_group(&self, resource: Option<&str>, name: &str) -> Result<String> {
        let name = name.trim();
        if name.is_empty() {
            anyhow::bail!("Give the group a name.");
        }
        if self.local_groups()?.iter().any(|g| Some(g.resource.as_str()) != resource && g.name.to_lowercase() == name.to_lowercase()) {
            anyhow::bail!("There's already a group named {name}.");
        }
        let db = self.db();
        let Some(resource) = resource else {
            db.execute("INSERT INTO local_groups (name) VALUES (?1)", [name])?;
            return Ok(format!("local/{}", db.last_insert_rowid()));
        };
        if db.execute("UPDATE local_groups SET name=?2 WHERE 'local/' || id = ?1", params![resource, name])? == 0 {
            anyhow::bail!("That group no longer exists.");
        }
        Ok(resource.to_string())
    }

    /// Delete a group; the contacts in it stay.
    pub fn delete_local_group(&self, resource: &str) -> Result<()> {
        self.db().execute("DELETE FROM local_groups WHERE 'local/' || id = ?1", [resource])?;
        Ok(())
    }

    /// Put a contact kept only here in a group (or star it), or take it out.
    pub fn set_card_group(&self, card_id: i64, resource: &str, on: bool) -> Result<()> {
        let db = self.db();
        if !on {
            db.execute("DELETE FROM card_groups WHERE card_id=?1 AND resource=?2", params![card_id, resource])?;
            return Ok(());
        }
        let has = |sql: &str, p: &dyn rusqlite::ToSql| db.query_row(sql, [p], |r| r.get::<_, bool>(0));
        if !has("SELECT EXISTS (SELECT 1 FROM address_book WHERE id=?1)", &card_id)? {
            anyhow::bail!("That contact no longer exists.");
        }
        if has("SELECT EXISTS (SELECT 1 FROM card_links WHERE card_id=?1)", &card_id)? {
            anyhow::bail!("This contact's groups are changed in Google Contacts or Outlook.");
        }
        if resource != LOCAL_STARRED && !has("SELECT EXISTS (SELECT 1 FROM local_groups WHERE 'local/' || id = ?1)", &resource)? {
            anyhow::bail!("That group no longer exists.");
        }
        db.execute("INSERT OR IGNORE INTO card_groups (card_id, resource) VALUES (?1,?2)", params![card_id, resource])?;
        Ok(())
    }

    #[cfg(test)]
    pub fn forget_labels(&self, card_id: i64) {
        self.db().execute("UPDATE address_book SET email_labels=NULL, phone_labels=NULL WHERE id=?1", [card_id]).unwrap();
    }

    /// Every address in the address book.
    pub fn address_book_emails(&self) -> Result<Vec<String>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT j.value FROM address_book b, json_each(b.emails) j")?;
        Ok(stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn card(&self, id: i64) -> Result<Option<crate::addressbook::Card>> {
        Ok(self.cards_where(Some(id))?.into_iter().next())
    }

    // ---- Google Contacts, and Outlook's (crate::gcontacts, crate::ocontacts) --------------------------------------------------

    pub fn google_links(&self) -> Result<Vec<crate::gcontacts::GoogleLink>> {
        let links = self.google_links_only()?;
        links
            .into_iter()
            .map(|mut l| {
                l.groups = self.contact_groups(l.account_id)?;
                Ok(l)
            })
            .collect()
    }

    fn google_links_only(&self) -> Result<Vec<crate::gcontacts::GoogleLink>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT g.account_id, g.google_email, g.sync_token, g.synced, g.error,
                    (SELECT count(*) FROM card_links l WHERE l.account_id = g.account_id),
                    (SELECT a.auth FROM accounts a WHERE a.id = g.account_id) = 'microsoft'
             FROM google_links g ORDER BY g.account_id",
        )?;
        Ok(stmt
            .query_map([], |r| {
                let kind = if r.get::<_, Option<bool>>(6)?.unwrap_or(false) { crate::gcontacts::LinkKind::Outlook } else { crate::gcontacts::LinkKind::Google };
                let google_email: String = r.get(1)?;
                Ok(crate::gcontacts::GoogleLink {
                    account_id: r.get(0)?,
                    kind,
                    photos: crate::gcontacts::PhotoEdits::of(kind, &google_email),
                    google_email,
                    sync_token: r.get(2)?,
                    synced: r.get(3)?,
                    error: r.get(4)?,
                    count: r.get(5)?,
                    groups: Vec::new(),
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// An account's groups in Google Contacts, in the order shown.
    pub fn contact_groups(&self, account_id: i64) -> Result<Vec<crate::gcontacts::ContactGroup>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT resource, name FROM contact_groups WHERE account_id=?1 ORDER BY position")?;
        Ok(stmt
            .query_map([account_id], |r| Ok(crate::gcontacts::ContactGroup { resource: r.get(0)?, name: r.get(1)? }))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn set_contact_groups(&self, account_id: i64, groups: &[crate::gcontacts::ContactGroup]) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM contact_groups WHERE account_id=?1", [account_id])?;
        for (i, g) in groups.iter().enumerate() {
            tx.execute(
                "INSERT OR REPLACE INTO contact_groups (account_id, position, resource, name) VALUES (?1,?2,?3,?4)",
                params![account_id, i as i64, g.resource, g.name],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn google_link(&self, account_id: i64) -> Result<Option<crate::gcontacts::GoogleLink>> {
        Ok(self.google_links()?.into_iter().find(|l| l.account_id == account_id))
    }

    /// Linked (again): a new sign-in starts with a full sync.
    pub fn set_google_link(&self, account_id: i64, google_email: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO google_links (account_id, google_email) VALUES (?1, ?2)
             ON CONFLICT(account_id) DO UPDATE SET google_email=?2, sync_token=NULL, error=NULL",
            params![account_id, google_email],
        )?;
        Ok(())
    }

    /// How a sync went: where it left off (`token`: None keeps the old one), when, what failed.
    pub fn set_google_sync(&self, account_id: i64, token: Option<&str>, synced: Option<i64>, error: Option<&str>) -> Result<()> {
        self.db().execute(
            "UPDATE google_links SET sync_token=coalesce(?2, sync_token), synced=coalesce(?3, synced), error=?4 WHERE account_id=?1",
            params![account_id, token, synced, error],
        )?;
        Ok(())
    }

    /// Unlinked: the link, the cards that came from it, and what was waiting to be sent go.
    /// Nothing is changed in Google.
    pub fn remove_google_link(&self, account_id: i64) -> Result<()> {
        let db = self.db();
        db.execute("DELETE FROM address_book WHERE id IN (SELECT card_id FROM card_links WHERE account_id=?1)", [account_id])?;
        db.execute("DELETE FROM card_photos WHERE card_id IN (SELECT card_id FROM card_links WHERE account_id=?1)", [account_id])?;
        db.execute("DELETE FROM card_links WHERE account_id=?1", [account_id])?;
        db.execute("DELETE FROM card_tombstones WHERE account_id=?1", [account_id])?;
        db.execute("DELETE FROM contact_groups WHERE account_id=?1", [account_id])?;
        db.execute("DELETE FROM google_links WHERE account_id=?1", [account_id])?;
        Ok(())
    }

    pub fn card_links(&self, account_id: i64) -> Result<Vec<crate::gcontacts::CardLink>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT card_id, account_id, resource, etag, raw, dirty FROM card_links WHERE account_id=?1")?;
        Ok(stmt
            .query_map([account_id], |r| {
                Ok(crate::gcontacts::CardLink {
                    card_id: r.get(0)?,
                    account_id: r.get(1)?,
                    resource: r.get(2)?,
                    etag: r.get(3)?,
                    raw: r.get(4)?,
                    dirty: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn card_link(&self, card_id: i64) -> Result<Option<crate::gcontacts::CardLink>> {
        let db = self.rdb();
        Ok(db
            .query_row("SELECT card_id, account_id, resource, etag, raw, dirty FROM card_links WHERE card_id=?1", [card_id], |r| {
                Ok(crate::gcontacts::CardLink {
                    card_id: r.get(0)?,
                    account_id: r.get(1)?,
                    resource: r.get(2)?,
                    etag: r.get(3)?,
                    raw: r.get(4)?,
                    dirty: r.get(5)?,
                })
            })
            .optional()?)
    }

    /// The contacts that may have a picture of their own (Google's, Outlook's, or one chosen
    /// here) with this address, oldest first: whose picture a sender gets.
    pub fn pictured_cards_with_email(&self, addr: &str) -> Result<Vec<i64>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT b.id FROM address_book b LEFT JOIN card_links l ON l.card_id = b.id
             WHERE (l.raw IS NOT NULL OR EXISTS (SELECT 1 FROM card_own_photos p WHERE p.card_id = b.id))
               AND EXISTS (SELECT 1 FROM json_each(b.emails) j WHERE lower(j.value) = lower(?1))
             ORDER BY b.id",
        )?;
        let ids = stmt.query_map([addr.trim()], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(ids)
    }

    /// The picture chosen here for a contact (empty: none), and the version it became when sent.
    pub fn own_photo(&self, card_id: i64) -> Result<Option<(Vec<u8>, Option<String>)>> {
        Ok(self
            .rdb()
            .query_row("SELECT data, sent FROM card_own_photos WHERE card_id=?1", [card_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?)
    }

    /// Choose a contact's picture (empty: none), to send at the next sync; None: forget the choice.
    pub fn set_own_photo(&self, card_id: i64, jpeg: Option<&[u8]>) -> Result<()> {
        match jpeg {
            Some(data) => self.db().execute("INSERT OR REPLACE INTO card_own_photos (card_id, data, sent) VALUES (?1, ?2, NULL)", params![card_id, data])?,
            None => self.db().execute("DELETE FROM card_own_photos WHERE card_id=?1", [card_id])?,
        };
        Ok(())
    }

    /// An account's contacts with a picture to send: (card, contact there, the picture).
    pub fn photos_to_send(&self, account_id: i64) -> Result<Vec<(i64, String, Vec<u8>)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(
            "SELECT p.card_id, l.resource, p.data FROM card_own_photos p JOIN card_links l ON l.card_id = p.card_id
             WHERE l.account_id = ?1 AND l.resource IS NOT NULL AND p.sent IS NULL ORDER BY p.card_id",
        )?;
        Ok(stmt.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// `jpeg` was sent, and is `version` there; unless another was chosen meanwhile.
    pub fn photo_sent(&self, card_id: i64, jpeg: &[u8], version: &str) -> Result<()> {
        self.db().execute("UPDATE card_own_photos SET sent=?3 WHERE card_id=?1 AND data=?2", params![card_id, jpeg, version])?;
        Ok(())
    }

    /// A contact's picture as fetched: (the url it came from, its type, the image).
    pub fn card_photo(&self, card_id: i64) -> Result<Option<(String, String, Vec<u8>)>> {
        Ok(self
            .rdb()
            .query_row("SELECT url, mime, data FROM card_photos WHERE card_id=?1", [card_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?)
    }

    pub fn save_card_photo(&self, card_id: i64, url: &str, mime: &str, data: &[u8]) -> Result<()> {
        self.db().execute(
            "INSERT OR REPLACE INTO card_photos (card_id, url, mime, data) VALUES (?1, ?2, ?3, ?4)",
            params![card_id, url, mime, data],
        )?;
        Ok(())
    }

    /// The user changed a Google contact: one more edit to send (`card_links.dirty` counts
    /// them, in one statement, so a sync running meanwhile can tell).
    pub fn mark_card_edited(&self, card_id: i64) -> Result<()> {
        self.db().execute("UPDATE card_links SET dirty = dirty + 1 WHERE card_id=?1", [card_id])?;
        Ok(())
    }

    /// How many edits of a card are still to send.
    pub fn card_link_edits(&self, card_id: i64) -> Result<i64> {
        Ok(self.db().query_row("SELECT dirty FROM card_links WHERE card_id=?1", [card_id], |r| r.get(0)).optional()?.unwrap_or(0))
    }

    /// A sync sent a card as it was after `sent` edits: the person Google keeps now, and those
    /// edits done. Any made while it was being sent stay, to go next time.
    pub fn settle_card_link(&self, l: &crate::gcontacts::CardLink, sent: i64) -> Result<()> {
        self.db().execute(
            "UPDATE card_links SET account_id=?2, resource=?3, etag=?4, raw=?5, dirty=max(dirty - ?6, 0) WHERE card_id=?1",
            params![l.card_id, l.account_id, l.resource, l.etag, l.raw, sent],
        )?;
        Ok(())
    }

    /// Google's version of a person, for a card that had no edits to send when the sync looked:
    /// the card replaced (`card`, when it differs) and the link updated, unless the user has
    /// edited the card since. Then only the link's copy of the person is updated, and the edit
    /// goes at the next sync, on top of it. Checked and written under one lock. Whether the
    /// card was replaced.
    pub fn apply_google_person(&self, card: Option<crate::addressbook::Card>, l: &crate::gcontacts::CardLink) -> Result<bool> {
        let db = self.db();
        let tx = db.unchecked_transaction()?;
        let edits: i64 = tx.query_row("SELECT dirty FROM card_links WHERE card_id=?1", [l.card_id], |r| r.get(0)).optional()?.unwrap_or(0);
        if edits > 0 {
            tx.execute(
                "UPDATE card_links SET resource=?2, etag=?3, raw=?4 WHERE card_id=?1",
                params![l.card_id, l.resource, l.etag, l.raw],
            )?;
            tx.commit()?;
            return Ok(false);
        }
        let replaced = match card {
            Some(c) => {
                write_card(&tx, crate::addressbook::Card { id: l.card_id, ..c })?;
                true
            }
            None => false,
        };
        tx.execute(
            "INSERT OR REPLACE INTO card_links (card_id, account_id, resource, etag, raw, dirty) VALUES (?1,?2,?3,?4,?5,0)",
            params![l.card_id, l.account_id, l.resource, l.etag, l.raw],
        )?;
        tx.commit()?;
        Ok(replaced)
    }

    /// Delete a card gone from Google, unless the user has edited it since the sync looked
    /// (then it stays, and is made there again). Whether it went.
    pub fn delete_card_if_unedited(&self, card_id: i64) -> Result<bool> {
        let db = self.db();
        let tx = db.unchecked_transaction()?;
        let edits: i64 = tx.query_row("SELECT dirty FROM card_links WHERE card_id=?1", [card_id], |r| r.get(0)).optional()?.unwrap_or(0);
        if edits > 0 {
            return Ok(false);
        }
        tx.execute("DELETE FROM address_book WHERE id=?1", [card_id])?;
        tx.execute("DELETE FROM card_links WHERE card_id=?1", [card_id])?;
        tx.execute("DELETE FROM card_photos WHERE card_id=?1", [card_id])?;
        tx.commit()?;
        Ok(true)
    }

    pub fn save_card_link(&self, l: &crate::gcontacts::CardLink) -> Result<()> {
        self.db().execute(
            "INSERT OR REPLACE INTO card_links (card_id, account_id, resource, etag, raw, dirty) VALUES (?1,?2,?3,?4,?5,?6)",
            params![l.card_id, l.account_id, l.resource, l.etag, l.raw, l.dirty],
        )?;
        Ok(())
    }

    pub fn delete_card_link(&self, card_id: i64) -> Result<()> {
        self.db().execute("DELETE FROM card_links WHERE card_id=?1", [card_id])?;
        Ok(())
    }

    pub fn add_card_tombstone(&self, account_id: i64, resource: &str) -> Result<()> {
        self.db().execute("INSERT OR IGNORE INTO card_tombstones (account_id, resource) VALUES (?1, ?2)", params![account_id, resource])?;
        Ok(())
    }

    pub fn card_tombstones(&self, account_id: i64) -> Result<Vec<String>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT resource FROM card_tombstones WHERE account_id=?1")?;
        Ok(stmt.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn remove_card_tombstone(&self, account_id: i64, resource: &str) -> Result<()> {
        self.db().execute("DELETE FROM card_tombstones WHERE account_id=?1 AND resource=?2", params![account_id, resource])?;
        Ok(())
    }

    // ---- signatures -------------------------------------------------------------------------

    pub fn signatures(&self) -> Result<crate::signatures::Signatures> {
        use crate::signatures::{Signature, SignatureDefaults, Signatures};
        let db = self.rdb();
        let signatures = db
            .prepare_cached("SELECT id, name, html FROM signatures ORDER BY position, id")?
            .query_map([], |r| Ok(Signature { id: r.get(0)?, name: r.get(1)?, html: r.get(2)? }))?
            .collect::<rusqlite::Result<_>>()?;
        let defaults = db
            .prepare_cached("SELECT account_id, new_id, reply_id FROM signature_defaults ORDER BY account_id")?
            .query_map([], |r| Ok(SignatureDefaults { account_id: r.get(0)?, new_id: r.get(1)?, reply_id: r.get(2)? }))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Signatures { signatures, defaults })
    }

    /// Create (`id` None) or change a signature; returns its id. A new one is listed last.
    pub fn save_signature(&self, id: Option<i64>, name: &str, html: &str) -> Result<i64> {
        let name = name.trim();
        if name.is_empty() {
            anyhow::bail!("A signature needs a name.");
        }
        let db = self.db();
        match id {
            Some(id) => {
                let n = db.execute("UPDATE signatures SET name=?2, html=?3 WHERE id=?1", params![id, name, html])?;
                if n == 0 {
                    anyhow::bail!("That signature no longer exists.");
                }
                Ok(id)
            }
            None => {
                db.execute(
                    "INSERT INTO signatures (name, html, position)
                     VALUES (?1, ?2, (SELECT coalesce(max(position), -1) + 1 FROM signatures))",
                    params![name, html],
                )?;
                Ok(db.last_insert_rowid())
            }
        }
    }

    /// What each signature is known by among the user's computers (`settings_sync`), by its id here:
    /// one that isn't yet is given a random one.
    pub fn signature_ids(&self) -> Result<std::collections::HashMap<i64, String>> {
        let db = self.db();
        db.execute(
            "INSERT INTO signature_ids (signature_id, shared)
             SELECT id, lower(hex(randomblob(8))) FROM signatures WHERE id NOT IN (SELECT signature_id FROM signature_ids)",
            [],
        )?;
        let ids = db.prepare_cached("SELECT signature_id, shared FROM signature_ids")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(ids)
    }

    /// The signature `id` is the one the other computers know by `shared` (None: one of its own).
    pub fn set_signature_id(&self, id: i64, shared: Option<&str>) -> Result<()> {
        let db = self.db();
        match shared {
            Some(shared) => db.execute("INSERT INTO signature_ids (signature_id, shared) VALUES (?1, ?2) ON CONFLICT(signature_id) DO UPDATE SET shared=excluded.shared", params![id, shared])?,
            None => db.execute("DELETE FROM signature_ids WHERE signature_id=?1", [id])?,
        };
        Ok(())
    }

    /// Delete a signature; accounts using it by default then have none.
    /// Delete a signature: the addresses that sent with it send with none (an account's own
    /// address, and another address that had chosen it: None, not its account's, which may be
    /// another signature).
    pub fn delete_signature(&self, id: i64) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("UPDATE signature_defaults SET new_id=NULL WHERE new_id=?1", [id])?;
        tx.execute("UPDATE signature_defaults SET reply_id=NULL WHERE reply_id=?1", [id])?;
        tx.execute("UPDATE identities SET new_sig=NULL, new_none=1 WHERE new_sig=?1", [id])?;
        tx.execute("UPDATE identities SET reply_sig=NULL, reply_none=1 WHERE reply_sig=?1", [id])?;
        tx.execute("DELETE FROM signatures WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    /// An account's default signatures, for new messages and for replies and forwards.
    pub fn set_signature_defaults(&self, account_id: i64, new_id: Option<i64>, reply_id: Option<i64>) -> Result<()> {
        self.db().execute(
            "INSERT INTO signature_defaults (account_id, new_id, reply_id) VALUES (?1, ?2, ?3)
             ON CONFLICT(account_id) DO UPDATE SET new_id=excluded.new_id, reply_id=excluded.reply_id",
            params![account_id, new_id, reply_id],
        )?;
        Ok(())
    }

    /// Forget a tag's definition (messages keep the keyword; it's then shown as an undefined tag).
    pub fn delete_tag(&self, keyword: &str) -> Result<()> {
        self.db().execute("DELETE FROM tags WHERE keyword=?1", [crate::tags::normalize(keyword)])?;
        Ok(())
    }

    /// Keyword for a `tag:` search term: a defined tag's name (case-insensitive), else the term
    /// itself as a keyword.
    pub fn tag_keyword(&self, term: &str) -> Result<String> {
        let found: Option<String> = self
            .rdb()
            .query_row("SELECT keyword FROM tags WHERE lower(name)=lower(?1)", [term.trim()], |r| r.get(0))
            .optional()?;
        Ok(found.unwrap_or_else(|| crate::tags::normalize(term)))
    }

    /// After a local snooze change: Inbox dates follow the keywords (see `settle_inbox_date`).
    pub fn settle_inbox_dates(&self, ids: &[i64]) -> Result<()> {
        let db = self.db();
        for &id in ids {
            settle_inbox_date(&db, id)?;
        }
        Ok(())
    }

    /// The account's snoozed messages whose time is at or before `now`, each with the folder to
    /// act on it from: the Inbox if it's there, else Gmail's All Mail, else wherever it is.
    /// Only copies the server has (one still being moved waits for its UID); not in Trash or
    /// Spam (deleted, it isn't wanted back).
    pub fn snoozed_due(&self, account_id: i64, now: i64) -> Result<Vec<(i64, i64)>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached(SNOOZED)?;
        let rows = stmt.query_map([account_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?))
        })?;
        let mut due = Vec::new();
        for row in rows {
            let (id, keywords, folder) = row?;
            if let Some(folder) = folder
                && crate::tags::snoozed_until(&keywords).is_some_and(|t| t <= now)
            {
                due.push((id, folder));
            }
        }
        Ok(due)
    }

    /// Sender and subject of messages, for a notification.
    pub fn new_messages(&self, ids: &[i64]) -> Result<Vec<NewMessage>> {
        let db = self.rdb();
        let mut stmt = db.prepare_cached("SELECT from_name, from_addr, subject FROM messages WHERE id=?1")?;
        let mut out = Vec::new();
        for &id in ids {
            if let Some((from_name, from_addr, subject)) =
                stmt.query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?
            {
                out.push(NewMessage { id, from_name, from_addr, subject });
            }
        }
        Ok(out)
    }

    /// The message's stored keywords (space-separated, normalised).
    pub fn message_keywords(&self, id: i64) -> Result<String> {
        let k: Option<String> = self.rdb().query_row("SELECT keywords FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?;
        Ok(k.unwrap_or_default())
    }

    pub fn message_tags(&self, id: i64) -> Result<Vec<String>> {
        let k: Option<String> = self.rdb().query_row("SELECT keywords FROM messages WHERE id=?1", [id], |r| r.get(0)).optional()?;
        Ok(k.map(|k| crate::tags::visible(&k)).unwrap_or_default())
    }

    pub fn message_flags(&self, id: i64) -> Result<i64> {
        Ok(self.db().query_row("SELECT flags FROM messages WHERE id=?1", [id], |r| r.get(0))?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Messages moved to another account (#107) are kept apart from their action: staged one by
    /// one, then given to it as it's queued (or not at all), and gone with it (Undo, done), or
    /// at start when no action took them.
    #[test]
    fn transfer_bodies_go_with_their_action() {
        let dir = std::env::temp_dir().join(format!("mail-store-transfer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Store::open(&dir).unwrap();
        let a = s.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let kept = |s: &Store| -> i64 { s.db().query_row("SELECT count(*) FROM transfer_bodies", [], |r| r.get(0)).unwrap() };
        let (one, two) = (s.stage_transfer_body(b"one").unwrap(), s.stage_transfer_body(b"two").unwrap());
        // Queued with them: Undo takes them too.
        let op = s.enqueue_transfer(a.id, "[]", "{}", "[]", 0, &[one, two]).unwrap();
        assert_eq!(s.transfer_body(one).unwrap(), Some((b"one".to_vec(), false)));
        assert_eq!(s.transfers_done(op).unwrap(), (0, 2));
        s.drop_transfer_body(two).unwrap();
        assert_eq!(s.transfers_done(op).unwrap(), (1, 2), "one done, counted");
        s.mark_transfer_tried(one).unwrap();
        assert_eq!(s.transfer_body(one).unwrap(), Some((b"one".to_vec(), true)), "tried");
        assert!(s.cancel_op(op).unwrap().is_some());
        assert_eq!(kept(&s), 0, "gone with the action");
        // One not kept any more: nothing queued at all.
        let three = s.stage_transfer_body(b"three").unwrap();
        assert!(s.enqueue_transfer(a.id, "[]", "{}", "[]", 0, &[three, 999]).is_err());
        assert!(!s.has_pending_ops(a.id).unwrap(), "not queued");
        // Done: gone with the action too.
        let op = s.enqueue_transfer(a.id, "[]", "{}", "[]", 0, &[three]).unwrap();
        s.finish_op(op).unwrap();
        assert_eq!(kept(&s), 0);
        // Staged for an action never queued: dropped, or at the next start.
        let four = s.stage_transfer_body(b"four").unwrap();
        s.drop_staged_transfer_bodies(&[four]).unwrap();
        s.stage_transfer_body(b"five").unwrap();
        let six = s.stage_transfer_body(b"six").unwrap();
        let op = s.enqueue_transfer(a.id, "[]", "{}", "[]", 0, &[six]).unwrap();
        s.reset_started_ops().unwrap();
        assert_eq!(kept(&s), 1, "only the queued one's");
        assert!(s.transfer_body(six).unwrap().is_some());
        s.finish_op(op).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A slow read tells waiting for the read connection, held by another read, from the
    /// query itself: the wait and the number of reads are counted per thread.
    #[test]
    fn a_read_counts_the_time_it_waited_for_the_connection() {
        let dir = std::env::temp_dir().join(format!("mail-core-read-wait-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = std::sync::Arc::new(Store::open(&dir).unwrap());
        take_read_wait();
        let _ = store.delta_link(1);
        let (wait, reads) = take_read_wait();
        assert_eq!(reads, 1);
        assert!(wait < std::time::Duration::from_millis(100), "{wait:?}");
        // Another thread holds the connection for 300 ms.
        let (held, release) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
        let other = {
            let store = store.clone();
            std::thread::spawn(move || {
                let _db = store.rdb();
                held.0.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(300));
                let _ = release.1.recv();
            })
        };
        held.1.recv().unwrap();
        release.0.send(()).unwrap();
        let _ = store.delta_link(1);
        let _ = store.delta_link(1);
        let (wait, reads) = take_read_wait();
        assert_eq!(reads, 2);
        assert!(wait >= std::time::Duration::from_millis(250), "{wait:?}");
        assert_eq!(take_read_wait(), (std::time::Duration::ZERO, 0));
        other.join().unwrap();
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A domain's picture is for mail its domain vouches for (#103): the account's server checked
    /// the message and its topmost Authentication-Results passes for the From domain, or it's
    /// the user's own. Recorded as the body is stored, and for bodies stored before, after.
    #[test]
    fn a_message_is_vouched_for_by_its_domain_only_where_a_server_checked() {
        let dir = std::env::temp_dir().join(format!("mail-core-vouched-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        // Gmail checks every message; John's own server here writes no checks.
        let gmail = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let own = store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        for a in [gmail.id, own.id] {
            store.sync_folder_list(a, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent)]).unwrap();
        }
        let folder = |a: i64, role| store.folders(a).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        let put = |a: i64, role, uid: u32, from: &str, auth: &str| {
            let f = folder(a, role);
            let rec = HeaderRecord { uid, subject: "Hi".into(), from_addr: from.into(), date: 1_800_000_000 + uid as i64, ..Default::default() };
            store.upsert_headers(a, f, &[rec], &HashMap::new()).unwrap();
            let id = store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            let raw = format!("{auth}From: {from}\r\nTo: john.doe@example.com\r\nSubject: Hi\r\n\r\nHello\r\n");
            store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let pass = "Authentication-Results: mx.google.com; dmarc=pass header.from=shop.example.net\r\n";
        let fail = "Authentication-Results: mx.google.com; dmarc=fail header.from=shop.example.net\r\n";
        let vouched = put(gmail.id, FolderRole::Inbox, 1, "billing@shop.example.net", pass);
        let forged = put(gmail.id, FolderRole::Inbox, 2, "billing@shop.example.net", fail);
        let unchecked = put(gmail.id, FolderRole::Inbox, 3, "billing@shop.example.net", "");
        let sent = put(gmail.id, FolderRole::Sent, 4, "john.doe@example.com", "");
        // A server that writes none: a header in the message proves nothing, as the sender could
        // have written it; one carrying the name of the account's own server is its check.
        let written_by_sender = put(own.id, FolderRole::Inbox, 1, "billing@shop.example.net", pass);
        let own_server = put(own.id, FolderRole::Inbox, 2, "billing@shop.example.net", "Authentication-Results: mx.example.org; dkim=pass header.d=shop.example.net\r\n");
        let got = |id| store.is_from_vouched(id).unwrap();
        assert!(got(vouched), "DMARC passed, checked by Gmail");
        assert!(!got(forged) && !got(unchecked), "failed, or no check");
        assert!(got(sent), "the user's own");
        assert!(!got(written_by_sender), "not the account's server's check");
        assert!(got(own_server), "the account's own server's check");
        // The rows carry it.
        let page = store.list_messages(folder(gmail.id, FolderRole::Inbox), 0, 10).unwrap();
        let row = |id| page.messages.iter().find(|m| m.id == id).unwrap().from_vouched;
        assert!(row(vouched) && !row(forged));
        // Bodies stored before it was recorded: filled in, a batch at a time.
        store.db().execute("UPDATE messages SET from_vouched=NULL", []).unwrap();
        assert!(!got(vouched), "not known: not vouched");
        let first = store.mark_vouched_senders(0, 4).unwrap().expect("a batch");
        let last = store.mark_vouched_senders(first, 4).unwrap().expect("the rest");
        assert_eq!(store.mark_vouched_senders(last, 4).unwrap(), None);
        assert_eq!(store.mark_vouched_senders(0, 4).unwrap(), None, "none left");
        assert!(got(vouched) && !got(forged) && got(sent) && got(own_server) && !got(written_by_sender));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Unsubscribe's tooltip (#117): how many of a list's messages the account has and how many
    /// were read, by its List-Id (with the sender's mail whose List-Id isn't known yet), else by
    /// the sender's address; never what's only in Trash or Spam. The List-Id comes with the
    /// body, and bodies stored before it was recorded get it after. Unsubscribing is remembered
    /// per account and list, and goes with the account.
    #[test]
    fn a_lists_messages_are_counted_by_its_list_id_else_its_sender() {
        let dir = std::env::temp_dir().join(format!("mail-core-list-counts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let other = store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        for a in [acct.id, other.id] {
            store
                .sync_folder_list(a, &[lf("INBOX", FolderRole::Inbox), lf("Archive", FolderRole::Archive), lf("Spam", FolderRole::Junk), lf("Trash", FolderRole::Trash)])
                .unwrap();
        }
        let folder = |a: i64, role| store.folders(a).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        // A message from `from`, read or not; with `list` its List-Id; its body stored or not.
        let put = |a: i64, role, uid: u32, from: &str, list: Option<&str>, read: bool, body: bool| {
            let f = folder(a, role);
            let flags = if read { flags::SEEN } else { 0 };
            let rec = HeaderRecord { uid, subject: "News".into(), from_addr: from.into(), date: 1_800_000_000 + uid as i64, flags, ..Default::default() };
            store.upsert_headers(a, f, &[rec], &HashMap::new()).unwrap();
            let id = store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            if body {
                let list = list.map(|l| format!("List-Id: News <{l}>\r\n")).unwrap_or_default();
                let raw = format!("From: {from}\r\n{list}Subject: News\r\n\r\nHi\r\n");
                store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            }
            id
        };
        let weekly = Some("weekly.example.com");
        put(acct.id, FolderRole::Inbox, 1, "news@example.com", weekly, true, true);
        put(acct.id, FolderRole::Inbox, 2, "news@example.com", weekly, false, true);
        put(acct.id, FolderRole::Archive, 3, "News@Example.com", weekly, true, true);
        // Its body isn't here yet: the sender's, so counted as the list's.
        put(acct.id, FolderRole::Inbox, 4, "news@example.com", None, false, false);
        // The same sender's other list, and mail without a list: not this list's.
        put(acct.id, FolderRole::Inbox, 5, "news@example.com", Some("deals.example.com"), true, true);
        put(acct.id, FolderRole::Inbox, 6, "news@example.com", None, false, true);
        // Another sender in the list (it's the list that counts); Spam and Trash left out.
        put(acct.id, FolderRole::Inbox, 7, "editor@example.com", weekly, false, true);
        put(acct.id, FolderRole::Junk, 8, "news@example.com", weekly, true, true);
        put(acct.id, FolderRole::Trash, 9, "news@example.com", weekly, true, true);
        // Another account's.
        put(other.id, FolderRole::Inbox, 1, "news@example.com", weekly, true, true);
        assert_eq!(store.list_counts(acct.id, weekly, "news@example.com").unwrap(), (5, 2), "1, 2, 3, 4 and 7");
        assert_eq!(store.list_counts(acct.id, None, "NEWS@example.com").unwrap(), (6, 3), "1–6 by the sender's address");
        assert_eq!(store.list_counts(acct.id, None, "nobody@example.com").unwrap(), (0, 0));
        assert_eq!(store.list_counts(other.id, weekly, "news@example.com").unwrap(), (1, 1));

        // Bodies stored before List-Ids were recorded: read, a batch at a time.
        store.db().execute("UPDATE messages SET list_id=NULL", []).unwrap();
        assert_eq!(store.list_counts(acct.id, weekly, "news@example.com").unwrap(), (6, 3), "none known: the sender's");
        let first = store.mark_list_ids(0, 5).unwrap().expect("a batch");
        let last = store.mark_list_ids(first, 50).unwrap().expect("the rest");
        assert_eq!(store.mark_list_ids(last, 50).unwrap(), None, "none left");
        assert_eq!(store.list_counts(acct.id, weekly, "news@example.com").unwrap(), (5, 2));

        // Unsubscribed: remembered per account and list, the latest time kept.
        assert_eq!(store.unsubscribed_at(acct.id, "<weekly.example.com>").unwrap(), None);
        store.set_unsubscribed(acct.id, "<weekly.example.com>", "oneClick", 100).unwrap();
        store.set_unsubscribed(acct.id, "<weekly.example.com>", "mailto", 200).unwrap();
        assert_eq!(store.unsubscribed_at(acct.id, "<weekly.example.com>").unwrap(), Some(200));
        assert_eq!(store.unsubscribed_at(other.id, "<weekly.example.com>").unwrap(), None);
        store.delete_account(acct.id).unwrap();
        let left: i64 = store.db().query_row("SELECT count(*) FROM unsubscribed", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0, "gone with its account");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_shared_mailbox_knows_the_account_it_opens_through() {
        let dir = std::env::temp_dir().join(format!("mail-core-shared-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let me = store.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        let team = store.insert_shared_account("team@example.net", me.id, "outlook.office365.com", 993).unwrap().unwrap();
        let all = store.accounts().unwrap();
        let read = |id| all.iter().find(|a| a.id == id).unwrap();
        // Its parent, the address that signs in to send its mail, and that sign-in's kind.
        assert_eq!(read(team).shared_of, Some(me.id));
        assert_eq!(read(team).shared_via.as_deref(), Some("john@example.net"));
        assert_eq!(read(team).auth, AuthKind::Microsoft);
        assert_eq!((read(me.id).shared_of, read(me.id).shared_via.as_deref()), (None, None));
        // Not saved: an address already in the list (any case), through a shared mailbox, or
        // through an account that's gone (removed while Exchange was asked).
        assert_eq!(store.insert_shared_account("Team@Example.net", me.id, "outlook.office365.com", 993).unwrap(), None);
        assert_eq!(store.insert_shared_account("sales@example.net", team, "outlook.office365.com", 993).unwrap(), None);
        store.delete_account(me.id).unwrap();
        assert_eq!(store.insert_shared_account("sales@example.net", me.id, "outlook.office365.com", 993).unwrap(), None);
        assert!(!store.accounts().unwrap().iter().any(|a| a.email == "sales@example.net"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_queued_actions_on_a_folder_are_found_and_taken_first() {
        let dir = std::env::temp_dir().join(format!("mail-core-touching-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("a@example.com", "a", Provider::Gmail, "h", 993).unwrap();
        let op = r#"[{"op":"labels","folder":"[Gmail]/All Mail","uid":1,"add":["Work"],"remove":["\\Inbox"]}]"#;
        // Moved into Work (id 7) from the Inbox (1), in its undo window; one on other folders;
        // one into Work waiting to try again.
        let into_work = store.enqueue_ops(a.id, op, "{}", "[1,7]", i64::MAX / 2).unwrap();
        let elsewhere = store.enqueue_ops(a.id, op, "{}", "[1,3]", 0).unwrap();
        let again = store.enqueue_ops(a.id, op, "{}", "[7]", 0).unwrap();
        store.retry_op(again, i64::MAX / 2).unwrap();
        assert_eq!(store.ops_touching(a.id, &[7, 8]).unwrap(), vec![into_work, again]);
        assert_eq!(store.ops_touching(a.id, &[3]).unwrap(), vec![elsewhere]);
        assert!(store.ops_touching(a.id, &[]).unwrap().is_empty());
        // Taken in queue order, due or not, and no longer undoable.
        let first = store.claim_op_among(a.id, &[into_work, again]).unwrap().unwrap();
        assert_eq!(first.id, into_work);
        assert!(store.cancel_op(into_work).unwrap().is_none(), "started: too late to undo");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changes_waiting_to_be_sent_are_counted_per_account() {
        let dir = std::env::temp_dir().join(format!("mail-core-pending-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("a@example.com", "a", Provider::Imap, "h", 993).unwrap();
        let b = store.insert_account("b@example.com", "b", Provider::Imap, "h", 993).unwrap();
        let now = 1_000_000;
        let three = r#"[{"op":"flags","folder":"INBOX","uid":1,"flag":"\\Seen","on":true},{"op":"flags","folder":"INBOX","uid":2,"flag":"\\Seen","on":true},{"op":"flags","folder":"INBOX","uid":3,"flag":"\\Seen","on":true}]"#;
        let one = r#"[{"op":"flags","folder":"INBOX","uid":4,"flag":"\\Seen","on":true}]"#;
        store.enqueue_ops(a.id, three, "{}", "[]", now - 1).unwrap();
        store.enqueue_ops(a.id, one, "{}", "[]", now - 1).unwrap();
        // In its undo window: not counted yet.
        let undoable = store.enqueue_ops(b.id, one, "{}", "[]", now + 5_000).unwrap();
        assert_eq!(store.pending_action_counts(now).unwrap(), vec![(a.id, 4)]);
        // Waiting to try again after a failure: counted.
        store.retry_op(undoable, now + 60_000).unwrap();
        assert_eq!(store.pending_action_counts(now).unwrap(), vec![(a.id, 4), (b.id, 1)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    use std::collections::HashMap;

    fn rec(uid: u32, gm: u64, labels: &[&str]) -> HeaderRecord {
        HeaderRecord {
            original_message_id: None,
            uid,
            remote_id: None,
            gm_msgid: Some(gm),
            email_id: None,
            gm_labels: Some(labels.iter().map(|s| s.to_string()).collect()),
            keywords: vec![],
            message_id: None,
            in_reply_to: None,
            refs: None,
            subject: format!("m{uid}"),
            from_name: String::new(),
            from_addr: "a@b.c".into(),
            to_addrs: String::new(),
            date: uid as i64,
            size: 10,
            flags: 0,
            has_attachments: false,
        }
    }

    #[test]
    fn kept_attachments_queue_partial_bodies() {
        let dir = std::env::temp_dir().join(format!("mail-core-keep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("[Gmail]/All Mail", Some(FolderRole::All))]).unwrap();
        let all = store.folders(acct.id).unwrap()[0].id;
        store.upsert_headers(acct.id, all, &[rec(1, 101, &[]), rec(2, 102, &[]), rec(3, 103, &[])], &HashMap::new()).unwrap();
        let id = |u: u32| store.message_ids_for_uids(all, &[u]).unwrap()[0];
        // 1: no body yet; 2: stored without its attachment; 3: complete.
        store.store_body(id(2), b"Subject: m2\r\n\r\npartial", None, true, Some("[]")).unwrap();
        store.store_body(id(3), b"Subject: m3\r\n\r\nwhole", None, false, None).unwrap();
        assert_eq!(store.messages_missing_body(acct.id, None, 10).unwrap(), vec![id(1)]);
        assert_eq!(store.count_missing_bodies(acct.id).unwrap(), (3, 2));
        assert_eq!(store.attachments_missing(acct.id).unwrap(), (1, 10));
        let c = &store.attachment_counts().unwrap()[0];
        assert_eq!((c.missing, c.missing_bytes, c.kept, c.kept_bytes), (1, 10, 0, 0));
        // Kept: the partial one is queued too, after anything without a body.
        store.set_keep_attachments(acct.id, true).unwrap();
        assert_eq!(store.messages_missing_body(acct.id, None, 10).unwrap(), vec![id(1), id(2)]);
        assert_eq!(store.count_missing_bodies(acct.id).unwrap(), (3, 1));
        // Downloaded whole (a real attachment this time): done.
        let whole = b"Subject: m2\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/plain\r\n\r\nwhole\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\n\r\n%PDF\r\n--b--\r\n";
        store.store_body(id(2), whole, None, true, None).unwrap();
        assert_eq!(store.messages_missing_body(acct.id, None, 10).unwrap(), vec![id(1)]);
        assert_eq!(store.attachments_missing(acct.id).unwrap(), (0, 0));
        let c = &store.attachment_counts().unwrap()[0];
        assert_eq!((c.missing, c.kept, c.kept_bytes), (0, 1, 10), "now stored with its attachment");
        // Storage: three messages of 10 bytes on the server; two bodies here.
        let s = store.account_storage().unwrap();
        assert_eq!((s.len(), s[0].messages, s[0].server_bytes), (1, 3, 30));
        assert_eq!(s[0].local_bytes, (whole.len() + b"Subject: m3\r\n\r\nwhole".len()) as u64);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_renamed_folder_listed_by_its_old_name_for_a_moment_keeps_its_id_and_mail() {
        let dir = std::env::temp_dir().join(format!("mail-core-rename-lag-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: raw.split('/').map(str::to_string).collect(), role, selectable: true };
        let listing = |names: &[&str]| {
            let mut l = vec![lf("INBOX", Some(FolderRole::Inbox))];
            l.extend(names.iter().map(|n| lf(n, None)));
            l
        };
        store.sync_folder_list(acct.id, &listing(&["Chats", "Chats/Old"])).unwrap();
        let id_of = |raw: &str| store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == raw).map(|f| f.id);
        let (chats, old) = (id_of("Chats").unwrap(), id_of("Chats/Old").unwrap());
        store.upsert_headers(acct.id, chats, &[rec(1, 101, &[])], &HashMap::new()).unwrap();
        store.rename_folder_rows(acct.id, "Chats", "My Chats", "/").unwrap();
        // Gmail still lists the old names: read as the new ones, nothing dropped or made again.
        store.sync_folder_list(acct.id, &listing(&["Chats", "Chats/Old"])).unwrap();
        assert_eq!((id_of("My Chats"), id_of("My Chats/Old"), id_of("Chats")), (Some(chats), Some(old), None));
        assert_eq!(store.folders(acct.id).unwrap().iter().find(|f| f.id == chats).unwrap().synced_count, 1, "its mail kept");
        // Caught up: the new names, the same folders.
        store.sync_folder_list(acct.id, &listing(&["My Chats", "My Chats/Old"])).unwrap();
        assert_eq!((id_of("My Chats"), id_of("My Chats/Old")), (Some(chats), Some(old)));
        // After that, the old name again is another client's rename back: taken as it is.
        store.sync_folder_list(acct.id, &listing(&["Chats"])).unwrap();
        assert!(id_of("Chats").is_some() && id_of("My Chats").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn each_account_keeps_its_own_notifications() {
        let dir = std::env::temp_dir().join(format!("mail-core-notify-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let b = store.insert_account("team@example.net", "Team", Provider::Imap, "mail.example.net", 993).unwrap();
        // New accounts notify as Settings › Notifications says.
        assert_eq!(store.account_notifications(a.id).unwrap(), AccountNotifications::default());
        let quiet = AccountNotifications { new_mail: false, details: false, sound: false, muted: true, dock_count: false };
        store.set_account_notifications(b.id, quiet).unwrap();
        assert_eq!(store.account_notifications(b.id).unwrap(), quiet);
        assert_eq!(store.account_notifications(a.id).unwrap(), AccountNotifications::default(), "only that account");
        let silent = AccountNotifications { sound: false, ..AccountNotifications::default() };
        store.set_account_notifications(b.id, silent).unwrap();
        assert_eq!(store.account_notifications(b.id).unwrap(), silent);
        // Kept across a restart; an account that's gone has the defaults.
        drop(store);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.account_notifications(b.id).unwrap(), silent);
        assert_eq!(store.account_notifications(b.id + 10).unwrap(), AccountNotifications::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_docks_number_is_the_unread_mail_in_every_inbox_but_those_left_out() {
        let dir = std::env::temp_dir().join(format!("mail-core-dock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.unread_in_inboxes().unwrap(), 0, "no accounts yet");
        let a = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let b = store.insert_account("team@example.net", "Team", Provider::Imap, "mail.example.net", 993).unwrap();
        // (Its role, or its name in any case, says a folder is the Inbox, as in the sidebar.)
        store
            .db()
            .execute_batch(&format!(
                "INSERT INTO folders (account_id, raw_name, path, role, selectable, unread) VALUES
                   ({a}, 'INBOX', '[\"INBOX\"]', 'inbox', 1, 5), ({a}, 'Work', '[\"Work\"]', NULL, 1, 7), ({a}, 'Junk', '[\"Junk\"]', 'junk', 1, 9),
                   ({b}, 'Inbox', '[\"Inbox\"]', NULL, 1, 3);",
                a = a.id,
                b = b.id
            ))
            .unwrap();
        assert_eq!(store.unread_in_inboxes().unwrap(), 8);
        store.set_account_notifications(b.id, AccountNotifications { muted: true, ..AccountNotifications::default() }).unwrap();
        assert_eq!(store.unread_in_inboxes().unwrap(), 5, "without the muted account's");
        store.set_account_notifications(b.id, AccountNotifications::default()).unwrap();
        store.set_account_notifications(a.id, AccountNotifications { dock_count: false, ..AccountNotifications::default() }).unwrap();
        assert_eq!(store.unread_in_inboxes().unwrap(), 3, "without the one left out on its page");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_server_found_dropping_keywords_has_no_tags_though_it_says_it_keeps_them() {
        let dir = std::env::temp_dir().join(format!("mail-core-kept-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "mail.example.com", 993).unwrap();
        let keywords = |s: &Store| s.accounts().unwrap().into_iter().find(|x| x.id == a.id).unwrap().keywords;
        assert!(store.set_keywords_supported(a.id, true).unwrap());
        assert_eq!(keywords(&store), Some(true));
        assert!(store.account_keeps_keywords(a.id).unwrap());
        // A tag taken but not kept.
        assert!(store.set_keywords_not_kept(a.id).unwrap());
        assert!(!store.set_keywords_not_kept(a.id).unwrap(), "said once");
        assert_eq!(keywords(&store), Some(false));
        assert!(!store.account_keeps_keywords(a.id).unwrap());
        // Its PERMANENTFLAGS at the next sync don't turn them back on, here or after a restart.
        assert!(!store.set_keywords_supported(a.id, true).unwrap());
        drop(store);
        let store = Store::open(&dir).unwrap();
        assert_eq!(keywords(&store), Some(false));
        // (Added again, as an account found anew is: the same.)
        assert_eq!(store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "mail.example.com", 993).unwrap().keywords, Some(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_attachments_keeps_the_text() {
        let dir = std::env::temp_dir().join(format!("mail-core-remove-att-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("[Gmail]/All Mail", Some(FolderRole::All))]).unwrap();
        let all = store.folders(acct.id).unwrap()[0].id;
        store.upsert_headers(acct.id, all, &[rec(1, 101, &[])], &HashMap::new()).unwrap();
        let id = store.message_ids_for_uids(all, &[1]).unwrap()[0];
        let raw = b"Subject: Report\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n\
--b--\r\n";
        store.store_body(id, raw, None, true, None).unwrap();
        let c = &store.attachment_counts().unwrap()[0];
        assert_eq!((c.missing, c.kept), (0, 1));

        assert_eq!(store.remove_attachments(acct.id).unwrap(), 1);
        let c = &store.attachment_counts().unwrap()[0];
        assert_eq!((c.missing, c.kept), (1, 0), "to be fetched again when opened");
        let body = store.body(id).unwrap().unwrap();
        assert!(String::from_utf8_lossy(&body).contains("See attached."));
        assert!(!String::from_utf8_lossy(&body).contains("JVBERi0xLjQK"));
        let omitted: Vec<crate::partial::OmittedPart> =
            serde_json::from_str(&store.rdb().query_row("SELECT omitted FROM messages WHERE id=?1", [id], |r| r.get::<_, String>(0)).unwrap()).unwrap();
        assert_eq!((omitted[0].name.as_str(), omitted[0].section.as_deref()), ("r.pdf", Some("2")));
        // Nothing left to remove.
        assert_eq!(store.remove_attachments(acct.id).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fallback_attachments_are_left_out_once() {
        let dir = std::env::temp_dir().join(format!("mail-core-fallback-att-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("[Gmail]/All Mail", Some(FolderRole::All))]).unwrap();
        let all = store.folders(acct.id).unwrap()[0].id;
        store.upsert_headers(acct.id, all, &[rec(1, 101, &[])], &HashMap::new()).unwrap();
        let id = store.message_ids_for_uids(all, &[1]).unwrap()[0];
        let raw = b"Subject: Report\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\n\r\n%PDF\r\n--b--\r\n";
        store.store_body(id, raw, None, true, None).unwrap();
        // As upgrade step 7 (or the first look after step 6) marks it in an account not keeping
        // attachments; the next start strips it, once.
        store.db().execute("UPDATE messages SET attachments_stored=2 WHERE id=?1", [id]).unwrap();
        drop(store);
        let store = Store::open(&dir).unwrap();
        let c = &store.attachment_counts().unwrap()[0];
        assert_eq!((c.missing, c.kept), (1, 0));
        assert!(String::from_utf8_lossy(&store.body(id).unwrap().unwrap()).contains("See attached."));
        let flag: i64 = store.rdb().query_row("SELECT attachments_stored FROM messages WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(flag, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn accounts_keep_the_users_order_and_markers() {
        let dir = std::env::temp_dir().join(format!("mail-core-acct-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("john@example.com", "John", Provider::Imap, "h", 993).unwrap().id;
        let b = store.insert_account("jane@example.org", "Jane", Provider::Imap, "h", 993).unwrap().id;
        let c = store.insert_account("jdoe@example.net", "J", Provider::Imap, "h", 993).unwrap().id;
        let ids = |s: &Store| s.accounts().unwrap().iter().map(|x| x.id).collect::<Vec<_>>();
        assert_eq!(ids(&store), [a, b, c]);
        // c first, then a; b (not in the list) after them
        store.set_account_order(&[c, a]).unwrap();
        assert_eq!(ids(&store), [c, a, b]);
        store.set_account_mark(b, Some("W"), Some("teal")).unwrap();
        let d = store.insert_account("doe@example.com", "D", Provider::Imap, "h", 993).unwrap();
        assert_eq!((d.mark_letter, d.mark_color), (None, None));
        drop(store);
        let store = Store::open(&dir).unwrap();
        assert_eq!(ids(&store), [c, a, b, d.id], "a new account comes last");
        let jane = store.accounts().unwrap().into_iter().find(|x| x.id == b).unwrap();
        assert_eq!((jane.mark_letter.as_deref(), jane.mark_color.as_deref()), (Some("W"), Some("teal")));
        store.set_account_mark(b, None, None).unwrap();
        let jane = store.accounts().unwrap().into_iter().find(|x| x.id == b).unwrap();
        assert_eq!((jane.mark_letter, jane.mark_color), (None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spam_teaches_no_addresses() {
        let dir = std::env::temp_dir().join(format!("mail-core-spam-contacts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john@example.com", "John", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Junk", Some(FolderRole::Junk)), lf("Sent", Some(FolderRole::Sent))]).unwrap();
        let id = |n: &str| store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == n).unwrap().id;
        let rec = |uid: u32, name: &str, addr: &str| HeaderRecord {
            original_message_id: None,
            uid,
            remote_id: None,
            gm_msgid: None,
            email_id: None,
            gm_labels: None,
            keywords: vec![],
            message_id: Some(format!("{uid}@example.com")),
            in_reply_to: None,
            refs: None,
            subject: "s".into(),
            from_name: name.into(),
            from_addr: addr.into(),
            to_addrs: String::new(),
            date: 1,
            size: 10,
            flags: 0,
            has_attachments: false,
        };
        let none = std::collections::HashMap::new();
        store.upsert_headers(acct.id, id("INBOX"), &[rec(1, "Jane Doe", "jane@example.org")], &none).unwrap();
        store.upsert_headers(acct.id, id("Junk"), &[rec(2, "Jane Doe", "jane@spam.example")], &none).unwrap();
        let from: Vec<String> = store.contact_rows().unwrap().into_iter().map(|r| r.1).collect();
        assert_eq!(from, ["jane@example.org"]);
        // "From me" in the Inbox (anyone can write that) names no one written to; in Sent it does.
        let mine = |uid: u32, to: &str| HeaderRecord { to_addrs: to.into(), ..rec(uid, "John", "john@example.com") };
        store.upsert_headers(acct.id, id("INBOX"), &[mine(3, "lure@forged.example")], &none).unwrap();
        store.upsert_headers(acct.id, id("Sent"), &[mine(4, "ann@example.org")], &none).unwrap();
        let to: Vec<String> = store.contact_rows().unwrap().into_iter().filter(|r| r.1 == "john@example.com").map(|r| r.2).collect();
        assert_eq!(to, ["", "ann@example.org"]);
        let list = crate::contacts::build(store.contact_rows().unwrap(), &["john@example.com".to_string()]);
        assert!(list.iter().all(|c| c.addr != "lure@forged.example"), "not someone written to");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn leftover_local_copies_of_sent_mail_go() {
        let dir = std::env::temp_dir().join(format!("mail-core-leftover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john@example.com", "John", Provider::Outlook, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("Sent", Some(FolderRole::Sent))]).unwrap();
        let sent = store.folders(acct.id).unwrap()[0].id;
        let raw = b"From: John <john@example.com>\r\nTo: Jane Doe <jane@example.org>\r\nSubject: Plans\r\nMessage-ID: <ours@example.com>\r\nDate: Fri, 6 Nov 2026 23:03:51 +0000\r\n\r\nHi\r\n";
        let copy = store.insert_local_copy(acct.id, sent, raw, 7).unwrap();
        store.local_copy_sent(7).unwrap();
        // Sent just now (the Date header above is fixed, and "a day old" is measured from now).
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
        store.db().execute("UPDATE messages SET date=?1 WHERE id=?2", params![now, copy]).unwrap();
        store.db().execute("UPDATE entries SET date=?1 WHERE message_id=?2", params![now, copy]).unwrap();
        // The server's copy: another Message-ID, nothing pointing back at ours.
        let date: i64 = store.rdb().query_row("SELECT date FROM messages WHERE id=?1", [copy], |r| r.get(0)).unwrap();
        let server = HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some("theirs@prod.example".into()),
            subject: "Plans".into(),
            from_addr: "John@Example.com".into(),
            to_addrs: "jane@example.org".into(),
            date: date + 12,
            ..rec(41, 0, &[])
        };
        store.upsert_headers(acct.id, sent, &[server], &HashMap::new()).unwrap();
        let count = || store.list_messages(sent, 0, 10).unwrap().messages.len();
        assert_eq!(count(), 2);
        // Not yet: only copies a day old are looked at (the server's may still be on its way).
        assert!(store.drop_matched_local_copies(None).unwrap().is_empty());
        store.db().execute("UPDATE messages SET date=date-2*86400", []).unwrap();
        // Another recipient: not the same message.
        store.db().execute("UPDATE messages SET to_addrs='bob@example.org' WHERE id<>?1", [copy]).unwrap();
        assert!(store.drop_matched_local_copies(None).unwrap().is_empty());
        store.db().execute("UPDATE messages SET to_addrs='Jane <JANE@example.org>' WHERE id<>?1", [copy]).unwrap();
        assert_eq!(store.drop_matched_local_copies(None).unwrap(), vec![sent]);
        assert_eq!(count(), 1);
        assert!(store.body(copy).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rows_carry_their_recipients() {
        // What Sent and Drafts show in place of the sender (who it went to).
        let dir = std::env::temp_dir().join(format!("mail-core-to-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("me@example.com", "Me", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("Sent", Some(FolderRole::Sent))]).unwrap();
        let sent = store.folders(acct.id).unwrap()[0].id;
        let mine = HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some("one@example.com".into()),
            from_name: "Me".into(),
            from_addr: "me@example.com".into(),
            to_addrs: "\"Doe, Jane\" <jane@example.org>, bob@example.org".into(),
            ..rec(1, 0, &[])
        };
        store.upsert_headers(acct.id, sent, &[mine], &HashMap::new()).unwrap();
        let want = vec![
            Addr { name: Some("Doe, Jane".into()), addr: "jane@example.org".into() },
            Addr { name: None, addr: "bob@example.org".into() },
        ];
        let m = &store.list_messages(sent, 0, 10).unwrap().messages[0];
        assert_eq!(m.to, want);
        let t = &store.list_threads(sent, ThreadScope::default(), 0, 10).unwrap().threads[0];
        assert_eq!(t.to, want);
        let v = store.thread_messages(t.id, sent, ThreadScope::default()).unwrap();
        assert_eq!(v.messages[0].to, want);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_reaction_is_shown_on_the_message_it_reacts_to_once_its_body_is_here() {
        let dir = std::env::temp_dir().join(format!("mail-core-reaction-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, irt: Option<&str>| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: irt.map(Into::into),
            refs: irt.map(Into::into),
            ..rec(uid, 0, &[])
        };
        store
            .upsert_headers(acct.id, inbox, &[mk(1, "a@example.com", None), mk(2, "b@example.com", Some("a@example.com")), mk(3, "c@example.com", Some("a@example.com"))], &HashMap::new())
            .unwrap();
        let t = store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads[0].id;
        let view = || store.thread_messages(t, inbox, ThreadScope::default()).unwrap().messages;
        let (first, react, reply) = (view()[0].id, view()[1].id, view()[2].id);
        // No body yet: an ordinary reply, as far as anyone can tell.
        assert_eq!(view()[1].reaction, None);
        let gmail = "From: Jane Doe <jane@example.com>\r\nIn-Reply-To: <a@example.com>\r\nSubject: Re: m1\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nJane reacted\r\n--b\r\nContent-Type: text/vnd.google.email-reaction+json\r\n\r\n{\"emoji\":\"👍\",\"version\":1}\r\n--b--\r\n";
        store.store_body(react, gmail.as_bytes(), None, false, None).unwrap();
        store.store_body(reply, b"From: Jane Doe <jane@example.com>\r\nSubject: Re: m1\r\n\r\nThanks!\r\n", None, false, None).unwrap();
        let v = view();
        assert_eq!((v[1].reaction.as_deref(), v[1].replies_to), (Some("👍"), Some(first)));
        // What a message replies to is there for any (a chat takes a reply of only an emoji for
        // a reaction too).
        assert_eq!((v[2].reaction.as_deref(), v[2].replies_to), (None, Some(first)), "an ordinary reply");
        assert_eq!((v[0].reaction.as_deref(), v[0].replies_to), (None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A chat edit (#149) counts only from the address the message it edits came from, vouched
    /// for, in the same conversation; an edit of an edit names the message first edited, and
    /// the Message-ID may come with or without its angle brackets. The rest are ordinary replies.
    #[test]
    fn a_chat_edit_counts_only_from_its_messages_sender_vouched_for_in_the_conversation() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, from: &str, irt: Option<&str>| HeaderRecord {
            uid,
            subject: "Lunch".into(),
            from_addr: from.into(),
            message_id: Some(mid.into()),
            in_reply_to: irt.map(|r| format!("<{r}>")),
            refs: irt.map(|r| format!("<{r}>")),
            date: 1_700_000_000 + uid as i64,
            ..Default::default()
        };
        let jane = "jane.doe@example.net";
        store
            .upsert_headers(
                acct.id,
                inbox,
                &[
                    mk(1, "a@example.net", jane, None),
                    mk(2, "e1@example.net", jane, Some("a@example.net")),
                    mk(3, "e2@example.net", "Jane.Doe@Example.net", Some("e1@example.net")),
                    mk(4, "f@example.org", "mallory@example.org", Some("a@example.net")),
                    mk(5, "u@example.net", jane, Some("a@example.net")),
                    mk(6, "x@example.net", jane, Some("a@example.net")),
                    mk(7, "z@example.net", jane, None),
                ],
                &HashMap::new(),
            )
            .unwrap();
        let ids = store.message_ids_for_uids(inbox, &[1, 2, 3, 4, 5, 6, 7]).unwrap();
        let body = |id: i64, edits: &str, vouched: bool| {
            let raw = format!("From: <{jane}>\r\nChat-Edit: {edits}\r\nSubject: Re: Lunch\r\n\r\n> Lunch at 12?\r\n\r\n\u{270f}\u{fe0f} Lunch at 1?\r\n");
            store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            // As the account's server would have it (`vouched_by`): checked, or not.
            store.db().execute("UPDATE messages SET from_vouched=?2 WHERE id=?1", params![id, vouched]).unwrap();
        };
        body(ids[1], "<a@example.net>", true);
        body(ids[2], "e1@example.net", true);
        body(ids[3], "<a@example.net>", true);
        body(ids[4], "<a@example.net>", false);
        body(ids[5], "<elsewhere@example.net>", true);
        body(ids[6], "<a@example.net>", true);
        let edits = |thread: i64| -> Vec<(i64, Option<i64>)> {
            store.thread_messages(thread, inbox, ThreadScope::default()).unwrap().messages.iter().map(|m| (m.id, m.edits)).collect()
        };
        let thread = store.message_thread_id(ids[0]).unwrap().unwrap();
        assert_eq!(
            edits(thread),
            [
                (ids[0], None),
                (ids[1], Some(ids[0])),
                // An edit of the edit: the message first edited, whatever the address's case.
                (ids[2], Some(ids[0])),
                // Someone else's, one not vouched for, and one of a message not here: replies.
                (ids[3], None),
                (ids[4], None),
                (ids[5], None),
            ]
        );
        // Chats leaves out the two that count, not the rest: the replies they're shown as.
        let chats = store.list_chats(None, &[thread], 0, 10).unwrap();
        let t = chats.threads.iter().find(|t| t.id == thread).unwrap();
        assert_eq!((t.message_count, t.latest_message_id), (4, ids[5]));
        assert_eq!(store.chat_mark_place(thread, &[]).unwrap().map(|(id, _)| id), Some(ids[5]));
        // Not in the conversation: nothing to edit.
        let other = store.message_thread_id(ids[6]).unwrap().unwrap();
        assert_ne!(other, thread);
        assert_eq!(edits(other), [(ids[6], None)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_edit_of_a_reply_that_named_someone_elses_message_edits_that_reply_here_as_in_chats() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-edit-chain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, from: &str, irt: Option<&str>| HeaderRecord {
            uid,
            subject: "Lunch".into(),
            from_addr: from.into(),
            message_id: Some(mid.into()),
            in_reply_to: irt.map(|r| format!("<{r}>")),
            refs: irt.map(|r| format!("<{r}>")),
            date: 1_700_000_000 + uid as i64,
            ..Default::default()
        };
        let (jane, mallory) = ("jane.doe@example.net", "mallory@example.org");
        store
            .upsert_headers(
                acct.id,
                inbox,
                &[mk(1, "a@example.net", jane, None), mk(2, "m1@example.org", mallory, Some("a@example.net")), mk(3, "m2@example.org", mallory, Some("m1@example.org"))],
                &HashMap::new(),
            )
            .unwrap();
        let ids = store.message_ids_for_uids(inbox, &[1, 2, 3]).unwrap();
        for (id, edits) in [(ids[1], "<a@example.net>"), (ids[2], "<m1@example.org>")] {
            let raw = format!("From: <{mallory}>\r\nChat-Edit: {edits}\r\nSubject: Re: Lunch\r\n\r\n\u{270f}\u{fe0f} Lunch at 1?\r\n");
            store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            store.db().execute("UPDATE messages SET from_vouched=1 WHERE id=?1", params![id]).unwrap();
        }
        let thread = store.message_thread_id(ids[0]).unwrap().unwrap();
        let edits: Vec<(i64, Option<i64>)> =
            store.thread_messages(thread, inbox, ThreadScope::default()).unwrap().messages.iter().map(|m| (m.id, m.edits)).collect();
        // Mallory's first is a reply (Jane's isn't hers to edit); the second edits that reply.
        assert_eq!(edits, [(ids[0], None), (ids[1], None), (ids[2], Some(ids[1]))]);
        // And Chats has it the same: the edit left out, the reply its newest message.
        let chats = store.list_chats(None, &[thread], 0, 10).unwrap();
        let t = chats.threads.iter().find(|t| t.id == thread).unwrap();
        assert_eq!((t.message_count, t.latest_message_id), (2, ids[1]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_conversations_people_are_told_apart_by_address_not_name() {
        let dir = std::env::temp_dir().join(format!("mail-core-people-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, irt: Option<&str>, name: &str, addr: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: irt.map(Into::into),
            refs: irt.map(Into::into),
            from_name: name.into(),
            from_addr: addr.into(),
            ..rec(uid, 0, &[])
        };
        store
            .upsert_headers(acct.id, inbox, &[
                mk(1, "a@example.com", None, "Jane Doe", "jane@example.org"),
                mk(2, "b@example.com", Some("<a@example.com>"), "Jim Doe", "jim@example.org"),
                mk(3, "c@example.com", Some("<b@example.com>"), "Jane M. Doe", "Jane@example.org"),
            ], &HashMap::new())
            .unwrap();
        let t = &store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads[0];
        assert_eq!(t.message_count, 3);
        assert_eq!(t.participants, vec!["Jane M. Doe", "Jim Doe"], "Jane once, by the name she last wrote under");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chats_own_name_stays_with_it_and_its_mail_keeps_the_subject() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-names-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, refs: &[&str]| HeaderRecord {
            uid,
            subject: "Quick question".into(),
            from_addr: "jane.doe@example.net".into(),
            message_id: Some(format!("{mid}@example.net")),
            refs: (!refs.is_empty()).then(|| refs.iter().map(|r| format!("<{r}@example.net>")).collect::<Vec<_>>().join(" ")),
            date: 1_700_000_000 + uid as i64,
            keywords: vec![crate::tags::CHAT_KEYWORD.into()],
            ..Default::default()
        };
        let add = |recs: &[HeaderRecord]| store.upsert_headers(acct.id, inbox, recs, &HashMap::new()).unwrap();
        let thread = |uid: u32| store.message_thread_id(store.message_ids_for_uids(inbox, &[uid]).unwrap()[0]).unwrap().unwrap();
        let names = || -> Vec<Option<String>> { store.list_chats(None, &[], 0, 10).unwrap().threads.into_iter().map(|t| t.chat_name).collect() };
        let named = |s: &str| Some(s.to_string());
        add(&[mk(1, "a", &[]), mk(2, "b", &["a"]), mk(3, "x", &[]), mk(4, "y", &["x"])]);
        assert_eq!(names(), [None, None]);

        // Named: only that one, its subject and its row in the folder as they were.
        store.set_chat_name(thread(1), "  Summer house ").unwrap();
        assert_eq!(names(), [None, named("Summer house")]);
        assert_eq!(store.list_chats(None, &[], 0, 10).unwrap().threads[1].subject, "Quick question");
        assert!(store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads.iter().all(|t| t.subject == "Quick question" && t.chat_name.is_none()));
        let note = store.chat_note(store.message_ids_for_uids(inbox, &[2]).unwrap()[0]).unwrap().unwrap();
        assert_eq!((note.name, note.subject.as_str()), (named("Summer house"), "Quick question"), "a notification has both");
        // Another name replaces it.
        store.set_chat_name(thread(2), "Cabin").unwrap();
        assert_eq!(names(), [None, named("Cabin")]);

        // The message it's kept by gone (deleted for good): the replies refer to it still.
        store.db().execute("DELETE FROM messages WHERE message_id='a@example.net'", []).unwrap();
        assert_eq!(names(), [None, named("Cabin")]);
        // Everything downloaded anew, the other way round, so with other ids: still that chat's.
        store.db().execute("DELETE FROM messages", []).unwrap();
        assert!(names().is_empty());
        add(&[mk(13, "x", &[]), mk(14, "y", &["x"]), mk(12, "b", &["a"]), mk(11, "a", &[])]);
        assert_eq!(names(), [None, named("Cabin")]);

        // Read with every list of chats: from the names, by the indexes, never through all mail.
        let plan: Vec<String> = store
            .db()
            .prepare(&format!("EXPLAIN QUERY PLAN {CHAT_NAMES}"))
            .unwrap()
            .query_map([None::<i64>], |r| r.get(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(!plan.iter().any(|s| s.starts_with("SCAN m") || s.starts_with("SCAN r")), "{plan:?}");

        // Two named chats turn out to be one (a message refers to both): the name given last,
        // though the other's conversation is the older.
        store.set_chat_name(thread(13), "Boat").unwrap();
        store.set_chat_name(thread(11), "Cabin").unwrap();
        add(&[mk(15, "z", &["b", "y"])]);
        assert_eq!(names(), [named("Cabin")]);
        // Emptied: the subject again, not the other name.
        store.set_chat_name(thread(15), " ").unwrap();
        assert_eq!(names(), [None]);

        // Gone with its account.
        store.set_chat_name(thread(15), "Cabin").unwrap();
        store.db().execute("DELETE FROM accounts WHERE id=?1", [acct.id]).unwrap();
        assert_eq!(store.db().query_row("SELECT count(*) FROM chat_names", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chat_with_no_message_id_says_why_it_has_no_name() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-no-name-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let err = store.set_chat_name(1, "Cabin").unwrap_err().to_string();
        assert!(err.contains("Message-ID") && err.contains("no longer on this computer"), "{err}");
        store.set_chat_name(1, "").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chats_members_are_everyone_in_it_but_the_user() {
        let dir = std::env::temp_dir().join(format!("mail-core-members-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, mid: &str, irt: Option<&str>, name: &str, addr: &str, to: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: irt.map(Into::into),
            refs: irt.map(Into::into),
            from_name: name.into(),
            from_addr: addr.into(),
            to_addrs: to.into(),
            ..rec(uid, 0, &[])
        };
        store
            .upsert_headers(acct.id, inbox, &[
                mk(1, "a@example.com", None, "Jane Doe", "jane@example.org", "John Doe <john.doe@example.com>, Jim Doe <jim@example.org>"),
                mk(2, "b@example.com", Some("<a@example.com>"), "John Doe", "John.Doe@example.com", "jane@example.org, jim@example.org"),
            ], &HashMap::new())
            .unwrap();
        let t = &store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads[0];
        // Not John (whatever the case of his address); Jim, who hasn't written, is; each once,
        // with the name a message gave them.
        let names: Vec<_> = t.members.iter().map(|a| (a.name.as_deref(), a.addr.as_str())).collect();
        assert_eq!(names, vec![(Some("Jane Doe"), "jane@example.org"), (Some("Jim Doe"), "jim@example.org")]);
        assert_eq!(t.latest_from.addr, "John.Doe@example.com");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chats_are_found_by_their_index_and_counted_only_past_a_page() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        // Three conversations, two marked as chats.
        let mk = |uid: u32, chat: bool| HeaderRecord {
            message_id: Some(format!("c{uid}@example.com")),
            from_addr: "jane@example.org".into(),
            keywords: if chat { vec![crate::tags::CHAT_KEYWORD.into()] } else { vec![] },
            date: 1_700_000_000 + uid as i64,
            ..rec(uid, uid as u64, &[])
        };
        store.upsert_headers(acct.id, inbox, &[mk(1, true), mk(2, false), mk(3, true)], &HashMap::new()).unwrap();
        // The marked ones are looked up in their index, not by reading every message: the
        // index's condition is the one asked (the same keyword, written the same way).
        let plan: Vec<String> = {
            let db = store.rdb();
            let mut stmt = db
                .prepare(&format!("EXPLAIN QUERY PLAN SELECT c.thread_id FROM messages c WHERE c.keywords LIKE '% {} %'", crate::tags::CHAT_KEYWORD))
                .unwrap();
            stmt.query_map([], |r| r.get::<_, String>(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        assert!(plan.iter().any(|p| p.contains("messages_chat")), "{plan:?}");
        // All on the page: counted from it. Past it: counted, all the same.
        let all = store.list_chats(None, &[], 0, 10).unwrap();
        assert_eq!((all.total, all.threads.len()), (2, 2));
        let first = store.list_chats(None, &[], 0, 1).unwrap();
        assert_eq!((first.total, first.threads.len()), (2, 1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Chat turned off and on again on another computer: the old mark, on a message in the Inbox,
    /// is seen gone there at once; the new one, on a reply in Sent, only with All Mail.
    #[test]
    fn a_gmail_chat_whose_mark_moved_stays_a_chat_until_all_mail_has_the_new_one() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-mark-moved-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("[Gmail]/All Mail", FolderRole::All)]).unwrap();
        let fid = |role| store.folders(acct.id).unwrap().iter().find(|f| f.role == Some(role)).unwrap().id;
        let (inbox, all) = (fid(FolderRole::Inbox), fid(FolderRole::All));
        let labels = HashMap::from([("\\Inbox".to_string(), inbox)]);
        let mark = || vec![crate::tags::CHAT_KEYWORD.to_string()];
        let msg = |uid: u32, gm: u64, l: &[&str], keywords: Vec<String>| HeaderRecord {
            message_id: Some(format!("m{gm}@example.net")),
            refs: (gm > 1).then(|| "<m1@example.net>".to_string()),
            date: 1_700_000_000 + gm as i64,
            keywords,
            ..rec(uid, gm, l)
        };
        // The first message, marked, in the Inbox; the user's reply only in All Mail.
        store.upsert_headers(acct.id, all, &[msg(11, 1, &["\\Inbox"], mark()), msg(12, 2, &[], vec![])], &labels).unwrap();
        store.upsert_headers(acct.id, inbox, &[msg(1, 1, &[], mark())], &labels).unwrap();
        let thread = store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads[0].id;
        let is_chat = || store.thread_messages(thread, inbox, ThreadScope::default()).unwrap().chat;
        assert!(is_chat());
        let now = |uid: u32, l: &[&str], keywords: Vec<String>| FlagChange {
            uid,
            keywords,
            labels: Some(l.iter().map(|s| s.to_string()).collect()),
            ..Default::default()
        };

        // The Inbox first: the mark is gone from its message, but not from the conversation yet.
        store.update_flags(inbox, &[now(1, &[], vec![])], &labels).unwrap();
        assert!(is_chat(), "still a chat after the Inbox's changes");
        store.upsert_headers(acct.id, inbox, &[msg(1, 1, &[], vec![]), msg(2, 3, &[], vec![])], &labels).unwrap();
        assert!(is_chat(), "and a new message comes into a chat");
        // All Mail has both changes.
        store.update_flags(all, &[now(11, &["\\Inbox"], vec![]), now(12, &[], mark())], &labels).unwrap();
        assert_eq!(store.chat_marks(thread).unwrap().len(), 1, "the mark is on the reply only");
        assert!(is_chat());
        // Turned off for good elsewhere: All Mail says so.
        store.update_flags(all, &[now(12, &[], vec![])], &labels).unwrap();
        assert!(!is_chat());
        // Not in All Mail here yet: only the Inbox can say so, and does.
        store.update_flags(inbox, &[now(2, &[], mark())], &labels).unwrap();
        assert!(is_chat());
        store.update_flags(inbox, &[now(2, &[], vec![])], &labels).unwrap();
        assert!(!is_chat());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The chat is recorded with the conversation: the marked message leaving a folder before it's
    /// found in the one it was moved to doesn't end it; its mark taken off does.
    #[test]
    fn a_conversation_stays_a_chat_until_its_mark_is_taken_off() {
        let dir = std::env::temp_dir().join(format!("mail-core-conversation-chat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("My Chats", None)]).unwrap();
        let fid = |n: &str| store.folders(acct.id).unwrap().iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, moved) = (fid("INBOX"), fid("My Chats"));
        let none = HashMap::new();
        let mark = || vec![crate::tags::CHAT_KEYWORD.to_string()];
        let msg = |uid: u32, n: u32, refs: &str, keywords: Vec<String>| HeaderRecord {
            uid,
            message_id: Some(format!("m{n}@example.net")),
            refs: (!refs.is_empty()).then(|| refs.to_string()),
            date: 1_700_000_000 + n as i64,
            size: 100 + n,
            keywords,
            ..Default::default()
        };
        let thread_of = |folder: i64, uid: u32| store.message_thread_id(store.message_ids_for_uids(folder, &[uid]).unwrap()[0]).unwrap().unwrap();
        let is_chat = |t: i64| store.thread_messages(t, inbox, ThreadScope::default()).unwrap().chat;
        store.upsert_headers(acct.id, inbox, &[msg(1, 1, "", vec![]), msg(2, 2, "<m1@example.net>", mark())], &none).unwrap();
        let thread = thread_of(inbox, 1);
        assert!(is_chat(thread));

        // Moved on another computer: gone from the Inbox, its new folder not synced yet.
        store.remove_uids(inbox, &[2]).unwrap();
        assert!(store.chat_marks(thread).unwrap().is_empty());
        assert!(is_chat(thread), "a message out of sight isn't a chat turned off");
        store.upsert_headers(acct.id, inbox, &[msg(3, 3, "<m1@example.net>", vec![])], &none).unwrap();
        let new = store.message_ids_for_uids(inbox, &[3]).unwrap()[0];
        assert!(store.chat_note(new).unwrap().is_some(), "a new message is a chat's from the start");
        assert_eq!(store.list_chats(None, &[], 0, 10).unwrap().threads.len(), 1);
        drop(store);
        let store = Store::open(&dir).unwrap();
        let is_chat = |t: i64| store.thread_messages(t, inbox, ThreadScope::default()).unwrap().chat;
        assert!(is_chat(thread), "also after a restart");

        // Two marks (at least one is what counts): one taken off, still a chat; both, not.
        store.upsert_headers(acct.id, moved, &[msg(7, 2, "<m1@example.net>", mark())], &none).unwrap();
        let set = |folder: i64, uid: u32, keywords: Vec<String>| {
            store.update_flags(folder, &[FlagChange { uid, keywords, ..Default::default() }], &none).unwrap();
        };
        set(inbox, 3, mark());
        assert_eq!(store.chat_marks(thread).unwrap().len(), 2);
        set(moved, 7, vec![]);
        assert!(is_chat(thread));
        set(inbox, 3, vec![]);
        assert!(!is_chat(thread), "turned off on another computer");
        assert!(store.list_chats(None, &[], 0, 10).unwrap().threads.is_empty());

        // A chat and an earlier conversation turn out to be one: a chat.
        store.upsert_headers(acct.id, inbox, &[msg(4, 4, "", vec![]), msg(5, 5, "", mark())], &none).unwrap();
        let ids = store.message_ids_for_uids(inbox, &[4, 5]).unwrap();
        let of = |id: i64| store.message_thread_id(id).unwrap().unwrap();
        assert!(!is_chat(of(ids[0])) && is_chat(of(ids[1])));
        store.upsert_headers(acct.id, inbox, &[msg(6, 6, "<m4@example.net> <m5@example.net>", vec![])], &none).unwrap();
        assert_eq!(of(ids[0]), of(ids[1]));
        assert!(is_chat(of(ids[0])));
        // Its last message gone, nothing is left recorded.
        store.remove_uids(inbox, &[4, 5, 6]).unwrap();
        let left: i64 = store.db().query_row("SELECT count(*) FROM conversations WHERE chat=1", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A database from before `conversations`: its chats are recorded from their marks.
    #[test]
    fn chats_from_before_are_recorded_by_their_marks() {
        let dir = std::env::temp_dir().join(format!("mail-core-conversations-filled-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let marked = HeaderRecord { message_id: Some("a@example.net".into()), keywords: vec![crate::tags::CHAT_KEYWORD.into()], ..rec(1, 1, &[]) };
        let plain = HeaderRecord { message_id: Some("b@example.net".into()), ..rec(2, 2, &[]) };
        store.upsert_headers(acct.id, inbox, &[marked, plain], &HashMap::new()).unwrap();
        store
            .db()
            .execute_batch(
                "DROP TRIGGER conversations_marked; DROP TRIGGER conversations_joined; DROP TRIGGER conversations_unmarked;
                 DROP TRIGGER conversations_del; DROP TABLE conversations;",
            )
            .unwrap();
        drop(store);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.list_chats(None, &[], 0, 10).unwrap().threads.len(), 1);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Looked for every half minute: from their index, not by reading every message (the index's
    /// condition is the one asked, written the same way).
    #[test]
    fn snoozed_mail_is_found_by_its_index() {
        let dir = std::env::temp_dir().join(format!("mail-core-snoozed-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let plan: Vec<String> = {
            let db = store.rdb();
            let mut stmt = db.prepare(&format!("EXPLAIN QUERY PLAN {SNOOZED}")).unwrap();
            stmt.query_map([1], |r| r.get::<_, String>(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        assert!(plan.iter().any(|p| p.contains("messages_snoozed")), "{plan:?}");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_switch_to_graph_keeps_the_folders_messages_and_bodies() {
        let dir = std::env::temp_dir().join(format!("mail-core-switch-to-graph-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        let lf = |raw: &str, path: &[&str], role| ListedFolder { raw_name: raw.into(), path: path.iter().map(|p| p.to_string()).collect(), role, selectable: true };
        store
            .sync_folder_list_from(acct.id, &[lf("INBOX", &["INBOX"], Some(FolderRole::Inbox)), lf("Projects/Acme", &["Projects", "Acme"], None), lf("Old", &["Old"], None)], true)
            .unwrap();
        let folder = |raw: &str| store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == raw).map(|f| f.id);
        let (inbox, acme) = (folder("INBOX").unwrap(), folder("Projects/Acme").unwrap());
        // Over IMAP: by UID, with IMAP's sizes.
        let imap = |uid: u32, mid: &str| HeaderRecord { gm_msgid: None, gm_labels: None, message_id: Some(mid.into()), size: 1000 + uid, ..rec(uid, 0, &[]) };
        let none = HashMap::new();
        store.upsert_headers(acct.id, inbox, &[imap(1, "a@example.com"), imap(2, "gone@example.com")], &none).unwrap();
        store.upsert_headers(acct.id, acme, &[imap(5, "b@example.com")], &none).unwrap();
        // By subject: a is m1, gone@ m2, b m5 (the rows' own, kept).
        let id_of = |folder: i64, mid: &str| {
            let subject = match mid { "a@example.com" => "m1", "gone@example.com" => "m2", _ => "m5" };
            store.list_messages(folder, 0, 50).unwrap().messages.into_iter().find(|m| m.subject == subject).map(|m| m.id)
        };
        let a = id_of(inbox, "a@example.com").unwrap();
        store.store_body(a, b"Subject: a\r\n\r\nHello", None, false, None).unwrap();

        assert!(!store.switch_pending(acct.id).unwrap());
        assert!(store.set_mail_graph(acct.id, true).unwrap());
        // Shown meanwhile, waiting for their new addresses; the folders still IMAP's names, so
        // sync's other tasks wait (`switch_pending`), even past a listing that can't be trusted.
        assert_eq!(store.list_messages(inbox, 0, 50).unwrap().messages.len(), 2);
        assert!(store.switch_pending(acct.id).unwrap());
        store.sync_folder_list_from(acct.id, &[], true).unwrap();
        assert!(store.switch_pending(acct.id).unwrap(), "a list without the Inbox takes nothing over");
        // Graph's folder list: its own names, taken over by role and by path; "Old" isn't there.
        store
            .sync_folder_list_from(acct.id, &[lf("AAMk-in", &["Inbox"], Some(FolderRole::Inbox)), lf("AAMk-acme", &["projects", "Acme"], None)], true)
            .unwrap();
        assert_eq!((folder("AAMk-in"), folder("AAMk-acme"), folder("Old")), (Some(inbox), Some(acme), None));
        assert!(!store.switch_pending(acct.id).unwrap());
        // Graph's listing: its ids and sizes; a is the same message, body and all.
        let graph = |id: &str, mid: &str| HeaderRecord { uid: 0, remote_id: Some(id.into()), size: 7, ..imap(0, mid) };
        store.upsert_headers(acct.id, inbox, &[graph("g-a", "a@example.com")], &none).unwrap();
        assert_eq!(id_of(inbox, "a@example.com"), Some(a));
        assert!(store.body(a).unwrap().is_some(), "not downloaded again");
        // Not yet whole: what it didn't bring stays.
        assert!(store.drop_switch_leftovers(acct.id).unwrap().is_empty());
        store.set_folder_sync_state(inbox, &FolderSyncState { complete: true, ..store.folder_sync_state(inbox).unwrap() }).unwrap();
        assert_eq!(store.drop_switch_leftovers(acct.id).unwrap(), vec![inbox]);
        assert_eq!(store.list_messages(inbox, 0, 50).unwrap().messages.len(), 1, "gone@ went");
        assert_eq!(store.local_remote_ids(inbox).unwrap(), ["g-a"]);
        assert_eq!(id_of(acme, "b@example.com").is_some(), true, "a folder not yet whole keeps its copies");
        assert!(store.drop_switch_leftovers(acct.id).unwrap().is_empty(), "once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn threads_by_references() {
        let dir = std::env::temp_dir().join(format!("mail-core-thread-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let msg = |uid: u32, mid: &str, irt: Option<&str>, refs: Option<&str>| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: irt.map(Into::into),
            refs: refs.map(Into::into),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        // b and c reply to a parent "p" we never received; d replies to c; e is unrelated.
        // f arrives before its parent g; g must join f's thread.
        store
            .upsert_headers(acct.id, inbox, &[
                msg(1, "b@x", Some("<p@x>"), Some("<p@x>")),
                msg(2, "c@x", Some("<p@x>"), Some("<p@x>")),
                msg(3, "d@x", Some("<c@x>"), Some("<p@x> <c@x>")),
                msg(4, "e@x", None, None),
                msg(5, "f@x", Some("<g@x>"), None),
                msg(6, "g@x", None, None),
            ], &none)
            .unwrap();
        let page = store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap();
        assert_eq!(page.total, 3);
        let mut counts: Vec<u32> = page.threads.iter().map(|t| t.message_count).collect();
        counts.sort();
        assert_eq!(counts, vec![1, 2, 3]);
        let big = page.threads.iter().find(|t| t.message_count == 3).unwrap();
        let msgs = store.thread_messages(big.id, inbox, ThreadScope::default()).unwrap().messages;
        assert_eq!(msgs.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), vec!["m1", "m2", "m3"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn conversation_scope() {
        let dir = std::env::temp_dir().join(format!("mail-core-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Sent", Some(FolderRole::Sent)), lf("Trash", Some(FolderRole::Trash))])
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let msg = |uid: u32, mid: &str, irt: Option<&str>| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: irt.map(Into::into),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        // a (Inbox) <- b (Sent reply) <- c (Inbox) ; d (Trash) replies to c.
        store.upsert_headers(acct.id, id("INBOX"), &[msg(1, "a@x", None), msg(3, "c@x", Some("<b@x>"))], &none).unwrap();
        store.upsert_headers(acct.id, id("Sent"), &[msg(2, "b@x", Some("<a@x>"))], &none).unwrap();
        store.upsert_headers(acct.id, id("Trash"), &[msg(4, "d@x", Some("<c@x>"))], &none).unwrap();

        let inbox = id("INBOX");
        let thread = store.list_threads(inbox, ThreadScope::default(), 0, 10).unwrap().threads[0].id;
        let subjects = |scope| -> Vec<String> {
            store.thread_messages(thread, inbox, scope).unwrap().messages.into_iter().map(|m| m.subject).collect()
        };
        let s = |all_folders, include_trash| ThreadScope { all_folders, include_trash };
        assert_eq!(subjects(s(false, false)), vec!["m1", "m3"]);
        assert_eq!(subjects(s(true, false)), vec!["m1", "m2", "m3"]);
        assert_eq!(subjects(s(false, true)), vec!["m1", "m3", "m4"]);
        assert_eq!(subjects(s(true, true)), vec!["m1", "m2", "m3", "m4"]);
        let hidden = |scope| {
            let v = store.thread_messages(thread, inbox, scope).unwrap();
            (v.hidden_other, v.hidden_trash)
        };
        assert_eq!(hidden(s(false, false)), (1, 1));
        assert_eq!(hidden(s(true, false)), (0, 1));
        assert_eq!(hidden(s(true, true)), (0, 0));
        assert_eq!(store.list_threads(inbox, s(false, false), 0, 10).unwrap().threads[0].message_count, 2);
        assert_eq!(store.list_threads(inbox, s(true, true), 0, 10).unwrap().threads[0].message_count, 4);
        // Browsing Trash itself still shows the trashed message by default.
        let trash = id("Trash");
        assert_eq!(store.list_threads(trash, ThreadScope::default(), 0, 10).unwrap().threads[0].message_count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_gmail_copies_share_one_message_and_moves_keep_bodies() {
        let dir = std::env::temp_dir().join(format!("mail-core-identity-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive))])
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, archive) = (id("INBOX"), id("Archive"));
        let msg = |uid: u32, mid: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        let total = |s: &Store| s.count_missing_bodies(acct.id).unwrap().0;

        // A copy in Archive joins the Inbox message: one row, one download.
        store.upsert_headers(acct.id, inbox, &[msg(1, "a@x")], &none).unwrap();
        store.upsert_headers(acct.id, archive, &[msg(7, "a@x")], &none).unwrap();
        assert_eq!(total(&store), 1);
        // A duplicate delivery in the same folder stays separate (each UID needs an entry).
        store.upsert_headers(acct.id, inbox, &[msg(2, "a@x")], &none).unwrap();
        assert_eq!(total(&store), 2);
        assert_eq!(store.list_messages(inbox, 0, 10).unwrap().total, 2);

        // Move b@x from Inbox to Archive, seeing the Inbox expunge first: the body survives.
        store.upsert_headers(acct.id, inbox, &[msg(3, "b@x")], &none).unwrap();
        let b = store.message_ids_for_uids(inbox, &[3]).unwrap()[0];
        store.store_body(b, b"Subject: b\r\n\r\nbody b", Some("body b"), false, None).unwrap();
        store.remove_uids(inbox, &[3]).unwrap();
        store.upsert_headers(acct.id, archive, &[msg(8, "b@x")], &none).unwrap();
        let moved = store.message_ids_for_uids(archive, &[8]).unwrap()[0];
        assert_eq!(store.body(moved).unwrap().as_deref(), Some(&b"Subject: b\r\n\r\nbody b"[..]));
        let page = store.list_messages(archive, 0, 10).unwrap();
        assert!(page.messages.iter().any(|m| m.id == moved && m.has_body && m.snippet.as_deref() == Some("body b")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_message_moved_elsewhere_is_found_where_it_went() {
        let dir = std::env::temp_dir().join(format!("mail-core-whereabouts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive))])
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, archive) = (id("INBOX"), id("Archive"));
        let msg = |uid: u32, mid: &str| HeaderRecord { gm_msgid: None, gm_labels: None, message_id: Some(mid.into()), ..rec(uid, 0, &[]) };
        let none = HashMap::new();

        // Still where it was.
        store.upsert_headers(acct.id, inbox, &[msg(1, "a@x")], &none).unwrap();
        let a = store.message_ids_for_uids(inbox, &[1]).unwrap()[0];
        assert_eq!(store.whereabouts(inbox, a, None).unwrap(), Some((inbox, a)));
        // Moved, the copy in Archive seen first: the same row, now in Archive.
        store.upsert_headers(acct.id, archive, &[msg(5, "a@x")], &none).unwrap();
        store.remove_uids(inbox, &[1]).unwrap();
        assert_eq!(store.whereabouts(inbox, a, None).unwrap(), Some((archive, a)));

        // Moved, the Inbox expunge seen first: the row is made anew; found by its Message-ID.
        store.upsert_headers(acct.id, inbox, &[msg(2, "b@x")], &none).unwrap();
        let b = store.message_ids_for_uids(inbox, &[2]).unwrap()[0];
        let header = store.message_id_header(b).unwrap();
        assert_eq!(header.as_deref(), Some("b@x"));
        store.remove_uids(inbox, &[2]).unwrap();
        assert_eq!(store.whereabouts(inbox, b, header.as_deref()).unwrap(), None, "not synced anywhere yet");
        store.upsert_headers(acct.id, archive, &[msg(6, "b@x")], &none).unwrap();
        let moved = store.message_ids_for_uids(archive, &[6]).unwrap()[0];
        assert_eq!(store.whereabouts(inbox, b, header.as_deref()).unwrap(), Some((archive, moved)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn messages_left_in_no_folder_are_dropped_by_the_second_sweep() {
        use std::collections::HashSet;
        let dir = std::env::temp_dir().join(format!("mail-core-strays-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox))]).unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let msg = |uid: u32| HeaderRecord { gm_msgid: None, gm_labels: None, message_id: Some(format!("{uid}@example.com")), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[msg(1), msg(2), msg(3), msg(4)], &HashMap::new()).unwrap();
        let ids = store.message_ids_for_uids(inbox, &[1, 2, 3, 4]).unwrap();
        // 1 lost its folder as the app quit; 2 is being sent and 3 is a draft, which need none.
        {
            let db = store.db();
            db.execute("DELETE FROM entries WHERE message_id IN (?1, ?2, ?3)", params![ids[0], ids[1], ids[2]]).unwrap();
            db.execute("UPDATE messages SET pending_send=7 WHERE id=?1", [ids[1]]).unwrap();
            db.execute("UPDATE messages SET draft_id=7 WHERE id=?1", [ids[2]]).unwrap();
        }
        let here = |id: i64| store.message_id_header(id).unwrap().is_some();
        let mut seen = HashSet::new();
        // An action on its way: 1 may be what it's deleting, so not even noted.
        let snap = serde_json::to_string(&store.snapshot(&[ids[0]]).unwrap()).unwrap();
        let op = store.enqueue_ops(acct.id, "[]", &snap, "[1]", 0).unwrap();
        assert_eq!(store.drop_strays(acct.id, &mut seen).unwrap(), 0);
        assert!(seen.is_empty());
        store.finish_op(op).unwrap();
        assert_eq!(store.drop_strays(acct.id, &mut seen).unwrap(), 0, "only noted the first time");
        assert!(here(ids[0]));
        assert_eq!(store.drop_strays(acct.id, &mut seen).unwrap(), 1);
        assert!(!here(ids[0]));
        assert!(ids[1..].iter().all(|&id| here(id)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_refused_command_is_tied_to_its_messages() {
        use crate::actions::ServerOp;
        let dir = std::env::temp_dir().join(format!("mail-core-op-messages-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Trash", Some(FolderRole::Trash))]).unwrap();
        let inbox = store.folders(acct.id).unwrap().iter().find(|f| f.raw_name == "INBOX").unwrap().id;
        let msg = |uid: u32, mid: &str| HeaderRecord { gm_msgid: None, gm_labels: None, message_id: Some(mid.into()), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[msg(1, "a@x"), msg(2, "b@x"), msg(3, "c@x")], &HashMap::new()).unwrap();
        let ids = store.message_ids_for_uids(inbox, &[1, 2]).unwrap();
        let (a, b) = (ids[0], ids[1]);
        // The action's messages: a and b (not c).
        let snap = store.snapshot(&[a, b]).unwrap();
        let of = |op: ServerOp| store.messages_of_op(acct.id, &op, &snap).unwrap();
        let mv = |uid: u32| ServerOp::Move { folder: "INBOX".into(), at: uid.into(), target: "Trash".into() };
        assert_eq!(of(mv(1)), vec![a]);
        assert_eq!(of(mv(3)), Vec::<i64>::new(), "not one of the action's");
        assert_eq!(of(ServerOp::Move { folder: "Elsewhere".into(), at: 1.into(), target: "Trash".into() }), Vec::<i64>::new());
        let mut many = of(ServerOp::FlagsMany { folder: "INBOX".into(), at: vec![1.into(), 2.into()], flag: "\\Seen".into(), on: true });
        many.sort_unstable();
        assert_eq!(many, vec![a.min(b), a.max(b)]);
        assert_eq!(of(ServerOp::FindByMessageId { message_id: "<b@x>".into(), then: Box::new(mv(0)) }), vec![b]);
        assert_eq!(of(ServerOp::Append { folder: "Sent".into(), raw: String::new() }), Vec::<i64>::new());
        // Its part of the snapshot: only a.
        let part = snap.only(&[a]);
        assert_eq!(part.message_ids(), vec![a]);
        assert!(part.entries.iter().all(|e| e.message_id == a) && !part.entries.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_service_folder_counts_its_copies_and_keeps_its_delta_link_until_reset() {
        let dir = std::env::temp_dir().join(format!("mail-core-delta-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list_from(acct.id, &[lf("AAMk-inbox", Some(FolderRole::Inbox))], true).unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let msg = |rid: &str, mid: &str, flags| HeaderRecord {
            uid: 0,
            remote_id: Some(rid.into()),
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            flags,
            ..rec(1, 0, &[])
        };
        let none = HashMap::new();
        store.upsert_headers(acct.id, inbox, &[msg("AAMk-1", "a@example.com", 0), msg("AAMk-2", "b@example.com", flags::SEEN)], &none).unwrap();
        assert_eq!(store.local_counts(inbox).unwrap(), (2, 1), "copies with a remote id count, as those with a UID do");
        assert_eq!(store.delta_link(inbox).unwrap(), None);
        store.set_delta_link(inbox, Some("https://graph.microsoft.com/v1.0/delta?$deltatoken=1")).unwrap();
        assert_eq!(store.delta_link(inbox).unwrap().as_deref(), Some("https://graph.microsoft.com/v1.0/delta?$deltatoken=1"));
        // Its mail through IMAP after all: every folder from the start, the link with it.
        assert!(!store.set_mail_graph(acct.id, false).unwrap(), "no change");
        assert!(store.set_mail_graph(acct.id, true).unwrap());
        assert!(store.accounts().unwrap()[0].mail_graph);
        assert_eq!(store.delta_link(inbox).unwrap(), None);
        assert_eq!(store.local_counts(inbox).unwrap(), (0, 0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_complete_listing_replaces_the_folders_but_not_without_an_inbox() {
        let dir = std::env::temp_dir().join(format!("mail-core-complete-listing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let lf = |raw: &str, name: &str, role| ListedFolder { raw_name: raw.into(), path: vec![name.into()], role, selectable: true };
        let raw = || store.folders(acct.id).unwrap().into_iter().map(|f| f.raw_name).collect::<Vec<_>>();
        store.sync_folder_list(acct.id, &[lf("INBOX", "INBOX", Some(FolderRole::Inbox)), lf("Sent", "Sent", Some(FolderRole::Sent))]).unwrap();
        // Graph's folders, named by their ids: none is called INBOX.
        let graph = [lf("AAMk1", "Inbox", Some(FolderRole::Inbox)), lf("AAMk2", "Sent Items", Some(FolderRole::Sent))];
        store.sync_folder_list_from(acct.id, &graph, false).unwrap();
        assert_eq!(raw().len(), 4, "not said to be complete, and no INBOX: nothing removed");
        store.sync_folder_list_from(acct.id, &graph, true).unwrap();
        let mut now = raw();
        now.sort();
        assert_eq!(now, ["AAMk1", "AAMk2"], "the IMAP folders are gone");
        store.sync_folder_list_from(acct.id, &[lf("AAMk2", "Sent Items", Some(FolderRole::Sent))], true).unwrap();
        assert_eq!(raw().len(), 2, "complete, but without an Inbox: a glitch, nothing removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_that_come_in_unchanged_change_nothing() {
        // A server without CONDSTORE sends every message's flags on every pass.
        let dir = std::env::temp_dir().join(format!("mail-core-flags-unchanged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox))]).unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let none = HashMap::new();
        store.upsert_headers(acct.id, inbox, &[rec(1, 101, &[]), rec(2, 102, &[])], &none).unwrap();
        let all = |f: i64| vec![
            FlagChange { uid: 1, remote_id: None, flags: f, ..Default::default() },
            FlagChange { uid: 2, remote_id: None, flags: 0, ..Default::default() },
        ];
        store.update_flags(inbox, &all(0), &none).unwrap();
        let writes = || -> i64 { store.db().query_row("SELECT total_changes()", [], |r| r.get(0)).unwrap() };
        let before = writes();
        assert!(store.update_flags(inbox, &all(0), &none).unwrap().is_empty(), "as they were: no folder changed");
        assert_eq!(writes(), before, "and nothing written");
        assert_eq!(store.update_flags(inbox, &all(flags::SEEN), &none).unwrap(), [inbox], "one read elsewhere");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn copies_addressed_by_remote_id_sync_move_undo_and_go() {
        use crate::actions::{Remote, ServerOp};
        let dir = std::env::temp_dir().join(format!("mail-core-remote-ids-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("AAMk-inbox", Some(FolderRole::Inbox)), lf("AAMk-archive", Some(FolderRole::Archive))]).unwrap();
        let fid = |n: &str| store.folders(acct.id).unwrap().iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, archive) = (fid("AAMk-inbox"), fid("AAMk-archive"));
        let msg = |rid: &str, mid: &str| HeaderRecord {
            uid: 0,
            remote_id: Some(rid.into()),
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            ..rec(1, 0, &[])
        };
        let none = HashMap::new();
        let count = || -> i64 { store.db().query_row("SELECT count(*) FROM messages", [], |r| r.get(0)).unwrap() };
        store.upsert_headers(acct.id, inbox, &[msg("AAMk-1", "a@example.com"), msg("AAMk-2", "b@example.com")], &none).unwrap();
        // Synced again: the same rows, found by their ids.
        store.upsert_headers(acct.id, inbox, &[msg("AAMk-1", "a@example.com"), msg("AAMk-2", "b@example.com")], &none).unwrap();
        assert_eq!(count(), 2);
        let ids = store.message_ids_for_remote_ids(inbox, &["AAMk-1", "AAMk-2"]).unwrap();
        let (a, b) = (ids[0], ids[1]);
        assert_eq!(store.message_copies(a).unwrap(), vec![(inbox, "AAMk-inbox".to_string(), Remote::Id("AAMk-1".into()))]);
        let loc = store.body_location(a, None, AddressKind::RemoteId).unwrap().unwrap();
        assert_eq!((loc.folder_id, loc.uid, loc.remote_id.as_deref()), (inbox, 0, Some("AAMk-1")));
        // Never to IMAP: it has no UID (a fetch of UID 0 would fail).
        assert!(store.body_location(a, None, AddressKind::Uid).unwrap().is_none());
        let mut local = store.local_remote_ids(inbox).unwrap();
        local.sort();
        assert_eq!(local, ["AAMk-1", "AAMk-2"]);
        assert!(store.local_uids(inbox).unwrap().is_empty(), "no UIDs made up");
        // A flag change, by its id.
        store.update_flags(inbox, &[FlagChange { uid: 0, remote_id: Some("AAMk-1".into()), flags: flags::SEEN, ..Default::default() }], &none).unwrap();
        let read: i64 = store.db().query_row("SELECT flags FROM messages WHERE id=?1", [a], |r| r.get(0)).unwrap();
        assert_eq!(read & flags::SEEN, flags::SEEN);
        // Moved here (the command still queued): it waits in Archive for its address there, and
        // the command is known to be about it. Undone, it's back in the Inbox with its id.
        let snap = store.snapshot(&[a]).unwrap();
        let mv = LocalChange { message_ids: vec![a], remove: vec![(inbox, a)], add: vec![(archive, a)], ..Default::default() };
        store.apply_local(&mv).unwrap();
        assert_eq!(store.message_waiting_copies(a).unwrap(), vec![(archive, "AAMk-archive".to_string())]);
        assert!(store.message_copies(a).unwrap().is_empty(), "not on the server anywhere yet");
        let op = ServerOp::Move { folder: "AAMk-inbox".into(), at: Remote::Id("AAMk-1".into()), target: "AAMk-archive".into() };
        assert_eq!(store.messages_of_op(acct.id, &op, &snap).unwrap(), vec![a]);
        store.restore(&snap).unwrap();
        assert_eq!(store.message_copies(a).unwrap(), vec![(inbox, "AAMk-inbox".to_string(), Remote::Id("AAMk-1".into()))]);
        // Moved again, and the server's copy arrives in Archive: it takes the waiting row over.
        store.apply_local(&mv).unwrap();
        store.remove_remote_ids(inbox, &["AAMk-1".into()]).unwrap();
        store.upsert_headers(acct.id, archive, &[msg("AAMk-1", "a@example.com")], &none).unwrap();
        assert_eq!(count(), 2, "the same message, not a new one");
        assert_eq!(store.message_copies(a).unwrap(), vec![(archive, "AAMk-archive".to_string(), Remote::Id("AAMk-1".into()))]);
        // Gone from the server: gone here.
        store.remove_remote_ids(inbox, &["AAMk-2".into()]).unwrap();
        assert_eq!(count(), 1);
        assert!(store.message_ids_for_remote_ids(inbox, &["AAMk-2"]).unwrap().is_empty());
        let _ = b;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_account_switching_between_imap_and_graph_keeps_each_message_once() {
        use crate::actions::Remote;
        let dir = std::env::temp_dir().join(format!("mail-core-switch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox))]).unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let none = HashMap::new();
        let by = |uid: u32, rid: Option<&str>, mid: &str| HeaderRecord {
            uid,
            remote_id: rid.map(Into::into),
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            ..rec(uid, 0, &[])
        };
        let count = || -> i64 { store.db().query_row("SELECT count(*) FROM messages", [], |r| r.get(0)).unwrap() };
        // Synced through Microsoft Graph, a body downloaded.
        store.upsert_headers(acct.id, inbox, &[by(0, Some("AAMk-1"), "a@example.com"), by(0, Some("AAMk-2"), "b@example.com")], &none).unwrap();
        let ids = store.message_ids_for_remote_ids(inbox, &["AAMk-1", "AAMk-2"]).unwrap();
        store.store_body(ids[0], b"Subject: a\r\n\r\nhello", None, false, None).unwrap();
        // Then over IMAP: its folders start again, and the same messages come back by UID.
        store.addresses_changed(acct.id).unwrap();
        assert_eq!(store.folder_sync_state(inbox).unwrap().top_uid, 0, "synced again from the start");
        store.upsert_headers(acct.id, inbox, &[by(7, None, "a@example.com"), by(8, None, "b@example.com")], &none).unwrap();
        assert_eq!(count(), 2, "each message once");
        assert_eq!(store.message_copies(ids[0]).unwrap(), vec![(inbox, "INBOX".to_string(), Remote::Uid(7))], "addressed by its UID alone");
        assert!(store.local_remote_ids(inbox).unwrap().is_empty());
        assert_eq!(store.body(ids[0]).unwrap().as_deref(), Some(&b"Subject: a\r\n\r\nhello"[..]), "its body kept");
        assert!(store.body_location(ids[1], None, AddressKind::RemoteId).unwrap().is_none());
        // And back through Graph: the same.
        store.addresses_changed(acct.id).unwrap();
        store.upsert_headers(acct.id, inbox, &[by(0, Some("AAMk-1"), "a@example.com"), by(0, Some("AAMk-2"), "b@example.com")], &none).unwrap();
        assert_eq!(count(), 2);
        assert_eq!(store.message_copies(ids[0]).unwrap(), vec![(inbox, "INBOX".to_string(), Remote::Id("AAMk-1".into()))]);
        assert!(store.local_uids(inbox).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_results_picked_together_know_their_folders() {
        let dir = std::env::temp_dir().join(format!("mail-core-result-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("Archive", Some(FolderRole::Archive))])
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, archive) = (id("INBOX"), id("Archive"));
        let msg = |uid: u32, mid: &str, subject: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            subject: subject.into(),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        store.upsert_headers(acct.id, inbox, &[msg(1, "a@x", "Invoice one"), msg(2, "c@x", "Lunch")], &none).unwrap();
        store.upsert_headers(acct.id, archive, &[msg(5, "b@x", "Invoice two")], &none).unwrap();
        let a = store.message_ids_for_uids(inbox, &[1]).unwrap()[0];
        let b = store.message_ids_for_uids(archive, &[5]).unwrap()[0];

        // The ids, in the pages' order (newest first: b's date is 5).
        let ids = store.search_ids_with(None, None, "invoice", &[], &ListFilter::default(), ListSort::Received, 0, 100).unwrap();
        assert_eq!(ids, vec![b, a]);
        assert_eq!(store.search_ids_with(None, None, "invoice", &[], &ListFilter::default(), ListSort::Received, 1, 1).unwrap(), vec![a]);
        // Each in its own folder; a search of one folder, that folder (and only what's in it).
        assert_eq!(store.result_folders(&ids, None).unwrap(), vec![(b, archive), (a, inbox)]);
        assert_eq!(store.result_folders(&ids, Some(inbox)).unwrap(), vec![(a, inbox)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn all_mail_important_and_starred_say_where_each_message_otherwise_is() {
        let dir = std::env::temp_dir().join(format!("mail-core-elsewhere-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(
                acct.id,
                &[
                    lf("INBOX", Some(FolderRole::Inbox)),
                    lf("Receipts", None),
                    lf("[Gmail]/Sent Mail", Some(FolderRole::Sent)),
                    lf("[Gmail]/All Mail", Some(FolderRole::All)),
                    lf("[Gmail]/Important", Some(FolderRole::Important)),
                    lf("[Gmail]/Starred", Some(FolderRole::Flagged)),
                ],
            )
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, receipts, sent, all, important, starred) =
            (id("INBOX"), id("Receipts"), id("[Gmail]/Sent Mail"), id("[Gmail]/All Mail"), id("[Gmail]/Important"), id("[Gmail]/Starred"));
        let none = HashMap::new();
        // 1: Inbox and a label (Inbox wins); 2: a label; 3: sent; 4: only archived.
        store.upsert_headers(acct.id, inbox, &[rec(1, 101, &[])], &none).unwrap();
        store.upsert_headers(acct.id, receipts, &[rec(11, 101, &[]), rec(12, 102, &[])], &none).unwrap();
        store.upsert_headers(acct.id, sent, &[rec(21, 103, &[])], &none).unwrap();
        store.upsert_headers(acct.id, all, &[rec(31, 101, &[]), rec(32, 102, &[]), rec(33, 103, &[]), rec(34, 104, &[])], &none).unwrap();
        store.upsert_headers(acct.id, important, &[rec(41, 101, &[]), rec(44, 104, &[])], &none).unwrap();
        store.upsert_headers(acct.id, starred, &[rec(52, 102, &[])], &none).unwrap();
        let mid = |gm: u64| -> i64 { store.db().query_row("SELECT id FROM messages WHERE gm_msgid=?1", [gm as i64], |r| r.get(0)).unwrap() };
        let shown = |folder: i64| -> Vec<(i64, Option<i64>)> {
            let mut v: Vec<_> = store.list_messages(folder, 0, 50).unwrap().messages.into_iter().map(|m| (m.id, m.elsewhere)).collect();
            v.sort();
            v
        };
        let threads = |folder: i64| -> Vec<(i64, Option<i64>)> {
            let page = store.list_threads(folder, ThreadScope::default(), 0, 50).unwrap();
            let mut v: Vec<_> = page.threads.into_iter().map(|t| (t.latest_message_id, t.elsewhere)).collect();
            v.sort();
            v
        };
        let want_all = vec![(mid(101), Some(inbox)), (mid(102), Some(receipts)), (mid(103), Some(sent)), (mid(104), None)];
        assert_eq!(shown(all), want_all);
        assert_eq!(threads(all), want_all, "conversations too");
        // Important and Starred: the same, never each other or All Mail.
        assert_eq!(shown(important), vec![(mid(101), Some(inbox)), (mid(104), None)]);
        assert_eq!(shown(starred), vec![(mid(102), Some(receipts))]);
        // A folder of its own doesn't say.
        assert_eq!(shown(inbox), vec![(mid(101), None)]);
        assert_eq!(shown(receipts), vec![(mid(101), None), (mid(102), None)]);
        assert_eq!(threads(inbox), vec![(mid(101), None)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_of_every_folder_can_leave_out_trash_and_spam() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-trash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(
                acct.id,
                &[lf("INBOX", Some(FolderRole::Inbox)), lf("Trash", Some(FolderRole::Trash)), lf("Junk", Some(FolderRole::Junk))],
            )
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, trash, junk) = (id("INBOX"), id("Trash"), id("Junk"));
        let msg = |uid: u32, mid: &str, subject: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            subject: subject.into(),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        store.upsert_headers(acct.id, inbox, &[msg(1, "a@x", "Invoice one"), msg(2, "c@x", "Lunch")], &none).unwrap();
        store.upsert_headers(acct.id, trash, &[msg(3, "b@x", "Invoice two"), msg(4, "d@x", "Lunch again")], &none).unwrap();
        store.upsert_headers(acct.id, junk, &[msg(5, "e@x", "Invoice three")], &none).unwrap();
        let a = store.message_ids_for_uids(inbox, &[1]).unwrap()[0];
        let hide = ListFilter { hide_trash: true, ..ListFilter::default() };
        let search = |folder, filter: &ListFilter| store.search_with(acct.id, folder, "invoice", &[], filter, ListSort::Received, 0, 100).unwrap();

        // Every folder: the Inbox's, and the two only in Trash or Spam counted, not shown.
        let page = search(None, &hide);
        assert_eq!((page.total, page.hidden_trash), (1, 2));
        // Counted with the first page only, and not for a count with no page.
        let later = store.search_with(acct.id, None, "invoice", &[], &hide, ListSort::Received, 1, 100).unwrap();
        assert_eq!((later.total, later.hidden_trash), (1, 0));
        let bare = store.search_with(acct.id, None, "invoice", &[], &hide, ListSort::Received, 0, 0).unwrap();
        assert_eq!((bare.total, bare.hidden_trash), (1, 0));
        assert_eq!(page.messages.iter().map(|m| m.id).collect::<Vec<_>>(), vec![a]);
        assert_eq!(store.search_ids_with(acct.id, None, "invoice", &[], &hide, ListSort::Received, 0, 100).unwrap(), vec![a]);
        assert_eq!(store.search_groups(acct.id, None, "invoice", &[], &hide, ListSort::Received, &[]).unwrap()[0].count, 1);
        // Asked for them: all three, nothing left out.
        let page = search(None, &ListFilter::default());
        assert_eq!((page.total, page.hidden_trash), (3, 0));
        // A search of Trash itself shows its own.
        let page = search(Some(trash), &hide);
        assert_eq!((page.total, page.hidden_trash), (1, 0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn index_of_matches_list_order() {
        let dir = std::env::temp_dir().join(format!("mail-core-indexof-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        // Same dates on purpose (ties), replies forming threads.
        let recs: Vec<HeaderRecord> = (1..=40u32)
            .map(|u| HeaderRecord {
                gm_msgid: None,
                gm_labels: None,
                message_id: Some(format!("m{u}@x")),
                in_reply_to: (u % 3 == 0).then(|| format!("m{}@x", u - 1)),
                date: (u / 4) as i64,
                ..rec(u, 0, &[])
            })
            .collect();
        store.upsert_headers(acct.id, inbox, &recs, &HashMap::new()).unwrap();
        let flat = store.list_messages(inbox, 0, 100).unwrap().messages;
        for (i, m) in flat.iter().enumerate() {
            assert_eq!(store.index_of(inbox, m.id, false).unwrap(), Some(i as u32));
        }
        let threads = store.list_threads(inbox, ThreadScope::default(), 0, 100).unwrap().threads;
        for (i, t) in threads.iter().enumerate() {
            assert_eq!(store.index_of(inbox, t.id, true).unwrap(), Some(i as u32));
        }
        assert_eq!(store.index_of(inbox, 999_999, false).unwrap(), None);
        assert_eq!(store.index_of(inbox, 999_999, true).unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sender_messages_across_folders() {
        let dir = std::env::temp_dir().join(format!("mail-core-sender-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("me@x.com", "me", Provider::Imap, "h", 993).unwrap();
        let lf = |n: &str, role| ListedFolder { raw_name: n.into(), path: vec![n.into()], role, selectable: true };
        store
            .sync_folder_list(a.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("News", None), lf("Trash", Some(FolderRole::Trash))])
            .unwrap();
        let id = |n: &str| store.folders(a.id).unwrap().into_iter().find(|f| f.raw_name == n).unwrap().id;
        let m = |uid: u32, from: &str, mid: &str, reply_to: Option<&str>| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            message_id: Some(mid.into()),
            in_reply_to: reply_to.map(Into::into),
            from_addr: from.into(),
            ..rec(uid, 0, &[])
        };
        let none = HashMap::new();
        store.upsert_headers(a.id, id("INBOX"), &[m(1, "news@shop.com", "n1@x", None), m(2, "bob@y.com", "b1@x", None)], &none).unwrap();
        store.upsert_headers(a.id, id("News"), &[m(3, "News@Shop.com", "n2@x", None)], &none).unwrap();
        store.upsert_headers(a.id, id("Trash"), &[m(4, "news@shop.com", "n3@x", None)], &none).unwrap();
        store.upsert_headers(a.id, id("INBOX"), &[m(5, "me@x.com", "r1@x", Some("b1@x"))], &none).unwrap();
        let first = |f: &str| store.list_messages(id(f), 0, 10).unwrap().messages;
        let n1 = first("INBOX").into_iter().find(|x| x.from_addr == "news@shop.com").unwrap();
        let page = store.sender_messages(n1.id, 0, 10).unwrap().unwrap();
        assert_eq!(page.addr, "news@shop.com");
        assert_eq!(page.total, 2, "any case, any folder, not what's only in Trash");
        assert_eq!(page.messages.iter().map(|x| x.folder_id).collect::<Vec<_>>(), [id("News"), id("INBOX")], "newest first, in its folder");
        // Our own reply: whom we replied to.
        let mine = first("INBOX").into_iter().find(|x| x.from_addr == "me@x.com").unwrap();
        let page = store.sender_messages(mine.id, 0, 10).unwrap().unwrap();
        assert_eq!((page.addr.as_str(), page.total), ("bob@y.com", 1));
        assert!(store.sender_messages(999_999, 0, 10).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn groups_of_contacts_kept_here() {
        use crate::addressbook::Card;
        let dir = std::env::temp_dir().join(format!("mail-core-local-groups-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let card = |name: &str| store.save_card(Card { name: name.into(), ..Default::default() }).unwrap();
        let (jane, jim) = (card("Jane Doe"), card("Jim Doe"));
        let club = store.save_local_group(None, " Club ").unwrap();
        let band = store.save_local_group(None, "band").unwrap();
        assert!(store.save_local_group(None, "CLUB").is_err(), "one of each name");
        assert!(store.save_local_group(None, "  ").is_err());
        let names = || store.local_groups().unwrap().into_iter().map(|g| g.name).collect::<Vec<_>>();
        assert_eq!(names(), ["band", "Club"]);
        for g in [club.as_str(), &band, LOCAL_STARRED] {
            store.set_card_group(jane, g, true).unwrap();
        }
        store.set_card_group(jane, &club, true).unwrap();
        store.set_card_group(jim, &club, true).unwrap();
        let of = |id| store.card(id).unwrap().unwrap().groups.into_iter().collect::<std::collections::BTreeSet<_>>();
        assert_eq!(of(jane), [club.clone(), band.clone(), LOCAL_STARRED.into()].into());
        // Saving the contact leaves them; renaming a group too.
        store.save_card(Card { id: jane, name: "Jane D. Doe".into(), ..Default::default() }).unwrap();
        store.save_local_group(Some(&club), "club").unwrap();
        assert_eq!((names(), of(jane).len()), (vec!["band".to_string(), "club".to_string()], 3));
        store.set_card_group(jane, LOCAL_STARRED, false).unwrap();
        // A group deleted: its contacts stay. Its number isn't used again.
        store.delete_local_group(&club).unwrap();
        assert_eq!((of(jane), of(jim)), ([band.clone()].into(), [].into()));
        assert!(store.set_card_group(jim, &club, true).is_err());
        assert!(store.save_local_group(Some(&club), "x").is_err());
        store.delete_local_group(&band).unwrap();
        assert!(![club, band].contains(&store.save_local_group(None, "New").unwrap()));
        // A contact deleted takes its places with it; one of an account's is changed there.
        store.set_card_group(jim, LOCAL_STARRED, true).unwrap();
        store.delete_card(jim).unwrap();
        assert_eq!(store.db().query_row("SELECT count(*) FROM card_groups", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        store.save_card_link(&crate::gcontacts::new_link(jane, 1, &[])).unwrap();
        assert!(store.set_card_group(jane, LOCAL_STARRED, true).unwrap_err().to_string().contains("Google Contacts or Outlook"));
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_address_book_from_before_its_names_and_labels_gets_their_columns() {
        use crate::addressbook::Card;
        let dir = std::env::temp_dir().join(format!("mail-core-card-columns-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let id = store.save_card(Card { name: "Jane Doe".into(), phones: vec!["555-0100".into()], notes: "Neighbor".into(), ..Default::default() }).unwrap();
        let there = store.save_card(Card { name: "John Q. Doe".into(), phones: vec!["555-0101".into()], ..Default::default() }).unwrap();
        let raw = r#"{"names":[{"displayName":"John Q. Doe","familyName":"Q. Doe","givenName":"John"}],"phoneNumbers":[{"value":"555-0101","type":"home"}]}"#;
        store.save_card_link(&crate::gcontacts::CardLink { card_id: there, account_id: 1, resource: Some("people/1".into()), etag: None, raw: Some(raw.into()), dirty: false }).unwrap();
        drop(store);
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!(
            "ALTER TABLE address_book DROP COLUMN first; ALTER TABLE address_book DROP COLUMN last;
             ALTER TABLE address_book DROP COLUMN email_labels; ALTER TABLE address_book DROP COLUMN phone_labels;
             DELETE FROM migrations WHERE name='contacts'' names and labels'; PRAGMA user_version={};",
            SCHEMA_VERSION - 1
        ))
        .unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        let card = |id| store.card(id).unwrap().unwrap();
        // Worked out, or as the service has them; what was there is kept.
        assert_eq!((card(id).first.as_str(), card(id).last.as_str(), card(id).notes.as_str()), ("Jane", "Doe", "Neighbor"));
        assert_eq!((card(there).first.as_str(), card(there).last.as_str(), card(there).phone_labels), ("John", "Q. Doe", vec!["home".to_string()]));
        store.save_card(Card { last: "Roe".into(), phone_labels: vec!["mobile".into()], ..card(id) }).unwrap();
        assert_eq!((card(id).name.as_str(), card(id).phone_labels), ("Jane Roe", vec!["mobile".to_string()]));
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn address_book_cards() {
        use crate::addressbook::Card;
        let dir = std::env::temp_dir().join(format!("mail-core-cards-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let card = |name: &str, emails: &[&str]| Card { name: name.into(), emails: emails.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let bob = store.save_card(card("bob", &["bob@x.com", " BOB@x.com"])).unwrap();
        let asa = store.save_card(card("Åsa", &["asa@x.example"])).unwrap();
        assert!(store.save_card(card(" ", &[])).is_err(), "needs something to show");
        let all = store.cards().unwrap();
        assert_eq!(all.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["bob", "Åsa"], "by name, any case");
        assert_eq!(all[0].emails, ["bob@x.com"], "the same address once");
        store.save_card(Card { id: asa, company: "Acme".into(), phones: vec!["+46 70".into()], ..card("Åsa B", &["asa@x.example"]) }).unwrap();
        let a = store.cards().unwrap().into_iter().find(|c| c.id == asa).unwrap();
        assert_eq!((a.name.as_str(), a.company.as_str(), a.phones.len()), ("Åsa B", "Acme", 1));
        // First and last names, kept apart.
        assert_eq!((a.first.as_str(), a.last.as_str()), ("Åsa", "B"));
        store.save_card(Card { last: "van der Berg".into(), ..a.clone() }).unwrap();
        let named = || store.card(asa).unwrap().map(|c| (c.name, c.first, c.last)).unwrap();
        let three = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        assert_eq!(named(), three("Åsa van der Berg", "Åsa", "van der Berg"));
        // From before they were kept: worked out.
        store.db().execute("UPDATE address_book SET name='Åsa Q. Berg', first=NULL, last=NULL WHERE id=?1", [asa]).unwrap();
        assert_eq!(named(), three("Åsa Q. Berg", "Åsa Q.", "Berg"));
        // A Google contact's from before: as Google has it.
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let raw = r#"{"names":[{"displayName":"Åsa Q. Berg","familyName":"Q. Berg","givenName":"Åsa"}]}"#;
        store.save_card_link(&crate::gcontacts::CardLink { card_id: asa, account_id: acct.id, resource: Some("people/1".into()), etag: None, raw: Some(raw.into()), dirty: false }).unwrap();
        assert_eq!(named(), three("Åsa Q. Berg", "Åsa", "Q. Berg"));
        store.delete_card(bob).unwrap();
        assert_eq!(store.cards().unwrap().len(), 1);
        assert!(store.save_card(Card { id: bob, ..card("x", &[]) }).is_err(), "gone");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn signatures_and_defaults() {
        let dir = std::env::temp_dir().join(format!("mail-core-sigs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let work = store.save_signature(None, " Work ", "<p><b>John</b></p>").unwrap();
        let home = store.save_signature(None, "Home", "<p>L</p>").unwrap();
        assert!(store.save_signature(None, "  ", "x").is_err(), "needs a name");
        store.save_signature(Some(home), "Home", "<p>John</p>").unwrap();
        store.set_signature_defaults(a.id, Some(work), Some(home)).unwrap();
        let s = store.signatures().unwrap();
        assert_eq!(s.signatures.iter().map(|x| (x.name.as_str(), x.html.as_str())).collect::<Vec<_>>(), [("Work", "<p><b>John</b></p>"), ("Home", "<p>John</p>")]);
        assert_eq!((s.defaults[0].new_id, s.defaults[0].reply_id), (Some(work), Some(home)));
        store.delete_signature(work).unwrap();
        let s = store.signatures().unwrap();
        assert_eq!(s.signatures.len(), 1);
        assert_eq!((s.defaults[0].new_id, s.defaults[0].reply_id), (None, Some(home)), "a deleted default goes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_logos() {
        let dir = std::env::temp_dir().join(format!("mail-core-logos-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        assert!(store.set_account_logo(a.id, Some("data:text/html;base64,PGI+")).is_err(), "only pictures");
        assert!(store.set_account_logo(a.id, Some("https://x.com/a.png")).is_err());
        store.set_account_logo(a.id, Some("data:image/png;base64,iVBORw0KGgo=")).unwrap();
        assert_eq!(store.account_logos().unwrap(), vec![(a.id, "data:image/png;base64,iVBORw0KGgo=".to_string())]);
        store.set_account_logo(a.id, None).unwrap();
        assert!(store.account_logos().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn images_always_from_a_sender() {
        let dir = std::env::temp_dir().join(format!("mail-core-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let recs: Vec<HeaderRecord> = (1..=3u32)
            .map(|u| HeaderRecord { from_addr: if u == 3 { "other@y.com".into() } else { "News@Shop.com".into() }, message_id: Some(format!("r{u}@x")), ..rec(u, 0, &[]) })
            .collect();
        store.upsert_headers(acct.id, inbox, &recs, &HashMap::new()).unwrap();
        let ids: Vec<i64> = store.list_messages(inbox, 0, 10).unwrap().messages.iter().map(|m| m.id).collect();
        assert!(ids.iter().all(|&id| !store.allow_remote(id, false, true).unwrap()));
        store.set_remote_sender("news@shop.com", true).unwrap();
        let from_shop = |id: i64| store.message_from_addr(id).unwrap().unwrap() == "News@Shop.com";
        for &id in &ids {
            assert_eq!(store.allow_remote(id, false, true).unwrap(), from_shop(id), "case aside, only that sender");
            // Where the provider confirms senders and didn't confirm this one: the rule doesn't count.
            assert!(!store.allow_remote(id, false, false).unwrap(), "unconfirmed sender");
        }
        assert_eq!(store.remote_senders().unwrap(), ["news@shop.com"]);
        store.set_remote_sender("NEWS@shop.com", false).unwrap();
        assert!(store.remote_senders().unwrap().is_empty());
        // Everyone at a domain: its addresses and its subdomains', not a name that ends the same.
        let more: Vec<HeaderRecord> = [(4u32, "ann@Y.com"), (5, "bo@mail.y.com"), (6, "cy@xy.com")]
            .iter()
            .map(|&(u, from)| HeaderRecord { from_addr: from.into(), message_id: Some(format!("r{u}@x")), ..rec(u, 0, &[]) })
            .collect();
        store.upsert_headers(acct.id, inbox, &more, &HashMap::new()).unwrap();
        store.set_remote_sender("@y.com", true).unwrap();
        for m in store.list_messages(inbox, 0, 10).unwrap().messages {
            let from = store.message_from_addr(m.id).unwrap().unwrap();
            let want = matches!(from.as_str(), "other@y.com" | "ann@Y.com" | "bo@mail.y.com");
            assert_eq!(store.allow_remote(m.id, true, true).unwrap(), want, "{from}");
            // Not vouched for: the domain's rule doesn't count (and no one here is allowed alone).
            assert!(!store.allow_remote(m.id, false, true).unwrap(), "{from}, unverified");
        }
        assert_eq!(store.remote_senders().unwrap(), ["@y.com"]);
        // How much mail comes from each, for Settings' list: the address's, or the domain's.
        let named: Vec<HeaderRecord> = [(7u32, "Ann@y.com", "Ann", 7_000), (8, "bo@mail.y.com", "Bo", 8_000), (9, "cy@xy.com", "Cy", 9_000), (10, "ann@y.com", "Ann Doe", 7_500)]
            .iter()
            .map(|&(u, from, name, date)| HeaderRecord { from_addr: from.into(), from_name: name.into(), date: 2_000_000_000 + date, message_id: Some(format!("r{u}@x")), ..rec(u, u64::from(u), &[]) })
            .collect();
        let count = |rule: &str| store.mail_from(&[rule.to_string()]).unwrap().get(rule).map_or(0, |m| m.messages);
        let before = (count("ann@y.com"), count("@y.com"));
        store.upsert_headers(acct.id, inbox, &named, &HashMap::new()).unwrap();
        let mail = store.mail_from(&["ann@y.com".into(), "@y.com".into(), "nobody@y.com".into()]).unwrap();
        let ann = &mail["ann@y.com"];
        assert_eq!((ann.messages - before.0, ann.name.as_str(), ann.latest), (2, "Ann Doe", 2_000_007_500), "any case, named as in the newest");
        let all = &mail["@y.com"];
        assert_eq!((all.messages - before.1, all.latest), (3, 2_000_008_000), "a subdomain's too, not xy.com's");
        assert!(!mail.contains_key("nobody@y.com"));
        // Taken off and put back: added when it first was.
        store.set_remote_sender("@y.com", false).unwrap();
        store.restore_remote_sender("@Y.com", 1_700_000_000).unwrap();
        assert_eq!(store.remote_senders_added().unwrap(), [("@y.com".to_string(), 1_700_000_000)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sorted_lists_positions_and_groups_agree() {
        let dir = std::env::temp_dir().join(format!("mail-core-sorted-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let names = ["Åsa", "bob", "Alice", "", "BOB", "zed", "\"Alice\""];
        let tos = ["Doe, Jane <j@x>", "", "bob@y", "jane@x, k@x", "Örjan <o@x>"];
        let recs: Vec<HeaderRecord> = (1..=60u32)
            .map(|u| HeaderRecord {
                gm_msgid: None,
                gm_labels: None,
                message_id: Some(format!("s{u}@x")),
                from_name: names[u as usize % names.len()].into(),
                from_addr: format!("p{}@x", u % 4),
                to_addrs: tos[u as usize % tos.len()].into(),
                date: (u / 5) as i64,
                flags: if u % 3 == 0 { 0 } else { flags::SEEN },
                // Sizes across the ranges, with ties (placed by date then).
                size: [300, 30_000, 300_000, 3_000_000, 30_000_000, 30_000][u as usize % 6],
                has_attachments: u % 4 == 0,
                ..rec(u, 0, &[])
            })
            .collect();
        store.upsert_headers(acct.id, inbox, &recs, &HashMap::new()).unwrap();
        let all = ListFilter::default();
        let unread_only = ListFilter { read: Some(false), ..Default::default() };
        let with_files = ListFilter { attachments: true, ..Default::default() };
        // Kept: an unread one without attachments, which the filter would leave out.
        let odd = store.list_messages(inbox, 0, 100).unwrap().messages.into_iter().find(|m| m.unread && !m.has_attachments).unwrap().id;
        let kept = ListFilter { read: Some(true), attachments: true, keep: vec![odd], ..Default::default() };
        for sort in [ListSort::Received, ListSort::From, ListSort::To, ListSort::Size] {
            for filter in [&all, &unread_only, &with_files, &kept] {
                let list = store.list_messages_by(inbox, sort, filter, 0, 100).unwrap().messages;
                let want = |m: &MessageSummary| {
                    filter.keep.contains(&m.id)
                        || (filter.read.is_none_or(|r| r == !m.unread) && (!filter.attachments || m.has_attachments))
                };
                let full = store.list_messages_by(inbox, sort, &all, 0, 100).unwrap().messages;
                assert_eq!(full.len(), 60);
                // The filter keeps the order and takes out what it doesn't want.
                assert_eq!(
                    list.iter().map(|m| m.id).collect::<Vec<_>>(),
                    full.iter().filter(|m| want(m)).map(|m| m.id).collect::<Vec<_>>(),
                    "{sort:?} {filter:?}"
                );
                if filter == &kept {
                    assert!(list.iter().any(|m| m.id == odd), "the kept one shows though unread");
                }
                // Pages line up with the whole, and the total with the rows.
                let page = store.list_messages_by(inbox, sort, filter, 0, 10).unwrap();
                assert_eq!(page.total as usize, list.len(), "{sort:?} {filter:?}");
                let paged: Vec<i64> = (0..6).flat_map(|p| store.list_messages_by(inbox, sort, filter, p * 10, 10).unwrap().messages).map(|m| m.id).collect();
                assert_eq!(paged, list.iter().map(|m| m.id).collect::<Vec<_>>(), "{sort:?} {filter:?}");
                for (i, m) in list.iter().enumerate() {
                    assert_eq!(store.index_of_by(inbox, m.id, false, sort, filter).unwrap(), Some(i as u32), "{sort:?} {filter:?}");
                }
                if let Some(out) = full.iter().find(|m| !want(m)) {
                    assert_eq!(store.index_of_by(inbox, out.id, false, sort, filter).unwrap(), None, "filtered out");
                }
                // The groups cover the list.
                let groups = store.list_groups(inbox, false, sort, filter, &[10, 5]).unwrap();
                assert_eq!(groups.iter().map(|g| g.count).sum::<u32>() as usize, list.len(), "{sort:?} {filter:?}");
                // N walks the unread ones in list order, wrapping; P the other way.
                let unread: Vec<i64> = list.iter().filter(|m| m.unread).map(|m| m.id).collect();
                if filter.read == Some(true) {
                    // Showing read mail only: N has nothing to go to (the kept one is open).
                    assert_eq!(store.next_unread_by(inbox, None, false, false, sort, filter).unwrap(), None);
                    continue;
                }
                let mut at = None;
                for want in unread.iter().chain(unread.first()) {
                    let (id, idx) = store.next_unread_by(inbox, at, false, false, sort, filter).unwrap().unwrap();
                    assert_eq!((id, list[idx as usize].id), (*want, *want), "{sort:?} {filter:?}");
                    at = Some(id);
                }
                let (back, _) = store.next_unread_by(inbox, Some(unread[0]), false, true, sort, filter).unwrap().unwrap();
                assert_eq!(back, *unread.last().unwrap(), "{sort:?} back wraps to the bottom");
            }
        }
        // Every row's id, in order, for ranges and Select All.
        for (sort, filter) in [(ListSort::Received, &all), (ListSort::Size, &unread_only), (ListSort::From, &with_files)] {
            let ids: Vec<i64> = store.list_messages_by(inbox, sort, filter, 0, 100).unwrap().messages.iter().map(|m| m.id).collect();
            assert_eq!(store.list_item_ids(inbox, false, sort, filter, 0, 1000).unwrap(), ids);
            assert_eq!(store.list_item_ids(inbox, false, sort, filter, 2, 3).unwrap(), ids[2..5.min(ids.len())]);
        }
        let threads: Vec<i64> = store.list_threads(inbox, ThreadScope::default(), 0, 100).unwrap().threads.iter().map(|t| t.id).collect();
        assert_eq!(store.list_item_ids(inbox, true, ListSort::Received, &all, 0, 1000).unwrap(), threads);
        let picked = store.selection_messages(inbox, &threads[..2], true).unwrap();
        assert!(picked.len() >= 2, "a conversation's messages here");
        assert_eq!(store.selection_messages(inbox, &[threads[0]], false).unwrap().len(), 1, "a message id is just that one");
        // The senders' folders, most first: all 60 are here, from p0..p3 (15 each).
        let one = store.list_messages(inbox, 0, 1).unwrap().messages[0].id;
        assert_eq!(store.sender_folder_counts(&[one]).unwrap(), vec![(inbox, 15)]);
        // By size: largest first, in ranges.
        let by_size = store.list_messages_by(inbox, ListSort::Size, &all, 0, 100).unwrap().messages;
        assert!(by_size.windows(2).all(|w| w[0].size >= w[1].size));
        let ranges = store.list_groups(inbox, false, ListSort::Size, &all, &[]).unwrap();
        assert_eq!(ranges[0].label.as_deref(), Some("Huge (over 10 MB)"));
        let mut i = 0;
        for g in &ranges {
            for m in &by_size[i..i + g.count as usize] {
                assert_eq!(crate::sort::SIZE_RANGES[crate::sort::size_range(m.size)].1, g.label.as_deref().unwrap());
            }
            i += g.count as usize;
        }
        // Conversations: the filter's ones, placed where index_of says.
        for filter in [&all, &unread_only, &with_files] {
            let threads = store.list_threads_filtered(inbox, ThreadScope::default(), filter, 0, 100).unwrap();
            assert_eq!(threads.total as usize, threads.threads.len());
            for (i, t) in threads.threads.iter().enumerate() {
                assert_eq!(store.index_of_by(inbox, t.id, true, ListSort::Received, filter).unwrap(), Some(i as u32), "{filter:?}");
            }
            let g = store.list_groups(inbox, true, ListSort::Received, filter, &[5]).unwrap();
            assert_eq!(g.iter().map(|g| g.count).sum::<u32>(), threads.total);
        }
        // By sender: one group per sender as shown, case and quotes aside, nobody last; the
        // groups cover the list in order.
        let by_from = store.list_messages_by(inbox, ListSort::From, &all, 0, 100).unwrap().messages;
        let groups = store.list_groups(inbox, false, ListSort::From, &all, &[]).unwrap();
        let keys: Vec<String> = groups.iter().map(|g| crate::sort::key(g.label.as_deref().unwrap())).collect();
        assert!(keys.windows(2).all(|w| w[0] < w[1]), "one group per key, in order: {keys:?}");
        assert!(keys.contains(&"alice".to_string()) && !keys.contains(&"\"alice\"".to_string()), "quotes aside");
        assert!(keys.contains(&"bob".to_string()) && keys.iter().filter(|k| *k == "bob").count() == 1, "case aside");
        let mut i = 0;
        for g in &groups {
            let want = crate::sort::key(g.label.as_deref().unwrap());
            for m in &by_from[i..i + g.count as usize] {
                assert_eq!(crate::sort::sender_key(&m.from_name, &m.from_addr), want);
            }
            i += g.count as usize;
        }
        assert_eq!(i, 60);
        let to_groups = store.list_groups(inbox, false, ListSort::To, &all, &[]).unwrap();
        assert_eq!(to_groups.iter().map(|g| g.count).sum::<u32>(), 60);
        assert_eq!(to_groups.last().unwrap().label.as_deref(), Some(""), "no recipients last");
        // By date: periods split at the bounds, newest first.
        let by_date = store.list_groups(inbox, false, ListSort::Received, &all, &[10, 5]).unwrap();
        let count = |f: &dyn Fn(i64) -> bool| recs.iter().filter(|r| f(r.date)).count() as u32;
        assert_eq!(by_date.iter().map(|g| g.count).collect::<Vec<_>>(), [count(&|d| d >= 10), count(&|d| (5..10).contains(&d)), count(&|d| d < 5)]);
        let threads = store.list_groups(inbox, true, ListSort::From, &all, &[5]).unwrap();
        assert_eq!(threads.iter().map(|g| g.count).sum::<u32>(), store.list_threads(inbox, ThreadScope::default(), 0, 100).unwrap().total);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn folder_deleted_elsewhere_drops_its_messages() {
        let dir = std::env::temp_dir().join(format!("mail-core-folderdel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        let all = [lf("INBOX", Some(FolderRole::Inbox)), lf("Old", None), lf("Keep", None)];
        store.sync_folder_list(acct.id, &all).unwrap();
        let id = |n: &str| store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == n).unwrap().id;
        let none = HashMap::new();
        let msg = |uid: u32, mid: &str| HeaderRecord { gm_msgid: None, gm_labels: None, message_id: Some(mid.into()), ..rec(uid, 0, &[]) };
        // 30 messages only in Old (bodies downloaded), one also in Keep.
        let recs: Vec<HeaderRecord> = (1..=30).map(|u| msg(u, &format!("o{u}@x"))).collect();
        store.upsert_headers(acct.id, id("Old"), &recs, &none).unwrap();
        store.upsert_headers(acct.id, id("Keep"), &[msg(7, "o7@x")], &none).unwrap();
        for m in store.list_messages(id("Old"), 0, 100).unwrap().messages {
            store.store_body(m.id, b"Subject: x\r\n\r\nbody", Some("body"), false, None).unwrap();
        }
        assert_eq!(store.count_missing_bodies(acct.id).unwrap(), (30, 30));

        // A glitchy empty listing removes nothing.
        store.sync_folder_list(acct.id, &[]).unwrap();
        assert_eq!(store.count_missing_bodies(acct.id).unwrap(), (30, 30));

        // Another client deletes "Old".
        store.sync_folder_list(acct.id, &[all[0].clone(), all[2].clone()]).unwrap();
        assert!(store.folders(acct.id).unwrap().iter().all(|f| f.raw_name != "Old"));
        // Only the message that's also in Keep survives, body intact; the rest are gone,
        // from counts and search alike.
        assert_eq!(store.count_missing_bodies(acct.id).unwrap(), (1, 1));
        assert_eq!(store.search(acct.id, None, "m1", &[], 0, 50).unwrap().total, 0);
        let kept = store.list_messages(id("Keep"), 0, 10).unwrap().messages;
        assert!(kept.len() == 1 && store.body(kept[0].id).unwrap().is_some());

        // Renamed rather than deleted: the same messages reappear under "Older" and pick up
        // their stashed bodies instead of downloading again.
        store.sync_folder_list(acct.id, &[all[0].clone(), all[2].clone(), lf("Older", None)]).unwrap();
        store.upsert_headers(acct.id, id("Older"), &recs, &none).unwrap();
        let older = store.list_messages(id("Older"), 0, 100).unwrap().messages;
        assert_eq!(older.len(), 30);
        assert!(older.iter().all(|m| m.has_body), "bodies restored from the stash");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_by_state_as_view_options_show_does() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-state-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, subject: &str, flags: i64, has_attachments: bool| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            subject: subject.into(),
            flags,
            has_attachments,
            ..rec(uid, 0, &[])
        };
        // Read and starred; unread with a file; read.
        store
            .upsert_headers(acct.id, inbox, &[mk(1, "Invoice March", 3, false), mk(2, "Invoice April", 0, true), mk(3, "Lunch", 1, false)], &HashMap::new())
            .unwrap();
        let hits = |q: &str, keep: Vec<i64>| -> Vec<String> {
            let filter = ListFilter { keep, ..Default::default() };
            let page = store.search_with(acct.id, None, q, &[], &filter, ListSort::Received, 0, 50).unwrap();
            page.messages.into_iter().map(|m| m.subject).collect()
        };
        assert_eq!(hits("is:starred", vec![]), ["Invoice March"], "a state alone is a search");
        assert_eq!(hits("invoice is:unread", vec![]), ["Invoice April"]);
        assert_eq!(hits("-is:read", vec![]), ["Invoice April"]);
        assert_eq!(hits("has:attachment", vec![]), ["Invoice April"]);
        assert_eq!(hits("is:read -is:starred", vec![]), ["Lunch"]);
        assert!(hits("is:starred is:unread", vec![]).is_empty());
        // One opened from the results stays in them, as with the Show filter (read now, say).
        let april = store.search(acct.id, None, "april", &[], 0, 5).unwrap().messages[0].id;
        assert_eq!(hits("is:read", vec![april]), ["Lunch", "Invoice April", "Invoice March"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_with_or_not_and_brackets() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-or-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let mk = |uid: u32, subject: &str, from: &str, keywords: &[&str], flags: i64| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            subject: subject.into(),
            from_addr: from.into(),
            keywords: keywords.iter().map(|k| k.to_string()).collect(),
            flags,
            ..rec(uid, 0, &[])
        };
        let inbox = store.folders(acct.id).unwrap()[0].id;
        store
            .upsert_headers(
                acct.id,
                inbox,
                &[
                    mk(1, "Invoice for March", "jane@example.com", &[], 1),
                    mk(2, "Your receipt", "shop@example.net", &["$label2"], 1),
                    mk(3, "Order shipped", "john@example.com", &[], 0),
                    mk(4, "Weekly newsletter", "news@example.org", &[], 2 | 1),
                ],
                &HashMap::new(),
            )
            .unwrap();
        let hits = |q: &str| -> Vec<String> {
            let mut s: Vec<String> = store.search(acct.id, None, q, &[], 0, 50).unwrap().messages.into_iter().map(|m| m.subject).collect();
            s.sort();
            s
        };
        assert_eq!(hits("invoice OR receipt"), ["Invoice for March", "Your receipt"]);
        // Thousands of brackets (a query from an AI app reading a stranger's mail): searched, not a crash.
        assert_eq!(hits(&format!("{}invoice OR receipt{}", "(".repeat(5000), ")".repeat(5000))), ["Invoice for March", "Your receipt"]);
        // In lowercase "or" is a word ("order"), as before.
        assert_eq!(hits("invoice or receipt"), Vec::<String>::new());
        assert_eq!(hits("or"), ["Order shipped", "Weekly newsletter"], "order, example.org");
        assert_eq!(hits("from:jane OR from:john"), ["Invoice for March", "Order shipped"]);
        // (Work is a tag from the start: $label2.)
        assert_eq!(hits("tag:work OR is:starred"), ["Weekly newsletter", "Your receipt"]);
        assert_eq!(hits("tag:work OR is:unread"), ["Order shipped", "Your receipt"]);
        // AND binds tighter; brackets group; a group can be excluded.
        assert_eq!(hits("invoice march OR shipped"), ["Invoice for March", "Order shipped"]);
        assert_eq!(hits("(invoice OR receipt OR shipped) -(from:jane OR tag:work)"), ["Order shipped"]);
        assert_eq!(hits("(invoice OR receipt) NOT march"), ["Your receipt"]);
        assert_eq!(hits("(from:jane OR from:john"), ["Invoice for March", "Order shipped"], "a missing bracket closes at the end");
        // A branch of only exclusions finds nothing rather than reading every message.
        assert!(hits("invoice OR -newsletter").is_empty());
        assert_eq!(store.search(acct.id, None, "receipt OR invoice", &[], 0, 50).unwrap().total, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quick_search() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, subject: &str, from: (&str, &str), to: &str| HeaderRecord {
            gm_msgid: None,
            gm_labels: None,
            subject: subject.into(),
            from_name: from.0.into(),
            from_addr: from.1.into(),
            to_addrs: to.into(),
            ..rec(uid, 0, &[])
        };
        store
            .upsert_headers(acct.id, inbox, &[
                mk(1, "Invoice #42 for October", ("Åda Lovelace", "ada@example.com"), "Bob <bob@corp.com>"),
                mk(2, "Weekly report", ("Bob", "bob@corp.com"), "Ada <ada@example.com>"),
                mk(3, "Draft: weekly report", ("Bob", "bob@corp.com"), "team@corp.com"),
            ], &HashMap::new())
            .unwrap();
        let hits = |q: &str| -> Vec<String> {
            store.search(acct.id, None, q, &[], 0, 50).unwrap().messages.into_iter().map(|m| m.subject).collect()
        };
        assert_eq!(hits("inv"), vec!["Invoice #42 for October"]);
        assert_eq!(hits("ada"), vec!["Weekly report", "Invoice #42 for October"]);
        assert_eq!(hits("from:ada"), vec!["Invoice #42 for October"]); // diacritics folded: Åda
        assert_eq!(hits("to:ada@exa"), vec!["Weekly report"]);
        assert_eq!(hits("\"weekly report\" -draft"), vec!["Weekly report"]);
        assert_eq!(hits("subject:report from:bob"), vec!["Draft: weekly report", "Weekly report"]);
        assert!(hits("nothing-matches-this").is_empty());
        assert_eq!(store.search(acct.id, Some(inbox), "report", &[], 0, 1).unwrap().total, 2);
        // "bob" is a sender of two messages and a recipient of one.
        let only = |fields: &[&str]| store.search(acct.id, None, "bob", fields, 0, 50).unwrap().total;
        assert_eq!((only(&["sender"]), only(&["recipients"]), only(&["subject"])), (2, 1, 0));
        // Where a message is among the results, without loading them: as the page shows it.
        let page = store.search(acct.id, None, "ada", &[], 0, 50).unwrap().messages;
        for (i, m) in page.iter().enumerate() {
            assert_eq!(store.search_index_of(acct.id, None, "ada", &[], m.id).unwrap(), Some(i as u32));
        }
        let draft = store.search(acct.id, None, "draft", &[], 0, 50).unwrap().messages[0].id;
        assert_eq!(store.search_index_of(acct.id, None, "ada", &[], draft).unwrap(), None, "not one of them");
        assert_eq!(store.search_index_of(acct.id, None, "", &[], draft).unwrap(), None);
        // Every account: another account's mail too, each in its own folder, newest first.
        let other = store.insert_account("y@example.org", "y", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(other.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let other_inbox = store.folders(other.id).unwrap()[0].id;
        store.upsert_headers(other.id, other_inbox, &[mk(1, "Monthly report", ("Cy", "cy@example.org"), "y@example.org")], &HashMap::new()).unwrap();
        assert_eq!(store.search(acct.id, None, "report", &[], 0, 50).unwrap().total, 2, "one account: its own");
        let all = store.search(None, None, "report", &[], 0, 50).unwrap();
        assert_eq!(all.total, 3);
        let places: std::collections::BTreeSet<_> = all.messages.iter().map(|m| m.folder_id).collect();
        assert_eq!(places, [inbox, other_inbox].into(), "each in its own account's folder");
        let monthly = all.messages.iter().find(|m| m.subject == "Monthly report").unwrap();
        let at = all.messages.iter().position(|m| m.id == monthly.id).unwrap() as u32;
        assert_eq!(store.search_index_of(None, None, "report", &[], monthly.id).unwrap(), Some(at));
        assert_eq!(store.search_index_of(acct.id, None, "report", &[], monthly.id).unwrap(), None, "not in this account");
        // Only with attachments: the weekly report has one.
        let weekly = store.search(acct.id, None, "\"weekly report\" -draft", &[], 0, 50).unwrap().messages[0].id;
        store.db().execute("UPDATE messages SET has_attachments = 1 WHERE id = ?1", [weekly]).unwrap();
        let shown = |f: &ListFilter| {
            let page = store.search_with(None, None, "report", &[], f, ListSort::Received, 0, 50).unwrap();
            assert_eq!(page.total as usize, page.messages.len());
            page.messages.iter().map(|m| m.id).collect::<Vec<_>>()
        };
        let attachments = ListFilter { attachments: true, ..Default::default() };
        assert_eq!(shown(&attachments), vec![weekly]);
        assert_eq!(store.search_index_of_with(None, None, "report", &[], &attachments, ListSort::Received, weekly).unwrap(), Some(0));
        assert_eq!(store.search_index_of_with(None, None, "report", &[], &attachments, ListSort::Received, monthly.id).unwrap(), None, "no attachments");
        // Unread only and starred only: the monthly report is unread, the weekly one starred.
        store.db().execute("UPDATE messages SET flags = 1", []).unwrap();
        store.db().execute("UPDATE messages SET flags = 0 WHERE id = ?1", [monthly.id]).unwrap();
        store.db().execute("UPDATE messages SET flags = 3 WHERE id = ?1", [weekly]).unwrap();
        assert_eq!(shown(&ListFilter { read: Some(false), ..Default::default() }), vec![monthly.id]);
        assert_eq!(shown(&ListFilter { flagged: true, ..Default::default() }), vec![weekly]);
        // One opened from the results is kept, whatever the filter says.
        let kept = ListFilter { flagged: true, keep: vec![monthly.id], ..Default::default() };
        assert_eq!(shown(&kept).len(), 2);
        assert!(store.search_index_of_with(None, None, "report", &[], &kept, ListSort::Received, monthly.id).unwrap().is_some());
        // Sorted by sender (Ada, Bob, Cy) and largest first, each one's place as the page has it.
        let all = ListFilter::default();
        for sort in [ListSort::From, ListSort::Size] {
            store.db().execute("UPDATE messages SET size = id * 1000", []).unwrap();
            let page = store.search_with(None, None, "report", &[], &all, sort, 0, 50).unwrap().messages;
            if sort == ListSort::Size {
                assert!(page.windows(2).all(|w| w[0].size >= w[1].size), "largest first");
            } else {
                let senders: Vec<_> = page.iter().map(|m| m.from_name.to_lowercase()).collect();
                assert!(senders.windows(2).all(|w| w[0] <= w[1]), "by sender: {senders:?}");
            }
            for (i, m) in page.iter().enumerate() {
                assert_eq!(store.search_index_of_with(None, None, "report", &[], &all, sort, m.id).unwrap(), Some(i as u32));
            }
        }
        // Grouped as the pages run: each group's rows together, in the groups' order.
        for sort in [ListSort::Received, ListSort::From, ListSort::To, ListSort::Size] {
            let page = store.search_with(None, None, "report", &[], &all, sort, 0, 50).unwrap().messages;
            // (By date: one period boundary between the newest result and the rest.)
            let bounds = [page.iter().map(|m| m.date).max().unwrap()];
            let groups = store.search_groups(None, None, "report", &[], &all, sort, &bounds).unwrap();
            assert_eq!(groups.iter().map(|g| g.count as usize).sum::<usize>(), page.len(), "{sort:?}: every result in a group");
            if sort == ListSort::From {
                // One per sender, labelled with it, in the pages' order.
                let mut at = 0;
                for g in &groups {
                    let label = g.label.clone().unwrap();
                    for m in &page[at..at + g.count as usize] {
                        assert_eq!(crate::sort::sender_shown(&m.from_name, &m.from_addr), label, "{label}'s rows together");
                    }
                    at += g.count as usize;
                }
                assert!(groups.len() >= 2, "several senders: {groups:?}");
            }
            if sort == ListSort::Received {
                assert_eq!(groups.len(), 2);
                assert!(groups[0].count >= 1, "the newest in the first period");
            }
        }
        assert!(store.search_groups(None, None, "nothing-matches-this", &[], &all, ListSort::From, &[]).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_in_the_text() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-text-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, subject: &str| HeaderRecord { gm_msgid: None, gm_labels: None, subject: subject.into(), from_addr: "bob@corp.com".into(), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[mk(1, "Lunch"), mk(2, "Newsletter"), mk(3, "Refund policy"), mk(4, "Files")], &HashMap::new()).unwrap();
        let id = |subject: &str| -> i64 { store.db().query_row("SELECT id FROM messages WHERE subject=?1", [subject], |r| r.get(0)).unwrap() };
        let hits = |q: &str| -> Vec<String> {
            store.search(acct.id, None, q, &[], 0, 50).unwrap().messages.into_iter().map(|m| m.subject).collect::<std::collections::BTreeSet<_>>().into_iter().collect()
        };
        store.store_body(id("Lunch"), b"Subject: Lunch\r\nContent-Type: text/plain\r\n\r\nShall we ask about the refund over lunch?\r\n", None, false, None).unwrap();
        store
            .store_body(
                id("Newsletter"),
                b"Subject: Newsletter\r\nContent-Type: text/html\r\n\r\n<html><body><p>Meet the <b>kangaroo</b> of the month</p></body></html>\r\n",
                None,
                false,
                None,
            )
            .unwrap();
        store
            .store_body(
                id("Files"),
                b"Subject: Files\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nAttached.\r\n--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"quarterly-figures.pdf\"\r\n\r\n%PDF\r\n--b--\r\n",
                None,
                true,
                None,
            )
            .unwrap();
        // Not searchable until indexed.
        assert!(hits("kangaroo").is_empty());
        assert_eq!(store.bodies_to_index().unwrap(), 3);
        assert_eq!(store.index_bodies(2).unwrap(), 2);
        assert_eq!(store.index_bodies(100).unwrap(), 1);
        assert_eq!(store.index_bodies(100).unwrap(), 0);

        assert_eq!(hits("kangaroo"), ["Newsletter"], "HTML as text");
        assert_eq!(hits("refund"), ["Lunch", "Refund policy"], "in the text, or in the subject");
        assert_eq!(hits("body:refund"), ["Lunch"]);
        assert_eq!(hits("subject:refund"), ["Refund policy"]);
        assert_eq!(hits("refund -lunch"), ["Refund policy"], "a word in the subject excludes");
        assert_eq!(hits("refund -shall"), ["Refund policy"], "a word in the text excludes");
        assert_eq!(hits("quarterly"), ["Files"], "attachments by name");
        assert_eq!(hits("bob refund"), ["Lunch", "Refund policy"], "terms from either place");
        let only = |fields: &[&str]| store.search(acct.id, None, "refund", fields, 0, 50).unwrap().total;
        assert_eq!((only(&["subject"]), only(&["body"]), only(&["subject", "body"])), (1, 1, 2));

        // A header change (a draft retitled) keeps the text searchable.
        store.db().execute("UPDATE messages SET subject='Lunch!' WHERE subject='Lunch'", []).unwrap();
        assert_eq!(hits("body:refund"), ["Lunch!"]);
        // A new body: the old text goes with the next round.
        store.store_body(id("Lunch!"), b"Subject: Lunch\r\nContent-Type: text/plain\r\n\r\nPizza it is.\r\n", None, false, None).unwrap();
        assert_eq!(store.index_bodies(100).unwrap(), 1);
        assert!(hits("body:refund").is_empty());
        assert_eq!(hits("pizza"), ["Lunch!"]);
        // A message gone: its text too.
        store.db().execute("DELETE FROM messages WHERE subject='Newsletter'", []).unwrap();
        let left: i64 = store.db().query_row("SELECT count(*) FROM body_fts WHERE body_fts MATCH 'kangaroo'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_in_the_headers() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-headers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, subject: &str| HeaderRecord { gm_msgid: None, gm_labels: None, subject: subject.into(), from_addr: "jane.doe@example.com".into(), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[mk(1, "Lunch"), mk(2, "Notes"), mk(3, "Not here")], &HashMap::new()).unwrap();
        let id = |subject: &str| -> i64 { store.db().query_row("SELECT id FROM messages WHERE subject=?1", [subject], |r| r.get(0)).unwrap() };
        let hits = |q: &str, fields: &[&str]| -> Vec<String> {
            store.search(acct.id, None, q, fields, 0, 50).unwrap().messages.into_iter().map(|m| m.subject).collect::<std::collections::BTreeSet<_>>().into_iter().collect()
        };
        // An invitation: a calendar's header, folded over two lines. The text mentions it too
        // (after the blank line), which isn't a header.
        store
            .store_body(
                id("Lunch"),
                b"Received: from relay.example.net\r\n\tby mx.example.com\r\nDKIM-Signature: v=1; d=example.com;\r\n\tb=Zq7XbAse64Sig\r\nSubject: Lunch\r\nX-Calendar-Event: eventCreated;\r\n\tcalendar=work\r\nX-MS-Exchange-Organization-SCL: 1\r\nAuthentication-Results: mx.example.com; spf=pass\r\nContent-Type: text/plain\r\n\r\nSee you there.\r\n",
                None,
                false,
                None,
            )
            .unwrap();
        store.store_body(id("Notes"), b"Subject: Notes\nX-Mailer: Acme Mail\n\nNo eventCreated header here, only in the text.\n", None, false, None).unwrap();
        // Not indexed yet: nothing.
        assert!(hits("eventCreated", &["headers"]).is_empty());
        assert_eq!(store.index_headers(1).unwrap(), 1);
        assert_eq!(store.index_headers(100).unwrap(), 1);
        assert_eq!(store.index_headers(100).unwrap(), 0, "each once");
        assert_eq!(hits("eventCreated", &["headers"]), ["Lunch"]);
        assert_eq!(hits("header:eventcreated", &[]), ["Lunch"], "with header:, whatever is ticked");
        assert_eq!(hits("header:calendar=work", &[]), ["Lunch"], "a folded line's rest");
        assert_eq!(hits("header:X-Mailer:Acme", &[]), ["Notes"], "a header's name and value");
        assert_eq!(hits("header:see", &[]), Vec::<String>::new(), "not the text");
        assert_eq!(hits("header:eventcrea", &[]), ["Lunch"], "a word's start, without prefix indexes");
        // Signatures, the servers' trail, their checks and Exchange's reports aren't indexed.
        for q in ["header:Zq7XbAse64Sig", "header:relay", "header:spf", "header:X-MS-Exchange-Organization-SCL"] {
            assert!(hits(q, &[]).is_empty(), "{q}");
        }
        // Plain words: not in the headers unless asked for.
        while store.index_bodies(100).unwrap() > 0 {}
        assert_eq!(hits("eventCreated", &[]), ["Notes"], "the text, not the headers");
        assert_eq!(hits("eventCreated", &["body", "headers"]), ["Lunch", "Notes"]);
        // A new body: its headers are read again.
        store.store_body(id("Lunch"), b"Subject: Lunch\r\n\r\nCanceled.\r\n", None, false, None).unwrap();
        assert_eq!(store.index_headers(100).unwrap(), 1);
        assert!(hits("header:eventCreated", &[]).is_empty());
        // A message gone: its headers too.
        store.db().execute("DELETE FROM messages WHERE subject='Notes'", []).unwrap();
        let left: i64 = store.db().query_row("SELECT count(*) FROM head_fts WHERE head_fts MATCH 'acme'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_in_attachments() {
        let dir = std::env::temp_dir().join(format!("mail-core-search-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        store
            .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
            .unwrap();
        let inbox = store.folders(acct.id).unwrap()[0].id;
        let mk = |uid: u32, subject: &str| HeaderRecord { gm_msgid: None, gm_labels: None, subject: subject.into(), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[mk(1, "Whole"), mk(2, "Partial")], &HashMap::new()).unwrap();
        store.set_attachment_search(true).unwrap();
        let id = |subject: &str| -> i64 { store.db().query_row("SELECT id FROM messages WHERE subject=?1", [subject], |r| r.get(0)).unwrap() };
        let hits = |q: &str| -> Vec<String> { store.search(acct.id, None, q, &[], 0, 50).unwrap().messages.into_iter().map(|m| m.subject).collect() };
        let b64 = |d: &[u8]| base64::Engine::encode(&base64::engine::general_purpose::STANDARD, d);
        // Stored with its PDF.
        let whole = format!(
            "Subject: Whole\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nHi\r\n--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"a.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n--b--\r\n",
            b64(&crate::mime::tests::tiny_pdf("wombat lease"))
        );
        store.store_body(id("Whole"), whole.as_bytes(), None, true, None).unwrap();
        // Stored without its PDF, which is downloaded later.
        let omitted = r#"[{"name":"later.pdf","mime":"application/pdf","size":900}]"#;
        store.store_body(id("Partial"), b"Subject: Partial\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n", None, true, Some(omitted)).unwrap();
        while store.index_bodies(100).unwrap() > 0 {}
        assert_eq!(hits("wombat"), ["Whole"], "the text of a stored PDF");
        assert!(hits("echidna").is_empty());
        store.cache_attachment(id("Partial"), 0, &crate::mime::tests::tiny_pdf("echidna census")).unwrap();
        assert_eq!(store.bodies_to_index().unwrap(), 1, "indexed again once downloaded");
        while store.index_bodies(100).unwrap() > 0 {}
        assert_eq!(hits("echidna census"), ["Partial"]);
        assert_eq!(hits("attachment:echidna"), ["Partial"]);
        assert!(hits("body:echidna").is_empty(), "the message's text is apart");
        let only = |q: &str, fields: &[&str]| store.search(acct.id, None, q, fields, 0, 50).unwrap().total;
        assert_eq!((only("echidna", &["attachments"]), only("echidna", &["body"]), only("echidna", &["subject", "attachments"])), (1, 0, 1));
        assert_eq!(only("later", &["attachments"]), 1, "by name");

        // Once, after the upgrade: messages with attachments, indexed before, are done again.
        store.db().execute("DELETE FROM settings WHERE key='attachment_fts_indexed'", []).unwrap();
        assert_eq!(store.index_attachment_text_once().unwrap(), 2);
        assert_eq!(store.index_attachment_text_once().unwrap(), 0, "only once");
        while store.index_bodies(100).unwrap() > 0 {}
        assert_eq!(hits("wombat"), ["Whole"]);

        // Turned off: their text goes from the index, their names stay; on again, it's back.
        store.set_attachment_search(false).unwrap();
        while store.index_bodies(100).unwrap() > 0 {}
        assert!(hits("wombat").is_empty() && hits("echidna").is_empty(), "no text in attachments");
        assert_eq!(hits("attachment:later"), ["Partial"], "names still");
        store.set_attachment_search(true).unwrap();
        while store.index_bodies(100).unwrap() > 0 {}
        assert_eq!((hits("wombat"), hits("echidna")), (vec!["Whole".to_string()], vec!["Partial".to_string()]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Indexing every body of a real database copy, and searching it after:
    /// MAIL_DB_DIR=/path cargo test --release -p mail-core real_db_body_index -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_db_body_index() {
        let dir = std::path::PathBuf::from(std::env::var("MAIL_DB_DIR").unwrap());
        let store = Store::open(&dir).unwrap();
        let size = || std::fs::metadata(dir.join("mail.db")).unwrap().len() / 1_000_000;
        let (todo, before) = (store.bodies_to_index().unwrap(), size());
        let t = std::time::Instant::now();
        let mut done = 0;
        loop {
            let n = store.index_bodies(100).unwrap();
            if n == 0 {
                break;
            }
            done += n;
        }
        let _ = store.db().execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        println!("{done} of {todo} bodies in {:?}; mail.db {before} MB -> {} MB", t.elapsed(), size());
        for a in store.accounts().unwrap() {
            for q in ["a", "re", "invoice", "meeting", "body:password", "\"pull request\"", "from:google security"] {
                let t = std::time::Instant::now();
                let r = store.search(a.id, None, q, &[], 0, 200).unwrap();
                println!("{:<28} search {:<24} {:>7} hits  {:>6.1?}", a.email.split('@').nth(1).unwrap_or(""), q, r.total, t.elapsed());
            }
        }
    }

    /// Timing against a real database copy: MAIL_DB_DIR=/path cargo test -p mail-core real_db -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_db_thread_timing() {
        let dir = std::path::PathBuf::from(std::env::var("MAIL_DB_DIR").unwrap());
        let t = std::time::Instant::now();
        let store = Store::open(&dir).unwrap();
        println!("open (incl. thread backfill): {:?}", t.elapsed());
        for a in store.accounts().unwrap() {
            for f in store.folders(a.id).unwrap().iter().filter(|f| f.synced_count > 0) {
                let t = std::time::Instant::now();
                let p = store.list_threads(f.id, ThreadScope::default(), 0, 200).unwrap();
                let first = t.elapsed();
                let t = std::time::Instant::now();
                let _ = store.list_threads(f.id, ThreadScope::default(), 2000.min(p.total.saturating_sub(1)), 200).unwrap();
                println!("{:<40} {:>7} msgs {:>7} threads  page0 {:>6.1?}  deep {:>6.1?}", f.raw_name, f.synced_count, p.total, first, t.elapsed());
            }
            for q in ["a", "re", "invoice", "from:hall", "to:richard subject:re", "\"pull request\""] {
                let t = std::time::Instant::now();
                let r = store.search(a.id, None, q, &[], 0, 200).unwrap();
                println!("search {:<28} {:>7} hits  {:>6.1?}", q, r.total, t.elapsed());
            }
        }
    }

    #[test]
    fn schema_versions() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-versions-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let version = |dir: &Path| -> i64 {
            Connection::open(dir.join("mail.db")).unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap()
        };
        let set_version = |dir: &Path, v: i64| Connection::open(dir.join("mail.db")).unwrap().execute_batch(&format!("PRAGMA user_version={v};")).unwrap();
        // New: the whole schema, current version.
        let store = Store::open(&dir).unwrap();
        store.insert_account("x@example.com", "x", Provider::Imap, "h", 993).unwrap();
        drop(store);
        assert_eq!(version(&dir), SCHEMA_VERSION);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700, "the user's alone");
        }
        // At the base (or later): kept, and brought up to date by the steps since.
        {
            let db = Connection::open(dir.join("mail.db")).unwrap();
            db.execute_batch(&format!(
                "ALTER TABLE accounts DROP COLUMN keep_attachments; ALTER TABLE accounts DROP COLUMN auth;
                 ALTER TABLE accounts DROP COLUMN keywords; ALTER TABLE accounts DROP COLUMN position;
                 ALTER TABLE accounts DROP COLUMN mark_letter; ALTER TABLE accounts DROP COLUMN mark_color;
                 ALTER TABLE accounts DROP COLUMN graph; ALTER TABLE accounts DROP COLUMN nickname;
                 ALTER TABLE accounts DROP COLUMN shared_of;
                 ALTER TABLE accounts DROP COLUMN notify_mail; ALTER TABLE accounts DROP COLUMN notify_details;
                 ALTER TABLE accounts DROP COLUMN notify_sound;
                 ALTER TABLE messages DROP COLUMN attachments_stored;
                 DROP INDEX messages_unindexed; ALTER TABLE messages DROP COLUMN body_indexed;
                 DROP INDEX messages_head_unindexed; ALTER TABLE messages DROP COLUMN head_indexed;
                 ALTER TABLE messages DROP COLUMN from_vouched;
                 DROP INDEX entries_remote; DROP INDEX entries_waiting; ALTER TABLE entries DROP COLUMN remote_id;
                 CREATE INDEX entries_waiting ON entries(folder_id) WHERE uid IS NULL;
                 DROP TABLE identities;
                 CREATE TABLE identities (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, email TEXT NOT NULL,
                   name TEXT NOT NULL, new_sig INTEGER, reply_sig INTEGER, is_default INTEGER NOT NULL DEFAULT 0);
                 DROP TABLE signature_defaults; DROP TABLE signatures;
                 DROP TABLE remote_senders; DROP TABLE settings; DROP TABLE migrations;
                 PRAGMA user_version={BASE_VERSION};"
            ))
            .unwrap();
        }
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.accounts().unwrap().len(), 1);
        assert!(!store.keeps_attachments(store.accounts().unwrap()[0].id).unwrap());
        assert_eq!(store.account_notifications(store.accounts().unwrap()[0].id).unwrap(), AccountNotifications::default());
        assert!(store.signatures().unwrap().signatures.is_empty());
        assert!(store.identities().unwrap().is_empty(), "other addresses: None can be chosen");
        assert!(!store.domain_rules().unwrap(), "no rule for a domain: domain rules stay off");
        let waiting: String = store.rdb().query_row("SELECT sql FROM sqlite_master WHERE name='entries_waiting'", [], |r| r.get(0)).unwrap();
        assert!(waiting.contains("remote_id IS NULL"), "copies with a remote id aren't waiting: {waiting}");
        drop(store);
        assert_eq!(version(&dir), SCHEMA_VERSION);
        assert_eq!(steps_had(&dir).len(), MIGRATIONS.len(), "each step recorded by name");
        // Someone who had a rule for a domain before they became a setting keeps them working.
        {
            let db = Connection::open(dir.join("mail.db")).unwrap();
            db.execute_batch(&format!(
                "DROP TABLE settings; DROP TABLE migrations; INSERT INTO remote_senders (addr) VALUES ('@example.net');
                 PRAGMA user_version={};",
                13 // before step 14 (settings)
            ))
            .unwrap();
        }
        assert!(Store::open(&dir).unwrap().domain_rules().unwrap());
        assert_eq!(steps_had(&dir).len(), MIGRATIONS.len(), "the 9 steps it had by its version, then the rest");
        // From a newer build: refused, untouched.
        set_version(&dir, SCHEMA_VERSION + 1);
        assert!(Store::open(&dir).is_err());
        assert_eq!(version(&dir), SCHEMA_VERSION + 1);
        // Older than the base: started over.
        set_version(&dir, BASE_VERSION - 1);
        let store = Store::open(&dir).unwrap();
        assert!(store.accounts().unwrap().is_empty());
        drop(store);
        assert_eq!(version(&dir), SCHEMA_VERSION);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The names of the schema steps the database in `dir` has had (see `MIGRATIONS`).
    fn steps_had(dir: &Path) -> Vec<String> {
        let db = Connection::open(dir.join("mail.db")).unwrap();
        let mut q = db.prepare("SELECT name FROM migrations").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    #[test]
    fn schema_steps_have_unique_names_and_do_nothing_to_a_database_that_has_them() {
        let names: std::collections::HashSet<&str> = MIGRATIONS.iter().map(|(n, _)| *n).collect();
        assert_eq!(names.len(), MIGRATIONS.len(), "each step's name is its own");
        // Steps from different branches meet databases that already have the other's change:
        // each one, run again on a database with the whole schema, changes nothing.
        let dir = std::env::temp_dir().join(format!("mail-core-test-steps-again-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        drop(Store::open(&dir).unwrap());
        let db = Connection::open(dir.join("mail.db")).unwrap();
        let schema = |db: &Connection| -> Vec<String> {
            let mut q = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").unwrap();
            q.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        let before = schema(&db);
        for (name, step) in MIGRATIONS {
            step(&db).unwrap_or_else(|e| panic!("step \"{name}\" again: {e:#}"));
            assert_eq!(schema(&db), before, "step \"{name}\" again changed the schema");
        }
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_schema_step_from_another_branch_runs_when_the_branches_meet() {
        // A database that had the steps up to the last but one, then another branch's (the
        // last), meets a build with both: the one it missed runs, though it came earlier.
        let dir = std::env::temp_dir().join(format!("mail-core-test-branch-steps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        drop(store);
        let (missed, _) = MIGRATIONS[MIGRATIONS.len() - 10];
        assert_eq!(missed, "muted accounts", "the test drops that step's column");
        {
            let db = Connection::open(dir.join("mail.db")).unwrap();
            db.execute("DELETE FROM migrations WHERE name=?1", [missed]).unwrap();
            db.execute_batch(&format!("ALTER TABLE accounts DROP COLUMN notify_muted; PRAGMA user_version={};", SCHEMA_VERSION - 9)).unwrap();
        }
        let store = Store::open(&dir).unwrap();
        let id = store.accounts().unwrap()[0].id;
        assert!(!store.account_notifications(id).unwrap().muted, "the column is back, unmuted");
        drop(store);
        assert!(steps_had(&dir).iter().any(|n| n == missed));
        let version: i64 = Connection::open(dir.join("mail.db")).unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_database_with_a_schema_step_this_build_lacks_is_refused_untouched() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-unknown-step-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        drop(Store::open(&dir).unwrap());
        // Another branch's step: the version is no higher, but the name is unknown.
        Connection::open(dir.join("mail.db"))
            .unwrap()
            .execute("INSERT INTO migrations (name, applied) VALUES ('a step from elsewhere', 0)", [])
            .unwrap();
        let err = Store::open(&dir).err().expect("refused");
        let newer = err.downcast_ref::<NewerDatabase>().expect("a NewerDatabase");
        assert_eq!(newer.step.as_deref(), Some("a step from elsewhere"));
        assert!(err.to_string().contains("a build with changes this one doesn't have"), "{err}");
        assert_eq!(steps_had(&dir).len(), MIGRATIONS.len() + 1, "untouched");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_database_whose_unknown_schema_steps_are_all_safe_opens_and_keeps_them() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-safe-step-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        drop(store);
        let db = || Connection::open(dir.join("mail.db")).unwrap();
        // A newer build added a column, and marked its step as safe.
        db().execute_batch(&format!(
            "ALTER TABLE accounts ADD COLUMN mood TEXT NOT NULL DEFAULT 'fine'; UPDATE accounts SET mood='great';
             INSERT INTO migrations (name, applied, safe) VALUES ('moods', 0, 1); PRAGMA user_version={};",
            SCHEMA_VERSION + 1
        ))
        .unwrap();
        let version = || db().query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap();
        for _ in 0..2 {
            let store = Store::open(&dir).expect("opens");
            assert_eq!(store.accounts().unwrap()[0].email, "john.doe@example.com");
        }
        let store = Store::open(&dir).unwrap();
        store.insert_account("jane@example.com", "Jane Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        drop(store);
        let moods: Vec<String> =
            db().prepare("SELECT mood FROM accounts ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        assert_eq!(moods, ["great", "fine"], "the newer build's data stays, and what's added here has its default");
        assert_eq!(steps_had(&dir).len(), MIGRATIONS.len() + 1, "so the newer build doesn't run it again");
        assert_eq!(version(), SCHEMA_VERSION + 1, "builds from before the names still refuse it");

        // One that isn't safe, beside it: refused, by its name.
        db().execute("INSERT INTO migrations (name, applied) VALUES ('a rebuilt table', 0)", []).unwrap();
        let err = Store::open(&dir).err().expect("refused");
        assert_eq!(err.downcast_ref::<NewerDatabase>().expect("a NewerDatabase").step.as_deref(), Some("a rebuilt table"));
        assert_eq!(version(), SCHEMA_VERSION + 1, "untouched");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_schema_steps_are_marked_in_the_database() {
        for name in SAFE_STEPS {
            assert!(MIGRATIONS.iter().any(|(m, _)| m == name), "\"{name}\" is a step");
        }
        let dir = std::env::temp_dir().join(format!("mail-core-test-mark-steps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        drop(Store::open(&dir).unwrap());
        let db = Connection::open(dir.join("mail.db")).unwrap();
        // A database from before the marks, with a step this build doesn't know.
        db.execute_batch("ALTER TABLE migrations DROP COLUMN safe;").unwrap();
        assert!(safe_steps(&db).unwrap().is_empty());
        let (a, b) = (MIGRATIONS[0].0, MIGRATIONS[1].0);
        mark_safe_steps(&db, &[a, b]).unwrap();
        db.execute("INSERT INTO migrations (name, applied, safe) VALUES ('moods', 0, 1)", []).unwrap();
        // One turned out not to be safe: its mark goes. A step of another build's keeps its own.
        mark_safe_steps(&db, &[a]).unwrap();
        let mut safe = safe_steps(&db).unwrap();
        safe.sort();
        let mut want = [a.to_string(), "moods".into()];
        want.sort();
        assert_eq!(safe, want);
        drop(db);
        drop(Store::open(&dir).expect("opens"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gmail_labels_drive_membership_and_dedupe() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(acct.id, &[lf("INBOX", Some(FolderRole::Inbox)), lf("[Gmail]/All Mail", Some(FolderRole::All)), lf("Work", None)])
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, all, work) = (id("INBOX"), id("[Gmail]/All Mail"), id("Work"));
        let labels: HashMap<String, i64> = crate::sync::gmail_label_map(&folders);

        // Same message seen in INBOX and All Mail is stored once.
        store.upsert_headers(acct.id, inbox, &[rec(5, 100, &["\\Inbox", "Work"])], &labels).unwrap();
        store.upsert_headers(acct.id, all, &[rec(900, 100, &["\\Inbox", "Work"])], &labels).unwrap();
        assert_eq!(store.count_missing_bodies(acct.id).unwrap().0, 1);
        assert_eq!(store.list_messages(work, 0, 10).unwrap().total, 1);
        assert_eq!(store.list_messages(inbox, 0, 10).unwrap().total, 1);

        // Archived and unlabelled via All Mail: leaves Inbox and Work, stays in All Mail.
        store
            .update_flags(all, &[FlagChange { uid: 900, remote_id: None, flags: flags::SEEN, keywords: vec![], labels: Some(vec![]) }], &labels)
            .unwrap();
        assert_eq!(store.list_messages(inbox, 0, 10).unwrap().total, 0);
        assert_eq!(store.list_messages(work, 0, 10).unwrap().total, 0);
        let all_page = store.list_messages(all, 0, 10).unwrap();
        assert_eq!(all_page.total, 1);
        assert!(!all_page.messages[0].unread);

        // Body is fetched from All Mail when preferred.
        let loc = store.body_location(all_page.messages[0].id, Some(all), AddressKind::Uid).unwrap().unwrap();
        assert_eq!((loc.folder_id, loc.uid), (all, 900));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The message that keeps the settings in step (#146): its folder is no folder here, and in
    /// All Mail it's counted, not shown, so the sync doesn't take it for one it missed.
    #[test]
    fn what_keeps_the_settings_in_step_isnt_mail() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-unlisted-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: name.split('/').map(str::to_string).collect(), role, selectable: true };
        let listed = [
            lf("INBOX", Some(FolderRole::Inbox)),
            lf("All Mail", Some(FolderRole::All)),
            lf(crate::settings_sync::FOLDER, None),
            lf(&format!("INBOX/{}", crate::settings_sync::FOLDER), None),
            // (One of the user's own, elsewhere.)
            lf(&format!("Work/{}", crate::settings_sync::FOLDER), None),
        ];
        store.sync_folder_list(acct.id, &listed).unwrap();
        let folders = store.folders(acct.id).unwrap();
        assert_eq!(folders.iter().map(|f| f.raw_name.as_str()).collect::<Vec<_>>(), ["All Mail", "INBOX", "Work/Email app settings"]);
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, all) = (id("INBOX"), id("All Mail"));
        let labels = HashMap::new();
        let settings = HeaderRecord { message_id: Some(format!("{}0a1b@example.com", crate::settings_sync::MESSAGE_ID)), ..rec(901, 101, &[crate::settings_sync::FOLDER]) };
        store.upsert_headers(acct.id, all, &[rec(900, 100, &[]), settings.clone()], &labels).unwrap();
        assert_eq!(store.list_messages(all, 0, 10).unwrap().total, 1);
        assert_eq!(store.count_missing_bodies(acct.id).unwrap().0, 1, "nor downloaded");
        assert_eq!((store.local_uid_count(all).unwrap(), store.local_uids(all).unwrap()), (2, vec![900, 901]));
        // Known already: counted once.
        store.upsert_headers(acct.id, all, &[settings.clone()], &labels).unwrap();
        assert_eq!(store.local_uid_count(all).unwrap(), 2);
        // Replaced on the server: gone here.
        store.remove_uids(all, &[901]).unwrap();
        assert_eq!(store.local_uids(all).unwrap(), [900]);
        // Without the folder's label it was sent by someone: mail, whatever it calls itself.
        let sent = HeaderRecord { uid: 902, gm_msgid: Some(102), gm_labels: Some(Vec::new()), ..settings.clone() };
        store.upsert_headers(acct.id, all, &[sent], &labels).unwrap();
        assert_eq!(store.list_messages(all, 0, 10).unwrap().total, 2);
        store.upsert_headers(acct.id, inbox, &[settings.clone()], &labels).unwrap();
        assert_eq!(store.list_messages(inbox, 0, 10).unwrap().total, 1);
        // Its folder gone, or the account: nothing is left noted for another with that id.
        let noted = || store.db().query_row("SELECT count(*) FROM settings WHERE key LIKE 'unlisted_uids.%'", [], |r| r.get::<_, i64>(0)).unwrap();
        for account_too in [false, true] {
            store.sync_folder_list(acct.id, &listed).unwrap();
            let all = store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == "All Mail").unwrap().id;
            store.upsert_headers(acct.id, all, &[settings.clone()], &labels).unwrap();
            assert_eq!(noted(), 1);
            if account_too {
                store.delete_account(acct.id).unwrap();
            } else {
                store.sync_folder_list(acct.id, &listed[..1]).unwrap();
            }
            assert_eq!(noted(), 0, "the account too: {account_too}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gmail_trash_and_spam_hide_labels() {
        let dir = std::env::temp_dir().join(format!("mail-core-test-bin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("x@gmail.com", "x", Provider::Gmail, "h", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        store
            .sync_folder_list(
                acct.id,
                &[
                    lf("[Gmail]/All Mail", Some(FolderRole::All)),
                    lf("[Gmail]/Sent Mail", Some(FolderRole::Sent)),
                    lf("[Gmail]/Trash", Some(FolderRole::Trash)),
                    lf("Work", None),
                ],
            )
            .unwrap();
        let folders = store.folders(acct.id).unwrap();
        let id = |n: &str| folders.iter().find(|f| f.raw_name == n).unwrap().id;
        let (all, sent, trash, work) = (id("[Gmail]/All Mail"), id("[Gmail]/Sent Mail"), id("[Gmail]/Trash"), id("Work"));
        let labels: HashMap<String, i64> = crate::sync::gmail_label_map(&folders);

        // A sent, labelled message…
        store.upsert_headers(acct.id, all, &[rec(900, 100, &["\\Sent", "Work"])], &labels).unwrap();
        assert_eq!(store.list_messages(sent, 0, 10).unwrap().total, 1);
        assert_eq!(store.list_messages(work, 0, 10).unwrap().total, 1);
        // …deleted: in Trash it keeps its labels, but shows under none of them.
        store.upsert_headers(acct.id, trash, &[rec(44, 100, &["\\Sent", "Work"])], &labels).unwrap();
        assert_eq!(store.list_messages(trash, 0, 10).unwrap().total, 1);
        assert_eq!(store.list_messages(sent, 0, 10).unwrap().total, 0);
        assert_eq!(store.list_messages(work, 0, 10).unwrap().total, 0);
        // A flag change seen in Trash doesn't bring them back either.
        store
            .update_flags(trash, &[FlagChange { uid: 44, remote_id: None, flags: flags::SEEN, keywords: vec![], labels: Some(vec!["\\Sent".into()]) }], &labels)
            .unwrap();
        assert_eq!(store.list_messages(sent, 0, 10).unwrap().total, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_mail_is_reclaimable_until_compacted() {
        let dir = std::env::temp_dir().join(format!("mail-core-compact-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role, selectable: true };
        let acct = store.insert_account("x@example.com", "x", Provider::Gmail, "h", 993).unwrap();
        store.sync_folder_list(acct.id, &[lf("[Gmail]/All Mail", Some(FolderRole::All))]).unwrap();
        let all = store.folders(acct.id).unwrap()[0].id;
        let recs: Vec<_> = (1..=200).map(|u| rec(u, 1000 + u as u64, &[])).collect();
        store.upsert_headers(acct.id, all, &recs, &HashMap::new()).unwrap();
        // Bodies that don't compress away: ~50 KB each, 10 MB in all.
        let mut x = 7u64;
        for id in store.message_ids_for_uids(all, &(1..=200).collect::<Vec<_>>()).unwrap() {
            let text: String = (0..50_000)
                .map(|_| {
                    x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    (b'a' + (x >> 59) as u8 % 26) as char
                })
                .collect();
            store.store_body(id, format!("Subject: s\r\n\r\n{text}").as_bytes(), None, false, None).unwrap();
        }
        store.compact().unwrap();
        let full = store.disk_usage().unwrap();
        assert!(full.bytes > 10_000_000, "{full:?}");
        assert!(full.reclaimable_bytes < 1_000_000, "nothing deleted yet: {full:?}");
        store.delete_account(acct.id).unwrap();
        let freed = store.disk_usage().unwrap();
        assert!(freed.reclaimable_bytes > 9_000_000, "the deleted bodies' pages: {freed:?}");
        assert!(freed.needed_bytes < full.needed_bytes, "less to copy: {freed:?}");
        store.compact().unwrap();
        let after = store.disk_usage().unwrap();
        assert!(after.bytes + 9_000_000 < freed.bytes, "given back: {after:?}");
        assert!(after.reclaimable_bytes < 1_000_000, "{after:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nicknames_come_over_from_the_account_names_table() {
        let dir = std::env::temp_dir().join(format!("mail-core-nickname-mig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let id = {
            let store = Store::open(&dir).unwrap();
            store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap().id
        };
        // As a build that kept nicknames in a table of their own left it (version 15).
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!(
            "ALTER TABLE accounts DROP COLUMN nickname;
             DROP INDEX messages_head_unindexed; ALTER TABLE messages DROP COLUMN head_indexed;
             ALTER TABLE messages DROP COLUMN from_vouched;
             ALTER TABLE accounts DROP COLUMN mail_graph; ALTER TABLE folders DROP COLUMN delta_link;
             DROP INDEX messages_list; ALTER TABLE messages DROP COLUMN list_id;
             ALTER TABLE messages DROP COLUMN sender_auth;
             DROP INDEX entries_remote; DROP INDEX entries_waiting; ALTER TABLE entries DROP COLUMN remote_id;
                 CREATE INDEX entries_waiting ON entries(folder_id) WHERE uid IS NULL;
             CREATE TABLE account_names (account_id INTEGER PRIMARY KEY, name TEXT NOT NULL);
             INSERT INTO account_names VALUES ({id}, 'Home mail');
             DROP TABLE migrations; PRAGMA user_version={};",
            // before the nickname step, which is followed by the ones for shared mailboxes, for
            // search in headers, for remote ids, for the waiting copies' index, for vouched
            // senders, for each account's notifications, for mail through Graph, for List-Ids and
            // for muted accounts, for senders' checks, for reactions, for the chat index and for
            // chat edits
            SCHEMA_VERSION - 19
        ))
        .unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.accounts().unwrap()[0].nickname.as_deref(), Some("Home mail"));
        assert!(!table_exists(&store.db(), "account_names").unwrap(), "the table goes");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_database_from_before_muting_gets_its_column_unmuted() {
        let dir = std::env::temp_dir().join(format!("mail-core-muted-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let id = {
            let store = Store::open(&dir).unwrap();
            let id = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap().id;
            let quiet = AccountNotifications { new_mail: false, ..AccountNotifications::default() };
            store.set_account_notifications(id, quiet).unwrap();
            id
        };
        // As version 24 left it: no column for muting (the senders' checks step comes after).
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!("ALTER TABLE accounts DROP COLUMN notify_muted; DROP TABLE migrations; PRAGMA user_version={};", SCHEMA_VERSION - 10)).unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        // Added, not muted; what was set before is kept.
        assert_eq!(store.account_notifications(id).unwrap(), AccountNotifications { new_mail: false, ..AccountNotifications::default() });
        let muted = AccountNotifications { muted: true, ..AccountNotifications::default() };
        store.set_account_notifications(id, muted).unwrap();
        assert_eq!(store.account_notifications(id).unwrap(), muted);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #24: while it's written, a draft goes up every so often; with a file attached, soon.
    #[test]
    fn a_draft_with_a_new_attachment_doesnt_wait_its_turn() {
        let dir = std::env::temp_dir().join(format!("mail-core-draft-due-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let account = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "h", 993).unwrap();
        let id = store.create_draft(account.id, "{}", "local@example.com").unwrap();
        let change = |request: &str, now: i64| {
            store.draft_changed(id, request, now, 4_000, 30_000).unwrap();
            store.drafts_to_upload().unwrap()[0].2
        };
        assert_eq!(change(r#"{"html":"a","attachments":[]}"#, 100_000), 104_000);
        store.begin_draft_upload(id, "v1@example.com", 104_000).unwrap().unwrap();
        assert_eq!(change(r#"{"html":"ab","attachments":[]}"#, 105_000), 134_000, "only typed");
        assert_eq!(change(r#"{"html":"ab","attachments":["/plan.pdf"]}"#, 106_000), 110_000);
        assert_eq!(change(r#"{"html":"abc","attachments":["/plan.pdf"]}"#, 107_000), 111_000, "typing on doesn't put it off");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// #24: Gmail's All Mail may bring a draft's new version before Drafts does: one draft here
    /// all the same, whether the server says so with a flag or its label.
    #[test]
    fn a_gmail_drafts_new_version_seen_in_all_mail_first_is_the_same_draft() {
        let dir = std::env::temp_dir().join(format!("mail-core-draft-gmail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let account = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "h", 993).unwrap();
        let folder = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        store.sync_folder_list(account.id, &[folder("Drafts", FolderRole::Drafts), folder("All", FolderRole::All)]).unwrap();
        let id_of = |role| store.folders(account.id).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        let (drafts, all) = (id_of(FolderRole::Drafts), id_of(FolderRole::All));
        let labels = HashMap::from([("\\Draft".to_string(), drafts)]);
        let id = store.create_draft(account.id, "{}", "local@example.com").unwrap();
        store.upsert_draft_copy(id, account.id, drafts, b"Message-ID: <local@example.com>\r\nSubject: Trip\r\n\r\nTrip\r\n").unwrap();
        for (n, flags) in [(1u32, flags::DRAFT), (2, 0), (3, flags::DRAFT)] {
            let mid = format!("v{n}@example.com");
            store.draft_changed(id, &format!(r#"{{"n":{n}}}"#), 0, 0, 0).unwrap();
            let (_, stale) = store.begin_draft_upload(id, &mid, 1).unwrap().unwrap();
            store.draft_uploaded(id, &stale).unwrap();
            let rec = |uid, gm_labels| HeaderRecord { uid, gm_msgid: Some(900 + n as u64), message_id: Some(mid.clone()), date: 1_000, flags, gm_labels, ..Default::default() };
            store.upsert_headers(account.id, all, &[rec(100 + n, Some(vec!["\\Draft".into()]))], &labels).unwrap();
            store.upsert_headers(account.id, drafts, &[rec(n, None)], &labels).unwrap();
            let rows = store.list_messages(drafts, 0, 10).unwrap().messages;
            assert_eq!(rows.iter().map(|m| m.draft_id).collect::<Vec<_>>(), [Some(id)], "version {n}");
            assert!(store.draft_is_on_server(id).unwrap());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// #24: a draft counts as the server's only once its last change is there; until then it's
    /// uploaded at the next start, and stays when an older version goes on the server.
    #[test]
    fn a_draft_not_uploaded_whole_is_uploaded_later_and_kept() {
        let dir = std::env::temp_dir().join(format!("mail-core-draft-uploads-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let account = store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "h", 993).unwrap();
        let listed = ListedFolder { raw_name: "Drafts".into(), path: vec!["Drafts".into()], role: Some(FolderRole::Drafts), selectable: true };
        store.sync_folder_list(account.id, &[listed]).unwrap();
        let folder = store.folders(account.id).unwrap()[0].id;
        let raw = |s: &str| format!("Message-ID: <local@example.com>\r\nSubject: {s}\r\n\r\n{s}\r\n").into_bytes();
        let id = store.create_draft(account.id, "{}", "local@example.com").unwrap();
        store.upsert_draft_copy(id, account.id, folder, &raw("One")).unwrap();
        let on_server = |uid: u32, mid: &str| {
            let rec = HeaderRecord { uid, message_id: Some(mid.into()), subject: "One".into(), date: 1_000, flags: flags::DRAFT, ..Default::default() };
            store.upsert_headers(account.id, folder, &[rec], &HashMap::new()).unwrap();
        };
        store.draft_changed(id, r#"{"n":1}"#, 0, 0, 0).unwrap();
        store.begin_draft_upload(id, "v1@example.com", 1).unwrap().unwrap();
        store.draft_uploaded(id, &[]).unwrap();
        on_server(1, "v1@example.com");
        assert!(store.draft_is_on_server(id).unwrap());
        store.resume_draft_uploads(5).unwrap();
        assert!(store.drafts_to_upload().unwrap().is_empty(), "nothing new");

        // Changed, and the app quit with the upload begun (or it was too large): not there.
        store.draft_changed(id, r#"{"n":2}"#, 10, 0, 0).unwrap();
        store.begin_draft_upload(id, "v2@example.com", 11).unwrap().unwrap();
        assert!(!store.draft_is_on_server(id).unwrap());
        store.resume_draft_uploads(12).unwrap();
        assert_eq!(store.drafts_to_upload().unwrap(), [(id, account.id, 12)]);

        // The old version goes on the server: it stays here. Another app's version with the old
        // Message-ID is a draft of its own; the one being uploaded is still this one.
        store.remove_uids(folder, &[1]).unwrap();
        store.forget_gone_drafts().unwrap();
        assert!(store.draft(id).unwrap().is_some());
        assert_eq!(store.draft_server_ids(id).unwrap(), ["v2@example.com"]);
        on_server(2, "v1@example.com");
        assert_eq!(store.message_ids_for_uids(folder, &[2]).unwrap().len(), 1);
        assert!(!store.draft_is_on_server(id).unwrap(), "not taken for ours");
        store.begin_draft_upload(id, "v3@example.com", 13).unwrap().unwrap();
        // Queued, a newer upload takes the place of one still waiting; a draft gone isn't queued.
        let op = |mid: &str, body| {
            let op = crate::actions::ServerOp::Draft { draft: id, folder: "Drafts".into(), trash: None, message_id: Some(mid.into()), body: Some(body), stale: vec![] };
            serde_json::to_string(&[op]).unwrap()
        };
        let body = store.stage_transfer_body(b"x").unwrap();
        let first = store.enqueue_draft_upload(id, account.id, "v2@example.com", &op("v2@example.com", body), folder, body).unwrap().unwrap();
        let body = store.stage_transfer_body(b"y").unwrap();
        let second = store.enqueue_draft_upload(id, account.id, "v3@example.com", &op("v3@example.com", body), folder, body).unwrap().unwrap();
        assert!(store.draft_op_after(0, id).unwrap() && !store.draft_op_after(second, id).unwrap(), "{first} {second}");
        assert_eq!(store.db().query_row("SELECT count(*) FROM pending_ops", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        let body = store.stage_transfer_body(b"z").unwrap();
        assert!(store.enqueue_draft_upload(id, account.id, "v9@example.com", &op("v9@example.com", body), folder, body).unwrap().is_none(), "forgotten meanwhile");
        store.finish_op(second).unwrap();
        store.draft_uploaded(id, &["v2@example.com".into()]).unwrap();
        on_server(3, "v3@example.com");
        assert!(store.draft_is_on_server(id).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn senders_checks_are_stored_with_the_body_and_filled_in_for_bodies_stored_before() {
        let dir = std::env::temp_dir().join(format!("mail-core-sender-auth-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (store, acct, inbox) = {
            let store = Store::open(&dir).unwrap();
            let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
            store
                .sync_folder_list(acct.id, &[ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true }])
                .unwrap();
            let inbox = store.folders(acct.id).unwrap()[0].id;
            (store, acct, inbox)
        };
        let mk = |uid: u32, from: &str| HeaderRecord { gm_msgid: None, gm_labels: None, subject: format!("m{uid}"), from_addr: from.into(), ..rec(uid, 0, &[]) };
        store.upsert_headers(acct.id, inbox, &[mk(1, "news@shop.example"), mk(2, "news@shop.example"), mk(3, "ann@other.example")], &HashMap::new()).unwrap();
        let ids: Vec<i64> = store.list_messages(inbox, 0, 10).unwrap().messages.into_iter().map(|m| m.id).collect();
        let body = |from: &str, results: &str| format!("Authentication-Results: mx.google.com; {results}\r\nFrom: {from}\r\nSubject: Hi\r\n\r\nHello\r\n");
        let by_from = |addr: &str| ids.iter().copied().filter(|&id| store.message_from_addr(id).unwrap().as_deref() == Some(addr)).collect::<Vec<_>>();
        let (shop, ann) = (by_from("news@shop.example"), by_from("ann@other.example")[0]);
        store.store_body(shop[0], body("news@shop.example", "dmarc=fail (p=REJECT) header.from=shop.example").as_bytes(), None, false, None).unwrap();
        store.store_body(shop[1], body("news@shop.example", "dmarc=pass header.from=shop.example").as_bytes(), None, false, None).unwrap();
        store.store_body(ann, body("ann@other.example", "spf=none smtp.mailfrom=other.example").as_bytes(), None, false, None).unwrap();
        let auth = |id: i64| -> Option<i64> { store.rdb().query_row("SELECT sender_auth FROM messages WHERE id=?1", [id], |r| r.get(0)).unwrap() };
        assert_eq!((auth(shop[0]), auth(shop[1]), auth(ann)), (Some(3), Some(1), Some(2)));
        let failed: Vec<i64> = store.list_messages(inbox, 0, 10).unwrap().messages.into_iter().filter(|m| m.sender_failed).map(|m| m.id).collect();
        assert_eq!(failed, [shop[0]], "the list marks the forged one only");
        // As a version-25 database left them: no column, every body's from_vouched known. The
        // step adds it, and the background batches fill it in.
        drop(store);
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!("ALTER TABLE messages DROP COLUMN sender_auth; DROP TABLE migrations; PRAGMA user_version={};", SCHEMA_VERSION - 9)).unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        let auth = |id: i64| -> Option<i64> { store.rdb().query_row("SELECT sender_auth FROM messages WHERE id=?1", [id], |r| r.get(0)).unwrap() };
        assert_eq!(auth(shop[0]), None);
        while store.mark_vouched_senders(0, 500).unwrap().is_some() {}
        assert_eq!((auth(shop[0]), auth(shop[1]), auth(ann)), (Some(3), Some(1), Some(2)));
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_database_that_had_the_graph_step_as_22_gets_the_notification_columns() {
        let dir = std::env::temp_dir().join(format!("mail-core-graph-22-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let id = {
            let store = Store::open(&dir).unwrap();
            store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap().id
        };
        // As a build of the Graph branch left it: its step as 22, without the notification step.
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!(
            "ALTER TABLE accounts DROP COLUMN notify_mail; ALTER TABLE accounts DROP COLUMN notify_details;
             ALTER TABLE accounts DROP COLUMN notify_sound;
             DROP TABLE migrations; PRAGMA user_version={};",
            // at 22, before the Graph step (23), the one for List-Ids (24), the one for muted
            // accounts (25), the one for senders' checks (26), the one for reactions (27), the chat
            // index (28) and the one for chat edits (29)
            SCHEMA_VERSION - 12
        ))
        .unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.account_notifications(id).unwrap(), AccountNotifications::default());
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_database_that_had_the_senders_step_as_25_gets_the_muted_column() {
        let dir = std::env::temp_dir().join(format!("mail-core-senders-25-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let id = {
            let store = Store::open(&dir).unwrap();
            store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap().id
        };
        // As a build of #104 left it: its step (the sender_auth column) as 25, so at 25 without
        // the muted accounts' column; the step for muted accounts (25) is skipped, as done.
        let db = Connection::open(dir.join("mail.db")).unwrap();
        db.execute_batch(&format!("ALTER TABLE accounts DROP COLUMN notify_muted; DROP TABLE migrations; PRAGMA user_version={};", SCHEMA_VERSION - 9)).unwrap();
        drop(db);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.accounts().unwrap().len(), 1, "the accounts read, the column there");
        assert_eq!(store.account_notifications(id).unwrap(), AccountNotifications::default());
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
