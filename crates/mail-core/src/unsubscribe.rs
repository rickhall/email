//! Leaving a mailing list by the message's own headers (#117): `List-Unsubscribe` (RFC 2369),
//! its one-click POST (RFC 8058, `List-Unsubscribe-Post`), and `List-Id` (RFC 2919), which the
//! list is known by. Which method is used, best first, is `choose`'s; `Core::unsubscribe` does it.
//!
//! One-click is a request to whatever address the header names, so it's only made when the
//! account's server checked a DKIM signature that covers both headers (RFC 8058 §4): a forged
//! message could otherwise have the app POST anywhere. Elsewhere it's the mailto:, then the page.

use std::net::SocketAddr;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::mime::{top_auth_results, without_comments};
use crate::model::{UnsubscribeFailure, UnsubscribeMethod, UnsubscribeOutcome};

/// The headers a one-click unsubscribe's DKIM signature must cover.
pub const SIGNED_HEADERS: [&str; 2] = ["list-unsubscribe", "list-unsubscribe-post"];

/// The body of a one-click POST (RFC 8058).
pub const ONE_CLICK_BODY: &str = "List-Unsubscribe=One-Click";

/// What a message's headers say about leaving its list.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListHeaders {
    /// The first https: address in List-Unsubscribe.
    pub https: Option<String>,
    /// The first usable mailto: in List-Unsubscribe, whole.
    pub mailto: Option<String>,
    /// `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
    pub one_click: bool,
    /// The list's id, lowercase, without its brackets ("news.example.com").
    pub list_id: Option<String>,
}

impl ListHeaders {
    pub fn any(&self) -> bool {
        self.https.is_some() || self.mailto.is_some()
    }
}

/// The first header `name` (any case), as written.
fn header<'a>(msg: &'a mail_parser::Message, name: &str) -> Option<&'a str> {
    msg.headers_raw().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v)
}

/// What `msg`'s headers offer.
pub fn list_headers(msg: &mail_parser::Message) -> ListHeaders {
    let uris = header(msg, "List-Unsubscribe").map(uris).unwrap_or_default();
    let scheme = |u: &str, s: &str| u.get(..s.len()).is_some_and(|p| p.eq_ignore_ascii_case(s));
    ListHeaders {
        https: uris.iter().find(|u| scheme(u, "https://") && https_parts(u).is_some()).cloned(),
        mailto: uris.iter().find(|u| scheme(u, "mailto:") && parse_mailto(u).is_some()).cloned(),
        one_click: header(msg, "List-Unsubscribe-Post")
            .is_some_and(|v| v.split_whitespace().collect::<String>().eq_ignore_ascii_case(ONE_CLICK_BODY)),
        list_id: header(msg, "List-Id").and_then(list_id),
    }
}

/// [`list_headers`] of a message's header block (or the whole message).
pub fn list_headers_of(raw: &[u8]) -> ListHeaders {
    mail_parser::MessageParser::default().parse_headers(raw).map(|m| list_headers(&m)).unwrap_or_default()
}

/// The addresses in a List-Unsubscribe value, in order: each between `<` and `>`, with the
/// whitespace a folded line leaves taken out. Text outside the brackets (comments) is ignored.
pub fn uris(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = value;
    while let Some(start) = rest.find('<') {
        let Some(len) = rest[start + 1..].find('>') else { break };
        let uri: String = rest[start + 1..start + 1 + len].chars().filter(|c| !c.is_whitespace()).collect();
        if !uri.is_empty() {
            out.push(uri);
        }
        rest = &rest[start + 1 + len + 1..];
    }
    out
}

/// A List-Id's id: what's in its brackets ("Weekly news <news.example.com>"), else the value
/// if it's one word; lowercase.
pub fn list_id(value: &str) -> Option<String> {
    let inner = match (value.rfind('<'), value.rfind('>')) {
        (Some(a), Some(b)) if a < b => &value[a + 1..b],
        _ => value,
    };
    let id = inner.trim().to_ascii_lowercase();
    (!id.is_empty() && !id.contains(|c: char| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))).then_some(id)
}

