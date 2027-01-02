//! IMAP connection handling: TLS, authentication, folder listing and fetch-response parsing.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use async_imap::types::{Fetch, Flag, NameAttribute};
use futures::TryStreamExt;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore, pki_types::ServerName};

use crate::mime;
use crate::model::{FolderRole, flags};
use crate::store::{HeaderRecord, ListedFolder};

pub type Session = async_imap::Session<Tracked<Box<dyn Wire>>>;

/// What a session is spoken over: TLS, or TLS with compression in it (`compressed`).
pub trait Wire: AsyncRead + AsyncWrite + Unpin + Send + std::fmt::Debug {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + std::fmt::Debug> Wire for T {}

/// When data last moved on a connection, in either direction. Timeouts are based on this
/// (no progress for N seconds) rather than on total duration, so a large download on a slow
/// link isn't cut off while it's still arriving.
#[derive(Debug, Clone, Default)]
pub struct Activity(Arc<AtomicU64>);

fn now_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

impl Activity {
    pub fn touch(&self) {
        self.0.store(now_ms(), Ordering::Relaxed);
    }

    pub fn idle_for(&self) -> Duration {
        Duration::from_millis(now_ms().saturating_sub(self.0.load(Ordering::Relaxed)))
    }
}

/// A stream that records [`Activity`] on every read or write that moves bytes.
#[derive(Debug)]
pub struct Tracked<S> {
    inner: S,
    activity: Activity,
}

impl<S: AsyncRead + Unpin> AsyncRead for Tracked<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        if matches!(r, Poll::Ready(Ok(()))) && buf.filled().len() > before {
            self.activity.touch();
        }
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Tracked<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, data: &[u8]) -> Poll<std::io::Result<usize>> {
        let r = Pin::new(&mut self.inner).poll_write(cx, data);
        if matches!(r, Poll::Ready(Ok(n)) if n > 0) {
            self.activity.touch();
        }
        r
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Bumped when the computer wakes from sleep. Connections made before are dead even if the OS
/// hasn't noticed yet, and the stall timer can't tell (its clock stops during sleep, so the
/// sleep doesn't count as silence): `stall_timeout` gives up on them at once instead.
fn wake_signal() -> &'static tokio::sync::watch::Sender<u64> {
    static WAKE: std::sync::OnceLock<tokio::sync::watch::Sender<u64>> = std::sync::OnceLock::new();
    WAKE.get_or_init(|| tokio::sync::watch::channel(0).0)
}

/// Changes when the computer wakes from sleep (for waits outside `stall_timeout`, like IDLE).
pub fn wake_watch() -> tokio::sync::watch::Receiver<u64> {
    wake_signal().subscribe()
}

/// The computer woke: every connection made before is given up on.
pub fn woke() {
    wake_signal().send_modify(|g| *g += 1);
}

/// Watch for sleep: the wall clock keeps running while the computer sleeps, the monotonic
/// clock doesn't (macOS and Linux alike), so a sleep shows up as the wall clock jumping ahead.
/// Call from inside the runtime; only the first call starts the watcher.
pub fn spawn_wake_detector() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        tokio::spawn(async {
            let mut wall = std::time::SystemTime::now();
            let mut mono = std::time::Instant::now();
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let (w, m) = (std::time::SystemTime::now(), std::time::Instant::now());
                let (dw, dm) = (w.duration_since(wall).unwrap_or_default(), m - mono);
                if dw > dm + Duration::from_secs(20) {
                    tracing::info!(slept_s = (dw - dm).as_secs(), "woke from sleep; reconnecting");
                    woke();
                }
                (wall, mono) = (w, m);
            }
        });
    });
}

/// Run `fut`, failing if the connection goes `limit` without moving any data, or as soon as
/// the computer wakes from sleep. The outer `Result` is the stall; the inner value is whatever
/// `fut` produced.
pub async fn stall_timeout<T>(
    activity: &Activity,
    limit: Duration,
    what: &str,
    fut: impl std::future::Future<Output = T>,
) -> Result<T> {
    activity.touch();
    let mut woke = wake_signal().subscribe();
    tokio::pin!(fut);
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            r = &mut fut => return Ok(r),
            _ = woke.changed() => return Err(disconnected(format!("the computer slept while {what}; reconnecting"))),
            _ = tick.tick() => {
                if activity.idle_for() > limit {
                    return Err(disconnected(format!("no data from the server for {}s while {what}; connection stalled", limit.as_secs())));
                }
            }
        }
    }
}

/// The server rejected our credentials (as opposed to a network or protocol failure).
#[derive(Debug)]
pub struct AuthFailed(pub String);

impl std::fmt::Display for AuthFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The server rejected the password: {}", self.0)
    }
}

impl std::error::Error for AuthFailed {}

pub fn is_auth_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| c.is::<AuthFailed>())
}

/// The connection broke or couldn't be made (no network, a reset, a stall, the computer slept):
/// a reconnect fixes it, so it isn't shown as an error.
#[derive(Debug)]
pub struct Disconnected(pub String);

impl std::fmt::Display for Disconnected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Disconnected {}

pub fn disconnected(message: String) -> anyhow::Error {
    Disconnected(message).into()
}

/// A network failure rather than something the server or the settings got wrong: retry
/// quietly. I/O errors count, except the ones that mean bad data or a refused certificate
/// (TLS reports those as `InvalidData`).
pub fn is_network_error(e: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    e.chain().any(|c| {
        c.is::<Disconnected>()
            || c.downcast_ref::<std::io::Error>().is_some_and(|io| {
                !matches!(io.kind(), ErrorKind::InvalidData | ErrorKind::InvalidInput | ErrorKind::PermissionDenied | ErrorKind::Unsupported)
            })
    })
}

/// The server refused the sign-in for a temporary reason (too many simultaneous connections,
/// bandwidth limits), not because of the credentials. Retry later; don't ask for a password.
#[derive(Debug)]
pub struct ConnectionLimit(pub String);

impl ConnectionLimit {
    /// Exchange's "User is authenticated but not connected": the sign-in was accepted but the
    /// mailbox wasn't opened. A moment's refusal while other connections sign in, or for good
    /// while a new mailbox isn't ready for IMAP or IMAP is off for it: not a connection limit.
    pub fn is_not_opened(&self) -> bool {
        self.0.to_ascii_lowercase().contains("authenticated but not connected")
    }
}

impl std::fmt::Display for ConnectionLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.is_not_opened() {
            return write!(
                f,
                "Microsoft's mail server accepted the sign-in but didn't open the mailbox; retrying. \
                 If this goes on, IMAP may be turned off for it (Outlook.com: Settings › Mail › Forwarding \
                 and IMAP; work or school: the administrator). Server said: {}",
                self.0
            );
        }
        write!(
            f,
            "Too many simultaneous connections to this account. Other mail apps or devices are using \
             the server's connection limit (Gmail allows 15 per account); retrying. Server said: {}",
            self.0
        )
    }
}

impl std::error::Error for ConnectionLimit {}

pub fn is_limit_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| c.is::<ConnectionLimit>())
}

/// Exchange accepted the sign-in but didn't open the mailbox (`ConnectionLimit::is_not_opened`).
pub fn is_not_opened_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| c.downcast_ref::<ConnectionLimit>().is_some_and(ConnectionLimit::is_not_opened))
}

/// Classify a refused sign-in. Temporary refusals are recognized by RFC 5530 response codes and
/// Gmail's wording; everything else is treated as a credentials problem.
pub fn classify_sign_in_refusal(message: &str) -> anyhow::Error {
    let m = message.to_ascii_lowercase();
    let temporary = [
        "too many simultaneous",
        "too many connections",
        "maximum number of connections",
        "connection limit",
        "[limit]",
        "[unavailable]",
        "[inuse]",
        "[overquota]",
        "bandwidth",
        "try again later",
        // Exchange Online, when several connections sign in at once with the same token: the
        // sign-in was fine, a retry shortly after connects.
        "authenticated but not connected",
    ];
    if temporary.iter().any(|t| m.contains(t)) {
        ConnectionLimit(message.trim().to_string()).into()
    } else {
        AuthFailed(message.trim().to_string()).into()
    }
}

fn auth_error(e: async_imap::error::Error) -> anyhow::Error {
    match e {
        async_imap::error::Error::No(m) | async_imap::error::Error::Bad(m) => classify_sign_in_refusal(&m),
        other => anyhow!("sign-in failed: {other}"),
    }
}

/// Header fields fetched during header sync. Content-Type lets us guess attachments early.
pub const HEADER_FIELDS: &str =
    "FROM TO CC SUBJECT DATE MESSAGE-ID REFERENCES IN-REPLY-TO CONTENT-TYPE X-MICROSOFT-ORIGINAL-MESSAGE-ID";

#[derive(Clone)]
pub enum Credentials {
    Password(String),
    /// OAuth2 access token, used with SASL XOAUTH2 (Gmail, Outlook).
    OAuth2 { access_token: String },
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Credentials::Password(_) => "Password(..)",
            Credentials::OAuth2 { .. } => "OAuth2(..)",
        })
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub credentials: Credentials,
}

#[derive(Debug, Clone, Default)]
pub struct Caps {
    pub gmail: bool,
    pub condstore: bool,
    pub qresync: bool,
    pub idle: bool,
    pub special_use: bool,
    /// RFC 8474: stable server-assigned EMAILID per message, shared by its copies.
    pub objectid: bool,
    /// RFC 6851 MOVE; without it a move is COPY + \Deleted + expunge.
    pub move_ext: bool,
    /// RFC 4315: UID EXPUNGE removes only the given messages.
    pub uidplus: bool,
    /// RFC 4978: the connection can be compressed, as `connect` then does.
    pub compress: bool,
    /// Microsoft Exchange (Office 365, Outlook.com), by its greeting: it lists its calendars,
    /// contacts, tasks and such as folders too, leaving only the mail ones subscribed.
    pub exchange: bool,
}

pub struct Connection {
    pub session: Session,
    pub caps: Caps,
    /// Currently selected mailbox (raw name), to avoid redundant SELECTs.
    pub selected: Option<String>,
    pub activity: Activity,
}

/// Pick rustls's crypto backend once for the process. Two are compiled in (aws-lc-rs, ours;
/// ring, via lettre), and with more than one rustls won't choose: `ClientConfig::builder()`
/// panics. Call before any TLS (IMAP here, SMTP in `smtp::send`).
pub fn ensure_crypto_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // Err only if something already installed one: fine either way.
        let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

pub(crate) fn tls_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            ensure_crypto_provider();
            let mut roots = RootCertStore::empty();
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(cert);
            }
            Arc::new(ClientConfig::builder().with_root_certificates(roots).with_no_client_auth())
        })
        .clone()
}

