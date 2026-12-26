//! Messages to be sent later (#26) that wait in the server's Drafts, so whichever of the user's
//! computers has the app open then can send them, and none is ever sent twice.
//!
//! A message is queued here first (`outgoing.scheduled`), then goes to the server's Drafts with
//! its time as a keyword (`tags::SEND_PREFIX`), where every computer sees it. From then on it's
//! only sent by the one that has taken it off the server:
//!
//! 1. [`claim`]: mark it with a keyword of its own, wait, and read it back. Anyone else's mark
//!    there: both let go, and try again later. So one computer at most goes on.
//! 2. Keep it here (`Store::begin_taking`), then take it off the server.
//! 3. Once the server says it's gone, it's this computer's alone, and goes out like any queued
//!    message (`send_task`).
//!
//! So a message still in Drafts hasn't been sent by anyone, and a claim left behind by a
//! computer that stopped halfway can be taken over ([`CLAIM_LASTS`]). Where it can't be told
//! whether a message went (the connection was lost while the server was taking it), it's looked
//! for in Sent, and otherwise the user is asked: it's never sent again by itself.
//!
//! The computer it was written on goes first; the others wait `SyncOptions::later_others`.
//! Changing its time, editing it and "Send now" claim it the same way; the first two without the
//! wait while its time is far off ([`FAR_OFF`]).

use super::*;
use crate::store::WaitingSend;
use crate::tags;

/// A copy of a waiting message in the server's Drafts.
#[derive(Debug, Clone)]
pub struct Held {
    pub at: Address,
    /// Its keywords.
    pub marks: Vec<String>,
    /// A counter the server moves with every change of it (IMAP's CONDSTORE), if it has one.
    pub changed: Option<u64>,
}

/// What the user asks of a message waiting on the server (`Core::reschedule_send`,
/// `Core::edit_scheduled`).
pub enum LaterAsk {
    Now,
    /// At another time (Unix ms).
    At(i64),
    /// Not any more: it stays in Drafts, as a draft like any other.
    Never,
}

pub struct LaterRequest {
    /// Its Message-ID in Drafts.
    pub server_id: String,
    pub ask: LaterAsk,
    /// `Now`: its queue entry. `Never`: what the composer had of it, if it was written here.
    pub reply: tokio::sync::oneshot::Sender<Result<(Option<i64>, Option<String>)>>,
}

/// A claim older than this was left by a computer that stopped halfway.
const CLAIM_LASTS: i64 = 60 * 60;
/// Taking it is given up when it isn't off the server this long after it was claimed: well
/// before anyone else may take it over.
const TAKING_LASTS: i64 = 30 * 60;
/// With this long left before its time, no other computer is about to send it (their clocks may be
/// some minutes off): changing it needs no wait.
const FAR_OFF: i64 = 10 * 60;
/// A message this close to its time isn't put on the server any more: this computer sends it.
const TOO_LATE_MS: i64 = 30_000;
/// Overdue this long with nothing to send it through (the outgoing server refuses the sign-in):
/// the computer it was written on takes it all the same, and says it wasn't sent.
const GIVE_UP: i64 = 3 * 60 * 60;

pub(super) const MAYBE_SENT: &str = "It may have gone out all the same: the connection was lost, or Email was closed, while the server was taking it, so Email didn't send it again by itself. Look in Sent, or ask someone it went to, before you send it again.";
const LOST_TRACK: &str = "It may have gone out from another computer: it was to wait in Drafts on the server, and isn't there any more. Look in Sent, or ask someone it went to, before you send it again.";
const BUSY: &str = "Email on another of your computers is sending or changing this message just now. Try again in a minute.";
const GONE: &str = "This message isn't waiting any more: it was sent, edited or deleted on another device.";

/// Where the account's waiting messages are.
struct Places {
    service: Arc<dyn MailService>,
    drafts: String,
    sent: Option<String>,
    trash: Option<String>,
}

fn role_folder(shared: &Shared, role: FolderRole) -> Result<Option<Folder>> {
    Ok(shared.store.folders(shared.account.id)?.into_iter().find(|f| f.role == Some(role)))
}

