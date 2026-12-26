//! Microsoft Graph for what Exchange's IMAP can't keep: a Microsoft account's tags and snooze.
//!
//! Exchange stores no custom IMAP keywords, so on an account the user has allowed it for
//! (`Account::graph`):
//! - tags are Outlook **categories** on the message (by the tag's name), so Outlook on every
//!   device shows them, and the account's category list holds their colours;
//! - the app's own markers (`$snooze-…`, `$woke-…`) go in a property of the app's own on the
//!   message, invisible to other programs, with a second one ("marked") to find them by.
//!
//! Messages are found by their Message-ID (`internetMessageId`): every copy, in any folder.
//! Changes made here go out through the outbox (`actions::ServerOp::Graph`); changes made
//! elsewhere come in by `snapshot`, every few minutes (see `sync::graph_task`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

use crate::imap::Activity;
use crate::oauth::Session;

const HOST: &str = "graph.microsoft.com";
/// The app's markers on a message, space-separated (a string extended property).
pub const MARKERS: &str = "String {8c6f0f3e-5b1d-4a57-9d2e-3f1a7c4b9e21} Name EmailAppKeywords";
/// "1" while a message has markers: what finds them (Graph filters properties by value only).
pub const MARKED: &str = "String {8c6f0f3e-5b1d-4a57-9d2e-3f1a7c4b9e21} Name EmailAppMarked";

/// Graph turned a change down for good (the message is gone, the permission was withdrawn):
/// the outbox rolls it back instead of retrying.
#[derive(Debug)]
pub struct GraphRejected(pub String);

impl std::fmt::Display for GraphRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for GraphRejected {}

/// A refusal (`GraphRejected`, which it wraps) because the message or folder isn't there
/// anymore (404): for a delete, or a change to something since deleted, that's done.
#[derive(Debug)]
pub struct GraphGone;

impl std::fmt::Display for GraphGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "no longer there")
    }
}

/// Graph asked to wait longer than a request waits (429 Too Many Requests, 503, 504): tried
/// again later, as a dropped connection is.
#[derive(Debug)]
pub struct GraphBusy(pub String);

impl std::fmt::Display for GraphBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for GraphBusy {}

/// A delta link that has expired (410 Gone, `syncStateNotFound`: the app was closed for a long
/// while): the folder is listed again from the start.
#[derive(Debug)]
pub struct DeltaExpired;

impl std::fmt::Display for DeltaExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Microsoft Graph no longer knows where this folder's changes left off")
    }
}

impl std::error::Error for DeltaExpired {}

/// How long a request waits when Graph is busy, at most, before giving up (`GraphBusy`): within
/// the sync's stall timeout, and short enough not to hold up opening a message for long.
const BUSY_WAIT: u64 = 20;
/// How many times it waits.
const BUSY_TRIES: u64 = 2;

/// The most requests one `$batch` call takes (Graph's limit).
pub const BATCH: usize = 20;

/// A `$batch` call's body for requests `ids` (indexes, which are also their ids in it), each
/// `(method, path, body)` from `request`; paths lose their `/v1.0`.
fn batch_body(ids: &[usize], request: impl Fn(usize) -> (&'static str, String, Option<Value>)) -> Value {
    let requests: Vec<Value> = ids
        .iter()
        .map(|&i| {
            let (method, path, body) = request(i);
            let url = path.strip_prefix("/v1.0").unwrap_or(&path).replace(' ', "%20");
            let mut r = serde_json::json!({ "id": i.to_string(), "method": method, "url": url, "headers": { "Prefer": "IdType=\"ImmutableId\"" } });
            if let Some(body) = body {
                r["body"] = body;
                r["headers"]["Content-Type"] = "application/json".into();
            }
            r
        })
        .collect();
    serde_json::json!({ "requests": requests })
}

/// One request's answer in a batch.
enum Answer {
    Done(Result<Value>),
    /// Turned away for now: wait this many seconds and send it again.
    Busy(u64),
}

/// The answers of a `$batch` call (`v`) to requests `ids`, by index. One it doesn't answer is
/// sent again, as a turned-away one.
fn batch_answers(v: &Value, ids: &[usize]) -> Vec<(usize, Answer)> {
    let responses = v["responses"].as_array().cloned().unwrap_or_default();
    ids.iter()
        .map(|&i| {
            let Some(r) = responses.iter().find(|r| r["id"].as_str() == Some(i.to_string().as_str())) else {
                return (i, Answer::Busy(1));
            };
            let status = r["status"].as_u64().unwrap_or(0);
            let body = r["body"].clone();
            let why = || body["error"]["message"].as_str().unwrap_or("").chars().take(300).collect::<String>();
            let answer = match status {
                200..=299 => Answer::Done(Ok(body.clone())),
                429 | 503 | 504 => {
                    let wait = r["headers"]
                        .as_object()
                        .and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case("retry-after")))
                        .and_then(|(_, v)| v.as_str().and_then(|s| s.trim().parse().ok()).or(v.as_u64()));
                    Answer::Busy(wait.unwrap_or(2))
                }
                404 => Answer::Done(Err(anyhow::Error::new(GraphRejected(format!("Microsoft Graph refused ({status}): {}", why()))).context(GraphGone))),
                400 | 403 => Answer::Done(Err(GraphRejected(format!("Microsoft Graph refused ({status}): {}", why())).into())),
                401 => Answer::Done(Err(crate::oauth::SignInNeeded(format!(
                    "Microsoft Graph turned down the sign-in ({}). Sign in again, and allow Email to read the mailbox",
                    why()
                ))
                .into())),
                _ => Answer::Done(Err(anyhow!("Microsoft Graph: HTTP {status}: {}", why()))),
            };
            (i, answer)
        })
        .collect()
}

