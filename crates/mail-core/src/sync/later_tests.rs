//! Messages to be sent later, against a made-up server that several computers use at once.

use super::*;
use crate::store::{HeaderRecord, ListedFolder};
use outbox_tests::{Fixture, NoService};
use service::{Fetched, OpenFolder};

const RAW: &[u8] = b"Message-ID: <later.a1@example.com>\r\nFrom: john.doe@example.com\r\nTo: jane.doe@example.com\r\nBcc: boss@example.net\r\nIn-Reply-To: <m0@example.com>\r\nSubject: Lunch\r\n\r\nNoon?\r\n";
const ID: &str = "later.a1@example.com";

fn random(n: u64) -> u64 {
    u64::from_str_radix(&crate::compose::random_id(), 16).unwrap() % n
}

#[derive(Default)]
struct Server {
    /// Messages in Drafts: address, keywords.
    drafts: Vec<(u32, Vec<String>)>,
    sent: Vec<String>,
    /// Drafts as it was before each change, and when that was: some servers show one connection's
    /// changes to the others only after a moment.
    before: Vec<(std::time::Instant, Vec<(u32, Vec<String>)>)>,
    next: u32,
    /// Drops the keywords it's given.
    forgets: bool,
}

impl Server {
    fn with(marks: &[String]) -> Arc<Mutex<Server>> {
        Arc::new(Mutex::new(Server { drafts: vec![(1, marks.to_vec())], next: 2, ..Default::default() }))
    }
    fn change(&mut self, f: impl FnOnce(&mut Vec<(u32, Vec<String>)>)) {
        self.before.push((std::time::Instant::now(), self.drafts.clone()));
        f(&mut self.drafts);
    }
    /// Drafts as a connection sees it `lag` behind.
    fn seen(&self, lag: Duration) -> Vec<(u32, Vec<String>)> {
        let then = std::time::Instant::now() - lag;
        self.before.iter().find(|(t, _)| *t > then).map_or_else(|| self.drafts.clone(), |(_, d)| d.clone())
    }
}

/// One computer's connection: each request takes up to `slow` ms each way, one in `fails` (0: none)
/// loses the connection, before the server got it or after, and what others changed is seen up to
/// `lag` ms late. With `whole`, a message's marks are read and written back together, as Graph
/// has them, so what another wrote in between is lost.
struct Computer {
    whole: bool,
    server: Arc<Mutex<Server>>,
    slow: u64,
    fails: u64,
    lag: u64,
}

impl Computer {
    async fn asked<T>(&self, f: impl FnOnce(&mut Server) -> T) -> Result<T> {
        let lost = self.fails > 0 && random(self.fails) == 0;
        let arrives = !lost || random(2) == 0;
        if self.slow > 0 {
            tokio::time::sleep(Duration::from_millis(random(self.slow))).await;
        }
        let r = arrives.then(|| f(&mut self.server.lock().unwrap()));
        if self.slow > 0 {
            tokio::time::sleep(Duration::from_millis(random(self.slow))).await;
        }
        match r {
            Some(r) if !lost => Ok(r),
            _ => Err(anyhow::anyhow!("the connection was lost")),
        }
    }
}