/// The key a list is remembered and counted by: its List-Id in brackets, else its sender's
/// address (an address never has brackets).
pub fn list_key(list_id: Option<&str>, from: &str) -> String {
    match list_id {
        Some(id) => format!("<{id}>"),
        None => from.trim().to_ascii_lowercase(),
    }
}

/// The method to use, best first: one-click when the list asks for it and `signed` (the
/// account's server checked a DKIM signature covering both headers), else its mailto:, else
/// its page. None: nothing usable.
pub fn choose(h: &ListHeaders, signed: bool) -> Option<UnsubscribeMethod> {
    if h.https.is_some() && h.one_click && signed {
        Some(UnsubscribeMethod::OneClick)
    } else if h.mailto.is_some() {
        Some(UnsubscribeMethod::Mailto)
    } else if h.https.is_some() {
        Some(UnsubscribeMethod::Link)
    } else {
        None
    }
}

// ------------------------------------------------------------- DKIM

/// A DKIM pass in Authentication-Results: whose signature (`header.d`, or `header.i`'s domain)
/// and, when given, its selector and the start of its signature (`header.s`, `header.b`), which
/// tell two signatures by one domain apart.
#[derive(Debug, PartialEq, Eq)]
struct DkimPass {
    domain: String,
    /// Named by `header.i`: the signer's domain is this or a parent of it.
    by_identity: bool,
    selector: Option<String>,
    b: Option<String>,
}

/// The DKIM passes in an Authentication-Results value (RFC 8601).
fn dkim_passes(results: &str) -> Vec<DkimPass> {
    let plain = without_comments(results);
    // The first part names the server that checked; Microsoft names none, so its first is a result.
    let named = plain.split(';').next().and_then(|p| p.split_whitespace().next()).is_some_and(|w| !w.contains('='));
    plain
        .split(';')
        .skip(usize::from(named))
        .filter_map(|result| {
            let mut words = result.split_whitespace();
            let (method, outcome) = words.next()?.split_once('=')?;
            if !method.eq_ignore_ascii_case("dkim") || !outcome.eq_ignore_ascii_case("pass") {
                return None;
            }
            let props: Vec<(String, String)> =
                words.filter_map(|w| w.split_once('=')).map(|(k, v)| (k.to_ascii_lowercase(), v.trim_matches('"').to_string())).collect();
            let prop = |k: &str| props.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
            let (domain, by_identity) = match (prop("header.d"), prop("header.i")) {
                (Some(d), _) => (d, false),
                (None, Some(i)) => (i.rsplit_once('@').map_or(i.as_str(), |(_, d)| d).to_string(), true),
                _ => return None,
            };
            Some(DkimPass { domain: domain.to_ascii_lowercase(), by_identity, selector: prop("header.s"), b: prop("header.b") })
        })
        .collect()
}

/// A DKIM-Signature's tags (RFC 6376), names lowercase; whitespace (folding) taken out.
fn dkim_tags(value: &str) -> Vec<(String, String)> {
    let plain: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    plain
        .split(';')
        .filter_map(|t| t.split_once('='))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.to_string()))
        .collect()
}

impl DkimPass {
    fn signed(&self, sig: &[(String, String)]) -> bool {
        let tag = |k: &str| sig.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        let Some(d) = tag("d").map(str::to_ascii_lowercase) else { return false };
        let domain_ok = self.domain == d || (self.by_identity && self.domain.ends_with(&format!(".{d}")));
        domain_ok
            && self.selector.as_deref().is_none_or(|s| tag("s").is_some_and(|x| x.eq_ignore_ascii_case(s)))
            && self.b.as_deref().is_none_or(|b| tag("b").is_some_and(|x| x.starts_with(b)))
    }
}