/// The path a message is sent by.
const SEND_MAIL: &str = "/v1.0/me/sendMail";

/// Whether an answer with this status says Graph is busy and did nothing, so the same request
/// can go again after a wait. A 504 only says it took too long: a message being sent may have
/// gone, so that isn't sent again blindly (`Graph::was_sent` looks first).
fn can_go_again(status: u16, path: &str) -> bool {
    matches!(status, 429 | 503) || (status == 504 && path != SEND_MAIL)
}

/// Whether one of these messages (`$select=internetMessageId,internetMessageHeaders`) is the one
/// sent with this Message-ID, or with it before Exchange gave it one of its own.
fn has_message_id(messages: &Value, message_id: &str) -> bool {
    let bare = |s: &str| s.trim().trim_matches(['<', '>']).to_string();
    let wanted = bare(message_id);
    let is_it = |v: &Value| v.as_str().is_some_and(|s| bare(s) == wanted);
    messages["value"].as_array().into_iter().flatten().any(|m| {
        is_it(&m["internetMessageId"])
            || m["internetMessageHeaders"].as_array().into_iter().flatten().any(|h| {
                h["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case("X-Microsoft-Original-Message-ID")) && is_it(&h["value"])
            })
    })
}

/// Seconds from a response head's `Retry-After` (Graph sends seconds, not a date).
fn retry_after(head: &str) -> Option<u64> {
    head.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case("retry-after").then(|| v.trim().parse().ok()).flatten()
    })
}

/// Outlook's category colours (`preset0`…`preset24`), as shown in Outlook on the web.
const PRESETS: [(&str, u32); 25] = [
    ("preset0", 0xE74856),  // red
    ("preset1", 0xFF8C00),  // orange
    ("preset2", 0xAB6B3F),  // brown
    ("preset3", 0xFFF100),  // yellow
    ("preset4", 0x47D041),  // green
    ("preset5", 0x30C6CC),  // teal
    ("preset6", 0x73AA24),  // olive
    ("preset7", 0x4A9BFF),  // blue
    ("preset8", 0xA780FF),  // purple
    ("preset9", 0xEE5FB7),  // cranberry
    ("preset10", 0x949FA7), // steel
    ("preset11", 0x4C5961), // dark steel
    ("preset12", 0xABABAB), // gray
    ("preset13", 0x666666), // dark gray
    ("preset14", 0x474747), // black
    ("preset15", 0x910A19), // dark red
    ("preset16", 0xCE4B28), // dark orange
    ("preset17", 0x99684A), // dark brown
    ("preset18", 0xFFB700), // dark yellow
    ("preset19", 0x309B36), // dark green
    ("preset20", 0x2D9C9C), // dark teal
    ("preset21", 0x7D8A00), // dark olive
    ("preset22", 0x2858A8), // dark blue
    ("preset23", 0x6A3B9C), // dark purple
    ("preset24", 0xA40F6B), // dark cranberry
];

fn rgb(hex: &str) -> Option<(i32, i32, i32)> {
    let h = hex.trim().trim_start_matches('#');
    let v = u32::from_str_radix(h.get(..6)?, 16).ok()?;
    Some(((v >> 16) as i32, ((v >> 8) & 0xff) as i32, (v & 0xff) as i32))
}

