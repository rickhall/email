//! A Microsoft account's mail through Microsoft Graph instead of IMAP: for a mailbox Microsoft
//! won't open over IMAP ("User is authenticated but not connected", #77). The second
//! [`MailService`]: the sync tasks drive it as they drive IMAP.
//!
//! On for an account that allows Graph (`Account::graph`) and has chosen it for its mail
//! (`Account::mail_graph`). Through Graph:
//! - **Folders** are named by their Graph ids (`raw_name`), which don't change when a folder
//!   is renamed or moved. Their roles come from Graph's well-known names (inbox, sentitems…).
//!   The listing is complete (`MailService::lists_every_folder`).
//! - **Messages** are addressed by their immutable Graph id (`entries.remote_id`), which a
//!   message keeps when it moves.
//!   Their In-Reply-To and References, which put them in their conversations, and their size
//!   come as Exchange's own properties (`fields`), which the delta won't bring: a first listing
//!   reads them from the folder's list before the delta's pages, and new mail asks for them
//!   message by message. A listing brings the messages it already has too, so one stored
//!   without them gets them (`GraphService::relist_once`).
//! - **A folder's sync** is Graph's delta query. The first listing (or one after the delta link
//!   expired) goes through every page on one session, newest 100 first; at its end the
//!   messages it didn't bring are removed and the delta link is kept (`folders.delta_link`),
//!   and from then on each step brings what changed. The pages of a first listing aren't kept:
//!   one broken off starts again, so a message is never removed for missing from half a
//!   listing.
//! - **Polling:** Graph tells of no changes on its own (`pushes` is false). Each pass of the
//!   headers task asks the Inbox for its changes; another folder is asked when its counts in
//!   the folder listing differ from what's stored, or every `QUIET_RECHECK` (flag changes
//!   elsewhere don't change the counts).
//! - **Bodies** come whole (`$value`, the MIME); the sync stores them without their
//!   attachments, as for IMAP (`partial::strip_local`), and an attachment opened later comes
//!   out of the whole message again (`partial::section_content`).
//! - **Actions** are Graph's: PATCH for read and flagged, POST move, permanentDelete. A
//!   message already gone counts as done, so an action tried again after a broken connection
//!   doesn't fail on what went through the first time.
//!
//! Sending goes through Graph too (`send_task`). Tags and snooze go through Graph as before
//! (`crate::graph`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use futures::future::BoxFuture;
use serde_json::{Value, json};

use super::service::{Address, Fetched, FolderMoved, MailService, MailSession, OpenFolder};
use super::{FolderCtx, PartRequest, Progress, Step};
use crate::graph::{DeltaExpired, Graph, GraphGone, GraphRejected};
use crate::imap::Activity;
use crate::model::{FolderRole, flags};
use crate::store::{AddressKind, FlagChange, FolderSyncState, HeaderRecord, ListedFolder};

/// What's asked for each message: enough for the list.
const SELECT: &str = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,isDraft,flag,hasAttachments,internetMessageId";
/// Exchange's properties for what the list's fields lack (Graph has no field for them): the
/// In-Reply-To and References headers, which put a message in its conversation, and its size.
const IN_REPLY_TO: &str = "String 0x1042";
const REFERENCES: &str = "String 0x1039";
const SIZE: &str = "Integer 0x0E08";
fn expand() -> String {
    let expand = format!("singleValueExtendedProperties($filter=id eq '{IN_REPLY_TO}' or id eq '{REFERENCES}' or id eq '{SIZE}')");
    format!("$expand={}", urlencode(&expand))
}
/// [`SELECT`] and those properties, for a list's query (not the delta's: see [`delta_fields`]).
fn fields() -> String {
    format!("$select={SELECT}&{}", expand())
}
/// The delta's: [`SELECT`] alone. Documented as taking `$expand`, the delta refuses these
/// properties ("Parsing OData Select and Expand failed"), so they come from the folder's list
/// ([`props_fields`]) in a first listing, and message by message for new mail.
fn delta_fields() -> String {
    format!("$select={SELECT}")
}
/// Those properties alone, by message id.
fn props_fields() -> String {
    format!("$select=id&{}", expand())
}
/// Pages (of up to 200 messages) of one folder per step: a big folder doesn't hold up the
/// others for long.
const PAGES_PER_STEP: usize = 10;
/// A folder other than the Inbox whose counts haven't changed is asked for its changes this
/// often anyway: flags changed elsewhere don't change the counts.
const QUIET_RECHECK: Duration = Duration::from_secs(10 * 60);
const ROOT: &str = "/v1.0/me/mailFolders";

/// Outlook's own folders, by their well-known names, left out of the listing with what's in
/// them, as Exchange's IMAP leaves them out, so an account's folders are the same either way:
/// the Outbox (Outlook's, while it sends; Email has its own), Sync Issues (Outlook's logs; its
/// Conflicts, Local Failures and Server Failures are in it), and Conversation History (chat
/// logs).
const HIDDEN: [&str; 3] = ["outbox", "syncissues", "conversationhistory"];

/// A folder of a listing page (`f`) under `parent`'s path: itself, and whether it has folders
/// in it to list. `None`: one of [`HIDDEN`], and nothing in it is listed either.
fn listed_folder(f: &Value, parent: &[String], roles: &HashMap<String, FolderRole>, hidden: &HashSet<String>) -> Option<(ListedFolder, bool)> {
    let id = f["id"].as_str()?;
    if hidden.contains(id) {
        return None;
    }
    let mut path = parent.to_vec();
    path.push(f["displayName"].as_str().unwrap_or("?").to_string());
    let children = f["childFolderCount"].as_u64().unwrap_or(0) > 0;
    Some((ListedFolder { raw_name: id.to_string(), path, role: roles.get(id).copied(), selectable: true }, children))
}

/// Through Graph (see the module).
pub struct GraphService {
    /// The account's address, for the log.
    pub email: String,
    pub graph: Arc<Graph>,
    known: Arc<Known>,
}

/// What the sessions of one account share.
#[derive(Default)]
struct Known {
    /// The well-known folders' ids, by role, and those of Outlook's own left out of the
    /// listing ([`HIDDEN`]) (asked once).
    roles: Mutex<Option<(HashMap<String, FolderRole>, HashSet<String>)>>,
    /// Each folder's (total, unread) in the latest listing, by Graph id.
    counts: Mutex<HashMap<String, (u32, u32)>>,
    /// When each folder (by id) was last asked for its changes.
    asked: Mutex<HashMap<i64, Instant>>,
}

impl GraphService {
    /// Listings before this build didn't ask for what puts a message in its conversation
    /// (`fields`): an account's folders are listed again once, to fill it in.
    pub fn relist_once(store: &crate::store::Store, account_id: i64) -> Result<()> {
        let key = format!("graph.fields.{account_id}");
        if !store.choice(&key, false)? {
            store.relist_folders(account_id)?;
            store.set_choice(&key, true)?;
        }
        Ok(())
    }

    pub fn new(email: String, graph: Arc<Graph>) -> GraphService {
        GraphService { email, graph, known: Arc::default() }
    }
}

impl MailService for GraphService {
    fn connect(&self) -> BoxFuture<'_, Result<Box<dyn MailSession>>> {
        Box::pin(async move {
            let activity = Activity::default();
            // Signed in, and allowed to read the mailbox.
            self.graph.call_tracked("GET", &format!("{ROOT}/inbox?$select=id"), None, &activity).await?;
            tracing::debug!(account = self.email, "mail through Microsoft Graph");
            Ok(Box::new(GraphSession { graph: self.graph.clone(), known: self.known.clone(), activity, listings: HashMap::new() })
                as Box<dyn MailSession>)
        })
    }

    fn addressing(&self) -> AddressKind {
        AddressKind::RemoteId
    }

    fn lists_every_folder(&self) -> bool {
        true
    }
}

