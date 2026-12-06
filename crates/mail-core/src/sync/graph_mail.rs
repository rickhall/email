//! SPIKE (not for merging): a Microsoft account's mail through Microsoft Graph instead of IMAP,
//! for a mailbox whose IMAP Microsoft won't open ("User is authenticated but not connected").
//!
//! On for an account that has Graph (`Account::graph`) and the choice `graph_mail_<id>`
//! (`Account::mail_graph`): the user's, in Settings, or made when Microsoft wouldn't open the
//! mailbox over IMAP (adding the account, or `MAILBOX_CLOSED_FOR` of refusals while syncing).
//! Then these tasks replace the IMAP ones:
//! - `header_task`: the folder list (its counts too), then each folder's messages by Graph's
//!   delta query (new, changed, removed since the last time). The store keys a folder's
//!   messages by UID, so each Graph message gets a made-up UID in its folder (`graph_ids`,
//!   max + 1, never reused), and the folder's raw name is its Graph id;
//! - `body_task`: whole messages (`$value`, the raw MIME), newest first;
//! - `interactive_task`: an opened message, queued actions (`run_op`), a folder synced now.
//!
//! Its tables are made when first needed, outside the schema's versions: an older build opens
//! the database as it is. Sending stays SMTP.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{Job, Shared, answered, now_ms};
use crate::graph::{Graph, GraphRejected};
use crate::model::{CoreEvent, FolderRole, SyncPhase, flags};
use crate::store::{FlagChange, HeaderRecord, ListedFolder, Store};

/// What's asked for each message: enough for the list.
const SELECT: &str = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,isDraft,flag,hasAttachments,internetMessageId";
/// Pages of one folder's delta per turn: a big folder doesn't hold up the others.
const PAGES_PER_TURN: usize = 20;
/// How often every folder is checked when nothing else asks.
const PASS_EVERY: Duration = Duration::from_secs(60);

/// The account's choice (see the module).
pub fn choice_key(account_id: i64) -> String {
    format!("graph_mail_{account_id}")
}

/// IMAP refused to open the mailbox ("authenticated but not connected") for this long, with no
/// connection in between: Microsoft won't, for this mailbox; its mail goes through Graph.
pub(super) const MAILBOX_CLOSED_FOR: Duration = Duration::from_secs(90);

fn graph(shared: &Shared) -> Result<&Arc<Graph>> {
    shared.graph.as_ref().ok_or_else(|| anyhow!("this account has no Microsoft Graph sign-in"))
}

// ------------------------------------------------------------- tables

fn ensure_tables(store: &Store) -> Result<()> {
    store.db().execute_batch(
        "CREATE TABLE IF NOT EXISTS graph_ids (
             folder_id INTEGER NOT NULL, uid INTEGER NOT NULL, graph_id TEXT NOT NULL,
             PRIMARY KEY (folder_id, uid));
         CREATE UNIQUE INDEX IF NOT EXISTS graph_ids_id ON graph_ids(folder_id, graph_id);
         CREATE TABLE IF NOT EXISTS graph_top (folder_id INTEGER PRIMARY KEY, uid INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS graph_delta (
             folder_id INTEGER PRIMARY KEY, link TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0);",
    )?;
    Ok(())
}

fn uid_of(store: &Store, folder_id: i64, graph_id: &str) -> Result<Option<u32>> {
    use rusqlite::OptionalExtension;
    Ok(store
        .db()
        .query_row("SELECT uid FROM graph_ids WHERE folder_id=?1 AND graph_id=?2", rusqlite::params![folder_id, graph_id], |r| r.get(0))
        .optional()?)
}