/// `Ok(None)`: its server can't keep them (no keywords, or no Drafts), so they wait here.
fn places(shared: &Shared) -> Result<Option<Places>> {
    let raw = |role| Ok::<_, anyhow::Error>(role_folder(shared, role)?.map(|f| f.raw_name));
    let Some(drafts) = raw(FolderRole::Drafts)? else { return Ok(None) };
    // Marks go through Graph on a Microsoft account, its mail over IMAP or not.
    if shared.account.mail_graph {
        if !shared.account.graph || shared.graph.is_none() {
            return Ok(None);
        }
    } else if shared.account.graph {
        let Some(g) = &shared.graph else { return Ok(None) };
        return Ok(Some(Places {
            service: Arc::new(graph_mail::GraphService::new(shared.account.email.clone(), g.clone())),
            drafts: "drafts".into(),
            sent: Some("sentitems".into()),
            trash: None,
        }));
    } else if shared.store.accounts()?.iter().any(|a| a.id == shared.account.id && a.keywords == Some(false)) {
        return Ok(None);
    }
    Ok(Some(Places { service: shared.service.clone(), drafts, sent: raw(FolderRole::Sent)?, trash: raw(FolderRole::Trash)? }))
}

fn now_s() -> i64 {
    now_ms() / 1000
}

/// `f` on the session, given up when the server stops answering.
macro_rules! ask {
    ($conn:expr, $what:expr, $f:expr) => {{
        let activity = $conn.activity();
        imap::stall_timeout(&activity, STALL_TIMEOUT, $what, $f).await.and_then(|r| r)
    }};
}

enum Claimed {
    /// Ours alone, for as long as it's acted on at once: its copies, our mark, and the message as
    /// the server has it, with whom it goes to.
    Ours { held: Vec<Held>, mark: String, raw: Vec<u8>, recipients: Option<Vec<String>> },
    /// Someone else has it.
    Busy,
    /// It's there, but not (or not yet) to be sent.
    NotDue,
    /// It isn't in Drafts.
    Gone,
}

fn marks_of(held: &[Held]) -> Vec<String> {
    let mut all: Vec<String> = held.iter().flat_map(|h| h.marks.iter().map(|m| tags::normalize(m))).collect();
    all.sort();
    all.dedup();
    all
}

/// Claim message `id` in `drafts`: `due`, only if its time has come by then (Unix seconds);
/// else whenever it goes. `mine`: the claims this computer made and is done with, kept so that
/// one that's still there is known for ours.
async fn claim(conn: &mut dyn MailSession, drafts: &str, id: &str, due: Option<i64>, settle: Duration, mine: &mut HashSet<String>) -> Result<Claimed> {
    let held = ask!(conn, "looking for a message to send later", conn.waiting(drafts, id))?;
    if held.is_empty() {
        return Ok(Claimed::Gone);
    }
    let wanted = |marks: &[String]| tags::sends_at(marks).is_some_and(|at| due.is_none_or(|now| at <= now));
    let marks = marks_of(&held);
    if !wanted(&marks) {
        return Ok(Claimed::NotDue);
    }
    let claims: Vec<String> = marks.into_iter().filter(|m| m.starts_with(tags::SENDING_PREFIX)).collect();
    let left = |m: &String| mine.contains(m) || tags::claim_time(m).is_none_or(|t| t + CLAIM_LASTS <= now_s());
    if !claims.iter().all(left) {
        return Ok(Claimed::Busy);
    }
    if !claims.is_empty() {
        tracing::info!("a message to send later was left claimed: taken over");
        ask!(conn, "taking over a message to send later", conn.mark_waiting(drafts, &held, &[], &claims))?;
        // (Its change counters have moved: read again next time.)
        return Ok(Claimed::Busy);
    }
    let mark = tags::claim_keyword(now_s(), &crate::compose::random_id());
    mine.insert(mark.clone());
    let r = claimed(conn, drafts, id, &held, &mark, settle, wanted).await;
    if !matches!(r, Ok(Claimed::Ours { .. })) {
        // Let go of it, whatever happened. Looked at again after a moment: Graph keeps a message's
        // marks as one text, so another computer letting go of its own just then may have written
        // ours back. (One that stays all the same is in `mine`: it goes at our next try, or is
        // taken over in an hour.)
        for _ in 0..3 {
            let Ok(held) = ask!(conn, "letting go of a message to send later", conn.waiting(drafts, id)) else { break };
            let ours: Vec<Held> = held.into_iter().filter(|h| h.marks.iter().any(|m| tags::normalize(m) == mark)).collect();
            if ours.is_empty() || ask!(conn, "letting go of a message to send later", conn.mark_waiting(drafts, &ours, &[], std::slice::from_ref(&mark))).is_err() {
                break;
            }
            tokio::time::sleep(settle / 4 + settle.mul_f64(random_part() / 2.0)).await;
        }
    }
    r
}