/// A folder's first listing, under way on this session: the next page, and the ids seen.
struct Listing {
    next: String,
    seen: HashSet<String>,
    /// The folder's list of Exchange's properties (`props_fields`), read before the delta's
    /// pages: its next page, until it's done.
    props_next: Option<String>,
    /// Those properties by message id (`singleValueExtendedProperties`), for the delta's
    /// messages, which come without them.
    props: HashMap<String, Value>,
}

pub struct GraphSession {
    graph: Arc<Graph>,
    known: Arc<Known>,
    /// Each request records here as its answer arrives (for the stall timeouts).
    activity: Activity,
    /// First listings under way, by folder id.
    listings: HashMap<i64, Listing>,
}

impl GraphSession {
    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        self.graph.call_tracked(method, path, body, &self.activity).await
    }

    async fn get_all(&self, first: &str) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        let mut next = Some(first.to_string());
        while let Some(path) = next.take() {
            let v = self.call("GET", &path, None).await?;
            out.extend(v["value"].as_array().cloned().unwrap_or_default());
            next = v["@odata.nextLink"].as_str().map(path_of);
        }
        Ok(out)
    }

    /// The well-known folders' ids: (by role, left out).
    async fn roles(&self) -> Result<(HashMap<String, FolderRole>, HashSet<String>)> {
        if let Some(r) = self.known.roles.lock().unwrap().clone() {
            return Ok(r);
        }
        let mut out = HashMap::new();
        let mut hidden = HashSet::new();
        for name in ["inbox", "sentitems", "drafts", "deleteditems", "junkemail", "archive"].into_iter().chain(HIDDEN) {
            match self.call("GET", &format!("{ROOT}/{name}?$select=id"), None).await {
                Ok(v) => {
                    let Some(id) = v["id"].as_str() else { continue };
                    if let Some(role) = role_of(name) {
                        out.insert(id.to_string(), role);
                    } else {
                        hidden.insert(id.to_string());
                    }
                }
                // A mailbox without an Archive folder, say.
                Err(e) if e.is::<GraphRejected>() => {}
                Err(e) => return Err(e),
            }
        }
        *self.known.roles.lock().unwrap() = Some((out.clone(), hidden.clone()));
        Ok((out, hidden))
    }

    /// The message's whole MIME.
    async fn raw(&self, id: &str) -> Result<Vec<u8>> {
        self.graph.request("GET", &format!("/v1.0/me/messages/{}/$value", enc(id)), None, &self.activity).await
    }

    /// One queued command (see `actions::ServerOp`); `found` is the message's id when
    /// `FindByMessageId` looked it up.
    async fn run(&self, op: &crate::actions::ServerOp, found: Option<String>) -> Result<()> {
        use crate::actions::ServerOp;
        let id = |at: &crate::actions::Remote| -> Result<String> {
            if let Some(id) = &found {
                return Ok(id.clone());
            }
            at.id().map(str::to_string).ok_or_else(|| GraphRejected("Microsoft Graph can't find a message by its IMAP UID".into()).into())
        };
        match op {
            ServerOp::Flags { at, flag, on, .. } => {
                if let Some(body) = flag_patch(flag, *on) {
                    gone_is_done(self.call("PATCH", &format!("/v1.0/me/messages/{}", enc(&id(at)?)), Some(&body)).await)?;
                }
            }
            ServerOp::FlagsMany { at, flag, on, .. } => {
                if let Some(body) = flag_patch(flag, *on) {
                    let mut failed = Vec::new();
                    for at in at {
                        let r = self.call("PATCH", &format!("/v1.0/me/messages/{}", enc(&id(at)?)), Some(&body)).await;
                        each(gone_is_done(r), &mut failed)?;
                    }
                    refused(failed, at.len())?;
                }
            }
            ServerOp::Move { at, target, .. } => {
                self.call("POST", &format!("/v1.0/me/messages/{}/move", enc(&id(at)?)), Some(&json!({ "destinationId": target }))).await?;
            }
            ServerOp::Expunge { at, .. } => {
                gone_is_done(self.call("POST", &format!("/v1.0/me/messages/{}/permanentDelete", enc(&id(at)?)), None).await)?;
            }
            ServerOp::ExpungeMany { at, .. } => {
                let mut failed = Vec::new();
                for at in at {
                    let r = self.call("POST", &format!("/v1.0/me/messages/{}/permanentDelete", enc(&id(at)?)), None).await;
                    each(gone_is_done(r), &mut failed)?;
                }
                refused(failed, at.len())?;
            }
            ServerOp::FindByMessageId { message_id, then } => {
                let folder = match then.as_ref() {
                    ServerOp::Flags { folder, .. }
                    | ServerOp::Move { folder, .. }
                    | ServerOp::Expunge { folder, .. }
                    | ServerOp::Labels { folder, .. } => folder.clone(),
                    other => return Err(GraphRejected(format!("can't find a message for {}", other.describe())).into()),
                };
                let quoted = format!("'<{}>'", message_id.trim_start_matches('<').trim_end_matches('>').replace('\'', "''"));
                let path = format!("{ROOT}/{}/messages?$select=id&$filter=internetMessageId%20eq%20{}", enc(&folder), urlencode(&quoted));
                let v = self.call("GET", &path, None).await?;
                let found = v["value"][0]["id"].as_str().ok_or_else(|| GraphRejected("the message isn't in that folder".into()))?;
                Box::pin(self.run(then, Some(found.to_string()))).await?;
            }
            ServerOp::Append { folder, raw } => {
                // Graph makes a draft of a message it's given: right for Drafts only (and
                // Microsoft files sent mail in Sent Items itself).
                if self.roles().await?.0.get(folder) != Some(&FolderRole::Drafts) {
                    return Err(GraphRejected("Microsoft Graph can only add a message to Drafts".into()).into());
                }
                self.graph
                    .request("POST", &format!("{ROOT}/{}/messages", enc(folder)), Some(("text/plain", raw)), &self.activity)
                    .await?;
            }
            // Sent to Graph by the outbox itself (`run_graph_op`).
            ServerOp::Graph { .. } | ServerOp::GraphReport { .. } => {
                return Err(GraphRejected(format!("{} isn't for the mail session", op.describe())).into());
            }
            ServerOp::Labels { .. } | ServerOp::Find { .. } => {
                return Err(GraphRejected(format!("{} is Gmail's", op.describe())).into());
            }
        }
        Ok(())
    }
}

/// The answer of a GET, for one folder's sync: a session's, or a test's.
trait Pages: Send {
    fn get<'a>(&'a mut self, path: &'a str) -> BoxFuture<'a, Result<Value>>;
}

impl Pages for GraphSession {
    fn get<'a>(&'a mut self, path: &'a str) -> BoxFuture<'a, Result<Value>> {
        Box::pin(self.call("GET", path, None))
    }
}

impl MailSession for GraphSession {
    fn activity(&self) -> Activity {
        self.activity.clone()
    }

    fn gmail(&self) -> bool {
        false
    }

    fn pushes(&self) -> bool {
        false
    }

