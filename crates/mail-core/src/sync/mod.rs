//! Sync engine.
//!
//! Each account runs several independent tasks, each on its own connection to the account's
//! mail service (`service::MailService`; IMAP for now):
//!
//! * **headers**  – walks folders in priority order, calling a pluggable [`HeaderSync`]
//!   strategy one step (one chunk) at a time, so a folder switch preempts within a chunk.
//!   Also runs the STATUS sweep for folder counts between steps.
//! * **interactive** – downloads bodies the user explicitly opened, immediately.
//! * **bodies ×N** – background download of every remaining body, newest first, preferring
//!   the folder on screen. Connected only while there is something to download.
//! * **idle ×2**  – IMAP IDLE on the Inbox and on the folder on screen (the latter connected
//!   only while that folder isn't the Inbox). A push is handled on the IDLE connection itself,
//!   including that folder's counts; bodies of new mail go to the interactive connection.
//!
//! Steady state is 3 connections per account (4 while a non-Inbox folder is on screen);
//! the download workers add up to N more only while bodies are pending.
//!
//! Header strategies live in submodules; `chunked::ChunkedNewestFirst` is the default.

pub mod chunked;
pub mod export;
pub mod graph_mail;
pub mod later;
pub mod service;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use futures::future::BoxFuture;
use tokio::sync::{Notify, broadcast, mpsc, watch};
use tokio::task::JoinHandle;

use crate::imap::{self, Connection, ServerConfig};
use crate::mime;
use crate::model::*;
use crate::store::Store;
use service::{Address, FolderMoved, MailService, MailSession};

/// Outcome of one strategy step on one folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// More work remains in this folder (call again).
    More,
    /// Folder is fully in sync for this pass.
    Done,
}

/// Everything a strategy needs while syncing a folder.
pub struct FolderCtx<'a> {
    pub store: &'a Store,
    pub account: &'a Account,
    pub folder: &'a Folder,
    /// Gmail label (as returned by X-GM-LABELS) -> folder id.
    pub label_folders: &'a HashMap<String, i64>,
    /// True on the first step for this folder in the current pass: check for new mail,
    /// flag changes and deletions, not just backfill.
    pub first_in_pass: bool,
    /// Every message's flags checked on this step even where the server can't say which
    /// changed (no CONDSTORE): the Inbox, the folder on screen, one the server, the counts or
    /// the user said changed. Other folders get it every `FLAGS_CHECK_INTERVAL` (`chunked`).
    pub flags_now: bool,
    /// Ask the server about it even if its folder listing says nothing changed (Graph): the
    /// listing is from before what we're after (`Shared::sent_due`).
    pub ask_now: bool,
    /// `Store::local_epoch` when the step started (before checking for pending actions): the
    /// step's writes fail with `SyncSuperseded` if the user changed something meanwhile.
    pub epoch: u64,
    /// Report progress and changed folders back to the engine.
    pub report: &'a (dyn Fn(Progress) + Sync),
}

#[derive(Debug, Clone)]
pub enum Progress {
    Changed(Vec<i64>),
    /// New mail arrived in `folder_id` (incremental, not backfill): download these now.
    NewMail { folder_id: i64, at: Vec<Address> },
    Headers { folder_id: i64, done: u64, total: u64 },
}

/// A header sync algorithm. Implement this to try an alternative and compare it with
/// `mailsync bench --strategy <name>`.
pub trait HeaderSync: Send + Sync {
    fn name(&self) -> &'static str;

    /// Order in which folders should be synced. `focus` is the folder on screen.
    fn plan(&self, account: &Account, folders: &[Folder], focus: Option<i64>, gmail: bool) -> Vec<i64> {
        default_plan(account, folders, focus, gmail)
    }

    /// Do one bounded unit of work on `ctx.folder`.
    fn step<'a>(&'a self, conn: &'a mut Connection, ctx: &'a FolderCtx<'a>) -> BoxFuture<'a, Result<Step>>;
}

/// Focused folder first, then by role. For Gmail only folders that are not reachable through
/// `[Gmail]/All Mail` labels are synced directly (Inbox first so it fills instantly).
pub fn default_plan(_account: &Account, folders: &[Folder], focus: Option<i64>, gmail: bool) -> Vec<i64> {
    fn rank(role: Option<FolderRole>) -> u8 {
        match role {
            Some(FolderRole::Inbox) => 0,
            Some(FolderRole::All) => 1,
            Some(FolderRole::Sent) => 2,
            Some(FolderRole::Drafts) => 3,
            Some(FolderRole::Archive) => 4,
            None => 5,
            Some(FolderRole::Flagged) | Some(FolderRole::Important) => 6,
            Some(FolderRole::Junk) => 7,
            Some(FolderRole::Trash) => 8,
        }
    }
    let mut list: Vec<&Folder> = folders
        .iter()
        .filter(|f| f.selectable)
        .filter(|f| {
            !gmail
                || Some(f.id) == focus
                || matches!(f.role, Some(FolderRole::Inbox | FolderRole::All | FolderRole::Trash | FolderRole::Junk))
        })
        .collect();
    list.sort_by_key(|f| (Some(f.id) != focus, rank(f.role), f.raw_name.clone()));
    list.into_iter().map(|f| f.id).collect()
}

/// Map Gmail labels to folders: system labels by role, user labels by mailbox name.
/// All Mail, Trash and Spam are real mailboxes, not labels, so they are excluded.
pub fn gmail_label_map(folders: &[Folder]) -> HashMap<String, i64> {
    let mut map = HashMap::new();
    for f in folders {
        if !f.selectable || matches!(f.role, Some(FolderRole::All | FolderRole::Trash | FolderRole::Junk)) {
            continue;
        }
        map.insert(f.raw_name.clone(), f.id);
        let sys = match f.role {
            Some(FolderRole::Inbox) => "\\Inbox",
            Some(FolderRole::Sent) => "\\Sent",
            Some(FolderRole::Drafts) => "\\Draft",
            Some(FolderRole::Important) => "\\Important",
            Some(FolderRole::Flagged) => "\\Starred",
            _ => continue,
        };
        map.insert(sys.to_string(), f.id);
    }
    map
}

/// Tunables, mainly for benchmarking.
#[derive(Debug, Clone)]
pub struct SyncOptions {
    pub body_workers: usize,
    pub download_bodies: bool,
    pub refresh_interval: Duration,
    /// Where the server can't tell of new mail itself (no IDLE: Microsoft Graph), how often
    /// the Inbox alone is asked between passes.
    pub inbox_poll: Duration,
    /// New mail in the Inbox has the folder for sent mail looked at too, this far apart.
    pub sent_apart: Duration,
    /// A draft goes to the server this long after its last change…
    pub drafts_wait: Duration,
    /// …and this long after it last did, while it's being written.
    pub drafts_apart: Duration,
    /// A message to be sent later (#26) goes to the server's Drafts this long after it was
    /// scheduled: past the Undo of its notice.
    pub later_wait: Duration,
    /// One claimed is looked at again after this long, for another computer's claim (`later`).
    pub later_settle: Duration,
    /// One written on another computer is left to that for this long after its time.
    pub later_others: Duration,
}

impl Default for SyncOptions {
    fn default() -> Self {
        SyncOptions {
            body_workers: 3,
            download_bodies: true,
            refresh_interval: Duration::from_secs(60),
            inbox_poll: Duration::from_secs(30),
            sent_apart: Duration::from_secs(15),
            drafts_wait: Duration::from_secs(4),
            drafts_apart: Duration::from_secs(30),
            later_wait: Duration::from_secs(12),
            later_settle: Duration::from_secs(3),
            later_others: Duration::from_secs(120),
        }
    }
}

/// Every account's running sync, by account id: a queued transfer (#107) goes to the account
/// it's for through its own (`run_transfer`).
#[derive(Default)]
pub struct Syncs(Mutex<HashMap<i64, std::sync::Weak<Shared>>>);

impl Syncs {
    fn get(&self, account_id: i64) -> Option<Arc<Shared>> {
        self.0.lock().unwrap().get(&account_id).and_then(std::sync::Weak::upgrade)
    }
}

struct Shared {
    store: Arc<Store>,
    account: Account,
    server: ServerConfig,
    /// An account signed in with Microsoft or Google: its access tokens; None: `server` has the password.
    oauth: Option<Arc<crate::oauth::Session>>,
    /// Where the account's mail is: every task's connections come from here.
    service: Arc<dyn MailService>,
    /// A Microsoft account's tags and snooze, through Graph (`crate::graph`), when allowed.
    graph: Option<Arc<crate::graph::Graph>>,
    /// Wakes the Graph task (our own changes went out).
    graph_refresh: Notify,
    strategy: Arc<dyn HeaderSync>,
    events: broadcast::Sender<CoreEvent>,
    focus: watch::Receiver<Option<i64>>,
    /// What the header task is doing; combined with body progress by `status_task`.
    header: Mutex<SyncStatus>,
    /// Last status published to the UI.
    status: Mutex<SyncStatus>,
    gmail: Mutex<bool>,
    /// Credentials were rejected: every task parks until the account is restarted with new
    /// ones, rather than retrying (repeated bad logins can get an account locked).
    auth_failed: std::sync::atomic::AtomicBool,
    /// Bodies currently being downloaded by some worker.
    inflight: Mutex<HashSet<i64>>,
    /// New mail not announced yet, by message id (with its folder): announced once its body is
    /// stored, so a notification always opens on a message that can be shown.
    announce: Mutex<HashMap<i64, i64>>,
    /// Background download failures per message this session; after
    /// `MAX_BODY_FAILURES` a message is skipped so it can't block the queue.
    body_failures: Mutex<HashMap<i64, u32>>,
    /// Signalled when new headers arrive (wakes idle body workers).
    new_headers: Notify,
    /// Per folder, when the last whole look at it on the server began: what's stored of it is at
    /// least that new (`wake_snoozed`).
    looked: Mutex<HashMap<i64, std::time::Instant>>,
    /// The same for a Microsoft account's tags and markers (`graph_sync`).
    graph_looked: Mutex<Option<std::time::Instant>>,
    /// Wakes the snooze task: a folder or the markers have been looked at.
    snooze: Notify,
    /// Something that changes the download progress happened (headers or bodies stored, keeping
    /// attachments turned on): the status task counts again.
    progress_dirty: std::sync::atomic::AtomicBool,
    /// Folders the server told us changed (IDLE); the headers task re-syncs them first.
    dirty: Mutex<HashSet<i64>>,
    /// New mail came to the Inbox: the folder with what the user sends from another device is
    /// looked at too (`sent_folder`). Servers tell of the Inbox's changes at once, not of that
    /// one's, so a chat would show the answer to a reply that isn't there for up to a minute.
    sent_due: std::sync::atomic::AtomicBool,
    /// Wakes the headers task (dirty folders, count sweep requests).
    refresh: Notify,
    /// The user asked to check for new mail now: the headers task starts a fresh pass over
    /// every folder, and the IDLE tasks reconnect (one that died quietly is caught here).
    check: watch::Sender<u64>,
    /// The last check each task has answered: [headers, idle-inbox, idle-focus]. An IDLE task
    /// watching nothing (or on a server without IDLE) has nothing to answer: u64::MAX.
    checked: watch::Sender<[u64; 3]>,
    /// Wakes the interactive task: an action was queued or cancelled.
    outbox: Notify,
    /// Wakes the send task: a message was queued or taken back.
    sender: Notify,
    /// Wakes the task for messages to be sent later (`later::later_task`).
    later: Notify,
    /// A STATUS sweep of all folder counts is due (run by the headers task between steps).
    counts_due: std::sync::atomic::AtomicBool,
    /// Folders whose contents changed since their counts were last fetched; recounted
    /// individually between steps (cheap, unlike a full sweep over every folder).
    counts_dirty: Mutex<HashSet<i64>>,
    /// Per folder, the last (server counts, stored counts) that differed and got a sync: counts
    /// that keep disagreeing the same way aren't synced again and again.
    /// Per folder: the server's counts when a disagreement last had it synced, and when.
    count_mismatch: Mutex<HashMap<i64, ((u32, u32), std::time::Instant)>>,
    /// Messages the last full sweep found in no folder (`Store::drop_strays`).
    strays: Mutex<HashSet<i64>>,
    urgent: mpsc::UnboundedSender<Job>,
    options: SyncOptions,
    /// The other accounts' syncs (see [`Syncs`]).
    syncs: Arc<Syncs>,
}

impl Shared {
    fn emit(&self, e: CoreEvent) {
        let _ = self.events.send(e);
    }

    /// The Inbox was selected: note whether the server keeps custom keywords (`\*` among its
    /// permanent flags), which tags and snooze depend on.
    pub(crate) fn note_keywords(&self, yes: bool) {
        match self.store.set_keywords_supported(self.account.id, yes) {
            Ok(true) => {
                tracing::info!(keywords = yes, "server keyword support");
                self.emit(CoreEvent::FoldersChanged { account_id: self.account.id });
            }
            Ok(false) => {}
            Err(e) => tracing::warn!("recording keyword support: {e:#}"),
        }
    }

    /// A keyword of ours was taken but not kept: tags and snooze go off for the account (the
    /// windows hear it through the folder change, which reloads the accounts).
    pub(crate) fn keywords_not_kept(&self) {
        match self.store.set_keywords_not_kept(self.account.id) {
            Ok(true) => {
                tracing::warn!("the server doesn't keep keywords (they're dropped), though its PERMANENTFLAGS say it does");
                self.emit(CoreEvent::FoldersChanged { account_id: self.account.id });
            }
            Ok(false) => {}
            Err(e) => tracing::warn!("recording keyword support: {e:#}"),
        }
    }

    /// New mail arrived: download it now, and announce the unread messages once they can be
    /// shown (their bodies stored, `announce_stored`). Nobody knows when mail reached the server:
    /// announced when it can be read, it's on time.
    fn new_mail(&self, folder_id: i64, at: &[Address]) {
        if self.store.folders(self.account.id).is_ok_and(|all| all.iter().any(|f| f.id == folder_id && f.role == Some(FolderRole::Inbox))) {
            self.sent_due.store(true, std::sync::atomic::Ordering::SeqCst);
            self.refresh.notify_one();
        }
        let uids: Vec<u32> = at.iter().filter_map(|a| if let Address::Uid(u) = a { Some(*u) } else { None }).collect();
        let remote: Vec<&str> = at.iter().filter_map(|a| if let Address::Remote(id) = a { Some(id.as_str()) } else { None }).collect();
        let found = (|| -> Result<Vec<i64>> {
            let mut ids = self.store.message_ids_for_uids(folder_id, &uids)?;
            if !remote.is_empty() {
                ids.extend(self.store.message_ids_for_remote_ids(folder_id, &remote)?);
            }
            Ok(ids)
        })();
        let Ok(ids) = found else { return };
        // Waiting first, then the check: a body stored in between is announced by one side only.
        self.announce.lock().unwrap().extend(ids.iter().map(|&id| (id, folder_id)));
        let stored: HashSet<i64> = ids.iter().copied().filter(|&id| self.store.body(id).ok().flatten().is_some()).collect();
        self.announce_stored(&stored);
        for &id in &ids {
            if !stored.contains(&id) {
                let _ = self.urgent.send(Job::Body(id));
            }
        }
    }