async fn claimed(conn: &mut dyn MailSession, drafts: &str, id: &str, held: &[Held], mark: &str, settle: Duration, wanted: impl Fn(&[String]) -> bool) -> Result<Claimed> {
    ask!(conn, "claiming a message to send later", conn.mark_waiting(drafts, held, &[mark.to_string()], &[]))?;
    // Read before the wait, so nothing slow comes between the last look and taking it.
    let Some((raw, recipients)) = ask!(conn, "reading a message to send later", conn.read_waiting(drafts, &held[0]))? else {
        return Ok(Claimed::Gone);
    };
    // Whoever claimed it at the same moment has marked it by now, and both see both marks. (Some
    // servers show another connection's changes only after a moment.)
    tokio::time::sleep(settle).await;
    let now = ask!(conn, "claiming a message to send later", conn.waiting(drafts, id))?;
    if now.is_empty() {
        return Ok(Claimed::Gone);
    }
    let all = marks_of(&now);
    let claims: Vec<&String> = all.iter().filter(|m| m.starts_with(tags::SENDING_PREFIX)).collect();
    if claims != [mark] {
        return Ok(Claimed::Busy);
    }
    if !wanted(&all) {
        return Ok(Claimed::NotDue);
    }
    Ok(Claimed::Ours { held: now, mark: mark.to_string(), raw, recipients })
}

/// From 0 to 1, so that computers that got in each other's way try again at different moments.
fn random_part() -> f64 {
    u32::from_str_radix(&crate::compose::random_id()[..6], 16).unwrap_or(0) as f64 / 0xff_ffff as f64
}

#[derive(Debug, PartialEq)]
enum Took {
    /// This computer sends it now: its queue entry.
    Ours(i64),
    Busy,
    NotDue,
    /// Sent, deleted or edited elsewhere.
    Gone,
}

/// Take message `id` off the server to send it from here (see the module).
async fn take(shared: &Shared, conn: &mut dyn MailSession, p: &Places, id: &str, due: Option<i64>, mine: &mut HashSet<String>) -> Result<Took> {
    let store = &shared.store;
    let (held, mark, raw, recipients) = match claim(conn, &p.drafts, id, due, shared.options.later_settle, mine).await? {
        Claimed::Ours { held, mark, raw, recipients } => (held, mark, raw, recipients),
        Claimed::Busy => return Ok(Took::Busy),
        Claimed::NotDue => return Ok(Took::NotDue),
        Claimed::Gone => return Ok(Took::Gone),
    };
    let (raw, recipients) = crate::compose::from_waiting(&raw, id, recipients);
    let reply_to = crate::mime::parse_header_block(&raw).in_reply_to;
    let reply_to = reply_to.as_deref().and_then(|r| r.split_whitespace().next()).map(|r| r.trim_matches(['<', '>']));
    let kept = store.begin_taking(shared.account.id, id, &shared.account.email, &raw, &recipients, &mark, now_ms(), reply_to)?;
    let Some(row) = kept else {
        // Deleted here while this was under way.
        ask!(conn, "letting go of a message to send later", conn.mark_waiting(&p.drafts, &held, &[], std::slice::from_ref(&mark)))?;
        return Ok(Took::Gone);
    };
    let removed = ask!(conn, "taking a message to send later off the server", conn.remove_waiting(&p.drafts, p.trash.as_deref(), &held))?;
    if !removed {
        // The server says it was gone before: someone else's.
        store.not_taken(row)?;
        return Ok(Took::Gone);
    }
    finish_taking(shared, conn, p, row, id).await
}