    fn noop(&mut self) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move { self.call("GET", &format!("{ROOT}/inbox?$select=id"), None).await.map(|_| ()) })
    }

    fn logout(self: Box<Self>) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }

    fn prepare<'a>(&'a mut self, _folder: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async { Ok(()) })
    }

    fn list_folders(&mut self) -> BoxFuture<'_, Result<Vec<ListedFolder>>> {
        Box::pin(async move {
            let (roles, hidden) = self.roles().await?;
            // Depth first. An error anywhere fails the whole listing: a partial one would remove
            // the folders missing from it, and their mail.
            let mut out = Vec::new();
            let mut counts = HashMap::new();
            let mut todo: Vec<(String, Vec<String>)> = vec![(format!("{ROOT}?$top=100&includeHiddenFolders=false"), Vec::new())];
            while let Some((path, parent)) = todo.pop() {
                for f in self.get_all(&path).await? {
                    let Some((folder, children)) = listed_folder(&f, &parent, &roles, &hidden) else { continue };
                    if children {
                        todo.push((format!("{ROOT}/{}/childFolders?$top=100", enc(&folder.raw_name)), folder.path.clone()));
                    }
                    counts.insert(folder.raw_name.clone(), counts_of(&f));
                    out.push(folder);
                }
            }
            *self.known.counts.lock().unwrap() = counts;
            Ok(out)
        })
    }

    fn counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        Box::pin(async move {
            let v = self.call("GET", &format!("{ROOT}/{}?$select=totalItemCount,unreadItemCount", enc(folder)), None).await?;
            Ok(counts_of(&v))
        })
    }

    fn open_counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        self.counts(folder)
    }

    fn create_folder<'a>(&'a mut self, parent: Option<&'a str>, name: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            let path = match parent {
                Some(p) => format!("{ROOT}/{}/childFolders", enc(p)),
                None => ROOT.to_string(),
            };
            let v = self.call("POST", &path, Some(&json!({ "displayName": name }))).await?;
            v["id"].as_str().map(str::to_string).ok_or_else(|| anyhow!("Microsoft Graph made the folder but didn't say its id"))
        })
    }

    fn rename_folder<'a>(
        &'a mut self,
        raw: &'a str,
        _subfolders: &'a [String],
        name: &'a str,
    ) -> BoxFuture<'a, Result<(String, String)>> {
        // Folders are named by their ids, which a rename keeps (and so do their subfolders').
        Box::pin(async move {
            self.call("PATCH", &format!("{ROOT}/{}", enc(raw)), Some(&json!({ "displayName": name }))).await?;
            Ok((raw.to_string(), "/".to_string()))
        })
    }

    fn move_folder<'a>(
        &'a mut self,
        raw: &'a str,
        _subfolders: &'a [String],
        to: Option<&'a str>,
        name: &'a str,
    ) -> BoxFuture<'a, Result<FolderMoved>> {
        Box::pin(async move {
            let body = json!({ "destinationId": to.unwrap_or("msgfolderroot") });
            let moved = match self.call("POST", &format!("{ROOT}/{}/move", enc(raw)), Some(&body)).await {
                Ok(v) => v,
                Err(e) if e.is::<GraphRejected>() => return Ok(FolderMoved::CantGoThere(e)),
                Err(e) => return Err(e),
            };
            let id = moved["id"].as_str().unwrap_or(raw).to_string();
            if moved["displayName"].as_str() != Some(name) {
                self.call("PATCH", &format!("{ROOT}/{}", enc(&id)), Some(&json!({ "displayName": name }))).await?;
            }
            Ok(FolderMoved::Moved { raw: id, sep: "/".to_string() })
        })
    }

    fn delete_folder<'a>(&'a mut self, raw: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { gone_is_done(self.call("DELETE", &format!("{ROOT}/{}", enc(raw)), None).await) })
    }

    fn move_all<'a>(&'a mut self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let ids = self.get_all(&format!("{ROOT}/{}/messages?$select=id&$top=200", enc(from))).await?;
            for m in ids {
                let Some(id) = m["id"].as_str() else { continue };
                let r = self.call("POST", &format!("/v1.0/me/messages/{}/move", enc(id)), Some(&json!({ "destinationId": to }))).await;
                gone_is_done(r)?;
            }
            Ok(())
        })
    }

    fn sync_step<'a>(&'a mut self, ctx: &'a FolderCtx<'a>) -> BoxFuture<'a, Result<Step>> {
        Box::pin(async move {
            let known = self.known.clone();
            let mut listings = std::mem::take(&mut self.listings);
            let r = known_step(self, &mut listings, &known, ctx).await;
            self.listings = listings;
            r
        })
    }

    fn fetch_messages<'a>(&'a mut self, folder: &'a str, at: &'a [Address], _whole: bool) -> BoxFuture<'a, Result<Vec<Fetched>>> {
        // Whole: the sync leaves out the attachments as it stores them.
        Box::pin(async move {
            Ok(self.fetch_whole(folder, at).await?.into_iter().map(|(at, raw)| Fetched { at, raw, omitted: None }).collect())
        })
    }

    fn fetch_whole<'a>(&'a mut self, _folder: &'a str, at: &'a [Address]) -> BoxFuture<'a, Result<Vec<(Address, Vec<u8>)>>> {
        Box::pin(async move {
            let mut out = Vec::new();
            for a in at {
                let Address::Remote(id) = a else { continue };
                match self.raw(id).await {
                    Ok(raw) => out.push((a.clone(), raw)),
                    // Gone meanwhile: not there, as an IMAP server leaves out a UID it no
                    // longer has.
                    Err(e) if e.is::<GraphRejected>() => tracing::debug!("message gone from Microsoft Graph: {e:#}"),
                    Err(e) => return Err(e),
                }
            }
            Ok(out)
        })
    }

    fn fetch_part<'a>(&'a mut self, _folder: &'a str, at: &'a Address, req: &'a PartRequest) -> BoxFuture<'a, Result<Vec<u8>>> {
        Box::pin(async move {
            let Address::Remote(id) = at else { return Err(anyhow!("Microsoft Graph can't find a message by its IMAP UID")) };
            let section = req.section.as_deref().ok_or_else(|| anyhow!("this attachment can only come with the whole message"))?;
            let raw = self.raw(id).await?;
            crate::partial::section_content(&raw, section).ok_or_else(|| anyhow!("the attachment isn't in the message on the server anymore"))
        })
    }

    fn run_op<'a>(&'a mut self, op: &'a crate::actions::ServerOp) -> BoxFuture<'a, Result<()>> {
        Box::pin(self.run(op, None))
    }

    fn open_folder<'a>(&'a mut self, _folder: &'a str) -> BoxFuture<'a, Result<OpenFolder>> {
        Box::pin(async { Err(anyhow!("Microsoft Graph doesn't tell of changes as they happen")) })
    }

    fn watch<'a>(
        &'a mut self,
        _stop: BoxFuture<'a, Result<()>>,
        _watching: Box<dyn FnOnce() + Send + 'a>,
    ) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async { Err(anyhow!("Microsoft Graph doesn't tell of changes as they happen")) })
    }
}

// ------------------------------------------------------------- one folder's sync

/// [`step`] with the account's bookkeeping: the folder's counts in the latest listing, and when
/// Graph last brought it up to date (kept only when this step did).
async fn known_step(pages: &mut dyn Pages, listings: &mut HashMap<i64, Listing>, known: &Known, ctx: &FolderCtx<'_>) -> Result<Step> {
    let server = known.counts.lock().unwrap().get(&ctx.folder.raw_name).copied();
    let before = known.asked.lock().unwrap().get(&ctx.folder.id).copied();
    let mut asked = before;
    let r = step(pages, listings, ctx, server, &mut asked).await;
    if let (Some(t), true) = (asked, asked != before) {
        known.asked.lock().unwrap().insert(ctx.folder.id, t);
    }
    r
}

