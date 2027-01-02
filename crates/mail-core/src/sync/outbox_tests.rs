//! `run_outbox` against a mail service that answers each queued command as a test says.

use super::*;
use crate::actions::ServerOp;
use crate::store::{AddressKind, HeaderRecord, ListedFolder, LocalChange};
use service::{Fetched, OpenFolder};

/// Answers a command, given it and how many came before it.
type Answers = Box<dyn FnMut(&ServerOp, usize) -> Result<()> + Send>;

struct FakeSession {
    answers: Answers,
    asked: usize,
}

impl MailSession for FakeSession {
    fn activity(&self) -> imap::Activity {
        imap::Activity::default()
    }
    fn gmail(&self) -> bool {
        false
    }
    fn pushes(&self) -> bool {
        false
    }
    fn run_op<'a>(&'a mut self, op: &'a ServerOp) -> BoxFuture<'a, Result<()>> {
        let r = (self.answers)(op, self.asked);
        self.asked += 1;
        Box::pin(async move { r })
    }

    // Not the outbox's.
    fn noop(&mut self) -> BoxFuture<'_, Result<()>> {
        unimplemented!()
    }
    fn logout(self: Box<Self>) -> BoxFuture<'static, ()> {
        unimplemented!()
    }
    fn prepare<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<()>> {
        unimplemented!()
    }
    fn list_folders(&mut self) -> BoxFuture<'_, Result<Vec<ListedFolder>>> {
        unimplemented!()
    }
    fn counts<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        unimplemented!()
    }
    fn open_counts<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        unimplemented!()
    }
    fn create_folder<'a>(&'a mut self, _: Option<&'a str>, _: &'a str) -> BoxFuture<'a, Result<String>> {
        unimplemented!()
    }
    fn rename_folder<'a>(&'a mut self, _: &'a str, _: &'a [String], _: &'a str) -> BoxFuture<'a, Result<(String, String)>> {
        unimplemented!()
    }
    fn move_folder<'a>(&'a mut self, _: &'a str, _: &'a [String], _: Option<&'a str>, _: &'a str) -> BoxFuture<'a, Result<FolderMoved>> {
        unimplemented!()
    }
    fn delete_folder<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<()>> {
        unimplemented!()
    }
    fn move_all<'a>(&'a mut self, _: &'a str, _: &'a str) -> BoxFuture<'a, Result<()>> {
        unimplemented!()
    }
    fn sync_step<'a>(&'a mut self, _: &'a FolderCtx<'a>) -> BoxFuture<'a, Result<Step>> {
        unimplemented!()
    }
    fn fetch_messages<'a>(&'a mut self, _: &'a str, _: &'a [Address], _: bool) -> BoxFuture<'a, Result<Vec<Fetched>>> {
        unimplemented!()
    }
    fn fetch_whole<'a>(&'a mut self, _: &'a str, _: &'a [Address]) -> BoxFuture<'a, Result<Vec<(Address, Vec<u8>)>>> {
        unimplemented!()
    }
    fn fetch_part<'a>(&'a mut self, _: &'a str, _: &'a Address, _: &'a PartRequest) -> BoxFuture<'a, Result<Vec<u8>>> {
        unimplemented!()
    }
    fn add_whole<'a>(&'a mut self, _: &'a str, _: &'a [u8], _: &'a str, _: i64, _: Option<&'a str>) -> BoxFuture<'a, Result<()>> {
        unimplemented!()
    }
    fn put_draft<'a>(&'a mut self, folder: &'a str, _: Option<&'a str>, new: Option<(&'a str, &'a [u8])>, stale: &'a [String]) -> BoxFuture<'a, Result<Option<String>>> {
        let op = ServerOp::Draft { draft: 0, folder: folder.into(), trash: None, message_id: new.map(|(id, _)| id.into()), body: None, stale: stale.to_vec() };
        let r = (self.answers)(&op, self.asked);
        self.asked += 1;
        Box::pin(async move { r.map(|()| None) })
    }
    fn open_folder<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<OpenFolder>> {
        unimplemented!()
    }
    fn watch<'a>(&'a mut self, _: BoxFuture<'a, Result<()>>, _: Box<dyn FnOnce() + Send + 'a>) -> BoxFuture<'a, Result<bool>> {
        unimplemented!()
    }
}

pub(super) struct NoService;

impl MailService for NoService {
    fn connect(&self) -> BoxFuture<'_, Result<Box<dyn MailSession>>> {
        unimplemented!()
    }
    fn addressing(&self) -> AddressKind {
        AddressKind::RemoteId
    }
}