/// Whether the topmost Authentication-Results has a DKIM pass for a DKIM-Signature in the
/// message whose `h=` lists every one of `headers` (lowercase). Only the topmost counts, as
/// for `mime::sender_vouched`, and only where the account's server writes it (the caller's).
pub fn dkim_covers(msg: &mail_parser::Message, headers: &[&str]) -> bool {
    let Some(results) = top_auth_results(msg) else { return false };
    let passes = dkim_passes(results);
    if passes.is_empty() {
        return false;
    }
    msg.headers_raw().filter(|(n, _)| n.eq_ignore_ascii_case("DKIM-Signature")).map(|(_, v)| dkim_tags(v)).any(|sig| {
        let signed: Vec<String> = sig
            .iter()
            .find(|(n, _)| n == "h")
            .map(|(_, h)| h.split(':').map(|x| x.trim().to_ascii_lowercase()).collect())
            .unwrap_or_default();
        headers.iter().all(|h| signed.iter().any(|s| s == h)) && passes.iter().any(|p| p.signed(&sig))
    })
}

// ------------------------------------------------------------- mailto:

/// A mailto: as RFC 6068 has it: its recipients, subject and body. Other fields (cc, bcc, any
/// header) are left out, so a list can't add recipients to the message the user sends.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Mailto {
    pub to: Vec<String>,
    pub subject: String,
    pub body: String,
}

/// `%XX` decoded (a `+` stays a `+`, as mailto: has it), as UTF-8.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        if b[i] == b'%'
            && i + 2 < b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push((h * 16 + l) as u8);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A plain address: something@somewhere, nothing that could add another or a header.
fn plain_address(a: &str) -> bool {
    let (local, domain) = match a.rsplit_once('@') {
        Some(p) => p,
        None => return false,
    };
    !local.is_empty()
        && domain.contains('.')
        && !a.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | ',' | ';' | '"' | '(' | ')' | ':' | '\\'))
}

/// The most addresses a list may have the user write to: a list has one, seldom two. The
/// confirmation names them all.
const MOST_ADDRESSES: usize = 5;

/// A mailto: URI's message; None if it has no plain address to send to, or too many.
pub fn parse_mailto(uri: &str) -> Option<Mailto> {
    let rest = uri.get(..7).filter(|p| p.eq_ignore_ascii_case("mailto:")).map(|_| &uri[7..])?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut m = Mailto::default();
    let add = |list: &str, to: &mut Vec<String>| {
        for a in percent_decode(list).split(',') {
            let a = a.trim();
            if !a.is_empty() {
                to.push(a.to_string());
            }
        }
    };
    add(path, &mut m.to);
    let (mut subject, mut body) = (None, None);
    for field in query.split('&') {
        let Some((k, v)) = field.split_once('=') else { continue };
        match percent_decode(k).to_ascii_lowercase().as_str() {
            "to" => add(v, &mut m.to),
            "subject" if subject.is_none() => subject = Some(percent_decode(v)),
            "body" if body.is_none() => body = Some(percent_decode(v)),
            _ => {}
        }
    }
    if m.to.is_empty() || m.to.len() > MOST_ADDRESSES || !m.to.iter().all(|a| plain_address(a)) {
        return None;
    }
    // A subject is one line.
    m.subject = subject.unwrap_or_default().split(['\r', '\n']).map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
    m.body = body.unwrap_or_default();
    Some(m)
}

// ------------------------------------------------------------- one-click

/// An https: address's host, port and path (the fragment left off); None for anything else,
/// and for one with characters that could end its request line, or a user@ part.
pub fn https_parts(url: &str) -> Option<(String, u16, String)> {
    if !url.bytes().all(|b| (0x21..0x7f).contains(&b)) {
        return None;
    }
    let rest = url.get(..8).filter(|p| p.eq_ignore_ascii_case("https://")).map(|_| &url[8..])?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (hostport, tail) = rest.split_at(end);
    let path = tail.split('#').next().unwrap_or("");
    let path = if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('?') {
        format!("/{path}")
    } else {
        path.to_string()
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.ends_with(']') || h.starts_with('[') => {
            if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
                (hostport, 443)
            } else {
                (h, p.parse().ok()?)
            }
        }
        _ => (hostport, 443),
    };
    let ok = !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '[' | ']' | ':'));
    ok.then(|| (host.trim_matches(['[', ']']).to_ascii_lowercase(), port, path))
}

