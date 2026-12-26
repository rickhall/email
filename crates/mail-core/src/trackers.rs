//! Obvious trackers in a message: pictures that are there to tell the sender it was opened.
//! They're replaced by an empty picture of their size as the message is made ready to show
//! (`mime::render`), so they never load, not even in a message whose pictures are
//! allowed, nor in a reply, a forward or a printout of it.
//!
//! Two kinds: a picture from the web declared too small to see (`UNSEEN`), and one from an
//! address known to count opens. A tracker that's a picture you can see, at an address of the
//! sender's own, can't be told from any other.

/// What a tracker shows instead: a transparent GIF.
const EMPTY: &str = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/// A picture this many pixels wide and high, or less, isn't there to be seen: most trackers are
/// 1×1, some 3×2.
const UNSEEN: f32 = 3.0;

/// Servers whose pictures are only for counting opens, with the start of the path where the
/// server has other pictures too. A host stands for its subdomains as well.
const SERVICES: &[(&str, &str)] = &[
    ("awstrack.me", "/"),
    ("emltrk.com", "/"),
    ("facebook.com", "/tr"),
    ("google-analytics.com", "/"),
    ("mailfoogae.appspot.com", "/"),
    ("mailtrack.io", "/"),
    ("t.yesware.com", "/"),
];

/// Paths that mail services count opens at, on whichever domain their customers use.
const PATHS: &[&str] = &["/wf/open", "/track/open", "/open.aspx", "/e3t/cto/", "/trackingpixel"];