/// New UIDs for `ids` in a folder: after the highest it ever had (`graph_top`).
fn allocate(store: &Store, folder_id: i64, ids: &[&str]) -> Result<Vec<u32>> {
    let mut db = store.db();
    let tx = db.transaction()?;
    let top: u32 = tx.query_row(
        "SELECT max(coalesce((SELECT uid FROM graph_top WHERE folder_id=?1), 0), coalesce((SELECT max(uid) FROM graph_ids WHERE folder_id=?1), 0))",
        [folder_id],
        |r| r.get(0),
    )?;
    let mut out = Vec::with_capacity(ids.len());
    for (i, id) in ids.iter().enumerate() {
        let uid = top + 1 + i as u32;
        tx.execute("INSERT INTO graph_ids (folder_id, uid, graph_id) VALUES (?1, ?2, ?3)", rusqlite::params![folder_id, uid, id])?;
        out.push(uid);
    }
    let top = top + ids.len() as u32;
    tx.execute("INSERT INTO graph_top (folder_id, uid) VALUES (?1, ?2) ON CONFLICT(folder_id) DO UPDATE SET uid=excluded.uid", rusqlite::params![folder_id, top])?;
    tx.commit()?;
    Ok(out)
}

fn forget_uids(store: &Store, folder_id: i64, uids: &[u32]) -> Result<()> {
    let db = store.db();
    for uid in uids {
        db.execute("DELETE FROM graph_ids WHERE folder_id=?1 AND uid=?2", rusqlite::params![folder_id, uid])?;
    }
    Ok(())
}

fn graph_id_of(store: &Store, folder_id: i64, uid: u32) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(store
        .db()
        .query_row("SELECT graph_id FROM graph_ids WHERE folder_id=?1 AND uid=?2", rusqlite::params![folder_id, uid], |r| r.get(0))
        .optional()?)
}