/// It was asked off the server: once it's gone from there, it's ours to send.
async fn finish_taking(shared: &Shared, conn: &mut dyn MailSession, p: &Places, row: i64, id: &str) -> Result<Took> {
    if !ask!(conn, "taking a message to send later off the server", conn.waiting(&p.drafts, id))?.is_empty() {
        return Err(anyhow::anyhow!("a message to send later is still in Drafts on the server after it was removed"));
    }
    // (Someone sent it all the same: from a phone's Drafts, say.)
    if in_sent(conn, p, id).await? {
        tracing::info!(id = row, "a message to send later is in Sent already");
        gone(shared, id)?;
        return Ok(Took::Gone);
    }
    shared.store.taken(row, now_ms())?;
    shared.sender.notify_one();
    Ok(Took::Ours(row))
}

/// Taking one was interrupted (the connection, a quit): what came of it.
async fn resume_taking(shared: &Shared, conn: &mut dyn MailSession, p: &Places, w: &WaitingSend, mine: &mut HashSet<String>) -> Result<()> {
    let (Some(id), Some(mark)) = (&w.server_id, &w.claim) else { return shared.store.not_taken(w.id) };
    let age = now_s() - tags::claim_time(mark).unwrap_or(0);
    mine.insert(mark.clone());
    let held = ask!(conn, "looking for a message to send later", conn.waiting(&p.drafts, id))?;
    if held.is_empty() {
        // Ours, as nobody else takes it over this soon. Later than that, someone may have.
        if age < CLAIM_LASTS {
            finish_taking(shared, conn, p, w.id, id).await?;
        } else if in_sent(conn, p, id).await? {
            gone(shared, id)?;
        } else {
            lost(shared, w.id)?;
        }
        return Ok(());
    }
    let claims: Vec<String> = marks_of(&held).into_iter().filter(|m| m.starts_with(tags::SENDING_PREFIX)).collect();
    if age < TAKING_LASTS && claims == [mark.clone()] {
        if ask!(conn, "taking a message to send later off the server", conn.remove_waiting(&p.drafts, p.trash.as_deref(), &held))? {
            finish_taking(shared, conn, p, w.id, id).await?;
        }
        return Ok(());
    }
    // Still there, so not sent: it starts over (our claim goes with the next one).
    shared.store.not_taken(w.id)
}

async fn in_sent(conn: &mut dyn MailSession, p: &Places, id: &str) -> Result<bool> {
    let Some(sent) = &p.sent else { return Ok(false) };
    ask!(conn, "looking in Sent", conn.has_message(sent, crate::compose::sent_id(id)))
}

/// Whether a message that may have gone out is in Sent on the server.
pub(super) async fn was_sent(shared: &Shared, raw: &[u8]) -> Result<bool> {
    let Some(id) = crate::mime::parse_header_block(raw).message_id else { return Ok(false) };
    let Some(sent) = role_folder(shared, FolderRole::Sent)? else { return Ok(false) };
    let mut conn = shared.service.connect().await?;
    let found = ask!(conn, "looking in Sent", conn.has_message(&sent.raw_name, &id));
    conn.logout().await;
    found
}

fn changed(shared: &Shared, folder_ids: Vec<i64>) {
    if !folder_ids.is_empty() {
        shared.emit(CoreEvent::MessagesChanged { folder_ids });
    }
    shared.emit(CoreEvent::FoldersChanged { account_id: shared.account.id });
}

/// It isn't in the server's Drafts any more: nothing of it waits here, and Drafts and Sent show
/// what became of it at their next sync.
fn gone(shared: &Shared, id: &str) -> Result<()> {
    shared.store.forget_waiting(shared.account.id, id)?;
    let folders = shared.store.drop_waiting_copy(shared.account.id, id)?;
    changed(shared, folders);
    refresh(shared, &[FolderRole::Drafts, FolderRole::Sent])
}

fn refresh(shared: &Shared, roles: &[FolderRole]) -> Result<()> {
    for &role in roles {
        if let Some(f) = role_folder(shared, role)? {
            let _ = shared.urgent.send(Job::Refresh(f.id));
        }
    }
    Ok(())
}

