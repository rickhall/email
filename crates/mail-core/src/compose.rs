//! Writing mail: building the RFC 5322 message, and the rules for replies and forwards
//! (subjects, recipients, threading headers). Sending is in `smtp`; queuing in `store`.

use anyhow::Result;
use mail_builder::MessageBuilder;
use mail_builder::headers::address::Address;

use crate::model::Addr;

/// A file to send with the message.
#[derive(Debug, Clone)]
pub struct OutAttachment {
    pub name: String,
    pub content_type: String,
    pub data: Vec<u8>,
}

/// Everything needed to build one outgoing message.
#[derive(Debug, Clone, Default)]
pub struct Outgoing {
    pub from: Option<Addr>,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    /// Envelope only: never written into the message.
    pub bcc: Vec<Addr>,
    pub subject: String,
    /// The body as HTML (the editor's output, plus any quoted original).
    pub html: String,
    pub attachments: Vec<OutAttachment>,
    /// Message-IDs without angle brackets.
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    /// A reaction to the message it replies to (#131): this emoji, in Gmail's format, the body
    /// being what other mail programs show instead.
    pub reaction: Option<String>,
    /// An edit (#149) of the message with this Message-ID (no angle brackets): its `Chat-Edit`.
    pub edit_of: Option<String>,
    /// An answer to an invitation: the reply for the organizer's calendar (`Invite::reply`).
    pub calendar_reply: Option<String>,
}

impl Outgoing {
    /// Envelope recipients: To, Cc and Bcc, each address once.
    pub fn recipients(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for a in self.to.iter().chain(&self.cc).chain(&self.bcc) {
            let addr = a.addr.trim().to_string();
            if !addr.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(&addr)) {
                out.push(addr);
            }
        }
        out
    }
}

fn address(list: &[Addr]) -> Address<'_> {
    Address::new_list(
        list.iter()
            .map(|a| match &a.name {
                Some(n) if !n.trim().is_empty() => Address::new_address(Some(n.trim()), a.addr.trim()),
                _ => Address::new_address(None::<&str>, a.addr.trim()),
            })
            .collect(),
    )
}

/// MIME type for an attachment by file extension (application/octet-stream otherwise).
pub fn content_type_for(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "svg" => "image/svg+xml",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "ics" => "text/calendar",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "json" => "application/json",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

/// Marks a draft saved on the server as this version of ours, by its Message-ID: a version another
/// app saves may keep the Message-ID, but not this, and isn't ours to delete (`put_draft`).
pub const DRAFT_HEADER: &str = "X-Draft-Version";

/// `raw` marked with `DRAFT_HEADER`.
pub fn marked_draft(message_id: &str, raw: &[u8]) -> Vec<u8> {
    [format!("{DRAFT_HEADER}: {message_id}\r\n").as_bytes(), raw].concat()
}

/// A new Message-ID (without brackets) on the sender's domain.
pub fn new_message_id(from_addr: &str) -> String {
    let domain = from_addr.rsplit_once('@').map(|(_, d)| d.trim()).filter(|d| !d.is_empty()).unwrap_or("localhost");
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let mut rnd = [0u8; 8];
    getrandom(&mut rnd);
    let tail: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    format!("{nanos:x}.{tail}@{domain}")
}

/// A random name for a claim (`tags::claim_keyword`): 16 hex digits.
pub fn random_id() -> String {
    let mut rnd = [0u8; 8];
    getrandom(&mut rnd);
    rnd.iter().map(|b| format!("{b:02x}")).collect()
}

/// Random bytes without another dependency: the OS's source via std's hasher seeds.
fn getrandom(buf: &mut [u8]) {
    use std::hash::{BuildHasher, Hasher};
    for chunk in buf.chunks_mut(8) {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(chunk.as_ptr() as u64);
        let v = h.finish().to_le_bytes();
        chunk.copy_from_slice(&v[..chunk.len()]);
    }
}

/// An image carried in the HTML itself (`<img src="data:image/png;base64,…">`, as a picture
/// pasted into a signature): sent as a part of its own that the HTML refers to by `cid:`, since
/// Gmail, Outlook and others don't show `data:` images.
#[derive(Debug, Clone, PartialEq)]
pub struct InlineImage {
    pub content_type: String,
    pub cid: String,
    pub data: Vec<u8>,
}

/// The plain-text version of a message's HTML: as the parser makes it, except paragraphs, code
/// and lines. Paragraphs are a blank line apart (the parser ends each with a line break alone,
/// which runs them together), and never more than one; a code block keeps its lines and
/// indentation (blank ones too), fenced with ``` (as in Markdown, and as the composer takes
/// it), inline code is in backticks, and a horizontal line is `---`. The composer's own tables
/// (`data-grid`) are columns that line up (`table_text`).
pub fn plain_text(html: &str) -> String {
    const OPEN: &str = "<table data-grid";
    let mut tables: Vec<String> = Vec::new();
    let mut rest = html;
    let mut without = String::new();
    while let Some(start) = rest.find(OPEN) {
        let Some(end) = rest[start..].find("</table>").map(|i| start + i) else { break };
        without.push_str(&rest[..start]);
        without.push_str(&format!("<p>\u{1}TABLE{}\u{1}</p>", tables.len()));
        tables.push(table_text(&rest[start..end]));
        rest = &rest[end + "</table>".len()..];
    }
    let html = &(without + rest);
    let lower = html.to_ascii_lowercase();
    let mut blocks: Vec<String> = Vec::new();
    let mut out = String::with_capacity(html.len());
    let mut at = 0;
    while let Some(start) = lower[at..].find("<pre").map(|i| at + i) {
        // `<pre>` or `<pre ...>`, not `<prefix…>`
        if !matches!(lower.as_bytes().get(start + 4), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
            out.push_str(&inline_code_marks(&html[at..start + 4], &lower[at..start + 4]));
            at = start + 4;
            continue;
        }
        let Some(open_end) = lower[start..].find('>').map(|i| start + i + 1) else { break };
        let Some(close) = lower[open_end..].find("</pre>").map(|i| open_end + i) else { break };
        out.push_str(&inline_code_marks(&html[at..start], &lower[at..start]));
        out.push_str(&format!("<p>\u{1}CODEBLOCK{}\u{1}</p>", blocks.len()));
        blocks.push(code_text(&html[open_end..close]));
        at = close + "</pre>".len();
    }
    out.push_str(&inline_code_marks(&html[at..], &lower[at..]));
    let out = lines_started(&quotes_marked(&rules_as_dashes(&paragraphs_apart(&out))));
    let text = crate::mime::html_to_text(&out).replace(LINE_START, "").replace(LINE_START.trim_end(), "");
    let mut text = one_blank_line(&text);
    for (i, code) in blocks.iter().enumerate() {
        text = text.replace(&format!("\u{1}CODEBLOCK{i}\u{1}"), &format!("```\n{}\n```", code.trim_end_matches('\n')));
    }
    for (i, table) in tables.iter().enumerate() {
        text = text.replace(&format!("\u{1}TABLE{i}\u{1}"), table);
    }
    quotes_as_marks(&text)
}

/// A table in the composer's HTML as text: a line per row, its columns lined up, and a line of
/// dashes under a row of headings. Too wide for that (a mail program would wrap its lines), the
/// cells are apart by " | " instead. A cell's lines go on one.
fn table_text(html: &str) -> String {
    const WIDEST: usize = 78;
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut heading = false;
    for (r, row) in html.split("<tr").skip(1).enumerate() {
        let mut cells = Vec::new();
        let mut at = 0;
        let mut all_headings = true;
        while let Some(i) = row[at..].find("<t").map(|i| at + i) {
            let th = row[i..].starts_with("<th");
            if !th && !row[i..].starts_with("<td") {
                at = i + 2;
                continue;
            }
            let Some(open) = row[i..].find('>').map(|e| i + e + 1) else { break };
            let Some(close) = row[open..].find(if th { "</th>" } else { "</td>" }).map(|e| open + e) else { break };
            all_headings &= th;
            cells.push(plain_text(&row[open..close]).split_whitespace().collect::<Vec<_>>().join(" "));
            // One over several columns: the others empty, so those after it stay in theirs.
            let span = row[i..open].split("colspan=\"").nth(1).and_then(|s| s.split('"').next()?.parse().ok()).unwrap_or(1usize);
            cells.extend((1..span.min(100)).map(|_| String::new()));
            at = close;
        }
        heading |= r == 0 && all_headings && !cells.is_empty();
        rows.push(cells);
    }
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let width: Vec<usize> = (0..columns).map(|c| rows.iter().filter_map(|r| r.get(c)).map(|t| t.chars().count()).max().unwrap_or(0)).collect();
    if width.iter().sum::<usize>() + 2 * columns.saturating_sub(1) > WIDEST {
        return rows.iter().map(|r| r.join(" | ")).collect::<Vec<_>>().join("\n");
    }
    let line = |cells: &[String]| {
        let padded: Vec<String> = cells.iter().zip(&width).map(|(t, w)| format!("{t:<w$}")).collect();
        padded.join("  ").trim_end().to_string()
    };
    let mut out: Vec<String> = rows.iter().map(|r| line(r)).collect();
    if heading {
        out.insert(1, line(&width.iter().map(|w| "-".repeat(*w)).collect::<Vec<_>>()));
    }
    out.join("\n")
}

/// A line break after each paragraph's end, which the parser makes a line break too: a blank
/// line between paragraphs.
fn paragraphs_apart(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + html.len() / 16);
    let mut at = 0;
    while let Some(i) = lower[at..].find("</p>").map(|i| at + i) {
        out.push_str(&html[at..i + 4]);
        out.push_str("<br>");
        at = i + 4;
    }
    out.push_str(&html[at..]);
    out
}