/// The one-click request (RFC 8058): a form POST, without cookies or a referrer, with a plain
/// user agent.
pub fn one_click_request(host: &str, port: u16, path: &str) -> String {
    let host_header = if port == 443 { host.to_string() } else if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    format!(
        "POST {path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\n\
         Accept: */*\r\nUser-Agent: Email\r\nConnection: close\r\n\r\n{ONE_CLICK_BODY}",
        ONE_CLICK_BODY.len()
    )
}

/// What an answer's status means: any 2xx is done; anything else, a redirect too (not
/// followed: the request was the user's to this address), a refusal.
pub fn outcome_of(status: u16) -> UnsubscribeOutcome {
    if (200..300).contains(&status) {
        UnsubscribeOutcome { ok: true, status: Some(status), ..Default::default() }
    } else {
        UnsubscribeOutcome { failure: Some(UnsubscribeFailure::Refused), status: Some(status), ..Default::default() }
    }
}

fn failed(failure: UnsubscribeFailure, detail: String) -> UnsubscribeOutcome {
    UnsubscribeOutcome { failure: Some(failure), detail: Some(detail), ..Default::default() }
}

/// The status of an HTTP answer's first line ("HTTP/1.1 204 No Content").
fn status_of(head: &[u8]) -> Option<u16> {
    let line = head.split(|&b| b == b'\n').next()?;
    let line = String::from_utf8_lossy(line);
    let mut words = line.split_whitespace();
    words.next().filter(|w| w.starts_with("HTTP/"))?;
    words.next()?.parse().ok()
}

/// How long each step may take: finding and connecting to the server, the secure connection,
/// and its answer.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(15);

