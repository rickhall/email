//! Signing in with OAuth 2.0 (Microsoft: outlook.com and Microsoft 365).
//!
//! The authorization-code flow for native apps (RFC 8252): the system browser opens Microsoft's
//! sign-in page; Microsoft redirects to a one-time listener on 127.0.0.1, carrying a code the
//! app exchanges for tokens. PKCE (RFC 7636) stands in for a client secret, which a desktop app
//! can't keep. The refresh token is kept in the keychain (like a password); access tokens last
//! about an hour and are renewed shortly before they expire, so each connection gets a current
//! one (XOAUTH2 for IMAP and SMTP).

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// The app's registration in Microsoft Entra (multitenant + personal accounts, public client,
/// redirect `http://localhost`). Not a secret: it only names the app on the consent screen.
pub const MICROSOFT_CLIENT_ID: &str = "63148c30-ac9b-4082-a4c8-9f9f0624564b";
/// A Microsoft account's contacts (`ocontacts`): a sign-in of their own, asked for when they're
/// connected, so an organization that keeps this for its administrator doesn't stop the mail.
pub const MICROSOFT_CONTACTS_SCOPES: &str = "https://graph.microsoft.com/Contacts.ReadWrite offline_access openid email";
/// A work account's company directory (`directory`): names, addresses and photos of coworkers.
/// A sign-in of its own too. (Phone numbers and titles would need an administrator's approval.)
pub const MICROSOFT_DIRECTORY_SCOPES: &str = "https://graph.microsoft.com/User.ReadBasic.All offline_access openid email";

const MICROSOFT_AUTHORIZE: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN_HOST: &str = "login.microsoftonline.com";
const MICROSOFT_TOKEN_PATH: &str = "/common/oauth2/v2.0/token";
/// Mail over IMAP and SMTP, a refresh token, and the address (from the ID token).
const MICROSOFT_SCOPES: &str =
    "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email";

/// Microsoft Graph, for what IMAP can't keep on Exchange: tags as Outlook categories (on the
/// messages, and the account's list of them with their colours) and the app's own markers
/// (snooze times) in a property of its own. Consented together with the mail scopes at
/// sign-in; tokens for it come from the same refresh token.
pub const GRAPH_SCOPES: &str =
    "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/MailboxSettings.ReadWrite offline_access";

/// Sending through Microsoft Graph (an account whose mail goes through it). Asked for at sign-in
/// only for a personal account (`personal_address`), whose SMTP Microsoft can turn off and which
/// has no administrator to approve it; a work account's organization may keep it for its
/// administrator, and asked for with the rest it would block the whole sign-in. Its tokens are
/// asked for apart, so where it isn't allowed (yet) mail goes over SMTP and the rest carries on.
pub const GRAPH_SEND_SCOPES: &str = "https://graph.microsoft.com/Mail.Send offline_access";

/// A shared mailbox's mail through Graph: reading it, and sending from it. Work and school
/// accounts only (personal ones aren't offered these), and an organization may keep them for its
/// administrator, so asked for in a sign-in of their own when an account's shared mailboxes move
/// to Graph and they aren't allowed yet, never in the usual one.
pub const GRAPH_SHARED_SCOPES: &str = "https://graph.microsoft.com/Mail.ReadWrite.Shared offline_access";
pub const GRAPH_SHARED_SEND_SCOPES: &str = "https://graph.microsoft.com/Mail.Send.Shared offline_access";

/// How long the browser sign-in may take before the app stops waiting.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// A refused Graph renewal is tried again after this long.
const GRAPH_RETRY: Duration = Duration::from_secs(60 * 60);
/// Renew an access token this long before it expires.
const RENEW_EARLY: Duration = Duration::from_secs(5 * 60);

/// The server (or the user) refused: the refresh token is no good (revoked, expired, password
/// changed). Only a new sign-in helps.
#[derive(Debug)]
pub struct SignInNeeded(pub String);

impl SignInNeeded {
    /// Microsoft wants a second step (a code, the phone) it wasn't given: the organization began
    /// to ask for it, or this is somewhere new (AADSTS50074, 50076), or it isn't set up (50079).
    pub fn second_step(&self) -> bool {
        ["AADSTS50074", "AADSTS50076", "AADSTS50079"].iter().any(|c| self.0.contains(c))
    }
}

impl std::fmt::Display for SignInNeeded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "You need to sign in again: {}", self.0)
    }
}

impl std::error::Error for SignInNeeded {}

#[derive(Debug, Clone)]
pub struct Tokens {
    pub access_token: String,
    /// Microsoft may send a new one with a renewal; keep it instead of the old.
    pub refresh_token: Option<String>,
    pub expires_in: u64,
    pub id_token: Option<String>,
    /// What was granted, space-separated: Google lets the user untick a permission on its page.
    pub scope: Option<String>,
}

// ------------------------------------------------------------- PKCE

fn random_url_safe(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    aws_lc_rs::rand::fill(&mut buf).expect("system randomness");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

/// A PKCE verifier and its S256 challenge.
pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl Pkce {
    pub fn new() -> Pkce {
        let verifier = random_url_safe(48); // 64 characters
        let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, verifier.as_bytes());
        let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest.as_ref());
        Pkce { verifier, challenge }
    }
}

impl Default for Pkce {
    fn default() -> Self {
        Pkce::new()
    }
}

// ------------------------------------------------------------- the browser sign-in