/// A word of our own, and a space, at the start of each line (the start, and after each line
/// break and paragraph end), taken out of the text again. The parser drops the space after a
/// line's first word when that word ends at a tag (`<b>Bold</b> and` became "Boldand", and a
/// line starting with a link the same); a word ending at a space first keeps it right.
const LINE_START: &str = "\u{3} ";

fn lines_started(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + html.len() / 16);
    out.push_str(LINE_START);
    let mut at = 0;
    while let Some(i) = lower[at..].find('<').map(|i| at + i) {
        let rest = &lower.as_bytes()[i + 1..];
        // `<br>`, `<br/>`, `</p>`, not `<b>` or `<pre>`
        let ends_line = (rest.starts_with(b"br") || rest.starts_with(b"/p"))
            && matches!(rest.get(2), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/'));
        let Some(end) = lower[i..].find('>').map(|e| i + e + 1) else { break };
        out.push_str(&html[at..end]);
        if ends_line {
            out.push_str(LINE_START);
        }
        at = end;
    }
    out.push_str(&html[at..]);
    out
}

/// At most one blank line in a row, none at either end.
fn one_blank_line(text: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for line in text.split('\n').map(|l| if l.trim().is_empty() { "" } else { l }) {
        if line.is_empty() && out.last().is_none_or(|l| l.is_empty()) {
            continue;
        }
        out.push(line);
    }
    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }
    out.join("\n")
}

const QUOTE_OPEN: &str = "\u{2}QUOTE\u{2}";
const QUOTE_CLOSE: &str = "\u{2}/QUOTE\u{2}";

/// Each `<blockquote>`'s start and end as a line of its own, for `quotes_as_marks`.
fn quotes_marked(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut at = 0;
    while let Some(i) = lower[at..].find("<blockquote").map(|i| at + i) {
        let close = lower[at..].find("</blockquote").map(|c| at + c);
        // Whichever comes first: an end, or a start.
        if let Some(c) = close.filter(|&c| c < i) {
            let Some(end) = lower[c..].find('>').map(|e| c + e + 1) else { break };
            out.push_str(&html[at..c]);
            out.push_str(&format!("<p>{QUOTE_CLOSE}</p>"));
            at = end;
            continue;
        }
        let Some(end) = lower[i..].find('>').map(|e| i + e + 1) else { break };
        out.push_str(&html[at..i]);
        if matches!(lower.as_bytes().get(i + 11), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
            out.push_str(&format!("<p>{QUOTE_OPEN}</p>"));
        } else {
            out.push_str(&html[i..end]);
        }
        at = end;
    }
    // The ends after the last start.
    while let Some(c) = lower[at..].find("</blockquote").map(|c| at + c) {
        let Some(end) = lower[c..].find('>').map(|e| c + e + 1) else { break };
        out.push_str(&html[at..c]);
        out.push_str(&format!("<p>{QUOTE_CLOSE}</p>"));
        at = end;
    }
    out.push_str(&html[at..]);
    out
}

/// The plain text with its quotes' lines marked "> " (one a level), the classic way.
fn quotes_as_marks(text: &str) -> String {
    let mut out = Vec::new();
    let mut depth = 0usize;
    for line in text.split('\n') {
        if line.contains(QUOTE_OPEN) || line.contains(QUOTE_CLOSE) {
            depth += line.matches(QUOTE_OPEN).count();
            depth = depth.saturating_sub(line.matches(QUOTE_CLOSE).count());
            let rest = line.replace(QUOTE_OPEN, "").replace(QUOTE_CLOSE, "");
            if rest.trim().is_empty() {
                continue;
            }
            out.push(format!("{}{}", "> ".repeat(depth), rest.trim()));
            continue;
        }
        if depth == 0 {
            out.push(line.to_string());
        } else if line.trim().is_empty() {
            out.push(">".repeat(depth));
        } else {
            out.push(format!("{}{line}", "> ".repeat(depth)));
        }
    }
    // No blank quoted lines at a quote's start or end.
    let mut cleaned: Vec<String> = Vec::with_capacity(out.len());
    for (i, l) in out.iter().enumerate() {
        let only_marks = !l.is_empty() && l.chars().all(|c| c == '>');
        if only_marks {
            let prev_quoted = cleaned.last().is_some_and(|p: &String| p.starts_with('>') && !p.chars().all(|c| c == '>'));
            let next_quoted = out[i + 1..].iter().find(|n| !n.chars().all(|c| c == '>') || n.is_empty()).is_some_and(|n| n.starts_with('>'));
            if !(prev_quoted && next_quoted) {
                continue;
            }
            // Between a nested quote and its outer one: the outer one's depth.
            let level = |l: &str| l.chars().take_while(|&c| c == '>' || c == ' ').filter(|&c| c == '>').count();
            let prev = cleaned.last().map_or(0, |p| level(p));
            let next = out[i + 1..].iter().find(|n| !n.chars().all(|c| c == '>')).map_or(0, |n| level(n));
            cleaned.push(">".repeat(prev.min(next).max(1)));
            continue;
        }
        cleaned.push(l.clone());
    }
    cleaned.join("\n")
}