/// One step of `ctx.folder` (see the module). `server`: its (total, unread) in the latest
/// listing; `asked`: when Graph last brought it up to date, set anew when this step does
/// (not when it skips a quiet folder).
async fn step(
    pages: &mut dyn Pages,
    listings: &mut HashMap<i64, Listing>,
    ctx: &FolderCtx<'_>,
    server: Option<(u32, u32)>,
    asked: &mut Option<Instant>,
) -> Result<Step> {
    let store = ctx.store;
    let folder = ctx.folder;
    let synced = store.folder_sync_state(folder.id)?.complete;
    let link = store.delta_link(folder.id)?;
    if let (true, Some(link), false) = (synced, link, listings.contains_key(&folder.id)) {
        // Quiet: its counts are what's stored, and it was asked not long ago.
        let quiet = folder.role != Some(FolderRole::Inbox)
            && server.is_some_and(|s| s == store.local_counts(folder.id).unwrap_or_default())
            && asked.is_some_and(|t: Instant| t.elapsed() < QUIET_RECHECK);
        if ctx.first_in_pass && quiet {
            return Ok(Step::Done);
        }
        let r = changes(pages, ctx, link).await;
        if matches!(r, Ok(Step::Done)) {
            *asked = Some(Instant::now());
        }
        return r;
    }
    let r = first_listing(pages, listings, ctx, server).await;
    if matches!(r, Ok(Step::Done)) {
        *asked = Some(Instant::now());
    }
    r
}

/// What changed since `link`: up to `PAGES_PER_STEP` pages, each page's link kept as it's
/// stored (taken up again after a break, nothing removed but what Graph says went).
async fn changes(pages: &mut dyn Pages, ctx: &FolderCtx<'_>, link: String) -> Result<Step> {
    let store = ctx.store;
    let id = ctx.folder.id;
    let mut path = path_of(&link);
    let mut known: HashSet<String> = store.local_remote_ids(id)?.into_iter().collect();
    for _ in 0..PAGES_PER_STEP {
        let v = match pages.get(&path).await {
            Ok(v) => v,
            Err(e) if e.is::<DeltaExpired>() => {
                tracing::info!(folder = ctx.folder.raw_name, "delta link expired; listing the folder again");
                store.set_delta_link(id, None)?;
                store.set_folder_sync_state(id, &FolderSyncState { complete: false, ..store.folder_sync_state(id)? })?;
                return Ok(Step::More);
            }
            Err(e) => return Err(e),
        };
        // New messages' properties, one by one (the delta doesn't bring them; few at a time).
        let mut props = HashMap::new();
        for m in page_of(&v) {
            let Some(mid) = m["id"].as_str() else { continue };
            if m.get("@removed").is_some() || known.contains(mid) {
                continue;
            }
            match pages.get(&format!("/v1.0/me/messages/{}?{}", enc(mid), props_fields())).await {
                Ok(p) => {
                    if let Some(p) = p.get("singleValueExtendedProperties") {
                        props.insert(mid.to_string(), p.clone());
                    }
                }
                // Gone meanwhile (the next changes say so), or refused: it comes without them.
                Err(e) if e.is::<GraphRejected>() => tracing::debug!("no conversation headers for a new message: {e:#}"),
                Err(e) => return Err(e),
            }
        }
        apply(ctx, &with_props(page_of(&v), &props), &mut known, true, None)?;
        if let Some(next) = v["@odata.nextLink"].as_str() {
            store.set_delta_link(id, Some(next))?;
            path = path_of(next);
        } else if let Some(done) = v["@odata.deltaLink"].as_str() {
            store.set_delta_link(id, Some(done))?;
            return Ok(Step::Done);
        } else {
            return Err(anyhow!("Microsoft Graph's answer had no next page and no delta link"));
        }
    }
    Ok(Step::More)
}

/// Every message of the folder, by pages over steps on this session, then the messages it
/// didn't bring removed, and the delta link kept.
async fn first_listing(
    pages: &mut dyn Pages,
    listings: &mut HashMap<i64, Listing>,
    ctx: &FolderCtx<'_>,
    server: Option<(u32, u32)>,
) -> Result<Step> {
    let store = ctx.store;
    let folder = ctx.folder;
    let raw = enc(&folder.raw_name);
    let mut known = store.local_remote_ids(folder.id)?.into_iter().collect();
    if !listings.contains_key(&folder.id) {
        // The newest first, so a big folder shows its recent mail at once; the delta brings
        // them again, already known. Only the delta's pages count as seen: one of these deleted
        // or moved before the delta starts is in neither its listing nor its later changes, so
        // the cleanup at the end must be free to remove it.
        let v = pages.get(&format!("{ROOT}/{raw}/messages?$top=100&$orderby=receivedDateTime%20desc&{}", fields())).await?;
        apply(ctx, page_of(&v), &mut known, false, None)?;
        listings.insert(
            folder.id,
            Listing {
                next: format!("{ROOT}/{raw}/messages/delta?{}", delta_fields()),
                seen: HashSet::new(),
                props_next: Some(format!("{ROOT}/{raw}/messages?$top=1000&{}", props_fields())),
                props: HashMap::new(),
            },
        );
    }
    let total = server.map_or(0, |s| s.0 as u64);
    for _ in 0..PAGES_PER_STEP {
        let listing = listings.get_mut(&folder.id).expect("listing under way");
        if let Some(path) = listing.props_next.take() {
            let v = match pages.get(&path).await {
                Ok(v) => v,
                // Refused: the messages come without them, rather than not at all.
                Err(e) if e.is::<GraphRejected>() => {
                    tracing::warn!(folder = folder.raw_name, "Microsoft Graph refused the conversation headers: {e:#}");
                    continue;
                }
                Err(e) => {
                    listings.remove(&folder.id);
                    return Err(e);
                }
            };
            for m in page_of(&v) {
                if let (Some(id), Some(p)) = (m["id"].as_str(), m.get("singleValueExtendedProperties")) {
                    listing.props.insert(id.to_string(), p.clone());
                }
            }
            listing.props_next = v["@odata.nextLink"].as_str().map(path_of);
            continue;
        }
        let v = match pages.get(&listing.next).await {
            Ok(v) => v,
            Err(e) => {
                // Whatever went wrong, the listing starts again: its pages can't be trusted to
                // follow on from here.
                listings.remove(&folder.id);
                return Err(e);
            }
        };
        let page = with_props(page_of(&v), &listing.props);
        apply(ctx, &page, &mut known, false, Some(&mut listing.seen))?;
        (ctx.report)(Progress::Headers { folder_id: folder.id, done: listing.seen.len() as u64, total });
        if let Some(next) = v["@odata.nextLink"].as_str() {
            listing.next = path_of(next);
        } else if let Some(done) = v["@odata.deltaLink"].as_str() {
            let listing = listings.remove(&folder.id).expect("listing under way");
            let stale: Vec<String> = store.local_remote_ids(folder.id)?.into_iter().filter(|id| !listing.seen.contains(id)).collect();
            if !stale.is_empty() {
                tracing::info!(folder = folder.raw_name, n = stale.len(), "no longer on the server");
                store.remove_remote_ids(folder.id, &stale)?;
                (ctx.report)(Progress::Changed(vec![folder.id]));
            }
            store.set_delta_link(folder.id, Some(done))?;
            store.set_folder_sync_state(folder.id, &FolderSyncState { complete: true, ..store.folder_sync_state(folder.id)? })?;
            return Ok(Step::Done);
        } else {
            listings.remove(&folder.id);
            return Err(anyhow!("Microsoft Graph's answer had no next page and no delta link"));
        }
    }
    Ok(Step::More)
}

/// A page's messages with their properties from `props` (by id) where they came without.
fn with_props(page: &[Value], props: &HashMap<String, Value>) -> Vec<Value> {
    page.iter()
        .map(|m| match (m.get("singleValueExtendedProperties"), m["id"].as_str().and_then(|id| props.get(id))) {
            (None, Some(p)) => {
                let mut m = m.clone();
                m["singleValueExtendedProperties"] = p.clone();
                m
            }
            _ => m.clone(),
        })
        .collect()
}