impl MailSession for Computer {
    fn activity(&self) -> imap::Activity {
        imap::Activity::default()
    }
    fn holds_waiting<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(self.asked(|_| true))
    }
    fn waiting<'a>(&'a mut self, _: &'a str, _: &'a str) -> BoxFuture<'a, Result<Vec<Held>>> {
        let lag = Duration::from_millis(if self.lag > 0 { random(self.lag) } else { 0 });
        Box::pin(self.asked(move |s| s.seen(lag).into_iter().map(|(uid, marks)| Held { at: Address::Uid(uid), marks, changed: None }).collect()))
    }
    fn read_waiting<'a>(&'a mut self, _: &'a str, _: &'a Held) -> BoxFuture<'a, Result<Option<(Vec<u8>, Option<Vec<String>>)>>> {
        Box::pin(self.asked(|s| (!s.drafts.is_empty()).then(|| (RAW.to_vec(), None))))
    }
    fn put_waiting<'a>(&'a mut self, _: &'a str, _: &'a [u8], mark: &'a str) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(self.asked(move |s| {
            let (uid, marks) = (s.next, if s.forgets { vec![] } else { vec![mark.to_string()] });
            s.next += 1;
            s.change(|d| d.push((uid, marks)));
            None
        }))
    }
    fn mark_waiting<'a>(&'a mut self, _: &'a str, held: &'a [Held], add: &'a [String], remove: &'a [String]) -> BoxFuture<'a, Result<()>> {
        if self.whole {
            return Box::pin(async move {
                for h in held {
                    let is = |d: &&(u32, Vec<String>)| matches!(h.at, Address::Uid(u) if u == d.0);
                    let Some(mut marks) = self.asked(|s| s.drafts.iter().find(is).map(|d| d.1.clone())).await? else { continue };
                    marks.retain(|m| !remove.contains(m) && !add.contains(m));
                    marks.extend(add.iter().cloned());
                    self.asked(|s| {
                        s.change(|d| {
                            if let Some(d) = d.iter_mut().find(|d| is(&&**d)) {
                                d.1 = marks;
                            }
                        })
                    })
                    .await?;
                }
                Ok(())
            });
        }
        Box::pin(self.asked(move |s| {
            let forgets = s.forgets;
            s.change(|d| {
                for (uid, marks) in d.iter_mut().filter(|d| held.iter().any(|h| matches!(h.at, Address::Uid(u) if u == d.0))) {
                    let _ = uid;
                    marks.retain(|m| !remove.contains(m) && !add.contains(m));
                    if !forgets {
                        marks.extend(add.iter().cloned());
                    }
                }
            })
        }))
    }
    fn remove_waiting<'a>(&'a mut self, _: &'a str, _: Option<&'a str>, held: &'a [Held]) -> BoxFuture<'a, Result<bool>> {
        // (As IMAP: nothing says whether it was still there.)
        Box::pin(self.asked(move |s| {
            s.change(|d| d.retain(|d| !held.iter().any(|h| matches!(h.at, Address::Uid(u) if u == d.0))));
            true
        }))
    }
    fn has_message<'a>(&'a mut self, _: &'a str, id: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(self.asked(move |s| s.sent.iter().any(|m| m == id)))
    }

    // Not asked for here.
    fn gmail(&self) -> bool {
        unimplemented!()
    }
    fn pushes(&self) -> bool {
        unimplemented!()
    }
    fn noop(&mut self) -> BoxFuture<'_, Result<()>> {
        unimplemented!()
    }
    fn logout(self: Box<Self>) -> BoxFuture<'static, ()> {
        unimplemented!()
    }
    fn run_op<'a>(&'a mut self, _: &'a crate::actions::ServerOp) -> BoxFuture<'a, Result<()>> {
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
    fn put_draft<'a>(&'a mut self, _: &'a str, _: Option<&'a str>, _: Option<(&'a str, &'a [u8])>, _: &'a [String]) -> BoxFuture<'a, Result<Option<String>>> {
        unimplemented!()
    }
    fn open_folder<'a>(&'a mut self, _: &'a str) -> BoxFuture<'a, Result<OpenFolder>> {
        unimplemented!()
    }
    fn watch<'a>(&'a mut self, _: BoxFuture<'a, Result<()>>, _: Box<dyn FnOnce() + Send + 'a>) -> BoxFuture<'a, Result<bool>> {
        unimplemented!()
    }
}

fn drafts_and_sent() -> Places {
    Places { service: Arc::new(NoService), drafts: "drafts".into(), sent: Some("sent".into()), trash: None }
}

/// A computer's own database, with a message it answers in the Inbox, and Drafts as synced: with
/// the waiting message, unless it's to be written here (`synced` false).
fn computer(name: &str, settle: u64, synced: bool) -> Fixture {
    let mut f = Fixture::new(&format!("later-{name}"), 1);
    f.shared.options.later_settle = Duration::from_millis(settle);
    let (store, account) = (&f.shared.store, f.shared.account.id);
    let folder = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
    store
        .sync_folder_list_from(account, &[folder("inbox", FolderRole::Inbox), folder("archive", FolderRole::Archive), folder("drafts", FolderRole::Drafts), folder("sent", FolderRole::Sent)], true)
        .unwrap();
    if synced {
        let rec = HeaderRecord {
            uid: 1,
            message_id: Some(ID.into()),
            in_reply_to: Some("m0@example.com".into()),
            subject: "Lunch".into(),
            keywords: vec![tags::send_keyword(now_s() - 60)],
            flags: flags::DRAFT | flags::SEEN,
            ..Default::default()
        };
        store.upsert_headers(account, drafts(&f), &[rec], &HashMap::new()).unwrap();
    }
    f
}

fn drafts(f: &Fixture) -> i64 {
    role_folder(&f.shared, FolderRole::Drafts).unwrap().unwrap().id
}