/// `<hr>` as a paragraph of `---`, for the plain-text version.
fn rules_as_dashes(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut at = 0;
    while let Some(i) = lower[at..].find("<hr").map(|i| at + i) {
        let Some(end) = lower[i..].find('>').map(|e| i + e + 1) else { break };
        out.push_str(&html[at..i]);
        if matches!(lower.as_bytes().get(i + 3), Some(b'>' | b' ' | b'/' | b'\t' | b'\n' | b'\r')) {
            out.push_str("<p>---</p>");
        } else {
            out.push_str(&html[i..end]);
        }
        at = end;
    }
    out.push_str(&html[at..]);
    out
}

/// Backticks around inline code (`<code>`), for the plain-text version.
fn inline_code_marks(html: &str, lower: &str) -> String {
    let mut out = String::with_capacity(html.len() + 8);
    let mut at = 0;
    while let Some(i) = lower[at..].find("<code").map(|i| at + i) {
        let tag_end = match lower[i..].find('>') {
            Some(e) => i + e + 1,
            None => break,
        };
        if !matches!(lower.as_bytes().get(i + 5), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
            out.push_str(&html[at..tag_end]);
            at = tag_end;
            continue;
        }
        out.push_str(&html[at..i]);
        out.push('`');
        at = tag_end;
        if let Some(c) = lower[at..].find("</code>").map(|c| at + c) {
            out.push_str(&html[at..c]);
            out.push('`');
            at = c + "</code>".len();
        }
    }
    out.push_str(&html[at..]);
    out
}

/// A code block's text as written: tags dropped (`<br>` a line break), entities decoded,
/// spaces and line breaks kept.
fn code_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        out.push_str(&decode_entities(&rest[..lt]));
        let Some(gt) = rest[lt..].find('>') else {
            rest = "";
            break;
        };
        if rest[lt..lt + gt].to_ascii_lowercase().starts_with("<br") {
            out.push('\n');
        }
        rest = &rest[lt + gt + 1..];
    }
    out.push_str(&decode_entities(rest));
    out
}

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let end = after.find(';').filter(|&e| e <= 10);
        let decoded = end.and_then(|e| {
            let name = &after[..e];
            let c = match name {
                "lt" => '<',
                "gt" => '>',
                "amp" => '&',
                "quot" => '"',
                "apos" => '\'',
                "nbsp" => ' ',
                _ if name.starts_with("#x") || name.starts_with("#X") => char::from_u32(u32::from_str_radix(&name[2..], 16).ok()?)?,
                _ if name.starts_with('#') => char::from_u32(name[1..].parse().ok()?)?,
                _ => return None,
            };
            Some((c, e))
        });
        match decoded {
            Some((c, e)) => {
                out.push(c);
                rest = &after[e + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// The HTML with its `data:` images taken out into [`InlineImage`]s (one per distinct image),
/// the `src`s pointing at their `cid:`. `tag` makes the Content-IDs unique (a Message-ID).
pub fn inline_images(html: &str, tag: &str) -> (String, Vec<InlineImage>) {
    use base64::Engine;
    let mut out = String::with_capacity(html.len());
    let mut images: Vec<InlineImage> = Vec::new();
    let mut rest = html;
    while let Some(at) = rest.find("data:image/") {
        // Only an attribute value: src="data:…" or src='data:…'.
        let quote = rest[..at].chars().next_back();
        let is_src = matches!(quote, Some('"') | Some('\'')) && rest[..at - 1].trim_end().to_ascii_lowercase().ends_with("src=");
        let Some(q) = quote.filter(|_| is_src) else {
            out.push_str(&rest[..at + 11]);
            rest = &rest[at + 11..];
            continue;
        };
        let value_end = rest[at..].find(q).map(|e| at + e).unwrap_or(rest.len());
        let value = &rest[at..value_end];
        let decoded = value.split_once(";base64,").and_then(|(head, b64)| {
            let ct = head.strip_prefix("data:")?.to_ascii_lowercase();
            let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
            let data = base64::engine::general_purpose::STANDARD.decode(clean).ok()?;
            Some((ct, data))
        });
        out.push_str(&rest[..at]);
        match decoded {
            Some((content_type, data)) => {
                let cid = match images.iter().find(|i| i.data == data) {
                    Some(i) => i.cid.clone(),
                    None => {
                        let cid = format!("img{}.{tag}", images.len() + 1);
                        images.push(InlineImage { content_type, cid: cid.clone(), data });
                        cid
                    }
                };
                out.push_str("cid:");
                out.push_str(&cid);
            }
            None => out.push_str(value),
        }
        rest = &rest[value_end..];
    }
    out.push_str(rest);
    (out, images)
}

/// A message built before (`raw`), dated `date` instead; as it is if it has no date.
pub fn redated(raw: &[u8], date: i64) -> Vec<u8> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").map_or(raw.len(), |p| p + 2);
    let mut at = 0;
    while at < end {
        let next = raw[at..end].iter().position(|&b| b == b'\n').map_or(end, |p| at + p + 1);
        if raw[at..next].len() > 5 && raw[at..at + 5].eq_ignore_ascii_case(b"date:") {
            let line = format!("Date: {}\r\n", mail_builder::headers::date::Date::new(date).to_rfc822());
            return [&raw[..at], line.as_bytes(), &raw[next..]].concat();
        }
        at = next;
    }
    raw.to_vec()
}

/// The header lines (a folded one whole) named `name` in `raw`, as byte ranges.
fn header_ranges(raw: &[u8], name: &str) -> Vec<std::ops::Range<usize>> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").map_or(raw.len(), |p| p + 2);
    let mut found: Vec<std::ops::Range<usize>> = Vec::new();
    let (mut at, mut ours) = (0, false);
    while at < end {
        let next = raw[at..end].iter().position(|&b| b == b'\n').map_or(end, |p| at + p + 1);
        let line = &raw[at..next];
        if matches!(line.first(), Some(b' ' | b'\t')) {
            if let Some(last) = found.last_mut().filter(|_| ours) {
                last.end = next;
            }
        } else {
            ours = line.iter().position(|&b| b == b':').is_some_and(|p| line[..p].trim_ascii().eq_ignore_ascii_case(name.as_bytes()));
            if ours {
                found.push(at..next);
            }
        }
        at = next;
    }
    found
}

/// `raw` without its header lines named `name`.
fn without_header(raw: &[u8], name: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut from = 0;
    for r in header_ranges(raw, name) {
        out.extend_from_slice(&raw[from..r.start]);
        from = r.end;
    }
    out.extend_from_slice(&raw[from..]);
    out
}

/// What the Message-ID of a message to be sent later (#26) starts with while it waits in the
/// server's Drafts. Sent, it has the one without it: a server that keeps one message per
/// Message-ID (Gmail) would otherwise take the sent copy for the draft it just removed, and any
/// computer can tell from the draft which message to look for in Sent.
const WAITING_ID: &str = "later.";

/// The Message-ID in Drafts of a message to be sent later as `id`.
pub fn waiting_id(id: &str) -> String {
    format!("{WAITING_ID}{id}")
}

/// The Message-ID a message waiting in Drafts as `id` is sent with.
pub fn sent_id(id: &str) -> &str {
    id.strip_prefix(WAITING_ID).unwrap_or(id)
}

/// A built message as it waits in the server's Drafts: under its `waiting_id`, and with a Bcc
/// line, as another computer that sends it has only this to go by.
pub fn to_wait(raw: &[u8], id: &str, recipients: &[String]) -> Vec<u8> {
    let raw = [format!("Message-ID: <{}>\r\n", waiting_id(id)).as_bytes(), &without_header(raw, "Message-ID")].concat();
    crate::graph::with_bcc(&raw, recipients)
}

/// The message to send for one that waited in Drafts as `id`: under the Message-ID it goes out
/// with and without its Bcc line; and everyone it goes to, unless the server said (`recipients`).
pub fn from_waiting(raw: &[u8], id: &str, recipients: Option<Vec<String>>) -> (Vec<u8>, Vec<String>) {
    let recipients = recipients.unwrap_or_else(|| {
        let mut out: Vec<String> = Vec::new();
        if let Some(m) = mail_parser::MessageParser::default().parse_headers(raw) {
            for a in [m.to(), m.cc(), m.bcc()].into_iter().flatten().flat_map(|a| a.iter()).filter_map(|a| a.address()) {
                let a = a.trim();
                if !a.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(a)) {
                    out.push(a.to_string());
                }
            }
        }
        out
    });
    let rest = without_header(&without_header(raw, "Bcc"), "Message-ID");
    ([format!("Message-ID: <{}>\r\n", sent_id(id)).as_bytes(), &rest].concat(), recipients)
}