/// Where it went can't be told: the user is asked, as for one that couldn't be sent.
fn lost(shared: &Shared, row: i64) -> Result<()> {
    shared.store.lost_track(row, LOST_TRACK)?;
    if let Some(copy) = shared.store.local_copy_of(row)? {
        let mut folders = shared.store.message_folder_ids(copy)?;
        folders.extend(role_folder(shared, FolderRole::Drafts)?.map(|f| f.id));
        changed(shared, folders);
    }
    shared.emit(CoreEvent::SendFailed { account_id: shared.account.id, id: row, message: LOST_TRACK.into() });
    Ok(())
}

/// Put a message written here in the server's Drafts, with its time. Safe to repeat: one that
/// may have got there before is looked for first.
async fn upload(shared: &Shared, conn: &mut dyn MailSession, p: &Places, w: &WaitingSend) -> Result<()> {
    let store = &shared.store;
    let tried = w.server == 1;
    if !tried && !ask!(conn, "opening Drafts", conn.holds_waiting(&p.drafts))? {
        tracing::info!(id = w.id, "this server can't keep a message to send later: it waits here");
        return store.waiting_stays_here(w.id);
    }
    let raw = store.outgoing_raw(w.id)?.unwrap_or_default();
    let Some(sent_id) = crate::mime::parse_header_block(&raw).message_id else { return store.waiting_stays_here(w.id) };
    if !tried && raw.len() > crate::DRAFT_UPLOAD_MAX {
        tracing::info!(id = w.id, bytes = raw.len(), "a message this large waits here");
        return store.waiting_stays_here(w.id);
    }
    let mut id = w.server_id.clone().unwrap_or_else(|| crate::compose::waiting_id(&sent_id));
    let Some((raw, recipients, at)) = store.begin_waiting_upload(w.id, &id, now_ms() + TOO_LATE_MS)? else { return Ok(()) };
    let mark = tags::send_keyword(at / 1000);
    let mut held = if tried { ask!(conn, "looking for a message to send later", conn.waiting(&p.drafts, &id))? } else { Vec::new() };
    if held.is_empty() {
        if tried {
            // It got there, perhaps, and was sent from another computer.
            if in_sent(conn, p, &id).await? {
                return gone(shared, &id);
            }
            if at <= now_ms() {
                return lost(shared, w.id);
            }
        }
        let body = crate::compose::to_wait(&raw, &sent_id, &recipients);
        match ask!(conn, "saving a message to send later", conn.put_waiting(&p.drafts, &body, &mark)) {
            Ok(Some(given)) => {
                store.waiting_given(w.id, &given)?;
                id = given;
            }
            Ok(None) => {}
            Err(e) if is_rejection(&e) => {
                tracing::info!(id = w.id, "the server didn't take a message to send later, so it waits here: {}", crate::imap::readable(&e));
                return store.waiting_stays_here(w.id);
            }
            Err(e) => return Err(e),
        }
        held = ask!(conn, "looking for a message to send later", conn.waiting(&p.drafts, &id))?;
        if held.is_empty() {
            return Err(anyhow::anyhow!("a message to send later isn't in Drafts on the server after it was saved there"));
        }
    }
    if tags::sends_at(&marks_of(&held)).is_none() {
        // (Graph adds the mark after the message.)
        ask!(conn, "saving a message to send later", conn.mark_waiting(&p.drafts, &held, std::slice::from_ref(&mark), &[]))?;
        held = ask!(conn, "looking for a message to send later", conn.waiting(&p.drafts, &id))?;
        if tags::sends_at(&marks_of(&held)).is_none() {
            // Taken but dropped. Without the mark nobody sends it from there; off it goes.
            ask!(conn, "taking a message to send later off the server", conn.remove_waiting(&p.drafts, p.trash.as_deref(), &held))?;
            if ask!(conn, "looking for a message to send later", conn.waiting(&p.drafts, &id))?.is_empty() {
                tracing::info!(id = w.id, "this server drops the mark of a message to send later: it waits here");
                store.waiting_stays_here(w.id)?;
            }
            return Ok(());
        }
    }
    store.waiting_uploaded(w.id)?;
    tracing::info!(id = w.id, "a message to send later waits on the server");
    refresh(shared, &[FolderRole::Drafts])?;
    shared.graph_refresh.notify_one();
    Ok(())
}