/// Microsoft's sign-in page for this attempt. `login_hint` fills in the address.
/// `graph`: also ask for Microsoft Graph (`GRAPH_SCOPES`, and sending through it), consented
/// together with the mail scopes so the one refresh token serves both.
pub fn microsoft_authorize_url(redirect: &str, state: &str, challenge: &str, login_hint: Option<&str>, graph: bool) -> String {
    microsoft_authorize_url_for(redirect, state, challenge, login_hint, &microsoft_scopes(graph, false, false))
}

/// What a Microsoft sign-in asks for: the mail; `graph`, Graph too (as allowed for tags and
/// snooze); `send`, sending through Graph (`GRAPH_SEND_SCOPES`); `shared`, shared mailboxes
/// through Graph (`GRAPH_SHARED_SCOPES`, `GRAPH_SHARED_SEND_SCOPES`).
pub fn microsoft_scopes(graph: bool, send: bool, shared: bool) -> String {
    let mut scopes = MICROSOFT_SCOPES.to_string();
    if graph || send || shared {
        scopes += &format!(" {GRAPH_SCOPES}");
    }
    if send {
        scopes += " https://graph.microsoft.com/Mail.Send";
    }
    if shared {
        scopes += " https://graph.microsoft.com/Mail.ReadWrite.Shared https://graph.microsoft.com/Mail.Send.Shared";
    }
    scopes
}

/// An address of Microsoft's own for personal accounts (outlook.com, hotmail.co.uk, live.de,
/// msn.com…): no organization, so nothing an administrator must approve first. A personal account
/// on a domain of its own isn't told apart; it sends over SMTP.
pub fn personal_address(email: &str) -> bool {
    let domain = email.rsplit_once('@').map_or("", |(_, d)| d).to_ascii_lowercase();
    let first = domain.split('.').next().unwrap_or("");
    domain.contains('.') && ["outlook", "hotmail", "live", "msn", "windowslive"].contains(&first)
}

/// [`microsoft_authorize_url`] for these `scopes`.
pub fn microsoft_authorize_url_for(redirect: &str, state: &str, challenge: &str, login_hint: Option<&str>, scopes: &str) -> String {
    let mut q = form_urlencoded::Serializer::new(String::new());
    q.append_pair("client_id", MICROSOFT_CLIENT_ID)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect)
        .append_pair("response_mode", "query")
        .append_pair("scope", scopes)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");
    if let Some(hint) = login_hint {
        q.append_pair("login_hint", hint);
    }
    format!("{MICROSOFT_AUTHORIZE}?{}", q.finish())
}

/// What the browser comes back with.
pub struct Redirect {
    listener: TcpListener,
    pub uri: String,
    state: String,
}

impl Redirect {
    /// A one-time listener on a free loopback port (Microsoft accepts any port for
    /// `http://localhost`).
    pub async fn listen() -> Result<Redirect> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.context("opening a local port for the sign-in")?;
        let port = listener.local_addr()?.port();
        Ok(Redirect { listener, uri: format!("http://localhost:{port}"), state: random_url_safe(16) })
    }

    pub fn state(&self) -> &str {
        &self.state
    }

    /// Wait for the browser's redirect and return the authorization code. Requests that aren't
    /// the redirect (a favicon) are answered and ignored.
    pub async fn code(self) -> Result<String> {
        tokio::time::timeout(SIGN_IN_TIMEOUT, async {
            loop {
                let (mut stream, _) = self.listener.accept().await?;
                let Some(target) = read_request_target(&mut stream).await else { continue };
                let Some(query) = target.split_once('?').map(|(_, q)| q.to_string()) else {
                    respond(&mut stream, 404, "").await;
                    continue;
                };
                let params: std::collections::HashMap<String, String> =
                    form_urlencoded::parse(query.as_bytes()).into_owned().collect();
                if params.get("state").map(String::as_str) != Some(self.state.as_str()) {
                    respond(&mut stream, 400, &page(Outcome::Problem, "This isn't the sign-in Email is waiting for", "Close this tab and start the sign-in again from Email.")).await;
                    continue;
                }
                if let Some(code) = params.get("code") {
                    respond(&mut stream, 200, &page(Outcome::Done, "You're signed in", "That's all this page was for. You can close this tab and go back to Email.")).await;
                    return Ok(code.clone());
                }
                let why = params.get("error_description").or_else(|| params.get("error")).cloned().unwrap_or_default();
                respond(&mut stream, 200, &page(Outcome::Problem, "The sign-in didn't finish", "You can close this tab. Email shows what happened.")).await;
                return Err(SignInNeeded(why).into());
            }
        })
        .await
        .map_err(|_| anyhow!("Gave up waiting for the sign-in in the browser."))?
    }
}

/// The request line's target ("/?code=…") of an HTTP request.
async fn read_request_target(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 64 * 1024 {
        let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut chunk)).await.ok()?.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let line = String::from_utf8_lossy(&buf);
    let mut parts = line.lines().next()?.split(' ');
    (parts.next()? == "GET").then(|| parts.next().map(str::to_string))?
}

async fn respond(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Not Found",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Done,
    Problem,
}