/// Build the message: multipart/alternative (plain text from the HTML, then HTML — in
/// multipart/related with its images when it has any), inside multipart/mixed when there are
/// attachments. A reaction's part (`text/vnd.google.email-reaction+json`) goes between the
/// plain text and the HTML, as Gmail asks: some programs show the first part, some the last.
pub fn build(msg: &Outgoing, message_id: &str, date: i64) -> Result<Vec<u8>> {
    use mail_builder::mime::MimePart;
    let (html, images) = inline_images(&msg.html, message_id);
    let text = plain_text(&html);
    let mut b = MessageBuilder::new().message_id(message_id).date(date).subject(msg.subject.as_str());
    if let Some(from) = &msg.from {
        b = b.from(address(std::slice::from_ref(from)));
    }
    if !msg.to.is_empty() {
        b = b.to(address(&msg.to));
    }
    if !msg.cc.is_empty() {
        b = b.cc(address(&msg.cc));
    }
    if let Some(id) = &msg.in_reply_to {
        b = b.in_reply_to(id.as_str());
    }
    if !msg.references.is_empty() {
        b = b.references(msg.references.iter().map(|s| s.as_str()).collect::<Vec<_>>());
    }
    if let Some(id) = &msg.edit_of {
        // Bare, as Delta Chat writes it (its spec's example).
        b = b.header("Chat-Edit", mail_builder::headers::raw::Raw::new(id.as_str()));
    }
    let html_part = if images.is_empty() {
        MimePart::new("text/html", html.as_str())
    } else {
        let mut parts = vec![MimePart::new("text/html", html.as_str())];
        for i in &images {
            parts.push(MimePart::new(i.content_type.as_str(), i.data.as_slice()).inline().cid(i.cid.as_str()));
        }
        MimePart::new("multipart/related", parts)
    };
    let reaction = msg.reaction.as_ref().map(|e| serde_json::json!({ "emoji": e, "version": 1 }).to_string());
    let mut alternatives = vec![MimePart::new("text/plain", text.as_str())];
    if let Some(r) = &reaction {
        alternatives.push(MimePart::new("text/vnd.google.email-reaction+json", r.as_str()));
    }
    alternatives.push(html_part);
    if let Some(ics) = &msg.calendar_reply {
        // Last, and with its method, as calendars look for it (RFC 6047).
        let kind = mail_builder::headers::content_type::ContentType::new("text/calendar").attribute("method", "REPLY").attribute("charset", "utf-8");
        alternatives.push(MimePart::new(kind, ics.as_str()));
    }
    let alternative = MimePart::new("multipart/alternative", alternatives);
    let body = if msg.attachments.is_empty() {
        alternative
    } else {
        let mut parts = vec![alternative];
        for a in &msg.attachments {
            parts.push(MimePart::new(a.content_type.as_str(), a.data.as_slice()).attachment(a.name.as_str()));
        }
        MimePart::new("multipart/mixed", parts)
    };
    Ok(b.body(body).write_to_vec()?)
}

// ------------------------------------------------------------- replies and forwards

/// What a reaction says in mail programs that don't show reactions (#131), over its quote: the
/// emoji, large, and that it's a reaction, so it reads as a short reply anywhere.
pub fn reaction_html(emoji: &str) -> String {
    format!("<p style=\"font-size:32px;line-height:1.25;margin:0 0 8px\">{}</p><p>Reacted to your message.</p>", escape_html(emoji))
}

/// "Re: x" (once, whatever prefixes the original carried).
pub fn reply_subject(subject: &str) -> String {
    format!("Re: {}", strip_prefixes(subject))
}

/// "Fwd: x".
pub fn forward_subject(subject: &str) -> String {
    format!("Fwd: {}", strip_prefixes(subject))
}

/// Drop leading Re:/Fwd:/Fw:/AW:/WG:/SV: (any case, repeated, with "[n]" counters).
fn strip_prefixes(subject: &str) -> &str {
    let mut s = subject.trim();
    loop {
        let lower = s.to_ascii_lowercase();
        let Some(prefix) = ["re", "fwd", "fw", "aw", "wg", "sv", "vs", "antw"].iter().find(|p| lower.starts_with(*p)) else {
            return s;
        };
        let rest = &s[prefix.len()..];
        let rest = rest.trim_start_matches(|c: char| c == '[' || c.is_ascii_digit() || c == ']');
        let Some(rest) = rest.strip_prefix(':') else { return s };
        s = rest.trim_start();
    }
}

/// The original message's headers that a reply needs.
#[derive(Debug, Clone, Default)]
pub struct Original {
    pub from: Vec<Addr>,
    pub reply_to: Vec<Addr>,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    pub message_id: Option<String>,
    /// Its References, in order.
    pub references: Vec<String>,
    pub in_reply_to: Option<String>,
}