/// An account with an Inbox of messages `m0`, `m1`… (their ids on the server) and an Archive,
/// with its sync's state but none of its tasks.
pub(super) struct Fixture {
    dir: std::path::PathBuf,
    pub(super) shared: Shared,
    pub(super) events: broadcast::Receiver<CoreEvent>,
    pub(super) inbox: i64,
    archive: i64,
    pub(super) ids: Vec<i64>,
}

impl Fixture {
    pub(super) fn new(name: &str, messages: usize) -> Fixture {
        let dir = std::env::temp_dir().join(format!("mail-core-outbox-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Arc::new(Store::open(&dir).unwrap());
        let account = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "h", 993).unwrap();
        let folder = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        store.sync_folder_list_from(account.id, &[folder("inbox", FolderRole::Inbox), folder("archive", FolderRole::Archive)], true).unwrap();
        let folders = store.folders(account.id).unwrap();
        let id = |name: &str| folders.iter().find(|f| f.raw_name == name).unwrap().id;
        let (inbox, archive) = (id("inbox"), id("archive"));
        let headers: Vec<HeaderRecord> = (0..messages)
            .map(|i| HeaderRecord {
                remote_id: Some(format!("m{i}")),
                message_id: Some(format!("m{i}@example.com")),
                subject: format!("Message {i}"),
                date: 1_000 + i as i64,
                ..Default::default()
            })
            .collect();
        store.upsert_headers(account.id, inbox, &headers, &HashMap::new()).unwrap();
        let ids = (0..messages).map(|i| store.message_ids_for_remote_ids(inbox, &[&format!("m{i}")]).unwrap()[0]).collect();
        let (shared, events) = shared_for(store, account, Arc::new(NoService));
        Fixture { dir, shared, events, inbox, archive, ids }
    }

    /// The user archives every message: moved here at once, `ops` queued for the server (its id).
    fn archive_all(&self, ops: &[ServerOp]) -> i64 {
        let store = &self.shared.store;
        let snapshot = store.snapshot(&self.ids).unwrap();
        let change = LocalChange {
            message_ids: self.ids.clone(),
            remove: self.ids.iter().map(|&m| (self.inbox, m)).collect(),
            add: self.ids.iter().map(|&m| (self.archive, m)).collect(),
            ..Default::default()
        };
        store.apply_local(&change).unwrap();
        let folders = [self.inbox, self.archive];
        store
            .enqueue_ops(
                self.shared.account.id,
                &serde_json::to_string(ops).unwrap(),
                &serde_json::to_string(&snapshot).unwrap(),
                &serde_json::to_string(&folders).unwrap(),
                0,
            )
            .unwrap()
    }

    /// Runs the outbox for the queued action `op`, as if its retry were due.
    fn run(&self, op: i64, answers: impl FnMut(&ServerOp, usize) -> Result<()> + Send + 'static) -> Result<()> {
        let mut session = FakeSession { answers: Box::new(answers), asked: 0 };
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(run_outbox(&self.shared, &mut session, None, Some(&[op])))
    }

    /// Which messages are in the Inbox, and which in Archive.
    fn places(&self) -> (Vec<usize>, Vec<usize>) {
        let within = |folder: i64| {
            (0..self.ids.len()).filter(|&i| self.shared.store.message_folder_ids(self.ids[i]).unwrap().contains(&folder)).collect()
        };
        (within(self.inbox), within(self.archive))
    }

    /// What the user was told failed.
    fn told(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        while let Ok(e) = self.events.try_recv() {
            if let CoreEvent::ActionFailed { message, .. } = e {
                out.push(message);
            }
        }
        out
    }
}

/// The state of `account`'s sync, with none of its tasks.
pub(super) fn shared_for(store: Arc<Store>, account: Account, service: Arc<dyn MailService>) -> (Shared, broadcast::Receiver<CoreEvent>) {
    let (tx, events) = broadcast::channel(64);
    let shared = Shared {
        store,
        server: ServerConfig { host: "h".into(), port: 993, user: account.email.clone(), credentials: imap::Credentials::Password(String::new()) },
        oauth: None,
        service,
        graph: None,
        graph_refresh: Notify::new(),
        strategy: Arc::new(chunked::ChunkedNewestFirst::default()),
        events: tx,
        focus: watch::channel(None).1,
        header: Mutex::new(initial_status(account.id)),
        status: Mutex::new(initial_status(account.id)),
        account,
        gmail: Mutex::new(false),
        auth_failed: Default::default(),
        inflight: Default::default(),
        announce: Default::default(),
        body_failures: Default::default(),
        new_headers: Notify::new(),
        looked: Default::default(),
        graph_looked: Default::default(),
        snooze: Notify::new(),
        progress_dirty: Default::default(),
        dirty: Default::default(),
        sent_due: Default::default(),
        refresh: Notify::new(),
        check: watch::Sender::new(0),
        checked: watch::Sender::new([0, u64::MAX, u64::MAX]),
        outbox: Notify::new(),
        sender: Notify::new(),
        later: Notify::new(),
        counts_due: Default::default(),
        counts_dirty: Default::default(),
        count_mismatch: Default::default(),
        strays: Default::default(),
        settings_folder: Default::default(),
        urgent: mpsc::unbounded_channel().0,
        options: SyncOptions::default(),
        syncs: Arc::default(),
    };
    (shared, events)
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn move_one(i: usize) -> ServerOp {
    ServerOp::Move { folder: "inbox".into(), at: crate::actions::Remote::Id(format!("m{i}")), target: "archive".into() }
}

/// Of many messages in one command, only the refused ones come back (one deleted from another
/// device, say).
#[test]
fn a_refusal_of_some_of_many_puts_back_only_those() {
    let mut f = Fixture::new("some-refused", 5);
    let at = |i: usize| crate::actions::Remote::Id(format!("m{i}"));
    let op = f.archive_all(&[ServerOp::MoveMany { folder: "inbox".into(), at: (0..5).map(at).collect(), target: "archive".into() }]);
    f.run(op, move |_, _| {
        let gone = anyhow::Error::new(crate::graph::GraphRejected("Microsoft Graph refused (404): not found".into()));
        Err(gone.context(crate::actions::PartlyRefused { at: vec![at(2)], of: 5 }))
    })
    .unwrap();
    assert!(!f.shared.store.has_pending_ops(f.shared.account.id).unwrap());
    assert_eq!(f.places(), (vec![2], vec![0, 1, 3, 4]));
    assert_eq!(
        f.told(),
        ["The server didn't accept the change for 1 of the 5 messages, so those were put back: Microsoft Graph refused (404): not found"]
    );
}

fn dropped() -> anyhow::Error {
    anyhow::anyhow!("connection reset")
}

/// A long action on a poor connection: each try gets some of it through, so it goes on however
/// many tries it takes.
#[test]
fn an_action_that_gets_on_is_never_given_up() {
    let mut f = Fixture::new("gets-on", 8);
    let op = f.archive_all(&(0..8).map(move_one).collect::<Vec<_>>());
    for _ in 0..7 {
        assert!(f.run(op, |_, asked| if asked == 0 { Ok(()) } else { Err(dropped()) }).is_err());
    }
    f.run(op, |_, _| Ok(())).unwrap();
    assert!(!f.shared.store.has_pending_ops(f.shared.account.id).unwrap());
    assert_eq!(f.places(), (vec![], (0..8).collect()));
    assert!(f.told().is_empty());
}

/// Given up after its tries: what went through stays where it went.
#[test]
fn giving_up_puts_back_only_what_didnt_go_through() {
    let mut f = Fixture::new("gives-up", 4);
    let op = f.archive_all(&(0..4).map(move_one).collect::<Vec<_>>());
    assert!(f.run(op, |_, asked| if asked < 3 { Ok(()) } else { Err(dropped()) }).is_err());
    for _ in 0..4 {
        assert!(f.run(op, |_, _| Err(dropped())).is_err());
        assert_eq!(f.places().0, Vec::<usize>::new());
        assert!(f.told().is_empty());
    }
    assert!(f.run(op, |_, _| Err(dropped())).is_err());
    assert!(!f.shared.store.has_pending_ops(f.shared.account.id).unwrap());
    assert_eq!(f.places(), (vec![3], vec![0, 1, 2]));
    let told = f.told();
    assert!(told.len() == 1 && told[0].contains("1 of the 4 messages"), "{told:?}");
}

/// Nothing got through: all of it is put back.
#[test]
fn giving_up_on_a_whole_action_undoes_it() {
    let mut f = Fixture::new("undoes", 2);
    let op = f.archive_all(&[move_one(0), move_one(1)]);
    for _ in 0..6 {
        assert!(f.run(op, |_, _| Err(dropped())).is_err());
    }
    assert_eq!(f.places(), (vec![0, 1], vec![]));
    let told = f.told();
    assert!(told.len() == 1 && told[0].contains("so it was undone"), "{told:?}");
}

/// A draft (#24) in the Inbox of the fixture, being uploaded as `v1@example.com`: the draft and
/// the queued upload.
fn uploading_draft(f: &Fixture) -> (i64, i64) {
    let (store, account) = (&f.shared.store, f.shared.account.id);
    let raw = b"Message-ID: <v1@example.com>\r\nSubject: Plans\r\n\r\nPlans\r\n";
    let id = store.create_draft(account, "{}", "local@example.com").unwrap();
    store.upsert_draft_copy(id, account, f.inbox, raw).unwrap();
    store.draft_changed(id, "{}", 0, 0, 0).unwrap();
    store.begin_draft_upload(id, "v1@example.com", 1).unwrap().unwrap();
    let body = store.stage_transfer_body(raw).unwrap();
    let op = ServerOp::Draft { draft: id, folder: "drafts".into(), trash: None, message_id: Some("v1@example.com".into()), body: Some(body), stale: vec![] };
    let ops = serde_json::to_string(&[op]).unwrap();
    (id, store.enqueue_draft_upload(id, account, "v1@example.com", &ops, f.inbox, body).unwrap().unwrap())
}

fn removal(f: &Fixture, draft: i64) -> i64 {
    let op = ServerOp::Draft { draft, folder: "drafts".into(), trash: None, message_id: None, body: None, stale: vec!["v1@example.com".into()] };
    let snapshot = serde_json::to_string(&crate::store::Snapshot::default()).unwrap();
    f.shared.store.enqueue_ops(f.shared.account.id, &serde_json::to_string(&[op]).unwrap(), &snapshot, &format!("[{}]", f.inbox), 0).unwrap()
}

/// Sent while its upload was failing: the upload isn't tried again after the removal, which would
/// bring the sent draft back.
#[test]
fn a_draft_gone_while_its_upload_failed_isnt_uploaded_again() {
    let mut f = Fixture::new("draft-gone", 0);
    let (draft, upload) = uploading_draft(&f);
    let store = f.shared.store.clone();
    // (It leaves while the upload is under way.)
    let queued = Arc::new(Mutex::new(0));
    {
        let (store, queued, account, inbox) = (store.clone(), queued.clone(), f.shared.account.id, f.inbox);
        assert!(
            f.run(upload, move |_, _| {
                let stale = store.take_draft_server_ids(draft).unwrap();
                assert_eq!(stale, ["v1@example.com"]);
                let op = ServerOp::Draft { draft, folder: "drafts".into(), trash: None, message_id: None, body: None, stale };
                let snapshot = serde_json::to_string(&crate::store::Snapshot::default()).unwrap();
                *queued.lock().unwrap() = store.enqueue_ops(account, &serde_json::to_string(&[op]).unwrap(), &snapshot, &format!("[{inbox}]"), 0).unwrap();
                Err(dropped())
            })
            .is_err()
        );
    }
    let gone = *queued.lock().unwrap();
    f.run(upload, |op, _| panic!("uploaded again: {op:?}")).unwrap();
    let removed = Arc::new(Mutex::new(vec![]));
    let seen = removed.clone();
    f.run(gone, move |op, _| {
        let ServerOp::Draft { message_id: None, stale, .. } = op else { panic!("{op:?}") };
        seen.lock().unwrap().extend(stale.clone());
        Ok(())
    })
    .unwrap();
    assert_eq!(*removed.lock().unwrap(), ["v1@example.com"], "it may have got there all the same");
    assert!(!store.has_pending_ops(f.shared.account.id).unwrap() && f.told().is_empty());
}

/// Thrown away with the connection failing: its removal waits however long that takes. Refused,
/// the user is told that it's still there.
#[test]
fn a_drafts_removal_isnt_given_up_quietly() {
    let mut f = Fixture::new("draft-removal", 0);
    let op = removal(&f, 7);
    for _ in 0..12 {
        assert!(f.run(op, |_, _| Err(dropped())).is_err());
    }
    assert!(f.shared.store.draft_op_after(0, 7).unwrap(), "still queued");
    assert!(!f.shared.store.has_pending_ops(f.shared.account.id).unwrap(), "holding nothing back");
    assert!(f.told().is_empty());
    let _ = f.run(op, |_, _| Err(crate::graph::GraphRejected("Microsoft Graph refused (403): no".into()).into()));
    assert!(!f.shared.store.draft_op_after(0, 7).unwrap());
    let told = f.told();
    assert!(told.len() == 1 && told[0].contains("still in Drafts"), "{told:?}");
}

/// An upload that can't get through or is refused: the draft stays, and nothing is said.
#[test]
fn a_draft_that_wasnt_uploaded_stays_and_counts_as_not_there() {
    let mut f = Fixture::new("draft-upload", 0);
    let (draft, op) = uploading_draft(&f);
    let store = f.shared.store.clone();
    for _ in 0..6 {
        let _ = f.run(op, |_, _| Err(dropped()));
    }
    assert!(!store.has_pending_ops(f.shared.account.id).unwrap() && f.told().is_empty());
    assert_eq!(store.drafts_to_upload().unwrap().len(), 1, "later");
    assert!(store.draft(draft).unwrap().is_some() && !store.draft_is_on_server(draft).unwrap());
}