fn page_of(v: &Value) -> &[Value] {
    v["value"].as_array().map(Vec::as_slice).unwrap_or(&[])
}

/// One page of messages into the store: new ones, changed flags, removed ones. `known`: the
/// folder's stored ids, kept up to date. `incremental`: changes since a complete listing (new
/// unread mail is news). `seen` collects the ids a first listing brought.
fn apply(
    ctx: &FolderCtx<'_>,
    page: &[Value],
    known: &mut HashSet<String>,
    incremental: bool,
    mut seen: Option<&mut HashSet<String>>,
) -> Result<()> {
    let store = ctx.store;
    let folder_id = ctx.folder.id;
    let mut fresh: Vec<HeaderRecord> = Vec::new();
    let mut changes = Vec::new();
    let mut gone = Vec::new();
    for m in page {
        let Some(id) = m["id"].as_str() else { continue };
        if m.get("@removed").is_some() {
            if known.contains(id) {
                gone.push(id.to_string());
            }
            continue;
        }
        if let Some(seen) = seen.as_deref_mut() {
            seen.insert(id.to_string());
        }
        if known.contains(id) && incremental {
            changes.push(FlagChange { uid: 0, remote_id: Some(id.to_string()), flags: flags_of(m), keywords: Vec::new(), labels: None });
        } else if fresh.iter().all(|r| r.remote_id.as_deref() != Some(id)) {
            fresh.push(record(m));
        }
    }
    let none = HashMap::new();
    let mut changed = store.upsert_headers_since(Some(ctx.epoch), ctx.account.id, folder_id, &fresh, &none)?;
    if !changes.is_empty() {
        changed.extend(store.update_flags_since(Some(ctx.epoch), folder_id, &changes, &none)?);
    }
    if !gone.is_empty() {
        store.remove_remote_ids(folder_id, &gone)?;
        for id in &gone {
            known.remove(id);
        }
        changed.push(folder_id);
    }
    // (A listing's records include those already known: see `upsert_headers`.)
    let new: Vec<&HeaderRecord> = fresh.iter().filter(|r| r.remote_id.as_ref().is_some_and(|id| !known.contains(id))).collect();
    if !new.is_empty() {
        changed.push(folder_id);
    }
    let new_unread: Vec<Address> =
        new.iter().filter(|r| r.flags & flags::SEEN == 0).filter_map(|r| r.remote_id.clone().map(Address::Remote)).collect();
    known.extend(fresh.iter().filter_map(|r| r.remote_id.clone()));
    if !changed.is_empty() {
        changed.sort_unstable();
        changed.dedup();
        (ctx.report)(Progress::Changed(changed));
    }
    if incremental && !new_unread.is_empty() {
        (ctx.report)(Progress::NewMail { folder_id, at: new_unread });
    }
    Ok(())
}

// ------------------------------------------------------------- Graph's JSON -> the store's

/// A path for a GET from a link Graph gave (nextLink, deltaLink): without the host.
fn path_of(link: &str) -> String {
    link.strip_prefix("https://graph.microsoft.com").unwrap_or(link).to_string()
}

/// A Graph id in a path: `/`, `+` and `=` (in some ids) escaped.
fn enc(id: &str) -> String {
    id.replace('/', "%2F").replace('+', "%2B").replace('=', "%3D")
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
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

fn counts_of(f: &Value) -> (u32, u32) {
    (f["totalItemCount"].as_u64().unwrap_or(0) as u32, f["unreadItemCount"].as_u64().unwrap_or(0) as u32)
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

/// The PATCH that sets an IMAP flag; None for one Graph doesn't keep.
fn flag_patch(flag: &str, on: bool) -> Option<Value> {
    match flag {
        "\\Seen" => Some(json!({ "isRead": on })),
        "\\Flagged" => Some(json!({ "flag": { "flagStatus": if on { "flagged" } else { "notFlagged" } } })),
        _ => None,
    }
}

/// A message that's no longer there (404) has had its change: deleted twice, or changed
/// after it went.
fn gone_is_done<T>(r: Result<T>) -> Result<()> {
    match r {
        Ok(_) => Ok(()),
        Err(e) if e.is::<GraphGone>() => Ok(()),
        Err(e) => Err(e),
    }
}

/// One message of many: a refusal is kept to report after the rest; anything else (the
/// connection) ends it, to be tried again.
fn each(r: Result<()>, failed: &mut Vec<anyhow::Error>) -> Result<()> {
    match r {
        Err(e) if e.is::<GraphRejected>() => {
            failed.push(e);
            Ok(())
        }
        other => other,
    }
}

fn refused(failed: Vec<anyhow::Error>, of: usize) -> Result<()> {
    match failed.into_iter().next() {
        None => Ok(()),
        Some(first) => Err(GraphRejected(format!("Microsoft Graph refused the change for some of {of} messages: {first:#}")).into()),
    }
}

fn addr(v: &Value) -> (String, String) {
    (v["emailAddress"]["name"].as_str().unwrap_or("").to_string(), v["emailAddress"]["address"].as_str().unwrap_or("").to_string())
}

/// One of the message's `singleValueExtendedProperties` (as `fields` asks for them) by its id,
/// which Graph may write otherwise ("Integer 0xe08" for "Integer 0x0E08").
fn property<'a>(m: &'a Value, id: &str) -> Option<&'a str> {
    let tag = |id: &str| -> Option<(String, u32)> {
        let (kind, hex) = id.trim().split_once(' ')?;
        let hex = hex.trim().strip_prefix("0x").or_else(|| hex.trim().strip_prefix("0X"))?;
        Some((kind.to_ascii_lowercase(), u32::from_str_radix(hex, 16).ok()?))
    };
    let want = tag(id)?;
    m["singleValueExtendedProperties"]
        .as_array()?
        .iter()
        .find(|p| p["id"].as_str().and_then(tag).as_ref() == Some(&want))?["value"]
        .as_str()
}