// ------------------------------------------------------------- quoting

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Plain text as HTML for quoting: escaped, line breaks kept, and its quoted lines ("> ", one
/// ">" a level) in quotes (Gmail's markup), as the reader shows them (lib/quotes.ts): a blank
/// line between two quoted ones is in the quote.
pub fn text_to_html(text: &str) -> String {
    let text = text.trim_end().replace("\r\n", "\n");
    let mut lines: Vec<(usize, &str)> = text.split('\n').map(quote_level).collect();
    let blank = |l: &(usize, &str)| l.0 == 0 && l.1.trim().is_empty();
    for i in 0..lines.len() {
        if !blank(&lines[i]) {
            continue;
        }
        let above = (0..i).rev().find(|&j| !blank(&lines[j])).map_or(0, |j| lines[j].0);
        let below = (i + 1..lines.len()).find(|&j| !blank(&lines[j])).map_or(0, |j| lines[j].0);
        if above > 0 && below > 0 {
            lines[i].0 = above.min(below);
        }
    }
    let mut out = String::with_capacity(text.len() + 64);
    let mut depth = 0;
    for (k, &(level, line)) in lines.iter().enumerate() {
        while depth < level {
            out.push_str(&format!("<blockquote class=\"gmail_quote\" style=\"{QUOTE_STYLE}\">"));
            depth += 1;
        }
        while depth > level {
            out.push_str("</blockquote>");
            depth -= 1;
        }
        // Its indentation kept (HTML would fold the spaces).
        let indent = line.len() - line.trim_start_matches(' ').len();
        out.push_str(&"&nbsp;".repeat(indent));
        out.push_str(&escape_html(&line[indent..]));
        // A line break, unless a quote starts or ends there (a quote is a block of its own);
        // a blank line there stays one.
        if lines.get(k + 1).is_some_and(|n| n.0 == level || line.trim().is_empty()) {
            out.push_str("<br>\n");
        }
    }
    for _ in 0..depth {
        out.push_str("</blockquote>");
    }
    out
}

/// A plain-text line's quote level (its leading ">"s, spaces between allowed) and the rest.
fn quote_level(raw: &str) -> (usize, &str) {
    let b = raw.as_bytes();
    let (mut i, mut level, mut end) = (0, 0, 0);
    loop {
        while i < b.len() && matches!(b[i], b' ' | b'\t') {
            i += 1;
        }
        if i < b.len() && b[i] == b'>' {
            level += 1;
            i += 1;
            end = i;
        } else {
            break;
        }
    }
    if level == 0 {
        return (0, raw);
    }
    if end < b.len() && matches!(b[end], b' ' | b'\t') {
        end += 1;
    }
    (level, &raw[end..])
}

/// "Jane Doe <jane@example.net>" (escaped), or just the address.
pub fn display_addr(a: &Addr) -> String {
    match a.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => format!("{} &lt;{}&gt;", escape_html(n), escape_html(&a.addr)),
        None => escape_html(&a.addr),
    }
}

const QUOTE_STYLE: &str = "margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex";

/// The original under a reply, in Gmail's markup (Gmail and Thunderbird fold it away; our own
/// reader recognises it too). `attribution`: "On …, Jane <jane@…> wrote:" (escaped HTML).
pub fn reply_quote(attribution: &str, original_html: &str) -> String {
    format!(
        "<div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">{attribution}<br></div>\
         <blockquote class=\"gmail_quote\" style=\"{QUOTE_STYLE}\">{original_html}</blockquote></div>"
    )
}