/// `html` (as the sanitizer writes it) without its trackers, and how many there were.
pub fn remove(html: &str) -> (String, usize) {
    let mut out = String::with_capacity(html.len());
    let (mut rest, mut found) = (html, 0);
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        // CSS isn't markup: a "<" in it starts no tag.
        let end = if rest.starts_with("<style") { rest.find("</style").unwrap_or(rest.len()) } else { tag_end(rest) };
        let tag = &rest[..end];
        match tag.strip_prefix("<img ").and_then(without_tracker) {
            Some(img) => {
                found += 1;
                out.push_str(&img);
            }
            None => out.push_str(tag),
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    (out, found)
}

/// Where the tag `s` starts with ends: a ">" in an attribute's value isn't it.
fn tag_end(s: &str) -> usize {
    let mut quoted = false;
    for (i, b) in s.bytes().enumerate() {
        match b {
            b'"' => quoted = !quoted,
            b'>' if !quoted => return i + 1,
            _ => {}
        }
    }
    s.len()
}

/// The <img> with these attributes, showing nothing, if it's a tracker.
fn without_tracker(attributes: &str) -> Option<String> {
    let mut attrs: Vec<(&str, &str)> = Vec::new();
    let mut rest = attributes;
    while let Some((name, after)) = rest.split_once("=\"") {
        let (value, after) = after.split_once('"')?;
        attrs.push((name.trim(), value));
        rest = after;
    }
    let of = |name: &str| attrs.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
    // An address may be only in srcset; a picture that's in the message is no tracker.
    let from_web = |v: &str| crate::mime::web_address(&v.to_ascii_lowercase());
    let src = of("src").filter(|v| from_web(v)).or_else(|| of("srcset").filter(|v| from_web(v)))?;
    if !(unseen(of("width"), of("height"), of("style")) || counts_opens(src)) {
        return None;
    }
    let mut img = format!("<img src=\"{EMPTY}\"");
    for (name, value) in attrs.iter().filter(|(n, _)| !matches!(*n, "src" | "srcset")) {
        img += &format!(" {name}=\"{value}\"");
    }
    Some(img + ">")
}

/// Declared at most `UNSEEN` wide and high (what `style` says goes before the attributes).
fn unseen(width: Option<&str>, height: Option<&str>, style: Option<&str>) -> bool {
    let style = style.unwrap_or_default().to_ascii_lowercase();
    let in_style = |name: &str| {
        let value = style.split(';').filter_map(|d| d.split_once(':')).filter(|(n, _)| n.trim() == name).map(|(_, v)| v).last();
        value.map(|v| v.trim().trim_end_matches("!important").trim_end())
    };
    let tiny = |v: Option<&str>| {
        let v = v.unwrap_or_default().trim();
        v.strip_suffix("px").unwrap_or(v).trim_end().parse::<f32>().is_ok_and(|n| (0.0..=UNSEEN).contains(&n))
    };
    let small = |name: &str, attribute: Option<&str>| tiny(in_style(&format!("max-{name}"))) || tiny(in_style(name).or(attribute));
    small("width", width) && small("height", height)
}

/// Whether a picture's address is one that counts opens.
fn counts_opens(url: &str) -> bool {
    let url: String = url.chars().filter(|c| *c > ' ').map(|c| if c == '\\' { '/' } else { c.to_ascii_lowercase() }).collect();
    let Some((_, address)) = url.split_once("//") else { return false };
    let (host, path) = address.split_at(address.find(['/', '?', '#']).unwrap_or(address.len()));
    let host = host.rsplit('@').next().unwrap_or(host).split(':').next().unwrap_or(host);
    // (The start of a path is whole words: /tr is, /travel isn't.)
    let starts = |p: &str| path.strip_prefix(p).is_some_and(|r| p.ends_with('/') || !r.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    PATHS.iter().any(|p| starts(p))
        || SERVICES.iter().any(|(h, p)| host.strip_suffix(h).is_some_and(|sub| sub.is_empty() || sub.ends_with('.')) && (*p == "/" || starts(p)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cleaned(html: &str) -> (String, usize) {
        remove(&crate::mime::sanitize_html(html, &Default::default()))
    }

    #[test]
    fn trackers_never_load() {
        for html in [
            r#"<img src="https://news.example.com/o?id=1" width="1" height="1">"#,
            r#"<img src="https://news.example.com/o?id=1" width=0 height=0 alt="a > b">"#,
            r#"<img src=" HTTPS://news.example.com/o" style="width:1px !important; height: 1px">"#,
            r#"<img src="https://news.example.com/o" width="600" height="400" style="max-width:1px;max-height:1px">"#,
            r#"<img srcset="https://news.example.com/o 1x" width="1px" height="1px">"#,
            r#"<img src="https://news.example.com/ga/open?id=1" width="3" height="2">"#,
            r#"<img src="https://links.example.com/wf/open?upn=abc" alt="">"#,
            r#"<img src="https://links.example.com/track/open.php?u=1">"#,
            r#"<img src="https://x.r.us-east-1.awstrack.me/I0/abc">"#,
            r#"<img src="https://www.facebook.com/tr?id=1">"#,
        ] {
            let (out, n) = cleaned(html);
            assert!(n == 1 && !out.contains("example.com") && !out.contains("awstrack") && !out.contains("facebook"), "{html}\n{out}");
            assert!(out.contains(EMPTY), "its place is kept: {out}");
        }
    }

    #[test]
    fn other_pictures_and_text_stay_as_they_are() {
        for html in [
            r#"<img src="https://news.example.com/photo.jpg" width="600" height="400">"#,
            r#"<img src="https://news.example.com/line.gif" width="600" height="1">"#,
            r#"<img src="https://news.example.com/photo.jpg">"#,
            r#"<img src="https://news.example.com/photo.jpg" width="1" height="1" style="width:300px;height:200px">"#,
            r#"<img src="https://www.facebook.com/travel.png"><img src="https://notmailtrack.io/a.png">"#,
            r#"<img src="https://news.example.com/open.png?u=/wf/open">"#,
            // In the message itself: nothing to fetch.
            r#"<img src="data:image/gif;base64,AA" width="1" height="1">"#,
            r#"<style>p > a{color:red}</style><p title="&lt;img src=x&gt;">1 &lt; 2 <a href="https://links.example.com/wf/open">x</a></p>"#,
        ] {
            let clean = crate::mime::sanitize_html(html, &Default::default());
            assert_eq!(remove(&clean), (clean.clone(), 0), "{html}");
        }
    }

    #[test]
    fn a_message_with_only_a_tracker_has_no_pictures_to_load() {
        let mail = |img: &str| format!("From: News <news@example.org>\r\nSubject: Hi\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello</p>{img}\r\n");
        let of = |img: &str| crate::mime::render(1, mail(img).as_bytes(), 0).unwrap();
        let pixel = r#"<img src="https://news.example.org/o" width="1" height="1">"#;
        let d = of(pixel);
        assert_eq!((d.trackers, d.has_remote_content), (1, false));
        let d = of(&format!(r#"<img src="https://news.example.org/photo.jpg">{pixel}"#));
        assert_eq!((d.trackers, d.has_remote_content), (1, true));
        assert!(d.html.unwrap().contains("photo.jpg"));
    }
}
