//! The sync engine against real servers: Dovecot (IMAP) and Mailpit (SMTP), started by
//! `test-server/test-server.sh up`. Without its environment (MAIL_TEST_IMAP…) these tests skip.
//!
//!   eval "$(test-server/test-server.sh up)" && cargo test -p mail-core --test server
//!
//! Every test signs in as its own new user (Dovecot takes any name with the test password), so
//! each starts from an empty mailbox. A second connection plays "another mail client": it puts
//! mail in, changes it, and checks what reached the server.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::TryStreamExt;
use mail_core::actions::Action;
use mail_core::imap::{self, Connection, Credentials, ServerConfig};
use mail_core::model::*;
use mail_core::sync::SyncOptions;
use mail_core::{Core, NewAccount, Secrets};

const PASSWORD: &str = "secret";

/// The memory allocated on each thread, as now and at its peak, to check what reading a large
/// answer keeps (`memory_peak`). Counted per thread so the tests running alongside don't count.
struct Counting;
thread_local! {
    static LIVE: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
    static PEAK: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
}
fn counted(by: isize) {
    let _ = LIVE.try_with(|l| {
        l.set(l.get() + by);
        let _ = PEAK.try_with(|p| p.set(p.get().max(l.get())));
    });
}
unsafe impl std::alloc::GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        counted(l.size() as isize);
        unsafe { std::alloc::System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        counted(-(l.size() as isize));
        unsafe { std::alloc::System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, new: usize) -> *mut u8 {
        counted(new as isize - l.size() as isize);
        unsafe { std::alloc::System.realloc(p, l, new) }
    }
}
#[global_allocator]
static COUNTING: Counting = Counting;

/// The most memory `f` had allocated at once on this thread, in MB, and what it gave.
async fn memory_peak<T>(f: impl std::future::Future<Output = T>) -> (f64, T) {
    let start = LIVE.with(|l| l.get());
    PEAK.with(|p| p.set(start));
    let out = f.await;
    ((PEAK.with(|p| p.get()) - start) as f64 / 1048576.0, out)
}

struct Servers {
    imap: (String, u16),
    smtp: (String, u16),
    mailpit: String,
}

fn host_port(v: &str) -> (String, u16) {
    let (h, p) = v.rsplit_once(':').expect("host:port");
    (h.to_string(), p.parse().expect("port"))
}

fn log() {
    let _ = tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).with_test_writer().try_init();
}

/// The test servers, or None (the test is skipped) when they aren't set up. The core's log goes
/// to the test output with RUST_LOG (e.g. RUST_LOG=mail_core=debug … -- --nocapture).
fn servers() -> Option<Servers> {
    log();
    let Ok(imap) = std::env::var("MAIL_TEST_IMAP") else {
        eprintln!("skipped: no test servers (eval \"$(test-server/test-server.sh up)\")");
        return None;
    };
    Some(Servers {
        imap: host_port(&imap),
        smtp: host_port(&std::env::var("MAIL_TEST_SMTP").expect("MAIL_TEST_SMTP")),
        mailpit: std::env::var("MAIL_TEST_MAILPIT").expect("MAIL_TEST_MAILPIT"),
    })
}

/// A user nobody has used yet: an empty mailbox.
fn new_user(name: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{name}-{}-{nanos}@example.test", std::process::id())
}

/// "Another mail client": a plain connection to the user's mailbox.
async fn other_client(s: &Servers, user: &str) -> Connection {
    imap::connect(&ServerConfig {
        host: s.imap.0.clone(),
        port: s.imap.1,
        user: user.into(),
        credentials: Credentials::Password(PASSWORD.into()),
    })
    .await
    .expect("connecting to the test IMAP server")
}

fn raw_message(from: &str, to: &str, subject: &str, n: u32) -> String {
    // Older numbers are older mail: a day apart, so the list order is known.
    let date = chrono_like_date(n);
    format!(
        "From: {from}\r\nTo: {to}\r\nSubject: {subject}\r\nDate: {date}\r\nMessage-ID: <{n}.{}@example.test>\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nBody of message {n}.\r\n",
        subject.replace(' ', "-")
    )
}

/// An RFC 5322 date `n` days after 1 Jan 2026 (no date crate needed for this).
fn chrono_like_date(n: u32) -> String {
    let days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (mut d, mut m) = (n % 365, 0);
    while d >= days[m] {
        d -= days[m];
        m += 1;
    }
    format!("{} {} 2026 10:00:00 +0000", d + 1, months[m])
}

/// Store a message as if it had arrived on its own date (INTERNALDATE, which orders the list).
async fn append(c: &mut Connection, folder: &str, raw: &str, flags: Option<&str>) {
    let date = raw.lines().find_map(|l| l.strip_prefix("Date: ")).expect("Date header");
    let mut p = date.split(' ');
    let (d, m, y, t, z) = (p.next().unwrap(), p.next().unwrap(), p.next().unwrap(), p.next().unwrap(), p.next().unwrap());
    // quoted: async-imap passes it through as is
    let internal = format!("\"{d:0>2}-{m}-{y} {t} {z}\"");
    c.session.append(folder, flags, Some(&internal), raw.as_bytes()).await.expect("APPEND");
}

/// UIDs in `folder` whose subject is exactly `subject` (as the server has them). Fetched, not
/// SEARCHed: Dovecot's full-text index doesn't match every word (a lone "3").
async fn on_server(c: &mut Connection, folder: &str, subject: &str) -> Vec<u32> {
    let mb = c.session.select(folder).await.expect("SELECT");
    if mb.exists == 0 {
        return vec![];
    }
    let fetched: Vec<_> =
        c.session.uid_fetch("1:*", "BODY.PEEK[HEADER.FIELDS (SUBJECT)]").await.expect("FETCH").try_collect().await.expect("FETCH");
    let mut v: Vec<u32> = fetched
        .iter()
        .filter(|f| {
            let h = String::from_utf8_lossy(f.header().unwrap_or_default());
            h.trim().strip_prefix("Subject: ").is_some_and(|s| s.trim() == subject)
        })
        .filter_map(|f| f.uid)
        .collect();
    v.sort_unstable();
    v
}

async fn flags_on_server(c: &mut Connection, folder: &str, uid: u32) -> Vec<String> {
    c.session.select(folder).await.expect("SELECT");
    let fetched: Vec<_> = c.session.uid_fetch(uid.to_string(), "FLAGS").await.expect("FETCH").try_collect().await.expect("FETCH");
    fetched.first().map(|f| f.flags().map(|x| format!("{x:?}")).collect()).unwrap_or_default()
}

/// The app: a Core on a fresh data folder, with the account added and syncing.
struct App {
    core: Arc<Core>,
    account: Account,
    dir: PathBuf,
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn app(s: &Servers, user: &str) -> App {
    app_with(s, user, true).await
}

/// `app`, downloading bodies in the background or only when a message is opened.
async fn app_with(s: &Servers, user: &str, download_bodies: bool) -> App {
    app_polling(s, user, download_bodies, Duration::from_secs(600)).await
}

/// `app_with`, asking the Inbox every `inbox_poll` where the server has no IDLE.
async fn app_polling(s: &Servers, user: &str, download_bodies: bool, inbox_poll: Duration) -> App {
    app_on(s, user, "", download_bodies, inbox_poll).await
}

/// `app_polling` on another of the user's computers, `computer`: with a data folder of its own.
async fn app_on(s: &Servers, user: &str, computer: &str, download_bodies: bool, inbox_poll: Duration) -> App {
    let dir = std::env::temp_dir().join(format!("mail-server-test-{}{computer}", user.split('@').next().unwrap()));
    let _ = std::fs::remove_dir_all(&dir);
    // Small header chunks, so a modest mailbox already takes several; one body worker; the
    // periodic poll far off, so what arrives must come by IDLE.
    let core = Core::with_strategy(
        &dir,
        Secrets::memory(),
        Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)),
        SyncOptions { body_workers: 1, download_bodies, refresh_interval: Duration::from_secs(600), inbox_poll, sent_apart: Duration::from_secs(1), drafts_wait: Duration::from_secs(1), drafts_apart: Duration::from_secs(3), later_wait: Duration::ZERO, later_settle: Duration::from_secs(1), later_others: Duration::ZERO },
    )
    .expect("opening the store");
    let account = core
        .add_account(NewAccount {
            email: user.into(),
            password: PASSWORD.into(),
            display_name: None,
            imap_host: Some(s.imap.0.clone()),
            imap_port: Some(s.imap.1),
            // (Set below, as the test server has it.)
            smtp_host: None,
            smtp_port: None,
        })
        .await
        .expect("adding the account");
    App { core: Arc::new(core), account, dir }
}

impl App {
    fn folder(&self, role: FolderRole) -> Folder {
        self.core
            .folders(self.account.id)
            .unwrap()
            .into_iter()
            .find(|f| f.role == Some(role))
            .unwrap_or_else(|| panic!("no {role:?} folder"))
    }
    fn messages(&self, role: FolderRole) -> Vec<MessageSummary> {
        let f = self.folder(role);
        self.core.list_messages(f.id, 0, 1000).unwrap().messages
    }
    fn subjects(&self, role: FolderRole) -> Vec<String> {
        self.messages(role).into_iter().map(|m| m.subject).collect()
    }
}