/// Send the one-click POST to `url` (https only, to a public address). Only the answer's
/// status is read.
pub async fn one_click(url: &str) -> UnsubscribeOutcome {
    use UnsubscribeFailure::*;
    let Some((host, port, path)) = https_parts(url) else {
        return failed(Failed, format!("{url} isn't an https: address"));
    };
    let connect = async {
        let addrs: Vec<SocketAddr> = match tokio::net::lookup_host((host.as_str(), port)).await {
            Ok(a) => a.collect(),
            Err(e) => return Err(failed(Offline, format!("couldn't look up {host}: {e}"))),
        };
        // A name can point anywhere: never this computer or the local network.
        let addrs: Vec<SocketAddr> = addrs.into_iter().filter(|a| crate::icons::is_public(a.ip())).collect();
        if addrs.is_empty() {
            return Err(failed(Failed, format!("{host} isn't on the internet (an address on this computer or the local network)")));
        }
        let tcp = crate::net::connect_any(&host, &addrs).await.map_err(|e| failed(Offline, e.to_string()))?;
        let name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.clone())
            .map_err(|e| failed(Failed, format!("{host}: {e}")))?;
        tokio_rustls::TlsConnector::from(crate::imap::tls_config())
            .connect(name, tcp)
            .await
            .map_err(|e| failed(Failed, format!("no secure connection to {host}: {e}")))
    };
    let mut tls = match tokio::time::timeout(CONNECT_TIMEOUT, connect).await {
        Err(_) => return failed(Timeout, format!("connecting to {host} timed out")),
        Ok(Err(f)) => return f,
        Ok(Ok(t)) => t,
    };
    let exchange = async {
        tls.write_all(one_click_request(&host, port, &path).as_bytes()).await?;
        let mut head = Vec::new();
        let mut buf = [0u8; 4096];
        // The status line is all that's needed.
        while !head.contains(&b'\n') && head.len() < 16 * 1024 {
            match tls.read(&mut buf).await? {
                0 => break,
                n => head.extend_from_slice(&buf[..n]),
            }
        }
        Ok::<_, std::io::Error>(head)
    };
    match tokio::time::timeout(ANSWER_TIMEOUT, exchange).await {
        Err(_) => failed(Timeout, format!("{host} didn't answer in time")),
        Ok(Err(e)) => failed(Offline, format!("the connection to {host} broke: {e}")),
        Ok(Ok(head)) => match status_of(&head) {
            Some(status) => outcome_of(status),
            None => failed(Failed, format!("{host} gave no answer to read")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> mail_parser::Message<'_> {
        mail_parser::MessageParser::default().parse(raw.as_bytes()).unwrap()
    }

    #[test]
    fn list_unsubscribe_addresses_are_read_in_order() {
        // Several, mailto: first.
        assert_eq!(
            uris("<mailto:leave@news.example.com?subject=unsubscribe>, <https://news.example.com/u?id=1>"),
            ["mailto:leave@news.example.com?subject=unsubscribe", "https://news.example.com/u?id=1"]
        );
        // Odd spacing, a comment, and a line folded inside the brackets.
        assert_eq!(
            uris("  (leave)  <https://news.example.com/unsubscribe?\r\n  u=jd>,<mailto:leave@news.example.com>  "),
            ["https://news.example.com/unsubscribe?u=jd", "mailto:leave@news.example.com"]
        );
        // Garbage: no brackets, or one never closed.
        assert!(uris("https://news.example.com/u").is_empty());
        assert!(uris("<https://news.example.com/u").is_empty());
        assert!(uris("").is_empty());
    }

    #[test]
    fn a_message_offers_what_its_headers_have() {
        let both = parse(
            "From: news@example.com\r\nList-Id: Example Weekly <Weekly.Example.com>\r\n\
             List-Unsubscribe: <mailto:leave@example.com?subject=unsubscribe>,\r\n <https://example.com/u?id=1>\r\n\
             List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\nSubject: Hi\r\n\r\nHi\r\n",
        );
        let h = list_headers(&both);
        assert_eq!(h.https.as_deref(), Some("https://example.com/u?id=1"));
        assert_eq!(h.mailto.as_deref(), Some("mailto:leave@example.com?subject=unsubscribe"));
        assert!(h.one_click);
        assert_eq!(h.list_id.as_deref(), Some("weekly.example.com"));

        let only_mailto = list_headers(&parse("From: a@example.com\r\nList-Unsubscribe: <mailto:leave@example.com>\r\n\r\nx"));
        assert_eq!((only_mailto.https, only_mailto.mailto.as_deref(), only_mailto.one_click), (None, Some("mailto:leave@example.com"), false));

        let only_https = list_headers(&parse("From: a@example.com\r\nList-Unsubscribe: <https://example.com/leave>\r\n\r\nx"));
        assert_eq!((only_https.https.as_deref(), only_https.mailto), (Some("https://example.com/leave"), None));

        // http: is never used (one-click or not), nor anything else, nor a mailto: to nobody.
        let other = list_headers(&parse(
            "From: a@example.com\r\nList-Unsubscribe: <http://example.com/leave>, <ftp://example.com/x>, <mailto:?subject=x>\r\n\
             List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nx",
        ));
        assert!(!other.any());
        assert!(!list_headers(&parse("From: a@example.com\r\nList-Unsubscribe: please write to us\r\n\r\nx")).any());
        assert!(!list_headers(&parse("From: a@example.com\r\nSubject: Hi\r\n\r\nx")).any());
        // One-click is only the exact value.
        let other_post = list_headers(&parse(
            "From: a@example.com\r\nList-Unsubscribe: <https://example.com/u>\r\nList-Unsubscribe-Post: yes\r\n\r\nx",
        ));
        assert!(!other_post.one_click);
    }

    #[test]
    fn list_ids_and_keys() {
        assert_eq!(list_id("Example Weekly <weekly.example.com>").as_deref(), Some("weekly.example.com"));
        assert_eq!(list_id(" weekly.example.com ").as_deref(), Some("weekly.example.com"));
        assert_eq!(list_id("Example Weekly"), None);
        assert_eq!(list_id("<>"), None);
        assert_eq!(list_key(Some("weekly.example.com"), "News@Example.com"), "<weekly.example.com>");
        assert_eq!(list_key(None, " News@Example.com"), "news@example.com");
    }

    #[test]
    fn a_mailto_gives_its_recipients_subject_and_body_only() {
        let m = parse_mailto("mailto:leave@example.com?subject=Unsubscribe%20me&body=Remove+jd%40example.com&cc=boss@example.org").unwrap();
        assert_eq!(m.to, ["leave@example.com"]);
        assert_eq!(m.subject, "Unsubscribe me");
        // A + stays a + in mailto:.
        assert_eq!(m.body, "Remove+jd@example.com");
        let m = parse_mailto("MAILTO:?to=leave@example.com,list@example.org&subject=x%0D%0ABcc:%20jane@example.net").unwrap();
        assert_eq!(m.to, ["leave@example.com", "list@example.org"]);
        assert_eq!(m.subject, "x Bcc: jane@example.net", "one line: no header can be added");
        let many = |n: usize| format!("mailto:{}", (0..n).map(|i| format!("a{i}@example.com")).collect::<Vec<_>>().join(","));
        assert_eq!(parse_mailto(&many(5)).unwrap().to.len(), 5);
        assert_eq!(parse_mailto(&many(6)), None);
        assert_eq!(parse_mailto("mailto:"), None);
        assert_eq!(parse_mailto("mailto:not-an-address"), None);
        assert_eq!(parse_mailto("mailto:a@example.com%0D%0ABcc:b@example.com"), None);
        assert_eq!(parse_mailto("https://example.com"), None);
    }

    #[test]
    fn the_method_is_the_best_the_message_allows() {
        let all = ListHeaders { https: Some("https://example.com/u".into()), mailto: Some("mailto:leave@example.com".into()), one_click: true, list_id: None };
        assert_eq!(choose(&all, true), Some(UnsubscribeMethod::OneClick));
        // Not signed: never one-click, the mailto: instead.
        assert_eq!(choose(&all, false), Some(UnsubscribeMethod::Mailto));
        // No List-Unsubscribe-Post: the mailto:, else the page.
        let no_post = ListHeaders { one_click: false, ..all.clone() };
        assert_eq!(choose(&no_post, true), Some(UnsubscribeMethod::Mailto));
        let page = ListHeaders { mailto: None, ..no_post.clone() };
        assert_eq!(choose(&page, true), Some(UnsubscribeMethod::Link));
        let unsigned_page = ListHeaders { mailto: None, ..all.clone() };
        assert_eq!(choose(&unsigned_page, false), Some(UnsubscribeMethod::Link));
        assert_eq!(choose(&ListHeaders::default(), true), None);
    }

    const SIGNED: &str = "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1;\r\n\
        \th=From:To:Subject:Date:List-Unsubscribe:\r\n\t List-Unsubscribe-Post:List-Id; bh=abc=;\r\n\
        \tb=AbCdEf123456\r\n\t ghijk\r\n";
    const UNSIGNED_POST: &str = "DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=s2;\r\n\
        \th=From:To:Subject:List-Unsubscribe; bh=abc=; b=ZyXw9876\r\n";

    fn message(auth: &str, sigs: &str) -> String {
        format!(
            "{auth}{sigs}From: news@example.com\r\nTo: john.doe@example.com\r\nList-Unsubscribe: <https://example.com/u>\r\n\
             List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\nSubject: Hi\r\n\r\nHi\r\n"
        )
    }

    #[test]
    fn one_click_needs_a_passing_signature_that_covers_both_headers() {
        let covers = |auth: &str, sigs: &str| dkim_covers(&parse(&message(auth, sigs)), &SIGNED_HEADERS);
        let gmail = "Authentication-Results: mx.google.com;\r\n dkim=pass header.i=@example.com header.s=s1 header.b=AbCdEf12;\r\n spf=pass smtp.mailfrom=example.com\r\n";
        assert!(covers(gmail, SIGNED), "Gmail's: header.i, the selector and the signature's start");
        let by_d = "Authentication-Results: mx.example.org; dkim=pass (2048-bit key) header.d=example.com\r\n";
        assert!(covers(by_d, SIGNED));
        // Microsoft names no server: its first part is a result.
        let microsoft = "Authentication-Results: spf=pass (sender IP is 203.0.113.7) smtp.mailfrom=example.com; dkim=pass (signature was verified) header.d=example.com;\r\n";
        assert!(covers(microsoft, SIGNED));
        // The passing signature doesn't sign List-Unsubscribe-Post.
        assert!(!covers(by_d, UNSIGNED_POST));
        let gmail_s2 = "Authentication-Results: mx.google.com; dkim=pass header.i=@example.com header.s=s2 header.b=ZyXw9876\r\n";
        assert!(!covers(gmail_s2, &format!("{SIGNED}{UNSIGNED_POST}")), "the one that passed is the one that doesn't cover it");
        assert!(covers(gmail, &format!("{UNSIGNED_POST}{SIGNED}")), "another one by the same domain does");
        // Failed, or passed for another domain, or no check at all.
        assert!(!covers("Authentication-Results: mx.google.com; dkim=fail header.d=example.com\r\n", SIGNED));
        assert!(!covers("Authentication-Results: mx.google.com; dkim=pass header.d=example.net\r\n", SIGNED));
        assert!(!covers("", SIGNED));
        // A pass written in a comment says nothing.
        assert!(!covers("Authentication-Results: mx.google.com; dkim=fail (dkim=pass header.d=example.com) header.d=example.com\r\n", SIGNED));
        // Only the topmost counts: one below it could be the sender's own.
        let forged = format!("Authentication-Results: mx.google.com; dkim=none\r\n{by_d}");
        assert!(!covers(&forged, SIGNED));
        // A subdomain's identity is the parent domain's signature.
        let sub = "Authentication-Results: mx.google.com; dkim=pass header.i=news@mail.example.com\r\n";
        assert!(covers(sub, SIGNED));
    }

    #[test]
    fn the_one_click_request_is_a_plain_form_post() {
        assert_eq!(https_parts("https://Example.com/u?id=1#top"), Some(("example.com".into(), 443, "/u?id=1".into())));
        assert_eq!(https_parts("https://example.com:8443"), Some(("example.com".into(), 8443, "/".into())));
        assert_eq!(https_parts("https://example.com?id=1"), Some(("example.com".into(), 443, "/?id=1".into())));
        assert_eq!(https_parts("http://example.com/u"), None);
        assert_eq!(https_parts("https://user@example.com/u"), None);
        assert_eq!(https_parts("https://example.com/u\r\nX-Evil: 1"), None);
        let req = one_click_request("example.com", 443, "/u?id=1");
        assert_eq!(
            req,
            "POST /u?id=1 HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 26\r\n\
             Accept: */*\r\nUser-Agent: Email\r\nConnection: close\r\n\r\nList-Unsubscribe=One-Click"
        );
        assert!(!req.to_ascii_lowercase().contains("cookie") && !req.to_ascii_lowercase().contains("referer"));
        assert_eq!(one_click_request("example.com", 8443, "/").lines().nth(1), Some("Host: example.com:8443"));
    }

    #[test]
    fn any_2xx_is_done_and_anything_else_refused() {
        assert!(outcome_of(200).ok && outcome_of(204).ok && outcome_of(202).ok);
        for status in [301, 302, 400, 404, 500] {
            let o = outcome_of(status);
            assert!(!o.ok);
            assert_eq!((o.failure, o.status), (Some(UnsubscribeFailure::Refused), Some(status)), "{status}");
        }
        assert_eq!(status_of(b"HTTP/1.1 204 No Content\r\n"), Some(204));
        assert_eq!(status_of(b"HTTP/2 200\r\n"), Some(200));
        assert_eq!(status_of(b"<html>"), None);
    }

    #[tokio::test]
    async fn one_click_never_goes_to_this_computer() {
        let o = one_click("https://localhost:9/u").await;
        assert!(!o.ok);
        assert_eq!(o.failure, Some(UnsubscribeFailure::Failed), "{o:?}");
        let o = one_click("http://example.com/u").await;
        assert_eq!(o.failure, Some(UnsubscribeFailure::Failed));
    }
}