fn record(m: &Value) -> HeaderRecord {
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
    // An id that's really one of the message's addresses isn't one (as `mime::parse_header`).
    let own: HashSet<String> = [&m["from"]]
        .into_iter()
        .chain(["toRecipients", "ccRecipients"].iter().flat_map(|k| m[*k].as_array().into_iter().flatten()))
        .map(|r| addr(r).1.to_ascii_lowercase())
        .filter(|a| !a.is_empty())
        .collect();
    let ids = |prop: &str| property(m, prop).and_then(|v| crate::mime::stored_ids(v, &own));
    HeaderRecord {
        uid: 0,
        remote_id: m["id"].as_str().map(str::to_string),
        gm_msgid: None,
        email_id: None,
        gm_labels: None,
        keywords: Vec::new(),
        message_id: m["internetMessageId"].as_str().map(|s| s.trim().trim_start_matches('<').trim_end_matches('>').to_string()),
        original_message_id: None,
        in_reply_to: ids(IN_REPLY_TO),
        refs: ids(REFERENCES),
        subject: m["subject"].as_str().unwrap_or("").to_string(),
        from_name,
        from_addr,
        to_addrs,
        date,
        size: property(m, SIZE).and_then(|v| v.parse().ok()).unwrap_or(0),
        flags: flags_of(m),
        has_attachments: m["hasAttachments"].as_bool().unwrap_or(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outlooks_own_folders_are_left_out_with_what_is_in_them() {
        let roles = HashMap::from([("in".to_string(), FolderRole::Inbox)]);
        let hidden = HashSet::from(["sync".to_string()]);
        let page = |id: &str, name: &str, kids: u64| json!({ "id": id, "displayName": name, "childFolderCount": kids });
        let (inbox, kids) = listed_folder(&page("in", "Inbox", 1), &[], &roles, &hidden).unwrap();
        assert_eq!((inbox.raw_name.as_str(), inbox.role, kids), ("in", Some(FolderRole::Inbox), true));
        let (sub, _) = listed_folder(&page("a", "Projects", 0), &inbox.path, &roles, &hidden).unwrap();
        assert_eq!(sub.path, vec!["Inbox".to_string(), "Projects".to_string()]);
        // Sync Issues: not listed, so its three folders aren't asked for.
        assert!(listed_folder(&page("sync", "Sync Issues", 3), &[], &roles, &hidden).is_none());
    }
    use crate::model::{Account, Folder, Provider};
    use crate::store::Store;
    use std::collections::VecDeque;

    /// Graph's answers, in order; each GET's path is kept.
    struct Fake {
        answers: VecDeque<Result<Value>>,
        asked: Vec<String>,
        /// Answers to the requests for Exchange's properties (`props_fields`), apart; an empty
        /// page, or a message without them, when there are none.
        props: VecDeque<Result<Value>>,
        props_asked: Vec<String>,
    }

    impl Fake {
        fn new(answers: Vec<Result<Value>>) -> Fake {
            Fake { answers: answers.into(), asked: Vec::new(), props: VecDeque::new(), props_asked: Vec::new() }
        }
    }

    impl Pages for Fake {
        fn get<'a>(&'a mut self, path: &'a str) -> BoxFuture<'a, Result<Value>> {
            if path.contains(&props_fields()) || path.starts_with("/props") {
                self.props_asked.push(path.to_string());
                let next = self.props.pop_front().unwrap_or_else(|| Ok(json!({ "value": [] })));
                return Box::pin(async move { next });
            }
            self.asked.push(path.to_string());
            let next = self.answers.pop_front().unwrap_or_else(|| panic!("no answer for {path}"));
            Box::pin(async move { next })
        }
    }

    fn msg(id: &str, read: bool) -> Value {
        json!({
            "id": id,
            "subject": format!("Message {id}"),
            "from": { "emailAddress": { "name": "Jane Doe", "address": "jane.doe@example.com" } },
            "toRecipients": [{ "emailAddress": { "name": "John Doe", "address": "john.doe@example.com" } }],
            "receivedDateTime": "2026-12-01T09:30:00Z",
            "isRead": read,
            "internetMessageId": format!("<{id}@example.com>"),
        })
    }

    fn page(msgs: Vec<Value>, next: Option<&str>, delta: Option<&str>) -> Result<Value> {
        let mut v = json!({ "value": msgs });
        if let Some(n) = next {
            v["@odata.nextLink"] = json!(format!("https://graph.microsoft.com{n}"));
        }
        if let Some(d) = delta {
            v["@odata.deltaLink"] = json!(format!("https://graph.microsoft.com{d}"));
        }
        Ok(v)
    }

    struct Setup {
        dir: std::path::PathBuf,
        store: Store,
        account: Account,
    }

    impl Setup {
        fn new(name: &str) -> Setup {
            let dir = std::env::temp_dir().join(format!("mail-core-graph-mail-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let store = Store::open(&dir).unwrap();
            let account = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
            let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role, selectable: true };
            store
                .sync_folder_list_from(account.id, &[lf("AAMk-inbox", Some(FolderRole::Inbox)), lf("AAMk-work", None)], true)
                .unwrap();
            Setup { dir, store, account }
        }

        fn folder(&self, raw: &str) -> Folder {
            self.store.folders(self.account.id).unwrap().into_iter().find(|f| f.raw_name == raw).unwrap()
        }

        fn ids(&self, folder: &Folder) -> Vec<String> {
            let mut ids = self.store.local_remote_ids(folder.id).unwrap();
            ids.sort();
            ids
        }

        /// One step of `folder`, and what it reported.
        fn step(
            &self,
            pages: &mut Fake,
            listings: &mut HashMap<i64, Listing>,
            folder: &Folder,
            server: Option<(u32, u32)>,
            asked: &mut Option<Instant>,
        ) -> (Result<Step>, Vec<Progress>) {
            let reported = Mutex::new(Vec::new());
            let report = |p: Progress| reported.lock().unwrap().push(p);
            let none = HashMap::new();
            let ctx = FolderCtx {
                store: &self.store,
                account: &self.account,
                folder,
                label_folders: &none,
                first_in_pass: true,
                flags_now: true,
                epoch: self.store.local_epoch(),
                report: &report,
            };
            let r = futures::executor::block_on(step(pages, listings, &ctx, server, asked));
            (r, reported.into_inner().unwrap())
        }

        /// One step as a session takes it, with `known`'s bookkeeping.
        fn known_step(&self, pages: &mut Fake, known: &Known, folder: &Folder) -> Result<Step> {
            let report = |_: Progress| {};
            let none = HashMap::new();
            let ctx = FolderCtx {
                store: &self.store,
                account: &self.account,
                folder,
                label_folders: &none,
                first_in_pass: true,
                flags_now: true,
                epoch: self.store.local_epoch(),
                report: &report,
            };
            futures::executor::block_on(known_step(pages, &mut HashMap::new(), known, &ctx))
        }
    }

    impl Drop for Setup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// The folder fully listed once (a, b), its delta link kept.
    fn listed(s: &Setup, folder: &Folder) {
        let mut pages = Fake::new(vec![
            page(vec![msg("a", true), msg("b", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], None, Some("/delta-1")),
        ]);
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), folder, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
    }

    #[test]
    fn a_first_listing_brings_every_page_then_removes_what_it_didnt_bring() {
        let s = Setup::new("first");
        let inbox = s.folder("AAMk-inbox");
        // Left from before (an expired delta link, say): not on the server anymore.
        let old = HeaderRecord { remote_id: Some("old".into()), ..record(&msg("old", true)) };
        s.store.upsert_headers(s.account.id, inbox.id, &[old], &HashMap::new()).unwrap();
        let mut pages = Fake::new(vec![
            page(vec![msg("c", false), msg("b", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], Some("/next-1"), None),
            page(vec![msg("c", false)], None, Some("/delta-1")),
        ]);
        let (r, reported) = s.step(&mut pages, &mut HashMap::new(), &inbox, Some((3, 1)), &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert!(pages.asked[0].contains("$orderby=receivedDateTime%20desc"), "the newest first: {:?}", pages.asked);
        assert!(pages.asked[1].contains("/messages/delta?"));
        assert_eq!(pages.asked[2], "/next-1");
        assert_eq!(s.ids(&inbox), ["a", "b", "c"], "the old one is gone");
        assert_eq!(s.store.delta_link(inbox.id).unwrap().as_deref(), Some("https://graph.microsoft.com/delta-1"));
        assert!(s.store.folder_sync_state(inbox.id).unwrap().complete);
        assert!(!reported.iter().any(|p| matches!(p, Progress::NewMail { .. })), "a first listing isn't news");
        assert!(reported.iter().any(|p| matches!(p, Progress::Headers { done: 3, total: 3, .. })));
    }

    #[test]
    fn a_message_gone_between_the_newest_page_and_the_delta_is_removed() {
        let s = Setup::new("gone-between");
        let inbox = s.folder("AAMk-inbox");
        // "x" is among the newest, then deleted before the delta's first page: the delta never
        // lists it, and never reports it removed either.
        let mut pages = Fake::new(vec![
            page(vec![msg("x", false), msg("b", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], None, Some("/delta-1")),
        ]);
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(s.ids(&inbox), ["a", "b"], "x doesn't stay for good");
    }

    #[test]
    fn a_broken_off_listing_removes_nothing_and_starts_again() {
        let s = Setup::new("broken");
        let inbox = s.folder("AAMk-inbox");
        let old = HeaderRecord { remote_id: Some("a".into()), ..record(&msg("a", true)) };
        s.store.upsert_headers(s.account.id, inbox.id, &[old], &HashMap::new()).unwrap();
        let mut listings = HashMap::new();
        let mut pages = Fake::new(vec![
            page(vec![msg("b", true)], None, None),
            page(vec![msg("b", true)], Some("/next-1"), None),
            Err(anyhow!("the connection dropped")),
        ]);
        let (r, _) = s.step(&mut pages, &mut listings, &inbox, None, &mut None);
        assert!(r.is_err());
        assert!(listings.is_empty(), "the listing's pages aren't kept");
        assert_eq!(s.ids(&inbox), ["a", "b"], "a wasn't on the pages seen, but nothing is removed for that");
        assert_eq!(s.store.delta_link(inbox.id).unwrap(), None, "no next page kept either");
        // Again from the start, this time to the end.
        let mut pages = Fake::new(vec![
            page(vec![msg("b", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], None, Some("/delta-1")),
        ]);
        let (r, _) = s.step(&mut pages, &mut listings, &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert!(pages.asked[0].contains("$orderby"), "started again: {:?}", pages.asked);
        assert_eq!(s.ids(&inbox), ["a", "b"]);
    }

    #[test]
    fn a_long_listing_goes_on_over_steps() {
        let s = Setup::new("long");
        let work = s.folder("AAMk-work");
        let mut answers = vec![page(vec![], None, None)];
        for i in 0..PAGES_PER_STEP + 1 {
            answers.push(page(vec![msg(&format!("m{i}"), true)], Some(&format!("/next-{i}")), None));
        }
        answers.push(page(vec![], None, Some("/delta-1")));
        let mut pages = Fake::new(answers);
        let mut listings = HashMap::new();
        let (r, _) = s.step(&mut pages, &mut listings, &work, None, &mut None);
        assert_eq!(r.unwrap(), Step::More);
        assert!(!s.store.folder_sync_state(work.id).unwrap().complete);
        let (r, _) = s.step(&mut pages, &mut listings, &work, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(s.ids(&work).len(), PAGES_PER_STEP + 1);
        assert!(pages.answers.is_empty());
    }

    #[test]
    fn changes_bring_new_mail_flags_and_removals() {
        let s = Setup::new("changes");
        let inbox = s.folder("AAMk-inbox");
        listed(&s, &inbox);
        let mut pages = Fake::new(vec![page(
            vec![msg("a", false), json!({ "id": "b", "@removed": { "reason": "deleted" } }), msg("c", false), msg("d", true)],
            None,
            Some("/delta-2"),
        )]);
        let (r, reported) = s.step(&mut pages, &mut HashMap::new(), &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.asked, ["/delta-1"]);
        assert_eq!(s.ids(&inbox), ["a", "c", "d"]);
        assert_eq!(s.store.local_counts(inbox.id).unwrap(), (3, 2), "a is unread now, as c is");
        let news: Vec<&Vec<Address>> =
            reported.iter().filter_map(|p| if let Progress::NewMail { at, .. } = p { Some(at) } else { None }).collect();
        assert_eq!(news, [&vec![Address::Remote("c".into())]], "new and unread: c only");
        assert_eq!(s.store.delta_link(inbox.id).unwrap().as_deref(), Some("https://graph.microsoft.com/delta-2"));
    }

    #[test]
    fn an_expired_delta_link_lists_the_folder_again() {
        let s = Setup::new("expired");
        let inbox = s.folder("AAMk-inbox");
        listed(&s, &inbox);
        let mut pages = Fake::new(vec![Err(DeltaExpired.into())]);
        let mut listings = HashMap::new();
        let (r, _) = s.step(&mut pages, &mut listings, &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::More);
        assert_eq!(s.store.delta_link(inbox.id).unwrap(), None);
        assert!(!s.store.folder_sync_state(inbox.id).unwrap().complete);
        // b went while the link was expired: the new listing doesn't bring it, so it goes.
        let mut pages = Fake::new(vec![page(vec![msg("a", true)], None, None), page(vec![msg("a", true)], None, Some("/delta-2"))]);
        let (r, _) = s.step(&mut pages, &mut listings, &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(s.ids(&inbox), ["a"]);
    }

    #[test]
    fn a_quiet_folder_isnt_asked_until_its_time_comes_but_the_inbox_always_is() {
        let s = Setup::new("quiet");
        let (inbox, work) = (s.folder("AAMk-inbox"), s.folder("AAMk-work"));
        listed(&s, &inbox);
        listed(&s, &work);
        let just_now = Instant::now();
        let mut asked = Some(just_now);
        // No answers: a GET would panic. Skipped, it isn't counted as asked.
        let (r, _) = s.step(&mut Fake::new(vec![]), &mut HashMap::new(), &work, Some((2, 0)), &mut asked);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(asked, Some(just_now), "a skip doesn't put the recheck off");
        // Its counts moved: asked, and when kept.
        let mut pages = Fake::new(vec![page(vec![msg("c", false)], None, Some("/delta-2"))]);
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &work, Some((3, 1)), &mut asked);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.asked.len(), 1);
        assert!(asked.unwrap() > just_now);
        // Not asked for a while: asked, counts or not.
        let mut asked = Instant::now().checked_sub(QUIET_RECHECK + Duration::from_secs(1));
        let mut pages = Fake::new(vec![page(vec![], None, Some("/delta-3"))]);
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &work, Some((3, 1)), &mut asked);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.asked.len(), 1);
        assert!(asked.unwrap().elapsed() < Duration::from_secs(5));
        // The Inbox, every time.
        let mut pages = Fake::new(vec![page(vec![], None, Some("/delta-2"))]);
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &inbox, Some((2, 0)), &mut Some(Instant::now()));
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.asked, ["/delta-1"]);
    }

    /// Through the session's own bookkeeping: passes a minute apart skip a quiet folder, and a
    /// skip doesn't count as asking, so once `QUIET_RECHECK` has passed since Graph last
    /// brought it up to date, the next pass asks.
    #[test]
    fn passes_ask_a_quiet_folder_again_after_the_recheck_time() {
        let s = Setup::new("recheck");
        let work = s.folder("AAMk-work");
        listed(&s, &work);
        let known = Known::default();
        known.counts.lock().unwrap().insert("AAMk-work".into(), (2, 0));
        // Brought up to date a little under the recheck time ago.
        let then = Instant::now().checked_sub(QUIET_RECHECK - Duration::from_secs(30)).unwrap();
        known.asked.lock().unwrap().insert(work.id, then);
        for _ in 0..3 {
            assert_eq!(s.known_step(&mut Fake::new(vec![]), &known, &work).unwrap(), Step::Done, "quiet: skipped");
        }
        assert_eq!(known.asked.lock().unwrap()[&work.id], then, "the skips didn't put the recheck off");
        // The recheck time passes.
        let old = Instant::now().checked_sub(QUIET_RECHECK + Duration::from_secs(1)).unwrap();
        known.asked.lock().unwrap().insert(work.id, old);
        let mut pages = Fake::new(vec![page(vec![], None, Some("/delta-2"))]);
        assert_eq!(s.known_step(&mut pages, &known, &work).unwrap(), Step::Done);
        assert_eq!(pages.asked, ["/delta-1"], "asked again");
        assert!(known.asked.lock().unwrap()[&work.id] > old, "and the time kept");
    }

    #[test]
    fn a_message_already_gone_has_had_its_change() {
        let gone = || -> Result<()> { Err(anyhow::Error::new(GraphRejected("Microsoft Graph refused (404): not found".into())).context(GraphGone)) };
        assert!(gone_is_done(gone()).is_ok());
        let refused_one = || -> Result<()> { Err(GraphRejected("Microsoft Graph refused (403): no".into()).into()) };
        assert!(gone_is_done(refused_one()).is_err());
        assert!(super::super::is_rejection(&gone().unwrap_err()), "a 404 is still a refusal elsewhere");
        // Of many, the refusals are kept for the end and the rest go on; the connection's
        // trouble ends it.
        let mut failed = Vec::new();
        assert!(each(refused_one(), &mut failed).is_ok());
        assert!(each(Ok(()), &mut failed).is_ok());
        assert!(each(Err(anyhow!("connection reset")), &mut failed).is_err());
        let e = refused(failed, 3).unwrap_err();
        assert!(e.is::<GraphRejected>() && format!("{e:#}").contains("some of 3 messages"));
        assert!(refused(Vec::new(), 3).is_ok());
    }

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
        let r = record(&m);
        assert_eq!((r.uid, r.remote_id.as_deref(), r.message_id.as_deref()), (0, Some("AAkALg-1"), Some("abc@example.com")));
        assert_eq!((r.from_name.as_str(), r.from_addr.as_str()), ("Jane Doe", "jane.doe@example.com"));
        assert_eq!(r.to_addrs, "John Doe <john.doe@example.com>, team@example.org");
        assert_eq!(r.date, 1_796_117_400);
        assert_eq!(r.flags, flags::FLAGGED);
        assert!(r.has_attachments);
        assert_eq!(flags_of(&json!({ "isRead": true, "isDraft": true })), flags::SEEN | flags::DRAFT);
        assert_eq!(flag_patch("\\Seen", false), Some(json!({ "isRead": false })));
        assert_eq!(flag_patch("\\Answered", true), None);
    }

    #[test]
    fn a_messages_conversation_headers_and_size_come_from_exchanges_properties() {
        let m = json!({
            "id": "AAkALg-2",
            "from": { "emailAddress": { "name": "Jane Doe", "address": "jane.doe@example.com" } },
            "toRecipients": [{ "emailAddress": { "name": "John Doe", "address": "john.doe@example.com" } }],
            "internetMessageId": "<reply@example.com>",
            "singleValueExtendedProperties": [
                { "id": "String 0x1042", "value": "<parent@example.com>" },
                // An id that's really an address of the message's isn't one.
                { "id": "String 0x1039", "value": "<root@example.com>\r\n <john.doe@example.com> <parent@example.com>" },
                { "id": "Integer 0xe08", "value": "1234" }
            ]
        });
        let r = record(&m);
        assert_eq!(r.in_reply_to.as_deref(), Some("parent@example.com"));
        assert_eq!(r.refs.as_deref(), Some("root@example.com parent@example.com"));
        assert_eq!(r.size, 1234, "its id as Graph may write it, without the leading zero");
        let m2 = json!({ "id": "x", "singleValueExtendedProperties": [{ "id": "integer 0x0E08", "value": "99" }, { "id": "String 0x1043", "value": "<x@y>" }] });
        assert_eq!((record(&m2).size, record(&m2).in_reply_to), (99, None), "case aside; another property isn't it");
        let bare = record(&msg("a", true));
        assert_eq!((bare.in_reply_to, bare.refs, bare.size), (None, None, 0));
        // Asked for with the list's fields, the delta's too.
        assert!(fields().starts_with(&format!("$select={SELECT}&$expand=singleValueExtendedProperties%28%24filter%3Did%20eq%20%27String%200x1042%27")));
        assert!(!delta_fields().contains("expand"), "the delta refuses them");
    }

    #[test]
    fn a_listing_puts_a_message_stored_without_its_headers_in_its_conversation() {
        let s = Setup::new("refs");
        let inbox = s.folder("AAMk-inbox");
        listed(&s, &inbox);
        let thread = |remote: &str| {
            let id = s.store.message_ids_for_remote_ids(inbox.id, &[remote]).unwrap()[0];
            s.store.message_thread_id(id).unwrap().unwrap()
        };
        assert_ne!(thread("a"), thread("b"), "stored without their headers, as before");
        // Listed again (`relist_once`), b says it answers a.
        GraphService::relist_once(&s.store, s.account.id).unwrap();
        GraphService::relist_once(&s.store, s.account.id).unwrap();
        // From the folder's list (the delta brings them without), over two pages.
        let mut pages = Fake::new(vec![
            page(vec![msg("a", true), msg("b", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], None, Some("/delta-2")),
        ]);
        pages.props.push_back(page(vec![json!({ "id": "a" })], Some("/props-2"), None));
        pages.props.push_back(page(vec![json!({ "id": "b", "singleValueExtendedProperties": [{ "id": "String 0x1042", "value": "<a@example.com>" }] })], None, None));
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.asked.len(), 2, "listed once more, not on every start");
        assert!(pages.props_asked[0].contains("/messages?$top=1000&$select=id&$expand="), "{:?}", pages.props_asked);
        assert_eq!(pages.props_asked[1], "/props-2");
        assert!(pages.asked[1].contains("/messages/delta?$select=") && !pages.asked[1].contains("expand"));
        assert_eq!(thread("a"), thread("b"));
        assert_eq!(s.ids(&inbox), ["a", "b"]);
    }

    #[test]
    fn a_listing_goes_on_without_the_conversation_headers_if_graph_refuses_them() {
        let s = Setup::new("props-refused");
        let inbox = s.folder("AAMk-inbox");
        let mut pages = Fake::new(vec![
            page(vec![msg("a", true)], None, None),
            page(vec![msg("a", true), msg("b", true)], None, Some("/delta-1")),
        ]);
        pages.props.push_back(Err(GraphRejected("Microsoft Graph refused (400): Parsing OData Select and Expand failed".into()).into()));
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(s.ids(&inbox), ["a", "b"]);
    }

    #[test]
    fn new_mail_from_the_delta_asks_for_its_conversation_headers() {
        let s = Setup::new("new-props");
        let inbox = s.folder("AAMk-inbox");
        listed(&s, &inbox);
        let mut pages = Fake::new(vec![page(vec![msg("c", false), msg("a", false)], None, Some("/delta-2"))]);
        pages.props.push_back(Ok(json!({ "id": "c", "singleValueExtendedProperties": [{ "id": "String 0x1042", "value": "<a@example.com>" }] })));
        let (r, _) = s.step(&mut pages, &mut HashMap::new(), &inbox, None, &mut None);
        assert_eq!(r.unwrap(), Step::Done);
        assert_eq!(pages.props_asked.len(), 1, "for the new one only: {:?}", pages.props_asked);
        assert!(pages.props_asked[0].starts_with("/v1.0/me/messages/c?$select=id&$expand="));
        let thread = |remote: &str| {
            let id = s.store.message_ids_for_remote_ids(inbox.id, &[remote]).unwrap()[0];
            s.store.message_thread_id(id).unwrap().unwrap()
        };
        assert_eq!(thread("c"), thread("a"));
    }

    #[test]
    fn paths_and_roles() {
        assert_eq!(path_of("https://graph.microsoft.com/v1.0/me/mailFolders/x/messages/delta?$deltatoken=1"), "/v1.0/me/mailFolders/x/messages/delta?$deltatoken=1");
        assert_eq!(enc("a/b+c="), "a%2Fb%2Bc%3D");
        assert_eq!(role_of("deleteditems"), Some(FolderRole::Trash));
        assert_eq!(role_of("conversationhistory"), None);
        assert_eq!(urlencode("'<a@b.c>'"), "%27%3Ca%40b.c%3E%27");
        assert_eq!(counts_of(&json!({ "totalItemCount": 19, "unreadItemCount": 2 })), (19, 2));
    }
}