/// Several computers find the same message due at the same moment, on a server that's slow, shows
/// changes late and loses connections; each goes on trying, as the app does, and quits halfway
/// now and then. However that goes, it's sent once at most, and never lost without a word.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn however_many_computers_go_for_a_message_it_is_sent_once() {
    let runs = (0..48).map(|run: u64| {
        tokio::spawn(async move {
            let (fails, lag) = [(0, 0), (0, 40), (12, 0), (8, 40)][run as usize % 4];
            let whole = run % 3 == 0;
            let server = Server::with(&[tags::send_keyword(now_s() - 60)]);
            let sent = Arc::new(Mutex::new(Vec::new()));
            let computers = (0..4).map(|c| {
                let (server, sent) = (server.clone(), sent.clone());
                tokio::spawn(async move {
                    let f = computer(&format!("{run}-{c}"), 150, true);
                    let (store, account, p) = (&f.shared.store, f.shared.account.id, drafts_and_sent());
                    let mut conn = Computer { server: server.clone(), whole, slow: 12, fails, lag };
                    let mut mine = HashSet::new();
                    for _ in 0..60 {
                        for w in store.waiting_sends(account).unwrap().iter().filter(|w| w.state == 3) {
                            let _ = resume_taking(&f.shared, &mut conn, &p, w, &mut mine).await;
                        }
                        let r = take(&f.shared, &mut conn, &p, ID, Some(now_s()), &mut mine).await;
                        // What the send task does.
                        while let Some(o) = store.claim_due_outgoing(account, i64::MAX / 2).unwrap() {
                            assert_eq!(o.recipients, ["jane.doe@example.com", "boss@example.net"]);
                            assert!(!String::from_utf8_lossy(&o.raw).contains("Bcc") && o.replied.is_some());
                            sent.lock().unwrap().push(c);
                            server.lock().unwrap().sent.push("a1@example.com".into());
                            store.finish_outgoing(o.id).unwrap();
                        }
                        let settled = store.waiting_sends(account).unwrap().is_empty();
                        if settled && (matches!(r, Ok(Took::Ours(_) | Took::Gone)) || server.lock().unwrap().drafts.is_empty()) {
                            return;
                        }
                        // Quit and opened again, now and then: what it had claimed isn't known.
                        if random(6) == 0 {
                            mine.clear();
                            store.reset_started_ops().unwrap();
                        }
                        tokio::time::sleep(Duration::from_millis(random(60))).await;
                    }
                })
            });
            for c in futures::future::join_all(computers).await {
                c.unwrap();
            }
            let (sent, server) = (sent.lock().unwrap().clone(), server.lock().unwrap());
            assert!(sent.len() <= 1, "run {run}: sent by {sent:?}");
            // Not sent: it's still in Drafts (claims left behind keep it for an hour).
            assert_eq!(sent.is_empty(), !server.drafts.is_empty(), "run {run}: sent by {sent:?}, in Drafts: {:?}", server.drafts);
            (fails, sent.len())
        })
    });
    let done: Vec<(u64, usize)> = futures::future::join_all(runs).await.into_iter().map(|r| r.unwrap()).collect();
    assert!(done.iter().all(|&(fails, sent)| fails > 0 || sent == 1), "sent each time when nothing fails: {done:?}");
}

/// Edited on one computer without the wait (its time is far off) at the moment another one goes for
/// it with Send now: one of them gets it at most, and if neither does it's still scheduled.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn an_edit_without_the_wait_and_a_send_never_both_get_a_message() {
    let runs = (0..160).map(|run: u64| {
        tokio::spawn(async move {
            let server = Server::with(&[tags::send_keyword(now_s() + 86_400)]);
            let lag = if run % 2 == 0 { 0 } else { 30 };
            let sender = {
                let server = server.clone();
                tokio::spawn(async move {
                    let f = computer(&format!("send-now-{run}"), 150, true);
                    let mut conn = Computer { server, whole: false, slow: 10, fails: 0, lag };
                    tokio::time::sleep(Duration::from_millis(random(60))).await;
                    let (p, mut mine) = (drafts_and_sent(), HashSet::new());
                    let mut ours = matches!(take(&f.shared, &mut conn, &p, ID, None, &mut mine).await, Ok(Took::Ours(_)));
                    // (Still shown in Drafts just after it was removed: looked at again.)
                    while let Some(w) = f.shared.store.waiting_sends(1).unwrap().iter().find(|w| w.state == 3) {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        let _ = resume_taking(&f.shared, &mut conn, &p, w, &mut mine).await;
                    }
                    ours |= f.shared.store.claim_due_outgoing(1, i64::MAX / 2).unwrap().is_some();
                    ours
                })
            };
            let f = computer(&format!("edit-{run}"), 150, true);
            f.shared.store.set_waiting_time(f.shared.account.id, ID, Some(now_ms() + 86_400_000)).unwrap();
            let mut conn = Computer { server: server.clone(), whole: false, slow: 10, fails: 0, lag };
            let mut later = Later { mine: HashSet::new(), tries: HashMap::new(), apart: 0 };
            tokio::time::sleep(Duration::from_millis(random(300))).await;
            let edited = answered(&f.shared, &mut conn, &drafts_and_sent(), &mut later, ID, LaterAsk::Never).await.is_ok();
            let sent = sender.await.unwrap();
            assert!(!(edited && sent), "run {run}: edited and sent");
            let marks = server.lock().unwrap().drafts.first().map(|d| d.1.clone());
            assert_eq!(marks.is_none(), sent, "run {run}");
            if let Some(marks) = marks {
                assert_eq!(tags::sends_at(&marks).is_some(), !edited, "run {run}: {marks:?}");
            }
            (edited, sent)
        })
    });
    let done: Vec<(bool, bool)> = futures::future::join_all(runs).await.into_iter().map(|r| r.unwrap()).collect();
    let edited = done.iter().filter(|d| d.0).count();
    let sent = done.iter().filter(|d| d.1).count();
    assert!(edited > 0 && sent > 0, "both get their turn: edited {edited}, sent {sent}");
}