/// A forwarded message under the new text: Gmail's "Forwarded message" header block, then the
/// original. `headers`: (label, escaped value) pairs, e.g. ("From", …).
pub fn forward_quote(headers: &[(&str, String)], original_html: &str) -> String {
    let mut h = String::from("---------- Forwarded message ---------<br>");
    for (label, value) in headers {
        if !value.is_empty() {
            h.push_str(&format!("{label}: {value}<br>"));
        }
    }
    format!("<div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">{h}</div><br><br>{original_html}</div>")
}

/// To and Cc for a reply. `me`: this account's addresses (never replied to, unless the
/// original is our own message, then it goes back to its recipients).
pub fn reply_recipients(orig: &Original, me: &[String], all: bool) -> (Vec<Addr>, Vec<Addr>) {
    let mine = |a: &Addr| me.iter().any(|m| m.eq_ignore_ascii_case(a.addr.trim()));
    let from_me = !orig.from.is_empty() && orig.from.iter().all(mine);
    let mut to: Vec<Addr> = if from_me {
        // Replying to our own message: write to whom it went to.
        orig.to.clone()
    } else if !orig.reply_to.is_empty() {
        orig.reply_to.clone()
    } else {
        orig.from.clone()
    };
    let mut cc: Vec<Addr> = Vec::new();
    if all {
        let more = if from_me { orig.cc.clone() } else { orig.to.iter().chain(&orig.cc).cloned().collect() };
        cc = more;
    }
    dedupe(&mut to, &[], &mine);
    let to_now = to.clone();
    dedupe(&mut cc, &to_now, &mine);
    if to.is_empty() {
        // Everyone was us (a note to self): reply to ourselves.
        to = orig.from.clone();
    }
    (to, cc)
}

fn dedupe(list: &mut Vec<Addr>, already: &[Addr], mine: &dyn Fn(&Addr) -> bool) {
    let mut seen: Vec<String> = already.iter().map(|a| a.addr.trim().to_ascii_lowercase()).collect();
    list.retain(|a| {
        let k = a.addr.trim().to_ascii_lowercase();
        if k.is_empty() || mine(a) || seen.contains(&k) {
            return false;
        }
        seen.push(k);
        true
    });
}

/// In-Reply-To and References for a reply (RFC 5322 3.6.4): the original's References (or,
/// lacking those, its In-Reply-To) followed by its Message-ID.
pub fn reply_threading(orig: &Original) -> (Option<String>, Vec<String>) {
    let mut refs: Vec<String> = if !orig.references.is_empty() {
        orig.references.clone()
    } else {
        orig.in_reply_to.iter().cloned().collect()
    };
    if let Some(id) = &orig.message_id {
        refs.retain(|r| r != id);
        refs.push(id.clone());
    }
    (orig.message_id.clone(), refs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_sent_again_has_the_new_date_and_is_otherwise_the_same() {
        let msg = Outgoing { subject: "Date: today".into(), html: "<p>Date: Friday</p>".into(), ..Default::default() };
        let raw = build(&msg, "m@example.com", 1_000).unwrap();
        let again = redated(&raw, 90_000);
        let date = |raw: &[u8]| {
            let s = String::from_utf8(raw.to_vec()).unwrap();
            let at = s.find("\r\nDate: ").unwrap() + 2;
            let end = at + s[at..].find("\r\n").unwrap();
            (s[at..end].to_string(), s[..at].to_string() + &s[end..])
        };
        let ((was, rest), (now, rest_again)) = (date(&raw), date(&again));
        assert_eq!(was, "Date: Thu, 1 Jan 1970 00:16:40 +0000");
        assert_eq!(now, "Date: Fri, 2 Jan 1970 01:00:00 +0000");
        assert_eq!(rest, rest_again);
        assert_eq!(redated(b"Subject: x\r\n\r\nDate: Friday\r\n", 1), b"Subject: x\r\n\r\nDate: Friday\r\n");
    }

    #[test]
    fn plain_text_keeps_code() {
        let html = "<p>Run <code style=\"font-family:monospace\">age &lt;file&gt;</code> first:</p>\
                    <pre style=\"background:#f6f8fa\"><code>age() {\n    local t\n    [[ \"$t\" =~ ^[0-9]+$ ]] &amp;&amp; echo $((now - t))\n}</code></pre>\
                    <p>Then <b>bold</b> as usual.</p><p>A <code>&lt;pre&gt;</code> and a <prefix>tag</prefix>.</p>";
        let text = plain_text(html);
        assert!(text.contains("Run `age <file>` first:"), "{text}");
        assert!(
            text.contains("```\nage() {\n    local t\n    [[ \"$t\" =~ ^[0-9]+$ ]] && echo $((now - t))\n}\n```"),
            "lines and indentation kept, fenced: {text}"
        );
        assert!(text.contains("Then bold as usual."), "{text}");
        assert!(text.contains("A `<pre>` and a tag."), "{text}");
        // A horizontal line.
        let ruled = plain_text("<p>Above</p><hr style=\"border:0\"><p>Below</p><hr/>");
        assert!(ruled.contains("Above") && ruled.contains("---") && ruled.find("---") < ruled.find("Below"), "{ruled}");
        // A code block written with line breaks (<br>) and nothing else.
        assert_eq!(plain_text("<pre>a<br>  b</pre>").trim(), "```\na\n  b\n```");
        // Quotes: their lines marked "> ", one a level, their paragraphs apart too.
        let quoted = plain_text("<p>Yes.</p><blockquote style=\"x\"><p>Lunch?</p><blockquote><p>Earlier</p></blockquote><p>Or dinner.</p></blockquote><p>Bye</p>");
        let lines: Vec<&str> = quoted.lines().map(str::trim_end).filter(|l| !l.is_empty()).collect();
        assert_eq!(lines, ["Yes.", "> Lunch?", ">", "> > Earlier", ">", "> Or dinner.", "Bye"], "{quoted}");
    }

    #[test]
    fn plain_text_lines_up_a_tables_columns() {
        let cell = |t: &str, x: &str| format!("<{t} style=\"border:1px solid\"><p style=\"margin:0\">{x}</p></{t}>");
        let row = |t: &str, a: &str, b: &str| format!("<tr>{}{}</tr>", cell(t, a), cell(t, b));
        let table = |rows: String| format!("<table data-grid=\"\" style=\"x\"><tbody>{rows}</tbody></table>");
        let html = format!("<p>Prices:</p>{}<p>Bye</p>", table(row("th", "Item", "Price") + &row("td", "<b>Green</b> apples", "3 &amp; up") + &row("td", "", "Two</p><p>lines")));
        assert_eq!(plain_text(&html), "Prices:\n\nItem          Price\n------------  ---------\nGreen apples  3 & up\n              Two lines\n\nBye");
        // Without headings, no line under the first row; a cell over two columns.
        let wide = table(row("td", "a", "b") + "<tr><td colspan=\"2\"><p>both</p></td></tr>");
        assert_eq!(plain_text(&wide), "a     b\nboth");
        // Wider than a line of mail: not padded.
        let long = "word ".repeat(20);
        assert_eq!(plain_text(&table(row("td", &long, "b"))), format!("{} | b", long.trim()));
        // In a quote, its lines are marked.
        assert_eq!(plain_text(&format!("<blockquote>{}</blockquote>", table(row("td", "a", "b")))), "> a  b");
    }

    /// A message answered or forwarded has its styles in the quote; the plain text goes without.
    #[test]
    fn plain_text_has_no_styles() {
        let html = "<p>Yes.</p><blockquote><style type=\"text/css\">p { color: red; } @media print { a { color: blue; } }</style><p>Lunch?</p></blockquote>";
        assert_eq!(plain_text(html), "Yes.\n\n> Lunch?");
    }

    #[test]
    fn plain_text_keeps_paragraphs_apart() {
        // A blank line between paragraphs (the parser alone ends each with a line break, which
        // runs them together); a line break within one stays a line break.
        assert_eq!(plain_text("<p>One.</p><p>Two,<br>and a line.</p><p>Three.</p>"), "One.\n\nTwo,\nand a line.\n\nThree.");
        // Empty paragraphs (blank lines typed in the composer): still one blank line.
        assert_eq!(plain_text("<p>One.</p><p></p><p></p><p>Two.</p><p></p>"), "One.\n\nTwo.");
        // A code block's own blank lines are kept.
        assert_eq!(plain_text("<p>Run:</p><pre><code>a\n\n\nb</code></pre><p>Done.</p>"), "Run:\n\n```\na\n\n\nb\n```\n\nDone.");
    }

    #[test]
    fn plain_text_keeps_the_space_after_a_formatted_first_word() {
        // The parser alone ran a line's first word into the next when it ended at a tag.
        assert_eq!(plain_text("<p><b>Bold</b> and <i>italic</i> words</p>"), "Bold and italic words");
        assert_eq!(plain_text("<p>One,<br><a href=\"https://example.com\">this</a> link</p><p><s>Old</s> news</p>"), "One,\nthis link\n\nOld news");
        assert_eq!(plain_text("<b>Jane</b> &amp; <b>John</b> Doe"), "Jane & John Doe");
        // Leading spaces and empty lines as before.
        assert_eq!(plain_text("<p>  Hello <b>there</b>.</p><p></p><br><p>Bye.</p>"), "Hello there.\n\nBye.");
    }
    use mail_parser::MimeHeaders;

    fn a(addr: &str) -> Addr {
        Addr { name: None, addr: addr.into() }
    }
    fn n(name: &str, addr: &str) -> Addr {
        Addr { name: Some(name.into()), addr: addr.into() }
    }

    #[test]
    fn a_reaction_goes_in_gmails_format_between_the_text_and_the_html() {
        let msg = Outgoing {
            from: Some(a("john.doe@example.com")),
            to: vec![a("jane@example.com")],
            subject: "Re: Lunch".into(),
            html: "<p>👍</p><p>John Doe reacted to your message.</p>".into(),
            in_reply_to: Some("a@example.com".into()),
            references: vec!["a@example.com".into()],
            reaction: Some("👍".into()),
            ..Default::default()
        };
        let raw = build(&msg, "r@example.com", 0).unwrap();
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert_eq!(parsed.in_reply_to().as_text(), Some("a@example.com"));
        let types: Vec<String> = parsed.parts[1..]
            .iter()
            .map(|p| p.content_type().map(|c| format!("{}/{}", c.ctype(), c.subtype().unwrap_or(""))).unwrap_or_default())
            .collect();
        assert_eq!(types, ["text/plain", "text/vnd.google.email-reaction+json", "text/html"]);
        let json: serde_json::Value = serde_json::from_slice(parsed.parts[2].contents()).unwrap();
        assert_eq!(json, serde_json::json!({ "emoji": "👍", "version": 1 }));
        assert!(parsed.parts[2].content_disposition().is_none(), "not an attachment");
        // In any other program: the emoji and what it is, as plain text too.
        let with_lead = build(&Outgoing { html: format!("<blockquote><p>Lunch?</p></blockquote>{}", reaction_html("👍")), ..msg.clone() }, "r3@example.com", 0).unwrap();
        let text = mail_parser::MessageParser::default().parse(&with_lead).unwrap().body_text(0).unwrap().into_owned();
        assert!(text.replace("\r\n", "\n").ends_with("> Lunch?\n👍\n\nReacted to your message."), "{text:?}");
        // Read back as one, and without it an ordinary reply.
        assert_eq!(crate::mime::reaction_of(&raw).as_deref(), Some("👍"));
        let plain = build(&Outgoing { reaction: None, ..msg }, "r2@example.com", 0).unwrap();
        assert_eq!(crate::mime::reaction_of(&plain), None);
    }

    #[test]
    fn pasted_pictures_go_as_parts_of_the_message() {
        // a 1×1 PNG, pasted twice, and one that isn't a picture
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let html = format!(
            "<p>Look:</p><p><img src=\"data:image/png;base64,{png}\"></p><p><img src='data:image/png;base64,{png}' alt=\"again\"></p><p><img src=\"data:text/html;base64,PGI+\"></p>"
        );
        let msg = Outgoing {
            from: Some(a("john.doe@example.com")),
            to: vec![a("jane.doe@example.net")],
            subject: "Picture".into(),
            html,
            attachments: vec![OutAttachment { name: "notes.txt".into(), content_type: "text/plain".into(), data: b"hi".to_vec() }],
            ..Default::default()
        };
        let raw = build(&msg, "pic@example.com", 1_700_000_000).unwrap();
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert_eq!(parsed.content_type().map(|c| c.c_type.as_ref()), Some("multipart"));
        let s = String::from_utf8_lossy(&raw);
        assert!(s.contains("multipart/mixed") && s.contains("multipart/related") && s.contains("multipart/alternative"), "{s}");
        let html = parsed.body_html(0).unwrap();
        assert_eq!(html.matches("src=\"cid:img1.pic@example.com\"").count() + html.matches("src='cid:img1.pic@example.com'").count(), 2, "{html}");
        assert!(!html.contains("data:image/") && html.contains("data:text/html"), "only pictures become parts: {html}");
        // one picture part, sent once; the file still an attachment
        let pictures = parsed.parts.iter().filter(|p| p.content_type().is_some_and(|c| c.c_type == "image")).count();
        assert_eq!(pictures, 1);
        assert!(parsed.attachments().any(|p| p.attachment_name() == Some("notes.txt")));
        // and the reader shows it in place, not as an attachment
        let d = crate::mime::render(1, &raw, 1_700_000_000).unwrap();
        assert!(d.html.unwrap().contains("data:image/png;base64"));
        assert_eq!(d.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["notes.txt"]);
    }

    #[test]
    fn a_message_waits_with_its_bcc_and_goes_out_without() {
        let raw = b"From: John Doe <john.doe@example.com>\r\nTo: jane.doe@example.com\r\nMessage-ID:\r\n <a1@example.com>\r\nSubject: Bcc: no\r\n\r\nBcc: text\r\n";
        let all = ["jane.doe@example.com".to_string(), "boss@example.net".into()];
        let waits = to_wait(raw, "a1@example.com", &all);
        let s = String::from_utf8(waits.clone()).unwrap();
        assert!(s.contains("Message-ID: <later.a1@example.com>\r\n") && s.contains("Bcc: boss@example.net\r\n"), "{s}");
        assert_eq!(s.matches("a1@example.com").count(), 1, "one Message-ID: {s}");
        // Folded, as a server may give it back.
        let folded = s.replace("Bcc: boss", "bcc:\r\n boss").into_bytes();
        let (out, to) = from_waiting(&folded, "later.a1@example.com", None);
        let out = String::from_utf8(out).unwrap();
        assert_eq!(to, all);
        assert_eq!(out, "Message-ID: <a1@example.com>\r\nFrom: John Doe <john.doe@example.com>\r\nTo: jane.doe@example.com\r\nSubject: Bcc: no\r\n\r\nBcc: text\r\n");
        // One the server gave a Message-ID of its own keeps it, and the recipients it names count.
        let (out, to) = from_waiting(&folded, "x@server.example", Some(vec!["only@example.org".into()]));
        assert!(out.starts_with(b"Message-ID: <x@server.example>\r\n") && to == ["only@example.org"]);
    }

    #[test]
    fn builds_a_message_without_bcc() {
        let msg = Outgoing {
            from: Some(n("John Doe", "john.doe@example.com")),
            to: vec![n("Jane Doe", "jane.doe@example.net")],
            cc: vec![a("team@example.org")],
            bcc: vec![a("secret@example.org")],
            subject: "Grüße — plans".into(),
            html: "<p>Hello <b>Jane</b></p><ul><li>one</li></ul>".into(),
            attachments: vec![OutAttachment { name: "notes.txt".into(), content_type: "text/plain".into(), data: b"hi".to_vec() }],
            in_reply_to: Some("orig@example.net".into()),
            references: vec!["first@example.net".into(), "orig@example.net".into()],
            reaction: None,
            edit_of: None,
            calendar_reply: None,
        };
        let raw = build(&msg, "new@example.com", 1_700_000_000).unwrap();
        let s = String::from_utf8_lossy(&raw);
        assert!(s.contains("Message-ID: <new@example.com>"), "{s}");
        assert!(s.contains("In-Reply-To: <orig@example.net>"));
        assert!(s.contains("References: <first@example.net>"));
        assert!(s.contains("<orig@example.net>"));
        // (Not "no 'bcc' anywhere": MIME boundaries are random letters and can contain it.)
        assert!(!s.lines().any(|l| l.to_ascii_lowercase().starts_with("bcc:")) && !s.contains("secret@"), "Bcc must not be in the message");
        assert_eq!(msg.recipients(), vec!["jane.doe@example.net", "team@example.org", "secret@example.org"]);

        // Our own parser reads it back the way other clients will.
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert_eq!(parsed.subject(), Some("Grüße — plans"));
        assert_eq!(parsed.from().unwrap().first().unwrap().address(), Some("john.doe@example.com"));
        assert!(parsed.body_text(0).unwrap().contains("Hello Jane"));
        assert!(parsed.body_html(0).unwrap().contains("<b>Jane</b>"));
        assert_eq!(parsed.attachment(0).unwrap().attachment_name(), Some("notes.txt"));
    }

    #[test]
    fn pictures_in_the_html_go_as_inline_parts() {
        use base64::Engine;
        let png = vec![0x89, b'P', b'N', b'G', 1, 2, 3];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let html = format!(
            r#"<p>Hi</p><p><img src="data:image/png;base64,{b64}" width="120"> <img alt="again" src='data:image/png;base64,{b64}'></p><p>data:image/png is just text here</p>"#
        );
        let (out, images) = inline_images(&html, "m1@x");
        assert_eq!(images.len(), 1, "the same picture once");
        assert_eq!(images[0].content_type, "image/png");
        assert_eq!(images[0].data, png);
        assert_eq!(out.matches("cid:img1.m1@x").count(), 2);
        assert!(out.contains("data:image/png is just text here"), "text left alone");

        let msg = Outgoing {
            from: Some(a("me@x.com")),
            to: vec![a("you@y.com")],
            subject: "Logo".into(),
            html,
            attachments: vec![OutAttachment { name: "a.txt".into(), content_type: "text/plain".into(), data: b"hi".to_vec() }],
            ..Default::default()
        };
        let raw = build(&msg, "m1@x", 1_700_000_000).unwrap();
        let s = String::from_utf8_lossy(&raw);
        assert!(s.contains("multipart/related") && s.contains("multipart/mixed"), "{s}");
        assert!(!s.contains("data:image/png;base64"), "no data: URL left");
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert!(parsed.body_html(0).unwrap().contains("cid:img1.m1@x"));
        let parts: Vec<_> = parsed.attachments().collect();
        let inline = parts.iter().find(|p| p.content_id() == Some("img1.m1@x")).expect("the picture's part");
        assert_eq!(inline.contents(), png.as_slice());
        assert!(parts.iter().any(|p| p.attachment_name() == Some("a.txt")));
        // No pictures: as before.
        let plain = build(&Outgoing { html: "<p>x</p>".into(), ..msg.clone() }, "m2@x", 0).unwrap();
        assert!(!String::from_utf8_lossy(&plain).contains("multipart/related"));
    }

    #[test]
    fn a_message_forwarded_as_an_attachment() {
        let inner = b"From: a@x.com\r\nTo: b@y.com\r\nSubject: Original\r\nMessage-ID: <o@x>\r\n\r\nHello there\r\n".to_vec();
        let msg = Outgoing {
            from: Some(a("me@x.com")),
            to: vec![a("you@y.com")],
            subject: "Fwd: 1 message".into(),
            html: "<p>See attached</p>".into(),
            attachments: vec![OutAttachment { name: "Original.eml".into(), content_type: "message/rfc822".into(), data: inner }],
            ..Default::default()
        };
        let raw = build(&msg, "f@x", 0).unwrap();
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        let part = parsed.attachment(0).unwrap();
        let nested = part.message().expect("read as a message");
        assert_eq!(nested.subject(), Some("Original"));
        assert!(nested.body_text(0).unwrap().contains("Hello there"));
    }

    #[test]
    fn subjects() {
        assert_eq!(reply_subject("Plans"), "Re: Plans");
        assert_eq!(reply_subject("RE: re: Fwd: Plans"), "Re: Plans");
        assert_eq!(reply_subject("AW: Re[2]: Plans"), "Re: Plans");
        assert_eq!(forward_subject("Re: Plans"), "Fwd: Plans");
        assert_eq!(reply_subject("Reading list"), "Re: Reading list", "a word starting with 're' isn't a prefix");
    }

    #[test]
    fn recipients_for_reply_and_reply_all() {
        let me = vec!["john.doe@example.com".to_string()];
        let orig = Original {
            from: vec![n("Jane", "jane@example.net")],
            to: vec![a("John.Doe@Example.com"), a("bob@example.org")],
            cc: vec![a("carol@example.org"), a("jane@example.net")],
            ..Default::default()
        };
        assert_eq!(reply_recipients(&orig, &me, false), (vec![n("Jane", "jane@example.net")], vec![]));
        let (to, cc) = reply_recipients(&orig, &me, true);
        assert_eq!(to, vec![n("Jane", "jane@example.net")]);
        assert_eq!(cc, vec![a("bob@example.org"), a("carol@example.org")], "no me, no duplicate of To");

        // Reply-To wins over From.
        let list = Original { reply_to: vec![a("list@example.org")], ..orig.clone() };
        assert_eq!(reply_recipients(&list, &me, false).0, vec![a("list@example.org")]);

        // Replying to our own sent message goes to its recipients.
        let sent = Original { from: vec![a("john.doe@example.com")], to: vec![a("bob@example.org")], cc: vec![a("carol@example.org")], ..Default::default() };
        assert_eq!(reply_recipients(&sent, &me, true), (vec![a("bob@example.org")], vec![a("carol@example.org")]));
    }

    #[test]
    fn quotes() {
        assert_eq!(text_to_html("a < b\r\nc & d\n"), "a &lt; b<br>\nc &amp; d");
        assert_eq!(text_to_html("List:\n  • one"), "List:<br>\n&nbsp;&nbsp;• one");
        // Quoted lines in quotes, one a level; a blank line between quoted ones is in the quote.
        let q = format!("<blockquote class=\"gmail_quote\" style=\"{QUOTE_STYLE}\">");
        assert_eq!(
            text_to_html("Yes.\nOn Thu, Jane wrote:\n> Lunch?\n>\n> > Earlier\n\n> Or dinner.\nBye"),
            format!("Yes.<br>\nOn Thu, Jane wrote:{q}Lunch?<br>\n<br>\n{q}Earlier</blockquote><br>\nOr dinner.</blockquote>Bye")
        );
        assert_eq!(display_addr(&n("Jane <x>", "jane@example.net")), "Jane &lt;x&gt; &lt;jane@example.net&gt;");
        let q = reply_quote("On Thu, Jane wrote:", "<p>hi</p>");
        assert!(q.starts_with("<div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">On Thu, Jane wrote:<br></div><blockquote"));
        assert!(q.ends_with("<p>hi</p></blockquote></div>"));
        let f = forward_quote(&[("From", "Jane".into()), ("Cc", String::new()), ("Subject", "Plans".into())], "<p>body</p>");
        assert!(f.contains("Forwarded message") && f.contains("From: Jane<br>") && f.contains("Subject: Plans<br>"));
        assert!(!f.contains("Cc:"), "empty headers are left out");

        // A reply as sent: threading headers, our text, then the quote.
        let msg = Outgoing {
            from: Some(a("john.doe@example.com")),
            to: vec![n("Jane", "jane@example.net")],
            subject: reply_subject("Plans"),
            html: format!("<p>Sounds good.</p>{q}"),
            in_reply_to: Some("c@x".into()),
            references: vec!["a@x".into(), "c@x".into()],
            ..Default::default()
        };
        let parsed_raw = build(&msg, "r@example.com", 1_700_000_000).unwrap();
        let parsed = mail_parser::MessageParser::default().parse(&parsed_raw).unwrap();
        assert_eq!(parsed.subject(), Some("Re: Plans"));
        assert_eq!(parsed.in_reply_to().as_text(), Some("c@x"));
        let text = parsed.body_text(0).unwrap();
        assert!(text.contains("Sounds good.") && text.contains("Jane wrote:") && text.contains("hi"), "{text}");
    }

    #[test]
    fn threading_headers() {
        let orig = Original {
            message_id: Some("c@x".into()),
            references: vec!["a@x".into(), "b@x".into()],
            ..Default::default()
        };
        assert_eq!(reply_threading(&orig), (Some("c@x".into()), vec!["a@x".into(), "b@x".into(), "c@x".into()]));
        let first = Original { message_id: Some("b@x".into()), in_reply_to: Some("a@x".into()), ..Default::default() };
        assert_eq!(reply_threading(&first).1, vec!["a@x".to_string(), "b@x".to_string()]);
    }
}