/// Hue (0–1), lightness and saturation of an RGB colour.
fn hls((r, g, b): (i32, i32, i32)) -> (f64, f64, f64) {
    let (r, g, b) = (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0);
    let (max, min) = (r.max(g).max(b), r.min(g).min(b));
    let l = (max + min) / 2.0;
    if max == min {
        return (0.0, l, 0.0);
    }
    let d = max - min;
    let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
    let h = if max == r {
        (g - b) / d + if g < b { 6.0 } else { 0.0 }
    } else if max == g {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    (h / 6.0, l, s)
}

/// How unlike two colours look: hue first (red should find red, not a darker orange that's
/// nearer in RGB), then saturation and lightness; greys only match greys.
fn unlike(a: (i32, i32, i32), b: (i32, i32, i32)) -> f64 {
    let ((ha, la, sa), (hb, lb, sb)) = (hls(a), hls(b));
    if sa < 0.15 || sb < 0.15 {
        let both_grey = sa < 0.15 && sb < 0.15;
        return (sa - sb).powi(2) * 4.0 + (la - lb).powi(2) * 2.0 + if both_grey { 0.0 } else { 1.0 };
    }
    let dh = (ha - hb).abs();
    let dh = dh.min(1.0 - dh) * 2.0;
    dh * dh * 3.0 + (sa - sb).powi(2) + (la - lb).powi(2) * 2.0
}

/// The Outlook colour nearest a tag's (CSS `#rrggbb`).
pub fn preset_for(hex: &str) -> &'static str {
    let Some(c) = rgb(hex) else { return "preset12" };
    let split = |v: u32| ((v >> 16) as i32, ((v >> 8) & 0xff) as i32, (v & 0xff) as i32);
    PRESETS
        .iter()
        .min_by(|x, y| unlike(c, split(x.1)).total_cmp(&unlike(c, split(y.1))))
        .map(|p| p.0)
        .unwrap_or("preset12")
}

/// A category colour as a tag colour (`#rrggbb`); "none" and unknown ones grey.
pub fn color_for(preset: &str) -> String {
    let c = PRESETS.iter().find(|p| p.0.eq_ignore_ascii_case(preset)).map(|p| p.1).unwrap_or(0x949FA7);
    format!("#{c:06X}")
}