/// Whether mail can go out now: checked before one is taken off the server, so a computer that
/// couldn't send it leaves it for another.
async fn can_send(shared: &Shared) -> Result<()> {
    if let (true, Some(g)) = (shared.account.mail_graph, &shared.graph) {
        return g.check().await;
    }
    let mut mailer = None;
    match mailer_for(shared, &mut mailer).await? {
        Some(m) => m.ready().await.map_err(|e| anyhow::anyhow!("{e}")),
        None => Err(anyhow::anyhow!("no outgoing (SMTP) server is set for this account")),
    }
}

/// What the later task remembers between rounds.
struct Later {
    /// Our claims that may still be there.
    mine: HashSet<String>,
    /// By Message-ID (or queue entry): how often it didn't work, and when to try again (ms).
    tries: HashMap<String, (u32, i64)>,
    /// Added to the wait for another computer's messages, so two of them don't try at once.
    apart: i64,
}

impl Later {
    fn may_try(&self, key: &str) -> bool {
        self.tries.get(key).is_none_or(|t| t.1 <= now_ms())
    }

    fn failed(&mut self, key: &str) {
        let t = self.tries.entry(key.to_string()).or_default();
        t.0 += 1;
        t.1 = now_ms() + ((5_000i64 << t.0.min(6)) as f64 * (0.5 + random_part())) as i64;
    }
}

/// See to the account's messages to be sent later, for as long as it runs: put those written here
/// on the server, take those that are due, and do what the user asks of one.
pub(super) async fn later_task(shared: Arc<Shared>, mut asks: mpsc::UnboundedReceiver<LaterRequest>) {
    folders_taken_over(&shared).await;
    let mut woke = imap::wake_watch();
    let apart = (shared.options.later_others.as_secs_f64() / 4.0 * random_part()) as i64;
    let mut later = Later { mine: HashSet::new(), tries: HashMap::new(), apart };
    loop {
        let mut wait = Duration::from_secs(30);
        if !shared.auth_failed.load(std::sync::atomic::Ordering::SeqCst) {
            match round(&shared, &mut later).await {
                Ok(w) => wait = w,
                Err(e) => tracing::warn!("messages to send later: {}", crate::imap::readable(&e)),
            }
        }
        tokio::select! {
            ask = asks.recv() => {
                let Some(LaterRequest { server_id, ask, reply }) = ask else { return };
                let _ = reply.send(answer(&shared, &mut later, &server_id, ask).await);
            }
            _ = tokio::time::sleep(wait) => {}
            _ = woke.changed() => {}
            _ = shared.new_headers.notified() => {}
            _ = shared.later.notified() => {}
        }
    }
}