/// The page the browser shows once it's back from the sign-in: the app's icon with a check (or
/// a warning), in the website's colors, light or dark as the system is. Self-contained: it's
/// served from the one-time listener, which answers nothing else.
fn page(outcome: Outcome, heading: &str, text: &str) -> String {
    const ICON: &[u8] = include_bytes!("../../../app/src-tauri/icons/128x128.png");
    let icon = base64::engine::general_purpose::STANDARD.encode(ICON);
    let (badge, mark) = match outcome {
        Outcome::Done => ("var(--ok)", "<path d='M7 12.5l3.2 3.2L17 9' fill='none' stroke='#fff' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'/>"),
        Outcome::Problem => ("var(--warn)", "<path d='M12 7v6' stroke='#fff' stroke-width='2.6' stroke-linecap='round'/><circle cx='12' cy='17' r='1.5' fill='#fff'/>"),
    };
    format!(
        "<!doctype html><html lang=en><meta charset=utf-8>\
         <meta name=viewport content='width=device-width, initial-scale=1'>\
         <title>{heading} · Email</title><link rel=icon href='data:image/png;base64,{icon}'>\
         <style>\
         :root{{--bg:#fbfaf8;--card:#fff;--text:#1f1d1a;--muted:#5f5a53;--rule:#e4e0da;--ok:#2e8b57;--warn:#c4661f;color-scheme:light}}\
         @media (prefers-color-scheme:dark){{:root{{--bg:#18191b;--card:#212225;--text:#e9e7e3;--muted:#a5a19a;--rule:#33342f;--ok:#3fa56b;--warn:#d9822b;color-scheme:dark}}}}\
         body{{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);\
         font:17px/1.6 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;padding:20px;box-sizing:border-box}}\
         main{{background:var(--card);border:1px solid var(--rule);border-radius:16px;padding:40px 44px;max-width:26rem;text-align:center;\
         box-shadow:0 8px 30px rgb(0 0 0/.06)}}\
         .icon{{position:relative;width:88px;height:88px;margin:0 auto 20px}}\
         .icon img{{width:88px;height:88px;display:block}}\
         .icon svg{{position:absolute;right:-6px;bottom:-6px;width:36px;height:36px;border-radius:50%;background:{badge};border:3px solid var(--card)}}\
         h1{{font-size:1.45rem;line-height:1.25;margin:0 0 8px}}\
         p{{margin:0;color:var(--muted)}}\
         </style>\
         <main><div class=icon><img src='data:image/png;base64,{icon}' alt=''>\
         <svg viewBox='0 0 24 24' aria-hidden=true>{mark}</svg></div>\
         <h1>{heading}</h1><p>{text}</p></main></html>"
    )
}

// ------------------------------------------------------------- tokens

/// Trade the browser's code for tokens.
pub async fn microsoft_exchange(code: &str, verifier: &str, redirect: &str) -> Result<Tokens> {
    microsoft_exchange_for(code, verifier, redirect, MICROSOFT_SCOPES).await
}

/// [`microsoft_exchange`], for an access token for these `scopes` (one resource).
pub async fn microsoft_exchange_for(code: &str, verifier: &str, redirect: &str, scopes: &str) -> Result<Tokens> {
    token_request(&[
        ("client_id", MICROSOFT_CLIENT_ID),
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect),
        ("code_verifier", verifier),
        ("scope", scopes),
    ])
    .await
}

/// A new access token from a refresh token.
pub async fn microsoft_refresh(refresh_token: &str) -> Result<Tokens> {
    microsoft_refresh_for(refresh_token, MICROSOFT_SCOPES).await
}

/// A new access token for `scopes` (one resource: mail, or Graph) from a refresh token.
pub async fn microsoft_refresh_for(refresh_token: &str, scopes: &str) -> Result<Tokens> {
    token_request(&[
        ("client_id", MICROSOFT_CLIENT_ID),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("scope", scopes),
    ])
    .await
}

async fn token_request(form: &[(&str, &str)]) -> Result<Tokens> {
    let body = form_urlencoded::Serializer::new(String::new()).extend_pairs(form).finish();
    let (status, text) = post_form(MICROSOFT_TOKEN_HOST, MICROSOFT_TOKEN_PATH, &body).await?;
    let v: serde_json::Value =
        serde_json::from_str(&text).with_context(|| format!("unexpected answer from Microsoft (HTTP {status})"))?;
    if status != 200 {
        let code = v["error"].as_str().unwrap_or("error");
        let why = v["error_description"].as_str().unwrap_or("").lines().next().unwrap_or("").to_string();
        // invalid_grant: the refresh token or code is no good; interaction_required: consent.
        if matches!(code, "invalid_grant" | "interaction_required" | "consent_required" | "unauthorized_client") {
            return Err(SignInNeeded(format!("{code}: {why}")).into());
        }
        bail!("Microsoft refused the sign-in ({code}): {why}");
    }
    Ok(Tokens {
        access_token: v["access_token"].as_str().ok_or_else(|| anyhow!("no access token in Microsoft's answer"))?.to_string(),
        refresh_token: v["refresh_token"].as_str().map(str::to_string),
        expires_in: v["expires_in"].as_u64().unwrap_or(3600),
        id_token: v["id_token"].as_str().map(str::to_string),
        scope: v["scope"].as_str().map(str::to_string),
    })
}

/// POST a form over HTTPS (one request, then the connection closes): (status, body).
async fn post_form(host: &str, path: &str, body: &str) -> Result<(u16, String)> {
    https(host, "POST", path, &[("Content-Type", "application/x-www-form-urlencoded")], body).await
}

/// GET a Graph path (`/v1.0/...`) with `auth` ("Bearer …").
pub async fn graph_get(auth: &str, path: &str) -> Result<(u16, String)> {
    https("graph.microsoft.com", "GET", path, &[("Authorization", auth)], "").await
}