/// A claim stays with whoever made it for an hour, then it's taken over; what isn't due, or isn't
/// to be sent any more, is left alone.
#[tokio::test]
async fn a_claim_is_left_alone_until_it_is_old() {
    let due = tags::send_keyword(now_s() - 60);
    let try_it = async |marks: &[String], when: Option<i64>| {
        let server = Server::with(marks);
        let mut conn = Computer { server: server.clone(), whole: false, slow: 0, fails: 0, lag: 0 };
        let mut mine = HashSet::new();
        let first = claim(&mut conn, "drafts", ID, when, Duration::ZERO, &mut mine).await.unwrap();
        let again = claim(&mut conn, "drafts", ID, when, Duration::ZERO, &mut mine).await.unwrap();
        let is_ours = |c: &Claimed| matches!(c, Claimed::Ours { .. });
        (is_ours(&first), is_ours(&again), server)
    };
    let theirs = |age: i64| tags::claim_keyword(now_s() - age, "0123456789abcdef");
    let (first, again, server) = try_it(&[due.clone(), theirs(50 * 60)], Some(now_s())).await;
    assert!(!first && !again);
    assert_eq!(server.lock().unwrap().drafts[0].1, [due.clone(), theirs(50 * 60)], "as it was");
    let (first, again, server) = try_it(&[due.clone(), theirs(62 * 60)], Some(now_s())).await;
    assert!(!first && again, "the old one goes, then it's ours");
    assert_eq!(server.lock().unwrap().drafts[0].1.iter().filter(|m| m.starts_with(tags::SENDING_PREFIX)).count(), 1);
    // Not due yet, or taken back; but Send now takes one whenever it's due.
    let tomorrow = tags::send_keyword(now_s() + 86_400);
    assert!(!try_it(std::slice::from_ref(&tomorrow), Some(now_s())).await.0);
    assert!(!try_it(&[due, tomorrow.clone()], Some(now_s())).await.0, "being put off: at the later time");
    assert!(try_it(std::slice::from_ref(&tomorrow), None).await.0);
    assert!(!try_it(&[], None).await.0);
}

/// Queue a message here for `at` (Unix ms), as `Core::send_message` does: its queue entry.
fn write_here(f: &Fixture, at: i64) -> i64 {
    let store = &f.shared.store;
    let (raw, recipients) = crate::compose::from_waiting(RAW, ID, None);
    let id = store
        .enqueue_outgoing(&crate::store::NewOutgoing {
            account_id: f.shared.account.id,
            raw: raw.clone(),
            envelope_from: "john.doe@example.com".into(),
            recipients,
            not_before_ms: at,
            replied: None,
            forwarded: None,
            draft: Some("{}".into()),
            scheduled: Some(0),
        })
        .unwrap();
    store.insert_scheduled_copy(f.shared.account.id, drafts(f), &raw, id).unwrap();
    id
}