    /// Bodies stored: announce those of new mail waiting for them (still unread), a notification
    /// a folder.
    fn announce_stored(&self, stored: &HashSet<i64>) {
        let mut by_folder: HashMap<i64, Vec<i64>> = HashMap::new();
        {
            let mut waiting = self.announce.lock().unwrap();
            if waiting.is_empty() {
                return;
            }
            for id in stored {
                if let Some(folder_id) = waiting.remove(id) {
                    by_folder.entry(folder_id).or_default().push(*id);
                }
            }
        }
        for (folder_id, ids) in by_folder {
            match self.store.unread_new_messages(&ids) {
                Ok(messages) if !messages.is_empty() => {
                    self.emit(CoreEvent::NewMail { account_id: self.account.id, folder_id, messages })
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("reading new mail for notifications: {e:#}"),
            }
        }
    }

    fn set_status(&self, phase: SyncPhase, folder_id: Option<i64>, done: u64, total: u64, message: Option<String>) {
        // Once credentials are rejected, nothing but that is reported until the restart.
        if phase != SyncPhase::Auth && self.auth_failed.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        *self.header.lock().unwrap() =
            SyncStatus { account_id: self.account.id, phase, folder_id, done, total, message };
    }

    /// While the first pass after connecting shows "Updating folders", name the folder it's on
    /// (routine passes stay quiet: they don't report this phase).
    fn note_folder(&self, folder_id: i64) {
        let mut s = self.header.lock().unwrap();
        if s.phase == SyncPhase::Folders {
            s.folder_id = Some(folder_id);
        }
    }

    /// What to sign in with now: the password, or a current access token (renewed when it's
    /// about to expire).
    async fn credentials(&self) -> Result<imap::Credentials> {
        match &self.oauth {
            Some(session) => Ok(imap::Credentials::OAuth2 { access_token: session.access_token().await? }),
            None => Ok(self.server.credentials.clone()),
        }
    }

    async fn connect(&self) -> Result<Box<dyn MailSession>> {
        use std::sync::atomic::Ordering;
        if self.auth_failed.load(Ordering::SeqCst) {
            // Park: AccountSync is replaced once the user supplies a new password.
            std::future::pending::<()>().await;
        }
        match self.service.connect().await {
            Ok(conn) => {
                *self.gmail.lock().unwrap() = conn.gmail();
                Ok(conn)
            }
            Err(e) => {
                if e.is::<crate::oauth::SignInNeeded>() && !self.auth_failed.swap(true, Ordering::SeqCst) {
                    tracing::warn!(account = self.account.email, "sign-in no longer valid; pausing sync: {e:#}");
                    self.set_status(SyncPhase::Auth, None, 0, 0, Some(format!("{e:#}")));
                } else if imap::is_auth_error(&e) && !self.auth_failed.swap(true, Ordering::SeqCst) {
                    tracing::warn!(account = self.account.email, "credentials rejected; pausing sync: {e:#}");
                    self.set_status(SyncPhase::Auth, None, 0, 0, Some(format!("{e:#}")));
                }
                Err(e)
            }
        }
    }
}

/// Work for the interactive connection.
enum Job {
    Body(i64),
    Part(PartRequest),
    /// Sync this folder now (e.g. Sent right after sending), rather than in the headers task's
    /// turn.
    Refresh(i64),
    Folder(FolderRequest),
}

/// Make or delete folders on the server (`Core::create_folder`, `Core::delete_folder`).
pub enum FolderOp {
    /// `name` (as typed) under `parent` (a raw name; None: at the top).
    Create { parent: Option<String>, name: String },
    /// These folders (raw name, selectable), deepest first, unless the server counts more than
    /// `seen` messages in them: the number the user was warned about (0: not warned).
    Delete { folders: Vec<(String, bool)>, seen: u32 },
    /// `raw` to `name` (as typed), under the same parent; `subfolders` (raw names) move along.
    Rename { raw: String, subfolders: Vec<String>, name: String },    /// `raw` (its `subfolders` along) to `name` under `to` (a raw name; None: at the top): into
    /// Trash, or back out of it. With `fallback`, where `to` takes no folders (`\NoInferiors`) or
    /// the server refuses, the mail in `folders` (raw name, selectable; deepest first) goes to
    /// `to` instead, and the folders, emptied, are deleted.
    Move { raw: String, subfolders: Vec<String>, to: Option<String>, name: String, fallback: bool, folders: Vec<(String, bool)> },
}

/// What a [`FolderOp`] did.
#[derive(Debug, PartialEq)]
pub enum FolderDone {
    /// Its raw name.
    Created(String),
    Deleted,
    /// Its new raw name.
    Renamed(String),
    /// Moved (its subfolders along): its new raw name.
    Moved(String),
    /// Not moved (the place took no folders): its mail went there, and the folders are deleted.
    MailMoved,
    /// Not deleted: the folders have this many messages, more than the user was warned about.
    HasMessages(u32),
}

pub struct FolderRequest {
    pub op: FolderOp,
    /// The folders it changes (ids: the folder and those under it). The queued actions on them
    /// go to the server first, even those still in their undo window: sent after a rename or a
    /// delete, they'd name a folder that's gone (and outside Gmail, mail moved out of a folder
    /// just before it's deleted would go with it).
    pub touches: Vec<i64>,
    pub reply: tokio::sync::oneshot::Sender<Result<FolderDone>>,
}

/// Download one omitted attachment (a single MIME part) of a stored message, or with `whole`
/// the whole message as the server has it (forwarding it as an attachment).
pub struct PartRequest {
    pub message_id: i64,
    pub whole: bool,
    /// Position among the message's omitted attachments.
    pub ordinal: usize,
    pub section: Option<String>,
    pub encoding: Option<String>,
    pub reply: tokio::sync::oneshot::Sender<Result<Vec<u8>>>,
}

/// Handle to a running account sync.
/// An account's sign-in, to try an outgoing server with (`AccountSync::smtp_checker`).
pub struct SmtpChecker(Arc<Shared>);

impl SmtpChecker {
    /// Whether `host`:`port` takes this account's mail (connects and signs in; sends nothing).
    pub async fn check(&self, host: &str, port: u16) -> Result<()> {
        let credentials = self.0.credentials().await?;
        let cfg = crate::smtp::SmtpConfig { host: host.to_string(), port, user: smtp_user(&self.0), credentials };
        crate::smtp::check(&cfg).await
    }
}

pub struct AccountSync {
    shared: Arc<Shared>,
    focus_tx: watch::Sender<Option<i64>>,
    urgent_tx: mpsc::UnboundedSender<Job>,
    later_tx: mpsc::UnboundedSender<later::LaterRequest>,
    tasks: Vec<JoinHandle<()>>,
}

impl AccountSync {
    /// Exports this account's mail (see `export`), using its sync's connections.
    pub fn exporter(&self) -> export::Exporter {
        export::Exporter(self.shared.clone())
    }

    /// Tries outgoing servers with this account's sign-in (its password, or a current token).
    pub fn smtp_checker(&self) -> SmtpChecker {
        SmtpChecker(self.shared.clone())
    }

    pub fn start(
        store: Arc<Store>,
        account: Account,
        server: ServerConfig,
        oauth: Option<Arc<crate::oauth::Session>>,
        graph: Option<Arc<crate::graph::Graph>>,
        strategy: Arc<dyn HeaderSync>,
        events: broadcast::Sender<CoreEvent>,
        options: SyncOptions,
        syncs: Arc<Syncs>,
    ) -> AccountSync {
        let (focus_tx, focus) = watch::channel(None);
        let (urgent_tx, urgent_rx) = mpsc::unbounded_channel();
        let (later_tx, later_rx) = mpsc::unbounded_channel();
        // Its mail through Graph, which it hasn't been allowed yet: nothing to sync until it is.
        let waiting_for_graph = account.mail_graph && graph.is_none();
        let service: Arc<dyn MailService> = match &graph {
            Some(g) if account.mail_graph => {
                tracing::info!(account = account.email, "mail through Microsoft Graph");
                Arc::new(graph_mail::GraphService::new(account.email.clone(), g.clone()))
            }
            _ => Arc::new(service::ImapService {
                email: account.email.clone(),
                server: server.clone(),
                oauth: oauth.clone(),
                strategy: strategy.clone(),
            }),
        };
        let shared = Arc::new(Shared {
            store,
            oauth,
            service,
            graph,
            graph_refresh: Notify::new(),
            header: Mutex::new(initial_status(account.id)),
            status: Mutex::new(initial_status(account.id)),
            account,
            server,
            strategy,
            events,
            focus,
            gmail: Mutex::new(false),
            auth_failed: std::sync::atomic::AtomicBool::new(false),
            inflight: Mutex::new(HashSet::new()),
            announce: Mutex::new(HashMap::new()),
            body_failures: Mutex::new(HashMap::new()),
            new_headers: Notify::new(),
            looked: Default::default(),
            graph_looked: Default::default(),
            snooze: Notify::new(),
            progress_dirty: std::sync::atomic::AtomicBool::new(true),
            dirty: Mutex::new(HashSet::new()),
            sent_due: Default::default(),
            refresh: Notify::new(),
            check: watch::Sender::new(0),
            checked: watch::Sender::new([0, u64::MAX, u64::MAX]),
            outbox: Notify::new(),
            sender: Notify::new(),
            later: Notify::new(),
            counts_due: std::sync::atomic::AtomicBool::new(true),
            counts_dirty: Mutex::new(HashSet::new()),
            count_mismatch: Mutex::new(HashMap::new()),
            strays: Mutex::new(HashSet::new()),
            urgent: urgent_tx.clone(),
            options,
            syncs,
        });
        shared.syncs.0.lock().unwrap().insert(shared.account.id, Arc::downgrade(&shared));

        if waiting_for_graph {
            tracing::info!(account = shared.account.email, "mail through Microsoft Graph, which isn't allowed yet");
            let email = &shared.account.email;
            shared.set_status(
                SyncPhase::Error,
                None,
                0,
                0,
                Some(format!(
                    "{email} is set to read its mail through Microsoft Graph, which Email isn't allowed to use for it. \
                     Allow it on the account's page in Settings › Accounts (tags and snooze through Microsoft), and its mail comes in."
                )),
            );
            drop(urgent_rx);
            let tasks = vec![tokio::spawn(status_task(shared.clone())), tokio::spawn(send_task(shared.clone()))];
            return AccountSync { shared, focus_tx, urgent_tx, later_tx, tasks };
        }

        let mut tasks = vec![
            tokio::spawn(supervise("headers", shared.clone(), |s| Box::pin(header_task(s)))),
            tokio::spawn(interactive_task(shared.clone(), urgent_rx)),
            tokio::spawn(status_task(shared.clone())),
            tokio::spawn(send_task(shared.clone())),
            tokio::spawn(supervise("idle-inbox", shared.clone(), |s| Box::pin(idle_task(s, false)))),
            tokio::spawn(supervise("idle-focus", shared.clone(), |s| Box::pin(idle_task(s, true)))),
            tokio::spawn(snooze_task(shared.clone())),
            tokio::spawn(later::later_task(shared.clone(), later_rx)),
            tokio::spawn(graph_task(shared.clone())),
        ];
        if shared.options.download_bodies {
            for i in 0..shared.options.body_workers {
                tasks.push(tokio::spawn(supervise(
                    if i == 0 { "bodies" } else { "bodies+" },
                    shared.clone(),
                    |s| Box::pin(body_task(s)),
                )));
            }
        }
        AccountSync { shared, focus_tx, urgent_tx, later_tx, tasks }
    }

    pub fn focus(&self, folder_id: i64) {
        let _ = self.focus_tx.send(Some(folder_id));
    }

    /// Fetch this message's body ahead of everything else.
    pub fn request_body(&self, message_id: i64) {
        let _ = self.urgent_tx.send(Job::Body(message_id));
    }

    /// Check for new mail now (the user asked): the Inbox and the folder on screen first, then
    /// every folder, on fresh IDLE connections; a Microsoft account's tags and snooze too.
    /// Resolves once every task has answered it (or after `CHECK_WAIT`).
    pub fn check_now(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let sh = &self.shared;
        if let Ok(folders) = sh.store.folders(sh.account.id) {
            let mut dirty = sh.dirty.lock().unwrap();
            dirty.extend(folders.iter().filter(|f| f.role == Some(FolderRole::Inbox)).map(|f| f.id));
            dirty.extend(*sh.focus.borrow());
        }
        sh.counts_due.store(true, std::sync::atomic::Ordering::SeqCst);
        let mut asked = 0;
        sh.check.send_modify(|n| {
            *n += 1;
            asked = *n;
        });
        sh.refresh.notify_one();
        sh.graph_refresh.notify_one();
        let mut answered = sh.checked.subscribe();
        async move {
            let _ = tokio::time::timeout(CHECK_WAIT, answered.wait_for(|done| done.iter().all(|&n| n >= asked))).await;
        }
    }

    /// A user action was queued: send it when due.
    pub fn wake_outbox(&self) {
        self.shared.outbox.notify_one();
    }

    /// There's more to download (attachments are now kept): wake the body workers.
    pub fn wake_bodies(&self) {
        self.shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
        self.shared.new_headers.notify_waiters();
    }

    /// A message was queued for sending (or taken back): re-check the send queue.
    pub fn wake_sender(&self) {
        self.shared.sender.notify_one();
        self.shared.later.notify_one();
    }

    /// Something the user asks of a message waiting on the server to be sent later (#26).
    pub fn ask_later(&self, req: later::LaterRequest) {
        if let Err(mpsc::error::SendError(req)) = self.later_tx.send(req) {
            let _ = req.reply.send(Err(anyhow::anyhow!("This account isn't connected.")));
        }
    }

    /// Make or delete folders, on the interactive connection.
    pub fn folder_op(&self, req: FolderRequest) {
        if let Err(mpsc::error::SendError(Job::Folder(req))) = self.urgent_tx.send(Job::Folder(req)) {
            let _ = req.reply.send(Err(anyhow::anyhow!("This account isn't connected.")));
        }
    }

    /// Fetch an omitted attachment on the interactive connection.
    pub fn fetch_part(&self, req: PartRequest) {
        if let Err(mpsc::error::SendError(Job::Part(req))) = self.urgent_tx.send(Job::Part(req)) {
            let _ = req.reply.send(Err(anyhow::anyhow!("account is not syncing")));
        }
    }

    pub fn status(&self) -> SyncStatus {
        self.shared.status.lock().unwrap().clone()
    }

