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

/// The test servers, or None (the test is skipped) when they aren't set up. The core's log goes
/// to the test output with RUST_LOG (e.g. RUST_LOG=mail_core=debug … -- --nocapture).
fn servers() -> Option<Servers> {
    let _ = tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).with_test_writer().try_init();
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
    let dir = std::env::temp_dir().join(format!("mail-server-test-{}", user.split('@').next().unwrap()));
    let _ = std::fs::remove_dir_all(&dir);
    // Small header chunks, so a modest mailbox already takes several; one body worker; the
    // periodic poll far off, so what arrives must come by IDLE.
    let core = Core::with_strategy(
        &dir,
        Secrets::memory(),
        Arc::new(mail_core::sync::chunked::ChunkedNewestFirst::new(40)),
        SyncOptions { body_workers: 1, download_bodies, refresh_interval: Duration::from_secs(600), inbox_poll },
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

/// Mailpit's messages, by subject (its HTTP API, without an HTTP client crate).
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

// TODO: hangs before anything is logged (not even the core's debug lines), with nothing reaching
// Mailpit; to be investigated. Run it alone with `-- --ignored`.
#[ignore = "hangs; under investigation"]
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