/// Everything there's to do now. How long until there may be more.
async fn round(shared: &Shared, later: &mut Later) -> Result<Duration> {
    let store = &shared.store;
    let account_id = shared.account.id;
    let waiting = store.waiting_sends(account_id)?;
    let tagged = store.tagged_sends(account_id)?;
    if waiting.is_empty() && tagged.is_empty() {
        later.tries.clear();
        return Ok(Duration::from_secs(30));
    }
    store.forget_gone_waiting(account_id)?;
    let now = now_ms();
    let mut next = now + 30_000;
    // On the server from here: those interrupted, thrown away, or still to go there.
    let mut work: Vec<&WaitingSend> = Vec::new();
    for w in &waiting {
        let at = match (w.state, w.server) {
            (1, 2) => continue,
            (1, 0) => w.upload_at.unwrap_or(now),
            _ => now,
        };
        if at > now {
            next = next.min(at);
        } else if later.may_try(&w.id.to_string()) {
            work.push(w);
        }
    }
    // Due: ours at once, another computer's after giving that a chance.
    let mut due: Vec<(String, i64, bool)> = tagged;
    due.extend(waiting.iter().filter(|w| w.state == 1 && w.server == 2 && w.local).filter_map(|w| Some((w.server_id.clone()?, w.not_before / 1000, true))));
    let others = shared.options.later_others.as_secs() as i64 + later.apart;
    due.retain(|(id, at, own)| {
        let from = (at + if *own { 0 } else { others }) * 1000;
        if from > now {
            next = next.min(from);
        }
        from <= now && later.may_try(id)
    });
    if work.is_empty() && due.is_empty() {
        return Ok(Duration::from_millis((next - now).clamp(200, 30_000) as u64));
    }
    let Some(p) = places(shared)? else {
        for w in work.iter().filter(|w| w.state == 1 && w.server == 0) {
            store.waiting_stays_here(w.id)?;
        }
        shared.sender.notify_one();
        return Ok(Duration::from_secs(30));
    };
    let mut conn = match p.service.connect().await {
        Ok(c) => c,
        Err(e) => {
            for w in &work {
                later.failed(&w.id.to_string());
            }
            for d in &due {
                later.failed(&d.0);
            }
            return Err(e);
        }
    };
    for w in work {
        let r = match w.state {
            1 => upload(shared, conn.as_mut(), &p, w).await,
            3 => resume_taking(shared, conn.as_mut(), &p, w, &mut later.mine).await,
            _ => throw_away(shared, conn.as_mut(), &p, w, &mut later.mine).await,
        };
        match r {
            Ok(()) => drop(later.tries.remove(&w.id.to_string())),
            Err(e) => {
                tracing::warn!(id = w.id, "a message to send later: {}", crate::imap::readable(&e));
                later.failed(&w.id.to_string());
            }
        }
    }
    if !due.is_empty() {
        let ready = can_send(shared).await;
        for (id, at, own) in due {
            if let Err(e) = &ready
                && !(own && at + GIVE_UP < now_s())
            {
                tracing::info!("a message to send later is due, and can't be sent from here now: {}", crate::imap::readable(e));
                later.failed(&id);
                continue;
            }
            match take(shared, conn.as_mut(), &p, &id, Some(now_s()), &mut later.mine).await {
                Ok(Took::Ours(row)) => {
                    tracing::info!(id = row, "a message to send later is due: taken off the server, sent from here");
                    later.tries.remove(&id);
                }
                Ok(Took::Gone) => {
                    later.failed(&id);
                    gone(shared, &id)?;
                }
                // Changed elsewhere: as the server has it, at the next sync.
                Ok(Took::NotDue) => {
                    later.failed(&id);
                    refresh(shared, &[FolderRole::Drafts])?;
                    shared.graph_refresh.notify_one();
                }
                Ok(Took::Busy) => later.failed(&id),
                Err(e) => {
                    tracing::warn!("a message to send later: {}", crate::imap::readable(&e));
                    later.failed(&id);
                }
            }
        }
    }
    conn.logout().await;
    shared.sender.notify_one();
    Ok(Duration::from_secs(1))
}

/// One deleted here before the server's copy was known here: off the server too.
async fn throw_away(shared: &Shared, conn: &mut dyn MailSession, p: &Places, w: &WaitingSend, mine: &mut HashSet<String>) -> Result<()> {
    if let Some(id) = &w.server_id {
        match claim(conn, &p.drafts, id, None, Duration::ZERO, mine).await? {
            Claimed::Ours { held, .. } => {
                ask!(conn, "taking a message to send later off the server", conn.remove_waiting(&p.drafts, p.trash.as_deref(), &held))?;
            }
            Claimed::Busy => return Err(anyhow::anyhow!("another computer has it")),
            Claimed::NotDue | Claimed::Gone => {}
        }
        shared.store.forget_waiting(shared.account.id, id)?;
        refresh(shared, &[FolderRole::Drafts])?;
    }
    Ok(())
}

/// Do what the user asked of message `id`.
async fn answer(shared: &Shared, later: &mut Later, id: &str, what: LaterAsk) -> Result<(Option<i64>, Option<String>)> {
    let offline = |e: anyhow::Error| anyhow::anyhow!("Couldn't reach the mail server, so nothing changed. Check your connection and try again. ({})", crate::imap::readable(&e));
    let p = places(shared)?.ok_or_else(|| anyhow::anyhow!(GONE))?;
    if matches!(what, LaterAsk::Now) {
        can_send(shared).await.map_err(|e| anyhow::anyhow!("It can't be sent from here now, so it still waits for its time: {}", crate::imap::readable(&e)))?;
    }
    let mut conn = p.service.connect().await.map_err(offline)?;
    // One that may not have got there yet: settled first.
    for w in shared.store.waiting_sends(shared.account.id)?.iter().filter(|w| w.state == 1 && w.server == 1 && w.server_id.as_deref() == Some(id)) {
        upload(shared, conn.as_mut(), &p, w).await.map_err(offline)?;
    }
    let r = answered(shared, conn.as_mut(), &p, later, id, what).await;
    conn.logout().await;
    later.tries.remove(id);
    r.map_err(|e| if e.is::<Said>() { e } else { offline(e) })
}