    pub fn stop(&self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

impl Drop for AccountSync {
    fn drop(&mut self) {
        self.stop();
    }
}

fn initial_status(account_id: i64) -> SyncStatus {
    SyncStatus { account_id, phase: SyncPhase::Connecting, folder_id: None, done: 0, total: 0, message: None }
}

/// Publish one coherent status per account: header work while there is any, otherwise body
/// download progress. Emitted on change, at most once a second, so the UI can't get stuck on
/// a stale intermediate state.
async fn status_task(shared: Arc<Shared>) {
    use std::sync::atomic::Ordering;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    // Download progress, counted only when something changed it (and once a minute regardless):
    // counting every second with nothing to download kept a quarter of a core busy and the
    // read connection, which the window's queries share, taken.
    let mut counted: Option<(u64, u64)> = None;
    let mut last_count = tokio::time::Instant::now();
    loop {
        tick.tick().await;
        let mut s = shared.header.lock().unwrap().clone();
        if s.phase == SyncPhase::Idle && shared.options.download_bodies {
            let stale = last_count.elapsed() >= Duration::from_secs(60);
            if shared.progress_dirty.swap(false, Ordering::SeqCst) || stale || counted.is_none() {
                counted = shared.store.count_missing_bodies(shared.account.id).ok();
                last_count = tokio::time::Instant::now();
            }
            if let Some((total, have)) = counted {
                // Messages skipped this session (repeated failures) aren't "pending".
                let skipped = shared.body_failures.lock().unwrap().values().filter(|&&n| n >= MAX_BODY_FAILURES).count() as u64;
                let total = total.saturating_sub(skipped);
                if have < total {
                    s = SyncStatus { phase: SyncPhase::Bodies, folder_id: None, done: have, total, ..s };
                }
            }
        }
        let changed = {
            let mut cur = shared.status.lock().unwrap();
            let changed = (cur.phase, cur.folder_id, cur.done, cur.total, &cur.message)
                != (s.phase, s.folder_id, s.done, s.total, &s.message);
            *cur = s.clone();
            changed
        };
        if changed {
            shared.emit(CoreEvent::Sync(s));
        }
    }
}

/// `$cmd` (one IMAP command on `$conn`) under the stall timeout: fails if the server goes quiet
/// or the computer sleeps, as well as with the command's own error. A dead connection (after
/// sleep, a network change) would otherwise leave the command waiting indefinitely.
macro_rules! guarded {
    ($conn:expr, $what:expr, $cmd:expr) => {{
        let activity = $conn.activity();
        imap::stall_timeout(&activity, STALL_TIMEOUT, $what, $cmd).await.and_then(|r| r.map_err(anyhow::Error::from))
    }};
}

/// A connection that moves no data for this long during a sync step is considered stalled:
/// it's dropped and reconnected. Measured as inactivity, not total time, so a big chunk on a
/// slow link is never cut off while it's still arriving.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// A connection quiet for this long is asked first (`answers`) before queued changes, an opened
/// message or an attachment go on it: one the server or the network dropped without a word would
/// otherwise hold them for the stall timeout, or for the system's TCP keepalive, minutes.
const QUIET_CHECK: Duration = Duration::from_secs(15);

/// The connection answers a NOOP within 10 s. One dropped without a word can leave it
/// unanswered for minutes.
async fn answers(c: &mut dyn MailSession) -> bool {
    matches!(tokio::time::timeout(Duration::from_secs(10), c.noop()).await, Ok(Ok(_)))
}
/// How long a check for new mail is waited for (shown as "Updating…") at most.
const CHECK_WAIT: Duration = Duration::from_secs(20);

/// Mark check `n` answered by task `slot` (see `Shared::checked`).
fn answered(shared: &Shared, slot: usize, n: u64) {
    shared.checked.send_if_modified(|done| {
        let changed = done[slot] != n;
        done[slot] = n;
        changed
    });
}

/// Run a connection-owning task forever, reconnecting with exponential backoff.
async fn supervise<F>(name: &'static str, shared: Arc<Shared>, f: F)
where
    F: Fn(Arc<Shared>) -> BoxFuture<'static, Result<()>>,
{
    let mut backoff = Duration::from_secs(1);
    let mut check = shared.check.subscribe();
    let mut woke = imap::wake_watch();
    loop {
        let started = std::time::Instant::now();
        let limited;
        match f(shared.clone()).await {
            Ok(()) => return,
            Err(e) => {
                tracing::warn!(account = shared.account.email, task = name, "sync error: {}", crate::imap::readable(&e));
                limited = imap::is_limit_error(&e);
                if name == "headers" && !imap::is_auth_error(&e) {
                    let phase = if limited {
                        SyncPhase::Limited
                    } else if imap::is_network_error(&e) {
                        SyncPhase::Offline
                    } else {
                        SyncPhase::Error
                    };
                    shared.set_status(phase, None, 0, 0, Some(format!("{e:#}")));
                }
                if limited {
                    // Connections are scarce: wait longer, with jitter so several of our
                    // instances (or tasks) don't all retry at the same moment.
                    backoff = backoff.max(Duration::from_secs(15));
                    let jitter = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.subsec_millis() as u64 * 10)
                        .unwrap_or(0);
                    tokio::time::sleep(Duration::from_millis(jitter)).await;
                }
            }
        }
        if started.elapsed() > Duration::from_secs(60) {
            backoff = Duration::from_secs(1);
        }
        if let Some(why) = wait_to_retry(backoff, limited, &mut check, &mut woke).await {
            tracing::info!(account = shared.account.email, task = name, "{why}: reconnecting without waiting");
            backoff = Duration::from_secs(1);
        } else {
            backoff = (backoff * 2).min(Duration::from_secs(120));
        }
    }
}

/// Wait `backoff` before connecting again. Ended sooner (and why) by the user checking for new
/// mail, or by the computer waking from sleep: after an outage the wait has grown to two minutes,
/// long after the network is back. Only a check asked for from now on, but also a wake since the
/// last wait: that's what broke the connection. Not at the connection limit (`limited`), where
/// retrying sooner only makes it worse.
async fn wait_to_retry(backoff: Duration, limited: bool, check: &mut watch::Receiver<u64>, woke: &mut watch::Receiver<u64>) -> Option<&'static str> {
    check.mark_unchanged();
    tokio::select! {
        _ = tokio::time::sleep(backoff) => None,
        r = check.changed(), if !limited => r.is_ok().then_some("checking now"),
        r = woke.changed(), if !limited => r.is_ok().then_some("woke from sleep"),
    }
}

async fn header_task(shared: Arc<Shared>) -> Result<()> {
    shared.set_status(SyncPhase::Connecting, None, 0, 0, None);
    let connected = std::time::Instant::now();
    let mut conn = shared.connect().await?;
    let mut focus = shared.focus.clone();
    let account = &shared.account;
    // When each folder's look under way began (`Shared::looked`).
    let mut began: HashMap<i64, std::time::Instant> = HashMap::new();
    // The first pass after connecting, and one the user asked for (checking for new mail).
    let mut reported_pass = true;
    // Checking for new mail starts over as at startup: a new connection (the old one may have
    // died quietly), then a reported pass over every folder.
    let mut reconnect = false;
    let mut last_full_sweep: Option<tokio::time::Instant> = None;
    // When the folder for sent mail was last looked at (`Shared::sent_due`).
    let mut sent_looked: Option<tokio::time::Instant> = None;
    let mut woke = imap::wake_watch();
    let mut check = shared.check.subscribe();

    loop {
        // A check asked for before this pass is answered by it.
        let pass_check = *check.borrow_and_update();
        if std::mem::take(&mut reconnect) {
            shared.set_status(SyncPhase::Connecting, None, 0, 0, None);
            // the old connection is dropped (closed) as this one replaces it
            conn = shared.connect().await?;
        }
        // Folder structure first, every pass, so new/renamed folders appear promptly. Only the
        // first pass after connecting, or a check for new mail, is reported (each folder as it's
        // checked): routine re-checks aren't news.
        if reported_pass {
            shared.set_status(SyncPhase::Folders, None, 0, 0, None);
        }
        let listed = guarded!(conn, "listing folders", conn.list_folders())?;
        shared.store.sync_folder_list_from(account.id, &listed, shared.service.lists_every_folder())?;
        shared.emit(CoreEvent::FoldersChanged { account_id: account.id });

        let mut done: HashSet<i64> = HashSet::new();
        let mut started: HashSet<i64> = HashSet::new();
        // Said to have changed: their flags are checked whole this pass (`FolderCtx::flags_now`).
        let mut changed: HashSet<i64> = HashSet::new();
        // The full count sweep waits for the folders new mail is in (`counts_wait`).
        let mut sweep_waits = true;
        let refresh = tokio::time::Instant::now() + shared.options.refresh_interval;
        // Full count sweep (one STATUS per folder; ~15 s for 150 folders) at most every
        // FULL_SWEEP_INTERVAL. In between, pushes keep the Inbox and focused folder current and
        // folders that sync saw change are recounted individually.
        if last_full_sweep.is_none_or(|t| t.elapsed() >= FULL_SWEEP_INTERVAL) {
            shared.counts_due.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        reported_pass = false;

        loop {
            let epoch = shared.store.local_epoch();
            // A pending user action (archive, move, ...) hasn't reached the server yet: syncing
            // now would put the message back. Wait for the outbox to drain (normally ≤ 5 s).
            if shared.store.has_pending_ops(account.id)? {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    _ = shared.refresh.notified() => {}
                }
                continue;
            }
            // Counts: after the pass's first step, every folder's once new mail is in
            // (`counts_wait`), or whenever there's nothing else to do. Not while folders wait to be
            // synced: a count would get ahead of the list (an unread "1" with no new message).
            if !started.is_empty() && shared.dirty.lock().unwrap().is_empty() {
                if !sweep_waits && shared.counts_due.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    sweep_counts(&shared, conn.as_mut(), None).await?;
                    last_full_sweep = Some(tokio::time::Instant::now());
                } else {
                    let dirty: HashSet<i64> = std::mem::take(&mut *shared.counts_dirty.lock().unwrap());
                    if !dirty.is_empty() {
                        sweep_counts(&shared, conn.as_mut(), Some(&dirty)).await?;
                    }
                }
            }
            let folders = shared.store.folders(account.id)?;
            let label_folders = gmail_label_map(&folders);
            let current_focus = *focus.borrow_and_update();
            let mut plan = shared.strategy.plan(account, &folders, current_focus, conn.gmail());
            // Server-pushed changes jump the queue and get a fresh incremental check: the folder
            // on screen first, then the Inbox, All Mail (a long step on big accounts) last.
            let mut dirty: Vec<i64> = shared.dirty.lock().unwrap().drain().collect();
            let role_of = |id: &i64| folders.iter().find(|f| f.id == *id).and_then(|f| f.role);
            dirty.sort_by_key(|id| {
                (Some(*id) != current_focus, role_of(id) != Some(FolderRole::Inbox), role_of(id) == Some(FolderRole::All), *id)
            });
            for id in dirty.iter().rev() {
                changed.insert(*id);
                done.remove(id);
                started.remove(id);
                plan.retain(|p| p != id);
                plan.insert(0, *id);
            }
            // New mail in the Inbox: what the user sent from another device, again.
            let sent = sent_folder(&folders, conn.gmail()).filter(|id| plan.contains(id));
            if shared.sent_due.load(std::sync::atomic::Ordering::SeqCst) && sent_looked.is_none_or(|t| t.elapsed() >= shared.options.sent_apart) {
                match sent {
                    // (One that isn't synced whole yet goes on as it was.)
                    Some(id) if shared.store.folder_sync_state(id)?.complete => {
                        done.remove(&id);
                        started.remove(&id);
                    }
                    _ => shared.sent_due.store(false, std::sync::atomic::Ordering::SeqCst),
                }
            }
            let Some(&next) = plan.iter().find(|id| !done.contains(id)) else {
                if shared.counts_due.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    sweep_counts(&shared, conn.as_mut(), None).await?;
                    last_full_sweep = Some(tokio::time::Instant::now());
                    continue;
                }
                let dirty: HashSet<i64> = std::mem::take(&mut *shared.counts_dirty.lock().unwrap());
                if !dirty.is_empty() {
                    sweep_counts(&shared, conn.as_mut(), Some(&dirty)).await?;
                    continue;
                }
                // Everything is in sync: wait for the user to switch folders or the refresh timer.
                shared.set_status(SyncPhase::Idle, None, 0, 0, None);
                answered(&shared, 0, pass_check);
                tokio::select! {
                    // The connection didn't survive the sleep, and the refresh timer's clock
                    // stopped during it: start over now (a fresh pass also recounts everything).
                    _ = woke.changed() => return Err(imap::disconnected("woke from sleep; reconnecting".into())),
                    r = focus.changed() => {
                        r?;
                        if let Some(f) = *focus.borrow() {
                            done.remove(&f);
                            started.remove(&f);
                        }
                        continue;
                    }
                    // Checked now: start over as at startup (see `reconnect`).
                    _ = check.changed() => {
                        reported_pass = true;
                        reconnect = true;
                        break;
                    }
                    _ = shared.refresh.notified() => continue,
                    _ = tokio::time::sleep_until(refresh) => break,
                    _ = tokio::time::sleep_until(sent_looked.unwrap_or(refresh) + shared.options.sent_apart), if shared.sent_due.load(std::sync::atomic::Ordering::SeqCst) => continue,
                    // No push for new mail: the Inbox alone, sooner than the next pass (one
                    // request through Graph; the whole pass lists every folder too).
                    _ = tokio::time::sleep(shared.options.inbox_poll), if !conn.pushes() => {
                        if let Some(inbox) = folders.iter().find(|f| f.role == Some(FolderRole::Inbox)) {
                            shared.dirty.lock().unwrap().insert(inbox.id);
                        }
                        continue;
                    }
                }
            };
            let folder = folders.iter().find(|f| f.id == next).expect("planned folder exists");

            let report = |p: Progress| match p {
                Progress::Changed(ids) => {
                    shared.new_headers.notify_waiters();
            shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
                    shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
                    shared.counts_dirty.lock().unwrap().extend(ids.iter().copied());
                    shared.emit(CoreEvent::MessagesChanged { folder_ids: ids });
                }
                Progress::Headers { folder_id, done, total } => {
                    shared.set_status(SyncPhase::Headers, Some(folder_id), done, total, None);
                }
                Progress::NewMail { folder_id, at } => shared.new_mail(folder_id, &at),
            };
            let mut ask_now = false;
            if Some(next) == sent {
                // (Before the step: mail that comes during it has it looked at once more.)
                ask_now = shared.sent_due.swap(false, std::sync::atomic::Ordering::SeqCst);
                sent_looked = Some(tokio::time::Instant::now());
            }
            let first_in_pass = started.insert(next);
            if first_in_pass {
                began.insert(next, std::time::Instant::now());
            }
            let ctx = FolderCtx {
                store: &shared.store,
                account,
                folder,
                label_folders: &label_folders,
                first_in_pass,
                flags_now: changed.remove(&next) || Some(next) == current_focus || folder.role == Some(FolderRole::Inbox),
                ask_now,
                epoch,
                report: &report,
            };
            shared.note_folder(next);
            let activity = conn.activity();
            let what = format!("syncing {}", folder.raw_name);
            let step = imap::stall_timeout(&activity, STALL_TIMEOUT, &what, conn.sync_step(&ctx)).await?;
            sweep_waits = counts_wait(&shared, &folders, &plan, &started)?;
            match step {
                Ok(Step::Done) => {
                    done.insert(next);
                    if let Some(at) = began.get(&next) {
                        let before = shared.looked.lock().unwrap().insert(next, *at);
                        // The first look since connecting: a missed snooze may have waited for it.
                        if before.is_none_or(|b| b < connected) {
                            shared.snooze.notify_one();
                        }
                    }
                }
                Ok(Step::More) => {}
                Err(e) if e.is::<crate::store::SyncSuperseded>() => {
                    // The user acted while this ran: redo the folder once that's on the server.
                    started.remove(&next);
                    shared.dirty.lock().unwrap().insert(next);
                }
                Err(e) => {
                    // A broken folder shouldn't stall the rest; skip it this pass. Connection
                    // errors will surface again on the next folder and trigger a reconnect.
                    tracing::warn!(folder = folder.raw_name, "folder sync failed: {}", crate::imap::readable(&e));
                    done.insert(next);
                    if guarded!(conn, "checking the connection", conn.noop()).is_err() {
                        return Err(e);
                    }
                }
            }
        }
    }
}

/// How long an IDLE push waits for pending actions to be sent before handing the folder to the
/// headers task (the undo window is 5 s).
const PUSH_WAITS_FOR_OUTBOX: Duration = Duration::from_secs(12);

/// Where what the user sends from another device is: All Mail on Gmail (its Sent is a label), else
/// Sent.
fn sent_folder(folders: &[Folder], gmail: bool) -> Option<i64> {
    let role = if gmail { FolderRole::All } else { FolderRole::Sent };
    folders.iter().find(|f| f.role == Some(role)).map(|f| f.id)
}

/// Whether the full count sweep waits for a folder of this pass that new mail comes in: the one on
/// screen, the Inbox, and what's sent from another device, which is only in All Mail (Gmail) or
/// Sent. With 150 folders a sweep took 25 s, and a chat went without the user's own replies that
/// long. Not for one that isn't synced whole yet: a first sync takes far longer than the counts.
fn counts_wait(shared: &Shared, folders: &[Folder], plan: &[i64], started: &HashSet<i64>) -> Result<bool> {
    let focus = *shared.focus.borrow();
    for f in folders.iter().filter(|f| plan.contains(&f.id) && !started.contains(&f.id)) {
        let new_mail = Some(f.id) == focus || matches!(f.role, Some(FolderRole::Inbox | FolderRole::All | FolderRole::Sent));
        if new_mail && shared.store.folder_sync_state(f.id)?.complete {
            return Ok(true);
        }
    }
    Ok(false)
}

