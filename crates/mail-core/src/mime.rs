//! MIME parsing and HTML sanitization.

use std::collections::{HashMap, HashSet};

use base64::Engine;
use mail_parser::{Address, MessageParser, MimeHeaders, PartType};

use crate::model::{Addr, Attachment, MessageDetail};

#[derive(Debug, Default)]
pub struct ParsedHeader {
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub to_addrs: String,
    pub date: Option<i64>,
    pub message_id: Option<String>,
    /// X-Microsoft-Original-Message-ID: the sender's Message-ID where Exchange replaced it.
    pub original_message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub refs: Option<String>,
    pub likely_attachments: bool,
}

fn first_addr(a: Option<&Address>) -> (String, String) {
    match a.and_then(|a| a.first()) {
        Some(addr) => (
            addr.name().unwrap_or_default().to_string(),
            addr.address().unwrap_or_default().to_string(),
        ),
        None => (String::new(), String::new()),
    }
}

fn addr_list(a: Option<&Address>) -> Vec<Addr> {
    a.map(|a| {
        a.iter()
            .map(|x| Addr {
                name: x.name().map(str::to_string),
                addr: x.address().unwrap_or_default().to_string(),
            })
            .collect()
    })
    .unwrap_or_default()
}

/// The Reply-To addresses of a raw message (empty if none).
/// The addresses a message was delivered to, as the receiving server noted them
/// (Delivered-To, X-Original-To, Envelope-To): who it came to when that isn't in To or Cc
/// (Bcc, a mailing list, a catch-all).
pub fn delivered_to(raw: &[u8]) -> Vec<String> {
    let Some(msg) = MessageParser::default().parse_headers(raw) else { return Vec::new() };
    msg.headers()
        .iter()
        .filter(|h| ["delivered-to", "x-original-to", "envelope-to"].iter().any(|n| h.name.as_str().eq_ignore_ascii_case(n)))
        .filter_map(|h| raw.get(h.offset_start as usize..h.offset_end as usize))
        .map(|v| String::from_utf8_lossy(v).trim().trim_start_matches('<').trim_end_matches('>').trim().to_string())
        .filter(|a| a.contains('@'))
        .collect()
}

pub fn reply_to(raw: &[u8]) -> Vec<Addr> {
    mail_parser::MessageParser::default().parse(raw).map(|m| addr_list(m.reply_to())).unwrap_or_default()
}

/// Message-IDs in a raw Message-ID / In-Reply-To / References value, without angle brackets.
///
/// Tolerant of what's found in real archives (after the emailer prototype's parser): only
/// `<...>`-delimited ids count, so prose like `<id> (Your message of Mon...)` adds nothing;
/// whitespace and quotes inside an id are removed; RFC 2047 encoded-words are decoded first;
/// and ids that are really one of the message's own addresses (`<bob@example.com>`) are
/// ignored. Without any `<`, bare tokens containing `@` are accepted.
pub fn parse_msg_ids(raw: &str, ignore_addrs: &HashSet<String>) -> Vec<String> {
    let decoded;
    let text = if raw.contains("=?") {
        decoded = raw
            .split_whitespace()
            .map(|w| if w.starts_with("=?") { decode_rfc2047(w) } else { w.to_string() })
            .collect::<Vec<_>>()
            .join(" ");
        decoded.as_str()
    } else {
        raw
    };
    let mut out: Vec<String> = Vec::new();
    let mut push = |id: String| {
        if id.len() >= 3 && !ignore_addrs.contains(&id.to_ascii_lowercase()) && !out.contains(&id) {
            out.push(id);
        }
    };
    if text.contains('<') {
        let mut start = None;
        for (i, c) in text.char_indices() {
            match c {
                // No nesting: a later '<' restarts the id.
                '<' => start = Some(i + 1),
                '>' => {
                    if let Some(s) = start.take() {
                        push(text[s..i].chars().filter(|c| !c.is_whitespace() && *c != '"' && *c != '\'').collect());
                    }
                }
                _ => {}
            }
        }
    } else {
        for tok in text.split(|c: char| c.is_whitespace() || c == ',') {
            let tok = tok.trim_matches(|c: char| c == '"' || c == '\'' || c == '(' || c == ')');
            if tok.contains('@') {
                push(tok.to_string());
            }
        }
    }
    out
}

/// An In-Reply-To or References value as it's stored: its ids ([`parse_msg_ids`]), space-separated;
/// None without any.
pub fn stored_ids(raw: &str, ignore_addrs: &HashSet<String>) -> Option<String> {
    join_ids(parse_msg_ids(raw, ignore_addrs))
}

fn join_ids(ids: Vec<String>) -> Option<String> {
    (!ids.is_empty()).then(|| ids.join(" "))
}

/// Decode RFC 2047 encoded-words (`=?UTF-8?B?...?=`), e.g. in attachment filenames.
pub fn decode_rfc2047(s: &str) -> String {
    if !s.contains("=?") {
        return s.to_string();
    }
    let raw = format!("Subject: {s}\r\n\r\n");
    MessageParser::default()
        .parse_headers(raw.as_bytes())
        .and_then(|m| m.subject().map(str::to_string))
        .unwrap_or_else(|| s.to_string())
}

/// A subject as shown: HTML character references some senders put in the header itself (a web
/// form's "Wacky&#x27;s" for "Wacky's") decoded. Only numeric ones and the XML five (plus
/// &nbsp;), which nobody writes on purpose; anything else is left as it is.
pub fn clean_subject(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let decoded = rest[1..].find(';').filter(|&j| j <= 10).and_then(|j| {
            let name = &rest[1..1 + j];
            let c = if let Some(n) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
                u32::from_str_radix(n, 16).ok().and_then(char::from_u32)
            } else if let Some(n) = name.strip_prefix('#') {
                n.parse().ok().and_then(char::from_u32)
            } else {
                match name {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some(' '),
                    _ => None,
                }
            };
            c.filter(|c| !c.is_control()).map(|c| (c, j + 2))
        });
        match decoded {
            Some((c, len)) => {
                out.push(c);
                rest = &rest[len..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Parse a `BODY[HEADER.FIELDS (...)]` block.
pub fn parse_header_block(raw: &[u8]) -> ParsedHeader {
    let Some(msg) = MessageParser::default().parse_headers(raw) else {
        return ParsedHeader::default();
    };
    let (from_name, from_addr) = first_addr(msg.from());
    // Recipients (To + Cc) as "Name <addr>", searchable by name or address.
    let to_addrs = addr_list(msg.to())
        .into_iter()
        .chain(addr_list(msg.cc()))
        .map(|a| match a.name {
            Some(n) if !n.is_empty() => format!("{n} <{}>", a.addr),
            _ => a.addr,
        })
        .collect::<Vec<_>>()
        .join(", ");
    // Broken clients sometimes put an address where a message id belongs; it would glue
    // together every message to or from that person.
    let own_addrs: HashSet<String> = [msg.from(), msg.to(), msg.cc(), msg.reply_to()]
        .into_iter()
        .flatten()
        .flat_map(|a| a.iter())
        .filter_map(|a| a.address().map(|s| s.to_ascii_lowercase()))
        .collect();
    let likely_attachments = msg
        .content_type()
        .map(|ct| {
            ct.ctype().eq_ignore_ascii_case("multipart")
                && ct.subtype().is_some_and(|s| s.eq_ignore_ascii_case("mixed"))
        })
        .unwrap_or(false);
    ParsedHeader {
        subject: clean_subject(msg.subject().unwrap_or_default()),
        from_name,
        from_addr,
        to_addrs,
        date: msg.date().map(|d| d.to_timestamp()),
        message_id: msg
            .header_raw("Message-ID")
            .and_then(|r| parse_msg_ids(r, &HashSet::new()).into_iter().next())
            .or_else(|| msg.message_id().map(str::to_string)),
        original_message_id: msg
            .header_raw("X-Microsoft-Original-Message-ID")
            .and_then(|r| parse_msg_ids(r, &HashSet::new()).into_iter().next()),
        in_reply_to: msg.header_raw("In-Reply-To").and_then(|r| join_ids(parse_msg_ids(r, &own_addrs))),
        refs: msg.header_raw("References").and_then(|r| join_ids(parse_msg_ids(r, &own_addrs))),
        likely_attachments,
    }
}

/// How much of a message's text search looks through (a long newsletter's tail isn't worth the
/// index's space).
pub const SEARCH_TEXT_MAX: usize = 100_000;
/// How much of the text in a message's attachments (PDFs, plain-text files) search looks
/// through, all of them together, on top of the message's own text.
pub const ATTACHMENT_TEXT_MAX: usize = 100_000;
/// PDFs larger than this aren't read for search (time and memory on the indexing thread).
const PDF_MAX_BYTES: usize = 20 << 20;

/// What search finds a message by in its body, as (the message's text, its attachments'):
/// its text (HTML as text) and its attachments' names, at most `SEARCH_TEXT_MAX`; then the
/// attachments' names and, with `read_files` (the user's choice, off by default), the text in
/// them (stored in the body, or downloaded later: `fetched`, as (name, mime, bytes)), at most
/// `ATTACHMENT_TEXT_MAX`. None: not a message the parser can read.
pub fn search_text(raw: &[u8], fetched: &[(String, String, Vec<u8>)], read_files: bool) -> Option<(String, String)> {
    let msg = MessageParser::default().parse(raw)?;
    let mut text = String::new();
    let mut i = 0;
    while let Some(t) = text_of(&msg, i) {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&t);
        i += 1;
        if text.len() >= SEARCH_TEXT_MAX {
            break;
        }
    }
    truncate_at(&mut text, SEARCH_TEXT_MAX);
    let stored = stored_attachments(&msg);
    for a in &stored {
        if let Some(name) = a.attachment_name() {
            text.push('\n');
            text.push_str(name);
        }
    }
    let mut files = String::new();
    let parts: Vec<(String, String, &[u8])> = stored
        .iter()
        .map(|p| (attachment_name(p), part_mime(p), p.contents()))
        .chain(fetched.iter().map(|(n, m, d)| (n.clone(), m.clone(), d.as_slice())))
        .collect();
    for (name, ..) in &parts {
        files.push_str(name);
        files.push('\n');
    }
    for (name, mime, data) in parts.iter().filter(|p| read_files && !p.2.is_empty()) {
        if files.len() >= ATTACHMENT_TEXT_MAX {
            break;
        }
        if let Some(t) = attachment_text(name, mime, data) {
            files.push('\n');
            files.push_str(t.trim());
        }
    }
    truncate_at(&mut files, ATTACHMENT_TEXT_MAX);
    Some((text, files))
}

fn truncate_at(text: &mut String, max: usize) {
    if text.len() > max {
        let mut end = max;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
}

/// The text in an attachment, for search: a PDF's (by type, name or content), or a plain-text
/// file's (.txt, .csv, .md, .ics, .vcf…). None for anything else, and for a PDF that can't be
/// read: damaged, encrypted, only pictures, or too large.
pub fn attachment_text(name: &str, mime: &str, data: &[u8]) -> Option<String> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if mime == "application/pdf" || ext == "pdf" || data.starts_with(b"%PDF-") {
        return pdf_text(data);
    }
    let texty = matches!(mime, "text/plain" | "text/csv" | "text/markdown" | "text/calendar" | "text/vcard" | "text/x-vcard")
        || matches!(ext.as_str(), "txt" | "csv" | "tsv" | "md" | "log" | "ics" | "vcf");
    // A file named .txt that's really binary isn't worth indexing.
    (texty && !data.iter().take(4096).any(|&b| b == 0)).then(|| String::from_utf8_lossy(data).into_owned())
}

/// How PDFs are read for search: set by the app (`pdf_helper`, in a process of its own). Unset,
/// they aren't read (the core's tests read them here).
type PdfReader = Box<dyn Fn(&[u8]) -> Option<String> + Send + Sync>;
static PDF_READER: std::sync::OnceLock<PdfReader> = std::sync::OnceLock::new();

/// Read PDFs with `read` from now on (once; later calls are ignored).
pub fn set_pdf_reader(read: impl Fn(&[u8]) -> Option<String> + Send + Sync + 'static) {
    let _ = PDF_READER.set(Box::new(read));
}

fn pdf_text(data: &[u8]) -> Option<String> {
    if data.len() > PDF_MAX_BYTES {
        return None;
    }
    match PDF_READER.get() {
        Some(read) => read(data),
        None if cfg!(test) => pdf_text_here(data),
        None => None,
    }
}

/// A PDF's text, read in this process: only in the helper (`pdf_helper::serve`), since a
/// PDF can crash the library in ways nothing here can catch.
pub fn pdf_text_here(data: &[u8]) -> Option<String> {
    // Panics at least (most damaged files) just give no text.
    let text = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(data)).ok()?.ok()?;
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some(text)
}

/// HTML as text, without what's never shown of it: its styles, scripts, templates, title and head.
/// (The parser's own conversion knows those by a tag without attributes only: the rules in a
/// `<style type="text/css">` came out as text.)
pub fn html_to_text(html: &str) -> String {
    let mut hidden = vec!["style", "script", "template", "title", "head"];
    let lower = html.to_ascii_lowercase();
    let mut shown = String::with_capacity(html.len());
    let (mut from, mut at) = (0, 0);
    while let Some(tag) = lower[at..].find('<').map(|i| at + i) {
        if lower[tag..].starts_with("<!--") {
            // (What's in a comment opens and closes nothing. One that never ends: the parser's to handle.)
            let Some(end) = lower[tag + 2..].find("-->") else { break };
            at = tag + 2 + end + 3;
            continue;
        }
        at = tag + 1;
        let named = |n: &&str| {
            lower[at..].strip_prefix(*n).is_some_and(|r| r.starts_with(|c: char| c == '>' || c == '/' || c.is_ascii_whitespace()))
        };
        let Some(name) = hidden.iter().copied().find(named) else { continue };
        let close = lower[at..].find(&format!("</{name}")).map(|i| at + i);
        match close.and_then(|c| lower[c..].find('>').map(|i| c + i + 1)) {
            Some(end) => {
                shown.push_str(&html[from..tag]);
                (from, at) = (end, end);
            }
            // Never closed: the rest is style or script, to a browser too.
            None if matches!(name, "style" | "script") => {
                shown.push_str(&html[from..tag]);
                from = html.len();
                break;
            }
            // (Nor is a later one: not looked for again.)
            None => hidden.retain(|n| *n != name),
        }
    }
    shown.push_str(&html[from..]);
    mail_parser::decoders::html::html_to_text(&shown)
}

/// The `i`th part of a message's text, HTML as text (`html_to_text`).
fn text_of<'a>(msg: &'a mail_parser::Message, i: usize) -> Option<std::borrow::Cow<'a, str>> {
    match &msg.text_part(i as u32)?.body {
        PartType::Html(html) => Some(html_to_text(html).into()),
        _ => msg.body_text(i),
    }
}