/// One HTTPS request (HTTP/1.1, a new connection each time); its status and body.
pub(crate) async fn https(host: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> Result<(u16, String)> {
    let (status, _, body) = https_raw(host, method, path, headers, body.as_bytes(), None).await?;
    Ok((status, String::from_utf8_lossy(&body).into_owned()))
}

/// How long an answer may go without data before it's given up.
const QUIET_LIMIT: Duration = Duration::from_secs(60);

/// Answers a request in place of the service it's for: `(host, method, path, body)`, to a status
/// and the answer's body.
pub type StandIn = Box<dyn Fn(&str, &str, &str, &[u8]) -> (u16, Vec<u8>) + Send + Sync>;
static STAND_IN: std::sync::OnceLock<StandIn> = std::sync::OnceLock::new();

/// For the tests: from now on `answer` answers every request made here ([`https_raw`]: Graph's
/// and Microsoft's sign-in), and none goes out. Only code can ask for it, once: no setting or
/// environment variable does, as these requests carry the accounts' tokens.
#[doc(hidden)]
pub fn stand_in(answer: StandIn) {
    assert!(STAND_IN.set(answer).is_ok(), "one for the whole process");
}

/// [`https`] with the answer's head (status line and headers) and its body as bytes, recording
/// on `activity` as data comes in. An answer gives up after `QUIET_LIMIT` without data, not
/// after a total time: a large message on a slow link goes on as long as it's arriving.
pub(crate) async fn https_raw(
    host: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
    activity: Option<&crate::imap::Activity>,
) -> Result<(u16, String, Vec<u8>)> {
    if let Some(answer) = STAND_IN.get() {
        let (status, body) = answer(host, method, path, body);
        if let Some(a) = activity {
            a.touch();
        }
        return Ok((status, format!("HTTP/1.1 {status}\r\n"), body));
    }
    let tcp = tokio::time::timeout(Duration::from_secs(20), crate::net::connect(host, 443))
        .await
        .map_err(|_| anyhow!("connecting to {host} timed out"))?
        .with_context(|| format!("connecting to {host}"))?;
    let name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())?;
    let mut tls = tokio_rustls::TlsConnector::from(crate::imap::tls_config()).connect(name, tcp).await?;
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n");
    for (k, v) in headers {
        request.push_str(&format!("{k}: {v}\r\n"));
    }
    request.push_str(&format!(
        "Content-Length: {}\r\nAccept: application/json\r\nConnection: close\r\nUser-Agent: Email\r\n\r\n",
        body.len()
    ));
    let request = [request.as_bytes(), body].concat();
    exchange(&mut tls, host, &request, activity).await
}

/// Send `request` over `tls` and read the whole answer (see `https_raw`).
async fn exchange<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    tls: &mut S,
    host: &str,
    request: &[u8],
    activity: Option<&crate::imap::Activity>,
) -> Result<(u16, String, Vec<u8>)> {
    // In pieces, so a large message on a slow link goes on as long as it's getting through. Each
    // flushed: the TLS stream keeps what the network doesn't take at once, and reading the answer
    // doesn't send it, so a large request's end stayed here while the server waited for it.
    for piece in request.chunks(64 * 1024) {
        let sent = async {
            tls.write_all(piece).await?;
            tls.flush().await
        };
        tokio::time::timeout(QUIET_LIMIT, sent).await.map_err(|_| anyhow!("{host} stopped taking what was being sent"))??;
        if let Some(a) = activity {
            a.touch();
        }
    }
    let mut raw = Vec::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match tokio::time::timeout(QUIET_LIMIT, tls.read(&mut buf)).await {
            Err(_) => bail!("{host} stopped answering"),
            Ok(Ok(n)) => n,
            // A server may close without TLS close_notify once it has sent everything.
            Ok(Err(_)) => 0,
        };
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(a) = activity {
            a.touch();
        }
    }
    parse_response(&raw)
}

/// An answer that ended before all of it was there (the connection dropped partway): what came
/// isn't used, as half a message or attachment would be kept as if it were whole. `status` says
/// what became of the request itself.
#[derive(Debug)]
pub(crate) struct CutOff {
    pub status: u16,
}

impl std::fmt::Display for CutOff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the connection ended before the whole answer had arrived")
    }
}

impl std::error::Error for CutOff {}

/// Status, head and body of an HTTP/1.1 response (plain or chunked). One shorter than its
/// Content-Length, or without its last (empty) chunk, is `CutOff`. An answer that gives neither
/// ends with the connection, so there's no telling: it's taken as it is.
fn parse_response(raw: &[u8]) -> Result<(u16, String, Vec<u8>)> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| anyhow!("incomplete answer"))?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body = raw[split + 4..].to_vec();
    let status: u16 = head.split(' ').nth(1).and_then(|s| s.parse().ok()).ok_or_else(|| anyhow!("no HTTP status"))?;
    let chunked = head.lines().any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    if chunked {
        let mut out = Vec::new();
        let mut rest = &body[..];
        loop {
            let Some(eol) = rest.windows(2).position(|w| w == b"\r\n") else { return Err(CutOff { status }.into()) };
            let size = usize::from_str_radix(String::from_utf8_lossy(&rest[..eol]).split(';').next().unwrap_or("").trim(), 16)
                .map_err(|_| anyhow!("bad chunk"))?;
            rest = &rest[eol + 2..];
            if size == 0 {
                break;
            }
            if rest.len() < size {
                return Err(CutOff { status }.into());
            }
            out.extend_from_slice(&rest[..size]);
            rest = rest.get(size + 2..).unwrap_or(&[]);
        }
        body = out;
    } else if let Some(length) = head.lines().find_map(|l| {
        let (name, value) = l.split_once(':')?;
        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok())?
    }) {
        if body.len() < length {
            return Err(CutOff { status }.into());
        }
        body.truncate(length);
    }
    Ok((status, head, body))
}