/// Written here: put on the server once, whatever happens to the answers; and once it may have
/// been there and isn't, it isn't sent on a guess.
#[tokio::test]
async fn a_message_put_on_the_server_is_there_once_or_the_user_is_asked() {
    let p = drafts_and_sent();
    let day = 86_400_000;
    let one = |f: &Fixture| f.shared.store.waiting_sends(f.shared.account.id).unwrap().into_iter().next();
    for run in 0..20 {
        let f = computer(&format!("put-{run}"), 0, false);
        let server = Arc::new(Mutex::new(Server::default()));
        let mut conn = Computer { server: server.clone(), whole: false, slow: 0, fails: 3, lag: 0 };
        write_here(&f, now_ms() + day);
        let mut tries = 0;
        while one(&f).is_some_and(|w| w.server != 2) {
            let _ = upload(&f.shared, &mut conn, &p, &one(&f).unwrap()).await;
            tries += 1;
            assert!(tries < 200);
            if one(&f).is_some_and(|w| w.server > 0) {
                assert!(f.shared.store.claim_due_outgoing(f.shared.account.id, now_ms() + 2 * day).unwrap().is_none(), "not sent from here while it may be there");
            }
        }
        let s = server.lock().unwrap();
        assert_eq!(s.drafts.len(), 1);
        assert!(tags::sends_at(&s.drafts[0].1).is_some());
    }

    // It may have got there (the answer was lost), and isn't there now its time has come.
    let gone = |name: &str, sent: &[&str]| {
        let f = computer(name, 0, false);
        let id = write_here(&f, now_ms() + day);
        f.shared.store.begin_waiting_upload(id, ID, 0).unwrap().unwrap();
        // (Its time comes.)
        f.shared.store.set_waiting_time(f.shared.account.id, ID, Some(now_ms() - 1000)).unwrap();
        let server = Arc::new(Mutex::new(Server { sent: sent.iter().map(|s| s.to_string()).collect(), ..Default::default() }));
        (f, id, server)
    };
    let (f, id, server) = gone("lost", &[]);
    let copy = f.shared.store.local_copy_of(id).unwrap().unwrap();
    upload(&f.shared, &mut Computer { server: server.clone(), whole: false, slow: 0, fails: 0, lag: 0 }, &p, &one(&f).unwrap()).await.unwrap();
    assert!(server.lock().unwrap().drafts.is_empty(), "not put there to be sent again");
    let asked = f.shared.store.unsent(copy).unwrap().unwrap();
    assert!(asked.id == id && asked.editable && asked.reason.contains("may have gone out"), "{asked:?}");
    assert!(f.shared.store.claim_due_outgoing(f.shared.account.id, i64::MAX / 2).unwrap().is_none(), "nor sent");
    assert_eq!(f.shared.store.message_folder_ids(copy).unwrap(), [role_folder(&f.shared, FolderRole::Sent).unwrap().unwrap().id]);
    let (f, _, server) = gone("sent-elsewhere", &["a1@example.com"]);
    upload(&f.shared, &mut Computer { server, whole: false, slow: 0, fails: 0, lag: 0 }, &p, &one(&f).unwrap()).await.unwrap();
    assert!(one(&f).is_none() && f.shared.store.message_in_folder_by_header(drafts(&f), ID).unwrap().is_none());

    // A server that drops the mark: off it again, and it waits here.
    let f = computer("forgets", 0, false);
    let id = write_here(&f, now_ms() + day);
    let server = Arc::new(Mutex::new(Server { forgets: true, ..Default::default() }));
    upload(&f.shared, &mut Computer { server: server.clone(), whole: false, slow: 0, fails: 0, lag: 0 }, &p, &one(&f).unwrap()).await.unwrap();
    assert!(server.lock().unwrap().drafts.is_empty() && one(&f).is_none());
    assert_eq!(f.shared.store.claim_due_outgoing(f.shared.account.id, now_ms() + 2 * day).unwrap().unwrap().id, id);
}

/// One being sent when the app quits may have gone: it's looked for in Sent, not sent again.
#[test]
fn a_send_interrupted_isnt_made_again() {
    let f = computer("quit", 0, false);
    let store = &f.shared.store;
    let id = write_here(&f, now_ms() - 1);
    let o = store.claim_due_outgoing(f.shared.account.id, now_ms()).unwrap().unwrap();
    assert!(o.scheduled && !o.unsure);
    store.reset_started_ops().unwrap();
    let o = store.claim_due_outgoing(f.shared.account.id, now_ms()).unwrap().unwrap();
    assert_eq!((o.id, o.unsure), (id, true));
    // The user says to send it again, having looked.
    store.fail_outgoing(id, MAYBE_SENT).unwrap();
    store.send_again(id, now_ms()).unwrap().unwrap();
    assert!(!store.claim_due_outgoing(f.shared.account.id, now_ms()).unwrap().unwrap().unsure);
}