/// How a message begins, for its row. From its plain text, unless the sender left styles in that
/// (made from the HTML, as above) and the HTML has better.
fn preview(msg: &mail_parser::Message) -> Option<String> {
    let start = |text: std::borrow::Cow<str>| mail_parser::parsers::preview::preview_text(text, 160).into_owned();
    let text = start(text_of(msg, 0)?);
    if has_styles(&text)
        && let Some(PartType::Html(html)) = msg.html_part(0).map(|p| &p.body)
    {
        let shown = start(html_to_text(html).into());
        if !shown.trim().is_empty() && !has_styles(&shown) {
            return Some(shown);
        }
    }
    Some(text)
}

/// Whether there's a style rule in `text`, such as `a { color: red; }`, or the start of one.
fn has_styles(text: &str) -> bool {
    text.split('{').skip(1).any(|rule| {
        rule.split(['}', ';']).next().and_then(|first| first.split_once(':')).is_some_and(|(name, value)| {
            let name = name.trim();
            !name.is_empty() && name.chars().all(|c| c.is_ascii_alphabetic() || c == '-') && !value.trim().is_empty()
        })
    })
}

/// Snippet and real attachment presence, computed once a body is downloaded.
pub fn body_summary(raw: &[u8]) -> (Option<String>, bool) {
    let Some(msg) = MessageParser::default().parse(raw) else {
        return (None, false);
    };
    let snippet = preview(&msg).map(|s| {
        s.split_whitespace().collect::<Vec<_>>().join(" ")
    });
    let has_attachments = msg.attachments().any(|a| !is_inline_image(&msg, a));
    (snippet, has_attachments)
}

/// What a reply adds, as its chat notification shows it (#131): its plain text without the lines
/// it quotes (">", above or under its answer), up to the attribution over a quote under it ("On …
/// wrote:", told by its shape: a line ending with a colon over a quoted one), an
/// "-----Original Message-----" rule, or its "-- " signature; whitespace collapsed, at most 200
/// characters. None: nothing of its own (only a quote).
pub fn chat_text(raw: &[u8]) -> Option<String> {
    let msg = MessageParser::default().parse(raw)?;
    let text = text_of(&msg, 0)?;
    let lines: Vec<&str> = text.lines().collect();
    let quoted = |l: &str| l.trim_start().starts_with('>');
    let mut own: Vec<&str> = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let l = line.trim();
        if line.trim_end() == "--" || (l.starts_with("-----") && l.ends_with("-----")) {
            break;
        }
        if quoted(line) {
            continue;
        }
        let next = lines[i + 1..].iter().find(|n| !n.trim().is_empty());
        if l.ends_with(':') && next.is_some_and(|n| quoted(n)) && !own.is_empty() {
            break;
        }
        own.push(l);
    }
    let out: String = own.join(" ").split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
    (!out.is_empty()).then_some(out)
}

/// The emoji a message reacts with, when it's a reaction to the message it replies to (its
/// In-Reply-To): Gmail's (a `text/vnd.google.email-reaction+json` part, not an attachment, of
/// `{"emoji": one emoji, "version": 1}`, at any depth) or RFC 9078's (a text/plain part with
/// `Content-Disposition: reaction`, the message itself or a part of its outermost multipart:
/// its first emoji). Anything malformed isn't one: the message is shown as written.
pub fn reaction_of(raw: &[u8]) -> Option<String> {
    let msg = MessageParser::default().parse(raw)?;
    let is = |p: &mail_parser::MessagePart, t: &str, s: &str| {
        p.content_type().is_some_and(|ct| ct.ctype().eq_ignore_ascii_case(t) && ct.subtype().is_some_and(|x| x.eq_ignore_ascii_case(s)))
    };
    let disposition = |p: &mail_parser::MessagePart| p.content_disposition().map(|d| d.ctype().to_ascii_lowercase());
    for p in &msg.parts {
        if is(p, "text", "vnd.google.email-reaction+json") && disposition(p).as_deref() != Some("attachment") {
            let v: serde_json::Value = serde_json::from_slice(p.contents()).ok()?;
            let emoji = v.get("emoji")?.as_str()?.trim();
            return (v.get("version")?.as_i64()? == 1 && is_emoji(emoji)).then(|| emoji.to_string());
        }
    }
    let root = msg.parts.first()?;
    let outer: Vec<&mail_parser::MessagePart> = match &root.body {
        mail_parser::PartType::Multipart(ids) => ids.iter().filter_map(|&i| msg.parts.get(i as usize)).collect(),
        _ => vec![root],
    };
    outer
        .into_iter()
        .filter(|p| disposition(p).as_deref() == Some("reaction") && is(p, "text", "plain"))
        .find_map(|p| std::str::from_utf8(p.contents()).ok()?.split_whitespace().next().filter(|e| is_emoji(e)).map(str::to_string))
}

/// What a chat edit (#149) corrects: the Message-ID in its `Chat-Edit` header (Delta Chat's,
/// with or without angle brackets). Whether it counts is decided where it's shown
/// (`Store::thread_messages`): only from the same sender, vouched for, in the same conversation.
pub fn edit_of(raw: &[u8]) -> Option<String> {
    let msg = MessageParser::default().parse_headers(raw)?;
    parse_msg_ids(msg.header_raw("Chat-Edit")?, &HashSet::new()).into_iter().next()
}

/// One emoji, as far as can be told without Unicode's tables: short, with no letters, digits,
/// punctuation or spaces of its own (a sequence's joiners, selectors and skin tones are fine).
fn is_emoji(s: &str) -> bool {
    !s.is_empty()
        && s.chars().count() <= 16
        && s.chars().any(|c| (c as u32) >= 0x2000)
        && !s.chars().any(|c| c.is_alphanumeric() && (c as u32) < 0x2000 || c.is_whitespace() || c.is_ascii_punctuation())
}

/// The type of a picture that's in the message's body rather than an attachment (None: it isn't
/// one): a part labeled an image, with a Content-ID; or, whatever its label (some mailers send
/// their pictures as application/octet-stream), one that its first bytes say is a picture and
/// the HTML shows. Not shown there, it stays an attachment, so it can't go missing.
fn inline_image_type(msg: &mail_parser::Message, part: &mail_parser::MessagePart) -> Option<String> {
    let cid = part.content_id()?.trim_matches(['<', '>']);
    if part.content_type().is_some_and(|ct| ct.ctype().eq_ignore_ascii_case("image")) {
        return Some(part_mime(part));
    }
    let mime = crate::icons::sniff(part.contents())?;
    let shown = !is_text_only(msg) && msg.body_html(0).is_some_and(|h| h.contains(&format!("cid:{cid}")));
    shown.then(|| mime.to_string())
}