/// An answer for the user as it is.
#[derive(Debug)]
struct Said(&'static str);

impl std::fmt::Display for Said {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Said {}

async fn answered(shared: &Shared, conn: &mut dyn MailSession, p: &Places, later: &mut Later, id: &str, what: LaterAsk) -> Result<(Option<i64>, Option<String>)> {
    let store = &shared.store;
    let account_id = shared.account.id;
    let gone_now = || -> anyhow::Error {
        let _ = gone(shared, id);
        Said(GONE).into()
    };
    if matches!(what, LaterAsk::Now) {
        return match take(shared, conn, p, id, None, &mut later.mine).await? {
            Took::Ours(row) => Ok((Some(row), None)),
            Took::Busy => Err(Said(BUSY).into()),
            Took::NotDue | Took::Gone => Err(gone_now()),
        };
    }
    // Another computer sends it only after a wait of its own (`claimed`), and by then sees our
    // claim, or that it isn't to be sent as it was. So the wait here is only for one that's about
    // to go, or may be.
    let far_off = store.waiting_time(account_id, id)?.is_some_and(|at| at - now_s() > FAR_OFF);
    let settle = if far_off { Duration::ZERO } else { shared.options.later_settle };
    let held = match claim(conn, &p.drafts, id, None, settle, &mut later.mine).await? {
        Claimed::Ours { held, .. } => held,
        Claimed::Busy => return Err(Said(BUSY).into()),
        Claimed::NotDue | Claimed::Gone => return Err(gone_now()),
    };
    let new = match what {
        LaterAsk::At(ms) => Some(ms),
        _ => None,
    };
    let keyword = new.map(|ms| tags::send_keyword(ms / 1000));
    let off: Vec<String> = marks_of(&held).into_iter().filter(|m| tags::is_send_mark(m) && Some(m) != keyword.as_ref()).collect();
    if let Some(k) = &keyword {
        // The new time first: a connection lost between the two leaves it to be sent at the later
        // of them, never unscheduled without a word.
        ask!(conn, "changing when a message is sent", conn.mark_waiting(&p.drafts, &held, std::slice::from_ref(k), &[]))?;
        // (Not added to one that something else changed just then: it keeps its time.)
        let held = ask!(conn, "changing when a message is sent", conn.waiting(&p.drafts, id))?;
        if held.is_empty() || !held.iter().all(|h| h.marks.contains(k)) {
            return Err(Said(BUSY).into());
        }
        ask!(conn, "changing when a message is sent", conn.mark_waiting(&p.drafts, &held, &[], &off))?;
    } else {
        ask!(conn, "changing when a message is sent", conn.mark_waiting(&p.drafts, &held, &[], &off))?;
    }
    // As it should be there now, or the user hears of it. (Looked at again: some servers show a
    // change only after a moment.)
    let mut looks = 0;
    loop {
        let now = marks_of(&ask!(conn, "changing when a message is sent", conn.waiting(&p.drafts, id))?);
        if now.iter().filter(|m| tags::send_time(m).is_some()).eq(keyword.as_ref()) {
            break;
        }
        looks += 1;
        if looks == 4 {
            return Err(Said(BUSY).into());
        }
        tokio::time::sleep(shared.options.later_settle / 3).await;
    }
    let folders = store.set_waiting_time(account_id, id, new)?;
    let draft = if new.is_none() { store.stop_waiting(account_id, id)? } else { None };
    changed(shared, folders);
    shared.graph_refresh.notify_one();
    Ok((None, draft))
}

#[cfg(test)]
#[path = "later_tests.rs"]
mod tests;