/// How often every folder's counts are refreshed with STATUS (changed folders sooner).
const FULL_SWEEP_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// STATUS sweep: total/unread for every selectable folder (or just `only`), on the caller's
/// connection.
async fn sweep_counts(shared: &Shared, conn: &mut dyn MailSession, only: Option<&HashSet<i64>>) -> Result<()> {
    let folders = shared.store.folders(shared.account.id)?;
    // Folders synced directly (Gmail labels aren't: their contents come from All Mail).
    let synced: HashSet<i64> = shared.strategy.plan(&shared.account, &folders, None, conn.gmail()).into_iter().collect();
    let mut behind = Vec::new();
    let wanted = folders.iter().filter(|f| f.selectable && only.is_none_or(|o| o.contains(&f.id)));
    for (i, f) in wanted.enumerate() {
        // A stall ends the sweep (the connection is gone); a folder's own error doesn't.
        shared.note_folder(f.id);
        let activity = conn.activity();
        match imap::stall_timeout(&activity, STALL_TIMEOUT, "counting messages", conn.counts(&f.raw_name)).await? {
            Ok((total, unread)) => {
                // A fully synced folder shows what's stored, so its badge never promises mail the
                // list can't show yet; the server's counts only tell whether it's behind. Others
                // (a first sync under way, Gmail labels) show the server's.
                if synced.contains(&f.id) && shared.store.folder_sync_state(f.id)?.complete {
                    let stored = shared.store.local_counts(f.id)?;
                    shared.store.set_folder_counts(f.id, stored.0, stored.1)?;
                    // Where they disagree, mail we haven't seen (or still show, or show read when
                    // it's unread) is waiting: sync it now, once per change of the server's counts
                    // (`count_sync_due`). Once it's stored, the recount after the sync updates the
                    // badge with the list.
                    // Gmail's STATUS of All Mail counts more than SELECTing it lists (113,400 vs
                    // 113,388 on a real account, every message accounted for): only its unread
                    // count can be compared.
                    let total = if conn.gmail() && f.role == Some(FolderRole::All) { stored.0 } else { total };
                    let server = (total, unread);
                    let mut seen = shared.count_mismatch.lock().unwrap();
                    let now = std::time::Instant::now();
                    if count_sync_due(seen.get(&f.id).copied(), server, stored, now) {
                        seen.insert(f.id, (server, now));
                        tracing::info!(folder = f.raw_name, ?server, ?stored, "counts differ; syncing the folder");
                        behind.push(f.id);
                    }
                } else {
                    shared.store.set_folder_counts(f.id, total, unread)?;
                }
            }
            Err(e) => tracing::debug!(folder = f.raw_name, "STATUS failed: {e:#}"),
        }
        if i % 10 == 9 {
            shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
        }
    }
    shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
    // Every full sweep: local copies of sent mail the server's copy didn't take over.
    if only.is_none() {
        match shared.store.drop_matched_local_copies(Some(shared.account.id)) {
            Ok(changed) if !changed.is_empty() => shared.emit(CoreEvent::MessagesChanged { folder_ids: changed }),
            Ok(_) => {}
            Err(e) => tracing::warn!("dropping matched local copies: {e:#}"),
        }
        match shared.store.drop_resolved_stand_ins(Some(shared.account.id)) {
            Ok(changed) if !changed.is_empty() => shared.emit(CoreEvent::MessagesChanged { folder_ids: changed }),
            Ok(_) => {}
            Err(e) => tracing::warn!("dropping replaced moved copies: {e:#}"),
        }
        match shared.store.drop_switch_leftovers(shared.account.id) {
            Ok(changed) if !changed.is_empty() => shared.emit(CoreEvent::MessagesChanged { folder_ids: changed }),
            Ok(_) => {}
            Err(e) => tracing::warn!("dropping copies a switch left: {e:#}"),
        }
        if let Err(e) = shared.store.drop_strays(shared.account.id, &mut shared.strays.lock().unwrap()) {
            tracing::warn!("dropping messages left in no folder: {e:#}");
        }
    }
    if !behind.is_empty() {
        shared.dirty.lock().unwrap().extend(behind);
        shared.refresh.notify_one();
    }
    Ok(())
}

/// Snoozes whose time has come go off (see `tags::SNOOZE_PREFIX`): checked every 30 s by the
/// wall clock, at once after the computer wakes (a time that passed while asleep comes right
/// after, once its folder has been looked at), and whenever headers arrive (a snooze set elsewhere
/// that's already due).
/// Several clients may set off the same snooze: their commands address it by UID, and doing
/// it twice changes nothing.
/// One queued Graph change (`ServerOp::Graph`).
async fn run_graph_op(shared: &Shared, op: &crate::actions::ServerOp) -> Result<()> {
    use crate::graph::{Change, GraphRejected};
    if let crate::actions::ServerOp::GraphReport { message_id, junk } = op {
        // Teaching the filter is a bonus: never a reason to undo the move.
        if let Some(graph) = &shared.graph {
            if let Err(e) = graph.report(message_id, *junk).await {
                tracing::warn!("reporting <{message_id}> as {}: {}", if *junk { "junk" } else { "not junk" }, crate::imap::readable(&e));
            }
        }
        return Ok(());
    }
    let crate::actions::ServerOp::Graph { message_id, keyword, category, on } = op else { unreachable!() };
    let Some(graph) = &shared.graph else {
        return Err(GraphRejected("tags and snooze through Microsoft Graph are turned off for this account".into()).into());
    };
    let change = match category {
        Some((name, color)) => Change::Category { name, color, on: *on },
        None => Change::Marker { keyword, on: *on },
    };
    graph.apply(message_id, change).await
}

/// A Microsoft account's tags and snooze as Graph has them, every few minutes and after our
/// own changes went out: categories and markers set or removed elsewhere (Outlook, another
/// machine) reach the messages here. Nothing while changes of ours wait to go out.
async fn graph_task(shared: Arc<Shared>) {
    // (A shared mailbox's mail can go through Graph; its tags and snooze don't.)
    let Some(graph) = shared.graph.clone().filter(|_| shared.account.graph) else { return };
    let mut woke = imap::wake_watch();
    loop {
        if !shared.auth_failed.load(std::sync::atomic::Ordering::SeqCst) {
            match graph_sync(&shared, &graph).await {
                Ok(n) if n > 0 => tracing::info!(n, "tags and snooze from Microsoft Graph"),
                Ok(_) => {}
                Err(e) => tracing::warn!("Microsoft Graph: {e:#}"),
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(180)) => {}
            _ = woke.changed() => {}
            _ = shared.graph_refresh.notified() => {}
        }
    }
}

/// Bring the messages' tags and markers in line with Graph; how many changed.
async fn graph_sync(shared: &Shared, graph: &crate::graph::Graph) -> Result<usize> {
    let account_id = shared.account.id;
    if shared.store.has_pending_ops(account_id)? {
        return Ok(0);
    }
    let epoch = shared.store.local_epoch();
    let began = std::time::Instant::now();
    let looked = || {
        *shared.graph_looked.lock().unwrap() = Some(began);
        shared.snooze.notify_one();
    };
    let snap = graph.snapshot().await?;
    // Each category on a message is a tag: the one with its name, or a new one. Categories no
    // message has (Outlook.com starts every mailbox with six, "Red category" and so on) don't
    // become tags: the tag list is every account's.
    let defs = shared.store.tags()?;
    let used: HashSet<String> = snap.tagged.values().flatten().map(|n| n.to_lowercase()).collect();
    let mut tag_for = HashMap::new();
    let mut new_tags = false;
    for (name, color) in &snap.categories {
        let key = name.to_lowercase();
        let keyword = match defs.iter().find(|d| d.defined && d.name.to_lowercase() == key) {
            Some(d) => d.keyword.clone(),
            None if used.contains(&key) => {
                new_tags = true;
                shared.store.set_tag(None, name, color)?
            }
            None => continue,
        };
        tag_for.insert(key, keyword);
    }
    if new_tags {
        shared.emit(CoreEvent::FoldersChanged { account_id });
    }
    let mut updates = Vec::new();
    for (id, mid, stored) in shared.store.account_message_keywords(account_id)? {
        let have = crate::tags::parse(&stored);
        let mut next: Vec<String> = have.iter().filter(|k| !crate::tags::kept_by_graph(k)).cloned().collect();
        next.extend(crate::graph::keywords_from(&snap, &mid, &tag_for));
        let next = crate::tags::join(&next);
        if next != crate::tags::join(&have) {
            updates.push((id, next));
        }
    }
    if updates.is_empty() {
        looked();
        return Ok(0);
    }
    match shared.store.set_keywords_since(Some(epoch), &updates) {
        Ok(folder_ids) => {
            looked();
            shared.emit(CoreEvent::MessagesChanged { folder_ids });
            // A snooze set elsewhere may be due already.
            shared.new_headers.notify_waiters();
            Ok(updates.len())
        }
        // Something changed here meanwhile: next time.
        Err(e) if e.is::<crate::store::SyncSuperseded>() => Ok(0),
        Err(e) => Err(e),
    }
}

/// Since when this computer has been up without a break, as `snooze_task` knows it.
struct Up {
    at: std::time::Instant,
    /// The same by the wall clock (Unix seconds).
    unix: i64,
}

impl Up {
    fn now() -> Up {
        Up { at: std::time::Instant::now(), unix: unix_now() }
    }
}

fn unix_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

async fn snooze_task(shared: Arc<Shared>) {
    let mut woke = imap::wake_watch();
    let mut up = Up::now();
    let mut last = up.unix;
    loop {
        // (The wait ending may come before the wake is noticed: the wall clock tells.)
        if unix_now() - last > 50 {
            up = Up::now();
        }
        last = unix_now();
        if let Err(e) = wake_snoozed(&shared, &up) {
            tracing::warn!("waking snoozed mail: {}", crate::imap::readable(&e));
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(30)) => {}
            _ = woke.changed() => up = Up::now(),
            _ = shared.new_headers.notified() => {}
            _ = shared.snooze.notified() => {}
        }
    }
}

/// Sets off what's due. One whose time passed while the app was closed or the computer asleep
/// (before `up`) may have gone off on another computer since, and been read or archived there:
/// it waits until the server has been asked since, or it would come back once more.
fn wake_snoozed(shared: &Shared, up: &Up) -> Result<()> {
    let account_id = shared.account.id;
    let mut due = shared.store.snoozed_due(account_id, unix_now())?;
    if due.is_empty() {
        return Ok(());
    }
    let by_graph = shared.account.graph && shared.graph.is_some();
    let graph_known = !by_graph || shared.graph_looked.lock().unwrap().is_some_and(|t| t >= up.at);
    let looked = shared.looked.lock().unwrap().clone();
    let mut known = Vec::new();
    for (id, folder) in due {
        let at = crate::tags::snoozed_until(&shared.store.message_keywords(id)?);
        if at.is_some_and(|t| t >= up.unix) || graph_known && looked.get(&folder).is_some_and(|t| *t >= up.at) {
            known.push((id, folder));
        }
    }
    due = known;
    if due.is_empty() {
        return Ok(());
    }
    tracing::info!(n = due.len(), "snoozed mail is due");
    let mut by_folder: std::collections::BTreeMap<i64, Vec<i64>> = Default::default();
    for (id, folder) in &due {
        by_folder.entry(*folder).or_default().push(*id);
    }
    for (folder, ids) in by_folder {
        crate::queue_action(&shared.store, &shared.events, crate::actions::Action::Wake, &ids, folder)?;
    }
    shared.outbox.notify_one();
    let ids: Vec<i64> = due.iter().map(|d| d.0).collect();
    let inbox = shared.store.folders(account_id)?.into_iter().find(|f| f.role == Some(FolderRole::Inbox));
    if let Some(inbox) = inbox {
        shared.emit(CoreEvent::SnoozeDue { account_id, folder_id: inbox.id, messages: shared.store.new_messages(&ids)? });
    }
    Ok(())
}