fn delta_link(store: &Store, folder_id: i64) -> Result<Option<(String, bool)>> {
    use rusqlite::OptionalExtension;
    Ok(store
        .db()
        .query_row("SELECT link, complete FROM graph_delta WHERE folder_id=?1", [folder_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?)
}

fn set_delta_link(store: &Store, folder_id: i64, link: &str, complete: bool) -> Result<()> {
    store.db().execute(
        "INSERT INTO graph_delta (folder_id, link, complete) VALUES (?1, ?2, ?3)
         ON CONFLICT(folder_id) DO UPDATE SET link=excluded.link, complete=excluded.complete",
        rusqlite::params![folder_id, link, complete],
    )?;
    Ok(())
}

fn folder_by_raw(store: &Store, account_id: i64, raw: &str) -> Result<i64> {
    store
        .folders(account_id)?
        .into_iter()
        .find(|f| f.raw_name == raw)
        .map(|f| f.id)
        .ok_or_else(|| GraphRejected(format!("no folder {raw}")).into())
}

// ------------------------------------------------------------- Graph JSON -> the store's

/// A path for `call` from a link Graph gave (nextLink, deltaLink): without the host.
fn path_of(link: &str) -> String {
    link.strip_prefix("https://graph.microsoft.com").unwrap_or(link).to_string()
}

fn enc(id: &str) -> String {
    // Graph ids are base64url-ish; `/`, `+` and `=` in older ids must be escaped in a path.
    id.replace('/', "%2F").replace('+', "%2B").replace('=', "%3D")
}

fn role_of(well_known: &str) -> Option<FolderRole> {
    Some(match well_known {
        "inbox" => FolderRole::Inbox,
        "sentitems" => FolderRole::Sent,
        "drafts" => FolderRole::Drafts,
        "deleteditems" => FolderRole::Trash,
        "junkemail" => FolderRole::Junk,
        "archive" => FolderRole::Archive,
        _ => return None,
    })
}

fn flags_of(m: &Value) -> i64 {
    let mut f = 0;
    if m["isRead"].as_bool() == Some(true) {
        f |= flags::SEEN;
    }
    if m["flag"]["flagStatus"].as_str() == Some("flagged") {
        f |= flags::FLAGGED;
    }
    if m["isDraft"].as_bool() == Some(true) {
        f |= flags::DRAFT;
    }
    f
}

fn addr(v: &Value) -> (String, String) {
    (v["emailAddress"]["name"].as_str().unwrap_or("").to_string(), v["emailAddress"]["address"].as_str().unwrap_or("").to_string())
}

fn record(m: &Value, uid: u32) -> HeaderRecord {
    let (from_name, from_addr) = addr(&m["from"]);
    let to_addrs = ["toRecipients", "ccRecipients"]
        .iter()
        .flat_map(|k| m[*k].as_array().cloned().unwrap_or_default())
        .map(|r| match addr(&r) {
            (n, a) if !n.is_empty() && n != a => format!("{n} <{a}>"),
            (_, a) => a,
        })
        .collect::<Vec<_>>()
        .join(", ");
    let date = m["receivedDateTime"].as_str().and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok()).map_or(0, |d| d.timestamp());
    HeaderRecord {
        uid,
        gm_msgid: None,
        email_id: m["id"].as_str().map(str::to_string),
        gm_labels: None,
        keywords: Vec::new(),
        message_id: m["internetMessageId"].as_str().map(|s| s.trim().trim_start_matches('<').trim_end_matches('>').to_string()),
        original_message_id: None,
        in_reply_to: None,
        refs: None,
        subject: m["subject"].as_str().unwrap_or("").to_string(),
        from_name,
        from_addr,
        to_addrs,
        date,
        size: 0,
        flags: flags_of(m),
        has_attachments: m["hasAttachments"].as_bool().unwrap_or(false),
    }
}

// ------------------------------------------------------------- folders

struct Listed {
    folder: ListedFolder,
    total: u32,
    unread: u32,
}

/// Every folder, depth first, with its counts. An error anywhere fails the whole listing: a
/// partial one would remove the folders missing from it, and their mail.
async fn list_folders(g: &Graph, roles: &HashMap<String, FolderRole>) -> Result<Vec<Listed>> {
    let mut out = Vec::new();
    let mut todo: Vec<(String, Vec<String>)> = vec![("/v1.0/me/mailFolders?$top=100".into(), Vec::new())];
    while let Some((path, parent)) = todo.pop() {
        for f in g.list(&path).await? {
            let Some(id) = f["id"].as_str() else { continue };
            let mut p = parent.clone();
            p.push(f["displayName"].as_str().unwrap_or("?").to_string());
            if f["childFolderCount"].as_u64().unwrap_or(0) > 0 {
                todo.push((format!("/v1.0/me/mailFolders/{}/childFolders?$top=100", enc(id)), p.clone()));
            }
            out.push(Listed {
                folder: ListedFolder { raw_name: id.to_string(), path: p, role: roles.get(id).copied(), selectable: true },
                total: f["totalItemCount"].as_u64().unwrap_or(0) as u32,
                unread: f["unreadItemCount"].as_u64().unwrap_or(0) as u32,
            });
        }
    }
    Ok(out)
}

/// The ids of the well-known folders (Inbox, Sent…), by role.
async fn well_known(g: &Graph) -> Result<HashMap<String, FolderRole>> {
    let mut out = HashMap::new();
    for name in ["inbox", "sentitems", "drafts", "deleteditems", "junkemail", "archive"] {
        match g.call("GET", &format!("/v1.0/me/mailFolders/{name}?$select=id"), None).await {
            Ok(v) => {
                if let (Some(id), Some(role)) = (v["id"].as_str(), role_of(name)) {
                    out.insert(id.to_string(), role);
                }
            }
            // A mailbox without an Archive folder, say.
            Err(e) if e.is::<GraphRejected>() => {}
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}

// ------------------------------------------------------------- headers

/// One turn of one folder: what changed since the last (from the newest 100, the first time).
/// Ok(true) when the folder is up to date.
async fn sync_folder(shared: &Shared, g: &Graph, folder_id: i64, raw: &str) -> Result<bool> {
    let store = &shared.store;
    let mut path = match delta_link(store, folder_id)? {
        Some((link, _)) => path_of(&link),
        None => {
            // The newest first, so a big folder shows its recent mail at once; the delta
            // below brings these again, already known.
            let v = g.call("GET", &format!("/v1.0/me/mailFolders/{}/messages?$top=100&$orderby=receivedDateTime%20desc&$select={SELECT}", enc(raw)), None).await?;
            apply(shared, folder_id, v["value"].as_array().map(Vec::as_slice).unwrap_or(&[]), false)?;
            format!("/v1.0/me/mailFolders/{}/messages/delta?$select={SELECT}", enc(raw))
        }
    };
    let incremental = delta_link(store, folder_id)?.is_some_and(|(_, complete)| complete);
    for _ in 0..PAGES_PER_TURN {
        let v = g.call("GET", &path, None).await?;
        apply(shared, folder_id, v["value"].as_array().map(Vec::as_slice).unwrap_or(&[]), incremental)?;
        if let Some(next) = v["@odata.nextLink"].as_str() {
            set_delta_link(store, folder_id, next, false)?;
            path = path_of(next);
        } else if let Some(done) = v["@odata.deltaLink"].as_str() {
            set_delta_link(store, folder_id, done, true)?;
            return Ok(true);
        } else {
            return Err(anyhow!("Microsoft Graph's answer had no next page and no delta link"));
        }
    }
    Ok(false)
}

/// Put one page of messages in the store: new ones, changed flags, removed ones. `incremental`:
/// changes since a complete sync (new mail is news).
fn apply(shared: &Shared, folder_id: i64, page: &[Value], incremental: bool) -> Result<()> {
    let store = &shared.store;
    let epoch = store.local_epoch();
    let mut fresh: Vec<&Value> = Vec::new();
    let mut changes = Vec::new();
    let mut gone = Vec::new();
    for m in page {
        let Some(id) = m["id"].as_str() else { continue };
        let known = uid_of(store, folder_id, id)?;
        if m.get("@removed").is_some() {
            gone.extend(known);
        } else if let Some(uid) = known {
            changes.push(FlagChange { uid, flags: flags_of(m), keywords: Vec::new(), labels: None });
        } else if fresh.iter().all(|f| f["id"] != m["id"]) {
            fresh.push(m);
        }
    }
    let ids: Vec<&str> = fresh.iter().filter_map(|m| m["id"].as_str()).collect();
    let uids = allocate(store, folder_id, &ids)?;
    let records: Vec<HeaderRecord> = fresh.iter().zip(&uids).map(|(m, uid)| record(m, *uid)).collect();
    let none = HashMap::new();
    let mut changed = match store.upsert_headers_since(Some(epoch), shared.account.id, folder_id, &records, &none) {
        Ok(c) => c,
        Err(e) => {
            // Not stored (the user acted meanwhile): not known either, so they come again.
            forget_uids(store, folder_id, &uids)?;
            return Err(e);
        }
    };
    if !changes.is_empty() {
        changed.extend(store.update_flags_since(Some(epoch), folder_id, &changes, &none)?);
    }
    if !gone.is_empty() {
        store.remove_uids(folder_id, &gone)?;
        forget_uids(store, folder_id, &gone)?;
        changed.push(folder_id);
    }
    if !records.is_empty() || !changed.is_empty() {
        changed.push(folder_id);
        changed.sort_unstable();
        changed.dedup();
        shared.new_headers.notify_waiters();
        shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
        shared.emit(CoreEvent::MessagesChanged { folder_ids: changed });
    }
    if incremental && !uids.is_empty() {
        let unread: Vec<u32> = records.iter().filter(|r| r.flags & flags::SEEN == 0).map(|r| r.uid).collect();
        if !unread.is_empty() {
            shared.new_mail(folder_id, &unread);
        }
    }
    Ok(())
}

/// The folder list and every folder's messages, again and again (see the module).
pub(super) async fn header_task(shared: Arc<Shared>) -> Result<()> {
    ensure_tables(&shared.store)?;
    let g = graph(&shared)?.clone();
    let account = &shared.account;
    let mut focus = shared.focus.clone();
    let mut check = shared.check.subscribe();
    let mut roles = HashMap::new();
    let mut announce = true;
    // Folders to do first (asked for: on screen, synced now).
    let mut first: Vec<i64> = Vec::new();
    loop {
        let pass_check = *check.borrow_and_update();
        if announce {
            shared.set_status(SyncPhase::Folders, None, 0, 0, None);
        }
        if roles.is_empty() {
            roles = well_known(&g).await?;
        }
        let listed = list_folders(&g, &roles).await?;
        let folders: Vec<ListedFolder> = listed.iter().map(|l| l.folder.clone()).collect();
        shared.store.sync_complete_folder_list(account.id, &folders)?;
        shared.emit(CoreEvent::FoldersChanged { account_id: account.id });
        let ours = shared.store.folders(account.id)?;
        let id_of: HashMap<&str, i64> = ours.iter().map(|f| (f.raw_name.as_str(), f.id)).collect();
        for l in &listed {
            if let Some(id) = id_of.get(l.folder.raw_name.as_str()) {
                shared.store.set_folder_counts(*id, l.total, l.unread)?;
            }
        }
        // Inbox, the other well-known folders, then the rest; the one on screen before all.
        let mut plan: Vec<&crate::model::Folder> = ours.iter().collect();
        plan.sort_by_key(|f| (f.role != Some(FolderRole::Inbox), f.role.is_none(), f.id));
        let mut todo: Vec<(i64, String)> = plan.iter().map(|f| (f.id, f.raw_name.clone())).collect();
        let mut unfinished = false;
        let mut done: HashSet<i64> = HashSet::new();
        loop {
            if let Some(f) = *focus.borrow_and_update() {
                if !first.contains(&f) && !done.contains(&f) {
                    first.insert(0, f);
                }
            }
            first.extend(shared.dirty.lock().unwrap().drain());
            let next = first
                .drain(..)
                .find(|id| !done.contains(id))
                .and_then(|id| todo.iter().position(|(t, _)| *t == id))
                .or_else(|| todo.iter().position(|(t, _)| !done.contains(t)));
            let Some(i) = next else { break };
            let (id, raw) = todo.remove(i);
            done.insert(id);
            // A pending user action isn't on the server yet: syncing now would undo it.
            while shared.store.has_pending_ops(account.id)? {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    _ = shared.refresh.notified() => {}
                }
            }
            shared.note_folder(id);
            match sync_folder(&shared, &g, id, &raw).await {
                Ok(complete) => unfinished |= !complete,
                Err(e) if e.is::<crate::store::SyncSuperseded>() => {
                    // The user acted meanwhile: again once that's on the server.
                    shared.dirty.lock().unwrap().insert(id);
                    unfinished = true;
                }
                Err(e) if e.is::<GraphRejected>() => tracing::warn!(folder = raw, "folder sync failed: {e:#}"),
                Err(e) => return Err(e),
            }
        }
        announce = false;
        shared.set_status(SyncPhase::Idle, None, 0, 0, None);
        answered(&shared, 0, pass_check);
        if unfinished {
            // A big folder still coming in: on at once (the folders done are a request each).
            continue;
        }
        tokio::select! {
            r = focus.changed() => {
                r?;
                if let Some(f) = *focus.borrow() {
                    first.push(f);
                }
            }
            _ = check.changed() => announce = true,
            _ = shared.refresh.notified() => {}
            _ = tokio::time::sleep(PASS_EVERY) => {}
        }
    }
}

// ------------------------------------------------------------- bodies

/// The raw message of a stored one, from Graph.
async fn fetch_raw(shared: &Shared, g: &Graph, id: i64) -> Result<Vec<u8>> {
    let focus = *shared.focus.borrow();
    let loc = shared.store.body_location(id, focus)?.ok_or_else(|| anyhow!("message {id} is in no folder"))?;
    let gid = graph_id_of(&shared.store, loc.folder_id, loc.uid)?.ok_or_else(|| anyhow!("message {id} isn't known to Graph yet"))?;
    g.request("GET", &format!("/v1.0/me/messages/{}/$value", enc(&gid)), None).await
}

async fn download(shared: &Shared, g: &Graph, id: i64) -> Result<()> {
    let raw = fetch_raw(shared, g, id).await?;
    let (snippet, has_attachments) = crate::mime::body_summary(&raw);
    shared.store.store_body(id, &raw, snippet.as_deref(), has_attachments, None)?;
    shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

/// Bodies of messages without one, newest first (the folder on screen's first).
pub(super) async fn body_task(shared: Arc<Shared>) -> Result<()> {
    ensure_tables(&shared.store)?;
    let g = graph(&shared)?.clone();
    let mut failed: HashMap<i64, u32> = HashMap::new();
    loop {
        let focus = *shared.focus.borrow();
        let ids: Vec<i64> = shared
            .store
            // (Past those that keep failing.)
            .messages_missing_body(shared.account.id, focus, 20 + failed.len() as u32)?
            .into_iter()
            .filter(|id| failed.get(id).copied().unwrap_or(0) < 3)
            .collect();
        if ids.is_empty() {
            tokio::select! {
                _ = shared.new_headers.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(60)) => {}
            }
            continue;
        }
        // A few at once: each is a request of its own (and its own connection).
        let ids: Vec<i64> = ids.into_iter().filter(|id| shared.inflight.lock().unwrap().insert(*id)).collect();
        for chunk in ids.chunks(4) {
            let results = futures::future::join_all(chunk.iter().map(|id| download(&shared, &g, *id))).await;
            let mut fatal = None;
            for (id, r) in chunk.iter().zip(results) {
                shared.inflight.lock().unwrap().remove(id);
                if let Err(e) = r {
                    if !e.is::<GraphRejected>() && !e.to_string().contains("isn't known") {
                        fatal.get_or_insert(e);
                        continue;
                    }
                    tracing::debug!(id, "body: {e:#}");
                    *failed.entry(*id).or_default() += 1;
                }
            }
            if let Some(e) = fatal {
                for id in &ids {
                    shared.inflight.lock().unwrap().remove(id);
                }
                return Err(e);
            }
        }
    }
}

// ------------------------------------------------------------- what the user asks for

/// Opened messages, attachments of the whole message, folders synced now, and the queued
/// actions.
pub(super) async fn interactive_task(shared: Arc<Shared>, mut rx: mpsc::UnboundedReceiver<Job>) {
    if let Err(e) = ensure_tables(&shared.store) {
        tracing::warn!("graph mail: {e:#}");
        return;
    }
    let Ok(g) = graph(&shared).cloned() else { return };
    loop {
        if let Err(e) = super::run_outbox(&shared, None, Some(&rx), None).await {
            tracing::warn!("outbox: {e:#}");
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let next_due = shared.store.next_op_due(shared.account.id).ok().flatten();
        let wait = next_due.map(|t| Duration::from_millis((t - now_ms()).max(0) as u64)).unwrap_or(Duration::from_secs(300));
        let job = tokio::select! {
            biased;
            job = rx.recv() => match job {
                Some(j) => j,
                None => return,
            },
            _ = shared.outbox.notified() => continue,
            _ = tokio::time::sleep(wait) => continue,
        };
        match job {
            Job::Body(id) => {
                if shared.store.body(id).ok().flatten().is_none() {
                    if let Err(e) = download(&shared, &g, id).await {
                        tracing::warn!(id, "opened message: {e:#}");
                        continue;
                    }
                }
                shared.emit(CoreEvent::MessageReady { id });
            }
            Job::Part(p) => {
                let r = if p.whole {
                    fetch_raw(&shared, &g, p.message_id).await
                } else {
                    Err(anyhow!("this message's attachments came with it; nothing to download"))
                };
                let _ = p.reply.send(r);
            }
            Job::Refresh(f) => {
                shared.dirty.lock().unwrap().insert(f);
                shared.refresh.notify_one();
            }
            Job::Folder(req) => {
                let _ = req.reply.send(Err(anyhow!("making, renaming or deleting folders isn't done through Microsoft Graph yet")));
            }
        }
    }
}

/// One queued command, through Graph (the outbox's, in place of IMAP's).
pub(super) async fn run_op(shared: &Shared, op: &crate::actions::ServerOp) -> Result<()> {
    run_addressed(shared, op, None).await
}

async fn run_addressed(shared: &Shared, op: &crate::actions::ServerOp, found: Option<String>) -> Result<()> {
    use crate::actions::ServerOp;
    let g = graph(shared)?;
    let store = &shared.store;
    let account = shared.account.id;
    // The message's Graph id: the one found by Message-ID, or by its folder and UID.
    let id_of = |folder: &str, uid: u32| -> Result<String> {
        if let Some(id) = &found {
            return Ok(id.clone());
        }
        let f = folder_by_raw(store, account, folder)?;
        graph_id_of(store, f, uid)?.ok_or_else(|| GraphRejected(format!("UID {uid} isn't known in that folder")).into())
    };
    let set_flag = |flag: &str, on: bool| -> Option<Value> {
        match flag {
            "\\Seen" => Some(json!({ "isRead": on })),
            "\\Flagged" => Some(json!({ "flag": { "flagStatus": if on { "flagged" } else { "notFlagged" } } })),
            _ => None,
        }
    };
    match op {
        ServerOp::Flags { folder, uid, flag, on } => {
            if let Some(body) = set_flag(flag, *on) {
                g.call("PATCH", &format!("/v1.0/me/messages/{}", enc(&id_of(folder, *uid)?)), Some(&body)).await?;
            }
        }
        ServerOp::FlagsMany { folder, uids, flag, on } => {
            if let Some(body) = set_flag(flag, *on) {
                for uid in uids {
                    g.call("PATCH", &format!("/v1.0/me/messages/{}", enc(&id_of(folder, *uid)?)), Some(&body)).await?;
                }
            }
        }
        ServerOp::Move { folder, uid, target } => {
            let id = id_of(folder, *uid)?;
            g.call("POST", &format!("/v1.0/me/messages/{}/move", enc(&id)), Some(&json!({ "destinationId": target }))).await?;
        }
        ServerOp::Expunge { folder, uid } => {
            g.call("POST", &format!("/v1.0/me/messages/{}/permanentDelete", enc(&id_of(folder, *uid)?)), None).await?;
        }
        ServerOp::ExpungeMany { folder, uids } => {
            for uid in uids {
                g.call("POST", &format!("/v1.0/me/messages/{}/permanentDelete", enc(&id_of(folder, *uid)?)), None).await?;
            }
        }
        ServerOp::FindByMessageId { message_id, then } => {
            let folder = match then.as_ref() {
                ServerOp::Flags { folder, .. } | ServerOp::Move { folder, .. } | ServerOp::Expunge { folder, .. } => folder.clone(),
                other => return Err(GraphRejected(format!("can't find a message for {}", other.describe())).into()),
            };
            let quoted = format!("<{}>", message_id.trim_start_matches('<').trim_end_matches('>')).replace('\'', "''");
            let v = g
                .call(
                    "GET",
                    &format!("/v1.0/me/mailFolders/{}/messages?$select=id&$filter=internetMessageId%20eq%20'{}'", enc(&folder), urlencode(&quoted)),
                    None,
                )
                .await?;
            let id = v["value"][0]["id"].as_str().ok_or_else(|| GraphRejected("the message isn't in that folder".into()))?;
            Box::pin(run_addressed(shared, then, Some(id.to_string()))).await?;
        }
        ServerOp::Append { folder, raw } => {
            // A message from its MIME (base64, as the op has it).
            g.request("POST", &format!("/v1.0/me/mailFolders/{}/messages", enc(folder)), Some(("text/plain", raw))).await?;
        }
        ServerOp::Graph { .. } | ServerOp::GraphReport { .. } => super::run_graph_op(shared, op).await?,
        ServerOp::Labels { .. } | ServerOp::Find { .. } => tracing::warn!("graph mail: {} is Gmail's; skipped", op.describe()),
    }
    Ok(())
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_graph_message_as_a_header_record() {
        let m = json!({
            "id": "AAkALg-1",
            "subject": "Lunch tomorrow?",
            "from": { "emailAddress": { "name": "Jane Doe", "address": "jane.doe@example.com" } },
            "toRecipients": [{ "emailAddress": { "name": "John Doe", "address": "john.doe@example.com" } }],
            "ccRecipients": [{ "emailAddress": { "name": "team@example.org", "address": "team@example.org" } }],
            "receivedDateTime": "2026-12-01T09:30:00Z",
            "isRead": false,
            "isDraft": false,
            "flag": { "flagStatus": "flagged" },
            "hasAttachments": true,
            "internetMessageId": "<abc@example.com>"
        });
        let r = record(&m, 7);
        assert_eq!((r.uid, r.email_id.as_deref(), r.message_id.as_deref()), (7, Some("AAkALg-1"), Some("abc@example.com")));
        assert_eq!((r.from_name.as_str(), r.from_addr.as_str()), ("Jane Doe", "jane.doe@example.com"));
        assert_eq!(r.to_addrs, "John Doe <john.doe@example.com>, team@example.org");
        assert_eq!(r.date, 1_796_117_400);
        assert_eq!(r.flags, flags::FLAGGED);
        assert!(r.has_attachments);
        assert_eq!(flags_of(&json!({ "isRead": true, "isDraft": true })), flags::SEEN | flags::DRAFT);
    }

    #[test]
    fn paths_and_roles() {
        assert_eq!(path_of("https://graph.microsoft.com/v1.0/me/mailFolders/x/messages/delta?$deltatoken=1"), "/v1.0/me/mailFolders/x/messages/delta?$deltatoken=1");
        assert_eq!(enc("a/b+c="), "a%2Fb%2Bc%3D");
        assert_eq!(role_of("deleteditems"), Some(FolderRole::Trash));
        assert_eq!(role_of("conversationhistory"), None);
        assert_eq!(urlencode("<a@b.c>"), "%3Ca%40b.c%3E");
    }

    #[test]
    fn graph_folders_replace_the_imap_ones() {
        use crate::model::Provider;
        let dir = std::env::temp_dir().join(format!("mail-core-graph-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let acct = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        let f = |raw: &str, name: &str, role| ListedFolder { raw_name: raw.into(), path: vec![name.into()], role, selectable: true };
        store.sync_folder_list(acct.id, &[f("INBOX", "INBOX", Some(FolderRole::Inbox)), f("Sent", "Sent", Some(FolderRole::Sent))]).unwrap();
        store.sync_complete_folder_list(acct.id, &[f("AAMk1", "Inbox", Some(FolderRole::Inbox)), f("AAMk2", "Sent Items", Some(FolderRole::Sent))]).unwrap();
        let raw: Vec<String> = store.folders(acct.id).unwrap().into_iter().map(|f| f.raw_name).collect();
        assert_eq!(raw.len(), 2, "the IMAP folders are gone: {raw:?}");
        // Without an Inbox it isn't trusted: nothing removed.
        store.sync_complete_folder_list(acct.id, &[f("AAMk2", "Sent Items", Some(FolderRole::Sent))]).unwrap();
        assert_eq!(store.folders(acct.id).unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn made_up_uids_go_up_and_are_never_reused() {
        let dir = std::env::temp_dir().join(format!("mail-core-graph-ids-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        ensure_tables(&store).unwrap();
        assert_eq!(allocate(&store, 1, &["a", "b"]).unwrap(), [1, 2]);
        assert_eq!(uid_of(&store, 1, "b").unwrap(), Some(2));
        assert_eq!(graph_id_of(&store, 1, 1).unwrap().as_deref(), Some("a"));
        forget_uids(&store, 1, &[2]).unwrap();
        assert_eq!(allocate(&store, 1, &["c"]).unwrap(), [3], "2 isn't given again");
        assert_eq!(allocate(&store, 2, &["a"]).unwrap(), [1], "each folder its own");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