pub(crate) fn is_inline_image(msg: &mail_parser::Message, part: &mail_parser::MessagePart) -> bool {
    inline_image_type(msg, part).is_some()
}

/// Build the reader view of a message.
pub fn render(id: i64, raw: &[u8], date: i64) -> Option<MessageDetail> {
    let msg = MessageParser::default().parse(raw)?;
    let (from_name, from_addr) = first_addr(msg.from());

    let mut cid_map: HashMap<String, String> = HashMap::new();
    for part in msg.attachments() {
        if let (Some(cid), Some(mime)) = (part.content_id(), inline_image_type(&msg, part)) {
            let data = base64::engine::general_purpose::STANDARD.encode(part.contents());
            cid_map.insert(cid.trim_matches(['<', '>']).to_string(), format!("data:{mime};base64,{data}"));
        }
    }
    let attachments: Vec<Attachment> = stored_attachments(&msg)
        .into_iter()
        .enumerate()
        .map(|(index, part)| {
            let name = attachment_name(part);
            let mime = part_mime(part);
            Attachment { index, openable: is_openable(&name), name, mime, size: part.contents().len(), downloaded: true }
        })
        .collect();

    let html = if msg.html_body_count() > 0 && !is_text_only(&msg) {
        msg.body_html(0).map(|h| sanitize_html(&h, &cid_map))
    } else {
        None
    };
    // Before asking what it loads: a message with only a tracker has nothing to load.
    let (html, trackers) = match html.map(|h| crate::trackers::remove(&h)) {
        Some((h, n)) => (Some(h), n),
        None => (None, 0),
    };
    let text = text_of(&msg, 0).map(|t| match flowed_params(&msg) {
        Some(delsp) => decode_flowed(&t, delsp),
        None => t.into_owned(),
    });
    let has_remote_content = html.as_deref().is_some_and(has_remote);
    let sender_domain = crate::icons::icon_domain(&from_addr);
    let sender_verified = sender_vouched(&msg, &from_addr);
    let auth_server = auth_server(&msg);
    let sender_check = sender_check(&msg, &from_addr);
    let spam = spam_flagged(&msg).then_some(crate::model::SpamMark::Filter);

    Some(MessageDetail {
        id,
        subject: clean_subject(msg.subject().unwrap_or_default()),
        from: Addr { name: (!from_name.is_empty()).then_some(from_name), addr: from_addr },
        to: addr_list(msg.to()),
        cc: addr_list(msg.cc()),
        bcc: addr_list(msg.bcc()),
        date,
        html,
        text,
        attachments,
        has_remote_content,
        trackers,
        remote_allowed: false,
        sender_domain,
        sender_verified,
        auth_server,
        sender_unverified: false,
        sender_own: false,
        from_vouched: false,
        sender_check,
        spam,
        tags: Vec::new(),
        unsubscribe: None,
        invite: None,
    })
}

/// Whether the topmost Authentication-Results vouches for the From address's domain (its
/// registrable part), shared mail services included: DMARC passed for it, DKIM for a signature
/// by it, or SPF for an envelope sender there (aligned SPF, which DMARC counts too). Only the topmost counts, the one the user's own server added on arrival
/// where it adds one: the ones below it could have been written by the sender. It's believed
/// only where the account's server is known to write one (`Core::from_believed`).
pub fn sender_vouched(msg: &mail_parser::Message, from_addr: &str) -> bool {
    let Some(domain) = crate::icons::registrable_domain(from_addr) else { return false };
    top_auth_results(msg).is_some_and(|results| auth_results_vouch(results, &domain))
}

/// Whether the message's sender is who it says (#104), from the topmost Authentication-Results
/// (None when there's none). Believed only where the account's server wrote it: the caller
/// drops it elsewhere (`Core::server_checks_senders`). Verified as `sender_vouched` counts it;
/// Failed when DMARC failed for the From domain, that domain asks for such mail to be
/// quarantined or refused, and no forwarding server's seal (ARC) passed; else NotVerified.
pub fn sender_check(msg: &mail_parser::Message, from_addr: &str) -> Option<crate::model::SenderCheck> {
    use crate::model::{SenderCheck, SenderState};
    let raw = top_auth_results(msg)?;
    let domain = crate::icons::registrable_domain(from_addr)?;
    let parts = auth_parts(raw);
    let checked_by = parts.first().and_then(|p| without_comments(p).split_whitespace().next().map(str::to_string)).filter(|id| !id.contains('='));
    let ours = |v: &str| {
        let v = v.trim().trim_matches('"');
        let host = v.rsplit_once('@').map_or(v, |(_, d)| d);
        crate::icons::registrable_domain(&format!("x@{host}")).as_deref() == Some(domain.as_str())
    };
    // Each result: (method, outcome, its properties, its whole text with comments).
    let results: Vec<(String, String, Vec<(String, String)>, String)> = parts
        .iter()
        .filter_map(|part| {
            let plain = without_comments(part);
            let mut words = plain.split_whitespace();
            let (method, outcome) = words.next()?.split_once('=')?;
            let props = words.filter_map(|w| w.split_once('=')).map(|(k, v)| (k.to_ascii_lowercase(), v.to_string())).collect();
            Some((method.to_ascii_lowercase(), outcome.to_ascii_lowercase(), props, part.to_ascii_lowercase()))
        })
        .collect();
    let prop = |props: &[(String, String)], k: &str| props.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
    // Each method's result for the From domain where there's one, else its first.
    let first = |method: &str, about: &[&str]| {
        let all: Vec<_> = results.iter().filter(|r| r.0 == method).collect();
        all.iter()
            .find(|r| about.iter().any(|k| prop(&r.2, k).is_some_and(|v| ours(&v))) && r.1 == "pass")
            .or_else(|| all.iter().find(|r| about.iter().any(|k| prop(&r.2, k).is_some_and(|v| ours(&v)))))
            .or(all.first())
            .map(|r| r.1.clone())
    };
    let dmarc_failed_by_policy = results.iter().any(|(method, outcome, props, text)| {
        method == "dmarc"
            && outcome == "fail"
            && prop(props, "header.from").is_some_and(|v| ours(&v))
            // The policy: Gmail writes it in a comment (p=REJECT), others as a property
            // (policy.dmarc=reject), Microsoft as what it did (action=quarantine, action=oreject).
            && ["p=reject", "p=quarantine", "policy.dmarc=reject", "policy.dmarc=quarantine", "action=quarantine", "action=reject", "action=oreject"]
                .iter()
                .any(|p| text.split(|c: char| c.is_whitespace() || c == '(' || c == ')').any(|w| w == *p))
    });
    let arc = first("arc", &[]);
    let state = if auth_results_vouch(raw, &domain) {
        SenderState::Verified
    } else if dmarc_failed_by_policy && arc.as_deref() != Some("pass") {
        SenderState::Failed
    } else {
        SenderState::NotVerified
    };
    let (spf, dkim, dmarc) = (first("spf", &["smtp.mailfrom"]), first("dkim", &["header.d", "header.i"]), first("dmarc", &["header.from"]));
    Some(SenderCheck { state, domain, spf, dkim, dmarc, arc, checked_by })
}

/// Whether a spam filter on the message's way marked it as spam in its headers (#104), though
/// it was delivered anyway: SpamAssassin and the like (`X-Spam-Flag: YES`, `X-Spam-Status:
/// Yes…`), Microsoft (`X-MS-Exchange-Organization-SCL` of 5 or more, `SFV:SPM` in
/// `X-Forefront-Antispam-Report`). Any of them counts, wherever written: it only ever adds a
/// warning.
pub fn spam_flagged(msg: &mail_parser::Message) -> bool {
    msg.headers_raw().any(|(name, value)| {
        let v = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "x-spam-flag" => v.eq_ignore_ascii_case("yes"),
            "x-spam-status" => v.get(..3).is_some_and(|w| w.eq_ignore_ascii_case("yes")),
            "x-ms-exchange-organization-scl" => v.parse::<i32>().is_ok_and(|scl| scl >= 5),
            "x-forefront-antispam-report" => v.split(';').any(|p| p.trim().eq_ignore_ascii_case("SFV:SPM")),
            _ => false,
        }
    })
}

/// An Authentication-Results value's parts, split at the semicolons outside comments.
fn auth_parts(results: &str) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut depth = 0u32;
    for c in results.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ';' if depth == 0 => {
                parts.push(String::new());
                continue;
            }
            _ => {}
        }
        parts.last_mut().unwrap().push(c);
    }
    parts.into_iter().map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect()
}

/// The registrable domain of the server that wrote the topmost Authentication-Results, by the
/// name it signed it with (its authserv-id, RFC 8601): "fastmail.com" from "mx.fastmail.com;
/// dkim=pass …". None when there's none, or no name (Microsoft writes none).
pub fn auth_server(msg: &mail_parser::Message) -> Option<String> {
    let plain = without_comments(top_auth_results(msg)?);
    let id = plain.split(';').next()?.split_whitespace().next()?;
    if id.contains('=') {
        return None;
    }
    crate::icons::registrable_domain(&format!("x@{id}"))
}

/// The topmost Authentication-Results value (header_raw would give the last one).
pub(crate) fn top_auth_results<'a>(msg: &'a mail_parser::Message) -> Option<&'a str> {
    msg.headers_raw().find(|(name, _)| name.eq_ignore_ascii_case("Authentication-Results")).map(|(_, v)| v)
}

/// The text without its comments in parentheses (they can say anything).
pub(crate) fn without_comments(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut depth = 0u32;
    for c in text.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            _ if depth == 0 => plain.push(c),
            _ => {}
        }
    }
    plain
}

/// Whether an Authentication-Results value (RFC 8601) has a DMARC, DKIM or SPF pass for `domain`
/// (or one of its subdomains). SPF counts as DMARC counts it: only for the envelope sender
/// (`smtp.mailfrom`), not the server's HELO name, and only when that's at the From domain. A
/// domain that hasn't set up its own DKIM signing (Google Workspace signs for it with a stand-in
/// domain then) is vouched for this way.
fn auth_results_vouch(results: &str, domain: &str) -> bool {
    let plain = without_comments(results);
    let ours = |v: &str| {
        let v = v.trim().trim_matches('"');
        let host = v.rsplit_once('@').map_or(v, |(_, d)| d);
        crate::icons::registrable_domain(&format!("x@{host}")).as_deref() == Some(domain)
    };
    // The first part names the server that checked, and the results follow; Microsoft names
    // none, so its first part is a result.
    let named = plain.split(';').next().and_then(|p| p.split_whitespace().next()).is_some_and(|w| !w.contains('='));
    plain.split(';').skip(usize::from(named)).any(|result| {
        let mut words = result.split_whitespace();
        let Some((method, outcome)) = words.next().and_then(|w| w.split_once('=')) else {
            return false;
        };
        if !outcome.eq_ignore_ascii_case("pass") {
            return false;
        }
        let props: Vec<(&str, &str)> = words.filter_map(|w| w.split_once('=')).collect();
        let prop = |k: &str| props.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|&(_, v)| v);
        match method.to_ascii_lowercase().as_str() {
            "dmarc" => prop("header.from").is_some_and(ours),
            "dkim" => prop("header.d").or_else(|| prop("header.i")).is_some_and(ours),
            "spf" => prop("smtp.mailfrom").is_some_and(ours),
            _ => false,
        }
    })
}