/// IMAP IDLE on one folder: the Inbox (`follow_focus == false`) or the folder on screen.
/// A push is handled right here (see `sync_pushed_folder`). IDLE is restarted every 25
/// minutes, under the 29-minute limit servers enforce. The focus watcher holds a connection
/// only while the folder on screen isn't the Inbox (which has its own watcher).
/// Right after the account's mail is switched (IMAP to Graph or back), its stored folders keep
/// the other way's names until the headers task's first folder list takes them over (about a
/// second): a task that names folders to the server waits for that, rather than asking for one
/// by a name this way doesn't know. Otherwise it goes on at once.
async fn folders_taken_over(shared: &Shared) {
    while shared.store.switch_pending(shared.account.id).unwrap_or(false) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn idle_task(shared: Arc<Shared>, follow_focus: bool) -> Result<()> {
    folders_taken_over(&shared).await;
    let mut focus = shared.focus.clone();
    let mut conn: Option<Box<dyn MailSession>> = None;
    // The (folder, server count, server change counter) last caught up on: a difference that a
    // catch-up didn't settle isn't retried until the server's side changes.
    let mut caught_up: Option<(i64, u32, Option<u64>)> = None;
    let mut check = shared.check.subscribe();
    // One for the whole task, so a wake at any moment since the connection was made counts.
    let mut woke = imap::wake_watch();
    loop {
        let inbox = shared
            .store
            .folders(shared.account.id)?
            .into_iter()
            .find(|f| f.role == Some(FolderRole::Inbox));
        let current = *focus.borrow_and_update();
        let target = if follow_focus {
            current.filter(|f| Some(*f) != inbox.as_ref().map(|i| i.id))
        } else {
            inbox.as_ref().map(|i| i.id)
        };
        let slot = if follow_focus { 2 } else { 1 };
        let Some(folder_id) = target else {
            answered(&shared, slot, u64::MAX);
            if let Some(c) = conn.take() {
                c.logout().await;
            }
            tokio::select! {
                r = focus.changed() => { r?; }
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
            continue;
        };
        let Some((_, raw)) = shared.store.folder(folder_id)? else { continue };

        let (mut c, fresh) = match conn.take() {
            Some(c) => (c, false),
            None => {
                woke.mark_unchanged();
                (shared.connect().await?, true)
            }
        };
        if !c.pushes() {
            tracing::info!("server has no IDLE; relying on polling");
            answered(&shared, slot, u64::MAX);
            c.logout().await;
            std::future::pending::<()>().await;
            unreachable!();
        }
        let mb = c.open_folder(&raw).await?;
        if !follow_focus {
            shared.note_keywords(mb.keywords);
        }
        // IDLE only reports what changes after it starts: whatever happened since the folder was
        // last synced (before the first watch, or while a push was being handled) would wait for
        // the next poll. Catch up first when the server has moved on: another message count, or
        // (CONDSTORE) another change counter, which flag changes and expunges move too.
        let stored = shared.store.local_uid_count(folder_id)?;
        let synced_modseq = shared.store.folder_sync_state(folder_id)?.highest_modseq;
        let moved = mb.exists != stored || mb.change_counter.is_some_and(|m| m != synced_modseq);
        tracing::debug!(folder = raw, server = mb.exists, stored, modseq = ?mb.change_counter, synced_modseq, "watching");
        // On a new connection (after sleep, a dropped one), catch up regardless: the folder may
        // have changed in ways the counters don't show (or don't have: no CONDSTORE).
        if (fresh || moved) && caught_up != Some((folder_id, mb.exists, mb.change_counter)) {
            caught_up = Some((folder_id, mb.exists, mb.change_counter));
            sync_pushed_folder(&shared, c.as_mut(), folder_id).await?;
            tracing::info!(folder = raw, "caught up before watching");
            conn = Some(c);
            continue;
        }
        // Watching, caught up: a check asked for until now is answered (one asked meanwhile is
        // taken up below).
        let asked = check.clone();
        let watching = Box::new(|| {
            if !asked.has_changed().unwrap_or(false) {
                answered(&shared, slot, *asked.borrow());
            }
        });
        let mut watched = focus.clone();
        let stop: BoxFuture<'_, Result<()>> = if follow_focus {
            Box::pin(async move { Ok(watched.changed().await?) })
        } else {
            Box::pin(std::future::pending())
        };
        let pushed = tokio::select! {
            r = c.watch(stop, watching) => r?,
            // IDLE is silent by design, so it has no stall timeout: after sleep, start over.
            _ = woke.changed() => return Err(imap::disconnected(format!("woke from sleep while watching {raw}; reconnecting"))),
            // Checked now: IDLE may have died quietly (a network change); a new connection,
            // which catches up on the folder before watching it again.
            _ = check.changed() => {
                caught_up = None;
                tracing::info!(folder = raw, "checking now: watching on a new connection");
                continue;
            }
        };

        if pushed {
            let t = std::time::Instant::now();
            // Handle the push right here (new mail, expunges, flag changes, counts) rather than
            // waiting for the headers task, which may be busy with a long step elsewhere.
            tokio::select! {
                r = sync_pushed_folder(&shared, c.as_mut(), folder_id) => r?,
                // It can wait for the outbox a while first. The new connection catches up.
                _ = woke.changed() => return Err(imap::disconnected(format!("woke from sleep while handling a push for {raw}; reconnecting"))),
            }
            tracing::info!(folder = raw, ms = t.elapsed().as_millis() as u64, "IDLE push handled");
        }
        conn = Some(c);
    }
}

/// One incremental step (new mail, flag changes, expunges) on a folder the server just told
/// us about, on the caller's connection. Bodies of new mail are queued at top priority.
async fn sync_pushed_folder(shared: &Shared, conn: &mut dyn MailSession, folder_id: i64) -> Result<()> {
    // A pending user action hasn't reached the server yet, and syncing now would undo it on
    // screen. The outbox sends it within its undo window, so wait for that here: handing the
    // push to the headers task instead can leave new mail waiting behind a long step elsewhere
    // (tens of seconds on a large All Mail). Only if the outbox stays busy is it handed over.
    let deadline = tokio::time::Instant::now() + PUSH_WAITS_FOR_OUTBOX;
    let epoch = loop {
        let epoch = shared.store.local_epoch();
        if !shared.store.has_pending_ops(shared.account.id)? {
            break epoch;
        }
        if tokio::time::Instant::now() >= deadline {
            shared.dirty.lock().unwrap().insert(folder_id);
            shared.refresh.notify_one();
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    let folders = shared.store.folders(shared.account.id)?;
    let Some(folder) = folders.iter().find(|f| f.id == folder_id) else { return Ok(()) };
    let label_folders = gmail_label_map(&folders);
    let report = |p: Progress| match p {
        Progress::Changed(ids) => {
            shared.new_headers.notify_waiters();
            // Other folders touched (e.g. Gmail labels) are recounted by the headers task.
            shared.counts_dirty.lock().unwrap().extend(ids.iter().copied().filter(|&id| id != folder_id));
            shared.emit(CoreEvent::MessagesChanged { folder_ids: ids });
        }
        Progress::NewMail { folder_id, at } => shared.new_mail(folder_id, &at),
        Progress::Headers { .. } => {}
    };
    let ctx = FolderCtx {
        store: &shared.store,
        account: &shared.account,
        folder,
        label_folders: &label_folders,
        first_in_pass: true,
        flags_now: true,
        ask_now: true,
        epoch,
        report: &report,
    };
    let activity = conn.activity();
    let what = format!("handling a push for {}", folder.raw_name);
    match imap::stall_timeout(&activity, STALL_TIMEOUT, &what, conn.sync_step(&ctx)).await? {
        Err(e) if e.is::<crate::store::SyncSuperseded>() => {
            // The user acted meanwhile: hand the folder to the headers task (see above).
            shared.dirty.lock().unwrap().insert(folder_id);
            shared.refresh.notify_one();
            return Ok(());
        }
        r => {
            r?;
        }
    }
    // This folder's counts, now (the other folders catch up in the headers task's next sweep):
    // once fully synced, what's stored, like the sweep (the badge matches the list); during a
    // first sync, the server's.
    if shared.store.folder_sync_state(folder_id)?.complete {
        let (total, unread) = shared.store.local_counts(folder_id)?;
        shared.store.set_folder_counts(folder_id, total, unread)?;
    } else {
        let (total, unread) = conn.open_counts(&folder.raw_name).await?;
        shared.store.set_folder_counts(folder_id, total, unread)?;
    }
    shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
    if !shared.counts_dirty.lock().unwrap().is_empty() {
        shared.refresh.notify_one();
    }
    Ok(())
}

fn preferred_body_folder(shared: &Shared) -> Option<i64> {
    // For Gmail every message is in All Mail, so download from there to stay on one SELECT.
    if !*shared.gmail.lock().unwrap() {
        return None;
    }
    shared
        .store
        .folders(shared.account.id)
        .ok()?
        .into_iter()
        .find(|f| f.role == Some(FolderRole::All))
        .map(|f| f.id)
}

/// Download bodies, fetching each from `preferred` when the message is there.
/// `whole` skips BODYSTRUCTURE and fetches complete messages (the fallback for messages whose
/// structure the IMAP parser can't handle).
async fn download(
    shared: &Shared,
    conn: &mut dyn MailSession,
    ids: &[i64],
    preferred: Option<i64>,
    announce: bool,
    whole: bool,
) -> Result<HashSet<i64>> {
    // An account kept for offline use downloads everything, attachments included.
    let keep = shared.store.keeps_attachments(shared.account.id)?;
    let whole = whole || keep;
    // Group by the folder we can fetch each message from.
    let mut by_folder: HashMap<String, Vec<(Address, i64)>> = HashMap::new();
    for &id in ids {
        if let Some(loc) = shared.store.body_location(id, preferred, shared.service.addressing())? {
            if let Some(at) = Address::of(&loc, shared.service.addressing()) {
                by_folder.entry(loc.raw_name).or_default().push((at, id));
            }
        }
    }
    let mut changed = HashSet::new();
    let mut stored = HashSet::new();
    for (raw_name, items) in by_folder {
        let at: Vec<Address> = items.iter().map(|(a, _)| a.clone()).collect();
        let by_address: HashMap<Address, i64> = items.into_iter().collect();
        let downloaded = conn.fetch_messages(&raw_name, &at, whole).await?;

        for service::Fetched { at, raw, omitted } in downloaded {
            let Some(&id) = by_address.get(&at) else { continue };
            let (snippet, has_att) = mime::body_summary(&raw);
            // A whole message an account doesn't keep attachments for (the fallback after a failed
            // partial download, or one the server described as having none) is stored as the
            // partial download would have stored it: true attachments left out, fetched again
            // when opened.
            let (raw, omitted) = match omitted {
                None if has_att && !keep => match crate::partial::strip_local(&raw, at.seed()) {
                    Some((stripped, parts)) => (stripped, Some(serde_json::to_string(&parts)?)),
                    None => (raw, None),
                },
                other => (raw, other),
            };
            shared.store.store_body(id, &raw, snippet.as_deref(), has_att || omitted.is_some(), omitted.as_deref())?;
            stored.insert(id);
            changed.extend(shared.store.folders_of_message(id)?);
            if announce {
                shared.emit(CoreEvent::MessageReady { id });
            }
        }
    }
    if !stored.is_empty() {
        shared.progress_dirty.store(true, std::sync::atomic::Ordering::SeqCst);
        shared.announce_stored(&stored);
    }
    if !changed.is_empty() {
        shared.emit(CoreEvent::MessagesChanged { folder_ids: changed.into_iter().collect() });
    }
    Ok(stored)
}

/// When to try connecting again after a failure: at once at first, then after `wait`, which
/// doubles with each failure up to 30 s.
struct Retry {
    at: std::time::Instant,
    wait: Duration,
}

impl Default for Retry {
    fn default() -> Retry {
        Retry { at: std::time::Instant::now(), wait: Duration::from_secs(1) }
    }
}

impl Retry {
    fn due(&self) -> bool {
        std::time::Instant::now() >= self.at
    }

    fn failed(&mut self) {
        self.at = std::time::Instant::now() + self.wait;
        self.wait = (self.wait * 2).min(Duration::from_secs(30));
    }
}

/// Dedicated connection for work the user is waiting on (opened messages, flag changes).
/// Connected up front and kept alive, never busy with background downloads, and it fetches
/// from the folder on screen (already selected, small) rather than Gmail's huge All Mail.
async fn interactive_task(shared: Arc<Shared>, mut rx: mpsc::UnboundedReceiver<Job>) {
    folders_taken_over(&shared).await;
    const KEEPALIVE: Duration = Duration::from_secs(4 * 60);
    let mut conn: Option<Box<dyn MailSession>> = None;
    let mut woke = imap::wake_watch();
    // After a failed connect, the next waits a while (1 s, doubling to 30 s), however many
    // messages are asked for meanwhile: with no network yet (just started, just woken) each
    // one tried again at once, hundreds a second.
    let mut retry = Retry::default();
    loop {
        if conn.is_none() && retry.due() {
            match shared.connect().await {
                Ok(c) => {
                    conn = Some(c);
                    retry = Retry::default();
                }
                Err(e) => {
                    tracing::warn!(retry_in_s = retry.wait.as_secs(), "interactive connect failed: {e:#}");
                    retry.failed();
                }
            }
        }
        // Pre-select the folder on screen so the first click doesn't pay for SELECT.
        let focus = *shared.focus.borrow();
        if let (Some(c), Some(focus)) = (conn.as_mut(), focus) {
            if let Ok(Some((_, raw))) = shared.store.folder(focus) {
                if guarded!(c, "selecting the folder on screen", c.prepare(&raw)).is_err() {
                    conn = None;
                }
            }
        }

        // Queued user actions go first: they're what the user is waiting on.
        if let Some(c) = conn.as_mut() {
            // It steps aside for what the user asked for meanwhile (an opened message, a folder
            // change), and goes on after it.
            if let Err(e) = run_outbox(&shared, c.as_mut(), Some(&rx), None).await {
                tracing::debug!("outbox: {}", crate::imap::readable(&e));
                conn = None;
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
        }
        let next_due = shared.store.next_op_due(shared.account.id).ok().flatten();
        let until_due = next_due.map(|t| Duration::from_millis((t - now_ms()).max(0) as u64)).unwrap_or(KEEPALIVE);

        let first = tokio::select! {
            // What the user asked for first (the outbox may have stepped aside for it, its next
            // command already due).
            biased;
            job = rx.recv() => match job {
                Some(j) => j,
                None => return,
            },
            _ = shared.outbox.notified() => continue,
            // The connection didn't survive the sleep: a new one, ready before the first click.
            _ = woke.changed() => {
                conn = None;
                retry = Retry::default();
                continue;
            }
            // Couldn't connect (no network yet after waking): try again soon, so queued actions
            // and the folder on screen don't wait for the keepalive.
            _ = tokio::time::sleep(Duration::from_secs(5)), if conn.is_none() => continue,
            _ = tokio::time::sleep(until_due.min(KEEPALIVE)), if next_due.is_some() => continue,
            _ = tokio::time::sleep(KEEPALIVE) => {
                if let Some(c) = conn.as_mut() {
                    if guarded!(c, "keeping the connection alive", c.noop()).is_err() {
                        conn = None;
                    }
                }
                continue;
            }
        };
        let mut jobs = vec![first];
        while let Ok(j) = rx.try_recv() {
            jobs.push(j);
        }
        let mut bodies = Vec::new();
        let mut parts = Vec::new();
        let mut refresh: Vec<i64> = Vec::new();
        let mut folder_ops = Vec::new();
        for j in jobs {
            match j {
                // Bodies may have landed via a background worker in the meantime.
                Job::Body(id) if shared.store.body(id).ok().flatten().is_some() => {
                    shared.emit(CoreEvent::MessageReady { id });
                }
                Job::Body(id) => bodies.push(id),
                Job::Part(p) => parts.push(p),
                Job::Folder(f) => folder_ops.push(f),
                Job::Refresh(f) => {
                    if !refresh.contains(&f) {
                        refresh.push(f);
                    }
                }
            }
        }
        // The user waits on these: a connection quiet for a while is asked first, and without an
        // answer they go on a new one at once (not after the stall timeout).
        if !(bodies.is_empty() && parts.is_empty() && refresh.is_empty()) {
            if let Some(c) = conn.as_mut() {
                if c.activity().idle_for() > QUIET_CHECK && !answers(c.as_mut()).await {
                    tracing::info!(quiet_s = c.activity().idle_for().as_secs(), "the connection didn't answer; a new one for what was asked");
                    conn = None;
                }
            }
        }
        let focus = *shared.focus.borrow();
        let pending_messages = !bodies.is_empty();
        for attempt in 0..(if pending_messages { 2 } else { 0 }) {
            let started = std::time::Instant::now();
            if conn.is_none() {
                if !retry.due() {
                    break;
                }
                match shared.connect().await {
                    Ok(c) => {
                        conn = Some(c);
                        retry = Retry::default();
                    }
                    Err(e) => {
                        tracing::warn!(retry_in_s = retry.wait.as_secs(), "interactive connect failed: {}", crate::imap::readable(&e));
                        retry.failed();
                        break;
                    }
                }
            }
            let c = conn.as_mut().unwrap();
            let activity = c.activity();
            let result = imap::stall_timeout(&activity, Duration::from_secs(30), "fetching an opened message", async {
                // Retry with a whole-message fetch if the body-only path fails.
                if download(&shared, c.as_mut(), &bodies, focus, true, false).await.is_err() {
                    download(&shared, c.as_mut(), &bodies, focus, true, true).await?;
                }
                anyhow::Ok(())
            })
            .await
            .and_then(|r| r);
            match result {
                Ok(()) => {
                    if !bodies.is_empty() {
                        tracing::info!(n = bodies.len(), ms = started.elapsed().as_millis() as u64, "opened message fetched");
                    }
                    break;
                }
                Err(e) => {
                    // Likely a connection the server dropped; reconnect once.
                    tracing::debug!(attempt, "interactive job failed: {}", crate::imap::readable(&e));
                    conn = None;
                }
            }
        }
        for part in parts {
            let mut result = Err(anyhow::anyhow!("couldn't connect to the server"));
            for attempt in 0..2 {
                if conn.is_none() {
                    match shared.connect().await {
                        Ok(c) => conn = Some(c),
                        Err(e) => {
                            result = Err(e);
                            break;
                        }
                    }
                }
                let c = conn.as_mut().unwrap();
                let activity = c.activity();
                result = imap::stall_timeout(&activity, Duration::from_secs(60), "downloading an attachment", fetch_part(&shared, c.as_mut(), &part, focus))
                    .await
                    .and_then(|r| r);
                match &result {
                    Ok(_) => break,
                    Err(e) => {
                        tracing::debug!(attempt, "attachment fetch failed: {}", crate::imap::readable(&e));
                        conn = None;
                    }
                }
            }
            let _ = part.reply.send(result);
        }
        for req in folder_ops {
            match &req.op {
                FolderOp::Create { parent, name } => tracing::info!(?parent, name, "folder change: create"),
                FolderOp::Delete { folders, seen } => {
                    tracing::info!(folders = ?folders.iter().map(|f| &f.0).collect::<Vec<_>>(), seen, "folder change: delete")
                }
                FolderOp::Rename { raw, name, .. } => tracing::info!(raw, name, "folder change: rename"),
                FolderOp::Move { raw, to, name, .. } => tracing::info!(raw, ?to, name, "folder change: move"),
            }
            // A connection proven alive, then one try: a CREATE that landed before the
            // connection broke would fail again as "already exists".
            // Bounded: a connection the server dropped quietly can leave a NOOP unanswered for
            // many minutes (and every folder change after it waiting).
            if let Some(c) = conn.as_mut() {
                if !answers(c.as_mut()).await {
                    tracing::info!("folder change: the connection didn't answer; a new one");
                    conn = None;
                }
            }
            if conn.is_none() {
                match shared.connect().await {
                    Ok(c) => conn = Some(c),
                    Err(e) => {
                        let _ = req.reply.send(Err(e));
                        continue;
                    }
                }
            }
            let c = conn.as_mut().unwrap();
            let result = async {
                let queued = shared.store.ops_touching(shared.account.id, &req.touches)?;
                if !queued.is_empty() {
                    tracing::info!(actions = queued.len(), "folder change: sending the queued actions on its folders first");
                    run_outbox(&shared, c.as_mut(), None, Some(&queued)).await?;
                }
                // One that couldn't go (waiting to try again), or queued meanwhile: not yet.
                if !shared.store.ops_touching(shared.account.id, &req.touches)?.is_empty() {
                    anyhow::bail!("Changes to messages in this folder are still waiting to be sent. Try again once they've gone.");
                }
                let activity = c.activity();
                imap::stall_timeout(&activity, Duration::from_secs(60), "changing folders", folder_job(&shared, c.as_mut(), &req.op)).await?
            }
            .await;
            if let Err(e) = &result {
                tracing::warn!("folder change failed: {}", crate::imap::readable(e));
                conn = None;
            }
            let _ = req.reply.send(result);
        }
        for folder_id in refresh {
            if conn.is_none() {
                match shared.connect().await {
                    Ok(c) => conn = Some(c),
                    Err(e) => {
                        tracing::debug!("refresh: {}", crate::imap::readable(&e));
                        shared.dirty.lock().unwrap().insert(folder_id);
                        shared.refresh.notify_one();
                        continue;
                    }
                }
            }
            let c = conn.as_mut().unwrap();
            // Actions queued just before (replied/forwarded markers) go first: the folder sync
            // waits for them, and this task is the one that sends them.
            let synced = async {
                run_outbox(&shared, c.as_mut(), None, None).await?;
                sync_pushed_folder(&shared, c.as_mut(), folder_id).await
            };
            if let Err(e) = synced.await {
                tracing::debug!("refresh failed: {}", crate::imap::readable(&e));
                conn = None;
                shared.dirty.lock().unwrap().insert(folder_id);
                shared.refresh.notify_one();
            }
        }
    }
}

/// Do a [`FolderOp`], then list the folders again (also after a failure partway: some may have
/// gone), so the sidebar shows what the server has.
async fn folder_job(shared: &Shared, c: &mut dyn MailSession, op: &FolderOp) -> Result<FolderDone> {
    let done = async {
        match op {
            FolderOp::Create { parent, name } => {
                let raw = c.create_folder(parent.as_deref(), name).await?;
                tracing::info!(folder = raw, "folder created");
                Ok(FolderDone::Created(raw))
            }
            FolderOp::Delete { folders, seen } => {
                // Counted on the server: the app may not have caught up with a folder yet, and
                // outside Gmail its messages go with it.
                let mut n = 0u32;
                for (raw, selectable) in folders {
                    if *selectable {
                        n += c.counts(raw).await?.0;
                    }
                }
                if n > *seen {
                    return Ok(FolderDone::HasMessages(n));
                }
                for (raw, _) in folders {
                    c.delete_folder(raw).await?;
                    tracing::info!(folder = raw, messages = n, "folder deleted");
                }
                Ok(FolderDone::Deleted)
            }
            FolderOp::Rename { raw, subfolders, name } => {
                let (to, sep) = c.rename_folder(raw, subfolders, name).await?;
                // Before the list is read again: as new names, they'd be new folders (their
                // messages dropped and downloaded again).
                shared.store.rename_folder_rows(shared.account.id, raw, &to, &sep)?;
                tracing::info!(from = raw, to, "folder renamed");
                Ok(FolderDone::Renamed(to))
            }
            FolderOp::Move { raw, subfolders, to, name, fallback, folders } => {
                match c.move_folder(raw, subfolders, to.as_deref(), name).await? {
                    FolderMoved::Moved { raw: target, sep } => {
                        shared.store.rename_folder_rows(shared.account.id, raw, &target, &sep)?;
                        tracing::info!(from = raw, to = target, "folder moved");
                        Ok(FolderDone::Moved(target))
                    }
                    FolderMoved::CantGoThere(e) if *fallback => {
                        let Some(to) = to.as_deref() else { return Err(e) };
                        tracing::info!(folder = raw, to, "the folder can't go there: its mail goes, then the emptied folders: {}", crate::imap::readable(&e));
                        for (f, selectable) in folders {
                            if *selectable {
                                c.move_all(f, to).await?;
                            }
                        }
                        // Each deleted only once the server counts nothing left in it.
                        for (f, selectable) in folders {
                            if *selectable && c.counts(f).await?.0 > 0 {
                                anyhow::bail!("Some mail in {} didn't move to Trash, so the folder was kept.", crate::imap::decode_mutf7(f));
                            }
                            c.delete_folder(f).await?;
                        }
                        Ok(FolderDone::MailMoved)
                    }
                    FolderMoved::CantGoThere(e) => Err(e),
                }
            }
        }
    }
    .await;
    if done.is_ok() || answers(c).await {
        let listed = c.list_folders().await?;
        shared.store.sync_folder_list_from(shared.account.id, &listed, shared.service.lists_every_folder())?;
        shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
    }
    done
}

/// Outgoing mail. Waits for each queued message's send time (the undo window), sends it over
/// the account's SMTP server (through Microsoft Graph when its mail goes through Graph), then
/// marks the original replied/forwarded. A refusal leaves it
/// queued as failed (with its draft) and is reported; connection trouble retries with backoff.
async fn send_task(shared: Arc<Shared>) {
    folders_taken_over(&shared).await;
    // Built on first use; its pool keeps the signed-in connection between messages.
    let mut mailer: Option<(crate::smtp::Mailer, Option<String>)> = None;
    let mut warmed_for: Option<i64> = None;
    // Its mail through Graph: sent through Graph too (Microsoft can turn SMTP off for a mailbox).
    let graph = shared.graph.as_ref().filter(|_| shared.account.mail_graph).map(|g| g.for_sending());
    loop {
        let now = now_ms();
        match shared.store.claim_due_outgoing(shared.account.id, now) {
            Ok(Some(o)) => {
                send_one(&shared, &mut mailer, graph.as_ref(), o).await;
                continue;
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("send queue: {e:#}"),
        }
        let due = shared.store.next_outgoing_due(shared.account.id).ok().flatten();
        // A message is in its undo window: connect and sign in now, so it leaves on time.
        if let Some(t) = due.filter(|&t| t - now <= WARM_AHEAD_MS && warmed_for != Some(t) && graph.is_none()) {
            warmed_for = Some(t);
            if let Ok(Some(m)) = mailer_for(&shared, &mut mailer).await {
                let m = m.clone();
                tokio::spawn(async move { m.warm().await });
            }
        }
        // (Never for long at once while one waits: this timer stands still while the computer
        // sleeps, and a message to be sent later would leave that much late.)
        let wait = due.map(|t| Duration::from_millis((t - now).max(0) as u64).min(SEND_CHECK)).unwrap_or(Duration::from_secs(3600));
        tokio::select! {
            _ = shared.sender.notified() => {}
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

/// Connection trouble: retry after 5 s, 10 s, 20 s… then give up and report.
const MAX_SEND_ATTEMPTS: i64 = 5;
/// The same for one sent later (#26), whose time may come as the computer wakes with no network
/// yet, and nobody watching: about three hours (the wait between tries grows to 5 minutes).
const MAX_SCHEDULED_ATTEMPTS: i64 = 40;
/// One that may have gone (`SendError::Unsure`) is looked for in Sent after this long, when the
/// server that took it has had time to file it, and up to this often if Sent can't be read.
const UNSURE_WAIT_MS: i64 = 15_000;
const MAX_UNSURE_LOOKS: i64 = 12;
/// While a message waits to be sent, the time is looked at this often.
const SEND_CHECK: Duration = Duration::from_secs(30);
/// Open the SMTP connection this long before a message is due (covers the 10 s undo window).
const WARM_AHEAD_MS: i64 = 15_000;

/// Who signs in to send: the account, or for a shared mailbox the account it's opened through
/// (the message goes out From the shared address, which that account may Send As).
fn smtp_user(shared: &Shared) -> String {
    shared.account.shared_via.clone().unwrap_or_else(|| shared.server.user.clone())
}

/// The account's mailer, built on first use and kept (its pool holds the signed-in connection),
/// rebuilt when an access token is renewed. `Err`: no credentials to sign in with.
async fn mailer_for<'a>(shared: &Shared, mailer: &'a mut Option<(crate::smtp::Mailer, Option<String>)>) -> Result<Option<&'a crate::smtp::Mailer>> {
    let credentials = shared.credentials().await?;
    let token = match &credentials {
        imap::Credentials::OAuth2 { access_token } => Some(access_token.clone()),
        imap::Credentials::Password(_) => None,
    };
    if mailer.as_ref().is_none_or(|(_, t)| *t != token) {
        *mailer = None;
        let Some((host, port)) = shared.account.smtp() else { return Ok(None) };
        let cfg = crate::smtp::SmtpConfig { host, port, user: smtp_user(shared), credentials };
        match crate::smtp::Mailer::new(&cfg) {
            Ok(m) => *mailer = Some((m, token)),
            Err(e) => tracing::warn!("SMTP setup: {e}"),
        }
    }
    Ok(mailer.as_ref().map(|(m, _)| m))
}

async fn send_one(
    shared: &Shared,
    mailer: &mut Option<(crate::smtp::Mailer, Option<String>)>,
    graph: Option<&crate::graph::Graph>,
    o: crate::store::OutgoingRow,
) {
    let account_id = shared.account.id;
    // Rows showing the local copy ("Sending…", then "Not sent" or a plain message) refresh.
    let copy = shared.store.local_copy_of(o.id).ok().flatten();
    if !o.moved.is_empty() {
        // Its time came (#26): from Drafts to Sent.
        shared.emit(CoreEvent::MessagesChanged { folder_ids: o.moved.clone() });
        shared.emit(CoreEvent::FoldersChanged { account_id });
    }
    let copy_changed = || {
        if let Some(folder_ids) = copy.and_then(|c| shared.store.message_folder_ids(c).ok()) {
            shared.emit(CoreEvent::MessagesChanged { folder_ids });
        }
    };
    let fail = |message: String| {
        tracing::warn!(id = o.id, "send failed: {message}");
        let _ = shared.store.fail_outgoing(o.id, &message);
        copy_changed();
        // (Sent's red badge.)
        shared.emit(CoreEvent::FoldersChanged { account_id });
        shared.emit(CoreEvent::SendFailed { account_id, id: o.id, message });
    };
    let started = std::time::Instant::now();
    // Graph's sending not allowed yet (an account that allowed Graph before it was asked for):
    // over SMTP, and if that's refused too, this says what would let it go.
    let mut graph_needs = None;
    // Tried before without an answer (Graph too slow, the connection dropped): it may have gone
    // all the same, so look in Sent Items before sending it again. Where Graph refuses to say, or
    // it isn't there, it's sent; where it can't be asked now, both wait.
    let gone_before = match (graph, &shared.graph) {
        // One sent later (#26) isn't given to Graph unless it answers: a request without an
        // answer may have sent it, and then it isn't tried again.
        (Some(_), Some(reading)) if o.scheduled && !o.unsure => match reading.check().await {
            Err(e) if !e.chain().any(|c| c.is::<crate::oauth::SignInNeeded>()) => Err(e),
            _ => Ok(false),
        },
        (Some(_), Some(reading)) if o.attempts > 0 => match reading.was_sent(&o.raw).await {
            Ok(sent) => Ok(sent),
            Err(e) if e.is::<crate::oauth::SignInNeeded>() || e.is::<crate::graph::GraphRejected>() => {
                tracing::warn!(id = o.id, "looking for it in Sent Items: {}", crate::imap::readable(&e));
                Ok(false)
            }
            Err(e) => Err(e),
        },
        _ => Ok(false),
    };
    let through_graph = match graph {
        _ if o.unsure => match later::was_sent(shared, &o.raw).await {
            Ok(true) => {
                tracing::info!(id = o.id, "a message sent later is in Sent: it went, though the answer didn't come");
                Some(Ok(()))
            }
            Ok(false) => return fail(later::MAYBE_SENT.into()),
            Err(e) if o.attempts >= MAX_UNSURE_LOOKS => {
                tracing::warn!(id = o.id, "looking for it in Sent: {}", crate::imap::readable(&e));
                return fail(later::MAYBE_SENT.into());
            }
            Err(e) => {
                tracing::info!(id = o.id, "looking for it in Sent: {}", crate::imap::readable(&e));
                let _ = shared.store.unsure_outgoing(o.id, now_ms() + (5_000i64 << o.attempts.min(6)));
                return;
            }
        },
        Some(_) if !matches!(gone_before, Ok(false)) => Some(match gone_before {
            Ok(_) => {
                tracing::info!(id = o.id, "sent the time before, though the answer didn't come");
                Ok(())
            }
            Err(e) => Err(crate::smtp::SendError::Failed(e)),
        }),
        Some(g) => match g.send_mime(&o.raw, &o.recipients).await {
            Ok(true) => Some(Ok(())),
            Ok(false) => {
                tracing::info!(id = o.id, bytes = o.raw.len(), "too large for Microsoft Graph in one request: sent over SMTP");
                None
            }
            Err(e) if e.is::<crate::oauth::SignInNeeded>() => {
                tracing::info!(id = o.id, "sending through Microsoft Graph isn't allowed yet, so over SMTP: {e:#}");
                graph_needs = Some(format!(
                    "Sending through Microsoft Graph needs {}'s permission: use Sign in again (Settings › Accounts › Connection) and allow Email to send mail as you. ({e:#})",
                    shared.account.email
                ));
                None
            }
            Err(e) if e.is::<crate::graph::GraphRejected>() => Some(Err(crate::smtp::SendError::Rejected(format!("{e:#}")))),
            Err(e) if o.scheduled => Some(Err(crate::smtp::SendError::Unsure(e))),
            Err(e) => Some(Err(crate::smtp::SendError::Failed(e))),
        },
        None => None,
    };
    let via_graph = through_graph.is_some();
    let result = match through_graph {
        Some(result) => result,
        None => {
            let m = match mailer_for(shared, mailer).await {
                Ok(Some(m)) => m.clone(),
                Ok(None) => {
                    return fail(graph_needs.unwrap_or_else(|| {
                        "No outgoing (SMTP) server is set for this account: set one in Settings › Accounts › Connection.".into()
                    }));
                }
                Err(e) if e.is::<crate::oauth::SignInNeeded>() => return fail(graph_needs.unwrap_or_else(|| format!("{e:#}"))),
                Err(e) => {
                    // Couldn't renew the sign-in (offline?): try again later, like a failed send.
                    let backoff = 5_000i64 << o.attempts.min(6);
                    tracing::info!(id = o.id, "send waiting for a sign-in token: {}", crate::imap::readable(&e));
                    let _ = shared.store.retry_outgoing(o.id, now_ms() + backoff);
                    return;
                }
            };
            if o.scheduled {
                m.send_once(&o.envelope_from, &o.recipients, &o.raw).await
            } else {
                m.send(&o.envelope_from, &o.recipients, &o.raw).await
            }
        }
    };
    match result {
        Ok(()) => {
            tracing::info!(id = o.id, ms = started.elapsed().as_millis() as u64, graph = via_graph, "message sent");
            let _ = shared.store.local_copy_sent(o.id);
            copy_changed();
            if let Err(e) = shared.store.finish_outgoing(o.id) {
                tracing::warn!("send queue: {}", crate::imap::readable(&e));
            }
            shared.emit(CoreEvent::Sent { account_id, id: o.id });
            for (m, action) in [(o.replied, crate::actions::Action::MarkReplied), (o.forwarded, crate::actions::Action::MarkForwarded)] {
                if let Some(m) = m {
                    if let Err(e) = mark_after_send(shared, m, action) {
                        tracing::warn!(message = m, "marking after send: {}", crate::imap::readable(&e));
                    }
                }
            }
            if let Ok(folders) = shared.store.folders(account_id) {
                if let Some(sent) = folders.iter().find(|f| f.role == Some(FolderRole::Sent)) {
                    // A shared mailbox's mail goes out over SMTP signed in as another account, so
                    // Exchange files the copy in that account's Sent, not this mailbox's (through
                    // Graph, sent from the mailbox's own path, Outlook files it there).
                    if shared.account.provider == crate::model::Provider::Imap || (shared.account.shared_of.is_some() && !via_graph) {
                        // Other servers don't file what's sent through SMTP: put a copy in Sent,
                        // through the outbox (kept across restarts, retried). Sent is synced once
                        // it's there, and the server's copy takes over our local one.
                        if let Err(e) = file_sent_copy(shared, sent, &o.raw) {
                            tracing::warn!(id = o.id, "filing the sent copy: {}", crate::imap::readable(&e));
                        }
                    } else {
                        // Gmail and Outlook file it themselves: sync Sent now so their copy takes
                        // over our local one.
                        let _ = shared.urgent.send(Job::Refresh(sent.id));
                    }
                }
            }
        }
        Err(crate::smtp::SendError::Rejected(message)) => {
            // Sent From an address other than the one signed in with (a shared mailbox, an alias,
            // a group) and refused for it: say whose permission is missing, not just the server's code.
            let lower = message.to_ascii_lowercase();
            let user = smtp_user(shared);
            let from = &o.envelope_from;
            // (Graph: ErrorSendAsDenied, "…doesn't have the right to send mail on behalf of…".)
            let send_as = ["5.7.60", "send as", "sendasdenied", "not have permission", "on behalf of"];
            if !from.eq_ignore_ascii_case(&user) && send_as.iter().any(|k| lower.contains(k)) {
                fail(format!(
                    "{user} isn't allowed to send as {from}: ask your administrator for the Send As permission on that address. ({message})"
                ))
            } else if let Some(needs) = graph_needs {
                fail(format!("{needs} Over SMTP instead: {message}"))
            } else {
                fail(message)
            }
        }
        // It may have gone (#26): looked for in Sent a little later, never sent again by itself.
        Err(crate::smtp::SendError::Unsure(e)) => {
            tracing::warn!(id = o.id, "no answer to a message sent later: {}", crate::imap::readable(&e));
            let _ = shared.store.unsure_outgoing(o.id, now_ms() + UNSURE_WAIT_MS);
        }
        Err(crate::smtp::SendError::Failed(e)) if o.attempts + 1 >= if o.scheduled { MAX_SCHEDULED_ATTEMPTS } else { MAX_SEND_ATTEMPTS } => fail(format!("{e:#}")),
        Err(crate::smtp::SendError::Failed(e)) => {
            let backoff = 5_000i64 << o.attempts.min(6);
            tracing::info!(id = o.id, attempt = o.attempts + 1, "send failed, retrying in {}s: {}", backoff / 1000, crate::imap::readable(&e));
            let _ = shared.store.retry_outgoing(o.id, now_ms() + backoff);
        }
    }
}

/// Queue a copy of a message we sent for the account's Sent folder (`ServerOp::Append`).
fn file_sent_copy(shared: &Shared, sent: &Folder, raw: &[u8]) -> Result<()> {
    use base64::Engine;
    let op = crate::actions::ServerOp::Append {
        folder: sent.raw_name.clone(),
        raw: base64::engine::general_purpose::STANDARD.encode(raw),
    };
    shared.store.enqueue_ops(
        shared.account.id,
        &serde_json::to_string(&[op])?,
        &serde_json::to_string(&crate::store::Snapshot::default())?,
        &serde_json::to_string(&[sent.id])?,
        now_ms(),
    )?;
    shared.outbox.notify_one();
    Ok(())
}

/// Replied/forwarded marker on the original, like a user action (locally now, server via the
/// outbox).
fn mark_after_send(shared: &Shared, message_id: i64, action: crate::actions::Action) -> Result<()> {
    let Some(&folder) = shared.store.message_folder_ids(message_id)?.first() else { return Ok(()) };
    let gmail = shared.account.provider == crate::model::Provider::Gmail;
    let planned = crate::actions::plan(&shared.store, shared.account.id, gmail, action, &[message_id], folder)?;
    let snapshot = shared.store.snapshot(&[message_id])?;
    shared.store.apply_local(&planned.change)?;
    let changed = shared.store.message_folder_ids(message_id)?;
    shared.emit(CoreEvent::MessagesChanged { folder_ids: changed });
    if !planned.ops.is_empty() {
        shared.store.enqueue_ops(
            shared.account.id,
            &serde_json::to_string(&planned.ops)?,
            &serde_json::to_string(&snapshot)?,
            &serde_json::to_string(&planned.folders)?,
            now_ms(),
        )?;
        shared.outbox.notify_one();
    }
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// How long a disagreement the server's counts keep, after it had the folder synced, waits before
/// it has it synced again.
const COUNT_RESYNC: Duration = Duration::from_secs(60 * 60);

/// Whether a folder whose counts (`stored`) differ from the server's should be synced, given the
/// server's counts at the last such sync and when (`last`). Once per change of the server's: new
/// mail, or mail read or deleted elsewhere, changes them. Some servers' counts stay wrong (QQ
/// Mail's STATUS unread count disagrees with its messages' flags, #113), and some flags read back
/// differently from one sync to the next, so the stored side isn't what's remembered: a
/// disagreement that stays is synced again only after `COUNT_RESYNC`.
fn count_sync_due(last: Option<((u32, u32), std::time::Instant)>, server: (u32, u32), stored: (u32, u32), now: std::time::Instant) -> bool {
    stored != server && last.is_none_or(|(at, when)| at != server || now.duration_since(when) >= COUNT_RESYNC)
}

/// A refusal's known cause, for the app to say in the user's language (`CoreEvent::ActionFailed`).
fn failure_code(e: &anyhow::Error) -> Option<&'static str> {
    e.chain().any(|c| c.is::<imap::KeywordsNotKept>()).then_some("keywordsNotKept")
}

/// A server's refusal (NO/BAD, or a refusal of ours or Graph's), not connection trouble.
fn is_rejection(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        matches!(c.downcast_ref::<async_imap::error::Error>(), Some(async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_)))
            || c.is::<imap::OpRejected>()
            || c.is::<imap::KeywordsNotKept>()
            || c.is::<crate::graph::GraphRejected>()
    })
}

/// Send every due queued action. Progress is saved after each command, so a dropped
/// connection resumes where it stopped. A server rejection (NO/BAD) of one message's command
/// puts back just that message (its other commands aren't sent) and the rest go on; one that
/// can't be tied to its messages rolls the whole action back. Either way the user is told.
/// Connection trouble retries with backoff, and is given up after 5 tries in a row that got
/// nothing through: the messages whose commands didn't go are put back, the others stay.
///
/// With `yield_to`, it stops between two commands when a job is waiting there (the user's: an
/// opened message, a folder change), leaving the rest queued (the commands sent so far are
/// recorded as each goes, and the action stays started, so it can't be undone halfway); the
/// next call goes on from there. A batch of hundreds of label changes takes minutes on Gmail.
///
/// With `only`, it sends just those actions (op ids), due or not: those on a folder about to
/// change (see `FolderRequest::touches`).
async fn run_outbox(
    shared: &Shared,
    conn: &mut dyn MailSession,
    yield_to: Option<&mpsc::UnboundedReceiver<Job>>,
    only: Option<&[i64]>,
) -> Result<()> {
    use crate::actions::ServerOp;
    // Commands sent in this call: it steps aside only after at least one, so a stream of jobs
    // (new mail's bodies come through the same channel) can't keep it from sending anything.
    let mut sent_now = 0usize;
    // The account a transfer goes to (#107), connected for the first and kept for the rest.
    let mut other: Option<(i64, Box<dyn MailSession>)> = None;
    // A connection quiet for a while, asked before it gets anything due (the user waits on it).
    // Without an answer, a new one at once: nothing claimed or tried, so it counts as no attempt.
    // (A folder change asks its connection itself, before sending `only`.)
    if only.is_none()
        && conn.activity().idle_for() > QUIET_CHECK
        && shared.store.next_op_due(shared.account.id)?.is_some_and(|t| t <= now_ms())
        && !answers(conn).await
    {
        tracing::info!(quiet_s = conn.activity().idle_for().as_secs(), "queued changes: the connection didn't answer; a new one");
        return Err(imap::disconnected("the server didn't answer before the queued changes were sent".into()));
    }
    let next = || match only {
        Some(ids) => shared.store.claim_op_among(shared.account.id, ids),
        None => shared.store.claim_due_op(shared.account.id, now_ms()),
    };
    while let Some(mut op) = next()? {
        let mut ops: Vec<ServerOp> = serde_json::from_str(&op.ops).unwrap_or_default();
        let folders: Vec<i64> = serde_json::from_str(&op.folders).unwrap_or_default();
        let snapshot: crate::store::Snapshot = serde_json::from_str(&op.snapshot).unwrap_or_default();
        let mut failure: Option<anyhow::Error> = None;
        // Messages whose command the server refused (put back), and the first refusal.
        let mut refused: Vec<i64> = Vec::new();
        let mut first_refusal: Option<anyhow::Error> = None;
        let (count, mut done) = (ops.len(), 0usize);
        let mut paused = false;
        while !ops.is_empty() {
            if sent_now > 0 && yield_to.is_some_and(|rx| !rx.is_empty()) {
                tracing::info!(op = op.id, done, left = ops.len(), "queued action steps aside for the user's request");
                paused = true;
                break;
            }
            let activity = conn.activity();
            let sent = if let ServerOp::Transfer { .. } = &ops[0] {
                run_transfer(shared, &ops[0], &mut other).await
            } else if let ServerOp::Draft { .. } = &ops[0] {
                run_draft(shared, conn, &ops[0]).await
            } else if let ServerOp::Graph { .. } | ServerOp::GraphReport { .. } = &ops[0] {
                run_graph_op(shared, &ops[0]).await
            } else {
                imap::stall_timeout(&activity, STALL_TIMEOUT, "sending an action", conn.run_op(&ops[0])).await.and_then(|r| r)
            };
            match sent {
                Ok(()) => {
                    let sent_op = ops.remove(0);
                    done += 1;
                    sent_now += 1;
                    shared.store.update_op(op.id, &serde_json::to_string(&ops)?)?;
                    op.attempts = 0;
                    // Recorded as done first: its message isn't needed any more.
                    if let ServerOp::Transfer { body, .. } = sent_op {
                        shared.store.drop_transfer_body(body)?;
                    }
                }
                Err(e) => {
                    if e.chain().any(|c| c.is::<imap::KeywordsNotKept>()) {
                        shared.keywords_not_kept();
                    }
                    // Refused for one message (or a few): put those back, skip the rest of their
                    // commands, and go on with the others.
                    if is_rejection(&e) {
                        // (Of a command for many, the service may say which it refused.)
                        let these = match e.downcast_ref::<crate::actions::PartlyRefused>() {
                            Some(partly) => shared.store.messages_of_op(shared.account.id, &ops[0].only(&partly.at), &snapshot)?,
                            None => shared.store.messages_of_op(shared.account.id, &ops[0], &snapshot)?,
                        };
                        if !these.is_empty() {
                            tracing::warn!(
                                op = op.id,
                                "action command {} of {count} refused, its {} message(s) put back, the others go on: {}: {}",
                                done + 1,
                                these.len(),
                                ops[0].describe(),
                                crate::imap::readable(&e)
                            );
                            let mut changed = shared.store.restore(&snapshot.only(&these))?;
                            changed.extend(snapshot.entries.iter().filter(|x| these.contains(&x.message_id)).map(|x| x.folder_id));
                            changed.sort_unstable();
                            changed.dedup();
                            shared.emit(CoreEvent::MessagesChanged { folder_ids: changed });
                            ops.remove(0);
                            done += 1;
                            let mut kept = Vec::with_capacity(ops.len());
                            for o in ops {
                                let of = shared.store.messages_of_op(shared.account.id, &o, &snapshot)?;
                                if !of.is_empty() && of.iter().all(|m| these.contains(m)) {
                                    done += 1;
                                } else {
                                    kept.push(o);
                                }
                            }
                            ops = kept;
                            shared.store.update_op(op.id, &serde_json::to_string(&ops)?)?;
                            op.attempts = 0;
                            refused.extend(these);
                            first_refusal.get_or_insert(e);
                            sent_now += 1;
                            continue;
                        }
                    }
                    // Which command, so a server's refusal can be told apart: the others before
                    // it were done on the server; it and those after it weren't sent.
                    tracing::warn!(
                        op = op.id,
                        attempt = op.attempts,
                        "action command {} of {count} failed ({done} done, {} not sent): {}: {}",
                        done + 1,
                        ops.len() - 1,
                        ops[0].describe(),
                        crate::imap::readable(&e)
                    );
                    failure = Some(e);
                    break;
                }
            }
        }
        // Some put back: said now, unless the action is about to be given up (and says so).
        let undoing_all = failure.as_ref().is_some_and(|e| is_rejection(e) || op.attempts >= 5);
        if let (Some(e), false) = (&first_refusal, undoing_all) {
            refused.sort_unstable();
            refused.dedup();
            let all = snapshot.flags.len();
            // How many is said here already.
            let why = if e.is::<crate::actions::PartlyRefused>() { e.root_cause().to_string() } else { format!("{e:#}") };
            shared.emit(CoreEvent::ActionFailed {
                message: if refused.len() >= all {
                    format!("The server didn't accept the change, so it was undone: {why}")
                } else {
                    format!("The server didn't accept the change for {} of the {all} messages, so those were put back: {why}", refused.len())
                },
                code: failure_code(e),
            });
            shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
        }
        // Stepped aside: the rest stays queued (said above what was put back so far).
        if paused {
            return Ok(());
        }
        match failure {
            None => {
                shared.store.finish_op(op.id)?;
                shared.graph_refresh.notify_one();
                let ids: Vec<i64> = snapshot.flags.iter().map(|(m, _)| *m).collect();
                // Messages deleted for good are in no folder now: drop them and their bodies.
                shared.store.purge_orphans(&ids)?;
                // Re-sync what changed so UIDs of moved copies and counts catch up.
                shared.dirty.lock().unwrap().extend(folders.iter().copied());
                shared.counts_dirty.lock().unwrap().extend(folders.iter().copied());
                shared.refresh.notify_one();
            }
            Some(e) => {
                let rejected = is_rejection(&e);
                // A draft (#24): it's here all the same, so nothing to undo or say.
                if let Some(ServerOp::Draft { draft, message_id, .. }) = ops.first()
                    && (rejected || op.attempts >= 5 || (message_id.is_some() && shared.store.draft_op_after(op.id, *draft)?))
                {
                    tracing::warn!(op = op.id, rejected, "a draft on the server wasn't changed: {}", crate::imap::readable(&e));
                    if message_id.is_none() && !rejected {
                        // One sent or thrown away still has to go: later.
                        shared.store.put_off_op(op.id, now_ms() + DRAFT_AGAIN_MS)?;
                        return Err(e);
                    }
                    shared.store.finish_op(op.id)?;
                    if message_id.is_none() {
                        shared.emit(CoreEvent::ActionFailed {
                            message: format!("A draft you sent or discarded is still in Drafts on the server, which wouldn't delete it: {e:#}"),
                            code: failure_code(&e),
                        });
                    } else if !rejected {
                        shared.store.draft_upload_again(*draft, now_ms() + DRAFT_AGAIN_MS)?;
                    }
                    if !rejected {
                        return Err(e);
                    }
                    continue;
                }
                if rejected || op.attempts >= 5 {
                    tracing::warn!(op = op.id, "action failed, rolling back: {}", crate::imap::readable(&e));
                    // A copy to another account (#107: only transfers, nothing changed here): the
                    // messages it got there stay, so say how many, not that it was undone.
                    let copy = snapshot.flags.is_empty() && folders.is_empty() && ops.iter().all(|o| matches!(o, ServerOp::Transfer { .. }));
                    let (arrived, total) = if copy { shared.store.transfers_done(op.id)? } else { (0, 0) };
                    // Out of tries: what went through stays, the rest is put back.
                    let all = snapshot.message_ids();
                    let left = if rejected { None } else { shared.store.messages_of_ops(shared.account.id, &ops, &snapshot)? };
                    let back = left.map_or_else(|| snapshot.clone(), |left| snapshot.only(&left));
                    shared.store.finish_op(op.id)?;
                    let mut changed = shared.store.restore(&back)?;
                    // Of what went through, messages deleted for good are in no folder now.
                    shared.store.purge_orphans(&all)?;
                    changed.extend(back.entries.iter().map(|e| e.folder_id));
                    refused.extend(back.message_ids());
                    refused.sort_unstable();
                    refused.dedup();
                    changed.sort_unstable();
                    changed.dedup();
                    shared.emit(CoreEvent::MessagesChanged { folder_ids: changed });
                    shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
                    shared.emit(CoreEvent::ActionFailed {
                        message: match (copy, arrived) {
                            (false, _) if refused.len() < all.len() => {
                                format!("The change didn't go through for {} of the {} messages, so those were put back: {e:#}", refused.len(), all.len())
                            }
                            (false, _) => format!("The server didn't accept the change, so it was undone: {e:#}"),
                            (true, 0) => format!("The copy didn't go through, so nothing was added: {e:#}"),
                            (true, n) => format!("Copied {n} of the {total} messages; the others weren't: {e:#}"),
                        },
                        code: failure_code(&e),
                    });
                    shared.dirty.lock().unwrap().extend(folders.iter().copied());
                    shared.refresh.notify_one();
                    if !rejected {
                        return Err(e);
                    }
                } else {
                    let backoff = 2_000i64 << op.attempts.min(5);
                    shared.store.retry_op(op.id, now_ms() + backoff)?;
                    return Err(e);
                }
            }
        }
    }
    Ok(())
}

/// When a draft that couldn't be sent to the server is tried again, unless it's changed before.
const DRAFT_AGAIN_MS: i64 = 30 * 60 * 1000;

/// Put a draft's version in the server's Drafts in place of the ones before (`ServerOp::Draft`),
/// and have its row here wait for the server's copy, which the next sync brings.
async fn run_draft(shared: &Shared, conn: &mut dyn MailSession, op: &crate::actions::ServerOp) -> Result<()> {
    let crate::actions::ServerOp::Draft { draft, folder, trash, message_id, body, stale } = op else {
        return Err(anyhow::anyhow!("not a draft"));
    };
    let raw = match body {
        Some(b) => shared.store.transfer_body(*b)?.map(|(raw, _)| raw),
        None => None,
    };
    let new = message_id.as_deref().zip(raw.as_deref());
    let activity = conn.activity();
    let trash = trash.as_deref();
    let mut old = stale.clone();
    // The new one first, and what the server calls it noted, before the others go.
    if let Some((id, _)) = new {
        // (One of a try before this, under the name the server gave it.)
        old.extend(shared.store.draft_server_ids(*draft)?.into_iter().filter(|i| i != id && !stale.contains(i)));
        let given = imap::stall_timeout(&activity, STALL_TIMEOUT, "saving a draft on the server", conn.put_draft(folder, trash, new, &[])).await.and_then(|r| r)?;
        if let Some(given) = given
            && !shared.store.draft_given(*draft, &given)?
        {
            old.push(given);
        }
    }
    imap::stall_timeout(&activity, STALL_TIMEOUT, "removing a draft's old version", conn.put_draft(folder, trash, None, &old)).await.and_then(|r| r)?;
    shared.store.draft_uploaded(*draft, stale)
}

/// Send a transfer (#107) to the account it's for, over a connection of that account's (kept in
/// `other` for the next), and have it sync the folder. Not through that account's own
/// `connect`: one whose sign-in was refused parks there, and this would wait with it.
async fn run_transfer(shared: &Shared, op: &crate::actions::ServerOp, other: &mut Option<(i64, Box<dyn MailSession>)>) -> Result<()> {
    use std::sync::atomic::Ordering;
    let crate::actions::ServerOp::Transfer { account_id, folder, body, flags, date, message_id } = op else {
        return Err(anyhow::anyhow!("not a transfer"));
    };
    let Some((raw, tried)) = shared.store.transfer_body(*body)? else {
        return Err(imap::OpRejected("The message to send isn't kept here any more (an action queued by an older version of the app), so nothing was added or taken out.".into()).into());
    };
    // Removed: undone now. Not running yet (just started): tried again, then undone.
    if !shared.store.accounts()?.iter().any(|a| a.id == *account_id) {
        return Err(imap::OpRejected(
            "The account it was going to has been removed.".into(),
        )
        .into());
    }
    let Some(target) = shared.syncs.get(*account_id) else {
        return Err(anyhow::anyhow!("the account it's going to isn't running: it was removed, or hasn't started yet"));
    };
    // A refused sign-in won't come right by trying again: undone now, saying whose.
    let sign_in = |e: Option<anyhow::Error>| {
        let why = e.map(|e| format!(" ({})", crate::imap::readable(&e))).unwrap_or_default();
        anyhow::Error::from(imap::OpRejected(format!(
            "{}, the account it's going to, needs its sign-in again{why}: sign in to it in Settings › Accounts, then try again.",
            target.account.email
        )))
    };
    if target.auth_failed.load(Ordering::SeqCst) {
        return Err(sign_in(None));
    }
    if other.as_ref().is_none_or(|(id, _)| id != account_id) {
        *other = None;
        let conn = match target.service.connect().await {
            Ok(conn) => conn,
            Err(e) if imap::is_auth_error(&e) || e.is::<crate::oauth::SignInNeeded>() => return Err(sign_in(Some(e))),
            Err(e) => return Err(e.context(format!("couldn't connect to {}, the account it's going to", target.account.email))),
        };
        *other = Some((*account_id, conn));
    }
    // Noted before the APPEND goes: from then on it may be there without that being recorded.
    if !tried {
        shared.store.mark_transfer_tried(*body)?;
    }
    let look_first = if tried { message_id.as_deref() } else { None };
    let conn = &mut other.as_mut().expect("connected above").1;
    let activity = conn.activity();
    let sent = imap::stall_timeout(&activity, STALL_TIMEOUT, "adding a message to another account", conn.add_whole(folder, &raw, flags, *date, look_first))
        .await
        .and_then(|r| r);
    if sent.is_err() {
        *other = None;
    }
    sent?;
    if let Some(f) = target.store.folders(*account_id)?.into_iter().find(|f| f.raw_name == *folder) {
        target.dirty.lock().unwrap().insert(f.id);
        target.counts_dirty.lock().unwrap().insert(f.id);
        target.refresh.notify_one();
    }
    Ok(())
}

/// Fetch one omitted attachment: its section is recorded when the body was downloaded, or
/// recovered from BODYSTRUCTURE for entries stored before that.
async fn fetch_part(shared: &Shared, conn: &mut dyn MailSession, req: &PartRequest, preferred: Option<i64>) -> Result<Vec<u8>> {
    let gone = || anyhow::anyhow!("This message is no longer on the server.");
    let by = shared.service.addressing();
    let loc = shared.store.body_location(req.message_id, preferred, by)?.ok_or_else(gone)?;
    let at = Address::of(&loc, by).ok_or_else(gone)?;
    if req.whole {
        return conn
            .fetch_whole(&loc.raw_name, std::slice::from_ref(&at))
            .await?
            .into_iter()
            .next()
            .map(|(_, raw)| raw)
            .ok_or_else(gone);
    }
    conn.fetch_part(&loc.raw_name, &at, req).await
}

const BODY_BATCH: usize = 40;
const BODY_BATCH_BYTES: u64 = 8 * 1024 * 1024;
/// No data for this long means the connection stalled (Gmail throttles by going quiet
/// mid-response), so drop it and reconnect. Inactivity, not total time: a large batch on a
/// slow link keeps going as long as it's arriving.
const BODY_STALL: Duration = Duration::from_secs(60);
const MAX_BODY_FAILURES: u32 = 3;

async fn body_task(shared: Arc<Shared>) -> Result<()> {
    folders_taken_over(&shared).await;
    // Connected only while there is work; closed as soon as the queue is empty.
    let mut conn: Option<Box<dyn MailSession>> = None;
    loop {
        let focus = *shared.focus.borrow();
        let preferred = preferred_body_folder(&shared);
        let keep = shared.store.keeps_attachments(shared.account.id)?;
        let batch: Vec<i64> = {
            let skipped = shared.body_failures.lock().unwrap().values().filter(|&&n| n >= MAX_BODY_FAILURES).count();
            let candidates = shared.store.messages_missing_body(shared.account.id, focus, 400 + skipped as u32)?;
            let failures = shared.body_failures.lock().unwrap();
            let mut inflight = shared.inflight.lock().unwrap();
            let mut batch = Vec::new();
            let mut bytes = 0u64;
            let mut folder: Option<i64> = None;
            for id in candidates {
                if inflight.contains(&id) || failures.get(&id).is_some_and(|&n| n >= MAX_BODY_FAILURES) {
                    continue;
                }
                let Some(loc) = shared.store.body_location(id, preferred, shared.service.addressing())? else { continue };
                // Keep a batch within one folder so it is a single UID FETCH.
                if *folder.get_or_insert(loc.folder_id) != loc.folder_id {
                    continue;
                }
                // Attachments are skipped (unless kept), so a big message mostly costs its text part.
                let cost = if keep { loc.size as u64 } else { (loc.size as u64).min(512 * 1024) };
                if !batch.is_empty() && bytes + cost > BODY_BATCH_BYTES {
                    break;
                }
                // One that failed before goes alone (whole), not as the last of a batch it would
                // make whole too.
                if failures.contains_key(&id) && !batch.is_empty() {
                    continue;
                }
                bytes += cost;
                batch.push(id);
                // After a failure, go one message at a time to isolate the culprit.
                if batch.len() >= BODY_BATCH || failures.get(&id).is_some() {
                    break;
                }
            }
            inflight.extend(&batch);
            batch
        };

        if batch.is_empty() {
            if let Some(c) = conn.take() {
                c.logout().await;
            }
            tokio::select! {
                _ = shared.new_headers.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(30)) => {}
            }
            continue;
        }
        if conn.is_none() {
            match shared.connect().await {
                Ok(c) => conn = Some(c),
                Err(e) => {
                    shared.inflight.lock().unwrap().retain(|id| !batch.contains(id));
                    return Err(e);
                }
            }
        }
        let c = conn.as_mut().unwrap();

        // A message that already failed once is fetched whole (no BODYSTRUCTURE).
        let whole = {
            let failures = shared.body_failures.lock().unwrap();
            batch.iter().any(|id| failures.contains_key(id))
        };
        let started = std::time::Instant::now();
        let activity = c.activity();
        let result = imap::stall_timeout(&activity, BODY_STALL, "downloading bodies", download(&shared, c.as_mut(), &batch, preferred, false, whole))
            .await
            .and_then(|r| r);
        {
            let mut inflight = shared.inflight.lock().unwrap();
            for id in &batch {
                inflight.remove(id);
            }
        }
        // Count a failure against every message that didn't make it; or, when the server's
        // description of one couldn't be read (QQ Mail's `NIL NIL` type), just that one: the
        // others come down as usual, it comes down whole.
        let stored = result.as_ref().map(|s| s.clone()).unwrap_or_default();
        let culprit = result.as_ref().err().and_then(unreadable_bodystructure).and_then(|uid| {
            batch.iter().copied().find(|&id| {
                shared.store.body_location(id, preferred, shared.service.addressing()).ok().flatten().is_some_and(|loc| {
                    matches!(Address::of(&loc, shared.service.addressing()), Some(Address::Uid(u)) if u == uid)
                })
            })
        });
        let failed: Vec<i64> = match culprit {
            Some(id) => {
                tracing::info!(id, "the server's description of a message can't be read: it comes down whole, the others as usual");
                vec![id]
            }
            None => batch.iter().copied().filter(|id| !stored.contains(id)).collect(),
        };
        if !failed.is_empty() {
            let mut failures = shared.body_failures.lock().unwrap();
            for id in &failed {
                let n = failures.entry(*id).or_insert(0);
                *n += 1;
                if *n == MAX_BODY_FAILURES {
                    tracing::warn!(id, "body download failed {MAX_BODY_FAILURES} times; skipping it this session");
                }
            }
        }
        match result {
            Ok(_) => {
                if !failed.is_empty() {
                    tracing::warn!(?failed, "server returned no usable body for some messages");
                }
                tracing::debug!(n = batch.len(), ms = started.elapsed().as_millis() as u64, "bodies downloaded");
            }
            Err(e) => {
                tracing::warn!(n = batch.len(), first = batch[0], "body batch failed: {}", crate::imap::readable(&e));
                return Err(e);
            }
        }
    }
}

/// The UID of the message whose BODYSTRUCTURE the parser couldn't read, from its error: the
/// response it stopped at starts with that message's (`* 112 FETCH (UID 34886 BODYSTRUCTURE
/// (NIL NIL …`).
fn unreadable_bodystructure(e: &anyhow::Error) -> Option<u32> {
    let text = crate::imap::readable(e);
    let at = text.find("input: ")?;
    let rest = &text[at..];
    let uid = rest.find("UID ")? + 4;
    let digits: String = rest[uid..].chars().take_while(|c| c.is_ascii_digit()).collect();
    rest[uid + digits.len()..].starts_with(" BODYSTRUCTURE").then(|| digits.parse().ok()).flatten()
}

/// Look up a header strategy by name (for the benchmark CLI and settings).
pub fn strategy_by_name(name: &str, chunk: u32) -> Option<Arc<dyn HeaderSync>> {
    match name {
        "chunked" => Some(Arc::new(chunked::ChunkedNewestFirst::new(chunk))),
        _ => None,
    }
}

pub const STRATEGIES: &[&str] = &["chunked"];

#[cfg(test)]
mod outbox_tests;

#[cfg(test)]
mod order_tests;

#[cfg(test)]
mod snooze_tests;

#[cfg(test)]
mod retry_tests {
    use super::*;

    /// The wait before connecting again ends with a check for new mail, or a wake from sleep:
    /// one since the last wait too, which is what broke the connection. Not at the limit.
    #[tokio::test]
    async fn a_wake_ends_the_wait_to_connect_again() {
        let (check_tx, mut check) = watch::channel(0);
        let (woke_tx, mut woke) = watch::channel(0);
        let long = Duration::from_secs(120);
        /// What ended it; an error: still waiting after a moment.
        async fn ended(wait: impl std::future::Future<Output = Option<&'static str>>) -> Result<Option<&'static str>, tokio::time::error::Elapsed> {
            tokio::time::timeout(Duration::from_millis(200), wait).await
        }
        // Nothing happens: it's waited out.
        assert!(ended(wait_to_retry(long, false, &mut check, &mut woke)).await.is_err());
        assert_eq!(ended(wait_to_retry(Duration::from_millis(20), false, &mut check, &mut woke)).await.unwrap(), None);
        // The computer wakes while it waits.
        let wakes = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            woke_tx.send_modify(|n| *n += 1);
        };
        let (why, ()) = tokio::join!(ended(wait_to_retry(long, false, &mut check, &mut woke)), wakes);
        assert_eq!(why.unwrap(), Some("woke from sleep"));
        // It woke before the connection was found broken: once, not for every wait after that.
        woke_tx.send_modify(|n| *n += 1);
        assert_eq!(ended(wait_to_retry(long, false, &mut check, &mut woke)).await.unwrap(), Some("woke from sleep"));
        assert!(ended(wait_to_retry(long, false, &mut check, &mut woke)).await.is_err());
        // A check asked for before is another connection's; one from now on counts.
        check_tx.send_modify(|n| *n += 1);
        assert!(ended(wait_to_retry(long, false, &mut check, &mut woke)).await.is_err());
        let asks = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            check_tx.send_modify(|n| *n += 1);
        };
        let (why, ()) = tokio::join!(ended(wait_to_retry(long, false, &mut check, &mut woke)), asks);
        assert_eq!(why.unwrap(), Some("checking now"));
        // Too many connections: sooner would only make it worse.
        woke_tx.send_modify(|n| *n += 1);
        let asks = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            check_tx.send_modify(|n| *n += 1);
        };
        let (why, ()) = tokio::join!(ended(wait_to_retry(long, true, &mut check, &mut woke)), asks);
        assert!(why.is_err());
    }

    #[test]
    fn counts_that_stay_wrong_have_a_folder_synced_once_an_hour_and_a_change_at_once() {
        let t0 = std::time::Instant::now();
        let (server, stored) = ((296, 0), (296, 20));
        assert!(count_sync_due(None, server, stored, t0), "a first disagreement");
        assert!(!count_sync_due(None, server, server, t0), "agreeing");
        let last = Some((server, t0));
        // The same server counts, five minutes on: not again, whether ours changed meanwhile or not.
        assert!(!count_sync_due(last, server, stored, t0 + Duration::from_secs(300)));
        assert!(!count_sync_due(last, server, (296, 19), t0 + Duration::from_secs(300)));
        // An hour on: once more.
        assert!(count_sync_due(last, server, stored, t0 + COUNT_RESYNC));
        // The server's counts change (new mail, read elsewhere): at once.
        assert!(count_sync_due(last, (297, 0), stored, t0 + Duration::from_secs(60)));
        assert!(count_sync_due(last, (296, 1), stored, t0 + Duration::from_secs(60)));
    }

    #[test]
    fn a_bodystructure_the_parser_cant_read_names_its_message() {
        // As QQ Mail's came, in the log of #113.
        let e = anyhow::anyhow!(
            "io: Error(Error {{ input: \"* 112 FETCH (UID 34886 BODYSTRUCTURE (NIL NIL (\\\"CHARSET\\\" \\\"GB2312\\\") NIL NIL \\\"QUOTED-PRINTABLE\\\" 1912 NIL NIL NIL)) * 113 FETCH (UID 34887 BODYSTRUCTURE ((\\\"TEXT\\\"\", code: TakeWhile1 }}) during parsing of \"* 112 FETCH (UID 34886 BODYSTRUCTURE (NIL NIL\""
        );
        assert_eq!(unreadable_bodystructure(&e), Some(34886));
        // The bytes as the parser gives them, before `readable` turns them into text.
        let bytes: Vec<String> = b"* 9 FETCH (UID 41 BODYSTRUCTURE (NIL NIL".iter().map(|b| b.to_string()).collect();
        let e = anyhow::anyhow!("io: Error(Error {{ input: [{}], code: TakeWhile1 }})", bytes.join(", "));
        assert_eq!(unreadable_bodystructure(&e), Some(41));
        assert_eq!(unreadable_bodystructure(&anyhow::anyhow!("connection reset")), None);
        assert_eq!(unreadable_bodystructure(&anyhow::anyhow!("io: input: \"* 3 FETCH (UID 7 FLAGS (\\\\Seen))\"")), None);
    }

    #[test]
    fn a_tag_the_server_dropped_is_a_refusal_with_a_code_the_app_says_in_its_language() {
        let e = anyhow::Error::from(imap::KeywordsNotKept).context("set $label2 on UID 1 in \"INBOX\"");
        assert!(is_rejection(&e), "undone, not tried again");
        assert_eq!(failure_code(&e), Some("keywordsNotKept"));
        assert_eq!(failure_code(&anyhow::Error::from(imap::OpRejected("gone".into()))), None);
    }

    #[test]
    fn a_failed_connect_waits_longer_each_time_up_to_30_s() {
        let mut r = Retry::default();
        assert!(r.due(), "at once at first");
        let waits: Vec<u64> = (0..7)
            .map(|_| {
                let w = r.wait.as_secs();
                r.failed();
                w
            })
            .collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
        assert!(!r.due(), "not again at once");
    }
}