// ------------------------------------------------------------- Google (mail, Contacts)

const GOOGLE_AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_HOST: &str = "oauth2.googleapis.com";
/// Contacts, read and write; and who signed in (the ID token's address).
pub const GOOGLE_CONTACTS_SCOPES: &str = "https://www.googleapis.com/auth/contacts openid email";
/// Mail (IMAP and SMTP take only this scope, Google's "restricted" one); and who signed in.
pub const GOOGLE_MAIL_SCOPES: &str = "https://mail.google.com/ openid email";

/// The user's own OAuth client (a Desktop app client made in Google Cloud Console).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct GoogleClient {
    pub id: String,
    pub secret: String,
}

/// The app's own client, built into release builds (CI sets `MAIL_GOOGLE_CLIENT_ID` and
/// `MAIL_GOOGLE_CLIENT_SECRET` from its secrets); None in a build without them. Google says a
/// desktop app's secret can't be kept secret: it only goes with the ID, PKCE protects the sign-in.
pub fn built_in_google_client() -> Option<GoogleClient> {
    let id = option_env!("MAIL_GOOGLE_CLIENT_ID").unwrap_or("").trim();
    let secret = option_env!("MAIL_GOOGLE_CLIENT_SECRET").unwrap_or("").trim();
    (!id.is_empty() && !secret.is_empty()).then(|| GoogleClient { id: id.to_string(), secret: secret.to_string() })
}

/// Google wants the loopback address itself (localhost "may cause issues").
pub fn google_redirect(uri: &str) -> String {
    uri.replace("://localhost:", "://127.0.0.1:")
}

pub fn google_authorize_url(
    client: &GoogleClient,
    scopes: &str,
    redirect: &str,
    state: &str,
    challenge: &str,
    login_hint: Option<&str>,
) -> String {
    let mut q = form_urlencoded::Serializer::new(String::new());
    q.append_pair("client_id", &client.id)
        .append_pair("redirect_uri", redirect)
        .append_pair("response_type", "code")
        .append_pair("scope", scopes)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("access_type", "offline")
        // A refresh token every time (connecting again after a disconnect).
        .append_pair("prompt", "consent");
    if let Some(hint) = login_hint {
        q.append_pair("login_hint", hint);
    }
    format!("{GOOGLE_AUTHORIZE}?{}", q.finish())
}

/// Whether Google's answer grants mail: the user can leave it unticked on Google's page.
pub fn grants_google_mail(tokens: &Tokens) -> bool {
    tokens.scope.as_deref().is_none_or(|s| s.split_whitespace().any(|x| x == "https://mail.google.com/"))
}

pub async fn google_exchange(client: &GoogleClient, code: &str, verifier: &str, redirect: &str) -> Result<Tokens> {
    google_token(&[
        ("client_id", client.id.as_str()),
        ("client_secret", client.secret.as_str()),
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect),
        ("code_verifier", verifier),
    ])
    .await
}

pub async fn google_refresh(client: &GoogleClient, refresh_token: &str) -> Result<Tokens> {
    google_token(&[
        ("client_id", client.id.as_str()),
        ("client_secret", client.secret.as_str()),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
    ])
    .await
}

async fn google_token(form: &[(&str, &str)]) -> Result<Tokens> {
    let body = form_urlencoded::Serializer::new(String::new()).extend_pairs(form).finish();
    let (status, text) = post_form(GOOGLE_TOKEN_HOST, "/token", &body).await?;
    let v: serde_json::Value =
        serde_json::from_str(&text).with_context(|| format!("unexpected answer from Google (HTTP {status})"))?;
    if status != 200 {
        let code = v["error"].as_str().unwrap_or("error");
        let why = v["error_description"].as_str().unwrap_or("").to_string();
        // invalid_grant: revoked, expired (a client in "Testing" expires them after 7 days).
        if code == "invalid_grant" {
            return Err(anyhow!(crate::gcontacts::PeopleError::SignIn(why)));
        }
        bail!("Google refused the sign-in ({code}): {why}");
    }
    Ok(Tokens {
        access_token: v["access_token"].as_str().ok_or_else(|| anyhow!("no access token in Google's answer"))?.to_string(),
        refresh_token: v["refresh_token"].as_str().map(str::to_string),
        expires_in: v["expires_in"].as_u64().unwrap_or(3600),
        id_token: v["id_token"].as_str().map(str::to_string),
        scope: v["scope"].as_str().map(str::to_string),
    })
}

/// The signed-in address from an ID token (its payload, not checked: it came straight from
/// Microsoft over TLS). `email`, else `preferred_username` (the sign-in name, an address for
/// mail accounts).
pub fn email_from_id_token(id_token: &str) -> Option<String> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    v["email"]
        .as_str()
        .or_else(|| v["preferred_username"].as_str())
        .filter(|s| s.contains('@'))
        .map(|s| s.trim().to_ascii_lowercase())
}

// ------------------------------------------------------------- a signed-in account

/// Where an account's refresh token is kept, and how a rotated one is saved.
pub trait TokenStore: Send + Sync {
    fn refresh_token(&self, email: &str) -> Result<String>;
    fn save_refresh_token(&self, email: &str, token: &str) -> Result<()>;
}

/// Where an account's Graph refresh token is kept: apart from the mail one. A token renewed for
/// mail comes back good for mail only (personal accounts), so sharing one let mail's renewals
/// take Graph's permission away (AADSTS70000 "scopes … unauthorized or expired").
pub fn graph_key(email: &str) -> String {
    format!("{email}#graph")
}