/// An OData string literal ('it''s').
fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Percent-encode a query value (spaces as %20, which Graph wants).
pub(crate) fn encode(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

/// Message-IDs as Graph has them (`<…>`) and as stored here (without).
fn bare(id: &str) -> String {
    id.trim().trim_start_matches('<').trim_end_matches('>').to_string()
}

/// One copy of a message, as found by its Message-ID.
#[derive(Debug, Clone)]
struct Item {
    id: String,
    categories: Vec<String>,
    markers: Vec<String>,
}

/// What sets a message's markers to `markers`.
pub(crate) fn markers_body(markers: &[String]) -> Value {
    json!({ "singleValueExtendedProperties": [
        { "id": MARKERS, "value": markers.join(" ") },
        { "id": MARKED, "value": if markers.is_empty() { "0" } else { "1" } },
    ]})
}

/// The `$expand` that brings messages' markers (`markers_of`), for a query.
pub(crate) fn markers_expand() -> String {
    encode(&format!("singleValueExtendedProperties($filter=id eq {})", literal(MARKERS)))
}

pub(crate) fn markers_of(v: &Value) -> Vec<String> {
    v["singleValueExtendedProperties"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["id"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(MARKERS)))
        .filter_map(|p| p["value"].as_str())
        .flat_map(|s| s.split_whitespace().map(crate::tags::normalize))
        .collect()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect()
}

/// What Graph holds for an account's messages, by Message-ID (without <>).
#[derive(Debug, Default)]
pub struct Snapshot {
    /// The account's categories: (name, colour as `#rrggbb`).
    pub categories: Vec<(String, String)>,
    /// Category names on each message (those in the account's list).
    pub tagged: HashMap<String, Vec<String>>,
    /// The app's markers on each message.
    pub markers: HashMap<String, Vec<String>>,
}

/// A change to one message's tags or markers.
pub enum Change<'a> {
    /// A tag, as the category `name` (made in the account's list, in `color`, if missing).
    Category { name: &'a str, color: &'a str, on: bool },
    /// One of the app's markers (`$snooze-…`).
    Marker { keyword: &'a str, on: bool },
}

pub struct Graph {
    session: Arc<Session>,
    /// Another mailbox than the signed-in user's (a shared mailbox, by its address): its paths
    /// are `/users/{address}/…` where the signed-in user's are `/me/…`.
    mailbox: Option<String>,
}

impl Graph {
    pub fn new(session: Arc<Session>) -> Graph {
        Graph { session, mailbox: None }
    }

    /// Graph for the shared mailbox `address`, signed in as `session`'s user.
    pub fn for_mailbox(session: Arc<Session>, address: &str) -> Graph {
        Graph { session, mailbox: Some(address.to_string()) }
    }

    /// `path` (`/v1.0/me/…`) for this Graph's mailbox.
    fn in_mailbox(&self, path: &str) -> String {
        match (&self.mailbox, path.strip_prefix("/v1.0/me/")) {
            (Some(address), Some(rest)) => format!("/v1.0/users/{}/{rest}", encode(address)),
            _ => path.to_string(),
        }
    }

    /// One request; JSON back (Null for an empty answer). See [`Graph::request`].
    pub(crate) async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        self.call_tracked(method, path, body, &Activity::default()).await
    }

    /// [`Graph::call`], recording on `activity` as the answer comes in.
    pub(crate) async fn call_tracked(&self, method: &str, path: &str, body: Option<&Value>, activity: &Activity) -> Result<Value> {
        let body = body.map(|b| ("application/json", b.to_string()));
        let text = self.request(method, path, body.as_ref().map(|(t, b)| (*t, b.as_bytes())), activity).await?;
        Ok(if text.iter().all(u8::is_ascii_whitespace) { Value::Null } else { serde_json::from_slice(&text)? })
    }

    /// One request (`body`: its content type and content), its answer's body as bytes, recording
    /// on `activity` as it comes in. Messages are addressed by their immutable id, which a
    /// message keeps when it moves to another folder.
    ///
    /// A turned-down token is renewed and the request tried once more; turned down again, the
    /// account must sign in again (`oauth::SignInNeeded`). When Graph is busy (429, 503, 504)
    /// it waits as long as asked, up to `BUSY_WAIT` and `BUSY_TRIES` times, then gives up
    /// (`GraphBusy`; at once for a message being sent that may have gone, `can_go_again`). 400, 403 and 404 are refusals (`GraphRejected`; 404 also `GraphGone`),
    /// and 410 an expired delta link (`DeltaExpired`).
    pub(crate) async fn request(&self, method: &str, path: &str, body: Option<(&str, &[u8])>, activity: &Activity) -> Result<Vec<u8>> {
        let mut renewed = false;
        let mut busy = 0;
        let asked = path;
        loop {
            let token = self.session.access_token().await?;
            let auth = format!("Bearer {token}");
            let mut headers = vec![("Authorization", auth.as_str()), ("Prefer", "IdType=\"ImmutableId\", odata.maxpagesize=1000")];
            if let Some((kind, _)) = body {
                headers.push(("Content-Type", kind));
            }
            // Searching the directory works only with this.
            if path.starts_with("/v1.0/users?") {
                headers.push(("ConsistencyLevel", "eventual"));
            }
            // A space ends the request line: Microsoft's front end answers 400 (in HTML).
            let path = self.in_mailbox(path).replace(' ', "%20");
            let (status, head, text) =
                crate::oauth::https_raw(HOST, method, &path, &headers, body.map_or(&[][..], |b| b.1), Some(activity)).await?;
            if (200..300).contains(&status) {
                return Ok(text);
            }
            let v: Value = serde_json::from_slice(&text).unwrap_or_default();
            let raw = String::from_utf8_lossy(&text);
            let why = v["error"]["message"].as_str().unwrap_or(raw.trim()).chars().take(300).collect::<String>();
            match status {
                401 if !renewed => {
                    self.session.forget(&token).await;
                    renewed = true;
                }
                401 => {
                    return Err(crate::oauth::SignInNeeded(format!(
                        "Microsoft Graph turned down the sign-in ({why}). Sign in again, and allow Email to read the mailbox"
                    ))
                    .into());
                }
                429 | 503 | 504 => {
                    let wait = retry_after(&head).unwrap_or(5);
                    if !can_go_again(status, asked) {
                        return Err(GraphBusy(format!("Microsoft Graph took too long to answer (HTTP {status}): {why}")).into());
                    }
                    if busy >= BUSY_TRIES || wait > BUSY_WAIT {
                        return Err(GraphBusy(format!("Microsoft Graph is busy (HTTP {status}) and asked to wait {wait} s: {why}")).into());
                    }
                    busy += 1;
                    tracing::info!(status, wait, "Microsoft Graph is busy; waiting");
                    activity.touch();
                    tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                    activity.touch();
                }
                410 => return Err(DeltaExpired.into()),
                404 => return Err(anyhow::Error::new(GraphRejected(format!("Microsoft Graph refused ({status}): {why}"))).context(GraphGone)),
                400 | 403 => return Err(GraphRejected(format!("Microsoft Graph refused ({status}): {why}")).into()),
                _ => bail!("Microsoft Graph: HTTP {status}: {why}"),
            }
        }
    }

    /// Many requests (method, `/v1.0/me/…` path, JSON body) through Graph's `$batch`, [`BATCH`] a
    /// call: each one's answer, in order, a refusal as [`Graph::request`] says it
    /// (`GraphRejected`, `GraphGone`). Graph throttles a batch's requests one by one: those it
    /// turns away (429, 503, 504) are sent again once it's waited as asked; when a round gets
    /// none through, `BUSY_TRIES` times, it gives up (`GraphBusy`), and the caller tries again
    /// later.
    pub(crate) async fn batch(&self, requests: &[(&'static str, String, Option<Value>)], activity: &Activity) -> Result<Vec<Result<Value>>> {
        // Nothing to ask (a delta with no messages in it): no call, and no line in the log.
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        let started = std::time::Instant::now();
        let (mut calls, mut turned_away) = (0usize, 0usize);
        let mut out: Vec<Option<Result<Value>>> = (0..requests.len()).map(|_| None).collect();
        for start in (0..requests.len()).step_by(BATCH) {
            let mut left: Vec<usize> = (start..(start + BATCH).min(requests.len())).collect();
            let mut busy = 0;
            while !left.is_empty() {
                let body = batch_body(&left, |i| {
                    let (method, path, body) = &requests[i];
                    (*method, self.in_mailbox(path), body.clone())
                });
                let v = self.call_tracked("POST", "/v1.0/$batch", Some(&body), activity).await?;
                calls += 1;
                let answers = batch_answers(&v, &left);
                let before = left.len();
                let mut wait = 0;
                left.clear();
                for (i, answer) in answers {
                    match answer {
                        Answer::Done(r) => out[i] = Some(r),
                        Answer::Busy(w) => {
                            wait = wait.max(w);
                            left.push(i);
                        }
                    }
                }
                if left.is_empty() {
                    break;
                }
                turned_away += left.len();
                busy = if left.len() == before { busy + 1 } else { 0 };
                if busy > BUSY_TRIES || wait > BUSY_WAIT {
                    return Err(GraphBusy(format!("Microsoft Graph is busy: {} of a batch's requests were turned away, asked to wait {wait} s", left.len())).into());
                }
                tracing::info!(turned_away = left.len(), wait, "Microsoft Graph is busy with a batch; waiting");
                activity.touch();
                tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                activity.touch();
            }
        }
        let out: Vec<Result<Value>> =
            out.into_iter().map(|r| r.unwrap_or_else(|| Err(anyhow!("Microsoft Graph's batch left a request unanswered")))).collect();
        let failed = out.iter().filter(|r| r.is_err()).count();
        tracing::info!(requests = requests.len(), calls, turned_away, failed, ms = started.elapsed().as_millis() as u64, "Microsoft Graph batch");
        Ok(out)
    }

    /// GET a list, following its pages.
    pub(crate) async fn list(&self, first: &str) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        let mut next = Some(first.to_string());
        while let Some(path) = next.take() {
            let v = self.call("GET", &path, None).await?;
            out.extend(v["value"].as_array().cloned().unwrap_or_default());
            next = v["@odata.nextLink"].as_str().and_then(|u| u.strip_prefix("https://graph.microsoft.com")).map(str::to_string);
        }
        Ok(out)
    }

    /// The account's categories: (name, colour).
    pub async fn categories(&self) -> Result<Vec<(String, String)>> {
        Ok(self
            .list("/v1.0/me/outlook/masterCategories")
            .await?
            .iter()
            .filter_map(|c| Some((c["displayName"].as_str()?.to_string(), color_for(c["color"].as_str().unwrap_or("none")))))
            .collect())
    }

    /// Make sure the account's list has a category `name` (new ones in the colour nearest
    /// `color`). Without permission for the list, the message still gets its category.
    async fn ensure_category(&self, name: &str, color: &str) -> Result<()> {
        let have = match self.categories().await {
            Ok(c) => c,
            Err(e) => {
                tracing::info!("reading Outlook categories: {e:#}");
                return Ok(());
            }
        };
        if have.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)) {
            return Ok(());
        }
        let body = json!({ "displayName": name, "color": preset_for(color) });
        if let Err(e) = self.call("POST", "/v1.0/me/outlook/masterCategories", Some(&body)).await {
            tracing::info!("adding the Outlook category {name:?}: {e:#}");
        }
        Ok(())
    }

    /// Every copy of the message with this Message-ID.
    async fn find(&self, message_id: &str) -> Result<Vec<Item>> {
        let filter = format!("internetMessageId eq {}", literal(&format!("<{}>", bare(message_id))));
        let expand = format!("singleValueExtendedProperties($filter=id eq {})", literal(MARKERS));
        let path = format!(
            "/v1.0/me/messages?$filter={}&$select=id,categories&$expand={}&$top=50",
            encode(&filter),
            encode(&expand)
        );
        Ok(self
            .list(&path)
            .await?
            .iter()
            .filter_map(|v| {
                Some(Item { id: v["id"].as_str()?.to_string(), categories: strings(&v["categories"]), markers: markers_of(v) })
            })
            .collect())
    }

    /// Apply `change` to every copy of the message.
    pub async fn apply(&self, message_id: &str, change: Change<'_>) -> Result<()> {
        if let Change::Category { name, color, on: true } = change {
            self.ensure_category(name, color).await?;
        }
        let items = self.find(message_id).await?;
        if items.is_empty() {
            return Err(GraphRejected(format!("the message <{}> wasn't found in the mailbox", bare(message_id))).into());
        }
        for item in items {
            let body = match &change {
                Change::Category { name, on, .. } => {
                    let mut cats: Vec<String> = item.categories.iter().filter(|c| !c.eq_ignore_ascii_case(name)).cloned().collect();
                    if *on {
                        cats.push(name.to_string());
                    }
                    if cats.len() == item.categories.len() && cats.iter().zip(&item.categories).all(|(a, b)| a == b) {
                        continue;
                    }
                    json!({ "categories": cats })
                }
                Change::Marker { keyword, on } => {
                    let k = crate::tags::normalize(keyword);
                    let mut markers: Vec<String> = item.markers.iter().filter(|m| **m != k).cloned().collect();
                    if *on {
                        markers.push(k);
                    }
                    markers_body(&markers)
                }
            };
            let path = format!("/v1.0/me/messages/{}", encode(&item.id));
            match self.call("PATCH", &path, Some(&body)).await {
                Ok(_) => {}
                // A copy that went away meanwhile (moved, deleted): the others still count.
                Err(e) if e.is::<GraphRejected>() => tracing::info!("a copy of <{}>: {e:#}", bare(message_id)),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// Report the message as junk or not junk (Outlook's filter learns from it, and its
    /// blocked and safe senders follow). Reported once, by its first copy; nothing moves.
    pub async fn report(&self, message_id: &str, junk: bool) -> Result<()> {
        let Some(item) = self.find(message_id).await?.into_iter().next() else {
            return Err(GraphRejected(format!("the message <{}> wasn't found in the mailbox", bare(message_id))).into());
        };
        let body = json!({ "IsMessageMoveRequested": false, "ReportAction": if junk { "junk" } else { "notJunk" } });
        self.call("POST", &format!("/v1.0/me/messages/{}/reportMessage", encode(&item.id)), Some(&body)).await?;
        Ok(())
    }

    /// Everything the account's tags and markers are, as Graph has them now.
    pub async fn snapshot(&self) -> Result<Snapshot> {
        let mut snap = Snapshot { categories: self.categories().await?, ..Default::default() };
        for (name, _) in &snap.categories {
            let filter = format!("categories/any(c:c eq {})", literal(name));
            let path = format!("/v1.0/me/messages?$filter={}&$select=internetMessageId&$top=500", encode(&filter));
            for v in self.list(&path).await? {
                if let Some(mid) = v["internetMessageId"].as_str() {
                    snap.tagged.entry(bare(mid)).or_default().push(name.clone());
                }
            }
        }
        let filter = format!("singleValueExtendedProperties/any(ep:ep/id eq {} and ep/value eq '1')", literal(MARKED));
        let expand = format!("singleValueExtendedProperties($filter=id eq {})", literal(MARKERS));
        let path = format!(
            "/v1.0/me/messages?$filter={}&$select=internetMessageId&$expand={}&$top=500",
            encode(&filter),
            encode(&expand)
        );
        for v in self.list(&path).await? {
            if let Some(mid) = v["internetMessageId"].as_str() {
                let m = markers_of(&v);
                if !m.is_empty() {
                    snap.markers.entry(bare(mid)).or_default().extend(m);
                }
            }
        }
        Ok(snap)
    }

    /// The same account's Graph, for sending (`oauth::GRAPH_SEND_SCOPES`; a shared mailbox's,
    /// `GRAPH_SHARED_SEND_SCOPES`). Sent from a shared mailbox's own path, Outlook files the copy
    /// in its Sent Items, not the signed-in user's.
    pub fn for_sending(&self) -> Graph {
        let scopes = if self.mailbox.is_some() { crate::oauth::GRAPH_SHARED_SEND_SCOPES } else { crate::oauth::GRAPH_SEND_SCOPES };
        Graph { session: Arc::new(self.session.for_scopes(scopes)), mailbox: self.mailbox.clone() }
    }

    /// Send a message as it was written (`raw`, MIME) to `recipients`: Outlook files the copy in
    /// Sent Items. Graph takes the recipients from the message, so those it doesn't name (Bcc)
    /// are added in a Bcc line, which Outlook leaves out of what it delivers. `Ok(false)`: too
    /// large for Graph to take in one request (`fits_in_one_send`); nothing was sent.
    pub async fn send_mime(&self, raw: &[u8], recipients: &[String]) -> Result<bool> {
        use base64::Engine;
        let raw = with_bcc(raw, recipients);
        if !fits_in_one_send(raw.len()) {
            return Ok(false);
        }
        let body = base64::engine::general_purpose::STANDARD.encode(&raw);
        match self.request("POST", SEND_MAIL, Some(("text/plain", body.as_bytes())), &Activity::default()).await {
            // Accepted, as its status says, though the rest of the answer didn't come: sending it
            // again would deliver it twice.
            Err(e) if e.downcast_ref::<crate::oauth::CutOff>().is_some_and(|c| (200..300).contains(&c.status)) => Ok(true),
            r => r.map(|_| true),
        }
    }

    /// Whether a message sent before (`raw`), without an answer that it was, is among the newest
    /// in Sent Items. Asked with the session that reads mail, not the one `for_sending`.
    pub async fn was_sent(&self, raw: &[u8]) -> Result<bool> {
        let id = mail_parser::MessageParser::default().parse_headers(raw).and_then(|m| m.message_id().map(str::to_string));
        let Some(id) = id else { return Ok(false) };
        let path = "/v1.0/me/mailFolders/sentitems/messages?$top=25&$orderby=sentDateTime desc&$select=internetMessageId,internetMessageHeaders";
        Ok(has_message_id(&self.call("GET", path, None).await?, &id))
    }

    /// Check that Graph answers for this account (after the user allowed it).
    pub async fn check(&self) -> Result<()> {
        self.call("GET", "/v1.0/me/mailFolders/inbox?$select=id", None).await.map(|_| ()).map_err(|e| anyhow!("{e:#}"))
    }
}

/// Graph takes at most 4 MB in a request, and a message goes as base64 (a third larger).
pub fn fits_in_one_send(raw_len: usize) -> bool {
    raw_len.div_ceil(3) * 4 <= 4_000_000
}

/// `raw` with a Bcc line naming the `recipients` its To and Cc don't (none: `raw` as it is).
pub fn with_bcc(raw: &[u8], recipients: &[String]) -> Vec<u8> {
    let named: HashSet<String> = mail_parser::MessageParser::default()
        .parse_headers(raw)
        .map(|m| {
            [m.to(), m.cc()]
                .into_iter()
                .flatten()
                .flat_map(|a| a.iter())
                .filter_map(|a| a.address())
                .map(str::to_ascii_lowercase)
                .collect()
        })
        .unwrap_or_default();
    let bcc: Vec<&str> = recipients.iter().map(String::as_str).filter(|r| !named.contains(&r.to_ascii_lowercase())).collect();
    if bcc.is_empty() {
        return raw.to_vec();
    }
    // One address a line, so a long list keeps within a header line's limit.
    let mut out = format!("Bcc: {}\r\n", bcc.join(",\r\n ")).into_bytes();
    out.extend_from_slice(raw);
    out
}

/// The keywords a message should have, from Graph: its categories as tags (`tag_for` maps a
/// category name to its tag's keyword) and its markers.
pub fn keywords_from(snap: &Snapshot, message_id: &str, tag_for: &HashMap<String, String>) -> Vec<String> {
    let mut out: Vec<String> = snap
        .tagged
        .get(message_id)
        .into_iter()
        .flatten()
        .filter_map(|name| tag_for.get(&name.to_lowercase()).cloned())
        .collect();
    out.extend(snap.markers.get(message_id).into_iter().flatten().cloned());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_batch_asks_for_each_request_and_reads_each_answer() {
        let reqs = [
            ("POST", "/v1.0/users/sales%40example.com/messages/a/move".to_string(), Some(json!({ "destinationId": "arch" }))),
            ("POST", "/v1.0/me/messages/b/permanentDelete".to_string(), None),
        ];
        let body = batch_body(&[3, 4], |i| reqs[i - 3].clone());
        let r = &body["requests"];
        assert_eq!(r[0]["id"], "3");
        assert_eq!(r[0]["url"], "/users/sales%40example.com/messages/a/move");
        assert_eq!(r[0]["body"]["destinationId"], "arch");
        assert_eq!(r[0]["headers"]["Content-Type"], "application/json");
        assert_eq!(r[0]["headers"]["Prefer"], "IdType=\"ImmutableId\"");
        assert_eq!((r[1]["url"].as_str(), r[1].get("body")), (Some("/me/messages/b/permanentDelete"), None));

        // In any order; one turned away says how long to wait; one not answered is sent again.
        let v = json!({ "responses": [
            { "id": "2", "status": 404, "body": { "error": { "message": "gone" } } },
            { "id": "0", "status": 201, "body": { "id": "new" } },
            { "id": "1", "status": 429, "headers": { "Retry-After": "7" }, "body": {} },
            { "id": "3", "status": 403, "body": { "error": { "message": "Access is denied." } } },
        ]});
        let answers = batch_answers(&v, &[0, 1, 2, 3, 4]);
        let kinds: Vec<String> = answers
            .iter()
            .map(|(i, a)| match a {
                Answer::Done(Ok(v)) => format!("{i} ok {}", v["id"]),
                Answer::Done(Err(e)) if e.is::<GraphGone>() => format!("{i} gone"),
                Answer::Done(Err(e)) if e.is::<GraphRejected>() => format!("{i} refused: {e}"),
                Answer::Done(Err(e)) => format!("{i} error: {e}"),
                Answer::Busy(w) => format!("{i} busy {w}"),
            })
            .collect();
        assert_eq!(kinds, ["0 ok \"new\"", "1 busy 7", "2 gone", "3 refused: Microsoft Graph refused (403): Access is denied.", "4 busy 1"]);
    }

    #[test]
    fn a_message_that_may_have_gone_isnt_sent_again_blindly() {
        assert!(!can_go_again(504, SEND_MAIL));
        assert!(can_go_again(429, SEND_MAIL) && can_go_again(503, SEND_MAIL));
        assert!(can_go_again(504, "/v1.0/me/messages/a/move"));
        assert!(!can_go_again(500, "/v1.0/me/messages/a/move"));

        let sent = json!({ "value": [
            { "internetMessageId": "<other@example.com>" },
            { "internetMessageId": "<kept@example.com>", "internetMessageHeaders": [{ "name": "Subject", "value": "<no@example.com>" }] },
            { "internetMessageId": "<new@outlook.example>", "internetMessageHeaders": [
                { "name": "X-Microsoft-Original-Message-ID", "value": "<replaced@example.com>" }] },
        ]});
        assert!(has_message_id(&sent, "kept@example.com"));
        assert!(has_message_id(&sent, "<replaced@example.com>"));
        assert!(!has_message_id(&sent, "no@example.com") && !has_message_id(&sent, "ept@example.com"));
        assert!(!has_message_id(&json!({ "value": [] }), "kept@example.com"));
    }

    #[test]
    fn a_shared_mailboxs_paths_are_its_own() {
        struct NoTokens;
        impl crate::oauth::TokenStore for NoTokens {
            fn refresh_token(&self, _: &str) -> Result<String> {
                bail!("none")
            }
            fn save_refresh_token(&self, _: &str, _: &str) -> Result<()> {
                Ok(())
            }
        }
        let store: Arc<dyn crate::oauth::TokenStore> = Arc::new(NoTokens);
        let session = Arc::new(Session::graph("john.doe@example.com", store));
        let own = Graph::new(session.clone());
        assert_eq!(own.in_mailbox("/v1.0/me/mailFolders/inbox"), "/v1.0/me/mailFolders/inbox");
        let shared = Graph::for_mailbox(session, "sales+eu@example.com");
        assert_eq!(shared.in_mailbox("/v1.0/me/mailFolders/inbox?$select=id"), "/v1.0/users/sales%2Beu%40example.com/mailFolders/inbox?$select=id");
        // A next page's link names the mailbox already.
        assert_eq!(shared.in_mailbox("/v1.0/users/x/mailFolders"), "/v1.0/users/x/mailFolders");
        assert_eq!(shared.for_sending().in_mailbox("/v1.0/me/sendMail"), "/v1.0/users/sales%2Beu%40example.com/sendMail");
    }

    #[test]
    fn recipients_the_message_doesnt_name_go_in_a_bcc_line_for_graph() {
        let raw = b"From: John Doe <john.doe@example.com>\r\nTo: Jane Doe <jane.doe@example.com>\r\nCc: team@example.org\r\nSubject: Hi\r\n\r\nHello\r\n";
        let all = |r: &[&str]| r.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Everyone named: the message as it is.
        assert_eq!(with_bcc(raw, &all(&["Jane.Doe@example.com", "team@example.org"])), raw.to_vec());
        let out = String::from_utf8(with_bcc(raw, &all(&["jane.doe@example.com", "team@example.org", "boss@example.net", "x@example.net"]))).unwrap();
        assert!(out.starts_with("Bcc: boss@example.net,\r\n x@example.net\r\nFrom: John Doe"), "{out}");
        assert!(out.ends_with("\r\n\r\nHello\r\n"));
    }

    #[test]
    fn a_message_too_large_for_one_graph_request_is_told() {
        assert!(fits_in_one_send(2_900_000));
        assert!(!fits_in_one_send(3_100_000));
    }

    #[test]
    fn thunderbird_colours_find_their_outlook_ones() {
        // Important, Work, Personal, To Do, Later
        assert_eq!(preset_for("#FF0000"), "preset0");
        assert_eq!(preset_for("#FF9900"), "preset1");
        assert_eq!(preset_for("#009900"), "preset19");
        assert_eq!(preset_for("#3333FF"), "preset7");
        assert_eq!(preset_for("#993399"), "preset23");
        assert_eq!(preset_for("#808080"), "preset13");
        assert_eq!(color_for("preset1"), "#FF8C00");
        assert_eq!(color_for("none"), "#949FA7");
    }

    #[test]
    fn retry_after_is_read_from_the_head() {
        assert_eq!(retry_after("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 12\r\nContent-Length: 0"), Some(12));
        assert_eq!(retry_after("HTTP/1.1 503 Service Unavailable\r\nretry-after:  3"), Some(3));
        assert_eq!(retry_after("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0"), None);
    }

    #[test]
    fn queries_are_quoted_and_encoded() {
        assert_eq!(literal("it's"), "'it''s'");
        assert_eq!(encode("categories/any(c:c eq 'To Do')"), "categories%2Fany%28c%3Ac%20eq%20%27To%20Do%27%29");
        assert_eq!(bare("<abc@example.com>"), "abc@example.com");
    }

    #[test]
    fn keywords_from_categories_and_markers() {
        let mut snap = Snapshot::default();
        snap.tagged.insert("a@example.com".into(), vec!["Work".into(), "Unknown".into()]);
        snap.markers.insert("a@example.com".into(), vec!["$snooze-202611140900".into()]);
        let tags = HashMap::from([("work".to_string(), "$label2".to_string())]);
        assert_eq!(keywords_from(&snap, "a@example.com", &tags), ["$label2", "$snooze-202611140900"]);
        assert!(keywords_from(&snap, "b@example.com", &tags).is_empty());
    }
}