/// `Some(delsp)` when the first text body part is `text/plain; format=flowed` (RFC 3676).
fn flowed_params(msg: &mail_parser::Message) -> Option<bool> {
    let part = msg.part(*msg.text_body.first()?)?;
    let ct = part.content_type()?;
    let plain = ct.ctype().eq_ignore_ascii_case("text") && ct.subtype().is_some_and(|s| s.eq_ignore_ascii_case("plain"));
    if !plain || !ct.attribute("format").is_some_and(|f| f.eq_ignore_ascii_case("flowed")) {
        return None;
    }
    Some(ct.attribute("delsp").is_some_and(|d| d.eq_ignore_ascii_case("yes")))
}

/// Undo RFC 3676 `format=flowed` soft line breaks (after the emailer prototype's decoder).
/// A line ending in a space continues on the next line at the same quote depth; space-stuffing
/// is removed; `delsp=yes` drops the space at each soft break. Quote depth is re-emitted as
/// `> ` prefixes so the reader's quote rendering still applies.
pub fn decode_flowed(text: &str, delsp: bool) -> String {
    let mut paras: Vec<(usize, String)> = Vec::new();
    let mut continues = false;
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let depth = line.chars().take_while(|&c| c == '>').count();
        let mut rest = &line[depth..];
        rest = rest.strip_prefix(' ').unwrap_or(rest);
        // The signature separator is never a soft break.
        let soft = rest.ends_with(' ') && rest != "-- ";
        let piece = if soft && delsp { &rest[..rest.len() - 1] } else { rest };
        match paras.last_mut() {
            Some((d, p)) if continues && *d == depth => p.push_str(piece),
            _ => paras.push((depth, piece.to_string())),
        }
        continues = soft;
    }
    paras
        .into_iter()
        .map(|(depth, p)| if depth == 0 { p } else { format!("{} {}", ">".repeat(depth), p) })
        .collect::<Vec<_>>()
        .join("\n")
}

fn part_mime(part: &mail_parser::MessagePart) -> String {
    part.content_type()
        .map(|ct| match ct.subtype() {
            Some(sub) => format!("{}/{}", ct.ctype(), sub),
            None => ct.ctype().to_string(),
        })
        .unwrap_or_else(|| "application/octet-stream".into())
        .to_ascii_lowercase()
}

fn attachment_name(part: &mail_parser::MessagePart) -> String {
    match part.attachment_name() {
        Some(n) => n.to_string(),
        None if matches!(part.body, mail_parser::PartType::Message(_)) => "forwarded message.eml".into(),
        // (With its ending, so it opens in the calendar app.)
        None if part_mime(part).eq_ignore_ascii_case("text/calendar") => "invite.ics".into(),
        None => "attachment".into(),
    }
}

/// The attachments shown for a stored message, in order: everything mail-parser reports as an
/// attachment except inline images (those are rendered in the body). Shared by the reader
/// and by extraction so an attachment's index means the same thing in both.
fn stored_attachments<'a>(msg: &'a mail_parser::Message<'a>) -> Vec<&'a mail_parser::MessagePart<'a>> {
    msg.attachments().filter(|p| !is_inline_image(msg, p)).collect()
}

/// Decoded bytes of the `index`-th stored attachment: (name, mime, bytes).
pub fn stored_attachment(raw: &[u8], index: usize) -> Option<(String, String, Vec<u8>)> {
    let msg = MessageParser::default().parse(raw)?;
    let part = *stored_attachments(&msg).get(index)?;
    Some((attachment_name(part), part_mime(part), part.contents().to_vec()))
}

/// Every stored attachment's (name, mime, bytes), in index order.
pub fn stored_attachment_parts(raw: &[u8]) -> Vec<(String, String, Vec<u8>)> {
    let Some(msg) = MessageParser::default().parse(raw) else { return Vec::new() };
    stored_attachments(&msg).into_iter().map(|p| (attachment_name(p), part_mime(p), p.contents().to_vec())).collect()
}

/// Whether `text` has a word starting with any of `words` (lowercase), as search's prefix
/// matching finds them.
pub fn has_word_prefix(text: &str, words: &[String]) -> bool {
    use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
    // As search's index has it: no accents (café is cafe), any case.
    let lower: String = text.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase();
    words.iter().filter(|w| !w.is_empty()).any(|w| {
        lower.match_indices(w.as_str()).any(|(i, _)| !lower[..i].chars().next_back().is_some_and(char::is_alphanumeric))
    })
}

/// How many attachments are stored in the raw message (omitted ones are numbered after these).
pub fn stored_attachment_count(raw: &[u8]) -> usize {
    MessageParser::default().parse(raw).map(|m| stored_attachments(&m).len()).unwrap_or(0)
}

/// Whether the app opens an attachment directly (with the system's default app for its type), or
/// only saves it. Only known kinds of documents, pictures, sound and video open: anything else
/// (programs, scripts, shortcuts, disk images, web pages, Office files with macros, and types not
/// listed) is saved, since opening it can run it (`.command` on macOS, `.desktop` on Linux,
/// `.url` or `.msc` on Windows, a script in an `.html` or `.svg`).
pub fn is_openable(name: &str) -> bool {
    const OPENS: &[&str] = &[
        // documents
        "pdf", "txt", "csv", "md", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "pages", "numbers",
        "key", "ics", "vcf", "eml",
        // pictures
        "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff",
        // sound and video
        "mp3", "m4a", "wav", "aac", "flac", "ogg", "opus", "mp4", "m4v", "mov", "webm",
        // archives (opened in an archive viewer; what's inside is opened, or not, from there)
        "zip",
    ];
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    OPENS.contains(&ext.as_str())
}

/// A safe file name for writing to disk: no directories, no hidden/dot names, no control or
/// reserved characters, bounded length (extension kept).
pub fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let mut s: String = base
        .chars()
        .map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    s = s.trim().trim_start_matches('.').trim().to_string();
    if s.chars().count() > 150 {
        let (stem, ext) = match s.rsplit_once('.') {
            Some((stem, ext)) if ext.len() <= 10 => (stem.to_string(), format!(".{ext}")),
            _ => (s.clone(), String::new()),
        };
        s = stem.chars().take(150 - ext.chars().count()).collect::<String>() + &ext;
    }
    if s.is_empty() { "attachment".into() } else { s }
}

/// Undo a Content-Transfer-Encoding on a fetched MIME part.
pub fn decode_transfer(data: &[u8], encoding: Option<&str>) -> Vec<u8> {
    match encoding.map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("base64") => {
            let clean: Vec<u8> = data.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
            base64::engine::general_purpose::STANDARD
                .decode(&clean)
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(clean.strip_suffix(b"=").unwrap_or(&clean)))
                .unwrap_or_else(|_| data.to_vec())
        }
        Some("quoted-printable") => decode_qp(data),
        _ => data.to_vec(),
    }
}