struct XOAuth2 {
    user: String,
    token: String,
}

impl async_imap::Authenticator for XOAuth2 {
    type Response = String;
    fn process(&mut self, _challenge: &[u8]) -> String {
        format!("user={}\x01auth=Bearer {}\x01\x01", self.user, self.token)
    }
}

/// Giving up on a connection attempt (DNS, TCP, TLS, greeting, login) after this long.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

pub async fn connect(cfg: &ServerConfig) -> Result<Connection> {
    tokio::time::timeout(CONNECT_TIMEOUT, connect_inner(cfg))
        .await
        .map_err(|_| disconnected(format!("connecting to {} timed out after {}s", cfg.host, CONNECT_TIMEOUT.as_secs())))?
}

/// Servers that offered compression and then refused it: not asked again until the app starts
/// anew.
fn compression_refused() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static REFUSED: OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    REFUSED.get_or_init(Default::default)
}

/// The session with everything after this compressed both ways (COMPRESS=DEFLATE, RFC 4978):
/// headers and text take a fraction of the bytes. None when the server refuses, which leaves
/// the connection unusable here (async-imap keeps it): connect again without.
async fn compressed(session: Session, activity: &Activity, host: &str) -> Result<Option<Session>> {
    let activity = activity.clone();
    match session.compress(move |stream| Tracked { inner: Box::new(stream) as Box<dyn Wire>, activity }).await {
        Ok(session) => Ok(Some(session)),
        Err(e @ (async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_))) => {
            tracing::info!(host, "compression refused; connecting without it: {e}");
            compression_refused().lock().unwrap().insert(host.to_string());
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

async fn connect_inner(cfg: &ServerConfig) -> Result<Connection> {
    // (Twice at most: a server that refuses compression isn't asked the second time.)
    loop {
        if let Some(c) = connect_once(cfg).await? {
            return Ok(c);
        }
    }
}

/// Connects and signs in; None when the server refused the compression it offers.
async fn connect_once(cfg: &ServerConfig) -> Result<Option<Connection>> {
    let tcp = crate::net::connect(&cfg.host, cfg.port)
        .await
        .with_context(|| format!("connecting to {}:{}", cfg.host, cfg.port))?;
    tcp.set_nodelay(true)?;
    // Let the OS probe idle connections (IDLE can sit silent for minutes): a peer that's gone
    // (network change, sleep) then errors within about a minute instead of hanging.
    let keepalive = socket2::TcpKeepalive::new().with_time(Duration::from_secs(60)).with_interval(Duration::from_secs(15));
    socket2::SockRef::from(&tcp).set_tcp_keepalive(&keepalive)?;
    let server_name = ServerName::try_from(cfg.host.clone())?;
    let tls = TlsConnector::from(tls_config()).connect(server_name, tcp).await?;

    let activity = Activity::default();
    activity.touch();
    let mut client = async_imap::Client::new(Tracked { inner: Box::new(tls) as Box<dyn Wire>, activity: activity.clone() });
    let greeting = client.read_response().await?.ok_or_else(|| disconnected("server closed before greeting".into()))?;
    let exchange = matches!(
        greeting.parsed(),
        async_imap::imap_proto::Response::Data { outcome: async_imap::imap_proto::Outcome { information: Some(text), .. }, .. } if text.contains("Microsoft Exchange")
    );

    let mut session = match &cfg.credentials {
        Credentials::Password(pw) => client.login(&cfg.user, pw).await.map_err(|(e, _)| auth_error(e))?,
        Credentials::OAuth2 { access_token } => client
            .authenticate("XOAUTH2", XOAuth2 { user: cfg.user.clone(), token: access_token.clone() })
            .await
            .map_err(|(e, _)| auth_error(e))?,
    };

    let c = session.capabilities().await?;
    let caps = Caps {
        gmail: c.has_str("X-GM-EXT-1"),
        condstore: c.has_str("CONDSTORE"),
        qresync: c.has_str("QRESYNC"),
        idle: c.has_str("IDLE"),
        special_use: c.has_str("SPECIAL-USE"),
        objectid: c.has_str("OBJECTID"),
        move_ext: c.has_str("MOVE"),
        uidplus: c.has_str("UIDPLUS"),
        compress: c.has_str("COMPRESS=DEFLATE"),
        exchange,
    };
    if caps.compress && !compression_refused().lock().unwrap().contains(&cfg.host) {
        match compressed(session, &activity, &cfg.host).await? {
            Some(s) => session = s,
            None => return Ok(None),
        }
    }
    Ok(Some(Connection { session, caps, selected: None, activity }))
}

impl Connection {
    /// SELECT (or EXAMINE-like read-write select) a mailbox, with CONDSTORE when available.
    ///
    /// async-imap returns what it has so far, as success, when the connection ends before the
    /// server's tagged reply: a SELECT cut short looks like an empty mailbox (no UIDVALIDITY,
    /// EXISTS 0), which taken at face value wipes the folder. Every server sends UIDVALIDITY,
    /// so its absence is an error; and "empty" is believed only on a connection still alive.
    pub async fn select(&mut self, raw_name: &str) -> Result<async_imap::types::Mailbox> {
        let mb = if self.caps.condstore {
            self.session.select_condstore(raw_name).await
        } else {
            self.session.select(raw_name).await
        }
        .with_context(|| format!("selecting {raw_name}"))?;
        if mb.uid_validity.is_none() {
            return Err(disconnected(format!("selecting {raw_name}: the connection closed before the server answered")));
        }
        if mb.exists == 0 {
            self.session.noop().await.with_context(|| format!("selecting {raw_name}: confirming it's empty"))?;
        }
        self.selected = Some(raw_name.to_string());
        Ok(mb)
    }

    pub async fn ensure_selected(&mut self, raw_name: &str) -> Result<()> {
        if self.selected.as_deref() != Some(raw_name) {
            self.select(raw_name).await?;
        }
        Ok(())
    }

    pub async fn list_folders(&mut self) -> Result<Vec<ListedFolder>> {
        let names: Vec<_> = self.session.list(Some(""), Some("*")).await?.try_collect().await?;
        // A listing cut short by a closed connection ends like a complete one (see `select`):
        // only a connection still alive afterwards proves it was complete.
        self.session.noop().await.context("listing folders: the connection closed")?;
        let mut out = Vec::with_capacity(names.len());
        for n in &names {
            let raw = n.name().to_string();
            let delim = n.delimiter().unwrap_or("/");
            let decoded = decode_mutf7(&raw);
            let path: Vec<String> = if delim.is_empty() {
                vec![decoded]
            } else {
                decoded.split(delim).map(str::to_string).collect()
            };
            let mut role = None;
            let mut selectable = true;
            for attr in n.attributes() {
                match attr {
                    NameAttribute::NoSelect => selectable = false,
                    NameAttribute::All => role = Some(FolderRole::All),
                    NameAttribute::Archive => role = Some(FolderRole::Archive),
                    NameAttribute::Drafts => role = Some(FolderRole::Drafts),
                    NameAttribute::Flagged => role = Some(FolderRole::Flagged),
                    NameAttribute::Junk => role = Some(FolderRole::Junk),
                    NameAttribute::Sent => role = Some(FolderRole::Sent),
                    NameAttribute::Trash => role = Some(FolderRole::Trash),
                    NameAttribute::Extension(ext) => {
                        let e = ext.to_ascii_lowercase();
                        if e == "\\important" {
                            role = Some(FolderRole::Important);
                        } else if e == "\\noselect" || e == "\\nonexistent" {
                            selectable = false;
                        }
                    }
                    _ => {}
                }
            }
            if raw.eq_ignore_ascii_case("INBOX") {
                role = Some(FolderRole::Inbox);
            }
            out.push(ListedFolder { raw_name: raw, path, role, selectable });
        }
        // Gmail marks its system folders with SPECIAL-USE; anything else is a user label, even
        // one called "Archive" or "Trash".
        if !self.caps.gmail {
            guess_roles(&mut out);
        }
        // Exchange: only the folders it subscribes (its mail ones, as Thunderbird shows), not its
        // Calendar, Contacts, Tasks, Notes, Journal, Outbox, Sync Issues and such. Ones with a
        // role and the parents of those kept stay too. No subscriptions at all: all shown.
        if self.caps.exchange {
            let subscribed: Vec<_> = self.session.lsub(Some(""), Some("*")).await?.try_collect().await?;
            let subscribed: std::collections::HashSet<String> = subscribed.iter().map(|n| n.name().to_string()).collect();
            if !subscribed.is_empty() {
                keep_subscribed(&mut out, &subscribed);
            }
        }
        // Gmail exposes "[Gmail]" as a non-selectable container (some accounts keep user labels
        // under it too); flatten it away so the sidebar shows "Sent" or "Work", not "[Gmail] / …".
        if self.caps.gmail {
            out.retain(|f| !(f.path.len() == 1 && f.path[0].starts_with('[') && !f.selectable));
        }
        for f in &mut out {
            if (self.caps.gmail || f.role.is_some()) && f.path.len() > 1 && f.path[0].starts_with('[') {
                f.path.remove(0);
            }
        }
        Ok(out)
    }

    /// STATUS for counts without selecting. UIDVALIDITY is asked for too: the answer is one line,
    /// so without it there was no answer (a closed connection, see `select`), not zero messages.
    pub async fn status(&mut self, raw_name: &str) -> Result<(u32, u32)> {
        let mb = self.session.status(raw_name, "(MESSAGES UNSEEN UIDVALIDITY)").await?;
        if mb.uid_validity.is_none() {
            return Err(disconnected(format!("status of {raw_name}: the connection closed before the server answered")));
        }
        Ok((mb.exists, mb.unseen.unwrap_or(0)))
    }

    /// The folder that keeps the settings in step (`settings_sync`): at the top, or under INBOX
    /// where that's the only place for folders. With `make`, made if it isn't there, and not
    /// subscribed to: most mail apps then don't list it.
    pub async fn settings_folder(&mut self, make: bool) -> Result<Option<String>> {
        let name = crate::settings_sync::FOLDER;
        if let Some(raw) = self.find_settings_folder().await? {
            return Ok(Some(raw));
        }
        // A listing cut short by a closed connection looks like none there, which would have this
        // computer's settings saved as the first. Every server lists INBOX: this one still answers.
        let inbox: Vec<_> = self.session.list(Some(""), Some("INBOX")).await?.try_collect().await?;
        if inbox.is_empty() {
            return Err(disconnected("looking for the settings' folder: the connection closed".into()));
        }
        if !make {
            return Ok(None);
        }
        let refused = match self.session.create(name).await {
            Ok(()) => return Ok(Some(name.to_string())),
            Err(e @ async_imap::error::Error::No(_)) => e,
            Err(e) => return Err(e.into()),
        };
        // Refused as another computer made it just now? Then it's that one, not a second under INBOX.
        if let Some(raw) = self.find_settings_folder().await? {
            return Ok(Some(raw));
        }
        let under = format!("INBOX{}{name}", self.separator(None).await?);
        match self.session.create(&under).await {
            Ok(()) => Ok(Some(under)),
            Err(async_imap::error::Error::No(_)) => match self.find_settings_folder().await? {
                Some(raw) => Ok(Some(raw)),
                None => Err(anyhow::Error::from(refused).context(format!("making the folder \"{name}\", which keeps the settings"))),
            },
            Err(e) => Err(e.into()),
        }
    }

    /// The settings' folder: at the top, or else under INBOX.
    async fn find_settings_folder(&mut self) -> Result<Option<String>> {
        let name = crate::settings_sync::FOLDER;
        self.selected = None;
        let found: Vec<_> = self.session.list(Some(""), Some(&crate::actions::quote(&format!("*{name}")))).await?.try_collect().await?;
        let under_inbox = |n: &&async_imap::types::Name| {
            let parent = n.name().strip_suffix(name).and_then(|p| p.strip_suffix(n.delimiter().unwrap_or("/")));
            parent.is_some_and(|p| p.eq_ignore_ascii_case("INBOX"))
        };
        if let Some(n) = found.iter().find(|n| n.name() == name).or_else(|| found.iter().find(under_inbox)) {
            return Ok(Some(n.name().to_string()));
        }
        // One made hidden by another computer (through Microsoft Graph) may be there unlisted.
        match self.session.examine(name).await {
            Ok(mb) if mb.uid_validity.is_some() => Ok(Some(name.to_string())),
            Ok(_) => Err(disconnected("looking for the settings' folder: the connection closed".into())),
            Err(async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_)) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// The settings' folder's UIDVALIDITY and its messages' UIDs, oldest first. Opened anew, so
    /// they're as the server has them now.
    pub async fn settings_listed(&mut self, folder: &str) -> Result<(u32, Vec<u32>)> {
        let mb = self.select(folder).await?;
        let mut uids = if mb.exists == 0 { Vec::new() } else { self.uid_search_all().await? };
        if uids.is_empty() && mb.exists > 0 {
            return Err(disconnected("looking at the settings' folder: the connection closed".into()));
        }
        uids.sort_unstable();
        Ok((mb.uid_validity.unwrap_or(0), uids))
    }

    pub async fn add_settings(&mut self, folder: &str, raw: &[u8]) -> Result<()> {
        self.session.append(folder, Some("(\\Seen)"), None, raw).await?;
        Ok(())
    }

    /// Take messages out of the settings' folder for good: as `remove_waiting`; without UIDPLUS
    /// with a plain EXPUNGE, unless that would take someone else's along (they stay marked then).
    pub async fn remove_settings(&mut self, folder: &str, trash: Option<&str>, uids: &[u32]) -> Result<()> {
        if self.caps.uidplus {
            return self.remove_waiting(folder, trash, uids).await;
        }
        self.ensure_selected(folder).await?;
        let r: Vec<_> = self.session.uid_store(&uid_set(uids), "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
        drop(r);
        if self.session.uid_search("DELETED").await?.iter().any(|u| !uids.contains(u)) {
            return Ok(());
        }
        let r: Vec<_> = self.session.expunge().await?.try_collect().await?;
        drop(r);
        Ok(())
    }

    /// The server's hierarchy separator under `parent` (a raw name), or at the top ("" when it
    /// has no hierarchy).
    pub async fn separator(&mut self, parent: Option<&str>) -> Result<String> {
        let names: Vec<_> = self.session.list(Some(""), Some(parent.unwrap_or(""))).await?.try_collect().await?;
        Ok(names.first().and_then(|n| n.delimiter()).unwrap_or("/").to_string())
    }

    /// Where a folder could go: the server's separator under `parent` (a raw name; None: at the
    /// top), and whether that folder takes folders under it (not with `\NoInferiors`).
    pub async fn folder_room(&mut self, parent: Option<&str>) -> Result<(String, bool)> {
        let names: Vec<_> = self.session.list(Some(""), Some(parent.unwrap_or(""))).await?.try_collect().await?;
        let Some(n) = names.first() else { return Ok(("/".into(), parent.is_none())) };
        let takes = parent.is_none() || !n.attributes().iter().any(|a| matches!(a, NameAttribute::NoInferiors));
        Ok((n.delimiter().unwrap_or("/").to_string(), takes))
    }

    /// Move every message in `from` to `to` (raw names): UID MOVE, or COPY, \Deleted and EXPUNGE.
    pub async fn move_all(&mut self, from: &str, to: &str) -> Result<()> {
        let mb = self.select(from).await?;
        if mb.exists == 0 {
            return Ok(());
        }
        if self.caps.move_ext {
            self.session.uid_mv("1:*", to).await.with_context(|| format!("moving the mail in {from} to {to}"))?;
        } else {
            self.session.uid_copy("1:*", to).await.with_context(|| format!("copying the mail in {from} to {to}"))?;
            let r: Vec<_> = self.session.uid_store("1:*", "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
            drop(r);
            // The folder goes next: expunging all of it takes nothing of another client's.
            let r: Vec<_> = self.session.expunge().await?.try_collect().await?;
            drop(r);
        }
        Ok(())
    }

    /// Make the folder `raw_name` and subscribe to it (Exchange shows only subscribed folders;
    /// see `list_folders`). A refused subscription is only logged: the folder is there.
    pub async fn create_folder(&mut self, raw_name: &str) -> Result<()> {
        self.session.create(raw_name).await.with_context(|| format!("creating {raw_name}"))?;
        if let Err(e) = self.session.subscribe(raw_name).await {
            tracing::warn!("subscribing to the new folder {raw_name}: {}", readable(&anyhow::Error::from(e)));
        }
        Ok(())
    }

    /// Delete the folder `raw_name` on the server (on Gmail its label: the messages stay in All
    /// Mail; elsewhere the messages in it go with it). Not one with subfolders: delete those first.
    pub async fn delete_folder(&mut self, raw_name: &str) -> Result<()> {
        // Not while it's selected here (some servers refuse; CLOSE only expunges what was
        // already marked deleted, in a folder about to go).
        if self.selected.as_deref() == Some(raw_name) {
            self.session.close().await.with_context(|| format!("closing {raw_name}"))?;
            self.selected = None;
        }
        let _ = self.session.unsubscribe(raw_name).await;
        self.session.delete(raw_name).await.with_context(|| format!("deleting {raw_name}"))?;
        Ok(())
    }

    /// Rename the folder `from` to `to` (raw names); its subfolders move along (RFC 3501). The
    /// subscription follows it, best effort.
    pub async fn rename_folder(&mut self, from: &str, to: &str) -> Result<()> {
        if self.selected.as_deref() == Some(from) {
            self.session.close().await.with_context(|| format!("closing {from}"))?;
            self.selected = None;
        }
        self.session.rename(from, to).await.with_context(|| format!("renaming {from} to {to}"))?;
        self.resubscribe(from, to).await;
        Ok(())
    }

    /// Move a subscription from a folder's old name to its new one (a rename), best effort.
    pub async fn resubscribe(&mut self, from: &str, to: &str) {
        let _ = self.session.unsubscribe(from).await;
        if let Err(e) = self.session.subscribe(to).await {
            tracing::warn!("subscribing to the renamed folder {to}: {}", readable(&anyhow::Error::from(e)));
        }
    }

    /// The fetch query for header sync.
    pub fn header_query(&self) -> String {
        let gm = if self.caps.gmail { " X-GM-MSGID X-GM-LABELS" } else { "" };
        format!("(UID FLAGS RFC822.SIZE INTERNALDATE{gm} BODY.PEEK[HEADER.FIELDS ({HEADER_FIELDS})])")
    }

    /// Fetch headers for a sequence-number range (newest-first chunking uses sequence numbers
    /// because they are dense, so each chunk is exactly N messages regardless of UID gaps). Each
    /// answer is read as it comes, as in `fetch_flags`.
    pub async fn fetch_headers_seq(&mut self, range: &str) -> Result<Vec<HeaderRecord>> {
        let q = self.header_query();
        let mut recs = Vec::new();
        let mut fetches = self.session.fetch(range, &q).await?;
        while let Some(f) = fetches.try_next().await? {
            recs.extend(parse_header_fetch(&f));
        }
        drop(fetches);
        self.add_email_ids(&mut recs).await?;
        Ok(recs)
    }

    pub async fn fetch_headers_uid(&mut self, uid_range: &str) -> Result<Vec<HeaderRecord>> {
        let q = self.header_query();
        let mut recs = Vec::new();
        let mut fetches = self.session.uid_fetch(uid_range, &q).await?;
        while let Some(f) = fetches.try_next().await? {
            recs.extend(parse_header_fetch(&f));
        }
        drop(fetches);
        self.add_email_ids(&mut recs).await?;
        Ok(recs)
    }

    /// On OBJECTID servers, fill in each record's EMAILID (a second, small FETCH: async-imap
    /// parses EMAILID but doesn't expose it on `Fetch`, so the response is read directly).
    async fn add_email_ids(&mut self, recs: &mut [HeaderRecord]) -> Result<()> {
        if !self.caps.objectid || recs.is_empty() {
            return Ok(());
        }
        let uids: Vec<u32> = recs.iter().map(|r| r.uid).collect();
        let ids = self.fetch_email_ids(&uids).await?;
        for r in recs {
            r.email_id = ids.get(&r.uid).cloned();
        }
        Ok(())
    }

    pub async fn fetch_email_ids(&mut self, uids: &[u32]) -> Result<HashMap<u32, String>> {
        use async_imap::imap_proto::{AttributeValue, Response, Status};
        let tag = self.session.run_command(format!("UID FETCH {} (UID EMAILID)", uid_set(uids))).await?;
        let mut out = HashMap::new();
        loop {
            let resp = self.session.read_response().await?.ok_or_else(|| disconnected("connection closed during FETCH".into()))?;
            match resp.parsed() {
                Response::Fetch(_, attrs) => {
                    let mut uid = None;
                    let mut email_id = None;
                    for a in attrs {
                        match a {
                            AttributeValue::Uid(u) => uid = Some(*u),
                            AttributeValue::EmailId(e) => email_id = Some(e.to_string()),
                            _ => {}
                        }
                    }
                    if let (Some(u), Some(e)) = (uid, email_id) {
                        out.insert(u, e);
                    }
                }
                Response::Done { tag: t, status, outcome } if *t == tag => {
                    if *status != Status::Ok {
                        return Err(anyhow!("FETCH EMAILID failed: {}", outcome.information.as_deref().unwrap_or("")));
                    }
                    return Ok(out);
                }
                _ => {}
            }
        }
    }

    /// (sequence number, UID) for a sequence range: a cheap way to compare the server's view
    /// of a folder with ours. Uses `UID SEARCH lo:hi` (a bare range in SEARCH means sequence
    /// numbers; the answer is UIDs): ~7 bytes per message, a quarter of `FETCH (UID)`. The range
    /// is contiguous and UIDs ascend with sequence numbers, so the n-th smallest UID is at
    /// sequence number lo + n.
    pub async fn fetch_seq_uids(&mut self, lo: u32, hi: u32) -> Result<Vec<(u32, u32)>> {
        let mut uids: Vec<u32> = self.session.uid_search(format!("{lo}:{hi}")).await?.into_iter().collect();
        uids.sort_unstable();
        Ok(uids.into_iter().enumerate().map(|(i, u)| (lo + i as u32, u)).collect())
    }

    /// Flags (and labels) changed since `modseq` (CONDSTORE), or all flags when `modseq` is None.
    pub async fn fetch_flags(&mut self, uid_range: &str, modseq: Option<u64>) -> Result<Vec<crate::store::FlagChange>> {
        let gm = if self.caps.gmail { " X-GM-LABELS" } else { "" };
        let q = match modseq {
            Some(m) => format!("(UID FLAGS{gm}) (CHANGEDSINCE {m})"),
            None => format!("(UID FLAGS{gm})"),
        };
        // Each answer read as it comes, not all of them kept first: without CONDSTORE this is
        // every message in the folder, and each answer holds a buffer of a few KB (330 MB at
        // the peak for 51,000 messages, kept by glibc afterwards).
        let mut fetches = self.session.uid_fetch(uid_range, &q).await?;
        let mut changes = Vec::new();
        while let Some(f) = fetches.try_next().await? {
            if let Some(uid) = f.uid {
                changes.push(crate::store::FlagChange { uid, remote_id: None, flags: flag_bits(&f), keywords: keywords(&f), labels: gmail_labels(&f) });
            }
        }
        Ok(changes)
    }

    pub async fn uid_search_all(&mut self) -> Result<Vec<u32>> {
        Ok(self.session.uid_search("ALL").await?.into_iter().collect())
    }

    /// Sequence number of `uid`, if it still exists in the selected mailbox.
    pub async fn seq_of_uid(&mut self, uid: u32) -> Result<Option<u32>> {
        let fetches: Vec<Fetch> =
            self.session.uid_fetch(uid.to_string(), "(UID)").await?.try_collect().await?;
        Ok(fetches.iter().find(|f| f.uid == Some(uid)).map(|f| f.message))
    }

    /// Which parts each message needs for a body-only download (`None`: no attachments).
    pub async fn fetch_plans(&mut self, uids: &[u32]) -> Result<Vec<(u32, Option<crate::partial::Plan>)>> {
        let fetches: Vec<Fetch> =
            self.session.uid_fetch(uid_set(uids), "(UID BODYSTRUCTURE)").await?.try_collect().await?;
        Ok(fetches
            .iter()
            .filter_map(|f| Some((f.uid?, f.bodystructure().and_then(crate::partial::plan))))
            .collect())
    }

    /// Download one attachment that the body-only download left on the server (in the selected
    /// folder), decoded. `section`/`encoding` come from the stored `OmittedPart`; when missing
    /// (stored before they were recorded) they're recovered from BODYSTRUCTURE by `ordinal`.
    pub async fn fetch_omitted_part(
        &mut self,
        uid: u32,
        ordinal: usize,
        section: Option<&str>,
        encoding: Option<&str>,
    ) -> Result<Vec<u8>> {
        let (section, encoding) = match section {
            Some(s) => (s.to_string(), encoding.map(str::to_string)),
            None => {
                let omitted = self
                    .fetch_plans(&[uid])
                    .await?
                    .into_iter()
                    .find(|(u, _)| *u == uid)
                    .and_then(|(_, p)| p)
                    .map(|p| p.omitted)
                    .unwrap_or_default();
                let part = omitted
                    .get(ordinal)
                    .ok_or_else(|| anyhow!("The attachment wasn't found in the message on the server."))?;
                (part.section.clone().unwrap_or_else(|| "1".into()), part.encoding.clone())
            }
        };
        let path: Vec<u32> = section.split('.').filter_map(|n| n.parse().ok()).collect();
        let fetches = self.fetch_items(&[uid], &format!("(UID BODY.PEEK[{section}])")).await?;
        let data = fetches
            .iter()
            .find(|f| f.uid == Some(uid))
            .and_then(|f| f.section(&imap_proto::SectionPath::Part(path.clone(), None)))
            .ok_or_else(|| anyhow!("The server returned no data for this attachment."))?;
        Ok(mime::decode_transfer(data, encoding.as_deref()))
    }

    /// Send one queued action command (see `actions::ServerOp`).
    pub async fn run_op(&mut self, op: &crate::actions::ServerOp) -> Result<()> {
        use crate::actions::ServerOp;
        let (folder, query, then) = match op {
            ServerOp::Find { folder, gm_msgid, then } => (folder.as_str(), format!("X-GM-MSGID {gm_msgid}"), then),
            ServerOp::FindByMessageId { message_id, then } => {
                (then.folder(), format!("HEADER Message-ID {}", crate::actions::quote(&format!("<{message_id}>"))), then)
            }
            _ => return self.run_addressed(op).await,
        };
        self.ensure_selected(folder).await?;
        let uid = self.session.uid_search(query).await?.into_iter().max();
        let Some(uid) = uid else {
            return Err(OpRejected(format!("the message is no longer in {folder}")).into());
        };
        self.run_addressed(&then.addressed(uid.into())).await
    }

    /// Whether the message (selected folder) has `keyword` now; true if it's gone (nothing to say).
    async fn kept_keyword(&mut self, uid: u32, keyword: &str) -> Result<bool> {
        let r: Vec<Fetch> = self.session.uid_fetch(uid.to_string(), "(UID FLAGS)").await?.try_collect().await?;
        let Some(f) = r.iter().find(|f| f.uid == Some(uid)) else { return Ok(true) };
        Ok(f.flags().any(|x| matches!(x, async_imap::types::Flag::Custom(k) if k.eq_ignore_ascii_case(keyword))))
    }

    /// Whether any of messages `uids` is still in the selected folder (`UID SEARCH UID`).
    async fn any_still_here(&mut self, uids: &[u32]) -> Result<bool> {
        let found = self.session.uid_search(format!("UID {}", uid_set(uids))).await?;
        Ok(uids.iter().any(|u| found.contains(u)))
    }

    /// Move messages `uids` of the selected folder (`folder`) to `target`, in one command.
    async fn move_uids(&mut self, folder: &str, uids: &[u32], target: &str) -> Result<()> {
        let set = uid_set(uids);
        if self.caps.move_ext {
            if let Err(e) = self.session.uid_mv(&set, target).await {
                // Gmail sometimes answers a move it made with NO ("System Error (Failure)"): the
                // messages have left this folder, so the move is done. Any still here, it's a
                // real refusal.
                if !matches!(e, async_imap::error::Error::No(_)) || self.any_still_here(uids).await? {
                    return Err(e.into());
                }
                tracing::info!(folder, target, n = uids.len(), "the server refused a move it made: the messages have left the folder");
            }
        } else {
            self.session.uid_copy(&set, target).await?;
            let r: Vec<Fetch> = self.session.uid_store(&set, "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
            drop(r);
            // Without UIDPLUS a plain EXPUNGE could remove other clients' \Deleted messages
            // here; leave ours flagged for the server's own cleanup.
            if self.caps.uidplus {
                let r: Vec<_> = self.session.uid_expunge(&set).await?.try_collect().await?;
                drop(r);
            }
        }
        Ok(())
    }

    /// Gmail: change the labels of messages `uids` of the selected folder, in one command each.
    async fn label_uids(&mut self, uids: &[u32], add: &[String], remove: &[String]) -> Result<()> {
        let set = uid_set(uids);
        for step in label_steps(add, remove) {
            match step {
                LabelStep::Copy(mailbox) => self.session.uid_copy(&set, mailbox).await?,
                LabelStep::Store(query) => {
                    let r: Vec<Fetch> = self.session.uid_store(&set, query).await?.try_collect().await?;
                    drop(r);
                }
            }
        }
        Ok(())
    }

    async fn run_addressed(&mut self, op: &crate::actions::ServerOp) -> Result<()> {
        use crate::actions::ServerOp;
        async fn store(c: &mut Connection, uid: u32, query: String) -> Result<()> {
            let r: Vec<Fetch> = c.session.uid_store(uid.to_string(), query).await?.try_collect().await?;
            drop(r);
            Ok(())
        }
        match op {
            ServerOp::Labels { folder, at, add, remove } => {
                let uid = imap_uid(at)?;
                self.ensure_selected(folder).await?;
                self.label_uids(&[uid], add, remove).await?;
            }
            ServerOp::LabelsMany { folder, at, add, remove } => {
                let uids = at.iter().map(imap_uid).collect::<Result<Vec<u32>>>()?;
                self.ensure_selected(folder).await?;
                for part in uids.chunks(crate::actions::MANY) {
                    self.label_uids(part, add, remove).await?;
                }
            }
            ServerOp::Move { folder, at, target } => {
                let uid = imap_uid(at)?;
                self.ensure_selected(folder).await?;
                self.move_uids(folder, &[uid], target).await?;
            }
            ServerOp::MoveMany { folder, at, target } => {
                let uids = at.iter().map(imap_uid).collect::<Result<Vec<u32>>>()?;
                self.ensure_selected(folder).await?;
                for part in uids.chunks(crate::actions::MANY) {
                    self.move_uids(folder, part, target).await?;
                }
            }
            ServerOp::Flags { folder, at, flag, on } => {
                let uid = &imap_uid(at)?;
                self.ensure_selected(folder).await?;
                store(self, *uid, format!("{}FLAGS.SILENT ({flag})", if *on { "+" } else { "-" })).await?;
                // A keyword of ours (a tag, a snooze time): some servers list `\*` among their
                // permanent flags and answer OK, yet drop it (QQ Mail). Read it back.
                if *on && !flag.starts_with('\\') && !self.kept_keyword(*uid, flag).await? {
                    return Err(KeywordsNotKept.into());
                }
            }
            ServerOp::FlagsMany { folder, at, flag, on } => {
                let uids = at.iter().map(imap_uid).collect::<Result<Vec<u32>>>()?;
                self.ensure_selected(folder).await?;
                // A few hundred at a time keeps the command line short when UIDs are scattered.
                for part in uids.chunks(500) {
                    let r: Vec<_> = self
                        .session
                        .uid_store(uid_set(part), format!("{}FLAGS.SILENT ({flag})", if *on { "+" } else { "-" }))
                        .await?
                        .try_collect()
                        .await?;
                    drop(r);
                }
            }
            ServerOp::Expunge { folder, at } => {
                let uid = &imap_uid(at)?;
                self.ensure_selected(folder).await?;
                store(self, *uid, "+FLAGS.SILENT (\\Deleted)".into()).await?;
                if self.caps.uidplus {
                    let r: Vec<_> = self.session.uid_expunge(uid.to_string()).await?.try_collect().await?;
                    drop(r);
                } else {
                    // Only reached from Trash/Spam, where removing \Deleted messages is the point.
                    let r: Vec<_> = self.session.expunge().await?.try_collect().await?;
                    drop(r);
                }
            }
            ServerOp::ExpungeMany { folder, at } => {
                let uids = at.iter().map(imap_uid).collect::<Result<Vec<u32>>>()?;
                self.ensure_selected(folder).await?;
                // A few hundred at a time keeps the command line short when UIDs are scattered.
                for part in uids.chunks(500) {
                    let set = uid_set(part);
                    let r: Vec<_> = self.session.uid_store(&set, "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
                    drop(r);
                    if self.caps.uidplus {
                        let r: Vec<_> = self.session.uid_expunge(set).await?.try_collect().await?;
                        drop(r);
                    }
                }
                if !self.caps.uidplus {
                    // Only reached from Trash/Spam, where removing \Deleted messages is the point.
                    let r: Vec<_> = self.session.expunge().await?.try_collect().await?;
                    drop(r);
                }
            }
            ServerOp::Append { folder, raw } => {
                use base64::Engine;
                let raw = base64::engine::general_purpose::STANDARD.decode(raw)?;
                self.session.append(folder, Some("(\\Seen)"), None, &raw).await?;
            }
            // Sent with its message, by `add_whole`.
            ServerOp::Transfer { .. } | ServerOp::Draft { .. } => return Err(anyhow!("a transfer or a draft sent without its message")),
            ServerOp::Find { .. } | ServerOp::FindByMessageId { .. } => return Err(anyhow!("nested Find")),
            // Sent by the outbox through Graph, never over IMAP.
            ServerOp::Graph { .. } | ServerOp::GraphReport { .. } => return Err(anyhow!("a Graph change sent over IMAP")),
        }
        Ok(())
    }

    /// Drafts of the selected folder we saved with one of these Message-IDs (`compose::DRAFT_HEADER`:
    /// not another app's version of one).
    async fn with_message_ids(&mut self, ids: &[String]) -> Result<Vec<u32>> {
        let mut found: Vec<u32> = Vec::new();
        for id in ids {
            found.extend(self.session.uid_search(format!("HEADER Message-ID {}", crate::actions::quote(&format!("<{id}>")))).await?);
        }
        if found.is_empty() {
            return Ok(found);
        }
        // (Read, not searched for: not every server searches a header it doesn't know.)
        let query = format!("(UID BODY.PEEK[HEADER.FIELDS ({})])", crate::compose::DRAFT_HEADER);
        let marks: Vec<Fetch> = self.session.uid_fetch(uid_set(&found), query).await?.try_collect().await?;
        Ok(marks
            .iter()
            .filter(|f| {
                let mark = f.header().map(String::from_utf8_lossy).unwrap_or_default();
                mark.split_once(':').is_some_and(|(_, v)| ids.contains(&v.split_whitespace().collect::<String>()))
            })
            .filter_map(|f| f.uid)
            .collect())
    }

    /// Put a draft's version `new` (its Message-ID and message) in `folder`, unless it's there,
    /// then take the versions before it away (see `ServerOp::Draft`). The new one first, so
    /// a connection lost between the two leaves both, never neither.
    pub async fn put_draft(&mut self, folder: &str, trash: Option<&str>, new: Option<(&str, &[u8])>, stale: &[String]) -> Result<()> {
        // Without UIDPLUS a plain EXPUNGE could remove other clients' \Deleted messages in Drafts.
        if !self.caps.uidplus {
            return Err(OpRejected("this server can't take one message out of Drafts (it has no UIDPLUS), so drafts stay on this computer".into()).into());
        }
        self.ensure_selected(folder).await?;
        if let Some((id, raw)) = new
            && self.with_message_ids(&[id.to_string()]).await?.is_empty()
        {
            self.session.append(folder, Some("(\\Draft \\Seen)"), None, raw).await?;
        }
        let mut old = self.with_message_ids(stale).await?;
        if old.is_empty() {
            return Ok(());
        }
        if let Some(trash) = trash.filter(|_| self.caps.gmail) {
            self.move_uids(folder, &old, trash).await?;
            self.ensure_selected(trash).await?;
            old = self.with_message_ids(stale).await?;
            if old.is_empty() {
                return Ok(());
            }
        }
        let set = uid_set(&old);
        let r: Vec<_> = self.session.uid_store(&set, "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
        drop(r);
        let r: Vec<_> = self.session.uid_expunge(set).await?.try_collect().await?;
        drop(r);
        Ok(())
    }

    /// The messages of `folder` with this Message-ID, not marked deleted: UID, keywords, and change
    /// counter where the server has one. The folder is opened anew, so they're as the server has
    /// them now: a server may go on showing an open folder as it was.
    pub async fn waiting(&mut self, folder: &str, message_id: &str) -> Result<Vec<(u32, Vec<String>, Option<u64>)>> {
        self.select(folder).await?;
        let query = format!("HEADER Message-ID {}", crate::actions::quote(&format!("<{message_id}>")));
        let uids: Vec<u32> = self.session.uid_search(query).await?.into_iter().collect();
        // (An answer cut short by a closed connection looks like none: only a live one proves it.)
        self.session.noop().await.context("looking for a message: the connection closed")?;
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let items = if self.caps.condstore { "(UID FLAGS MODSEQ)" } else { "(UID FLAGS)" };
        let found: Vec<Fetch> = self.session.uid_fetch(uid_set(&uids), items).await?.try_collect().await?;
        self.session.noop().await.context("looking for a message: the connection closed")?;
        let mut out: Vec<(u32, Vec<String>, Option<u64>)> = Vec::new();
        for f in &found {
            let Some(uid) = f.uid.filter(|u| uids.contains(u)) else { continue };
            // (One that changed meanwhile may be told of twice: as last told.)
            out.retain(|o| o.0 != uid);
            if f.flags().any(|x| matches!(x, async_imap::types::Flag::Deleted)) {
                continue;
            }
            let marks = f.flags().filter_map(|x| if let async_imap::types::Flag::Custom(k) = x { Some(crate::tags::normalize(&k)) } else { None }).collect();
            out.push((uid, marks, f.modseq));
        }
        Ok(out)
    }

    /// Add and remove keywords on messages `at` (UID, change counter) of `folder`. Adding to a
    /// single one leaves it alone if it has changed since (CONDSTORE's UNCHANGEDSINCE).
    pub async fn mark_waiting(&mut self, folder: &str, at: &[(u32, Option<u64>)], add: &[String], remove: &[String]) -> Result<()> {
        if at.is_empty() {
            return Ok(());
        }
        self.ensure_selected(folder).await?;
        let set = uid_set(&at.iter().map(|a| a.0).collect::<Vec<_>>());
        if !add.is_empty() {
            let plain = format!("+FLAGS.SILENT ({})", add.join(" "));
            let mut done = false;
            if let [(_, Some(changed))] = at {
                let guarded = format!("(UNCHANGEDSINCE {changed}) {plain}");
                let r: Result<Vec<Fetch>, _> = async { self.session.uid_store(&set, guarded).await?.try_collect().await }.await;
                match r {
                    Ok(_) => done = true,
                    // A server that doesn't know it after all.
                    Err(async_imap::error::Error::Bad(e)) => tracing::info!("UNCHANGEDSINCE wasn't taken: {e}"),
                    Err(e) => return Err(e.into()),
                }
            }
            if !done {
                let r: Vec<Fetch> = self.session.uid_store(&set, plain).await?.try_collect().await?;
                drop(r);
            }
        }
        if !remove.is_empty() {
            let r: Vec<Fetch> = self.session.uid_store(&set, format!("-FLAGS.SILENT ({})", remove.join(" "))).await?.try_collect().await?;
            drop(r);
        }
        Ok(())
    }

    /// Take messages `uids` out of `folder` for good; on Gmail by way of `trash`, as one only
    /// taken out of Drafts stays in All Mail.
    pub async fn remove_waiting(&mut self, folder: &str, trash: Option<&str>, uids: &[u32]) -> Result<()> {
        if !self.caps.uidplus {
            return Err(OpRejected("this server can't take one message out of Drafts (it has no UIDPLUS)".into()).into());
        }
        self.ensure_selected(folder).await?;
        let mut uids = uids.to_vec();
        if let Some(trash) = trash.filter(|_| self.caps.gmail) {
            // Which they are in Trash: by their Message-ID, read before they go.
            let heads: Vec<Fetch> = self.session.uid_fetch(uid_set(&uids), "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])").await?.try_collect().await?;
            let ids: Vec<String> = heads.iter().filter_map(|f| mime::parse_header_block(f.header()?).message_id).collect();
            self.move_uids(folder, &uids, trash).await?;
            uids.clear();
            for id in ids {
                uids.extend(self.waiting(trash, &id).await?.into_iter().map(|w| w.0));
            }
            if uids.is_empty() {
                return Ok(());
            }
        }
        let set = uid_set(&uids);
        let r: Vec<_> = self.session.uid_store(&set, "+FLAGS.SILENT (\\Deleted)").await?.try_collect().await?;
        drop(r);
        let r: Vec<_> = self.session.uid_expunge(set).await?.try_collect().await?;
        drop(r);
        Ok(())
    }

    /// Add a whole message to `folder` (#107: one moved or copied from another account), with
    /// these flags (an IMAP flag list) and its date as the internal date. With `look_first`, its
    /// Message-ID: an APPEND tried before may have got there, so one with that Message-ID and
    /// the same size counts as it, and it isn't added again. A different message with that
    /// Message-ID (a mailing list's copy, a sender reusing them) doesn't: at worst a size the
    /// server counts otherwise costs a second copy, never a message that's removed unadded.
    pub async fn add_whole(&mut self, folder: &str, raw: &[u8], flags: &str, date: i64, look_first: Option<&str>) -> Result<()> {
        if let Some(id) = look_first {
            self.ensure_selected(folder).await?;
            let query = format!("HEADER Message-ID {}", crate::actions::quote(&format!("<{id}>")));
            let uids: Vec<u32> = self.session.uid_search(query).await?.into_iter().collect();
            if !uids.is_empty() {
                let found: Vec<Fetch> = self.session.uid_fetch(uid_set(&uids), "(UID RFC822.SIZE)").await?.try_collect().await?;
                if found.iter().any(|f| f.size.map(|s| s as usize) == Some(raw.len())) {
                    return Ok(());
                }
            }
        }
        let when = internal_date(date);
        self.session.append(folder, Some(flags), when.as_deref(), raw).await?;
        Ok(())
    }

    /// Fetch the given section items for messages sharing one plan shape.
    pub async fn fetch_items(&mut self, uids: &[u32], items: &str) -> Result<Vec<Fetch>> {
        Ok(self.session.uid_fetch(uid_set(uids), items).await?.try_collect().await?)
    }

    /// Download full raw messages. Returns (uid, raw bytes).
    pub async fn fetch_bodies(&mut self, uids: &[u32]) -> Result<Vec<(u32, Vec<u8>)>> {
        if uids.is_empty() {
            return Ok(vec![]);
        }
        let set = uid_set(uids);
        let fetches: Vec<Fetch> =
            self.session.uid_fetch(&set, "(UID BODY.PEEK[])").await?.try_collect().await?;
        Ok(fetches
            .iter()
            .filter_map(|f| Some((f.uid?, f.body()?.to_vec())))
            .collect())
    }

    /// Polite goodbye, best effort: a dead connection (e.g. after sleep) is just dropped.
    pub async fn logout(mut self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.session.logout()).await;
    }
}

/// A message's date (Unix seconds) as APPEND's internal date, quoted (`"01-Jan-2024 09:30:00
/// +0000"`); None for one that isn't a date (the server then uses the time it's added).
pub fn internal_date(secs: i64) -> Option<String> {
    let at = chrono::DateTime::from_timestamp(secs, 0).filter(|_| secs > 0)?;
    Some(format!("\"{}\"", at.format("%d-%b-%Y %H:%M:%S +0000")))
}

/// Exposes a FETCH response's body sections to `partial::rebuild`.
pub struct FetchSections<'a>(pub &'a Fetch);

impl crate::partial::Sections for FetchSections<'_> {
    fn header(&self) -> Option<&[u8]> {
        self.0.section(&imap_proto::SectionPath::Full(imap_proto::MessageSection::Header))
    }
    fn mime(&self, path: &[u32]) -> Option<&[u8]> {
        self.0.section(&imap_proto::SectionPath::Part(path.to_vec(), Some(imap_proto::MessageSection::Mime)))
    }
    fn content(&self, path: &[u32]) -> Option<&[u8]> {
        self.0.section(&imap_proto::SectionPath::Part(path.to_vec(), None))
    }
}

/// Drop the folders not subscribed, but for ones with a role and the parents of those kept.
fn keep_subscribed(folders: &mut Vec<ListedFolder>, subscribed: &std::collections::HashSet<String>) {
    let kept: Vec<Vec<String>> = folders
        .iter()
        .filter(|f| f.role.is_some() || subscribed.contains(&f.raw_name))
        .map(|f| f.path.clone())
        .collect();
    folders.retain(|f| kept.iter().any(|k| k.starts_with(&f.path)));
}

/// The role a top-level folder's name suggests, and how good a match it is (0 best: the names
/// in this order).
fn guess_role(path: &[String]) -> Option<(FolderRole, usize)> {
    const NAMES: &[(&str, FolderRole)] = &[
        ("sent", FolderRole::Sent),
        ("sent items", FolderRole::Sent),
        ("sent messages", FolderRole::Sent),
        ("sent mail", FolderRole::Sent),
        ("drafts", FolderRole::Drafts),
        ("draft", FolderRole::Drafts),
        ("trash", FolderRole::Trash),
        ("deleted items", FolderRole::Trash),
        ("deleted messages", FolderRole::Trash),
        ("bin", FolderRole::Trash),
        ("junk", FolderRole::Junk),
        ("spam", FolderRole::Junk),
        ("junk email", FolderRole::Junk),
        ("junk e-mail", FolderRole::Junk),
        ("bulk mail", FolderRole::Junk),
        ("archive", FolderRole::Archive),
        ("archives", FolderRole::Archive),
    ];
    let [name] = path else { return None };
    let name = name.to_ascii_lowercase();
    NAMES.iter().position(|(n, _)| *n == name).map(|i| (NAMES[i].1, i))
}

/// Roles for the top-level folders the server didn't mark (no SPECIAL-USE), from their names,
/// but only roles no folder is marked with: a mailbox other apps have used can have a "Sent" of
/// theirs beside the server's "Sent Items", and two Sent folders would show (and sent mail be
/// filed in either). Two names for one role: the better match has it.
fn guess_roles(folders: &mut [ListedFolder]) {
    let marked: Vec<FolderRole> = folders.iter().filter_map(|f| f.role).collect();
    let mut best: Vec<(FolderRole, usize, usize)> = Vec::new(); // role, rank, folder
    for (i, f) in folders.iter().enumerate() {
        let Some((role, rank)) = f.role.is_none().then(|| guess_role(&f.path)).flatten() else { continue };
        if marked.contains(&role) {
            continue;
        }
        match best.iter_mut().find(|(r, ..)| *r == role) {
            Some(b) if rank < b.1 => *b = (role, rank, i),
            Some(_) => {}
            None => best.push((role, rank, i)),
        }
    }
    for (role, _, i) in best {
        folders[i].role = Some(role);
    }
}

/// IMAP keywords on a message (Thunderbird tags such as `$label1`, junk markers, ...), lowercase.
fn keywords(f: &Fetch) -> Vec<String> {
    f.flags()
        .filter_map(|flag| match flag {
            Flag::Custom(k) if !k.starts_with('\\') => Some(crate::tags::normalize(&k)),
            _ => None,
        })
        .collect()
}

fn flag_bits(f: &Fetch) -> i64 {
    let mut bits = 0;
    for flag in f.flags() {
        bits |= match flag {
            Flag::Seen => flags::SEEN,
            Flag::Flagged => flags::FLAGGED,
            Flag::Answered => flags::ANSWERED,
            Flag::Draft => flags::DRAFT,
            Flag::Deleted => flags::DELETED,
            _ => 0,
        };
    }
    bits
}

fn gmail_labels(f: &Fetch) -> Option<Vec<String>> {
    f.gmail_labels().map(|l| l.iter().map(|s| normalize_label(s)).collect())
}

/// Gmail sends system labels quoted (`"\\Inbox"`) and the parser leaves quoted strings
/// escaped, so undo the escaping to get `\Inbox`.
pub fn normalize_label(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.clone().next() {
                Some(n @ ('\\' | '"')) => {
                    out.push(n);
                    chars.next();
                }
                _ => out.push(c),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_header_fetch(f: &Fetch) -> Option<HeaderRecord> {
    let uid = f.uid?;
    let header = f.header().unwrap_or_default();
    let parsed = mime::parse_header_block(header);
    let date = f
        .internal_date()
        .map(|d| d.timestamp())
        .or(parsed.date)
        .unwrap_or(0);
    Some(HeaderRecord {
        uid,
        remote_id: None,
        gm_msgid: f.gmail_msg_id().copied(),
        email_id: None,
        gm_labels: gmail_labels(f),
        keywords: keywords(f),
        message_id: parsed.message_id,
        original_message_id: parsed.original_message_id,
        in_reply_to: parsed.in_reply_to,
        refs: parsed.refs,
        subject: parsed.subject,
        from_name: parsed.from_name,
        from_addr: parsed.from_addr,
        to_addrs: parsed.to_addrs,
        date,
        size: f.size.unwrap_or(0),
        flags: flag_bits(f),
        has_attachments: parsed.likely_attachments,
    })
}

/// An error as one readable line for the log: the IMAP parser's errors carry the server's
/// answer as a list of byte values ("input: [42, 32, 49, …]"), which becomes the text itself,
/// cut short; so does the copy it adds ("during parsing of …").
pub fn readable(e: &anyhow::Error) -> String {
    let full = format!("{e:#}");
    let mut out = String::with_capacity(full.len().min(2000));
    let mut rest = full.as_str();
    while let Some(i) = rest.find("input: [") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 8..];
        let Some(end) = after.find(']') else {
            rest = &rest[i..];
            break;
        };
        let bytes: Vec<u8> = after[..end].split(',').filter_map(|n| n.trim().parse().ok()).collect();
        out.push_str(&format!("input: {:?}", clip(&String::from_utf8_lossy(&bytes), 160)));
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    match out.find(" during parsing of \"") {
        Some(i) => {
            let quoted = &out[i + 20..];
            format!("{} during parsing of {:?}", &out[..i], clip(quoted.trim_end_matches('"'), 160))
        }
        None => out,
    }
}

fn clip(s: &str, n: usize) -> String {
    let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= n { one } else { format!("{}…", one.chars().take(n).collect::<String>()) }
}

/// Compress a list of UIDs into an IMAP sequence set, e.g. `1:4,7,9:10`.
pub fn uid_set(uids: &[u32]) -> String {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out = String::new();
    let mut i = 0;
    while i < sorted.len() {
        let start = sorted[i];
        let mut end = start;
        while i + 1 < sorted.len() && sorted[i + 1] == end + 1 {
            i += 1;
            end = sorted[i];
        }
        if !out.is_empty() {
            out.push(',');
        }
        if start == end {
            out.push_str(&start.to_string());
        } else {
            out.push_str(&format!("{start}:{end}"));
        }
        i += 1;
    }
    out
}

/// Decode IMAP modified UTF-7 (RFC 3501 §5.1.3) mailbox names.
pub fn decode_mutf7(s: &str) -> String {
    use base64::Engine;
    let engine = base64::engine::general_purpose::STANDARD_NO_PAD;
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        rest = &rest[pos + 1..];
        let Some(end) = rest.find('-') else {
            out.push('&');
            continue;
        };
        let chunk = &rest[..end];
        rest = &rest[end + 1..];
        if chunk.is_empty() {
            out.push('&');
            continue;
        }
        match engine.decode(chunk.replace(',', "/")) {
            Ok(bytes) => {
                let units: Vec<u16> =
                    bytes.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                out.push_str(&String::from_utf16_lossy(&units));
            }
            Err(_) => {
                out.push('&');
                out.push_str(chunk);
                out.push('-');
            }
        }
    }
    out.push_str(rest);
    out
}

/// Encode a mailbox name in IMAP modified UTF-7 (RFC 3501 §5.1.3): the reverse of
/// [`decode_mutf7`].
pub fn encode_mutf7(s: &str) -> String {
    use base64::Engine;
    let engine = base64::engine::general_purpose::STANDARD_NO_PAD;
    let mut out = String::with_capacity(s.len());
    let mut wide: Vec<u16> = Vec::new();
    let flush = |wide: &mut Vec<u16>, out: &mut String| {
        if wide.is_empty() {
            return;
        }
        let bytes: Vec<u8> = wide.iter().flat_map(|u| u.to_be_bytes()).collect();
        out.push('&');
        out.push_str(&engine.encode(bytes).replace('/', ","));
        out.push('-');
        wide.clear();
    };
    for c in s.chars() {
        if (' '..='~').contains(&c) {
            flush(&mut wide, &mut out);
            if c == '&' {
                out.push_str("&-");
            } else {
                out.push(c);
            }
        } else {
            let mut buf = [0u16; 2];
            wide.extend_from_slice(c.encode_utf16(&mut buf));
        }
    }
    flush(&mut wide, &mut out);
    out
}

/// The raw (modified UTF-7) name of a new folder `name` under `parent` (a raw name; None: at
/// the top), with the server's separator `sep`; or why `name` can't be one.
pub fn new_folder_raw(parent: Option<&str>, name: &str, sep: &str) -> std::result::Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Give the folder a name.".into());
    }
    if !sep.is_empty() && name.contains(sep) {
        return Err(format!("A folder's name can't have \"{sep}\" in it (it separates folders on this server)."));
    }
    if name.contains(['*', '%']) || name.chars().any(char::is_control) {
        return Err("A folder's name can't have * or % in it.".into());
    }
    let own = encode_mutf7(name);
    Ok(match parent {
        Some(p) => format!("{p}{sep}{own}"),
        None => own,
    })
}

/// A folder's raw name after renaming it to `name`: the same parent (the part before its last
/// separator `sep`), the new last part.
pub fn renamed_raw(raw: &str, name: &str, sep: &str) -> std::result::Result<String, String> {
    let parent = if sep.is_empty() { None } else { raw.rsplit_once(sep).map(|(p, _)| p) };
    new_folder_raw(parent, name, sep)
}

/// Server settings for any address: well-known domains first, then the domain's DNS: its MX
/// records, which reveal Google Workspace and Microsoft 365 custom domains, and its
/// `autodiscover` name, which reveals Microsoft 365 when the mail comes in through a filtering
/// service (Mimecast, Proofpoint…) and the MX records are that service's.
pub async fn discover_server(email: &str) -> Option<(&'static str, u16, crate::model::Provider)> {
    use hickory_resolver::proto::rr::{RData, RecordType};
    if let Some(known) = server_for(email) {
        return Some(known);
    }
    let domain = email.rsplit('@').next()?.trim().to_ascii_lowercase();
    let resolver = hickory_resolver::TokioResolver::builder_tokio().ok()?.build().ok()?;
    let limit = std::time::Duration::from_secs(5);
    let (mx, autodiscover) = tokio::join!(
        tokio::time::timeout(limit, resolver.mx_lookup(format!("{domain}."))),
        tokio::time::timeout(limit, resolver.lookup(format!("autodiscover.{domain}."), RecordType::CNAME)),
    );
    let mx: Vec<String> = match mx {
        Ok(Ok(lookup)) => lookup
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                RData::MX(mx) => Some(mx.exchange.to_ascii()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let cnames: Vec<String> = match autodiscover {
        Ok(Ok(lookup)) => lookup
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                RData::CNAME(c) => Some(c.0.to_ascii()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    provider_from_dns(&mx, &cnames)
}

/// The provider a domain's DNS names: its MX hosts first (Google's or Microsoft's), else where
/// its `autodiscover` name points (Microsoft 365's, as Microsoft has admins set it up).
pub fn provider_from_dns(mx: &[String], autodiscover: &[String]) -> Option<(&'static str, u16, crate::model::Provider)> {
    use crate::model::Provider;
    for host in mx {
        let host = host.to_ascii_lowercase();
        let host = host.trim_end_matches('.');
        if is_under(host, "google.com") || is_under(host, "googlemail.com") {
            return Some(("imap.gmail.com", 993, Provider::Gmail));
        }
        // Microsoft 365's MX hosts: `<domain>.mail.protection.outlook.com`, and on newer tenants
        // `<domain>.<x>-v1.mx.microsoft`.
        if is_under(host, "outlook.com") || is_under(host, "mx.microsoft") {
            return Some(("outlook.office365.com", 993, Provider::Outlook));
        }
    }
    for target in autodiscover {
        if target.to_ascii_lowercase().trim_end_matches('.') == "autodiscover.outlook.com" {
            return Some(("outlook.office365.com", 993, Provider::Outlook));
        }
    }
    None
}

/// `host` is `domain` or a name in it (`mx.outlook.com`, not `myoutlook.com`).
fn is_under(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.'))
}

/// Well-known server settings by email domain.
pub fn server_for(email: &str) -> Option<(&'static str, u16, crate::model::Provider)> {
    use crate::model::Provider;
    let domain = email.rsplit('@').next()?.to_ascii_lowercase();
    Some(match domain.as_str() {
        "gmail.com" | "googlemail.com" => ("imap.gmail.com", 993, Provider::Gmail),
        "outlook.com" | "hotmail.com" | "live.com" | "msn.com" => {
            ("outlook.office365.com", 993, Provider::Outlook)
        }
        _ => return None,
    })
}

/// One IMAP command of a Gmail label change (`ServerOp::Labels`).
#[derive(Debug, PartialEq)]
enum LabelStep<'a> {
    /// A user label added by copying the message to its mailbox, by the name the folder list
    /// has. Gmail answers OK to `+X-GM-LABELS` with a name it keeps for itself ("Chats") and
    /// adds nothing; a copy goes to the very mailbox, or is refused (NO) when it's missing.
    Copy(&'a str),
    Store(String),
}

/// The commands of a label change, the additions first: a label is taken off only once the
/// others are on, so a refused one leaves the message where it was rather than in none.
/// System labels (`\Inbox`) are set with X-GM-LABELS, which has no mailbox for some of them.
fn label_steps<'a>(add: &'a [String], remove: &[String]) -> Vec<LabelStep<'a>> {
    use crate::actions::quote;
    let list = |l: &[&String]| l.iter().map(|x| quote(x)).collect::<Vec<_>>().join(" ");
    let (system, user): (Vec<&String>, Vec<&String>) = add.iter().partition(|l| l.starts_with('\\'));
    let mut steps: Vec<LabelStep> = user.into_iter().map(|l| LabelStep::Copy(l)).collect();
    if !system.is_empty() {
        steps.push(LabelStep::Store(format!("+X-GM-LABELS.SILENT ({})", list(&system))));
    }
    if !remove.is_empty() {
        steps.push(LabelStep::Store(format!("-X-GM-LABELS.SILENT ({})", list(&remove.iter().collect::<Vec<_>>()))));
    }
    steps
}

/// The UID an action is addressed to over IMAP. A service's id (Microsoft Graph's) can't be used
/// here: refused, so it's dropped rather than tried again.
fn imap_uid(at: &crate::actions::Remote) -> Result<u32> {
    at.uid().ok_or_else(|| {
        OpRejected(
            "the message is addressed by its Microsoft Graph id, which IMAP can't use: the action was queued while \
             the account's mail went through Microsoft Graph, or the message hasn't synced over IMAP since"
                .into(),
        )
        .into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gmail_label_is_added_by_a_copy_to_its_mailbox_before_the_old_one_comes_off() {
        let s = |l: &[&str]| l.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        // A move to a label: copied there (refused if Gmail has no such mailbox), then out of Inbox.
        let (add, remove) = (s(&["Chats"]), s(&["\\Inbox"]));
        assert_eq!(
            label_steps(&add, &remove),
            vec![LabelStep::Copy("Chats"), LabelStep::Store("-X-GM-LABELS.SILENT (\\Inbox)".into())]
        );
        // Back to the Inbox from a label: the system label set by name, then the label off.
        let (add, remove) = (s(&["\\Inbox"]), s(&["Work/2026"]));
        assert_eq!(
            label_steps(&add, &remove),
            vec![
                LabelStep::Store("+X-GM-LABELS.SILENT (\\Inbox)".into()),
                LabelStep::Store("-X-GM-LABELS.SILENT (\"Work/2026\")".into()),
            ]
        );
        assert_eq!(label_steps(&[], &s(&["Work"])), vec![LabelStep::Store("-X-GM-LABELS.SILENT (\"Work\")".into())]);
    }

    #[test]
    fn an_action_addressed_by_a_service_id_is_refused_over_imap() {
        use crate::actions::Remote;
        assert_eq!(imap_uid(&Remote::Uid(7)).unwrap(), 7);
        let e = imap_uid(&Remote::Id("AAMk-1".into())).unwrap_err();
        assert!(e.is::<OpRejected>(), "dropped, not tried again: {e:#}");
        assert!(e.to_string().contains("Microsoft Graph"), "{e:#}");
    }

    #[test]
    fn providers_from_dns() {
        use crate::model::Provider;
        let p = |mx: &[&str], ad: &[&str]| {
            let mx: Vec<String> = mx.iter().map(|s| s.to_string()).collect();
            let ad: Vec<String> = ad.iter().map(|s| s.to_string()).collect();
            provider_from_dns(&mx, &ad).map(|k| k.2)
        };
        // MX records: Google Workspace, Microsoft 365.
        assert_eq!(p(&["aspmx.l.google.com."], &[]), Some(Provider::Gmail));
        assert_eq!(p(&["example-com.mail.protection.outlook.com."], &[]), Some(Provider::Outlook));
        assert_eq!(p(&["example-com.h-v1.mx.microsoft."], &[]), Some(Provider::Outlook));
        // Only names in their domains: not one that merely ends in the same letters.
        assert_eq!(p(&["mx.myoutlook.com."], &[]), None);
        assert_eq!(p(&["mx.notgoogle.com."], &[]), None);
        // A filtering service's MX: Microsoft 365 by the autodiscover name, else nothing.
        let gateway = ["eu.mx1.filter.example.net.", "eu.mx2.filter.example.net."];
        assert_eq!(p(&gateway, &["autodiscover.outlook.com."]), Some(Provider::Outlook));
        assert_eq!(p(&gateway, &["Autodiscover.Outlook.com"]), Some(Provider::Outlook));
        assert_eq!(p(&gateway, &[]), None);
        // Autodiscover pointing at the company's own Exchange server isn't Microsoft 365's.
        assert_eq!(p(&gateway, &["mail.example.com."]), None);
        // No MX at all (or none found in time): the autodiscover name still counts.
        assert_eq!(p(&[], &["autodiscover.outlook.com."]), Some(Provider::Outlook));
        // The MX decides first.
        assert_eq!(p(&["aspmx.l.google.com."], &["autodiscover.outlook.com."]), Some(Provider::Gmail));
    }

    #[test]
    fn exchange_shows_its_subscribed_folders() {
        let f = |name: &str, role| ListedFolder {
            raw_name: name.into(),
            path: name.split('/').map(str::to_string).collect(),
            role,
            selectable: true,
        };
        let mut folders = vec![
            f("INBOX", Some(FolderRole::Inbox)),
            f("Sent Items", Some(FolderRole::Sent)),
            f("Calendar", None),
            f("Calendar/Birthdays", None),
            f("Contacts", None),
            f("Projects", None),
            f("Projects/Acme", None),
            f("Sync Issues", None),
            f("Sync Issues/Conflicts", None),
            f("Work", None),
        ];
        // Exchange leaves INBOX out of LSUB; "Projects" isn't subscribed, its child is.
        let subscribed = ["Sent Items", "Projects/Acme", "Work"].map(String::from).into_iter().collect();
        keep_subscribed(&mut folders, &subscribed);
        let names: Vec<_> = folders.iter().map(|f| f.raw_name.as_str()).collect();
        assert_eq!(names, ["INBOX", "Sent Items", "Projects", "Projects/Acme", "Work"]);
    }

    #[test]
    fn roles_are_guessed_from_names_only_where_the_server_marks_none() {
        let f = |name: &str, role| ListedFolder {
            raw_name: name.into(),
            path: name.split('/').map(str::to_string).collect(),
            role,
            selectable: true,
        };
        let role_of = |fs: &[ListedFolder], name: &str| fs.iter().find(|f| f.raw_name == name).unwrap().role;
        // Exchange marks "Sent Items" and "Deleted Items"; another app left a "Sent" and a "Trash".
        let mut fs = vec![
            f("INBOX", Some(FolderRole::Inbox)),
            f("Sent Items", Some(FolderRole::Sent)),
            f("Sent", None),
            f("Deleted Items", Some(FolderRole::Trash)),
            f("Trash", None),
            f("Archive", None),
            f("Work/Sent", None),
        ];
        guess_roles(&mut fs);
        assert_eq!(role_of(&fs, "Sent Items"), Some(FolderRole::Sent));
        assert_eq!(role_of(&fs, "Sent"), None, "the server's Sent is Sent Items");
        assert_eq!(role_of(&fs, "Trash"), None);
        assert_eq!(role_of(&fs, "Archive"), Some(FolderRole::Archive), "no folder marked Archive: guessed");
        assert_eq!(role_of(&fs, "Work/Sent"), None, "only top-level folders are guessed");
        // A server that marks none: one folder per role, the better name.
        let mut fs = vec![f("INBOX", Some(FolderRole::Inbox)), f("Sent Items", None), f("Sent", None), f("Drafts", None)];
        guess_roles(&mut fs);
        assert_eq!(role_of(&fs, "Sent"), Some(FolderRole::Sent));
        assert_eq!(role_of(&fs, "Sent Items"), None);
        assert_eq!(role_of(&fs, "Drafts"), Some(FolderRole::Drafts));
    }

    #[test]
    fn mutf7_both_ways() {
        for name in ["INBOX", "Tom & Jerry", "Entwürfe", "日本語", "Ünïcødé & more / stuff", "😀 emoji", "&", "a&b&"] {
            assert_eq!(decode_mutf7(&encode_mutf7(name)), name, "{name}");
        }
        assert_eq!(encode_mutf7("Tom & Jerry"), "Tom &- Jerry");
        assert_eq!(encode_mutf7("Entwürfe"), "Entw&APw-rfe");
        assert_eq!(encode_mutf7("日本語"), "&ZeVnLIqe-");
    }

    #[test]
    fn a_renamed_folder_s_name() {
        assert_eq!(renamed_raw("Work/Clients", "Customers", "/").unwrap(), "Work/Customers");
        assert_eq!(renamed_raw("Receipts", "Bills & Receipts", "/").unwrap(), "Bills &- Receipts");
        assert_eq!(renamed_raw("INBOX.Work", "Job", ".").unwrap(), "INBOX.Job");
        assert!(renamed_raw("Work", "a/b", "/").is_err());
    }

    #[test]
    fn a_new_folder_s_name() {
        assert_eq!(new_folder_raw(None, " Receipts ", "/").unwrap(), "Receipts");
        assert_eq!(new_folder_raw(Some("Work"), "Entwürfe", "/").unwrap(), "Work/Entw&APw-rfe");
        assert_eq!(new_folder_raw(Some("INBOX"), "Projects", ".").unwrap(), "INBOX.Projects");
        assert!(new_folder_raw(None, "  ", "/").is_err());
        assert!(new_folder_raw(None, "a/b", "/").is_err(), "the separator");
        assert!(new_folder_raw(None, "a.b", "/").is_ok(), "another server's separator is fine");
        assert!(new_folder_raw(None, "all*", "/").is_err());
    }

    #[test]
    fn mutf7() {
        assert_eq!(decode_mutf7("INBOX"), "INBOX");
        assert_eq!(decode_mutf7("&ZeVnLIqe-"), "日本語");
        assert_eq!(decode_mutf7("Tom &- Jerry"), "Tom & Jerry");
        assert_eq!(decode_mutf7("Entw&APw-rfe"), "Entwürfe");
    }

    #[test]
    fn sign_in_refusals() {
        let limit = |m| is_limit_error(&classify_sign_in_refusal(m));
        let auth = |m| is_auth_error(&classify_sign_in_refusal(m));
        assert!(limit("[ALERT] Too many simultaneous connections. (Failure)"));
        assert!(limit("[UNAVAILABLE] Server busy, try again later"));
        assert!(limit("[OVERQUOTA] Account exceeded bandwidth limits"));
        assert!(limit("User is authenticated but not connected."), "Exchange Online: retry");
        // ...but not called a connection limit: it's said for what it is.
        let e = classify_sign_in_refusal("User is authenticated but not connected.");
        assert!(is_not_opened_error(&e));
        assert!(!format!("{e}").contains("simultaneous"), "{e}");
        assert!(!is_not_opened_error(&classify_sign_in_refusal("[ALERT] Too many simultaneous connections. (Failure)")));
        assert!(auth("[AUTHENTICATIONFAILED] Invalid credentials (Failure)"));
        assert!(auth("[ALERT] Application-specific password required"));
        assert!(auth("LOGIN failed."));
        assert!(!limit("[AUTHENTICATIONFAILED] Invalid credentials (Failure)"));
    }

    #[test]
    fn network_errors() {
        use std::io::{Error, ErrorKind};
        let io = |kind| anyhow::Error::from(Error::new(kind, "x")).context("connecting to imap.example.com:993");
        assert!(is_network_error(&io(ErrorKind::ConnectionReset)));
        assert!(is_network_error(&io(ErrorKind::TimedOut)));
        assert!(is_network_error(&io(ErrorKind::Other)), "a failed DNS lookup");
        assert!(is_network_error(&disconnected("the computer slept".into()).context("syncing")));
        assert!(!is_network_error(&io(ErrorKind::InvalidData)), "a refused certificate");
        assert!(!is_network_error(&classify_sign_in_refusal("AUTHENTICATE failed.")));
        assert!(!is_network_error(&anyhow!("unexpected answer")));
    }

    #[test]
    fn gmail_label_escapes() {
        assert_eq!(normalize_label(r"\\Inbox"), r"\Inbox");
        assert_eq!(normalize_label(r"\Inbox"), r"\Inbox");
        assert_eq!(normalize_label(r#"Work/Q\"1\""#), r#"Work/Q"1""#);
        assert_eq!(normalize_label("Plain"), "Plain");
    }

    #[test]
    fn parse_errors_read_as_text() {
        let raw: Vec<String> = b"* 141 FETCH (UID 3081 BODYSTRUCTURE ((\"MIXED\"".iter().map(|b| b.to_string()).collect();
        let e = anyhow::anyhow!("io: Error(Error {{ input: [{}], code: TakeWhile1 }}) during parsing of \"* 141 FETCH (UID 3081 BODYSTRUCTURE ((\\\"MIXED\\\" {}\"", raw.join(", "), "x".repeat(400));
        let r = readable(&e);
        assert!(r.contains(r#"input: "* 141 FETCH (UID 3081 BODYSTRUCTURE ((\"MIXED\"""#), "{r}");
        assert!(!r.contains("42, 32"), "{r}");
        assert!(r.len() < 500, "cut short: {r}");
        assert_eq!(readable(&anyhow::anyhow!("plain")), "plain");
    }

    #[test]
    fn uid_sets() {
        assert_eq!(uid_set(&[1, 2, 3, 4, 7, 9, 10]), "1:4,7,9:10");
        assert_eq!(uid_set(&[5]), "5");
    }
}

#[cfg(test)]
mod discovery_tests {
    /// Hits the network; run with `cargo test -- --ignored`.
    #[tokio::test]
    #[ignore]
    /// Another domain: DISCOVER_EMAIL=x@<domain> DISCOVER_IMAP=<the server it should find>.
    async fn workspace_domain_via_mx() {
        let found = super::discover_server(&std::env::var("DISCOVER_EMAIL").unwrap_or("x@google.com".into())).await;
        let want = std::env::var("DISCOVER_IMAP").unwrap_or("imap.gmail.com".into());
        assert_eq!(found.map(|f| f.0), Some(want.as_str()));
    }
}

/// The server can't carry out an action as planned (not a connection problem): it's undone
/// rather than retried, like a NO/BAD response.
#[derive(Debug)]
pub struct OpRejected(pub String);

impl std::fmt::Display for OpRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for OpRejected {}

/// The server took a keyword of ours (a tag, a snooze time) without an error, but the message
/// doesn't have it: it doesn't keep them, whatever its PERMANENTFLAGS say. Undone like a NO,
/// and the account is marked as not keeping keywords.
#[derive(Debug)]
pub struct KeywordsNotKept;

impl std::fmt::Display for KeywordsNotKept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("this account's mail server took the tag but didn't keep it, so it can't keep tags or snooze times (it says it does, but drops them)")
    }
}

impl std::error::Error for KeywordsNotKept {}

#[cfg(test)]
mod wake_tests {
    use super::*;

    /// lettre brings in a second rustls backend: TLS setup must not panic over the choice.
    #[test]
    fn tls_setup_with_two_crypto_backends() {
        let _ = tls_config();
    }

    #[tokio::test]
    async fn a_wake_ends_a_waiting_command_at_once() {
        let activity = Activity::default();
        let wait = stall_timeout(&activity, Duration::from_secs(60), "waiting", std::future::pending::<()>());
        let wake = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            wake_signal().send_modify(|g| *g += 1);
        };
        let started = std::time::Instant::now();
        let (r, ()) = tokio::join!(wait, wake);
        let e = r.unwrap_err().to_string();
        assert!(e.contains("slept"), "{e}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