/// Where the refresh token of an account's Outlook contacts is kept (`MICROSOFT_CONTACTS_SCOPES`).
pub fn contacts_key(email: &str) -> String {
    format!("{email}#contacts")
}

/// Where the refresh token for an account's directory is kept (`MICROSOFT_DIRECTORY_SCOPES`).
pub fn directory_key(email: &str) -> String {
    format!("{email}#directory")
}

/// Where an account signed in with Google keeps the client it signed in with: its refresh token
/// works only with that one, whatever client Settings has later.
pub fn google_client_key(email: &str) -> String {
    format!("{email}#google-client")
}

/// Who renews a session's tokens.
pub enum Issuer {
    /// Microsoft, for these scopes: mail (IMAP, SMTP) or Graph.
    Microsoft(&'static str),
    /// Google, with the client the account signed in with.
    Google(GoogleClient),
}

/// Current access tokens for one signed-in account (Microsoft or Google), renewed when they're
/// about to expire.
pub struct Session {
    email: String,
    /// The refresh token's entry in the store (`email`, or `graph_key(email)` for Graph).
    key: String,
    issuer: Issuer,
    store: Arc<dyn TokenStore>,
    /// The access token and when it expires, by the wall clock: the monotonic clock stops
    /// while the computer sleeps, so after a night asleep a token would look fresh when it
    /// expired hours ago.
    current: tokio::sync::Mutex<Option<(String, SystemTime)>>,
    /// The last renewal was refused: don't hammer the server until a new sign-in (mail), or
    /// (Graph, whose refusal can be a one-off: a token two renewals raced for) until the time
    /// given, when it tries again.
    refused: Mutex<Option<(String, Option<SystemTime>)>>,
}

impl Session {
    /// A Microsoft account's mail.
    pub fn new(email: &str, store: Arc<dyn TokenStore>) -> Session {
        Self::with(email, email.to_string(), store, Issuer::Microsoft(MICROSOFT_SCOPES))
    }

    /// A Google account's mail, renewed with the client it signed in with.
    pub fn google(email: &str, client: GoogleClient, store: Arc<dyn TokenStore>) -> Session {
        Self::with(email, email.to_string(), store, Issuer::Google(client))
    }

    /// Tokens for Microsoft Graph (`GRAPH_SCOPES`), from the account's own Graph refresh token
    /// (`graph_key`; an account set up before there was one starts from the mail one, once).
    pub fn graph(email: &str, store: Arc<dyn TokenStore>) -> Session {
        Self::with(email, graph_key(email), store, Issuer::Microsoft(GRAPH_SCOPES))
    }

    /// A Microsoft account's contacts, from the refresh token of their own sign-in.
    pub fn contacts(email: &str, store: Arc<dyn TokenStore>) -> Session {
        Self::with(email, contacts_key(email), store, Issuer::Microsoft(MICROSOFT_CONTACTS_SCOPES))
    }

    /// A work account's directory, from the refresh token of its own sign-in.
    pub fn directory(email: &str, store: Arc<dyn TokenStore>) -> Session {
        Self::with(email, directory_key(email), store, Issuer::Microsoft(MICROSOFT_DIRECTORY_SCOPES))
    }

    /// A session from the same refresh token for other Microsoft `scopes` (Graph's, for
    /// sending: `GRAPH_SEND_SCOPES`).
    pub fn for_scopes(&self, scopes: &'static str) -> Session {
        Self::with(&self.email, self.key.clone(), self.store.clone(), Issuer::Microsoft(scopes))
    }

    fn with(email: &str, key: String, store: Arc<dyn TokenStore>, issuer: Issuer) -> Session {
        Session { email: email.to_string(), key, issuer, store, current: tokio::sync::Mutex::new(None), refused: Mutex::new(None) }
    }

    /// Its last renewal was refused (it won't try again until a new sign-in, or for Graph a
    /// while): a session made afresh is wanted.
    pub fn is_refused(&self) -> bool {
        self.refused.lock().unwrap().is_some()
    }

    /// A token good for at least a few more minutes.
    pub async fn access_token(&self) -> Result<String> {
        {
            let mut refused = self.refused.lock().unwrap();
            match refused.clone() {
                Some((_, Some(until))) if SystemTime::now() >= until => *refused = None,
                Some((why, _)) => return Err(SignInNeeded(why).into()),
                None => {}
            }
        }
        let mut current = self.current.lock().await;
        if let Some((token, until)) = current.as_ref() {
            if SystemTime::now() + RENEW_EARLY < *until {
                return Ok(token.clone());
            }
        }
        // Its own entry; else (Graph, set up before it had one) the mail one, to be kept apart now.
        let (refresh, borrowed) = match self.store.refresh_token(&self.key) {
            Ok(t) => (t, false),
            Err(_) if self.key != self.email => (self.store.refresh_token(&self.email)?, true),
            Err(e) => return Err(e),
        };
        let answer = match &self.issuer {
            Issuer::Microsoft(scopes) => microsoft_refresh_for(&refresh, scopes).await,
            // Google's refusal (invalid_grant: revoked, expired) is the same thing here.
            Issuer::Google(client) => google_refresh(client, &refresh).await.map_err(|e| match e.downcast_ref::<crate::gcontacts::PeopleError>() {
                Some(crate::gcontacts::PeopleError::SignIn(why)) => anyhow!(SignInNeeded(format!("Google: {why}"))),
                _ => e,
            }),
        };
        let tokens = match answer {
            Ok(t) => t,
            Err(e) => {
                if let Some(s) = e.downcast_ref::<SignInNeeded>() {
                    let retry = (self.key != self.email).then(|| SystemTime::now() + GRAPH_RETRY);
                    *self.refused.lock().unwrap() = Some((s.0.clone(), retry));
                }
                return Err(e);
            }
        };
        let renewed = tokens.refresh_token.as_deref().filter(|t| *t != refresh);
        if let Some(keep) = renewed.or(borrowed.then_some(refresh.as_str())) {
            if let Err(e) = self.store.save_refresh_token(&self.key, keep) {
                tracing::warn!("saving the renewed sign-in: {e:#}");
            }
        }
        let until = SystemTime::now() + Duration::from_secs(tokens.expires_in);
        *current = Some((tokens.access_token.clone(), until));
        Ok(tokens.access_token)
    }