fn decode_qp(data: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        match data[i] {
            b'=' if data.get(i + 1) == Some(&b'\r') && data.get(i + 2) == Some(&b'\n') => i += 3,
            b'=' if data.get(i + 1) == Some(&b'\n') => i += 2,
            b'=' => match (data.get(i + 1).copied().and_then(hex), data.get(i + 2).copied().and_then(hex)) {
                (Some(h), Some(l)) => {
                    out.push(h << 4 | l);
                    i += 3;
                }
                _ => {
                    out.push(b'=');
                    i += 1;
                }
            },
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    out
}

/// mail-parser synthesizes an HTML body from text/plain; we'd rather render real text.
fn is_text_only(msg: &mail_parser::Message) -> bool {
    msg.html_body
        .iter()
        .all(|&i| msg.part(i).is_some_and(|p| matches!(p.body, mail_parser::PartType::Text(_))))
}

/// Remove scripts, event handlers, forms and other active content while keeping the layout
/// features (tables, inline styles, `<style>` blocks) that real-world HTML email depends on.
/// Remote loads are further gated by the CSP the reader injects into its sandboxed iframe.
pub fn sanitize_html(html: &str, cid_map: &HashMap<String, String>) -> String {
    let html = if cid_map.is_empty() {
        html.to_string()
    } else {
        replace_cids(html, cid_map)
    };

    let tags: HashSet<&str> = [
        "a", "abbr", "address", "area", "article", "aside", "b", "bdi", "bdo", "big", "blockquote",
        "br", "caption", "center", "cite", "code", "col", "colgroup", "dd", "del", "details", "dfn",
        "div", "dl", "dt", "em", "figcaption", "figure", "font", "footer", "h1", "h2", "h3", "h4",
        "h5", "h6", "header", "hr", "i", "img", "ins", "kbd", "li", "main", "map", "mark", "nav",
        "ol", "p", "picture", "pre", "q", "s", "samp", "section", "small", "source", "span",
        "strike", "strong", "style", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th",
        "thead", "time", "tr", "tt", "u", "ul", "var", "wbr",
    ]
    .into();
    let generic: HashSet<&str> = [
        "style", "class", "id", "align", "valign", "width", "height", "bgcolor", "background",
        "border", "cellpadding", "cellspacing", "color", "face", "size", "dir", "lang", "title",
        "colspan", "rowspan", "nowrap", "role", "alt", "src", "srcset", "href", "name", "type",
        "media", "start", "reversed", "datetime", "span", "frame", "rules", "summary", "usemap",
        "shape", "coords",
    ]
    .into();
    let schemes: HashSet<&str> = ["http", "https", "mailto", "tel", "data", "cid"].into();

    ammonia::Builder::default()
        .tags(tags)
        // Removed with what's inside. A <title> (in the HTML's <head>) is the page's name, which
        // a browser shows in the tab, never on the page.
        .clean_content_tags(["script", "noscript", "iframe", "object", "embed", "form", "title"].into())
        .generic_attributes(generic)
        .tag_attributes(HashMap::new())
        .url_schemes(schemes)
        // data: is for pictures (and their sources) only: a link to a data: page would open a
        // document of the message's own making, where the frame's content policy may not follow
        // it. (No `target` either: every link opens in the browser, by the frame's <base>.)
        .attribute_filter(|element, attribute, value| {
            let data = value.trim_start().get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:"));
            let picture = (matches!(element, "img" | "source") && matches!(attribute, "src" | "srcset")) || attribute == "background";
            if data && !picture {
                return None;
            }
            Some(value.into())
        })
        .link_rel(Some("noopener noreferrer"))
        .strip_comments(true)
        .clean(&html)
        .to_string()
}

/// A signature as kept: shown in the composer itself (not a sandboxed frame), so only plain
/// formatting stays (ammonia's defaults: no styles, scripts or handlers; links open safely).
pub fn sanitize_signature(html: &str) -> String {
    ammonia::Builder::default()
        .link_rel(Some("noopener noreferrer"))
        // A signature saved from a web page: its <title> isn't part of it.
        .add_clean_content_tags(["title"])
        // Signatures made elsewhere and pasted in as HTML: colours, fonts and table layouts kept
        // (inline styles and the old attributes); scripts, handlers and the like still go.
        .add_generic_attributes(["style", "align", "valign", "width", "height", "bgcolor"])
        .add_tags(["font", "center"])
        .add_tag_attributes("font", ["color", "face", "size"])
        .add_tag_attributes("table", ["border", "cellpadding", "cellspacing"])
        .add_tag_attributes("img", ["border"])
        // Pictures pasted in come as data: URLs (sent as inline parts, see compose::inline_images):
        // allowed on an <img>'s src, as an image, and nowhere else.
        .add_url_schemes(["data"])
        .attribute_filter(|element, attribute, value| {
            if attribute == "style" {
                // CSS that runs or loads code: the whole style goes.
                let lower = value.to_ascii_lowercase();
                let bad = ["expression", "javascript:", "behavior", "-moz-binding", "@import", "vbscript:"];
                return (!bad.iter().any(|b| lower.contains(b))).then(|| value.into());
            }
            let data = value.trim_start().get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:"));
            if !data {
                return Some(value.into());
            }
            let image = ["data:image/png;", "data:image/jpeg;", "data:image/gif;", "data:image/webp;"]
                .iter()
                .any(|p| value.trim_start().get(..p.len()).is_some_and(|v| v.eq_ignore_ascii_case(p)));
            (element == "img" && attribute == "src" && image).then(|| value.into())
        })
        .clean(html)
        .to_string()
}

fn replace_cids(html: &str, cid_map: &HashMap<String, String>) -> String {
    let mut out = html.to_string();
    for (cid, data) in cid_map {
        out = out.replace(&format!("cid:{cid}"), data);
    }
    out
}

/// Whether a message's HTML (as `sanitize_html` writes it: every attribute as `name="value"`)
/// would load something from the web. Printing relies on it, besides the "Load images" bar: a
/// page printed has one content policy for all its messages. So where it can't be sure (a web
/// address in CSS that loads nothing), it says yes.
fn has_remote(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    // Every place `open` starts, up to `close`: each on its own, so no text can hide a later one.
    let any = |open: &str, close: &str, remote: &dyn Fn(&str) -> bool| {
        lower.match_indices(open).any(|(at, _)| {
            let rest = &lower[at + open.len()..];
            remote(&rest[..rest.find(close).unwrap_or(rest.len())])
        })
    };
    any(" src=\"", "\"", &web_address)
        || any(" background=\"", "\"", &web_address)
        // (A list of addresses, each with a size after it.)
        || any(" srcset=\"", "\"", &|v| v.split([' ', ',', '\t', '\n', '\r']).any(web_address))
        || any(" style=\"", "\"", &|v| css_has_web_address(&unescape_attribute(v)))
        || any("<style", "</style", &css_has_web_address)
}

/// Whether a (lowercase) address is on the web, read as a browser does: spaces before it and
/// line breaks in it don't count, a backslash is a slash, and `//host` is one too.
pub(crate) fn web_address(url: &str) -> bool {
    // (Not all of a picture that's in the message, which can be megabytes.)
    let start: String = url.chars().filter(|c| *c > ' ').take(6).map(|c| if c == '\\' { '/' } else { c }).collect();
    start.starts_with("http:") || start.starts_with("https:") || start.starts_with("//")
}

/// Whether (lowercase) CSS names an address on the web, whatever it's for: `url(…)`, `@import`,
/// `image-set(…)`, with CSS's escapes (`\68ttp:`) undone.
fn css_has_web_address(css: &str) -> bool {
    let mut plain = String::with_capacity(css.len());
    let mut chars = css.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            if c > ' ' {
                plain.push(c);
            }
            continue;
        }
        let mut hex = String::new();
        while hex.len() < 6
            && let Some(h) = chars.next_if(char::is_ascii_hexdigit)
        {
            hex.push(h);
        }
        if hex.is_empty() {
            // The character itself (a backslash is a slash in an address); a line break is nothing.
            plain.extend(chars.next().filter(|c| *c > ' ').map(|c| if c == '\\' { '/' } else { c }));
        } else {
            chars.next_if(char::is_ascii_whitespace);
            let c = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32).filter(|c| *c > ' ');
            plain.extend(c.map(|c| if c == '\\' { '/' } else { c.to_ascii_lowercase() }));
        }
    }
    ["http:", "https:", "(//", "\"//", "'//"].iter().any(|p| plain.contains(p))
}