/// Wait up to `secs` for `ok`, polling; panics with `what` if it never happens.
async fn until(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < end, "timed out waiting for: {what}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Wait until the folders are listed (the first thing a new account's sync does).
async fn folders_listed(a: &App) {
    until("the folder list", 20, || a.core.folders(a.account.id).map(|f| f.iter().any(|f| f.role == Some(FolderRole::Inbox))).unwrap_or(false)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn first_sync_takes_everything_in_chunks() {
    let Some(s) = servers() else { return };
    let user = new_user("first");
    let mut other = other_client(&s, &user).await;
    for n in 1..=130 {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Hello {n}"), n), None).await;
    }
    for n in 1..=3 {
        append(&mut other, "Sent", &raw_message(&user, "jane@example.test", &format!("Reply {n}"), n), Some("(\\Seen)")).await;
    }

    let a = app(&s, &user).await;
    folders_listed(&a).await;
    for role in [FolderRole::Inbox, FolderRole::Sent, FolderRole::Drafts, FolderRole::Trash, FolderRole::Junk] {
        a.folder(role); // each special-use folder got its role
    }
    until("130 messages in the Inbox", 60, || a.messages(FolderRole::Inbox).len() == 130).await;
    until("3 in Sent", 30, || a.messages(FolderRole::Sent).len() == 3).await;
    // Newest first, all unread.
    let inbox = a.messages(FolderRole::Inbox);
    assert_eq!(inbox[0].subject, "Hello 130");
    assert_eq!(inbox[129].subject, "Hello 1");
    assert!(inbox.iter().all(|m| m.unread));
    // Every body comes down.
    until("all bodies downloaded", 60, || {
        let (total, have) = a.core.store.count_missing_bodies(a.account.id).unwrap();
        total == 133 && have == 133
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn changes_made_elsewhere_arrive() {
    let Some(s) = servers() else { return };
    let user = new_user("elsewhere");
    let mut other = other_client(&s, &user).await;
    for n in 1..=5 {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Note {n}"), n), None).await;
    }
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the first 5", 30, || a.messages(FolderRole::Inbox).len() == 5).await;

    // New mail: pushed by IDLE (the periodic poll is minutes away).
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Note 6", 6), None).await;
    until("new mail by IDLE", 20, || a.subjects(FolderRole::Inbox).first().map(String::as_str) == Some("Note 6")).await;

    // Read elsewhere.
    let uid = on_server(&mut other, "INBOX", "Note 3").await[0];
    other.session.uid_store(uid.to_string(), "+FLAGS (\\Seen)").await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    until("Note 3 read", 20, || a.messages(FolderRole::Inbox).iter().any(|m| m.subject == "Note 3" && !m.unread)).await;

    // Deleted elsewhere.
    let uid = on_server(&mut other, "INBOX", "Note 2").await[0];
    other.session.uid_store(uid.to_string(), "+FLAGS (\\Deleted)").await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    other.session.uid_expunge(uid.to_string()).await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    until("Note 2 gone", 20, || !a.subjects(FolderRole::Inbox).iter().any(|s| s == "Note 2")).await;
    assert_eq!(a.messages(FolderRole::Inbox).len(), 5);
    // The badge shows what the list shows: 4 unread (Note 3 read, Note 2 gone).
    until("the badge to match the list", 20, || {
        let shown = a.messages(FolderRole::Inbox).iter().filter(|m| m.unread).count() as u32;
        let inbox = a.folder(FolderRole::Inbox);
        shown == 4 && inbox.unread == shown && inbox.total == 5
    })
    .await;
}

/// A reply sent from a phone, then the answer to it: the answer's push brings the reply too.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_sent_elsewhere_comes_with_the_answer_to_it() {
    let Some(s) = servers() else { return };
    let user = new_user("phone");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Lunch?", 1), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the first message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    until("the first pass", 30, || a.core.store.folder_sync_state(a.folder(FolderRole::Sent).id).unwrap().complete).await;
    let sent = a.folder(FolderRole::Sent).raw_name;
    append(&mut other, &sent, &raw_message(&user, "Jane Doe <jane@example.test>", "Re: Lunch?", 2), Some("(\\Seen)")).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Re: Lunch? At noon", 3), None).await;
    until("the answer", 20, || a.messages(FolderRole::Inbox).len() == 2).await;
    // (The periodic poll is minutes away.)
    until("the reply it answers", 20, || a.subjects(FolderRole::Sent) == ["Re: Lunch?"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn new_mail_is_announced_once_it_can_be_shown() {
    let Some(s) = servers() else { return };
    let user = new_user("announced");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Before", 1), None).await;
    // Bodies only when asked for: new mail's comes down at once by itself.
    let a = app_with(&s, &user, false).await;
    folders_listed(&a).await;
    until("the first message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let mut events = a.core.subscribe();
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Lunch?", 2), None).await;
    let end = Instant::now() + Duration::from_secs(30);
    let announced = loop {
        let left = end.saturating_duration_since(Instant::now());
        match tokio::time::timeout(left, events.recv()).await {
            Ok(Ok(CoreEvent::NewMail { messages, .. })) => break messages,
            Ok(_) => continue,
            Err(_) => panic!("no notification for the new mail"),
        }
    };
    assert_eq!(announced.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["Lunch?"]);
    // Announced with its text there to show.
    assert!(a.core.store.body(announced[0].id).unwrap().is_some(), "the body stored before the notification");
}

#[tokio::test(flavor = "multi_thread")]
async fn actions_reach_the_server_and_undo_stops_them() {
    let Some(s) = servers() else { return };
    let user = new_user("actions");
    let mut other = other_client(&s, &user).await;
    for subject in ["Delete me", "Star me", "Keep me"] {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, subject, 1), None).await;
    }
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("3 messages", 30, || a.messages(FolderRole::Inbox).len() == 3).await;
    let inbox = a.folder(FolderRole::Inbox);
    let id = |subject: &str| a.messages(FolderRole::Inbox).into_iter().find(|m| m.subject == subject).unwrap().id;

    // Delete: gone from the Inbox at once here, in Trash on the server after the undo window.
    a.core.apply_action(Action::Trash, &[id("Delete me")], inbox.id).unwrap();
    assert!(!a.subjects(FolderRole::Inbox).iter().any(|s| s == "Delete me"));
    // Star: a flag change, sent right away.
    a.core.apply_action(Action::Flag, &[id("Star me")], inbox.id).unwrap();
    // Delete, then undo within the window: nothing may reach the server.
    let undone = a.core.apply_action(Action::Trash, &[id("Keep me")], inbox.id).unwrap();
    a.core.undo_action(undone.op_id.expect("an undoable op")).unwrap();
    assert!(a.subjects(FolderRole::Inbox).iter().any(|s| s == "Keep me"));

    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let moved = on_server(&mut other, "INBOX", "Delete me").await.is_empty() && on_server(&mut other, "Trash", "Delete me").await.len() == 1;
        if moved {
            break;
        }
        assert!(Instant::now() < end, "Delete me never reached Trash on the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let star = on_server(&mut other, "INBOX", "Star me").await[0];
    assert!(flags_on_server(&mut other, "INBOX", star).await.iter().any(|f| f.contains("Flagged")), "\\Flagged on the server");
    assert_eq!(on_server(&mut other, "INBOX", "Keep me").await.len(), 1, "the undone delete stayed undone");
    // And the app agrees with the server.
    until("Delete me in Trash here", 20, || a.subjects(FolderRole::Trash).iter().any(|s| s == "Delete me")).await;
}

/// A TCP relay to the test IMAP server whose connections can all go quiet at once, as when the
/// network or the server drops them without a word: `freeze` stops relaying on every connection
/// open now (each stays open, nothing more passes); connections made after it work.
struct Relay {
    port: u16,
    generation: Arc<std::sync::atomic::AtomicU64>,
}

impl Relay {
    async fn start(to: (String, u16)) -> Relay {
        use std::sync::atomic::Ordering;
        let listener = tokio::net::TcpListener::bind((to.0.as_str(), 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let generation = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let current = generation.clone();
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let Ok(server) = tokio::net::TcpStream::connect((to.0.as_str(), to.1)).await else { continue };
                let born = current.load(Ordering::SeqCst);
                let (cr, cw) = client.into_split();
                let (sr, sw) = server.into_split();
                for (mut r, mut w) in [(Box::new(cr) as Box<dyn tokio::io::AsyncRead + Unpin + Send>, Box::new(sw) as Box<dyn tokio::io::AsyncWrite + Unpin + Send>), (Box::new(sr), Box::new(cw))] {
                    let current = current.clone();
                    tokio::spawn(async move {
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        let mut buf = vec![0u8; 16 * 1024];
                        loop {
                            let Ok(n) = r.read(&mut buf).await else { break };
                            if n == 0 {
                                break;
                            }
                            if current.load(Ordering::SeqCst) != born {
                                // Frozen: held open (r and w live on), nothing passes, no close.
                                std::future::pending::<()>().await;
                            }
                            if w.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    });
                }
            }
        });
        Relay { port, generation }
    }

    fn freeze(&self) {
        self.generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_the_server_made_but_refused_is_done_not_put_back() {
    let Some(mut s) = servers() else { return };
    let user = new_user("move-no");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Delete me", 1), None).await;
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.refuse_moves();
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let id = a.messages(FolderRole::Inbox)[0].id;
    let mut events = a.core.subscribe();
    a.core.apply_action(Action::Trash, &[id], a.folder(FolderRole::Inbox).id).unwrap();
    // On the server it moved, as on Gmail, whatever the answer said.
    let end = Instant::now() + Duration::from_secs(20);
    while on_server(&mut other, "Trash", "Delete me").await.is_empty() {
        assert!(Instant::now() < end, "the move never reached the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // Neither put back in the Inbox nor said to have failed: it's done.
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        assert!(a.messages(FolderRole::Inbox).is_empty(), "put back in the Inbox");
        while let Ok(e) = events.try_recv() {
            assert!(!matches!(e, CoreEvent::ActionFailed { .. }), "said to have failed: {e:?}");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(a.subjects(FolderRole::Trash), ["Delete me"]);
}

/// A second account in the same app, on the test server.
async fn add_user(a: &App, s: &Servers, user: &str) -> Account {
    let account = a
        .core
        .add_account(NewAccount {
            email: user.into(),
            password: PASSWORD.into(),
            display_name: None,
            imap_host: Some(s.imap.0.clone()),
            imap_port: Some(s.imap.1),
            smtp_host: None,
            smtp_port: None,
        })
        .await
        .expect("adding the second account");
    until("its folder list", 20, || a.core.folders(account.id).map(|f| f.iter().any(|f| f.role == Some(FolderRole::Inbox))).unwrap_or(false)).await;
    account
}

/// Moved to another account (#107): there whole, with its flags and date, and then out of its
/// own account's Inbox (to its Trash). A different message there with the same Message-ID (a
/// mailing list's copy, with its footer) doesn't count as it: it's still added.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_moved_to_another_account_arrives_whole_then_leaves_its_own() {
    let Some(s) = servers() else { return };
    let (user, archive) = (new_user("xfer-from"), new_user("xfer-to"));
    let mut other = other_client(&s, &user).await;
    let mut there = other_client(&s, &archive).await;
    let keep = raw_message("Jane Doe <jane@example.test>", &user, "Keep me", 3);
    append(&mut other, "INBOX", &keep, Some("(\\Seen \\Flagged)")).await;
    let have = raw_message("Jane Doe <jane@example.test>", &user, "Have it", 4);
    append(&mut other, "INBOX", &have, None).await;
    append(&mut there, "INBOX", &format!("{have}-- \r\nThe list's footer\r\n"), None).await;
    // Even one of the same size: only a transfer tried before looks.
    let twin = raw_message("Jane Doe <jane@example.test>", &user, "Twin", 5);
    append(&mut other, "INBOX", &twin, None).await;
    append(&mut there, "INBOX", &twin.replace("Body of", "Text of"), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let b = add_user(&a, &s, &archive).await;
    until("the messages", 30, || a.messages(FolderRole::Inbox).len() == 3).await;
    let target = a.core.folders(b.id).unwrap().into_iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap();
    let ids: Vec<i64> = a.messages(FolderRole::Inbox).iter().map(|m| m.id).collect();
    a.core.move_to_account(&ids, a.folder(FolderRole::Inbox).id, target.id).await.expect("moving");
    assert!(a.messages(FolderRole::Inbox).is_empty(), "gone from here at once");
    let end = Instant::now() + Duration::from_secs(30);
    while !on_server(&mut other, "INBOX", "Keep me").await.is_empty() || on_server(&mut other, "Trash", "Keep me").await.is_empty() {
        assert!(Instant::now() < end, "never left its own account's Inbox for its Trash");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let uids = on_server(&mut there, "INBOX", "Keep me").await;
    assert_eq!(uids.len(), 1, "added to the other account");
    let fetched: Vec<_> = there.session.uid_fetch(uids[0].to_string(), "(BODY.PEEK[] INTERNALDATE)").await.unwrap().try_collect().await.unwrap();
    assert_eq!(fetched[0].body().map(|b| String::from_utf8_lossy(b).into_owned()).as_deref(), Some(keep.as_str()), "whole");
    assert_eq!(fetched[0].internal_date().map(|d| d.timestamp()), Some(1_767_520_800), "its own date (4 Jan 2026 10:00)");
    let flags = flags_on_server(&mut there, "INBOX", uids[0]).await;
    assert!(flags.iter().any(|f| f.contains("Seen")) && flags.iter().any(|f| f.contains("Flagged")), "{flags:?}");
    assert_eq!(on_server(&mut there, "INBOX", "Have it").await.len(), 2, "added beside the list's copy");
    assert_eq!(on_server(&mut there, "INBOX", "Twin").await.len(), 2, "added beside the other one of its size");
    assert!(on_server(&mut other, "INBOX", "Have it").await.is_empty());
    // The other account shows it, synced after it went there.
    until("the other account's Inbox", 30, || {
        a.core.list_messages(target.id, 0, 100).map(|p| p.messages.iter().any(|m| m.subject == "Keep me")).unwrap_or(false)
    })
    .await;
}

/// A transfer tried before (#107: its APPEND may have got there without that being recorded)
/// looks first, and isn't added again when the same message is there: the same Message-ID and
/// size. One with that Message-ID and another size is a different message: still added. One not
/// tried before doesn't look.
#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_tried_before_adds_no_second_copy_of_the_same_message() {
    let Some(s) = servers() else { return };
    let user = new_user("xfer-again");
    let mut there = other_client(&s, &user).await;
    let m = raw_message("Jane Doe <jane@example.test>", &user, "Again", 6);
    append(&mut there, "INBOX", &m, None).await;
    let id = Some("6.Again@example.test");
    there.add_whole("INBOX", m.as_bytes(), "()", 0, id).await.expect("adding");
    assert_eq!(on_server(&mut there, "INBOX", "Again").await.len(), 1, "there already");
    let footer = format!("{m}-- \r\nThe list's footer\r\n");
    there.add_whole("INBOX", footer.as_bytes(), "()", 0, id).await.expect("adding");
    assert_eq!(on_server(&mut there, "INBOX", "Again").await.len(), 2, "another size: another message");
    there.add_whole("INBOX", m.as_bytes(), "()", 0, None).await.expect("adding");
    assert_eq!(on_server(&mut there, "INBOX", "Again").await.len(), 3, "not tried before: added");
}

/// The other account refused it (its folder was deleted meanwhile): nothing taken out here,
/// and the user is told.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_the_other_account_refuses_stays_where_it_was() {
    let Some(s) = servers() else { return };
    let (user, archive) = (new_user("xfer-no-from"), new_user("xfer-no-to"));
    let mut other = other_client(&s, &user).await;
    let mut there = other_client(&s, &archive).await;
    there.session.create("Old mail").await.expect("CREATE");
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Stay", 2), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let b = add_user(&a, &s, &archive).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let target = a.core.folders(b.id).unwrap().into_iter().find(|f| f.raw_name == "Old mail").expect("the folder listed");
    there.session.delete("Old mail").await.expect("DELETE");
    let mut events = a.core.subscribe();
    let id = a.messages(FolderRole::Inbox)[0].id;
    a.core.move_to_account(&[id], a.folder(FolderRole::Inbox).id, target.id).await.expect("moving");
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(CoreEvent::ActionFailed { message, .. }) = events.try_recv() {
            assert!(message.contains("undone"), "{message}");
            break;
        }
        assert!(Instant::now() < end, "never told");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    until("put back", 10, || a.subjects(FolderRole::Inbox) == ["Stay"]).await;
    assert_eq!(on_server(&mut other, "INBOX", "Stay").await.len(), 1, "still there on the server");
    assert!(on_server(&mut other, "Trash", "Stay").await.is_empty());
}

/// The account it was going to was removed before the move went: undone at once (not tried
/// again for minutes as if that account hadn't started yet), the message back where it was;
/// a copy, said as one that didn't go through.
#[tokio::test(flavor = "multi_thread")]
async fn a_move_to_an_account_removed_meanwhile_is_undone_at_once() {
    let Some(s) = servers() else { return };
    let (user, archive) = (new_user("xfer-gone-from"), new_user("xfer-gone-to"));
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Kept", 2), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let b = add_user(&a, &s, &archive).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let target = a.core.folders(b.id).unwrap().into_iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap();
    let mut events = a.core.subscribe();
    let id = a.messages(FolderRole::Inbox)[0].id;
    a.core.move_to_account(&[id], a.folder(FolderRole::Inbox).id, target.id).await.expect("moving");
    a.core.remove_account(b.id).expect("removing");
    let told = |events: &mut tokio::sync::broadcast::Receiver<CoreEvent>| {
        let end = Instant::now() + Duration::from_secs(20);
        let mut events = events.resubscribe();
        async move {
            loop {
                if let Ok(CoreEvent::ActionFailed { message, .. }) = events.try_recv() {
                    return message;
                }
                assert!(Instant::now() < end, "not refused at once");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    };
    assert_eq!(told(&mut events).await, "The server didn't accept the change, so it was undone: The account it was going to has been removed.");
    until("put back", 10, || a.subjects(FolderRole::Inbox) == ["Kept"]).await;
    assert_eq!(on_server(&mut other, "INBOX", "Kept").await.len(), 1, "still there on the server");
    // A copy: said as one that didn't go through.
    let c = add_user(&a, &s, &new_user("xfer-gone-copy")).await;
    let target = a.core.folders(c.id).unwrap().into_iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap();
    let mut events = a.core.subscribe();
    a.core.copy_to_account(&[id], a.folder(FolderRole::Inbox).id, target.id).await.expect("copying");
    a.core.remove_account(c.id).expect("removing");
    assert_eq!(told(&mut events).await, "The copy didn't go through, so nothing was added: The account it was going to has been removed.");
    assert_eq!(a.subjects(FolderRole::Inbox), ["Kept"]);
}

/// Copied to another account (#107): there whole, and still in its own account's Inbox on the
/// server, not in its Trash.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_copied_to_another_account_stays_in_its_own() {
    let Some(s) = servers() else { return };
    let (user, archive) = (new_user("copy-from"), new_user("copy-to"));
    let mut other = other_client(&s, &user).await;
    let mut there = other_client(&s, &archive).await;
    let keep = raw_message("Jane Doe <jane@example.test>", &user, "Both", 5);
    append(&mut other, "INBOX", &keep, Some("(\\Seen)")).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let b = add_user(&a, &s, &archive).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let target = a.core.folders(b.id).unwrap().into_iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap();
    let id = a.messages(FolderRole::Inbox)[0].id;
    a.core.copy_to_account(&[id], a.folder(FolderRole::Inbox).id, target.id).await.expect("copying");
    let end = Instant::now() + Duration::from_secs(30);
    while on_server(&mut there, "INBOX", "Both").await.is_empty() {
        assert!(Instant::now() < end, "never got to the other account");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let uid = on_server(&mut there, "INBOX", "Both").await[0];
    let fetched: Vec<_> = there.session.uid_fetch(uid.to_string(), "BODY.PEEK[]").await.unwrap().try_collect().await.unwrap();
    assert_eq!(fetched[0].body().map(|b| String::from_utf8_lossy(b).into_owned()).as_deref(), Some(keep.as_str()), "whole");
    // The queue's done with it: the original stays.
    until("the other account's Inbox", 30, || a.core.list_messages(target.id, 0, 100).map(|p| p.messages.iter().any(|m| m.subject == "Both")).unwrap_or(false)).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(on_server(&mut other, "INBOX", "Both").await.len(), 1, "still in its own Inbox");
    assert!(on_server(&mut other, "Trash", "Both").await.is_empty(), "not in its Trash");
    assert_eq!(a.subjects(FolderRole::Inbox), ["Both"]);
}

/// A copy the other account refuses (its folder deleted meanwhile, #107): said as a copy that
/// didn't go through, not as a change undone; the message stays where it is.
#[tokio::test(flavor = "multi_thread")]
async fn a_copy_the_other_account_refuses_says_nothing_was_added() {
    let Some(s) = servers() else { return };
    let (user, archive) = (new_user("copy-no-from"), new_user("copy-no-to"));
    let mut other = other_client(&s, &user).await;
    let mut there = other_client(&s, &archive).await;
    there.session.create("Old mail").await.expect("CREATE");
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Kept", 2), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let b = add_user(&a, &s, &archive).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let target = a.core.folders(b.id).unwrap().into_iter().find(|f| f.raw_name == "Old mail").expect("the folder listed");
    there.session.delete("Old mail").await.expect("DELETE");
    let mut events = a.core.subscribe();
    let id = a.messages(FolderRole::Inbox)[0].id;
    a.core.copy_to_account(&[id], a.folder(FolderRole::Inbox).id, target.id).await.expect("copying");
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(CoreEvent::ActionFailed { message, .. }) = events.try_recv() {
            assert!(message.starts_with("The copy didn't go through, so nothing was added"), "{message}");
            break;
        }
        assert!(Instant::now() < end, "never told");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(a.subjects(FolderRole::Inbox), ["Kept"]);
    assert_eq!(on_server(&mut other, "INBOX", "Kept").await.len(), 1, "still there on the server");
}

/// A Microsoft mailbox as Graph shows it, for an account whose mail goes through it: folders by
/// their well-known names (`inbox`, `deleteditems`…, which are their ids too), and messages that
/// keep their ids as they move. Answers what the sync, a whole message and the actions ask
/// (`oauth::stand_in`); anything else is a 404.
#[derive(Default)]
struct GraphMailbox {
    messages: Vec<GraphMessage>,
    /// Every change asked for, in order.
    changes: Vec<String>,
    /// What was given to it to send, with its Bcc line.
    sent: Vec<String>,
    /// Deleted for good: what the changes since then name as removed.
    removed: Vec<String>,
    /// Folders made hidden (their names, which are their ids too).
    hidden: Vec<String>,
    /// What happens just before the settings' folder is looked at, so many looks from now.
    at_look: Option<(usize, Box<dyn FnOnce(&mut Vec<GraphMessage>) + Send>)>,
    /// Drafts added go here, as with a server that doesn't show them yet.
    late: Option<Vec<GraphMessage>>,
}

#[derive(Clone)]
struct GraphMessage {
    id: String,
    folder: String,
    subject: String,
    raw: String,
    date: &'static str,
    read: bool,
    flagged: bool,
    /// The app's markers on it.
    markers: String,
}

impl GraphMessage {
    fn message_id(&self) -> Option<&str> {
        self.raw.lines().find_map(|l| l.strip_prefix("Message-ID: "))
    }
    fn properties(&self) -> serde_json::Value {
        serde_json::json!([{ "id": mail_core::graph::MARKERS, "value": self.markers }])
    }
}

impl GraphMailbox {
    const FOLDERS: [&'static str; 5] = ["inbox", "sentitems", "drafts", "deleteditems", "junkemail"];

    fn answer(&mut self, host: &str, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        use serde_json::{Value, json};
        if host != "graph.microsoft.com" {
            return (200, json!({ "access_token": "a", "expires_in": 3600 }).to_string().into_bytes());
        }
        let given = body;
        let body: Value = serde_json::from_slice(body).unwrap_or_default();
        if path == "/v1.0/$batch" {
            let responses: Vec<Value> = body["requests"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| {
                    let (status, answer) = self.answer(host, r["method"].as_str().unwrap(), &format!("/v1.0{}", r["url"].as_str().unwrap()), r["body"].to_string().as_bytes());
                    json!({ "id": r["id"], "status": status, "body": serde_json::from_slice::<Value>(&answer).unwrap_or_default() })
                })
                .collect();
            return (200, json!({ "responses": responses }).to_string().into_bytes());
        }
        let bare = path.split('?').next().unwrap().trim_start_matches("/v1.0/me/");
        let parts: Vec<&str> = bare.split('/').collect();
        let ok = |v: Value| (200, v.to_string().into_bytes());
        let gone = (404, json!({ "error": { "message": "not found" } }).to_string().into_bytes());
        let folder = |m: &Self, f: &str| {
            let of: Vec<_> = m.messages.iter().filter(|x| x.folder == f).collect();
            json!({ "id": f, "displayName": f, "childFolderCount": 0, "totalItemCount": of.len(), "unreadItemCount": of.iter().filter(|x| !x.read).count() })
        };
        match (method, &parts[..]) {
            ("GET", ["mailFolders"]) if path.contains("$filter") => ok(json!({ "value": [] })),
            // The hidden ones only for who asks for them.
            ("GET", ["mailFolders"]) if path.contains("includeHiddenFolders=true") => {
                ok(json!({ "value": self.hidden.iter().map(|f| f.as_str()).chain(Self::FOLDERS).map(|f| folder(self, f)).collect::<Vec<_>>() }))
            }
            ("POST", ["mailFolders"]) => {
                assert_eq!(body["isHidden"], true, "a folder every mail app shows: {body}");
                self.hidden.push(body["displayName"].as_str().unwrap().to_string());
                (201, json!({ "id": body["displayName"] }).to_string().into_bytes())
            }
            ("GET", ["mailFolders", f, "messages"]) if path.contains("createdDateTime") && !path.contains("$filter") => {
                let f = f.replace("%20", " ");
                if let Some((looks, _)) = &mut self.at_look {
                    *looks -= 1;
                }
                if let Some((_, then)) = self.at_look.take_if(|(looks, _)| *looks == 0) {
                    then(&mut self.messages);
                }
                ok(json!({ "value": self.messages.iter().filter(|m| m.folder == f).map(|m| json!({ "id": m.id, "createdDateTime": m.date })).collect::<Vec<_>>() }))
            }
            ("GET", ["mailFolders"]) => ok(json!({ "value": Self::FOLDERS.map(|f| folder(self, f)) })),
            ("GET", ["mailFolders", f]) if Self::FOLDERS.contains(f) => ok(folder(self, f)),
            // By Message-ID, with its markers.
            ("GET", ["mailFolders", f, "messages"]) if path.contains("internetMessageId%20eq") => {
                let of: Vec<Value> = self
                    .messages
                    .iter()
                    .filter(|m| m.folder == *f && m.message_id().is_some_and(|id| path.contains(id.trim_matches(['<', '>']).split('@').next().unwrap())))
                    .map(|m| json!({ "id": m.id, "singleValueExtendedProperties": m.properties(), "createdDateTime": m.date, "lastModifiedDateTime": m.date }))
                    .collect();
                ok(json!({ "value": of }))
            }
            ("GET", ["messages"]) if path.contains("singleValueExtendedProperties") && !path.contains("internetMessageId%20eq") => {
                ok(json!({ "value": self.messages.iter().filter(|m| !m.markers.is_empty()).map(|m| json!({ "internetMessageId": m.message_id(), "singleValueExtendedProperties": m.properties() })).collect::<Vec<_>>() }))
            }
            ("GET", ["messages", id]) => self.messages.iter().find(|m| m.id == *id).map_or(gone, |m| {
                let to = |name: &str| -> Vec<Value> {
                    m.raw.lines().filter_map(|l| l.strip_prefix(name)).flat_map(|l| l.split(',')).map(|a| json!({ "emailAddress": { "address": a.rsplit('<').next().unwrap().trim_matches(['>', ' ']) } })).collect()
                };
                ok(json!({ "id": id, "singleValueExtendedProperties": m.properties(), "toRecipients": to("To: "), "ccRecipients": [], "bccRecipients": to("Bcc: ") }))
            }),
            ("PATCH", ["messages", id]) => {
                let Some(m) = self.messages.iter_mut().find(|m| m.id == *id) else { return gone };
                if let Some(v) = body["singleValueExtendedProperties"][0]["value"].as_str() {
                    m.markers = v.to_string();
                }
                ok(json!({ "id": id }))
            }
            ("POST", ["mailFolders", _, "messages"]) | ("POST", ["sendMail"]) => {
                use base64::Engine;
                let raw = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(given).unwrap()).unwrap();
                let subject = raw.lines().find_map(|l| l.strip_prefix("Subject: ")).unwrap_or_default().to_string();
                let sends = parts == ["sendMail"];
                let id = format!("new{}", self.changes.len());
                self.changes.push(format!("{} {subject}", if sends { "send" } else { "draft" }));
                let kept = if sends { raw.lines().filter(|l| !l.starts_with("Bcc: ")).map(|l| format!("{l}\r\n")).collect() } else { raw.clone() };
                if sends {
                    self.sent.push(raw);
                }
                let folder = if sends { "sentitems".to_string() } else { parts[1].replace("%20", " ") };
                let to = self.late.as_mut().filter(|_| !sends).unwrap_or(&mut self.messages);
                to.push(GraphMessage { id: id.clone(), folder, subject, raw: kept, date: "2026-01-09T10:00:00Z", read: true, flagged: false, markers: String::new() });
                (if sends { 202 } else { 201 }, if sends { Vec::new() } else { json!({ "id": id }).to_string().into_bytes() })
            }
            // (Every message each time: the delta's own changes have their tests in `graph_mail`.)
            ("GET", ["mailFolders", f, "messages", ..]) => {
                let mut of: Vec<Value> = self
                    .messages
                    .iter()
                    .filter(|m| m.folder == *f)
                    .map(|m| {
                        json!({
                            "id": m.id, "subject": m.subject, "receivedDateTime": m.date, "isRead": m.read,
                            "from": { "emailAddress": { "name": "Jane Doe", "address": "jane@example.test" } },
                            "flag": { "flagStatus": if m.flagged { "flagged" } else { "notFlagged" } },
                            "internetMessageId": m.raw.lines().find_map(|l| l.strip_prefix("Message-ID: ")),
                        })
                    })
                    .collect();
                if path.contains("deltatoken") {
                    of.extend(self.removed.iter().map(|id| json!({ "id": id, "@removed": { "reason": "deleted" } })));
                }
                ok(json!({ "value": of, "@odata.deltaLink": format!("https://graph.microsoft.com/v1.0/me/mailFolders/{f}/messages/delta?$deltatoken=1") }))
            }
            ("GET", ["messages", id, "$value"]) => self.messages.iter().find(|m| m.id == *id).map_or(gone, |m| (200, m.raw.clone().into_bytes())),
            ("GET", ["messages"] | ["outlook", ..]) => ok(json!({ "value": [] })),
            ("POST", ["messages", id, "move"]) => {
                let to = body["destinationId"].as_str().unwrap().to_string();
                self.changes.push(format!("move {id} to {to}"));
                let Some(m) = self.messages.iter_mut().find(|m| m.id == *id) else { return gone };
                m.folder = to;
                (201, json!({ "id": id }).to_string().into_bytes())
            }
            ("POST", ["messages", id, "permanentDelete"]) => {
                let before = self.messages.len();
                self.messages.retain(|m| m.id != *id);
                if self.messages.len() == before {
                    return gone;
                }
                self.changes.push(format!("delete {id}"));
                self.removed.push(id.to_string());
                (204, Vec::new())
            }
            _ => gone,
        }
    }
}

/// Out of an account whose mail goes through Microsoft Graph (#178), to one on IMAP: a copy gets
/// there whole and leaves the original; moved, several arrive whole, with their flags and dates,
/// and only then go to Deleted Items there; from Deleted Items, one goes for good. Refused by
/// the other account, it stays where it was.
#[tokio::test(flavor = "multi_thread")]
async fn mail_goes_out_of_a_microsoft_graph_account_whole_then_leaves_it() {
    let Some(s) = servers() else { return };
    let user = "john.doe@example.test";
    let mailbox = Arc::new(std::sync::Mutex::new(GraphMailbox::default()));
    let message = |id: &str, folder: &str, subject: &str, n: u32, date, read, flagged| GraphMessage {
        id: id.into(),
        folder: folder.into(),
        subject: subject.into(),
        raw: raw_message("Jane Doe <jane@example.test>", user, subject, n),
        date,
        read,
        flagged,
        markers: String::new(),
    };
    mailbox.lock().unwrap().messages = vec![
        message("m1", "inbox", "Keep me", 3, "2026-01-04T10:00:00Z", true, true),
        message("m2", "inbox", "Me too", 4, "2026-01-05T10:00:00Z", false, false),
        message("m3", "inbox", "Copy me", 5, "2026-01-06T10:00:00Z", true, false),
        message("m4", "deleteditems", "Old", 6, "2026-01-07T10:00:00Z", true, false),
        message("m5", "inbox", "Refused", 7, "2026-01-08T10:00:00Z", true, false),
    ];
    let at = mailbox.clone();
    mail_core::oauth::stand_in(Box::new(move |host, method, path, body| at.lock().unwrap().answer(host, method, path, body)));

    let dir = std::env::temp_dir().join(format!("mail-server-test-graph-out-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let secrets = Secrets::Memory(std::sync::Mutex::new([(user.to_string(), "refresh".to_string())].into()));
    let options = SyncOptions { body_workers: 1, download_bodies: false, refresh_interval: Duration::from_secs(600), ..Default::default() };
    let core = Arc::new(Core::with_strategy(&dir, secrets, Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)), options).expect("opening the store"));
    let account = core.store.insert_account(user, "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
    core.store.set_account_auth(account.id, AuthKind::Microsoft).unwrap();
    core.store.set_account_graph(account.id, true).unwrap();
    core.store.set_mail_graph(account.id, true).unwrap();
    core.start().unwrap();
    let a = App { core, account, dir };
    folders_listed(&a).await;
    until("the messages", 30, || a.messages(FolderRole::Inbox).len() == 4 && a.messages(FolderRole::Trash).len() == 1).await;

    let archive = new_user("graph-out");
    let mut there = other_client(&s, &archive).await;
    there.session.create("Old mail").await.expect("CREATE");
    let b = add_user(&a, &s, &archive).await;
    let target = |raw: &str| a.core.folders(b.id).unwrap().into_iter().find(|f| f.raw_name == raw).expect("the folder listed").id;
    let (inbox, trash) = (a.folder(FolderRole::Inbox).id, a.folder(FolderRole::Trash).id);
    let id = |role, subject: &str| a.messages(role).into_iter().find(|m| m.subject == subject).unwrap().id;
    let changes = || mailbox.lock().unwrap().changes.clone();

    // Copied: there, and nothing changed here.
    a.core.copy_to_account(&[id(FolderRole::Inbox, "Copy me")], inbox, target("INBOX")).await.expect("copying");
    let end = Instant::now() + Duration::from_secs(30);
    while on_server(&mut there, "INBOX", "Copy me").await.is_empty() {
        assert!(Instant::now() < end, "never got to the other account");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    // Two moved at once, and one from Deleted Items.
    a.core.move_to_account(&[id(FolderRole::Inbox, "Keep me"), id(FolderRole::Inbox, "Me too")], inbox, target("INBOX")).await.expect("moving");
    a.core.move_to_account(&[id(FolderRole::Trash, "Old")], trash, target("INBOX")).await.expect("moving");
    assert!(!a.subjects(FolderRole::Inbox).iter().any(|s| s == "Keep me" || s == "Me too"), "gone from here at once");
    until("all three out of there", 30, || changes().len() == 3).await;
    let mut done = changes();
    done.sort();
    assert_eq!(done, ["delete m4", "move m1 to deleteditems", "move m2 to deleteditems"]);
    for (subject, n, date, flags) in [("Keep me", 3, 1_767_520_800, &["Seen", "Flagged"][..]), ("Me too", 4, 1_767_607_200, &[]), ("Old", 6, 1_767_780_000, &["Seen"])] {
        let uids = on_server(&mut there, "INBOX", subject).await;
        assert_eq!(uids.len(), 1, "{subject}: added to the other account");
        let fetched: Vec<_> = there.session.uid_fetch(uids[0].to_string(), "(BODY.PEEK[] INTERNALDATE)").await.unwrap().try_collect().await.unwrap();
        let raw = raw_message("Jane Doe <jane@example.test>", user, subject, n);
        assert_eq!(fetched[0].body().map(|b| String::from_utf8_lossy(b).into_owned()), Some(raw), "whole");
        assert_eq!(fetched[0].internal_date().map(|d| d.timestamp()), Some(date), "{subject}: its own date");
        let have = flags_on_server(&mut there, "INBOX", uids[0]).await;
        for f in ["Seen", "Flagged"] {
            assert_eq!(have.iter().any(|h| h.contains(f)), flags.contains(&f), "{subject}: {have:?}");
        }
    }

    // Refused there (its folder was deleted meanwhile): put back, and nothing asked of Graph.
    let old_mail = target("Old mail");
    there.session.delete("Old mail").await.expect("DELETE");
    let mut events = a.core.subscribe();
    a.core.move_to_account(&[id(FolderRole::Inbox, "Refused")], inbox, old_mail).await.expect("moving");
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(CoreEvent::ActionFailed { message, .. }) = events.try_recv() {
            assert!(message.contains("undone"), "{message}");
            break;
        }
        assert!(Instant::now() < end, "never told");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    until("put back", 10, || a.subjects(FolderRole::Inbox) == ["Refused", "Copy me"]).await;
    assert_eq!(changes().len(), 3, "nothing more taken out: {:?}", changes());
}

/// A message to be sent later (#26) from a mailbox reached through Microsoft Graph: it waits in
/// Drafts there, marked as snoozed mail is, and of two computers one sends it, once, to everyone.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_later_through_microsoft_graph_goes_out_once() {
    // (`stand_in` answers for every account in the process.)
    if !in_own_process("a_message_sent_later_through_microsoft_graph_goes_out_once").await {
        return;
    }
    log();
    let user = "john.doe@example.com";
    let mailbox: Arc<std::sync::Mutex<GraphMailbox>> = Arc::default();
    let at = mailbox.clone();
    mail_core::oauth::stand_in(Box::new(move |host, method, path, body| at.lock().unwrap().answer(host, method, path, body)));
    let mut computers = Vec::new();
    for name in ["a", "b"] {
        let dir = std::env::temp_dir().join(format!("mail-server-test-graph-later-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let secrets = Secrets::Memory(std::sync::Mutex::new([(user.to_string(), "refresh".to_string())].into()));
        let options = SyncOptions {
            body_workers: 1,
            download_bodies: false,
            refresh_interval: Duration::from_secs(600),
            later_wait: Duration::ZERO,
            later_settle: Duration::from_millis(500),
            later_others: Duration::ZERO,
            ..Default::default()
        };
        let core = Arc::new(Core::with_strategy(&dir, secrets, Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)), options).expect("opening the store"));
        let account = core.store.insert_account(user, "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        core.store.set_account_auth(account.id, AuthKind::Microsoft).unwrap();
        core.store.set_account_graph(account.id, true).unwrap();
        core.store.set_mail_graph(account.id, true).unwrap();
        core.start().unwrap();
        let c = App { core, account, dir };
        folders_listed(&c).await;
        computers.push(c);
    }
    let [a, b] = &computers[..] else { unreachable!() };
    let minute = 60_000;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 / minute * minute;
    let tomorrow = now + 24 * 60 * minute;
    let req = SendRequest { send_at: Some(tomorrow), bcc: vec![Addr { name: None, addr: "boss@example.test".into() }], ..draft_request(a, "Lunch") };
    a.core.send_message(req).await.unwrap();
    synced("the other computer seeing it", b, || sends_at(b, "Lunch") == Some(tomorrow / 1000)).await;
    synced("the server's copy taking over", a, || sends_at(a, "Lunch") == Some(tomorrow / 1000) && a.messages(FolderRole::Drafts).iter().all(|m| !a.core.store.is_local_copy(m.id).unwrap())).await;
    assert!(mailbox.lock().unwrap().sent.is_empty());

    // Its time comes, with both open.
    mailbox.lock().unwrap().messages[0].markers = mail_core::tags::send_keyword(now / 1000 - 60);
    let end = Instant::now() + Duration::from_secs(40);
    while mailbox.lock().unwrap().sent.is_empty() {
        assert!(Instant::now() < end, "never sent: {:?}", mailbox.lock().unwrap().changes);
        tokio::join!(a.core.check_now(), b.core.check_now());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for c in [a, b] {
        synced("in Sent and out of Drafts", c, || c.messages(FolderRole::Drafts).is_empty() && c.messages(FolderRole::Sent).iter().filter(|m| !m.sending).count() == 1).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let m = mailbox.lock().unwrap();
    assert_eq!(m.sent.len(), 1, "once: {:?}", m.changes);
    assert!(m.sent[0].contains("Bcc: boss@example.test") && m.sent[0].contains("jane@example.test") && !m.sent[0].contains("later."), "to everyone: {}", m.sent[0]);
    assert_eq!(m.changes.len(), 3, "added, taken off, sent: {:?}", m.changes);
}

#[tokio::test(flavor = "multi_thread")]
async fn many_messages_deleted_at_once_all_reach_the_server() {
    let Some(s) = servers() else { return };
    let user = new_user("move-many");
    let mut other = other_client(&s, &user).await;
    for n in 1..=3 {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Many {n}"), n), None).await;
    }
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the messages", 30, || a.messages(FolderRole::Inbox).len() == 3).await;
    let ids: Vec<i64> = a.messages(FolderRole::Inbox).iter().map(|m| m.id).collect();
    a.core.apply_action(Action::Trash, &ids, a.folder(FolderRole::Inbox).id).unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let mut there = 0;
        for n in 1..=3 {
            there += usize::from(!on_server(&mut other, "Trash", &format!("Many {n}")).await.is_empty());
        }
        if there == 3 {
            break;
        }
        assert!(Instant::now() < end, "not every message reached the Trash on the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    until("the Trash synced", 30, || a.messages(FolderRole::Trash).len() == 3).await;
    assert!(a.messages(FolderRole::Inbox).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_of_many_the_server_made_but_refused_is_done_not_put_back() {
    let Some(mut s) = servers() else { return };
    let user = new_user("move-many-no");
    let mut other = other_client(&s, &user).await;
    for n in 1..=2 {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Gone {n}"), n), None).await;
    }
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.refuse_moves();
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the messages", 30, || a.messages(FolderRole::Inbox).len() == 2).await;
    let ids: Vec<i64> = a.messages(FolderRole::Inbox).iter().map(|m| m.id).collect();
    let mut events = a.core.subscribe();
    a.core.apply_action(Action::Trash, &ids, a.folder(FolderRole::Inbox).id).unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    while on_server(&mut other, "Trash", "Gone 1").await.is_empty() || on_server(&mut other, "Trash", "Gone 2").await.is_empty() {
        assert!(Instant::now() < end, "the move never reached the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        assert!(a.messages(FolderRole::Inbox).is_empty(), "put back in the Inbox");
        while let Ok(e) = events.try_recv() {
            assert!(!matches!(e, CoreEvent::ActionFailed { .. }), "said to have failed: {e:?}");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_made_after_the_connection_went_quiet_goes_on_a_new_one() {
    let Some(mut s) = servers() else { return };
    let user = new_user("quiet");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Star me", 1), None).await;
    let relay = Relay::start(s.imap.clone()).await;
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let inbox = a.folder(FolderRole::Inbox);
    let id = a.messages(FolderRole::Inbox)[0].id;
    // Quiet for longer than the app trusts a connection without asking, then dropped silently.
    tokio::time::sleep(Duration::from_secs(18)).await;
    relay.freeze();
    let asked = Instant::now();
    a.core.apply_action(Action::Flag, &[id], inbox.id).unwrap();
    let uid = on_server(&mut other, "INBOX", "Star me").await[0];
    let end = asked + Duration::from_secs(30);
    while !flags_on_server(&mut other, "INBOX", uid).await.iter().any(|f| f.contains("Flagged")) {
        // Waiting out the dead connection's stall (a minute) would take longer than this.
        assert!(Instant::now() < end, "the flag never reached the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    eprintln!("flag on the server after {:?}", asked.elapsed());
}

/// Whether this is test `name`'s own process. If not, runs it in one (and fails if it does): for
/// a test that wakes the computer, which every connection in the process takes as its own wake,
/// those of the tests running alongside too.
async fn in_own_process(name: &str) -> bool {
    if std::env::var_os("MAIL_TEST_OWN_PROCESS").is_some() {
        return true;
    }
    let mut test = std::process::Command::new(std::env::current_exe().unwrap());
    test.args(["--exact", name, "--nocapture"]).env("MAIL_TEST_OWN_PROCESS", "1");
    let out = tokio::task::spawn_blocking(move || test.output()).await.unwrap().unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(out.status.success() && said.contains("1 passed"), "in its own process:\n{said}");
    false
}

#[tokio::test(flavor = "multi_thread")]
async fn new_mail_being_handled_when_the_computer_sleeps_comes_on_a_new_connection() {
    let Some(mut s) = servers() else { return };
    if !in_own_process("new_mail_being_handled_when_the_computer_sleeps_comes_on_a_new_connection").await {
        return;
    }
    let user = new_user("slept");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Delete me", 1), None).await;
    let relay = Relay::start(s.imap.clone()).await;
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    // Past the first pass, watching the Inbox.
    tokio::time::sleep(Duration::from_secs(3)).await;
    // New mail is pushed, and waits to be handled until the delete's undo window is over…
    let id = a.messages(FolderRole::Inbox)[0].id;
    a.core.apply_action(Action::Trash, &[id], a.folder(FolderRole::Inbox).id).unwrap();
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Lunch?", 2), None).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    // …and meanwhile the computer sleeps: its connections are dead when it wakes.
    relay.freeze();
    imap::woke();
    let woke = Instant::now();
    // Waiting out the dead connection's stall (a minute) would take longer than this.
    until("the new mail", 25, || a.subjects(FolderRole::Inbox) == ["Lunch?"]).await;
    // And the watcher is on a connection that works: what comes next is pushed too.
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Dinner?", 3), None).await;
    until("the next mail by IDLE", 10, || a.subjects(FolderRole::Inbox).first().map(String::as_str) == Some("Dinner?")).await;
    eprintln!("both here {:?} after waking", woke.elapsed());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_opened_after_the_connection_went_quiet_comes_on_a_new_one() {
    let Some(mut s) = servers() else { return };
    let user = new_user("quiet-open");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Open me", 1), None).await;
    let relay = Relay::start(s.imap.clone()).await;
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app_with(&s, &user, false).await;
    folders_listed(&a).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let id = a.messages(FolderRole::Inbox)[0].id;
    tokio::time::sleep(Duration::from_secs(18)).await;
    relay.freeze();
    let asked = Instant::now();
    // Opened: not downloaded yet, so it's asked for.
    assert!(a.core.get_message(id).unwrap().is_none(), "not downloaded before it's opened");
    // Waiting out the dead connection's stall (30 s for an opened message) would take longer.
    until("the opened message", 25, || a.core.get_message(id).unwrap().is_some()).await;
    eprintln!("opened after {:?}", asked.elapsed());
}

#[tokio::test(flavor = "multi_thread")]
async fn emptying_trash_deletes_its_mail_on_the_server_and_only_that() {
    let Some(s) = servers() else { return };
    let user = new_user("empty");
    let mut other = other_client(&s, &user).await;
    for n in 1..=4 {
        append(&mut other, "Trash", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Old {n}"), n), None).await;
    }
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Keep me", 5), None).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("4 in Trash", 30, || a.messages(FolderRole::Trash).len() == 4).await;
    until("the Inbox's", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    // Only Trash and Spam.
    assert!(a.core.empty_folder(a.folder(FolderRole::Inbox).id).is_err());

    let done = a.core.empty_folder(a.folder(FolderRole::Trash).id).unwrap();
    assert_eq!(done.count, 4);
    assert!(done.action.undoable);
    assert!(a.messages(FolderRole::Trash).is_empty(), "gone here at once");
    // Arriving meanwhile: not among those it was asked to delete.
    append(&mut other, "Trash", &raw_message("Jane Doe <jane@example.test>", &user, "Just deleted", 6), None).await;

    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let mut left = 0;
        for n in 1..=4 {
            left += on_server(&mut other, "Trash", &format!("Old {n}")).await.len();
        }
        if left == 0 {
            break;
        }
        assert!(Instant::now() < end, "Trash was never emptied on the server ({left} left)");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert_eq!(on_server(&mut other, "Trash", "Just deleted").await.len(), 1, "what came after stays");
    assert_eq!(on_server(&mut other, "INBOX", "Keep me").await.len(), 1, "other folders untouched");
    until("the late one shows here", 20, || a.subjects(FolderRole::Trash) == ["Just deleted"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn acting_on_a_message_just_moved_reaches_the_server() {
    // Out of Trash into the Inbox, then (before the move has even been sent) deleted again or
    // starred there: the copy in the Inbox has no UID yet, so those find it by Message-ID.
    let Some(s) = servers() else { return };
    let user = new_user("chain");
    let mut other = other_client(&s, &user).await;
    for (n, subject) in [(1, "Bounce me"), (2, "Star me")] {
        append(&mut other, "Trash", &raw_message("Jane Doe <jane@example.test>", &user, subject, n), None).await;
    }
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("2 messages in Trash", 30, || a.messages(FolderRole::Trash).len() == 2).await;
    let (inbox, trash) = (a.folder(FolderRole::Inbox), a.folder(FolderRole::Trash));
    let ids: Vec<i64> = a.messages(FolderRole::Trash).iter().map(|m| m.id).collect();
    a.core.apply_action(Action::Move { target_folder_id: inbox.id }, &ids, trash.id).unwrap();
    let id = |subject: &str| a.messages(FolderRole::Inbox).into_iter().find(|m| m.subject == subject).unwrap().id;
    a.core.apply_action(Action::Trash, &[id("Bounce me")], inbox.id).unwrap();
    a.core.apply_action(Action::Flag, &[id("Star me")], inbox.id).unwrap();

    let end = Instant::now() + Duration::from_secs(30);
    loop {
        // The star is queued after the moves: done once it's there too.
        let star = on_server(&mut other, "INBOX", "Star me").await;
        let starred = match star.as_slice() {
            [uid] => flags_on_server(&mut other, "INBOX", *uid).await.iter().any(|f| f.contains("Flagged")),
            _ => false,
        };
        let done = starred
            && on_server(&mut other, "Trash", "Bounce me").await.len() == 1
            && on_server(&mut other, "INBOX", "Bounce me").await.is_empty();
        if done {
            break;
        }
        assert!(Instant::now() < end, "the moves and the star never settled on the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // One copy of each here too, where the server has it.
    until("settled here", 20, || {
        a.subjects(FolderRole::Trash) == ["Bounce me"] && a.subjects(FolderRole::Inbox) == ["Star me"]
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn snoozed_mail_stays_put_and_comes_back_unread() {
    let Some(s) = servers() else { return };
    let user = new_user("snooze");
    let mut other = other_client(&s, &user).await;
    other.session.create("Projects").await.expect("CREATE");
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Later", 1), Some("(\\Seen)")).await;
    append(&mut other, "Projects", &raw_message("Jane Doe <jane@example.test>", &user, "Now", 2), Some("(\\Seen)")).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the Inbox message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    until("keyword support known", 30, || {
        a.core.accounts().unwrap().iter().any(|x| x.id == a.account.id && x.keywords == Some(true))
    })
    .await;
    let inbox = a.folder(FolderRole::Inbox);
    let projects = a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.raw_name == "Projects").unwrap();
    until("the archived message", 30, || a.core.list_messages(projects.id, 0, 10).unwrap().total == 1).await;
    let later = a.messages(FolderRole::Inbox)[0].id;
    let archived = a.core.list_messages(projects.id, 0, 10).unwrap().messages[0].id;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    // An hour from now: stays where it is. A minute ago (archived): goes off at once.
    a.core.apply_action(Action::Snooze { until: now + 3600 }, &[later], inbox.id).unwrap();
    a.core.apply_action(Action::Snooze { until: now - 60 }, &[archived], projects.id).unwrap();
    assert_eq!(a.subjects(FolderRole::Inbox), ["Later"], "nothing moves");

    let end = Instant::now() + Duration::from_secs(90);
    loop {
        let stays = on_server(&mut other, "INBOX", "Later").await;
        let back = on_server(&mut other, "INBOX", "Now").await;
        if stays.len() == 1 && back.len() == 1 && on_server(&mut other, "Projects", "Now").await.is_empty() {
            let flags = flags_on_server(&mut other, "INBOX", stays[0]).await;
            assert!(flags.iter().any(|f| f.contains("$snooze-")), "the time is on the server: {flags:?}");
            let flags = flags_on_server(&mut other, "INBOX", back[0]).await;
            assert!(!flags.iter().any(|f| f.contains("Seen")), "back unread: {flags:?}");
            if flags.iter().any(|f| f.contains("$woke-")) {
                assert!(!flags.iter().any(|f| f.contains("$snooze-")), "gone off once: {flags:?}");
                break;
            }
        }
        assert!(Instant::now() < end, "snoozing never settled on the server");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    // Here: the one that went off on top (by when it did), the other still waiting.
    until("settled here", 30, || a.subjects(FolderRole::Inbox) == ["Now", "Later"]).await;
    let page = a.core.list_messages(inbox.id, 0, 10).unwrap();
    assert!(page.messages[1].snoozed_until.is_some_and(|t| t > now));
    assert_eq!(page.messages[0].snoozed_until, None);
}

/// A snooze that went off on one computer, its message read there, while another was off: that one
/// asks the server as it starts, rather than set it off again and make it unread for all.
#[tokio::test(flavor = "multi_thread")]
async fn a_snooze_that_went_off_on_another_computer_doesnt_again_on_one_started_later() {
    let Some(s) = servers() else { return };
    let user = new_user("snooze-two");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Call Jane", 1), Some("(\\Seen)")).await;
    let mut b = app_on(&s, &user, "b", false, Duration::from_secs(600)).await;
    folders_listed(&b).await;
    until("the message", 30, || b.messages(FolderRole::Inbox).len() == 1).await;
    let id = b.messages(FolderRole::Inbox)[0].id;
    // Closed, with the snooze still to come as far as it knows.
    let secrets = Secrets::Memory(std::sync::Mutex::new([(user.clone(), PASSWORD.to_string())].into()));
    let options = SyncOptions { body_workers: 1, download_bodies: false, refresh_interval: Duration::from_secs(600), ..Default::default() };
    let again = Core::with_strategy(&b.dir, secrets, Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)), options).expect("opening the store");
    drop(std::mem::replace(&mut b.core, Arc::new(again)));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    b.core.store.set_keywords_since(None, &[(id, mail_core::tags::snooze_keyword(now - 3600))]).unwrap();
    // It went off elsewhere, and was read there.
    let uid = on_server(&mut other, "INBOX", "Call Jane").await[0];
    let woke = mail_core::tags::woke_keyword(now - 3600);
    {
        other.session.select("INBOX").await.expect("SELECT");
        let _: Vec<_> = other.session.uid_store(uid.to_string(), format!("FLAGS (\\Seen {woke})")).await.expect("STORE").try_collect().await.expect("STORE");
    }
    let mut events = b.core.subscribe();
    b.core.start().unwrap();
    until("what the server has", 30, || b.core.store.message_keywords(id).unwrap().contains("$woke-")).await;
    // (Past the time to undo an action, which goes to the server after it.)
    tokio::time::sleep(Duration::from_secs(7)).await;
    while let Ok(e) = events.try_recv() {
        assert!(!matches!(e, mail_core::model::CoreEvent::SnoozeDue { .. }), "no second reminder");
    }
    let flags = flags_on_server(&mut other, "INBOX", uid).await;
    assert!(flags.iter().any(|f| f.contains("Seen")), "still read: {flags:?}");
}

/// Mailpit's messages, by subject (its HTTP API, without an HTTP client crate).
/// A connection is compressed where the server offers it, and everything still works over it: a
/// large message sent and read back whole, a folder watched (IDLE) and stopped.
#[tokio::test]
async fn a_compressed_connection_carries_mail_whole() {
    let Some(s) = servers() else { return };
    let user = new_user("compress");
    let mut c = other_client(&s, &user).await;
    assert!(c.caps.compress, "Dovecot offers COMPRESS=DEFLATE");
    assert!(format!("{:?}", c.session).contains("Deflate"), "the connection is compressed");
    // Text that compresses well, then some that doesn't, past every buffer on the way.
    let mut n = 1u64;
    let noise: String = (0..30_000)
        .map(|_| {
            n = n.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            format!("{n:016x}\r\n")
        })
        .collect();
    let body = format!("{}{noise}", "The same line again and again.\r\n".repeat(20_000));
    let raw = format!("From: Jane Doe <jane@example.test>\r\nTo: {user}\r\nSubject: Large\r\nDate: 9 Nov 2026 10:00:00 +0000\r\nMessage-ID: <large@example.test>\r\n\r\n{body}");
    append(&mut c, "INBOX", &raw, None).await;
    c.session.select("INBOX").await.expect("SELECT");
    let got: Vec<_> = c.session.fetch("1", "BODY.PEEK[]").await.expect("FETCH").try_collect().await.expect("the message");
    assert!(got[0].body().expect("a body") == raw.as_bytes(), "as it was sent");
    let mut idle = c.session.idle();
    idle.init().await.expect("IDLE");
    let mut session = idle.done().await.expect("DONE");
    session.noop().await.expect("NOOP after IDLE");
}

#[tokio::test]
async fn an_account_exports_to_mbox_files_whole() {
    let Some(s) = servers() else { return };
    let user = new_user("export");
    let mut other = other_client(&s, &user).await;
    other.session.create("Projects").await.expect("CREATE");
    // One with a line that would read as a message boundary, one with an attachment (stored
    // here without it: the export fetches it whole).
    let tricky = raw_message("Jane Doe <jane@example.test>", &user, "Boundary", 1).replace("\r\n\r\n", "\r\n\r\nFrom the top, then.\r\n");
    append(&mut other, "INBOX", &tricky, Some("(\\Seen)")).await;
    let with_file = format!(
        "From: Jane Doe <jane@example.test>\r\nTo: {user}\r\nSubject: Report\r\nMessage-ID: <report@example.test>\r\n\
         Date: 9 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n\
         --b1\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n\
         --b1\r\nContent-Type: application/pdf; name=report.pdf\r\nContent-Disposition: attachment; filename=report.pdf\r\n\
         Content-Transfer-Encoding: base64\r\n\r\nQVRUQUNITUVOVC1CWVRFUw==\r\n--b1--\r\n"
    );
    append(&mut other, "Projects", &with_file, Some("(\\Seen)")).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the Inbox message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let projects = a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.raw_name == "Projects").unwrap();
    until("the Projects message", 30, || a.core.list_messages(projects.id, 0, 10).unwrap().total == 1).await;
    let plan = a.core.export_plan(a.account.id).unwrap();
    assert_eq!(plan.messages, 2);

    let dir = std::env::temp_dir().join(format!("mail-export-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    a.core.export_account(a.account.id, &dir).await.expect("export");
    let out = std::fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
    let name = out.file_name().unwrap().to_string_lossy().to_string();
    assert!(name.contains(" mail ") && !name.contains("incomplete"), "named when done: {name}");
    let inbox = std::fs::read_to_string(out.join("Inbox.mbox")).unwrap();
    assert!(inbox.starts_with("From - "), "{inbox}");
    assert!(inbox.contains("\n>From the top, then.\n"), "a From line is quoted: {inbox}");
    let projects = std::fs::read_to_string(out.join("Projects.mbox")).unwrap();
    assert!(projects.contains("QVRUQUNITUVOVC1CWVRFUw=="), "the attachment is in, fetched whole: {projects}");
    let readme = std::fs::read_to_string(out.join("README.txt")).unwrap();
    assert!(readme.contains("Inbox: 1 message") && readme.contains("Projects: 1 message"), "{readme}");
    assert!(a.core.export_status().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

async fn mailpit_subjects(base: &str) -> Vec<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let hostport = base.trim_start_matches("http://");
    let mut tcp = tokio::net::TcpStream::connect(hostport).await.expect("Mailpit");
    tcp.write_all(format!("GET /api/v1/messages HTTP/1.0\r\nHost: {hostport}\r\n\r\n").as_bytes()).await.unwrap();
    let mut body = String::new();
    tcp.read_to_string(&mut body).await.unwrap();
    let json = body.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    let v: serde_json::Value = serde_json::from_str(json).expect("Mailpit JSON");
    v["messages"].as_array().into_iter().flatten().filter_map(|m| m["Subject"].as_str().map(str::to_string)).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn sent_mail_goes_out_and_into_sent_once() {
    let Some(s) = servers() else { return };
    let user = new_user("send");
    let mut other = other_client(&s, &user).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    a.core.set_smtp_server(a.account.id, Some((&s.smtp.0, s.smtp.1))).unwrap();
    let subject = format!("Greetings {}", user.split('@').next().unwrap());

    a.core
        .send_message(SendRequest {
            send_at: None,
            account_id: a.account.id,
            to: vec![Addr { name: Some("Jane Doe".into()), addr: "jane@example.test".into() }],
            cc: vec![],
            bcc: vec![],
            subject: subject.clone(),
            html: "<p>Hello Jane</p>".into(),
            attachments: vec![],
            replying_to: None,
            reaction: None,
            edit: false,
            forwarding: None,
            forward_attachments: vec![],
            forward_messages: vec![],
            draft: None,
            draft_id: None,
            from_identity: None,
            listed: true,
            replaces: None,
            delay_secs: None,
        })
        .await
        .expect("queueing");
    // In Sent here at once, marked as sending.
    let sent = a.messages(FolderRole::Sent);
    assert!(sent.iter().any(|m| m.subject == subject && m.sending), "local copy, sending: {sent:?}");

    // Out through SMTP after the undo window (10 s)…
    let end = Instant::now() + Duration::from_secs(40);
    while !mailpit_subjects(&s.mailpit).await.contains(&subject) {
        assert!(Instant::now() < end, "never reached the SMTP server");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    // …filed in Sent on the server (Dovecot doesn't do that itself)…
    let end = Instant::now() + Duration::from_secs(20);
    while on_server(&mut other, "Sent", &subject).await.is_empty() {
        assert!(Instant::now() < end, "no copy in Sent on the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // …and here that server copy is the one message in Sent: no duplicate, no longer sending.
    until("the server's copy takes over", 20, || {
        let sent: Vec<_> = a.messages(FolderRole::Sent).into_iter().filter(|m| m.subject == subject).collect();
        sent.len() == 1 && !sent[0].sending
    })
    .await;
    assert_eq!(on_server(&mut other, "Sent", &subject).await.len(), 1);
}

/// Waits until `folder` on the server has `n` messages with this subject.
async fn count(what: &str, c: &mut Connection, folder: &str, subject: &str, n: usize) {
    let end = Instant::now() + Duration::from_secs(50);
    loop {
        let got = on_server(c, folder, subject).await.len();
        if got == n {
            return;
        }
        assert!(Instant::now() < end, "{what}: {got} in {folder}, not {n}");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// The app with its drafts being uploaded, quickly.
async fn app_with_drafts(s: &Servers, user: &str) -> App {
    let a = app(s, user).await;
    folders_listed(&a).await;
    let core = a.core.clone();
    tokio::spawn(async move { core.upload_drafts().await });
    a
}

/// A draft with an attachment, as the composer saves it.
fn draft_request(a: &App, subject: &str) -> SendRequest {
    let file = a.dir.join("notes.txt");
    std::fs::write(&file, "the attached notes").unwrap();
    serde_json::from_value(serde_json::json!({
        "accountId": a.account.id, "to": [{ "name": null, "addr": "jane@example.test" }], "subject": subject, "html": format!("<p>{subject}</p>"),
        "attachments": [file.to_str().unwrap()], "replyingTo": null, "forwarding": null, "draft": { "subject": subject }, "listed": true,
    }))
    .unwrap()
}

/// The one draft here.
fn only_draft(a: &App) -> MessageSummary {
    let rows = a.messages(FolderRole::Drafts);
    assert_eq!(rows.len(), 1, "one draft here: {rows:?}");
    rows.into_iter().next().unwrap()
}

/// The app on one of several computers of the user, its folders listed, sending through Mailpit.
async fn computer(s: &Servers, user: &str, name: &str) -> App {
    let a = app_on(s, user, name, true, Duration::from_secs(600)).await;
    folders_listed(&a).await;
    a.core.set_smtp_server(a.account.id, Some((&s.smtp.0, s.smtp.1))).unwrap();
    a
}

/// How many messages with this subject went out.
async fn went_out(s: &Servers, subject: &str) -> usize {
    mailpit_subjects(&s.mailpit).await.iter().filter(|x| *x == subject).count()
}

/// The time of the message `subject` in Drafts here: None, it isn't to be sent later.
fn sends_at(a: &App, subject: &str) -> Option<i64> {
    a.messages(FolderRole::Drafts).into_iter().find(|m| m.subject == subject).and_then(|m| m.send_at)
}

/// Waits for `ok`, having the app look at the server (its periodic look is far off here).
async fn synced(what: &str, a: &App, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(40);
    while !ok() {
        assert!(Instant::now() < end, "timed out waiting for: {what}; Drafts: {:?}", a.messages(FolderRole::Drafts));
        a.core.check_now().await;
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// A message to be sent later (#26) waits in the server's Drafts, where every computer sees it and
/// can change it. When its time comes with two of them open, one sends it, once.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_later_goes_out_once_with_two_computers_open() {
    let Some(s) = servers() else { return };
    let user = new_user("later");
    let mut other = other_client(&s, &user).await;
    let (a, b) = (computer(&s, &user, "-a").await, computer(&s, &user, "-b").await);
    let subject = format!("Lunch {}", user.split('@').next().unwrap());
    let minute = 60_000;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 / minute * minute;
    let (tomorrow, sunday) = (now + 24 * 60 * minute, now + 72 * 60 * minute);
    let req = SendRequest { send_at: Some(tomorrow), bcc: vec![Addr { name: None, addr: "boss@example.test".into() }], ..draft_request(&a, &subject) };
    a.core.send_message(req).await.unwrap();
    assert_eq!(sends_at(&a, &subject), Some(tomorrow / 1000), "at once");

    // On the server, with its time and everyone it goes to; and so on the other computer.
    count("on the server", &mut other, "Drafts", &subject, 1).await;
    let uid = on_server(&mut other, "Drafts", &subject).await[0];
    let flags = flags_on_server(&mut other, "Drafts", uid).await.join(" ");
    assert!(flags.contains("$send-") && flags.contains("Draft") && flags.contains("Seen"), "{flags}");
    let raw = String::from_utf8(other.fetch_bodies(&[uid]).await.unwrap().remove(0).1).unwrap();
    assert!(raw.contains("Bcc: boss@example.test") && raw.contains("notes.txt"));
    synced("the other computer seeing it", &b, || sends_at(&b, &subject) == Some(tomorrow / 1000)).await;
    synced("the server's copy taking over", &a, || sends_at(&a, &subject) == Some(tomorrow / 1000) && a.messages(FolderRole::Drafts).len() == 1).await;
    assert_eq!(a.folder(FolderRole::Drafts).scheduled, 1);

    // Another time, from the other computer: here too.
    let on_b = b.messages(FolderRole::Drafts)[0].id;
    b.core.reschedule_send(on_b, Some(sunday)).await.unwrap();
    assert_eq!(sends_at(&b, &subject), Some(sunday / 1000));
    let marks = flags_on_server(&mut other, "Drafts", uid).await.into_iter().filter(|f| f.contains("$send")).count();
    assert_eq!(marks, 1, "the old time and the claim are gone");
    synced("the new time", &a, || sends_at(&a, &subject) == Some(sunday / 1000)).await;
    assert_eq!(went_out(&s, &subject).await, 0);

    // Its time comes, with both open: both go for it.
    for change in [format!("+FLAGS ({})", mail_core::tags::send_keyword(now / 1000 - 60)), format!("-FLAGS ({})", mail_core::tags::send_keyword(sunday / 1000))] {
        other.session.uid_store(uid.to_string(), change).await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    }
    let end = Instant::now() + Duration::from_secs(50);
    while went_out(&s, &subject).await == 0 {
        assert!(Instant::now() < end, "never sent; Drafts there: {:?}", flags_on_server(&mut other, "Drafts", uid).await);
        tokio::join!(a.core.check_now(), b.core.check_now());
    }
    count("off the server's Drafts", &mut other, "Drafts", &subject, 0).await;
    count("in Sent on the server", &mut other, "Sent", &subject, 1).await;
    let raw = {
        let uid = on_server(&mut other, "Sent", &subject).await[0];
        String::from_utf8(other.fetch_bodies(&[uid]).await.unwrap().remove(0).1).unwrap()
    };
    assert!(!raw.contains("boss@example.test") && !raw.contains("later.") && raw.contains("notes.txt"), "as anyone gets it: {raw}");
    for c in [&a, &b] {
        synced("in Sent and out of Drafts", c, || {
            c.messages(FolderRole::Drafts).is_empty() && c.messages(FolderRole::Sent).iter().filter(|m| m.subject == subject && !m.sending).count() == 1
        })
        .await;
    }
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(went_out(&s, &subject).await, 1, "once");
}

/// What's done to it on one computer holds on the other: edited, it's a plain draft that nobody
/// sends; sent now or deleted, it's gone from both.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_later_is_edited_sent_now_or_deleted_from_any_computer() {
    let Some(s) = servers() else { return };
    let user = new_user("laterany");
    let mut other = other_client(&s, &user).await;
    let (a, b) = (computer(&s, &user, "-a").await, computer(&s, &user, "-b").await);
    let of = user.split('@').next().unwrap().to_string();
    let [edited, now, deleted] = ["Edited", "Now", "Deleted"].map(|w| format!("{w} {of}"));
    let tomorrow = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 / 60_000 + 24 * 60) * 60_000;
    for subject in [&edited, &now, &deleted] {
        a.core.send_message(SendRequest { send_at: Some(tomorrow), ..draft_request(&a, subject) }).await.unwrap();
        count("on the server", &mut other, "Drafts", subject, 1).await;
    }
    synced("all three", &b, || b.messages(FolderRole::Drafts).iter().filter(|m| m.send_at.is_some()).count() == 3).await;
    synced("the server's copies here", &a, || !a.messages(FolderRole::Drafts).iter().any(|m| a.core.store.is_local_copy(m.id).unwrap())).await;
    let id = |c: &App, subject: &str| c.messages(FolderRole::Drafts).into_iter().find(|m| m.subject == subject).unwrap().id;

    // Edited on the other one: it has no more than the message; here, what the composer had.
    let back = b.core.edit_scheduled(id(&b, &edited)).await.unwrap();
    assert!(back.in_drafts && back.draft.is_none());
    assert_eq!(sends_at(&b, &edited), None);
    synced("not to be sent any more", &a, || a.messages(FolderRole::Drafts).iter().any(|m| m.subject == edited && m.send_at.is_none())).await;
    assert!(a.core.edit_scheduled(id(&a, &edited)).await.is_err());
    // One the other has just taken back, before it's known here.
    b.core.edit_scheduled(id(&b, &deleted)).await.unwrap();
    let e = a.core.reschedule_send(id(&a, &deleted), None).await.unwrap_err().to_string();
    assert!(e.contains("isn't waiting any more"), "{e}");

    // Sent now, from the computer it wasn't written on.
    assert!(b.core.reschedule_send(id(&b, &now), None).await.unwrap().is_some());
    let end = Instant::now() + Duration::from_secs(20);
    while went_out(&s, &now).await == 0 {
        assert!(Instant::now() < end, "never sent");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    count("off the server's Drafts", &mut other, "Drafts", &now, 0).await;
    assert!(a.core.reschedule_send(id(&a, &now), None).await.is_err(), "not from here too");
    synced("gone here", &a, || !a.subjects(FolderRole::Drafts).contains(&now)).await;

    // Deleted: in Trash, without its time.
    let gone = format!("Deleted later {of}");
    a.core.send_message(SendRequest { send_at: Some(tomorrow), ..draft_request(&a, &gone) }).await.unwrap();
    synced("on both", &b, || sends_at(&b, &gone).is_some()).await;
    let drafts = b.folder(FolderRole::Drafts).id;
    b.core.apply_action(Action::Trash, &[id(&b, &gone)], drafts).unwrap();
    count("in Trash", &mut other, "Trash", &gone, 1).await;
    let uid = on_server(&mut other, "Trash", &gone).await[0];
    assert!(!flags_on_server(&mut other, "Trash", uid).await.join(" ").contains("$send"));
    // Deleted right after it was scheduled, on its way to the server or not.
    let quick = format!("Deleted at once {of}");
    a.core.send_message(SendRequest { send_at: Some(tomorrow), ..draft_request(&a, &quick) }).await.unwrap();
    a.core.apply_action(Action::Trash, &[id(&a, &quick)], a.folder(FolderRole::Drafts).id).unwrap();
    assert!(!a.subjects(FolderRole::Drafts).contains(&quick));
    tokio::time::sleep(Duration::from_secs(4)).await;
    count("off the server too", &mut other, "Drafts", &quick, 0).await;
    let out = mailpit_subjects(&s.mailpit).await;
    assert_eq!(out.iter().filter(|x| x.contains(&of)).collect::<Vec<_>>(), [&now], "only the one sent now went out");
}

/// A draft written here is saved in the server's Drafts (#24) with its attachments, one copy
/// however often it changes, and stays one draft here that still opens as it was written.
/// Deleted from the list it goes to Trash, Undo and all; thrown away or sent, it leaves the server.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_written_here_is_on_the_server_once_and_leaves_with_it() {
    let Some(s) = servers() else { return };
    let user = new_user("updraft");
    let mut other = other_client(&s, &user).await;
    let a = app_with_drafts(&s, &user).await;
    let req = |subject: &str| draft_request(&a, subject);
    let row = || only_draft(&a);
    let on_both = |draft: i64| a.core.store.draft_is_on_server(draft).unwrap();

    let id = a.core.save_draft(None, req("Plans")).unwrap();
    let shown = row();
    count("uploaded", &mut other, "Drafts", "Plans", 1).await;
    until("the server's copy taking over", 20, || on_both(id)).await;
    let now = row();
    assert_eq!((now.id, now.draft_id), (shown.id, Some(id)), "the same row, still this draft");
    let uid = on_server(&mut other, "Drafts", "Plans").await[0];
    assert!(flags_on_server(&mut other, "Drafts", uid).await.iter().any(|f| f.contains("Draft")));
    let raw = other.fetch_bodies(&[uid]).await.unwrap().remove(0).1;
    assert!(String::from_utf8_lossy(&raw).contains("notes.txt"), "with its attachment");

    // Saved without a change: nothing to upload. Changed: replaced, on the server and not here.
    a.core.save_draft(Some(id), req("Plans")).unwrap();
    assert!(on_both(id));
    a.core.save_draft(Some(id), req("Better plans")).unwrap();
    assert!(!on_both(id), "not as it is here");
    assert_eq!((row().id, row().subject), (shown.id, "Better plans".into()));
    count("the new version", &mut other, "Drafts", "Better plans", 1).await;
    count("instead of the old", &mut other, "Drafts", "Plans", 0).await;
    count("not in Trash", &mut other, "Trash", "Plans", 0).await;
    until("the new copy taking over", 20, || on_both(id)).await;
    assert_eq!(row().id, shown.id);

    // Deleted from the list: to Trash on the server, and Undo brings it back as the draft it was.
    let drafts = a.folder(FolderRole::Drafts).id;
    let gone = a.core.apply_action(Action::Trash, &[shown.id], drafts).unwrap();
    assert!(gone.undoable && a.messages(FolderRole::Drafts).is_empty());
    a.core.undo_action(gone.op_id.unwrap()).unwrap();
    assert_eq!(row().draft_id, Some(id));
    a.core.apply_action(Action::Trash, &[shown.id], drafts).unwrap();
    count("deleted", &mut other, "Trash", "Better plans", 1).await;
    count("out of Drafts", &mut other, "Drafts", "Better plans", 0).await;

    // Another, thrown away in its window: gone from the server for good.
    let id = a.core.save_draft(None, req("Second thoughts")).unwrap();
    count("the second", &mut other, "Drafts", "Second thoughts", 1).await;
    a.core.discard_draft(id).unwrap();
    assert!(a.messages(FolderRole::Drafts).is_empty());
    count("thrown away", &mut other, "Drafts", "Second thoughts", 0).await;
    count("not in Trash", &mut other, "Trash", "Second thoughts", 0).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(a.messages(FolderRole::Drafts).is_empty(), "and it doesn't come back");
}

/// Deleted on the phone, a draft goes here too; but one changed here meanwhile stays, with what
/// was written, and is uploaded again.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_deleted_elsewhere_goes_here_unless_it_was_changed_here() {
    let Some(s) = servers() else { return };
    let user = new_user("gonedraft");
    let mut other = other_client(&s, &user).await;
    let a = app_with_drafts(&s, &user).await;
    let req = |subject: &str| draft_request(&a, subject);
    let row = || only_draft(&a);
    let on_both = |draft: i64| a.core.store.draft_is_on_server(draft).unwrap();
    let id = a.core.save_draft(None, req("Third")).unwrap();
    until("the third on the server", 50, || on_both(id)).await;
    a.core.save_draft(Some(id), req("Third, changed")).unwrap();
    let uid = on_server(&mut other, "Drafts", "Third").await[0];
    other.run_op(&mail_core::actions::ServerOp::Expunge { folder: "Drafts".into(), at: uid.into() }).await.unwrap();
    a.core.check_now().await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(row().subject, "Third, changed", "what was written isn't lost");
    count("uploaded again", &mut other, "Drafts", "Third, changed", 1).await;
    until("its copy taking over", 20, || on_both(id)).await;
    let uid = on_server(&mut other, "Drafts", "Third, changed").await[0];
    other.run_op(&mail_core::actions::ServerOp::Expunge { folder: "Drafts".into(), at: uid.into() }).await.unwrap();
    let end = Instant::now() + Duration::from_secs(30);
    while !a.messages(FolderRole::Drafts).is_empty() {
        assert!(Instant::now() < end, "deleted elsewhere, still here");
        a.core.check_now().await;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// A draft written in another app, opened here and changed: the server's copy goes to Trash,
/// so Drafts has only the one written here. Discarded after all, it comes back.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_draft_opened_here_and_changed_goes_to_trash() {
    let Some(s) = servers() else { return };
    let user = new_user("draft");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "Drafts", &raw_message(&user, "Jane Doe <jane@example.test>", "Written on the phone", 1), Some("(\\Draft)")).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the draft here", 30, || a.subjects(FolderRole::Drafts).iter().any(|s| s == "Written on the phone")).await;
    let old = a.messages(FolderRole::Drafts).into_iter().find(|m| m.subject == "Written on the phone").unwrap().id;
    let req = |listed: bool| SendRequest {
        send_at: None,
        account_id: a.account.id,
        to: vec![Addr { name: Some("Jane Doe".into()), addr: "jane@example.test".into() }],
        cc: vec![],
        bcc: vec![],
        subject: "Written on the phone".into(),
        html: "<p>Hello Jane, more</p>".into(),
        attachments: vec![],
        replying_to: None,
        reaction: None,
        edit: false,
        forwarding: None,
        forward_attachments: vec![],
        forward_messages: vec![],
        draft: Some(serde_json::json!({ "subject": "Written on the phone", "replaces": old })),
        draft_id: None,
        from_identity: None,
        listed,
        replaces: Some(old),
        delay_secs: None,
    };
    // Opened (saved unlisted): the server's draft stays.
    let id = a.core.save_draft(None, req(false)).unwrap();
    assert_eq!(on_server(&mut other, "Drafts", "Written on the phone").await.len(), 1);
    // Changed: saved listed, and the old one goes.
    a.core.save_draft(Some(id), req(true)).unwrap();
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        let drafts = on_server(&mut other, "Drafts", "Written on the phone").await.len();
        let trash = on_server(&mut other, "Trash", "Written on the phone").await.len();
        if drafts == 0 && trash == 1 {
            break;
        }
        assert!(Instant::now() < end, "the server's draft never went to Trash (Drafts {drafts}, Trash {trash})");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // Discarded after all: it comes back to Drafts, and the draft here goes.
    a.core.discard_draft(id).unwrap();
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        let drafts = on_server(&mut other, "Drafts", "Written on the phone").await.len();
        let trash = on_server(&mut other, "Trash", "Written on the phone").await.len();
        if drafts == 1 && trash == 0 {
            break;
        }
        assert!(Instant::now() < end, "the server's draft never came back (Drafts {drafts}, Trash {trash})");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    until("one draft here, the server's", 20, || a.subjects(FolderRole::Drafts) == ["Written on the phone"]).await;
}

/// A draft written in another app, opened here and changed, then deleted from Drafts: the
/// server's copy stays in Trash (unlike Discard in the composer, which puts it back).
#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_draft_that_replaced_a_server_draft_leaves_that_in_trash() {
    let Some(s) = servers() else { return };
    let user = new_user("deldraft");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "Drafts", &raw_message(&user, "Jane Doe <jane@example.test>", "Written on the phone", 1), Some("(\\Draft)")).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the draft here", 30, || a.subjects(FolderRole::Drafts).iter().any(|s| s == "Written on the phone")).await;
    let old = a.messages(FolderRole::Drafts).into_iter().find(|m| m.subject == "Written on the phone").unwrap().id;
    let req = SendRequest {
        send_at: None,
        account_id: a.account.id,
        to: vec![Addr { name: Some("Jane Doe".into()), addr: "jane@example.test".into() }],
        cc: vec![],
        bcc: vec![],
        subject: "Written on the phone".into(),
        html: "<p>Hello Jane, more</p>".into(),
        attachments: vec![],
        replying_to: None,
        reaction: None,
        edit: false,
        forwarding: None,
        forward_attachments: vec![],
        forward_messages: vec![],
        draft: Some(serde_json::json!({ "subject": "Written on the phone", "replaces": old })),
        draft_id: None,
        from_identity: None,
        listed: true,
        replaces: Some(old),
        delay_secs: None,
    };
    let id = a.core.save_draft(None, req).unwrap();
    let in_trash = || async {
        let end = Instant::now() + Duration::from_secs(30);
        let mut other = other_client(&s, &user).await;
        loop {
            let drafts = on_server(&mut other, "Drafts", "Written on the phone").await.len();
            let trash = on_server(&mut other, "Trash", "Written on the phone").await.len();
            if drafts == 0 && trash == 1 {
                break;
            }
            assert!(Instant::now() < end, "the server's draft isn't (only) in Trash (Drafts {drafts}, Trash {trash})");
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    in_trash().await;
    // Deleted from the Drafts list: the draft here goes, the server's stays in Trash.
    let drafts = a.folder(FolderRole::Drafts).id;
    let copy = a.messages(FolderRole::Drafts).into_iter().find(|m| m.draft_id == Some(id)).unwrap().id;
    a.core.apply_action(Action::Trash, &[copy], drafts).unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    in_trash().await;
    assert!(a.subjects(FolderRole::Drafts).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_are_made_deleted_into_trash_and_for_good_from_there() {
    let Some(s) = servers() else { return };
    let user = new_user("folders");
    let mut other = other_client(&s, &user).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let listed = |path: &[&str]| a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.path == path);
    let by_id = |id: i64| a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.id == id);
    let names_of = |names: &[async_imap::types::Name]| names.iter().map(|n| imap::decode_mutf7(n.name())).collect::<Vec<_>>();

    // At the top, then one under it, its name with characters IMAP encodes.
    let work = a.core.create_folder(a.account.id, None, "Work & Play").await.expect("a top folder");
    assert_eq!(listed(&["Work & Play"]).map(|f| f.id), Some(work));
    let sub = a.core.create_folder(a.account.id, Some(work), "Entwürfe").await.expect("a subfolder");
    assert_eq!(listed(&["Work & Play", "Entwürfe"]).map(|f| f.id), Some(sub));
    let names: Vec<_> = other.session.list(Some(""), Some("*")).await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    let sep = names[0].delimiter().unwrap_or("/").to_string();
    assert!(names_of(&names).contains(&format!("Work & Play{sep}Entwürfe")));
    // Not twice, nor with the separator in its name.
    assert!(a.core.create_folder(a.account.id, None, "work & play").await.is_err());
    assert!(a.core.create_folder(a.account.id, None, "a/b").await.is_err());
    // Inbox and the like stay.
    assert!(a.core.delete_folder(a.folder(FolderRole::Inbox).id, 0).await.is_err());

    // Mail in the subfolder (put there by another client). Deleted: into Trash, its subfolder
    // and mail along, the same folders (ids) as before; nothing asked, nothing lost.
    let raw_sub = by_id(sub).unwrap().raw_name;
    append(&mut other, &raw_sub, &raw_message("Jane Doe <jane@example.test>", &user, "Keep me", 1), None).await;
    let r = a.core.delete_folder(work, 0).await.expect("into Trash");
    assert_eq!(r, mail_core::FolderDeleted { deleted: true, messages: 0, trashed: true, kept: true });
    assert_eq!(by_id(work).unwrap().path, vec!["Trash", "Work & Play"]);
    assert_eq!(by_id(sub).unwrap().path, vec!["Trash", "Work & Play", "Entwürfe"]);
    let names: Vec<_> = other.session.list(Some(""), Some("*")).await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    assert!(names_of(&names).contains(&format!("Trash{sep}Work & Play{sep}Entwürfe")), "{:?}", names_of(&names));
    assert!(!names_of(&names).contains(&"Work & Play".to_string()));
    let raw_sub = by_id(sub).unwrap().raw_name;
    assert_eq!(other.status(&raw_sub).await.unwrap().0, 1, "its mail with it");
    // Undo: back where it was, still the same folders.
    a.core.move_folder(work, None, "Work & Play").await.expect("back");
    assert_eq!(by_id(work).unwrap().path, vec!["Work & Play"]);
    assert_eq!(by_id(sub).unwrap().path, vec!["Work & Play", "Entwürfe"]);

    // A second "Work & Play" in Trash is "Work & Play 2".
    a.core.delete_folder(work, 0).await.unwrap();
    let again = a.core.create_folder(a.account.id, None, "Work & Play").await.unwrap();
    a.core.delete_folder(again, 0).await.unwrap();
    assert_eq!(by_id(again).unwrap().path, vec!["Trash", "Work & Play 2"]);

    // From Trash, deleted for good: the server's count stops it until warned about.
    let r = a.core.delete_folder(work, 0).await.expect("asked");
    assert_eq!(r, mail_core::FolderDeleted { deleted: false, messages: 1, trashed: false, kept: false });
    assert!(by_id(work).is_some() && by_id(sub).is_some());
    let r = a.core.delete_folder(work, 1).await.expect("deleted");
    assert!(r.deleted && !r.trashed);
    assert!(by_id(work).is_none() && by_id(sub).is_none());
    let names: Vec<_> = other.session.list(Some(""), Some("*")).await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    assert!(!names_of(&names).iter().any(|n| n == &format!("Trash{sep}Work & Play") || n.starts_with(&format!("Trash{sep}Work & Play{sep}"))), "gone on the server");
}

#[tokio::test(flavor = "multi_thread")]
async fn mail_moved_out_of_a_folder_goes_before_the_folder_changes() {
    let Some(s) = servers() else { return };
    let user = new_user("flushfirst");
    let mut other = other_client(&s, &user).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let x = a.core.create_folder(a.account.id, None, "Projects").await.unwrap();
    let raw_x = a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.id == x).unwrap().raw_name;
    for n in 1..=3 {
        append(&mut other, &raw_x, &raw_message("Jane Doe <jane@example.test>", &user, &format!("Plan {n}"), n), None).await;
    }
    a.core.open_folder(x).unwrap();
    until("3 in Projects", 30, || a.core.list_messages(x, 0, 10).map(|p| p.total == 3).unwrap_or(false)).await;
    // Moved to the Inbox (still in its undo window), then the folder deleted at once: the move
    // goes first, so the mail is in the Inbox on the server, not in Trash with the folder.
    let ids: Vec<i64> = a.core.list_messages(x, 0, 10).unwrap().messages.iter().map(|m| m.id).collect();
    let inbox = a.folder(FolderRole::Inbox);
    let moved = a.core.apply_action(Action::Move { target_folder_id: inbox.id }, &ids, x).unwrap();
    assert!(moved.undoable);
    let r = a.core.delete_folder(x, 0).await.expect("deleted");
    assert!(r.trashed);
    for n in 1..=3 {
        assert_eq!(on_server(&mut other, "INBOX", &format!("Plan {n}")).await.len(), 1, "Plan {n} in the Inbox");
    }
    let trashed = a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.id == x).unwrap().raw_name;
    assert_eq!(other.status(&trashed).await.unwrap().0, 0, "the folder went to Trash empty");
    // Sent: too late to undo the move.
    assert!(a.core.undo_action(moved.op_id.unwrap()).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renamed_folder_keeps_its_mail_and_takes_its_subfolders_along() {
    let Some(s) = servers() else { return };
    let user = new_user("rename");
    let mut other = other_client(&s, &user).await;
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let by_id = |id: i64| a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.id == id);

    let projects = a.core.create_folder(a.account.id, None, "Projects").await.unwrap();
    let year = a.core.create_folder(a.account.id, Some(projects), "2026").await.unwrap();
    a.core.create_folder(a.account.id, None, "Done").await.unwrap();
    let raw_year = by_id(year).unwrap().raw_name;
    append(&mut other, &raw_year, &raw_message("Jane Doe <jane@example.test>", &user, "Plans", 1), None).await;
    a.core.open_folder(year).unwrap();
    until("the message in Projects/2026", 30, || a.core.list_messages(year, 0, 10).map(|p| p.total == 1).unwrap_or(false)).await;

    // Not to a name beside it already.
    assert!(a.core.rename_folder(projects, "done").await.is_err());
    // Renamed: the same folders (ids), new names, here and on the server; the message stays.
    a.core.rename_folder(projects, "Archive & Old").await.expect("renamed");
    assert_eq!(by_id(projects).unwrap().path, vec!["Archive & Old"]);
    assert_eq!(by_id(year).unwrap().path, vec!["Archive & Old", "2026"]);
    assert_eq!(a.core.list_messages(year, 0, 10).unwrap().total, 1, "kept, not dropped");
    let names: Vec<String> =
        other.session.list(Some(""), Some("*")).await.unwrap().try_collect::<Vec<_>>().await.unwrap().iter().map(|n| imap::decode_mutf7(n.name())).collect();
    assert!(names.iter().any(|n| n == "Archive & Old") && names.iter().any(|n| n.starts_with("Archive & Old") && n.ends_with("2026")), "{names:?}");
    assert!(!names.iter().any(|n| n.starts_with("Projects")));
    // Still in sync afterwards: mail put there now arrives.
    let raw_year = by_id(year).unwrap().raw_name;
    append(&mut other, &raw_year, &raw_message("Jane Doe <jane@example.test>", &user, "More plans", 2), None).await;
    a.core.open_folder(year).unwrap();
    until("new mail in the renamed folder", 30, || a.core.list_messages(year, 0, 10).map(|p| p.total == 2).unwrap_or(false)).await;
    // Inbox and the like keep their names.
    assert!(a.core.rename_folder(a.folder(FolderRole::Inbox).id, "Post").await.is_err());
}

/// A relay to the test IMAP server that ends TLS itself (with the test server's certificate)
/// and can play QQ Mail: take a keyword out of the STORE commands passing through (the server
/// answers OK and doesn't keep it, though it lists `\*` among its permanent flags), and change
/// what the server says (`rewrite`: a BODYSTRUCTURE without a media type); or play Gmail,
/// answering a UID MOVE the server made with "NO System Error (Failure)" (`refuse_moves`).
struct DroppingRelay {
    port: u16,
    drop: Arc<std::sync::Mutex<Option<String>>>,
    rewrite: Arc<std::sync::Mutex<Option<(Vec<u8>, Vec<u8>)>>>,
    refuse: Arc<std::sync::atomic::AtomicBool>,
}

impl DroppingRelay {
    async fn start(to: (String, u16)) -> DroppingRelay {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_rustls::rustls::{self, pki_types::{CertificateDer, PrivateKeyDer, ServerName, pem::PemObject}};
        let dir = PathBuf::from(std::env::var("SSL_CERT_FILE").expect("SSL_CERT_FILE")).parent().unwrap().to_path_buf();
        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(dir.join("tls.crt")).unwrap().map(|c| c.unwrap()).collect();
        let key = PrivateKeyDer::from_pem_file(dir.join("tls.key")).unwrap();
        imap::ensure_crypto_provider();
        let server_tls = Arc::new(rustls::ServerConfig::builder().with_no_client_auth().with_single_cert(certs, key).unwrap());
        let mut roots = rustls::RootCertStore::empty();
        for c in CertificateDer::pem_file_iter(dir.join("ca.crt")).unwrap() {
            roots.add(c.unwrap()).unwrap();
        }
        let client_tls = Arc::new(rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth());
        let listener = tokio::net::TcpListener::bind((to.0.as_str(), 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let drop: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
        let rewrite: Arc<std::sync::Mutex<Option<(Vec<u8>, Vec<u8>)>>> = Arc::default();
        let refuse: Arc<std::sync::atomic::AtomicBool> = Arc::default();
        let (dropping, rewriting, refusing) = (drop.clone(), rewrite.clone(), refuse.clone());
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let (server_tls, client_tls, to, dropping, rewriting, refusing) =
                    (server_tls.clone(), client_tls.clone(), to.clone(), dropping.clone(), rewriting.clone(), refusing.clone());
                // The tag of a move to answer with NO, seen going to the server.
                let moving: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
                let seen = moving.clone();
                tokio::spawn(async move {
                    let Ok(client) = tokio_rustls::TlsAcceptor::from(server_tls).accept(client).await else { return };
                    let Ok(tcp) = tokio::net::TcpStream::connect((to.0.as_str(), to.1)).await else { return };
                    let name = ServerName::try_from(to.0.clone()).unwrap();
                    let Ok(server) = tokio_rustls::TlsConnector::from(client_tls).connect(name, tcp).await else { return };
                    let (mut cr, mut cw) = tokio::io::split(client);
                    let (mut sr, mut sw) = tokio::io::split(server);
                    // Client to server, a line at a time (commands end in CRLF), the keyword taken
                    // out of STOREs; server to client as it comes.
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 16 * 1024];
                        let mut pending = Vec::new();
                        while let Ok(n) = cr.read(&mut buf).await {
                            if n == 0 {
                                break;
                            }
                            pending.extend_from_slice(&buf[..n]);
                            while let Some(end) = pending.windows(2).position(|w| w == b"\r\n") {
                                let mut line = String::from_utf8_lossy(&pending[..end + 2]).into_owned();
                                pending.drain(..end + 2);
                                if let Some(k) = dropping.lock().unwrap().as_deref() {
                                    if line.contains("STORE") && line.contains("+FLAGS") {
                                        line = line.replace(k, "");
                                    }
                                }
                                if refusing.load(std::sync::atomic::Ordering::SeqCst) {
                                    if let Some(at) = line.find(" UID MOVE ") {
                                        *seen.lock().unwrap() = Some(line[..at].to_string());
                                    }
                                }
                                if sw.write_all(line.as_bytes()).await.is_err() {
                                    return;
                                }
                            }
                        }
                    });
                    // Server to client, a line at a time too, `rewrite` applied.
                    let mut buf = vec![0u8; 16 * 1024];
                    let mut pending = Vec::new();
                    while let Ok(n) = sr.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        pending.extend_from_slice(&buf[..n]);
                        while let Some(end) = pending.windows(2).position(|w| w == b"\r\n") {
                            let mut line: Vec<u8> = pending.drain(..end + 2).collect();
                            // Compressed, there'd be no lines to read here: not offered.
                            if let Some(at) = line.windows(17).position(|w| w == b" COMPRESS=DEFLATE") {
                                line.drain(at..at + 17);
                            }
                            if let Some((from, to)) = rewriting.lock().unwrap().as_ref() {
                                if let Some(i) = line.windows(from.len()).position(|w| w == from.as_slice()) {
                                    line.splice(i..i + from.len(), to.iter().copied());
                                }
                            }
                            let tag = moving.lock().unwrap().clone();
                            if let Some(tag) = tag {
                                if line.starts_with(format!("{tag} OK").as_bytes()) {
                                    line = format!("{tag} NO System Error (Failure)\r\n").into_bytes();
                                    *moving.lock().unwrap() = None;
                                }
                            }
                            if cw.write_all(&line).await.is_err() {
                                return;
                            }
                        }
                    }
                });
            }
        });
        DroppingRelay { port, drop, rewrite, refuse }
    }

    fn refuse_moves(&self) {
        self.refuse.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn rewrite(&self, from: &str, to: &str) {
        *self.rewrite.lock().unwrap() = Some((from.as_bytes().to_vec(), to.as_bytes().to_vec()));
    }

    fn drop_keyword(&self, k: &str) {
        *self.drop.lock().unwrap() = Some(k.into());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tag_the_server_takes_but_drops_is_undone_and_tags_go_off_for_the_account() {
    let Some(mut s) = servers() else { return };
    let user = new_user("dropped-tag");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Tag me", 1), None).await;
    let relay = DroppingRelay::start(s.imap.clone()).await;
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the message", 30, || a.messages(FolderRole::Inbox).len() == 1).await;
    let keywords = || a.core.accounts().unwrap().into_iter().find(|x| x.id == a.account.id).unwrap().keywords;
    until("keywords seen in PERMANENTFLAGS", 20, || keywords() == Some(true)).await;
    let inbox = a.folder(FolderRole::Inbox);
    let id = a.messages(FolderRole::Inbox)[0].id;
    let uid = on_server(&mut other, "INBOX", "Tag me").await[0];
    // Kept: on the server, and tags stay on.
    a.core.apply_action(Action::Tag { keyword: "$label1".into(), on: true }, &[id], inbox.id).unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    while !flags_on_server(&mut other, "INBOX", uid).await.iter().any(|f| f.contains("$label1")) {
        assert!(Instant::now() < end, "$label1 never reached the server");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(keywords(), Some(true), "a server that keeps them keeps tags on");
    // Taken (OK) but dropped: undone here, and the account has no tags from now on.
    relay.drop_keyword("$label2");
    a.core.apply_action(Action::Tag { keyword: "$label2".into(), on: true }, &[id], inbox.id).unwrap();
    until("tags off for the account", 20, || keywords() == Some(false)).await;
    until("the dropped tag undone here", 20, || {
        let m = &a.messages(FolderRole::Inbox)[0];
        !m.tags.iter().any(|t| t == "$label2") && m.tags.iter().any(|t| t == "$label1")
    })
    .await;
    assert!(!flags_on_server(&mut other, "INBOX", uid).await.iter().any(|f| f.contains("$label2")));
    // A new tag is refused before it's tried.
    assert!(a.core.apply_action(Action::Tag { keyword: "$label3".into(), on: true }, &[id], inbox.id).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_body_the_server_describes_without_a_type_comes_down_whole_and_the_others_as_usual() {
    let Some(mut s) = servers() else { return };
    let user = new_user("nil-type");
    let mut other = other_client(&s, &user).await;
    for n in 1..=5 {
        append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Body {n}"), n), None).await;
    }
    let odd = on_server(&mut other, "INBOX", "Body 3").await[0];
    // QQ Mail's way: `(NIL NIL ("CHARSET" …` where the type and subtype go.
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.rewrite(&format!("UID {odd} BODYSTRUCTURE (\"text\" \"plain\""), &format!("UID {odd} BODYSTRUCTURE (NIL NIL"));
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    until("the messages", 30, || a.messages(FolderRole::Inbox).len() == 5).await;
    let ids: Vec<i64> = a.messages(FolderRole::Inbox).iter().map(|m| m.id).collect();
    until("every body, the odd one's too", 60, || ids.iter().all(|&id| a.core.get_message(id).unwrap().is_some())).await;
}

// On one thread, so all the reading is counted (`memory_peak`).
#[tokio::test(flavor = "current_thread")]
async fn reading_a_large_folder_keeps_only_what_it_needs() {
    let Some(s) = servers() else { return };
    let user = new_user("large");
    let mut c = other_client(&s, &user).await;
    for n in 1..=100 {
        let flags = if n % 2 == 0 { Some("(\\Seen \\Flagged)") } else { None };
        append(&mut c, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, &format!("Large {n}"), n), flags).await;
    }
    // Doubled to 12,800 messages.
    for _ in 0..7 {
        c.session.select("INBOX").await.expect("SELECT");
        c.session.uid_copy("1:*", "INBOX").await.expect("COPY");
    }
    let exists = c.select("INBOX").await.unwrap().exists;
    assert_eq!(exists, 12_800);
    // Every message's flags, as on a server without CONDSTORE on every pass: each answer read
    // as it comes. Kept until the end, they took 80 MB at once, which glibc kept afterwards.
    let (mb, flags) = memory_peak(c.fetch_flags("1:*", None)).await;
    let flags = flags.unwrap();
    assert_eq!(flags.len(), 12_800);
    assert_eq!(flags.iter().filter(|f| f.flags != 0).count(), 6_400);
    assert!(mb < 8.0, "{mb:.1} MB at once for the flags");
    // A chunk of headers, the same way.
    let (mb, headers) = memory_peak(c.fetch_headers_seq("1:5000")).await;
    assert_eq!(headers.unwrap().len(), 5_000);
    assert!(mb < 8.0, "{mb:.1} MB at once for the headers");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_idle_new_mail_in_the_inbox_comes_by_its_own_poll_between_passes() {
    let Some(mut s) = servers() else { return };
    let user = new_user("no-idle");
    let mut other = other_client(&s, &user).await;
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "Before", 1), None).await;
    // A server that can't tell of new mail (as Microsoft Graph can't): no IDLE.
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.rewrite(" IDLE", "");
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app_polling(&s, &user, true, Duration::from_secs(2)).await;
    folders_listed(&a).await;
    until("the first message", 30, || a.subjects(FolderRole::Inbox) == ["Before"]).await;
    // Past the first pass (its count check would find it).
    tokio::time::sleep(Duration::from_secs(5)).await;
    // The next pass is ten minutes away: the Inbox's own poll brings it.
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "After", 2), None).await;
    until("new mail by the Inbox's poll", 15, || a.subjects(FolderRole::Inbox).first().map(String::as_str) == Some("After")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_condstore_a_folder_off_screen_has_its_flags_checked_less_often() {
    let Some(mut s) = servers() else { return };
    let user = new_user("no-condstore");
    let mut other = other_client(&s, &user).await;
    other.session.create("Projects").await.expect("CREATE");
    append(&mut other, "INBOX", &raw_message("Jane Doe <jane@example.test>", &user, "In the Inbox", 1), None).await;
    append(&mut other, "Projects", &raw_message("Jane Doe <jane@example.test>", &user, "In Projects", 2), None).await;
    // A server that can't say which flags changed (as Office 365).
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.rewrite(" CONDSTORE", "");
    s.imap = (s.imap.0.clone(), relay.port);
    let a = app(&s, &user).await;
    folders_listed(&a).await;
    let projects = || a.core.folders(a.account.id).unwrap().into_iter().find(|f| f.raw_name == "Projects");
    until("Projects", 20, || projects().is_some()).await;
    let projects = projects().unwrap();
    let starred = |id: i64| a.core.list_messages(id, 0, 10).unwrap().messages.first().is_some_and(|m| m.flagged);
    let inbox = a.folder(FolderRole::Inbox).id;
    until("both messages", 30, || {
        [inbox, projects.id].iter().all(|&id| !a.core.list_messages(id, 0, 10).unwrap().messages.is_empty())
    })
    .await;
    // A check now, and every message's flags are checked once in each.
    a.core.check_now().await;
    // Starred elsewhere, in both.
    for folder in ["INBOX", "Projects"] {
        other.session.select(folder).await.unwrap();
        other.session.uid_store("1:*", "+FLAGS (\\Flagged)").await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    }
    a.core.check_now().await;
    until("the star in the Inbox", 20, || starred(inbox)).await;
    // Not in Projects yet: a folder no one said changed has them checked every 15 minutes.
    a.core.check_now().await;
    assert!(!starred(projects.id), "Projects' flags checked again within the 15 minutes");
    // On screen, it has them checked at once.
    a.core.open_folder(projects.id).unwrap();
    until("the star in the folder on screen", 20, || starred(projects.id)).await;
}

/// A version of a draft that another app saved under the same Message-ID is never deleted for
/// ours, and is a draft of its own here.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_changed_in_another_app_is_kept_beside_one_changed_here() {
    let Some(s) = servers() else { return };
    let user = new_user("twodrafts");
    let mut other = other_client(&s, &user).await;
    let a = app_with_drafts(&s, &user).await;
    let id = a.core.save_draft(None, draft_request(&a, "Trip")).unwrap();
    until("on the server", 50, || a.core.store.draft_is_on_server(id).unwrap()).await;
    let uid = on_server(&mut other, "Drafts", "Trip").await[0];
    let raw = String::from_utf8(other.fetch_bodies(&[uid]).await.unwrap().remove(0).1).unwrap();
    let header = raw.lines().find(|l| l.starts_with("Message-ID:")).unwrap().to_string();
    let theirs = format!("{header}\r\nSubject: Trip by phone\r\nFrom: john.doe@example.test\r\nDate: Tue, 22 Dec 2026 10:00:00 +0000\r\n\r\nWritten on the phone\r\n");
    other.add_whole("Drafts", theirs.as_bytes(), "(\\Draft)", 1_798_000_000, None).await.unwrap();
    other.run_op(&mail_core::actions::ServerOp::Expunge { folder: "Drafts".into(), at: uid.into() }).await.unwrap();
    a.core.save_draft(Some(id), draft_request(&a, "Trip from here")).unwrap();
    count("this one's", &mut other, "Drafts", "Trip from here", 1).await;
    until("ours on both", 50, || a.core.store.draft_is_on_server(id).unwrap()).await;
    count("the phone's stays", &mut other, "Drafts", "Trip by phone", 1).await;
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        let mut here: Vec<_> = a.messages(FolderRole::Drafts).into_iter().map(|m| (m.subject, m.draft_id)).collect();
        here.sort();
        if here == [("Trip by phone".to_string(), None), ("Trip from here".to_string(), Some(id))] {
            break;
        }
        assert!(Instant::now() < end, "both here: {here:?}");
        a.core.check_now().await;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The window's options on a computer, for `settings_turn`: those it knows, null where not set.
fn options(theme: Option<&str>) -> serde_json::Map<String, serde_json::Value> {
    serde_json::json!({ "ui.theme": theme, "ui.threaded": null }).as_object().unwrap().clone()
}

/// A turn of the settings kept in step (#146) on `a`, as its window asks for one: it takes the
/// options it's given. Panics on trouble with the server.
async fn settings_turn(a: &App, ui: &mut serde_json::Map<String, serde_json::Value>) -> mail_core::settings_turn::SettingsSynced {
    let out = a.core.settings_sync(ui.clone(), Vec::new()).await.unwrap();
    assert_eq!(out.error, None);
    if !out.options.is_empty() {
        ui.extend(out.options.clone());
        let took = out.options.keys().cloned().collect();
        assert_eq!(a.core.settings_sync(ui.clone(), took).await.unwrap().error, None);
    }
    out
}

const SETTINGS_FOLDER: &str = "Email app settings";

/// Settings changed on one computer reach the other through a folder on the mail server that
/// neither shows (#146): each saves only what changed there, one message holds them all, and an
/// option is only counted as taken once the window has it.
#[tokio::test(flavor = "multi_thread")]
async fn settings_stay_in_step_between_two_computers() {
    use mail_core::settings_sync::Mode;
    let Some(s) = servers() else { return };
    let user = new_user("settings");
    let (a, b) = (computer(&s, &user, "-a").await, computer(&s, &user, "-b").await);
    let mut other = other_client(&s, &user).await;
    let (mut ui_a, mut ui_b) = (options(None), options(None));
    // Off until it's turned on: nothing is looked at or saved.
    assert_eq!(settings_turn(&a, &mut ui_a).await.account, None);
    assert!(other.settings_folder(false).await.unwrap().is_none());

    for x in [&a, &b] {
        x.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
    }
    settings_turn(&a, &mut ui_a).await;
    let first = settings_turn(&b, &mut ui_b).await;
    assert!(first.offer.is_none(), "the same settings on both: {:?}", first.offer);
    assert_eq!(count_in(&mut other, SETTINGS_FOLDER).await, 1);

    // Each changes something before it has seen the other's.
    ui_a.insert("ui.theme".into(), "dark".into());
    a.core.store.save_signature(None, "Work", "<p>John Doe</p>").unwrap();
    b.core.store.set_account_nickname(b.account.id, Some("Home")).unwrap();
    settings_turn(&a, &mut ui_a).await;
    let out = settings_turn(&b, &mut ui_b).await;
    assert_eq!(out.taken.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["Work", "ui.theme"]);
    assert_eq!(ui_b["ui.theme"], "dark");
    settings_turn(&a, &mut ui_a).await;
    for x in [&a, &b] {
        assert_eq!(x.core.store.signatures().unwrap().signatures[0].html, "<p>John Doe</p>");
        assert_eq!(x.core.store.accounts().unwrap()[0].nickname.as_deref(), Some("Home"));
    }
    // Nothing more to say: no new message for a turn that changes nothing.
    let uids = other.settings_listed(SETTINGS_FOLDER).await.unwrap();
    for _ in 0..2 {
        assert!(settings_turn(&a, &mut ui_a).await.taken.is_empty());
        assert!(settings_turn(&b, &mut ui_b).await.taken.is_empty());
    }
    assert_eq!(other.settings_listed(SETTINGS_FOLDER).await.unwrap(), uids);
    assert_eq!(uids.1.len(), 1, "one message, not one for each save");

    // The folder is on the server, read, and in neither's list, nor after listing them again.
    assert_eq!(flags_on_server(&mut other, SETTINGS_FOLDER, uids.1[0]).await, ["Seen"]);
    a.core.create_folder(a.account.id, None, "Projects").await.unwrap();
    let names: Vec<String> = a.core.folders(a.account.id).unwrap().into_iter().map(|f| f.display_name).collect();
    assert!(names.contains(&"Projects".to_string()) && !names.iter().any(|n| n == SETTINGS_FOLDER), "{names:?}");

    // Set to ask: offered, by each answer once.
    b.core.set_settings_sync(Some(user.clone()), Mode::Ask).unwrap();
    ui_a.insert("ui.theme".into(), "light".into());
    settings_turn(&a, &mut ui_a).await;
    let offer = settings_turn(&b, &mut ui_b).await.offer.expect("offered");
    assert_eq!((offer.changes.len(), offer.joining), (1, false));
    assert_eq!(ui_b["ui.theme"], "dark", "not taken without an answer");
    assert!(b.core.settings_sync_state().unwrap().offer.is_some());
    // Changed again before the answer: that was to what was shown, so it's asked anew.
    ui_a.insert("ui.theme".into(), "paper".into());
    settings_turn(&a, &mut ui_a).await;
    let answer = |save: &str| mail_core::settings_turn::Answer { save: save.into(), take: true, accounts: Vec::new() };
    let out = b.core.settings_sync_answer(ui_b.clone(), answer(&offer.save)).await.unwrap();
    assert!(!out.answered && out.options.is_empty());
    let out = b.core.settings_sync_answer(ui_b.clone(), answer(&out.offer.expect("offered anew").save)).await.unwrap();
    assert!(out.answered);
    assert_eq!(out.options["ui.theme"], "paper");
    ui_b.extend(out.options);
    assert!(b.core.settings_sync(ui_b.clone(), vec!["ui.theme".into()]).await.unwrap().offer.is_none());

    // The folder deleted (on the provider's website): made again, from this computer's.
    other.session.delete(SETTINGS_FOLDER).await.unwrap();
    let mut other = other_client(&s, &user).await;
    settings_turn(&a, &mut ui_a).await;
    assert_eq!(count_in(&mut other, SETTINGS_FOLDER).await, 1);
    assert!(settings_turn(&b, &mut ui_b).await.offer.is_none());

    // Off: what changes stays here.
    a.core.set_settings_sync(None, Mode::Auto).unwrap();
    let uids = other.settings_listed(SETTINGS_FOLDER).await.unwrap();
    ui_a.insert("ui.theme".into(), "dark".into());
    assert_eq!(settings_turn(&a, &mut ui_a).await.account, None);
    assert_eq!(other.settings_listed(SETTINGS_FOLDER).await.unwrap(), uids);
}

async fn count_in(c: &mut Connection, folder: &str) -> usize {
    c.settings_listed(folder).await.expect("listing").1.len()
}

/// Two computers saving at the same moment, again and again: every change of both gets to both,
/// and one message is left.
#[tokio::test(flavor = "multi_thread")]
async fn settings_saved_at_the_same_moment_are_both_kept() {
    use mail_core::settings_sync::Mode;
    let Some(s) = servers() else { return };
    let user = new_user("settings-both");
    let (a, b) = (computer(&s, &user, "-a").await, computer(&s, &user, "-b").await);
    let (mut ui_a, mut ui_b) = (options(None), options(None));
    for x in [&a, &b] {
        x.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
    }
    settings_turn(&a, &mut ui_a).await;
    settings_turn(&b, &mut ui_b).await;
    for n in 0..8 {
        // (All named as the app proposes it.)
        a.core.store.save_signature(None, "Signature", &format!("<p>A{n}</p>")).unwrap();
        b.core.store.save_signature(None, "Signature", &format!("<p>B{n}</p>")).unwrap();
        tokio::join!(settings_turn(&a, &mut ui_a), settings_turn(&b, &mut ui_b));
    }
    // A few quiet turns, as follow a minute apart.
    for _ in 0..3 {
        settings_turn(&a, &mut ui_a).await;
        settings_turn(&b, &mut ui_b).await;
    }
    for x in [&a, &b] {
        let mut texts: Vec<String> = x.core.store.signatures().unwrap().signatures.into_iter().map(|s| s.html).collect();
        texts.sort();
        let all: Vec<String> = ["A", "B"].iter().flat_map(|c| (0..8).map(move |n| format!("<p>{c}{n}</p>"))).collect();
        assert_eq!(texts, all);
    }
    // Two saves of one moment stay there, until the next puts one in their place.
    ui_a.insert("ui.theme".into(), "dark".into());
    settings_turn(&a, &mut ui_a).await;
    settings_turn(&b, &mut ui_b).await;
    assert_eq!(ui_b["ui.theme"], "dark");
    let mut other = other_client(&s, &user).await;
    assert_eq!(count_in(&mut other, SETTINGS_FOLDER).await, 1);
}

/// Joining with a signature of its own by a name that's there already, and leaving this computer
/// as it is: both are kept, on both. Using the others' instead, its own goes. One that's the same
/// on both is one.
#[tokio::test(flavor = "multi_thread")]
async fn a_signature_kept_when_joining_goes_beside_the_others() {
    use mail_core::settings_sync::Mode;
    let Some(s) = servers() else { return };
    let user = new_user("settings-sign");
    let (a, b) = (computer(&s, &user, "-a").await, computer(&s, &user, "-b").await);
    let (mut ui_a, mut ui_b) = (options(None), options(None));
    for (x, html) in [(&a, "<p>From A</p>"), (&b, "<p>From B</p>")] {
        x.core.store.save_signature(None, "Work", html).unwrap();
        x.core.store.save_signature(None, "Short", "<p>J</p>").unwrap();
        x.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
    }
    settings_turn(&a, &mut ui_a).await;
    let offer = settings_turn(&b, &mut ui_b).await.offer.expect("asked");
    assert_eq!((offer.joining, offer.changes.iter().map(|c| c.name.as_str()).collect::<Vec<_>>()), (true, vec!["Work"]));
    let no = mail_core::settings_turn::Answer { save: offer.save, take: false, accounts: Vec::new() };
    assert!(b.core.settings_sync_answer(ui_b.clone(), no).await.unwrap().answered);
    for _ in 0..2 {
        settings_turn(&b, &mut ui_b).await;
        settings_turn(&a, &mut ui_a).await;
    }
    let texts = |x: &App| x.core.store.signatures().unwrap().signatures.into_iter().map(|s| s.html).collect::<Vec<_>>();
    assert_eq!((texts(&a), texts(&b)), (vec!["<p>From A</p>".into(), "<p>J</p>".into(), "<p>From B</p>".into()], vec!["<p>From B</p>".to_string(), "<p>J</p>".to_string()]));

    let (c, mut ui_c) = (computer(&s, &user, "-c").await, options(None));
    c.core.store.save_signature(None, "Work", "<p>From C</p>").unwrap();
    c.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
    let offer = settings_turn(&c, &mut ui_c).await.offer.expect("asked");
    let yes = mail_core::settings_turn::Answer { save: offer.save, take: true, accounts: Vec::new() };
    assert!(c.core.settings_sync_answer(ui_c.clone(), yes).await.unwrap().answered);
    let mut there = texts(&c);
    there.sort();
    assert_eq!(there, ["<p>From A</p>", "<p>From B</p>", "<p>J</p>"]);
}

/// Without UIDPLUS, only a plain EXPUNGE takes a message out, and that takes all that are marked
/// deleted: not while someone else's is among them.
#[tokio::test(flavor = "multi_thread")]
async fn others_deleted_mail_in_the_settings_folder_stays_without_uidplus() {
    let Some(mut s) = servers() else { return };
    let user = new_user("settings-uidplus");
    let mut other = other_client(&s, &user).await;
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.rewrite(" UIDPLUS", "");
    s.imap = (s.imap.0.clone(), relay.port);
    let mut c = other_client(&s, &user).await;
    c.settings_folder(true).await.unwrap();
    for (n, flags) in [(1, Some("(\\Deleted)")), (2, None), (3, None)] {
        other.session.append(SETTINGS_FOLDER, flags, None, raw_message("Jane Doe <jane@example.test>", &user, "Lunch", n)).await.unwrap();
    }
    let uids = c.settings_listed(SETTINGS_FOLDER).await.unwrap().1;
    c.remove_settings(SETTINGS_FOLDER, None, &uids[1..2]).await.unwrap();
    assert_eq!(other.settings_listed(SETTINGS_FOLDER).await.unwrap().1, uids, "marked, not taken out");
    other.session.uid_store(uids[0].to_string(), "-FLAGS (\\Deleted)").await.unwrap().try_collect::<Vec<_>>().await.unwrap();
    // (The one still marked goes with the next, as it's still among the app's own.)
    c.remove_settings(SETTINGS_FOLDER, None, &uids[1..]).await.unwrap();
    assert_eq!(other.settings_listed(SETTINGS_FOLDER).await.unwrap().1, uids[..1]);
}

/// A listing that comes back empty isn't taken for a mailbox with no settings yet.
#[tokio::test(flavor = "multi_thread")]
async fn an_empty_listing_isnt_a_mailbox_without_settings() {
    let Some(mut s) = servers() else { return };
    let user = new_user("settings-empty");
    let mut other = other_client(&s, &user).await;
    let relay = DroppingRelay::start(s.imap.clone()).await;
    s.imap = (s.imap.0.clone(), relay.port);
    let mut c = other_client(&s, &user).await;
    relay.rewrite("* LIST ", "* OK ");
    for make in [false, true] {
        assert!(c.settings_folder(make).await.is_err(), "make: {make}");
    }
    assert_eq!(other.settings_folder(false).await.unwrap(), None, "none made");
}

/// The folder made hidden by a computer that's connected another way isn't in the server's list:
/// it's found all the same, and no second one is made.
#[tokio::test(flavor = "multi_thread")]
async fn a_settings_folder_the_server_doesnt_list_is_found() {
    let Some(mut s) = servers() else { return };
    let user = new_user("settings-unlisted");
    let mut other = other_client(&s, &user).await;
    let relay = DroppingRelay::start(s.imap.clone()).await;
    relay.rewrite(&format!("\"{SETTINGS_FOLDER}\""), "\"Not this one\"");
    s.imap = (s.imap.0.clone(), relay.port);
    let mut c = other_client(&s, &user).await;
    assert_eq!(c.settings_folder(false).await.unwrap(), None);
    other.session.create(SETTINGS_FOLDER).await.expect("CREATE");
    for make in [false, true] {
        assert_eq!(c.settings_folder(make).await.unwrap().as_deref(), Some(SETTINGS_FOLDER));
    }
    let names: Vec<String> = other.list_folders().await.unwrap().into_iter().map(|f| f.raw_name).filter(|n| n.contains(SETTINGS_FOLDER)).collect();
    assert_eq!(names, [SETTINGS_FOLDER]);
}

/// Turned on on two computers at the same moment: one folder, however the server answers the
/// second to make it, and each asks about what the other has, though set to take it.
#[tokio::test(flavor = "multi_thread")]
async fn settings_started_at_the_same_moment_share_a_folder_and_ask() {
    use mail_core::settings_sync::Mode;
    let Some(s) = servers() else { return };
    let user = new_user("settings-folder");
    let (mut a, mut b) = (other_client(&s, &user).await, other_client(&s, &user).await);
    for _ in 0..15 {
        let (x, y) = tokio::join!(a.settings_folder(true), b.settings_folder(true));
        assert_eq!((x.unwrap().as_deref(), y.unwrap().as_deref()), (Some(SETTINGS_FOLDER), Some(SETTINGS_FOLDER)));
        a.session.delete(SETTINGS_FOLDER).await.unwrap();
    }
    let tries = (0..6).map(|n| {
        let s = &s;
        async move {
            let user = new_user(&format!("settings-start{n}"));
            let (a, b) = (computer(s, &user, "-a").await, computer(s, &user, "-b").await);
            for (x, html) in [(&a, "<p>From A</p>"), (&b, "<p>From B</p>")] {
                x.core.store.save_signature(None, "Work", html).unwrap();
                x.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
            }
            let (mut ui_a, mut ui_b) = (options(None), options(None));
            tokio::join!(settings_turn(&a, &mut ui_a), settings_turn(&b, &mut ui_b));
            let mut asked = false;
            for _ in 0..2 {
                asked |= settings_turn(&a, &mut ui_a).await.offer.is_some();
                asked |= settings_turn(&b, &mut ui_b).await.offer.is_some();
            }
            let html = |x: &App| x.core.store.signatures().unwrap().signatures[0].html.clone();
            assert_eq!((html(&a).as_str(), html(&b).as_str(), asked), ("<p>From A</p>", "<p>From B</p>", true));
        }
    });
    futures::future::join_all(tries).await;
}

/// Mail someone put in the settings' folder isn't the app's: it stays there, however often the
/// settings are saved, and isn't taken for a folder with none in it yet.
#[tokio::test(flavor = "multi_thread")]
async fn other_mail_in_the_settings_folder_stays_there() {
    use mail_core::settings_sync::Mode;
    let Some(s) = servers() else { return };
    let user = new_user("settings-mail");
    let mut other = other_client(&s, &user).await;
    other.session.create(SETTINGS_FOLDER).await.expect("CREATE");
    let lunch = |n: u32| raw_message("Jane Doe <jane@example.test>", &user, "Lunch", n);
    other.session.append(SETTINGS_FOLDER, None, None, lunch(1)).await.unwrap();
    let a = computer(&s, &user, "-a").await;
    let mut ui = options(None);
    a.core.set_settings_sync(Some(user.clone()), Mode::Auto).unwrap();
    for theme in ["dark", "light", "paper"] {
        ui.insert("ui.theme".into(), theme.into());
        assert_eq!(settings_turn(&a, &mut ui).await.error, None);
        assert_eq!(count_in(&mut other, SETTINGS_FOLDER).await, 2, "Jane's, and the settings");
    }
    // So much of it that the settings aren't among the newest: said, not saved as the first.
    for n in 2..8 {
        other.session.append(SETTINGS_FOLDER, None, None, lunch(n)).await.unwrap();
    }
    ui.insert("ui.theme".into(), "dark".into());
    let turn = a.core.settings_sync(ui, Vec::new()).await.unwrap();
    assert!(turn.error.as_deref().is_some_and(|e| e.contains("has other mail in it")), "{:?}", turn.error);
    assert_eq!(count_in(&mut other, SETTINGS_FOLDER).await, 8);
}

/// The same through Microsoft Graph: in a folder Outlook doesn't show either, one message in it,
/// which never comes as mail.
#[tokio::test(flavor = "multi_thread")]
async fn settings_stay_in_step_through_microsoft_graph() {
    use mail_core::settings_sync::Mode;
    // (`stand_in` answers for every account in the process.)
    if !in_own_process("settings_stay_in_step_through_microsoft_graph").await {
        return;
    }
    log();
    let user = "john.doe@example.com";
    let mailbox: Arc<std::sync::Mutex<GraphMailbox>> = Arc::default();
    let at = mailbox.clone();
    mail_core::oauth::stand_in(Box::new(move |host, method, path, body| at.lock().unwrap().answer(host, method, path, body)));
    let mut computers = Vec::new();
    for name in ["a", "b"] {
        let dir = std::env::temp_dir().join(format!("mail-server-test-graph-settings-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let secrets = Secrets::Memory(std::sync::Mutex::new([(user.to_string(), "refresh".to_string())].into()));
        let options = SyncOptions { body_workers: 1, download_bodies: false, refresh_interval: Duration::from_secs(600), ..Default::default() };
        let core = Arc::new(Core::with_strategy(&dir, secrets, Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)), options).expect("opening the store"));
        let account = core.store.insert_account(user, "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        core.store.set_account_auth(account.id, AuthKind::Microsoft).unwrap();
        core.store.set_account_graph(account.id, true).unwrap();
        core.store.set_mail_graph(account.id, true).unwrap();
        core.start().unwrap();
        let c = App { core, account, dir };
        folders_listed(&c).await;
        c.core.set_settings_sync(Some(user.into()), Mode::Auto).unwrap();
        computers.push(c);
    }
    let [a, b] = &computers[..] else { unreachable!() };
    let (mut ui_a, mut ui_b) = (options(None), options(None));
    settings_turn(a, &mut ui_a).await;
    settings_turn(b, &mut ui_b).await;
    ui_a.insert("ui.theme".into(), "dark".into());
    b.core.store.set_account_nickname(b.account.id, Some("Work")).unwrap();
    settings_turn(a, &mut ui_a).await;
    settings_turn(b, &mut ui_b).await;
    settings_turn(a, &mut ui_a).await;
    assert_eq!(ui_b["ui.theme"], "dark");
    assert_eq!(a.core.store.accounts().unwrap()[0].nickname.as_deref(), Some("Work"));
    // Another computer's save gets in between this one's look and its own: made anew on that.
    let before = mailbox.lock().unwrap().messages.clone();
    // (How many messages were added since `from`.)
    let added = |m: &GraphMailbox, from: usize| m.changes[from..].iter().filter(|c| c.starts_with("draft")).count();
    b.core.store.set_account_nickname(b.account.id, Some("Job")).unwrap();
    settings_turn(b, &mut ui_b).await;
    let from = {
        let mut m = mailbox.lock().unwrap();
        let after = std::mem::replace(&mut m.messages, before);
        m.at_look = Some((2, Box::new(move |m| *m = after)));
        m.changes.len()
    };
    ui_a.insert("ui.threaded".into(), true.into());
    settings_turn(a, &mut ui_a).await;
    {
        let m = mailbox.lock().unwrap();
        assert!(m.at_look.is_none());
        assert_eq!((added(&m, from), m.messages.len()), (1, 1), "{:?}", m.changes);
    }
    assert_eq!(a.core.store.accounts().unwrap()[0].nickname.as_deref(), Some("Job"));
    // Changed here while a save goes out, and on the other computer before it: this one's stays.
    a.core.store.set_account_nickname(a.account.id, Some("Elsewhere")).unwrap();
    settings_turn(a, &mut ui_a).await;
    b.core.store.set_remote_sender("news@example.com", true).unwrap();
    let (core, id) = (b.core.clone(), b.account.id);
    mailbox.lock().unwrap().at_look = Some((3, Box::new(move |_| core.store.set_account_nickname(id, Some("Here")).unwrap())));
    b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap();
    assert!(mailbox.lock().unwrap().at_look.is_none());
    for _ in 0..2 {
        assert_eq!(b.core.store.accounts().unwrap()[0].nickname.as_deref(), Some("Here"));
        b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap();
    }
    settings_turn(a, &mut ui_a).await;
    assert_eq!(a.core.store.accounts().unwrap()[0].nickname.as_deref(), Some("Here"));
    // An answer doesn't count for what came in with this computer's own save, which wasn't shown.
    b.core.set_settings_sync(Some(user.into()), Mode::Ask).unwrap();
    a.core.store.set_remote_sender("shop@example.com", true).unwrap();
    settings_turn(a, &mut ui_a).await;
    let shown = |t: &mail_core::settings_turn::SettingsSynced| t.offer.as_ref().map(|o| o.changes.iter().map(|c| c.name.clone()).collect::<Vec<_>>());
    let offer = b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap();
    assert_eq!(shown(&offer).unwrap(), ["shop@example.com", "ui.threaded"]);
    let before = mailbox.lock().unwrap().messages.clone();
    a.core.store.set_remote_sender("club@example.com", true).unwrap();
    settings_turn(a, &mut ui_a).await;
    let theirs = std::mem::replace(&mut mailbox.lock().unwrap().messages, before);
    mailbox.lock().unwrap().at_look = Some((3, Box::new(move |m| m.extend(theirs))));
    b.core.store.set_remote_sender("mine@example.com", true).unwrap();
    let yes = |save: &str| mail_core::settings_turn::Answer { save: save.into(), take: true, accounts: Vec::new() };
    let out = b.core.settings_sync_answer(ui_b.clone(), yes(&offer.offer.unwrap().save)).await.unwrap();
    assert!(!out.answered && mailbox.lock().unwrap().at_look.is_none());
    assert_eq!(shown(&out).unwrap(), ["club@example.com", "shop@example.com", "ui.threaded"], "offered anew, whole");
    let out = b.core.settings_sync_answer(ui_b.clone(), yes(&out.offer.unwrap().save)).await.unwrap();
    assert!(out.answered && out.options["ui.threaded"] == true);
    settings_turn(a, &mut ui_a).await;
    for x in [a, b] {
        let mut rules = x.core.store.remote_senders().unwrap();
        rules.sort();
        assert_eq!(rules, ["club@example.com", "mine@example.com", "news@example.com", "shop@example.com"]);
    }
    b.core.set_settings_sync(Some(user.into()), Mode::Auto).unwrap();
    settings_turn(b, &mut ui_b).await;
    // An answer is to what was asked: what's taken on by itself is, though it came after.
    let sends_as = |email: &str| mail_core::identities::Identity { id: 0, account_id: a.account.id, email: email.into(), name: "".into(), new_signature_id: None, reply_signature_id: None, is_default: false };
    a.core.store.save_identity(&sends_as("chair@example.org")).unwrap();
    settings_turn(a, &mut ui_a).await;
    let offer = settings_turn(b, &mut ui_b).await.offer.expect("an address to send as is asked about");
    a.core.store.set_account_nickname(a.account.id, Some("Later")).unwrap();
    settings_turn(a, &mut ui_a).await;
    let no = mail_core::settings_turn::Answer { save: offer.save, take: false, accounts: Vec::new() };
    assert!(b.core.settings_sync_answer(ui_b.clone(), no).await.unwrap().answered);
    assert_eq!((b.core.store.accounts().unwrap()[0].nickname.as_deref(), b.core.store.identities().unwrap().len()), (Some("Later"), 0));
    // Set otherwise, or off, while a turn is under way: that counts, not what the turn began with.
    for (to, mode) in [(Some(user.to_string()), Mode::Ask), (None, Mode::Auto), (Some(user.to_string()), Mode::Auto)] {
        let (core, of) = (b.core.clone(), to.clone());
        ui_b.insert("ui.theme".into(), if mode == Mode::Ask { "light" } else { "dark" }.into());
        mailbox.lock().unwrap().at_look = Some((1, Box::new(move |_| core.set_settings_sync(of, mode).unwrap())));
        b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap();
        if mailbox.lock().unwrap().at_look.take().is_some() {
            // (Off, no turn looks.)
            b.core.set_settings_sync(to.clone(), mode).unwrap();
        }
        let stands = b.core.settings_sync_state().unwrap();
        assert_eq!((stands.account, stands.mode), (to, mode));
    }
    b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap();
    a.core.store.delete_identity(a.core.store.identities().unwrap()[0].id).unwrap();
    for _ in 0..2 {
        settings_turn(a, &mut ui_a).await;
        settings_turn(b, &mut ui_b).await;
    }
    ui_a.insert("ui.threaded".into(), serde_json::Value::Null);
    settings_turn(a, &mut ui_a).await;
    settings_turn(b, &mut ui_b).await;
    ui_a.insert("ui.threaded".into(), true.into());
    settings_turn(a, &mut ui_a).await;
    // An option is given until the window says it has it (this one didn't after the answer either).
    for _ in 0..2 {
        assert_eq!(b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap().options.get("ui.threaded"), Some(&true.into()));
    }
    settings_turn(b, &mut ui_b).await;
    assert_eq!(ui_b["ui.threaded"], true);
    assert!(b.core.settings_sync(ui_b.clone(), Vec::new()).await.unwrap().options.is_empty());
    // A save the server doesn't show yet: said, and not made again each time.
    let from = {
        let mut m = mailbox.lock().unwrap();
        m.late = Some(Vec::new());
        m.changes.len()
    };
    ui_a.insert("ui.theme".into(), "light".into());
    for _ in 0..3 {
        let turn = a.core.settings_sync(ui_a.clone(), Vec::new()).await.unwrap();
        assert!(turn.error.as_deref().is_some_and(|e| e.contains("doesn't show the settings just saved")), "{:?}", turn.error);
    }
    {
        let mut m = mailbox.lock().unwrap();
        assert_eq!(added(&m, from), 1, "{:?}", m.changes);
        let late = m.late.take().unwrap();
        m.messages.extend(late);
    }
    settings_turn(a, &mut ui_a).await;
    settings_turn(b, &mut ui_b).await;
    assert_eq!((&ui_a["ui.theme"], &ui_b["ui.theme"]), (&"light".into(), &"light".into()));
    {
        let m = mailbox.lock().unwrap();
        assert_eq!(m.hidden, [SETTINGS_FOLDER], "made once");
        assert_eq!(m.messages.iter().map(|m| m.folder.as_str()).collect::<Vec<_>>(), [SETTINGS_FOLDER], "{:?}", m.changes);
    }
    a.core.check_now().await;
    assert!(a.core.folders(a.account.id).unwrap().iter().all(|f| f.display_name != SETTINGS_FOLDER && a.core.list_messages(f.id, 0, 10).unwrap().total == 0));
}