    /// The server turned `token` down: get a new one next time (unless another connection
    /// already has).
    pub async fn forget(&self, token: &str) {
        let mut current = self.current.lock().await;
        if current.as_ref().is_some_and(|(t, _)| t == token) {
            *current = None;
        }
    }
}

/// Which SMTP server a Microsoft address sends through: personal accounts and Microsoft 365
/// use different ones.
pub fn microsoft_smtp(email: &str) -> (&'static str, u16) {
    let domain = email.rsplit('@').next().unwrap_or("").to_ascii_lowercase();
    if matches!(domain.as_str(), "outlook.com" | "hotmail.com" | "live.com" | "msn.com")
        || domain.starts_with("outlook.")
        || domain.starts_with("hotmail.")
        || domain.starts_with("live.")
    {
        ("smtp-mail.outlook.com", 587)
    } else {
        ("smtp.office365.com", 587)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_step_asked_for_is_told_from_other_refusals() {
        let mfa = "invalid_grant: AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access '00000003-0000-0000-c000-000000000000'.";
        assert!(SignInNeeded(mfa.into()).second_step());
        assert!(!SignInNeeded("invalid_grant: AADSTS700082: The refresh token has expired due to inactivity.".into()).second_step());
    }

    #[test]
    fn pkce_challenge_is_the_verifiers_sha256() {
        // RFC 7636 appendix B
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, verifier.as_bytes());
        assert_eq!(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest.as_ref()), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let p = Pkce::new();
        assert_eq!(p.verifier.len(), 64);
        assert_ne!(p.verifier, Pkce::new().verifier);
    }

    #[test]
    fn extra_graph_permissions_are_asked_for_only_where_nobody_must_approve_them() {
        let graph = microsoft_scopes(true, false, false);
        assert!(graph.contains("Mail.ReadWrite ") && !graph.contains("Mail.Send") && !graph.contains(".Shared"), "{graph}");
        assert!(microsoft_scopes(true, true, false).contains("Mail.Send"));
        let shared = microsoft_scopes(true, false, true);
        assert!(shared.contains("Mail.ReadWrite.Shared") && shared.contains("Mail.Send.Shared"));
        assert!(personal_address("john.doe@outlook.com") && personal_address("jane@hotmail.co.uk") && personal_address("j@live.de"));
        assert!(!personal_address("john.doe@example.com") && !personal_address("x@myoutlook.com") && !personal_address("x@outlook"));
    }

    #[test]
    fn authorize_url_carries_the_request() {
        let url = microsoft_authorize_url("http://localhost:4321", "st", "ch", Some("john@example.com"), false);
        assert!(url.starts_with(MICROSOFT_AUTHORIZE));
        for part in ["client_id=63148c30", "redirect_uri=http%3A%2F%2Flocalhost%3A4321", "code_challenge=ch", "code_challenge_method=S256", "state=st", "login_hint=john%40example.com", "offline_access"] {
            assert!(url.contains(part), "{part} in {url}");
        }
    }

    #[test]
    fn google_mail_sign_in_asks_for_mail() {
        let client = GoogleClient { id: "123-abc.apps.googleusercontent.com".into(), secret: "shh".into() };
        let redirect = google_redirect("http://localhost:4321");
        assert_eq!(redirect, "http://127.0.0.1:4321");
        let url = google_authorize_url(&client, GOOGLE_MAIL_SCOPES, &redirect, "st", "ch", Some("john.doe@example.com"));
        assert!(url.starts_with(GOOGLE_AUTHORIZE));
        for part in [
            "client_id=123-abc.apps.googleusercontent.com",
            "scope=https%3A%2F%2Fmail.google.com%2F+openid+email",
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A4321",
            "code_challenge=ch",
            "access_type=offline",
            "login_hint=john.doe%40example.com",
        ] {
            assert!(url.contains(part), "{part} in {url}");
        }
        // The client secret stays out of the browser.
        assert!(!url.contains("shh"));
    }

    #[test]
    fn mail_left_unticked_is_noticed() {
        let t = |scope: Option<&str>| Tokens { access_token: String::new(), refresh_token: None, expires_in: 0, id_token: None, scope: scope.map(str::to_string) };
        assert!(grants_google_mail(&t(Some("openid https://mail.google.com/ https://www.googleapis.com/auth/userinfo.email"))));
        assert!(!grants_google_mail(&t(Some("openid https://www.googleapis.com/auth/userinfo.email"))));
        // no scope in the answer: Gmail's server has the last word
        assert!(grants_google_mail(&t(None)));
    }

    #[test]
    fn responses_plain_and_chunked() {
        let body = |r: (u16, String, Vec<u8>)| (r.0, String::from_utf8(r.2).unwrap());
        let plain = b"HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\n{}";
        assert_eq!(body(parse_response(plain).unwrap()), (400, "{}".into()));
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"a\":\r\n3\r\n 1}\r\n0\r\n\r\n";
        assert_eq!(body(parse_response(chunked).unwrap()), (200, "{\"a\": 1}".into()));
    }

    /// Half an answer isn't taken for a whole one: a message would be stored cut off for good.
    #[test]
    fn an_answer_cut_off_partway_is_an_error() {
        let whole = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nHello\r\n6\r\n, John\r\n0\r\n\r\n";
        assert_eq!(parse_response(whole.as_bytes()).unwrap().2, b"Hello, John");
        // Anywhere from the start of the body to the last chunk's size.
        for end in whole.find("5\r\n").unwrap()..whole.rfind("0\r\n").unwrap() + 1 {
            let e = parse_response(&whole.as_bytes()[..end]).unwrap_err();
            assert_eq!(e.downcast_ref::<CutOff>().map(|c| c.status), Some(200), "cut at {end}");
        }
        let plain = "HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\nHello, John";
        assert_eq!(parse_response(plain.as_bytes()).unwrap().2, b"Hello, John");
        assert!(parse_response(&plain.as_bytes()[..plain.len() - 1]).unwrap_err().is::<CutOff>());
        // Nothing to go by, and an answer without a body.
        assert_eq!(parse_response(b"HTTP/1.1 200 OK\r\n\r\nHello").unwrap().2, b"Hello");
        assert!(parse_response(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap().2.is_empty());
    }

    #[test]
    fn address_from_the_id_token() {
        let b64 = |s: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(s);
        let t = format!("{}.{}.sig", b64("{}"), b64(r#"{"preferred_username":"John.Doe@Example.com"}"#));
        assert_eq!(email_from_id_token(&t).as_deref(), Some("john.doe@example.com"));
        let t = format!("{}.{}.sig", b64("{}"), b64(r#"{"email":"j@example.org","preferred_username":"x"}"#));
        assert_eq!(email_from_id_token(&t).as_deref(), Some("j@example.org"));
    }

    #[test]
    fn smtp_by_kind_of_account() {
        assert_eq!(microsoft_smtp("john@outlook.com").0, "smtp-mail.outlook.com");
        assert_eq!(microsoft_smtp("john@hotmail.co.uk").0, "smtp-mail.outlook.com");
        assert_eq!(microsoft_smtp("john@example.com").0, "smtp.office365.com");
    }

    /// The browser's redirect reaches the listener, which hands back the code.
    /// A request larger than the network takes at once gets there whole: what the TLS stream
    /// holds back has to be flushed, or both ends wait for the other.
    #[tokio::test]
    async fn a_large_request_is_sent_to_its_end() {
        let (near, mut far) = tokio::io::duplex(4096);
        // (Keeps what's written until it's full or flushed, as the TLS stream may.)
        let mut near = tokio::io::BufWriter::with_capacity(48 * 1024, near);
        let request = vec![b'x'; 100_000];
        let server = tokio::spawn(async move {
            let mut got = vec![0u8; 100_000];
            far.read_exact(&mut got).await.unwrap();
            far.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\nok").await.unwrap();
        });
        let answer = tokio::time::timeout(Duration::from_secs(5), exchange(&mut near, "mail.example.com", &request, None)).await;
        let (status, _, body) = answer.expect("the server waits for the rest").unwrap();
        assert_eq!((status, &body[..]), (201, &b"ok"[..]));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn the_redirect_brings_the_code() {
        let r = Redirect::listen().await.unwrap();
        let port: u16 = r.uri.rsplit(':').next().unwrap().parse().unwrap();
        let state = r.state().to_string();
        let waiting = tokio::spawn(r.code());
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("GET /?code=abc123&state={state} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
        let mut reply = String::new();
        s.read_to_string(&mut reply).await.unwrap();
        assert!(reply.starts_with("HTTP/1.1 200") && reply.contains("You're signed in"));
        assert!(reply.contains("close this tab") && reply.contains("data:image/png;base64,"));
        assert_eq!(waiting.await.unwrap().unwrap(), "abc123");
    }

    /// A refused sign-in comes back as an error, and the page says it didn't finish.
    #[tokio::test]
    async fn a_refused_sign_in_says_so() {
        let r = Redirect::listen().await.unwrap();
        let port: u16 = r.uri.rsplit(':').next().unwrap().parse().unwrap();
        let state = r.state().to_string();
        let waiting = tokio::spawn(r.code());
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("GET /?error=access_denied&state={state} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
        let mut reply = String::new();
        s.read_to_string(&mut reply).await.unwrap();
        assert!(reply.contains("The sign-in didn't finish") && !reply.contains("You're signed in"));
        assert!(waiting.await.unwrap().unwrap_err().is::<SignInNeeded>());
    }

    /// Microsoft's token endpoint answers a bad code with an error the app recognises (needs
    /// the network: `cargo test -p mail-core -- --ignored microsoft_rejects`).
    #[tokio::test]
    #[ignore]
    async fn microsoft_rejects_a_made_up_code() {
        let e = microsoft_exchange("not-a-code", &Pkce::new().verifier, "http://localhost:1").await.unwrap_err();
        println!("{e:#}");
        assert!(e.is::<SignInNeeded>() || format!("{e:#}").contains("Microsoft refused"), "{e:#}");
    }
}