/// An attribute's value as the sanitizer escaped it.
fn unescape_attribute(v: &str) -> String {
    v.replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&amp;", "&")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A reply as Gmail writes a reaction (#131): plain text, the reaction part, HTML.
    fn gmail_reaction(json: &str, disposition: &str) -> String {
        format!(
            "From: Jane Doe <jane@example.com>\r\nTo: John Doe <john.doe@example.com>\r\nSubject: Re: Lunch\r\nIn-Reply-To: <a@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nJane reacted\r\n--b\r\nContent-Type: text/vnd.google.email-reaction+json; charset=UTF-8\r\n{disposition}\r\n{json}\r\n--b\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>Jane reacted</p>\r\n--b--\r\n"
        )
    }

    #[test]
    fn a_chat_notification_shows_what_a_reply_adds() {
        let mail = |text: &str| format!("From: Jane Doe <jane@example.com>\r\nSubject: Re: Saturday\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}");
        let of = |text: &str| chat_text(mail(text).as_bytes());
        // Its answer, not the quote under it, nor its attribution.
        assert_eq!(of("Running late,\r\nten minutes\r\n\r\nOn Sat, John Doe wrote:\r\n> See you at 9\r\n").as_deref(), Some("Running late, ten minutes"));
        // The bubble it answers quoted above it (a chat's reply): the answer.
        assert_eq!(of("> Could you bring the tomato seeds?\r\n\r\nYes, two packets\r\n").as_deref(), Some("Yes, two packets"));
        // Not its signature, nor what an Outlook-style rule puts under it.
        assert_eq!(of("Thanks!\r\n-- \r\nJane Doe\r\n").as_deref(), Some("Thanks!"));
        assert_eq!(of("Sure\r\n-----Original Message-----\r\nFrom: John\r\n").as_deref(), Some("Sure"));
        // Only a quote: nothing of its own.
        assert_eq!(of("> See you at 9\r\n"), None);
    }

    #[test]
    fn a_reaction_is_read_in_gmails_format_and_rfc_9078s() {
        assert_eq!(reaction_of(gmail_reaction(r#"{"emoji":"👍","version":1}"#, "").as_bytes()).as_deref(), Some("👍"));
        // A sequence (a skin tone, a joined family) is one emoji.
        assert_eq!(reaction_of(gmail_reaction(r#"{"emoji":"👍🏽","version":1}"#, "").as_bytes()).as_deref(), Some("👍🏽"));
        assert_eq!(reaction_of(gmail_reaction(r#"{"emoji":"❤️","version":1}"#, "").as_bytes()).as_deref(), Some("❤️"));
        // As Google's examples: these aren't reactions, the message shows as written.
        for bad in [r#"{"emoji":"👍","version":2}"#, r#"{"emoji":"👍"}"#, r#"{"emoji":"","version":1}"#, r#"{"emoji":"A","version":1}"#, r#"{"emoji":"👍","version":1"#, r#"{"emoji":"👍 hi","version":1}"#] {
            assert_eq!(reaction_of(gmail_reaction(bad, "").as_bytes()), None, "{bad}");
        }
        // An attachment of that type isn't one either.
        assert_eq!(reaction_of(gmail_reaction(r#"{"emoji":"👍","version":1}"#, "Content-Disposition: attachment; filename=r.json\r\n").as_bytes()), None);
        // RFC 9078: the whole message, or a part of its outermost multipart.
        let whole = "From: Jane Doe <jane@example.com>\r\nIn-Reply-To: <a@example.com>\r\nSubject: Lunch\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Disposition: reaction\r\n\r\n😂\r\n";
        assert_eq!(reaction_of(whole.as_bytes()).as_deref(), Some("😂"));
        let part = "From: Jane Doe <jane@example.com>\r\nIn-Reply-To: <a@example.com>\r\nSubject: Lunch\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Disposition: reaction\r\n\r\n🎉 👍\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nWell done!\r\n--b--\r\n";
        assert_eq!(reaction_of(part.as_bytes()).as_deref(), Some("🎉"));
        // An ordinary reply, even one that's only an emoji, isn't.
        let plain = "From: Jane Doe <jane@example.com>\r\nIn-Reply-To: <a@example.com>\r\nSubject: Re: Lunch\r\nContent-Type: text/plain\r\n\r\n👍\r\n";
        assert_eq!(reaction_of(plain.as_bytes()), None);
    }

    /// A one-page PDF saying `text` (in Helvetica), for tests.
    pub(crate) fn tiny_pdf(text: &str) -> Vec<u8> {
        let content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_string(),
            format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, o) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{o}\nendobj\n", i + 1).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for o in offsets {
            out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes());
        out
    }

    /// A message with `files` attached ((name, mime, bytes), base64).
    fn with_attachments(files: &[(&str, &str, &[u8])]) -> Vec<u8> {
        let mut m = String::from("Subject: Files\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n");
        for (name, mime, data) in files {
            let b64 = base64::engine::general_purpose::STANDARD.encode(data);
            m.push_str(&format!("--b\r\nContent-Type: {mime}\r\nContent-Disposition: attachment; filename=\"{name}\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{b64}\r\n"));
        }
        m.push_str("--b--\r\n");
        m.into_bytes()
    }

    /// Reading every PDF in a real bodies.db (opened read-only), for time and trouble:
    /// MAIL_DB_DIR=/path cargo test --release -p mail-core real_pdfs -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_pdfs() {
        let dir = std::path::PathBuf::from(std::env::var("MAIL_DB_DIR").unwrap());
        let db = rusqlite::Connection::open_with_flags(dir.join("bodies.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut stmt = db.prepare("SELECT raw FROM bodies UNION ALL SELECT data FROM attachment_cache").unwrap();
        let mut rows = stmt.query([]).unwrap();
        let (mut n, mut read, mut bytes, mut text_len) = (0, 0, 0usize, 0usize);
        let mut slowest = std::time::Duration::ZERO;
        let t = std::time::Instant::now();
        while let Some(r) = rows.next().unwrap() {
            let raw: Vec<u8> = r.get(0).unwrap();
            let pdfs: Vec<Vec<u8>> = if raw.starts_with(b"%PDF-") {
                vec![raw]
            } else {
                let Some(msg) = MessageParser::default().parse(&raw) else { continue };
                stored_attachments(&msg)
                    .into_iter()
                    .filter(|p| part_mime(p) == "application/pdf" || attachment_name(p).to_ascii_lowercase().ends_with(".pdf"))
                    .map(|p| p.contents().to_vec())
                    .collect()
            };
            for pdf in pdfs {
                n += 1;
                bytes += pdf.len();
                let one = std::time::Instant::now();
                let out = attachment_text("x.pdf", "application/pdf", &pdf);
                let took = one.elapsed();
                if took > slowest {
                    slowest = took;
                }
                if took.as_secs() >= 2 {
                    println!("slow: {} KB took {took:?}", pdf.len() / 1000);
                }
                if let Some(o) = out {
                    read += 1;
                    text_len += o.len();
                }
            }
        }
        println!("{n} PDFs ({} MB), {read} with text ({} KB of it), in {:?}; slowest {slowest:?}", bytes / 1_000_000, text_len / 1000, t.elapsed());
    }

    #[test]
    fn styles_are_no_text() {
        // Styles and scripts with attributes, in the body too, or in a comment; a title; a head.
        let html = "<html><head profile=\"x\"><title>News</title><style media=\"all\">a { color: red; }</style></head><body>\
                    <!--[if mso]><style type=\"text/css\">table { border: 0; }</style><![endif]--><title>News</title>\
                    <STYLE type=\"text/css\"><!-- p > a { color: blue; } --></STYLE><script type=\"text/javascript\">if (1 < 2) go();</script>\
                    <header>Hello <b>Jane</b></header><p>Lunch?</p></body></html>";
        assert_eq!(html_to_text(html).trim(), "Hello JaneLunch?");
        // A style never closed: none of it is text, nor anything after.
        assert_eq!(html_to_text("<p>Hi</p><style type=\"text/css\">a { color: red; }<p>x</p>").trim(), "Hi");
        // What only looks like one, or is in a comment, hides nothing.
        assert_eq!(html_to_text("<p>One <styled>two</styled></p><!-- <style> --><p>three <title>four</p>").trim(), "One two\nthree four");
        assert_eq!(html_to_text("<!-->En æble</style> &amp; pære").trim(), "En æble & pære");
        assert_eq!(html_to_text("a < b, <style").trim(), "a");

        // The preview, what search looks through, a reply's notification and the message's own text.
        let raw = b"From: jane.doe@example.com\r\nSubject: Lunch\r\nContent-Type: text/html\r\n\r\n\
                    <html><body><style type=\"text/css\">a { color: red; }</style><p>Shall we have lunch?</p></body></html>";
        assert_eq!(body_summary(raw).0.as_deref(), Some("Shall we have lunch?"));
        assert_eq!(search_text(raw, &[], false).unwrap().0.trim(), "Shall we have lunch?");
        assert_eq!(chat_text(raw).as_deref(), Some("Shall we have lunch?"));
        assert_eq!(render(1, raw, 0).unwrap().text.unwrap().trim(), "Shall we have lunch?");
    }

    /// A sender's plain text made from its HTML with the styles left in: the row shows the HTML's.
    #[test]
    fn a_preview_is_of_the_html_where_the_plain_text_has_styles_in_it() {
        let both = |text: &str, html: &str| {
            let raw = format!(
                "From: news@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n\
                 --b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n--b--\r\n"
            );
            body_summary(raw.as_bytes()).0.unwrap()
        };
        let styled = "\n\nGarden  96  table { border-collapse: collapse\n!important; } a {\ntext-decoration: none !important; }\n\nNice work!";
        assert_eq!(both(styled, "<title>Garden</title><p>Nice work, John!</p>"), "Nice work, John!");
        assert_eq!(both("@media only screen { .row { display: block", "<p>Nice work, John!</p>"), "Nice work, John!");
        // As it is where the HTML has nothing better, and where braces are only text.
        assert!(both(styled, "<img src=\"https://example.com/a.png\">").starts_with("Garden 96 table {"));
        for text in ["Use {name} here: it's filled in.", "{ \"a\": 1 }", "Lunch at 12:30 {or later}"] {
            assert_eq!(both(text, "<p>The HTML</p>"), text);
        }
    }

    #[test]
    fn search_text_reads_pdfs_and_text_files() {
        let pdf = tiny_pdf("Invoice for the wombat enclosure");
        assert!(attachment_text("x.pdf", "application/pdf", &pdf).unwrap().contains("wombat enclosure"));
        let raw = with_attachments(&[
            ("invoice.pdf", "application/octet-stream", &pdf), // a PDF by its name and content
            ("notes.txt", "text/plain", b"platypus sightings"),
            ("photo.jpg", "image/jpeg", b"\xff\xd8\xff\x00wallaby"),
        ]);
        let (text, files) = search_text(&raw, &[], true).unwrap();
        assert!(text.contains("See attached.") && text.contains("invoice.pdf"), "{text}");
        assert!(!text.contains("wombat"), "the message's own text is apart: {text}");
        assert!(files.contains("invoice.pdf") && files.contains("photo.jpg"), "names: {files}");
        assert!(files.contains("wombat enclosure"), "the PDF's text: {files}");
        assert!(files.contains("platypus"), "a text file's: {files}");
        assert!(!files.contains("wallaby"), "not a picture's bytes");
        // Unless the user turned it on: the names only.
        let (_, names) = search_text(&raw, &[], false).unwrap();
        assert!(names.contains("invoice.pdf") && !names.contains("wombat") && !names.contains("platypus"), "{names}");
        // Downloaded apart (the body stored without them).
        let plain = b"Subject: Hi\r\nContent-Type: text/plain\r\n\r\nHello\r\n";
        let fetched = [("later.pdf".to_string(), "application/pdf".to_string(), tiny_pdf("echidna report"))];
        assert!(search_text(plain, &fetched, true).unwrap().1.contains("echidna report"));
    }

    #[test]
    fn words_match_at_the_start_of_words() {
        let w = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(has_word_prefix("Invoice for the Wombat enclosure", &w(&["wom"])), "a prefix, any case");
        assert!(has_word_prefix("Café menu", &w(&["cafe"])), "no accents");
        assert!(!has_word_prefix("Combat ready", &w(&["bat"])), "not inside a word");
        assert!(has_word_prefix("2026-invoice.pdf", &w(&["xyz", "invoice"])), "any of them");
        assert!(!has_word_prefix("anything", &w(&[""])));
    }

    #[test]
    fn broken_pdfs_are_passed_over() {
        let pdf = tiny_pdf("Hello there");
        for bad in [b"%PDF-1.4 nothing else".to_vec(), pdf[..pdf.len() / 2].to_vec(), b"%PDF-".to_vec(), Vec::new()] {
            assert_eq!(attachment_text("bad.pdf", "application/pdf", &bad), None);
        }
        let raw = with_attachments(&[("bad.pdf", "application/pdf", b"%PDF-1.7 garbage")]);
        assert!(search_text(&raw, &[], true).unwrap().1.contains("bad.pdf"), "the name still counts");
    }

    #[test]
    fn attachment_text_has_its_own_limit() {
        let long = "kookaburra ".repeat(SEARCH_TEXT_MAX / 5);
        let raw = with_attachments(&[("a.txt", "text/plain", long.as_bytes()), ("b.txt", "text/plain", long.as_bytes())]);
        let (_, files) = search_text(&raw, &[], true).unwrap();
        assert!(files.len() <= ATTACHMENT_TEXT_MAX && files.len() > ATTACHMENT_TEXT_MAX / 2);
        let long_body = format!("Subject: Long\r\nContent-Type: text/plain\r\n\r\n{long}{long}\r\n");
        let fetched = [("c.txt".to_string(), "text/plain".to_string(), b"dingo".to_vec())];
        let (text, files) = search_text(long_body.as_bytes(), &fetched, true).unwrap();
        assert!(text.len() <= SEARCH_TEXT_MAX && files.contains("dingo"), "a long body doesn't crowd attachments out");
    }

    #[test]
    fn a_sender_domain_counts_only_when_the_receiving_server_vouched() {
        let msg = |headers: &str| format!("{headers}From: Ann <ann@mail.example.com>\r\nTo: john@example.org\r\nSubject: Hi\r\n\r\nHello\r\n");
        let domain = |raw: &str| {
            let parsed = MessageParser::default().parse(raw.as_bytes()).unwrap();
            sender_vouched(&parsed, "ann@mail.example.com").then(|| crate::icons::icon_domain("ann@mail.example.com")).flatten()
        };
        // DMARC passed for the From domain (Gmail's wording, a comment with a ; in it).
        let gmail = "Authentication-Results: mx.google.com;\r\n       dkim=pass header.i=@other.example header.s=s1;\r\n       spf=pass (google.com: x; y) smtp.mailfrom=bounce@other.example;\r\n       dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=mail.example.com\r\n";
        assert_eq!(domain(&msg(gmail)).as_deref(), Some("example.com"));
        // DKIM by the domain itself (Microsoft's wording, no spaces after ;).
        let outlook = "Authentication-Results: spf=fail smtp.mailfrom=x.example; dkim=pass (signature was verified) header.d=example.com;dmarc=none action=none header.from=mail.example.com;\r\n";
        assert_eq!(domain(&msg(outlook)).as_deref(), Some("example.com"));
        // SPF for an envelope sender at the From domain (Google Workspace's stand-in DKIM
        // signature, with no DMARC record), or only its domain (Microsoft's wording).
        let workspace = "Authentication-Results: mx.google.com;\r\n       dkim=pass header.i=@example-com.20260707.gappssmtp.com header.s=20230601;\r\n       spf=pass (google.com: domain of ann@mail.example.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=ann@mail.example.com\r\n";
        assert_eq!(domain(&msg(workspace)).as_deref(), Some("example.com"));
        assert_eq!(domain(&msg("Authentication-Results: spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=example.com; dkim=none\r\n")).as_deref(), Some("example.com"));
        // Passes only for someone else's domain, a look-alike, or failed: nothing vouches.
        for bad in [
            "Authentication-Results: mx.example.net; dkim=pass header.d=sendgrid.example; dmarc=fail header.from=mail.example.com\r\n",
            "Authentication-Results: mx.example.net; dmarc=pass header.from=xexample.com\r\n",
            "Authentication-Results: mx.example.net; dkim=fail header.d=example.com\r\n",
            "Authentication-Results: mx.example.net (dmarc=pass header.from=example.com); spf=pass\r\n",
            // SPF for another envelope domain, by the HELO name only, softfail, or named only in
            // a comment.
            "Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=bounce@other.example\r\n",
            "Authentication-Results: mx.example.net; spf=pass smtp.helo=mail.example.com\r\n",
            "Authentication-Results: mx.example.net; spf=softfail smtp.mailfrom=ann@mail.example.com\r\n",
            "Authentication-Results: mx.example.net; spf=pass (smtp.mailfrom=ann@mail.example.com) smtp.mailfrom=x@other.example\r\n",
            "",
        ] {
            assert_eq!(domain(&msg(bad)), None, "{bad}");
        }
        // A sender at a shared mail service: their own address can be confirmed (sender rules),
        // though there's no domain to allow everyone at.
        let shared = "From: Ann <ann@gmail.com>\r\nAuthentication-Results: mx.google.com; dkim=pass header.i=@gmail.com; dmarc=pass header.from=gmail.com\r\nSubject: Hi\r\n\r\nHello\r\n";
        let parsed = MessageParser::default().parse(shared.as_bytes()).unwrap();
        assert!(sender_vouched(&parsed, "ann@gmail.com"));
        assert_eq!(crate::icons::icon_domain("ann@gmail.com"), None);
        assert!(!sender_vouched(&parsed, "ann@other.example"), "someone else's domain");
        // Only the topmost counts: one below it may be the sender's own.
        let forged = format!("Authentication-Results: mx.example.net; dmarc=fail header.from=mail.example.com\r\n{}", gmail);
        assert_eq!(domain(&msg(&forged)), None);
    }

    /// A spam filter's mark in the headers, as SpamAssassin and Microsoft write it (#104).
    #[test]
    fn a_spam_filters_mark_is_read() {
        let flagged = |headers: &str| spam_flagged(&MessageParser::default().parse(format!("{headers}From: a@shop.example\r\nSubject: Hi\r\n\r\nHi\r\n").as_bytes()).unwrap());
        assert!(flagged("X-Spam-Flag: YES\r\n"));
        assert!(flagged("X-Spam-Status: Yes, score=7.1 required=5.0\r\n"));
        assert!(flagged("X-MS-Exchange-Organization-SCL: 5\r\n"));
        assert!(flagged("X-Forefront-Antispam-Report: CIP:192.0.2.1;CTRY:;LANG:en;SCL:5;SRV:;IPV:NLI;SFV:SPM;H:mx.example.net;\r\n"));
        assert!(!flagged(""));
        assert!(!flagged("X-Spam-Flag: NO\r\nX-Spam-Status: No, score=0.3 required=5.0\r\n"));
        assert!(!flagged("X-MS-Exchange-Organization-SCL: 1\r\nX-Forefront-Antispam-Report: SCL:1;SFV:NSPM;\r\n"));
        assert!(!flagged("X-MS-Exchange-Organization-SCL: -1\r\n"), "bypassed");
    }

    #[test]
    fn a_senders_check_is_verified_not_verified_or_failed() {
        use crate::model::SenderState::*;
        let check = |headers: &str| {
            let raw = format!("{headers}From: Shop <news@shop.example>\r\nSubject: Hi\r\n\r\nHello\r\n");
            sender_check(&MessageParser::default().parse(raw.as_bytes()).unwrap(), "news@shop.example")
        };
        let state = |h: &str| check(h).map(|c| c.state);
        let c = check("Authentication-Results: mx.example.com; dkim=pass header.d=shop.example; spf=pass smtp.mailfrom=bounce@shop.example; dmarc=pass header.from=shop.example\r\n").unwrap();
        assert_eq!((c.state, c.spf.as_deref(), c.dkim.as_deref(), c.dmarc.as_deref(), c.checked_by.as_deref()), (Verified, Some("pass"), Some("pass"), Some("pass"), Some("mx.example.com")));
        // Failed, the policy as Gmail writes it (a comment) and as Microsoft does (what it did).
        assert_eq!(state("Authentication-Results: mx.google.com;\r\n dkim=fail header.d=shop.example;\r\n spf=fail (google.com: x) smtp.mailfrom=a@shop.example;\r\n dmarc=fail (p=REJECT sp=REJECT dis=REJECT) header.from=shop.example\r\n"), Some(Failed));
        assert_eq!(state("Authentication-Results: spf=fail (sender IP is 192.0.2.1) smtp.mailfrom=shop.example; dkim=none (message not signed) header.d=none;dmarc=fail action=oreject header.from=shop.example;compauth=fail reason=000\r\n"), Some(Failed));
        assert_eq!(state("Authentication-Results: mx.example.com; dmarc=fail policy.dmarc=quarantine header.from=shop.example\r\n"), Some(Failed));
        let ms = check("Authentication-Results: spf=fail smtp.mailfrom=shop.example; dmarc=fail action=quarantine header.from=shop.example\r\n").unwrap();
        assert_eq!(ms.checked_by, None, "Microsoft names no server");
        // Not failed: a policy of none, no policy, a forwarder's seal, someone else's domain.
        assert_eq!(state("Authentication-Results: mx.google.com; dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=shop.example\r\n"), Some(NotVerified));
        assert_eq!(state("Authentication-Results: mx.example.com; dmarc=fail header.from=shop.example\r\n"), Some(NotVerified));
        assert_eq!(state("Authentication-Results: mx.google.com; arc=pass (i=1 spf=pass); dmarc=fail (p=REJECT) header.from=shop.example\r\n"), Some(NotVerified));
        assert_eq!(state("Authentication-Results: mx.google.com; dmarc=fail (p=REJECT) header.from=other.example\r\n"), Some(NotVerified));
        assert_eq!(state("Authentication-Results: mx.example.com; spf=none smtp.mailfrom=shop.example; dkim=none\r\n"), Some(NotVerified));
        // A forwarder's seal never makes it verified.
        assert_eq!(state("Authentication-Results: mx.example.com; arc=pass; dmarc=none header.from=shop.example\r\n"), Some(NotVerified));
        // No results at all: nothing to say.
        assert_eq!(state(""), None);
    }

    #[test]
    fn the_server_that_checked_is_named_by_the_topmost_results() {
        let server = |headers: &str| auth_server(&MessageParser::default().parse(format!("{headers}From: ann@example.com\r\nSubject: Hi\r\n\r\nHello\r\n").as_bytes()).unwrap());
        assert_eq!(server("Authentication-Results: mx.mail.example.net; dmarc=pass header.from=example.com\r\n").as_deref(), Some("example.net"));
        assert_eq!(server("Authentication-Results: (a comment) mx.example.org 1; dkim=none\r\n").as_deref(), Some("example.org"));
        // Microsoft names none; none at all.
        assert_eq!(server("Authentication-Results: spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com\r\n"), None);
        assert_eq!(server(""), None);
        // The topmost only.
        assert_eq!(server("Authentication-Results: mx.example.org; spf=none\r\nAuthentication-Results: mx.example.net; spf=none\r\n").as_deref(), Some("example.org"));
    }

    #[test]
    fn html_references_in_subjects() {
        assert_eq!(clean_subject("Review (Wacky&#x27;s Bar)"), "Review (Wacky's Bar)");
        assert_eq!(clean_subject("Q&amp;A &#8212; &quot;fast&quot;"), "Q&A — \"fast\"");
        // left alone: not a reference, an unknown name, a control character
        assert_eq!(clean_subject("AT&T; R&D & more &copy; &#0;"), "AT&T; R&D & more &copy; &#0;");
        assert_eq!(clean_subject("plain"), "plain");
    }

    #[test]
    fn signatures_keep_formatting_only() {
        let out = sanitize_signature(r#"<p><b>John</b> <a href="https://example.com" onclick="x()">example.com</a></p><style>body{display:none}</style><script>1</script>"#);
        assert!(out.contains("<b>John</b>") && out.contains(r#"href="https://example.com""#));
        assert!(!out.contains("onclick") && !out.contains("<style") && !out.contains("script"));
        // A pasted picture stays; data: anywhere else (or not an image) goes.
        let img = sanitize_signature(r#"<p><img src="data:image/png;base64,iVBORw0KGgo=" width="120" height="40"><a href="data:text/html;base64,PHNjcmlwdD4=">x</a><img src="data:image/svg+xml;base64,PHN2Zz4="></p>"#);
        assert!(img.contains(r#"src="data:image/png;base64,iVBORw0KGgo=""#) && img.contains(r#"width="120""#), "{img}");
        assert!(!img.contains("data:text/html") && !img.contains("svg+xml"), "{img}");
        // Pasted HTML: colours, fonts, tables kept; scripted CSS not.
        let pasted = sanitize_signature(
            r#"<table cellpadding="0" style="border-collapse:collapse"><tr><td valign="top" style="color:#c00;font-family:Georgia"><font color="navy" face="Arial">John</font></td><td style="background:url(javascript:alert(1))">x</td></tr></table>"#,
        );
        assert!(pasted.contains(r#"style="color:#c00;font-family:Georgia""#) && pasted.contains(r#"<font color="navy" face="Arial">"#), "{pasted}");
        assert!(pasted.contains(r#"cellpadding="0""#) && pasted.contains(r#"valign="top""#), "{pasted}");
        assert!(!pasted.contains("javascript"), "{pasted}");
    }

    #[test]
    fn strips_active_content_keeps_layout() {
        let out = sanitize_html(
            r#"<style>.a{color:red}</style><table width="100%"><tr><td style="padding:4px" onclick="x()">hi</td></tr></table><script>alert(1)</script><img src="http://t.co/p.gif">"#,
            &HashMap::new(),
        );
        assert!(out.contains("<style>"));
        assert!(out.contains(r#"width="100%""#));
        assert!(out.contains("padding:4px"));
        assert!(!out.contains("onclick"));
        assert!(!out.contains("alert"));
        assert!(has_remote(&out));
    }

    /// Printing a conversation goes by this: a message it misses would load its pictures along
    /// with those of one that's allowed.
    #[test]
    fn remote_content_is_seen_however_its_written() {
        let remote = |html: &str| has_remote(&sanitize_html(html, &HashMap::new()));
        for html in [
            r#"<img src="https://example.com/p.gif">"#,
            r#"<img src=" https://example.com/p.gif">"#,
            "<img src='ht\ntps://example.com/p.gif'>",
            r#"<img src="HTTPS:\\example.com\p.gif">"#,
            r#"<img srcset="data:image/gif;base64,AA 1x, https://example.com/p.gif 2x">"#,
            r#"<table background=" http://example.com/p.gif"><tr><td>x</td></tr></table>"#,
            r#"<div style='background:url("https://example.com/p.gif")'>x</div>"#,
            r#"<div style="background:url( 'https://example.com/p.gif' )">x</div>"#,
            r#"<div style="background:url(\68 ttps://example.com/p.gif)">x</div>"#,
            r#"<div style="background:u\72l(https\3a //example.com/p.gif)">x</div>"#,
            r#"<style>@import "https://example.com/a.css";</style><p>x</p>"#,
            r#"<style>p{background:image-set("//example.com/p.gif" 1x)}</style><p>x</p>"#,
            // Text that looks like an attribute doesn't hide the real one after it.
            r#"<p> src="</p><img src="https://example.com/p.gif">"#,
        ] {
            assert!(remote(html), "{html}\n{}", sanitize_html(html, &HashMap::new()));
        }
        for html in [
            r#"<a href="https://example.com/">https://example.com/</a>"#,
            r#"<img src="data:image/gif;base64,AA"><img src="cid:logo"><img src="logo.png">"#,
            r#"<style>.a{color:red}</style><p style="background:url(data:image/gif;base64,AA);font:14px Arial">x</p>"#,
        ] {
            assert!(!remote(html), "{html}");
        }
    }

    /// The message frame allows scripts (WebKit needs it for the app's key listener), so the
    /// sanitiser and the frame's CSP are what keep an email from running code.
    #[test]
    fn no_way_to_run_code_survives() {
        let out = sanitize_html(
            r#"<a href="javascript:alert(1)">a</a><a href=" JaVaScRiPt:alert(2)">b</a><svg onload="alert(3)"></svg><meta http-equiv="refresh" content="0;url=javascript:alert(4)"><iframe src="https://x"></iframe><img src=x onerror="alert(5)"><body onload="alert(6)"><base href="https://evil/"><object data="x"></object>"#,
            &HashMap::new(),
        );
        let lower = out.to_ascii_lowercase();
        for bad in ["javascript", "onload", "onerror", "<svg", "<meta", "<iframe", "<base", "<object", "alert"] {
            assert!(!lower.contains(bad), "{bad} survived: {out}");
        }
    }

    /// A newsletter's `<head><title>` isn't shown above it (only its `<style>` is kept).
    #[test]
    fn no_data_links_or_targets() {
        let out = sanitize_html(
            r#"<a href="data:text/html,<script>alert(1)</script>" target="_top">a</a><a href=" DATA:text/html;base64,PHNjcmlwdD4=">b</a><a href="https://x.example/" target="_self">c</a><img src="data:image/png;base64,iVBORw0KGgo="><table><tr><td background="data:image/png;base64,AA">d</td></tr></table>"#,
            &HashMap::new(),
        );
        assert!(!out.contains("text/html") && !out.contains("DATA:"), "{out}");
        assert!(!out.contains("target"), "{out}");
        assert!(out.contains(r#"href="https://x.example/""#), "{out}");
        assert!(out.contains(r#"<img src="data:image/png"#) && out.contains(r#"background="data:image/png"#), "pictures keep data: {out}");
    }

    #[test]
    fn title_is_not_shown() {
        let html = "<!DOCTYPE html><html lang=\"en\"><head><title>Newsletter</title><meta charset=\"utf-8\"><style>p{color:red}</style></head><body><p>Hi John,</p></body></html>";
        let out = sanitize_html(html, &HashMap::new());
        assert!(!out.contains("bp Australia"), "{out}");
        assert!(out.contains("Hi John,") && out.contains("p{color:red}"), "{out}");
        let sig = sanitize_signature("<html><head><title>Signature</title></head><body><b>John</b></body></html>");
        assert!(!sig.contains("Signature") && sig.contains("<b>John</b>"), "{sig}");
    }

    /// FLOWED_IDS=1,2,3 BODIES_DB=/path/bodies.db cargo test -p mail-core real_flowed -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_flowed() {
        let db = rusqlite::Connection::open_with_flags(
            std::env::var("BODIES_DB").unwrap(),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        for id in std::env::var("FLOWED_IDS").unwrap().split(',') {
            let raw: Vec<u8> = db.query_row("SELECT raw FROM bodies WHERE message_id=?1", [id], |r| r.get(0)).unwrap();
            let msg = MessageParser::default().parse(&raw).unwrap();
            let before = msg.body_text(0).unwrap().into_owned();
            let after = render(0, &raw, 0).unwrap().text.unwrap();
            let longest = |s: &str| s.lines().map(|l| l.chars().count()).max().unwrap_or(0);
            println!(
                "message {id}: flowed={:?} lines {} -> {}, longest line {} -> {} chars, words equal: {}",
                flowed_params(&msg),
                before.lines().count(),
                after.lines().count(),
                longest(&before),
                longest(&after),
                before.split_whitespace().filter(|w| !w.starts_with('>')).collect::<Vec<_>>()
                    == after.split_whitespace().filter(|w| !w.starts_with('>')).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn attachment_helpers() {
        assert_eq!(decode_transfer(b"aGVs\r\nbG8=", Some("base64")), b"hello");
        assert_eq!(decode_transfer(b"caf=C3=A9 =\r\nok", Some("quoted-printable")), "café ok".as_bytes());
        assert_eq!(decode_transfer(b"raw", Some("7bit")), b"raw");
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name(".bashrc"), "bashrc");
        assert_eq!(safe_file_name("a\u{0}b?.pdf"), "a_b_.pdf");
        assert_eq!(safe_file_name(""), "attachment");
        assert!(is_openable("Report.PDF") && !is_openable("setup.exe") && !is_openable("run.command"));
        for risky in ["a.msc", "b.url", "c.iso", "d.html", "e.svg", "f.docm", "g.xlsm", "h.chm", "i.scf", "j.application", "noext", "k.dmg", "l.deb"] {
            assert!(!is_openable(risky), "{risky}");
        }
        for fine in ["photo.JPG", "notes.docx", "data.csv", "clip.mov", "invite.ics"] {
            assert!(is_openable(fine), "{fine}");
        }

        let raw = b"From: a@b.c\r\nSubject: t\r\nContent-Type: multipart/mixed; boundary=X\r\n\r\n--X\r\nContent-Type: text/plain\r\n\r\nhi\r\n--X\r\nContent-Type: application/pdf; name=\"r.pdf\"\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n--X--\r\n";
        assert_eq!(stored_attachment_count(raw), 1);
        let (name, mime, bytes) = stored_attachment(raw, 0).unwrap();
        assert_eq!((name.as_str(), mime.as_str(), bytes.as_slice()), ("r.pdf", "application/pdf", &b"%PDF-"[..]));
        let d = render(1, raw, 0).unwrap();
        assert_eq!(d.attachments.len(), 1);
        assert!(d.attachments[0].downloaded && d.attachments[0].openable && d.attachments[0].index == 0);
    }

    /// A message with one part after its text: a PNG labeled application/octet-stream.
    fn mislabeled_picture(text: &str, headers: &str) -> Vec<u8> {
        format!(
            "From: a@b.c\r\nSubject: t\r\nContent-Type: multipart/related; boundary=X\r\n\r\n--X\r\n{text}\r\n--X\r\n\
             Content-Type: application/octet-stream; name=\"logo.png\"\r\nContent-Transfer-Encoding: base64\r\n{headers}\r\n\r\niVBORw0KGgo=\r\n--X--\r\n"
        )
        .into_bytes()
    }

    #[test]
    fn a_picture_labeled_as_any_file_shows_where_the_html_has_it() {
        let html = "Content-Type: text/html\r\n\r\n<p>Hi</p><img src=\"cid:logo@x\">";
        let inline = "Content-Disposition: inline; filename=\"logo.png\"\r\nContent-ID: <logo@x>";
        let raw = mislabeled_picture(html, inline);
        let d = render(1, &raw, 0).unwrap();
        let shown = d.html.unwrap();
        assert!(shown.contains("src=\"data:image/png;base64,iVBORw0KGgo=\""), "typed by its content: {shown}");
        assert!(d.attachments.is_empty() && !body_summary(&raw).1 && stored_attachment_count(&raw) == 0, "not an attachment as well");

        // Not shown there, or no picture: an attachment, as before, so nothing goes missing.
        let elsewhere = "Content-Disposition: inline; filename=\"logo.png\"\r\nContent-ID: <other@x>";
        let text = "Content-Type: text/plain\r\n\r\nHi [cid:logo@x] <cid:logo@x>";
        let zip = String::from_utf8(raw.clone()).unwrap().replace("iVBORw0KGgo=", "UEsDBAoAAAA=").into_bytes();
        for (why, raw) in [("not in the HTML", mislabeled_picture(html, elsewhere)), ("only text", mislabeled_picture(text, inline)), ("a zip", zip)] {
            let d = render(1, &raw, 0).unwrap();
            assert_eq!(d.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["logo.png"], "{why}");
            assert!(body_summary(&raw).1 && stored_attachment(&raw, 0).is_some(), "{why}");
        }
    }

    #[test]
    fn flowed_text() {
        let src = "This is a long \r\nparagraph.\r\n\r\n> quoted \r\n> text\r\n>> deeper\r\n -- \r\n-- \r\nsig";
        assert_eq!(
            decode_flowed(src, false),
            "This is a long paragraph.\n\n> quoted text\n>> deeper\n-- \n-- \nsig"
        );
        assert_eq!(decode_flowed("ab \r\ncd", true), "abcd");
    }

    #[test]
    fn message_ids_from_damaged_headers() {
        let none = HashSet::new();
        assert_eq!(parse_msg_ids("<a@x> <b@y>", &none), vec!["a@x", "b@y"]);
        // Prose after the id must not become ids.
        assert_eq!(parse_msg_ids("<a@x> (Your message of Mon, 3 Mar 1998)", &none), vec!["a@x"]);
        // Folding/quotes inside brackets.
        assert_eq!(parse_msg_ids("<\"a b\"@x>", &none), vec!["ab@x"]);
        // Encoded-word ids.
        assert_eq!(parse_msg_ids("=?utf-8?q?=3CPR=5Fk=40apache=2Eorg=3E?=", &none), vec!["PR_k@apache.org"]);
        // An address used as an id is ignored.
        let me: HashSet<String> = ["bob@example.com".to_string()].into();
        assert_eq!(parse_msg_ids("<Bob@Example.com> <c@z>", &me), vec!["c@z"]);
        // Bare ids without brackets.
        assert_eq!(parse_msg_ids("a@x, b@y", &none), vec!["a@x", "b@y"]);
        assert!(parse_msg_ids("org", &none).is_empty());
    }

    #[test]
    fn parses_header_block() {
        let raw = b"From: \"Ada L\" <ada@example.com>\r\nTo: bob@example.com\r\nSubject: =?utf-8?q?Caf=C3=A9?=\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n";
        let h = parse_header_block(raw);
        assert_eq!(h.from_name, "Ada L");
        assert_eq!(h.from_addr, "ada@example.com");
        assert_eq!(h.subject, "Café");
        assert!(h.likely_attachments);
    }
}
