//! Meeting invitations in mail (iMIP, RFC 6047): what a `text/calendar` part says, for the card
//! over a message, and the reply that accepts or declines it. Only the mail side: nothing is
//! kept in a calendar here, and the .ics opens in the system's calendar app.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Weekday};
use serde::{Deserialize, Serialize};

use crate::model::Addr;

/// More than any invitation needs; past it, it isn't read.
const MAX_BYTES: usize = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InviteKind {
    /// An invitation, or a change to one: can be answered.
    Request,
    /// The organizer called it off.
    Cancel,
    /// Somebody's answer to an invitation of the user's.
    Reply,
    /// An event sent for information: nothing to answer.
    Event,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InviteAnswer {
    Accepted,
    Tentative,
    Declined,
}

impl InviteAnswer {
    fn partstat(self) -> &'static str {
        match self {
            Self::Accepted => "ACCEPTED",
            Self::Tentative => "TENTATIVE",
            Self::Declined => "DECLINED",
        }
    }
    fn parse(s: &str) -> Option<Self> {
        [Self::Accepted, Self::Tentative, Self::Declined].into_iter().find(|a| a.partstat().eq_ignore_ascii_case(s))
    }
}

/// When it starts or ends: a day (`date`, for a whole-day event: the last one, for its end), a
/// moment (`at`, Unix seconds), or a time whose zone the invitation doesn't explain (`local`
/// "2026-12-24T10:00", with the zone's name in `zone`; no zone: the same time wherever one is).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteTime {
    pub date: Option<String>,
    pub at: Option<i64>,
    pub local: Option<String>,
    pub zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Guest {
    pub name: Option<String>,
    pub addr: String,
    /// What they answered, as the organizer had it (in a reply: what they answer).
    pub answer: Option<InviteAnswer>,
    pub optional: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub kind: InviteKind,
    pub summary: String,
    pub start: Option<InviteTime>,
    pub end: Option<InviteTime>,
    pub location: Option<String>,
    pub organizer: Option<Addr>,
    pub guests: Vec<Guest>,
    /// How often it repeats: "daily", "weekly", "monthly" or "yearly".
    pub repeats: Option<String>,
    /// One time of an event that repeats, not all of them.
    pub one_of_series: bool,
    /// The user can answer it: a request to be answered, not their own.
    pub answerable: bool,
    /// What the user answered (from the reply in Sent).
    pub answered: Option<InviteAnswer>,
    #[serde(skip)]
    source: Source,
}

/// What a reply repeats, so the organizer's calendar finds the event.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Source {
    uid: String,
    sequence: Option<String>,
    /// The organizer's line as written, with its parameters.
    organizer: String,
    recurrence: Option<InviteTime>,
}

struct Line {
    name: String,
    params: Vec<(String, String)>,
    value: String,
    raw: String,
}

impl Line {
    fn param(&self, name: &str) -> Option<&str> {
        self.params.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
}

/// Lines longer than 75 bytes go on in the next one, after a space or tab.
fn unfold(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in text.split('\n') {
        let l = l.strip_suffix('\r').unwrap_or(l);
        match (l.strip_prefix([' ', '\t']), out.last_mut()) {
            (Some(rest), Some(last)) => last.push_str(rest),
            _ if l.is_empty() => {}
            _ => out.push(l.to_string()),
        }
    }
    // (A stray control character has no place in a line, nor in a reply that repeats it.)
    for l in &mut out {
        l.retain(|c| !c.is_control() || c == '\t');
    }
    out
}

fn line(raw: &str) -> Option<Line> {
    // The value starts at the first colon outside quotes; parameters are between semicolons.
    let mut quoted = false;
    let mut cuts = Vec::new();
    let mut colon = None;
    for (i, c) in raw.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ';' if !quoted => cuts.push(i),
            ':' if !quoted => {
                colon = Some(i);
                break;
            }
            _ => {}
        }
    }
    let colon = colon?;
    cuts.push(colon);
    let name = raw[..cuts[0]].trim().to_ascii_uppercase();
    let params = cuts
        .windows(2)
        .filter_map(|w| raw[w[0] + 1..w[1]].split_once('='))
        .map(|(n, v)| (n.trim().to_ascii_uppercase(), v.trim().trim_matches('"').to_string()))
        .collect();
    Some(Line { name, params, value: raw[colon + 1..].to_string(), raw: raw.to_string() })
}

fn text(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    let mut it = v.chars();
    while let Some(c) = it.next() {
        match c {
            '\\' => match it.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(x) => out.push(x),
                None => {}
            },
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

fn escaped(v: &str) -> String {
    v.replace('\\', "\\\\").replace(';', "\\;").replace(',', "\\,").replace("\r\n", "\\n").replace(['\n', '\r'], "\\n")
}

fn address(v: &str) -> Option<String> {
    let v = v.trim();
    let a = match v.get(..7) {
        Some(p) if p.eq_ignore_ascii_case("mailto:") => &v[7..],
        _ => v,
    };
    let ok = a.contains('@') && !a.chars().any(|c| c.is_whitespace() || c.is_control() || "<>,;\"".contains(c));
    ok.then(|| a.to_string())
}

// ------------------------------------------------------------- times

/// One of a time zone's two (or more) offsets, and when it comes in.
struct Observance {
    start: NaiveDateTime,
    from: i64,
    to: i64,
    rule: Option<Vec<(String, String)>>,
    dates: Vec<NaiveDateTime>,
}

fn stamp(v: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(v.trim().trim_end_matches(['Z', 'z']), "%Y%m%dT%H%M%S").ok()
}

fn day(v: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(v.trim().get(..8)?, "%Y%m%d").ok()
}

/// "+0530", "-0800", "+053000" as seconds.
fn offset(v: &str) -> Option<i64> {
    let v = v.trim();
    let sign = if v.starts_with('-') { -1 } else { 1 };
    let d = v.trim_start_matches(['+', '-']);
    let n = |r: std::ops::Range<usize>| d.get(r).and_then(|x| x.parse::<i64>().ok());
    Some(sign * (n(0..2)? * 3600 + n(2..4)? * 60 + n(4..6).unwrap_or(0)))
}

fn rule(v: &str) -> Vec<(String, String)> {
    v.split(';').filter_map(|p| p.split_once('=')).map(|(a, b)| (a.trim().to_ascii_uppercase(), b.trim().to_ascii_uppercase())).collect()
}

fn weekday(v: &str) -> Option<Weekday> {
    Some(match v {
        "MO" => Weekday::Mon,
        "TU" => Weekday::Tue,
        "WE" => Weekday::Wed,
        "TH" => Weekday::Thu,
        "FR" => Weekday::Fri,
        "SA" => Weekday::Sat,
        "SU" => Weekday::Sun,
        _ => return None,
    })
}

impl Observance {
    /// The day it comes in, in `year`, by its yearly rule (BYMONTH with BYDAY=2SU or -1SU, or with
    /// the days of the month it may fall on).
    fn day_in(&self, year: i32) -> Option<NaiveDate> {
        let rule = self.rule.as_ref()?;
        let get = |k: &str| rule.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        let month = get("BYMONTH").and_then(|m| m.parse().ok()).unwrap_or(self.start.month());
        let days: Vec<NaiveDate> = (1..=31).filter_map(|d| NaiveDate::from_ymd_opt(year, month, d)).collect();
        let among: Option<Vec<u32>> = get("BYMONTHDAY").map(|v| v.split(',').filter_map(|d| d.parse().ok()).collect());
        let Some(by) = get("BYDAY") else {
            let d = among.and_then(|a| a.first().copied()).unwrap_or(self.start.day());
            return NaiveDate::from_ymd_opt(year, month, d);
        };
        let (nth, name) = by.split_at_checked(by.len().checked_sub(2)?)?;
        let wd = weekday(name)?;
        let mut on: Vec<NaiveDate> = days.into_iter().filter(|d| d.weekday() == wd).collect();
        if let Some(a) = among {
            on.retain(|d| a.contains(&d.day()));
        }
        match nth.parse::<i32>().unwrap_or(1) {
            n if n > 0 => on.get(n as usize - 1).copied(),
            n => on.len().checked_sub(n.unsigned_abs() as usize).map(|i| on[i]),
        }
    }

    /// The last time it came in at or before `at` (both as the clock there says).
    fn last_before(&self, at: NaiveDateTime) -> Option<NaiveDateTime> {
        let until = self.rule.as_ref().and_then(|r| r.iter().find(|(n, _)| n == "UNTIL")).and_then(|(_, v)| day(v));
        let by_rule = [at.year(), at.year() - 1, until.map_or(at.year(), |u| u.year()), until.map_or(at.year(), |u| u.year() - 1)]
            .into_iter()
            .filter(|_| self.rule.is_some())
            .filter_map(|y| self.day_in(y))
            .filter(|d| until.is_none_or(|u| *d <= u))
            .map(|d| d.and_time(self.start.time()));
        std::iter::once(self.start).chain(self.dates.iter().copied()).chain(by_rule).filter(|t| *t <= at && *t >= self.start).max()
    }
}

/// `at` in a zone, as Unix seconds.
fn moment(zone: &[Observance], at: NaiveDateTime) -> Option<i64> {
    let now = zone.iter().filter_map(|o| o.last_before(at).map(|t| (t, o.to))).max_by_key(|(t, _)| *t);
    // Before any of them came in: what the first of them changed from.
    let secs = now.map(|(_, to)| to).or_else(|| zone.iter().min_by_key(|o| o.start).map(|o| o.from))?;
    Some(at.and_utc().timestamp() - secs)
}

type Zones = Vec<(String, Vec<Observance>)>;

fn time(l: &Line, zones: &Zones) -> Option<InviteTime> {
    if l.param("VALUE").is_some_and(|v| v.eq_ignore_ascii_case("DATE")) || l.value.trim().len() == 8 {
        return Some(InviteTime { date: Some(day(&l.value)?.to_string()), ..Default::default() });
    }
    let at = stamp(&l.value)?;
    if l.value.trim().ends_with(['Z', 'z']) {
        return Some(InviteTime { at: Some(at.and_utc().timestamp()), ..Default::default() });
    }
    let zone = l.param("TZID");
    if let Some(at) = zone.and_then(|z| zones.iter().find(|(id, _)| id == z)).and_then(|(_, o)| moment(o, at)) {
        return Some(InviteTime { at: Some(at), ..Default::default() });
    }
    Some(InviteTime { local: Some(at.format("%Y-%m-%dT%H:%M").to_string()), zone: zone.map(str::to_string), ..Default::default() })
}

/// "PT1H30M", "P1D", "P2W" as seconds.
fn duration(v: &str) -> Option<i64> {
    let v = v.trim().trim_start_matches('+').strip_prefix('P')?;
    let mut n = String::new();
    let mut total = 0i64;
    for c in v.chars() {
        let unit = match c {
            '0'..='9' if n.len() < 9 => {
                n.push(c);
                continue;
            }
            'T' => continue,
            'W' => 604_800,
            'D' => 86_400,
            'H' => 3600,
            'M' => 60,
            'S' => 1,
            _ => return None,
        };
        total += n.parse::<i64>().ok()? * unit;
        n.clear();
    }
    Some(total)
}

fn later(t: &InviteTime, secs: i64) -> Option<InviteTime> {
    let mut out = t.clone();
    if let Some(at) = t.at {
        out.at = at.checked_add(secs);
    } else if let Some(l) = &t.local {
        let at = NaiveDateTime::parse_from_str(l, "%Y-%m-%dT%H:%M").ok()?;
        out.local = Some(at.checked_add_signed(Duration::try_seconds(secs)?)?.format("%Y-%m-%dT%H:%M").to_string());
    } else {
        // Whole days: its last one.
        let d = NaiveDate::parse_from_str(t.date.as_ref()?, "%Y-%m-%d").ok()?;
        out.date = Some(d.checked_add_signed(Duration::try_days((secs / 86_400 - 1).max(0))?)?.to_string());
    }
    Some(out)
}

// ------------------------------------------------------------- reading

/// What an .ics says, or None when it isn't an event.
pub fn parse(ics: &str) -> Option<Invite> {
    if ics.len() > MAX_BYTES {
        return None;
    }
    let lines: Vec<Line> = unfold(ics.trim_start_matches('\u{feff}')).iter().filter_map(|l| line(l)).collect();
    let mut method = None;
    let mut zones: Zones = Vec::new();
    let mut events: Vec<Vec<&Line>> = Vec::new();
    let mut open: Vec<String> = Vec::new();
    for l in &lines {
        match l.name.as_str() {
            "BEGIN" => {
                let what = l.value.trim().to_ascii_uppercase();
                match what.as_str() {
                    "VEVENT" => events.push(Vec::new()),
                    "VTIMEZONE" => zones.push((String::new(), Vec::new())),
                    "STANDARD" | "DAYLIGHT" => {
                        if let Some((_, o)) = zones.last_mut() {
                            o.push(Observance { start: NaiveDateTime::MIN, from: 0, to: 0, rule: None, dates: Vec::new() });
                        }
                    }
                    _ => {}
                }
                open.push(what);
            }
            "END" => {
                open.pop();
            }
            name => match open.last().map(String::as_str) {
                Some("VCALENDAR") if name == "METHOD" => method = Some(l.value.trim().to_ascii_uppercase()),
                Some("VTIMEZONE") if name == "TZID" => {
                    if let Some(z) = zones.last_mut() {
                        z.0 = l.value.trim().to_string();
                    }
                }
                Some("STANDARD" | "DAYLIGHT") => {
                    if let Some(o) = zones.last_mut().and_then(|(_, o)| o.last_mut()) {
                        match name {
                            "DTSTART" => o.start = stamp(&l.value).unwrap_or(o.start),
                            "TZOFFSETFROM" => o.from = offset(&l.value).unwrap_or(0),
                            "TZOFFSETTO" => o.to = offset(&l.value).unwrap_or(0),
                            "RRULE" => o.rule = Some(rule(&l.value)),
                            "RDATE" => o.dates.extend(l.value.split(',').filter_map(stamp)),
                            _ => {}
                        }
                    }
                }
                // (Not an alarm's inside it.)
                Some("VEVENT") => {
                    if let Some(e) = events.last_mut() {
                        e.push(l);
                    }
                }
                _ => {}
            },
        }
    }
    // The event itself, rather than one changed time of it sent along.
    let has = |e: &[&Line], n: &str| e.iter().any(|l| l.name == n);
    let ev = events.iter().find(|e| !has(e, "RECURRENCE-ID")).or(events.first())?;
    let get = |n: &str| ev.iter().find(|l| l.name == n).copied();
    let words = |n: &str| get(n).map(|l| text(&l.value)).filter(|v| !v.is_empty());

    let start = get("DTSTART").and_then(|l| time(l, &zones));
    let end = match (get("DTEND").and_then(|l| time(l, &zones)), &start) {
        // (A whole-day event's end is the day after its last.)
        (Some(InviteTime { date: Some(d), .. }), Some(s)) => {
            let last = NaiveDate::parse_from_str(&d, "%Y-%m-%d").ok().and_then(|d| d.pred_opt()).map(|d| d.to_string());
            last.max(s.date.clone()).map(|d| InviteTime { date: Some(d), ..Default::default() })
        }
        (Some(e), _) => Some(e),
        (None, Some(s)) => get("DURATION").and_then(|l| duration(&l.value)).and_then(|d| later(s, d)),
        _ => None,
    };
    let named = |l: &Line| l.param("CN").map(str::trim).filter(|n| !n.is_empty() && !n.contains('@')).map(str::to_string);
    let organizer_line = get("ORGANIZER");
    let organizer = organizer_line.and_then(|l| Some(Addr { name: named(l), addr: address(&l.value)? }));
    let guests: Vec<Guest> = ev
        .iter()
        .filter(|l| l.name == "ATTENDEE")
        // Rooms and equipment aren't people.
        .filter(|l| !l.param("CUTYPE").is_some_and(|c| c.eq_ignore_ascii_case("ROOM") || c.eq_ignore_ascii_case("RESOURCE")))
        .filter_map(|l| {
            Some(Guest {
                name: named(l),
                addr: address(&l.value)?,
                answer: l.param("PARTSTAT").and_then(InviteAnswer::parse),
                optional: l.param("ROLE").is_some_and(|r| r.eq_ignore_ascii_case("OPT-PARTICIPANT")),
            })
        })
        .collect();
    let canceled = get("STATUS").is_some_and(|l| l.value.trim().eq_ignore_ascii_case("CANCELLED"));
    let kind = match method.as_deref() {
        Some("CANCEL") => InviteKind::Cancel,
        _ if canceled => InviteKind::Cancel,
        Some("REPLY") => InviteKind::Reply,
        Some("REQUEST") => InviteKind::Request,
        _ => InviteKind::Event,
    };
    let repeats = get("RRULE")
        .and_then(|l| rule(&l.value).into_iter().find(|(n, _)| n == "FREQ"))
        .map(|(_, v)| v.to_ascii_lowercase())
        .filter(|v| ["daily", "weekly", "monthly", "yearly"].contains(&v.as_str()));
    let uid = get("UID").map(|l| l.value.trim().to_string()).unwrap_or_default();
    Some(Invite {
        kind,
        summary: words("SUMMARY").unwrap_or_default(),
        answerable: kind == InviteKind::Request && organizer.is_some() && !uid.is_empty(),
        source: Source {
            uid,
            sequence: get("SEQUENCE").map(|l| l.value.trim().to_string()).filter(|v| v.parse::<u32>().is_ok()),
            organizer: organizer_line.map(|l| l.raw.clone()).unwrap_or_default(),
            recurrence: get("RECURRENCE-ID").and_then(|l| time(l, &zones)),
        },
        start,
        end,
        location: words("LOCATION"),
        organizer,
        guests,
        repeats,
        one_of_series: get("RECURRENCE-ID").is_some(),
        answered: None,
    })
}

/// The invitation in a stored message: its `text/calendar` part, or an attached .ics.
pub fn of_message(raw: &[u8]) -> Option<Invite> {
    use mail_parser::MimeHeaders;
    let msg = mail_parser::MessageParser::default().parse(raw)?;
    msg.parts
        .iter()
        .filter(|p| {
            p.content_type().is_some_and(|c| {
                let sub = c.subtype().unwrap_or_default();
                (c.ctype().eq_ignore_ascii_case("text") && sub.eq_ignore_ascii_case("calendar"))
                    || (c.ctype().eq_ignore_ascii_case("application") && sub.eq_ignore_ascii_case("ics"))
            }) || p.attachment_name().is_some_and(|n| n.to_ascii_lowercase().ends_with(".ics"))
        })
        .find_map(|p| parse(&String::from_utf8_lossy(p.contents())))
}

/// What a message of the user's answers to `to`, when it's a reply to that invitation.
pub fn answer_in(raw: &[u8], to: &Invite) -> Option<InviteAnswer> {
    let reply = of_message(raw).filter(|r| r.kind == InviteKind::Reply)?;
    (reply.source.uid == to.source.uid && reply.source.recurrence == to.source.recurrence).then_some(())?;
    reply.guests.first()?.answer
}

// ------------------------------------------------------------- answering

/// A line of at most 75 bytes, the rest on the next ones, after a space.
fn folded(l: &str) -> String {
    let mut out = String::new();
    let mut room = 75;
    for c in l.chars() {
        if c.len_utf8() > room {
            out.push_str("\r\n ");
            room = 74;
        }
        room -= c.len_utf8();
        out.push(c);
    }
    out + "\r\n"
}

fn time_line(name: &str, t: &InviteTime) -> Option<String> {
    if let Some(d) = &t.date {
        return Some(format!("{name};VALUE=DATE:{}", d.replace('-', "")));
    }
    if let Some(at) = t.at {
        return Some(format!("{name}:{}", DateTime::from_timestamp(at, 0)?.format("%Y%m%dT%H%M%SZ")));
    }
    // (With a zone this reply doesn't explain, it's left out: the organizer has it by its UID.)
    let at = NaiveDateTime::parse_from_str(t.local.as_ref()?, "%Y-%m-%dT%H:%M").ok()?;
    t.zone.is_none().then(|| format!("{name}:{}", at.format("%Y%m%dT%H%M%S")))
}

impl Invite {
    /// What `addrs` (the user's) answered, as the organizer had it when sending this.
    pub fn answer_of(&self, addrs: &[String]) -> Option<InviteAnswer> {
        self.guests.iter().find(|g| addrs.iter().any(|a| a.eq_ignore_ascii_case(&g.addr))).and_then(|g| g.answer)
    }

    /// The reply (iTIP, RFC 5546) that gives `me`'s answer, for the organizer's calendar.
    pub fn reply(&self, me: &Addr, answer: InviteAnswer, now: i64) -> String {
        let mut lines: Vec<String> = ["BEGIN:VCALENDAR", "PRODID:-//Email//Email//EN", "VERSION:2.0", "METHOD:REPLY", "BEGIN:VEVENT"].map(String::from).to_vec();
        lines.push(format!("UID:{}", self.source.uid));
        lines.extend(self.source.recurrence.as_ref().and_then(|t| time_line("RECURRENCE-ID", t)));
        lines.extend(self.source.sequence.as_ref().map(|s| format!("SEQUENCE:{s}")));
        lines.push(format!("DTSTAMP:{}", DateTime::from_timestamp(now, 0).unwrap_or_default().format("%Y%m%dT%H%M%SZ")));
        lines.extend(self.start.as_ref().and_then(|t| time_line("DTSTART", t)));
        if let Some(end) = &self.end {
            // (Back to the day after the last.)
            let end = match end.date.as_ref().and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()).and_then(|d| d.succ_opt()) {
                Some(d) => InviteTime { date: Some(d.to_string()), ..Default::default() },
                None => end.clone(),
            };
            lines.extend(time_line("DTEND", &end));
        }
        lines.push(self.source.organizer.clone());
        // (A name can't hold a quote or a line break there.)
        let cn = me.name.as_deref().map(|n| n.replace(|c: char| c == '"' || c.is_control(), "")).filter(|n| !n.trim().is_empty());
        let cn = cn.map(|n| format!(";CN=\"{}\"", n.trim())).unwrap_or_default();
        lines.push(format!("ATTENDEE;PARTSTAT={}{cn}:mailto:{}", answer.partstat(), me.addr));
        if !self.summary.is_empty() {
            lines.push(format!("SUMMARY:{}", escaped(&self.summary)));
        }
        lines.extend(["END:VEVENT", "END:VCALENDAR"].map(String::from));
        lines.iter().map(|l| folded(l)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As Exchange sends one: its own zone names, explained by the zone it carries.
    const EXCHANGE: &str = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Eastern Standard Time\r\n\
BEGIN:STANDARD\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nRRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11\r\nEND:STANDARD\r\n\
BEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nRRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n\
BEGIN:VEVENT\r\nORGANIZER;CN=Jane Doe:mailto:jane@example.com\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=John Doe:mailto:john.doe\r\n @example.com\r\n\
ATTENDEE;CUTYPE=ROOM;CN=Room 4:mailto:room4@example.com\r\nATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED;CN=\"Doe, Jim: Sales\":MAILTO:jim@example.com\r\n\
UID:040000008200E00074C5B7101A82E008\r\nSUMMARY;LANGUAGE=en-US:Roadmap\\, part 2\r\nDTSTART;TZID=Eastern Standard Time:20261224T100000\r\nDTEND;TZID=Eastern Standard Time:20261224T110000\r\n\
LOCATION:Room 4\\; upstairs\r\nSEQUENCE:3\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nBEGIN:VALARM\r\nSUMMARY:Reminder\r\nDTSTART:20200101T000000Z\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    fn at(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp()
    }

    #[test]
    fn reads_an_invitation() {
        let i = parse(EXCHANGE).unwrap();
        assert_eq!((i.kind, i.answerable), (InviteKind::Request, true));
        assert_eq!(i.summary, "Roadmap, part 2", "not its alarm's");
        assert_eq!(i.location.as_deref(), Some("Room 4; upstairs"));
        assert_eq!(i.organizer, Some(Addr { name: Some("Jane Doe".into()), addr: "jane@example.com".into() }));
        assert_eq!(i.guests.iter().map(|g| g.addr.as_str()).collect::<Vec<_>>(), ["john.doe@example.com", "jim@example.com"], "folded lines joined, no rooms");
        assert_eq!(i.guests[1], Guest { name: Some("Doe, Jim: Sales".into()), addr: "jim@example.com".into(), answer: Some(InviteAnswer::Accepted), optional: true });
        assert_eq!(i.guests[0].answer, None);
        assert_eq!(i.repeats.as_deref(), Some("weekly"));
        assert_eq!(i.start.unwrap().at, Some(at("2026-12-24T10:00:00-05:00")));
        assert_eq!(i.end.unwrap().at, Some(at("2026-12-24T11:00:00-05:00")));
        assert!(parse("Hello").is_none() && parse("BEGIN:VCALENDAR\nBEGIN:VTODO\nEND:VTODO\nEND:VCALENDAR").is_none());
    }

    #[test]
    fn times_follow_the_zones_own_rules() {
        let start = |ics: String| parse(&ics).unwrap().start.unwrap();
        let on = |d: &str| start(EXCHANGE.replace("20261224T100000", d)).at.unwrap();
        // Summer time, and the days it changes on: March 8 and November 1, at 2.
        assert_eq!(on("20260701T100000"), at("2026-07-01T10:00:00-04:00"));
        assert_eq!(on("20260308T013000"), at("2026-03-08T01:30:00-05:00"));
        assert_eq!(on("20260308T033000"), at("2026-03-08T03:30:00-04:00"));
        assert_eq!(on("20261101T100000"), at("2026-11-01T10:00:00-05:00"));
        assert_eq!(on("20260115T100000"), at("2026-01-15T10:00:00-05:00"), "since last year's November");
        // The last Sunday, south of the equator's order, and a zone that never changes.
        let zone = |rules: &str| format!("BEGIN:VCALENDAR\nMETHOD:REQUEST\nBEGIN:VTIMEZONE\nTZID:Z\n{rules}END:VTIMEZONE\nBEGIN:VEVENT\nUID:1\nDTSTART;TZID=Z:20261030T090000\nEND:VEVENT\nEND:VCALENDAR\n");
        let berlin = "BEGIN:DAYLIGHT\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0200\nDTSTART:19700329T020000\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\nEND:DAYLIGHT\nBEGIN:STANDARD\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0100\nDTSTART:19701025T030000\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\nEND:STANDARD\n";
        assert_eq!(start(zone(berlin)).at, Some(at("2026-10-30T09:00:00+01:00")));
        let sydney = "BEGIN:STANDARD\nTZOFFSETFROM:+1100\nTZOFFSETTO:+1000\nDTSTART:20080406T030000\nRRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU\nEND:STANDARD\nBEGIN:DAYLIGHT\nTZOFFSETFROM:+1000\nTZOFFSETTO:+1100\nDTSTART:20081005T020000\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU\nEND:DAYLIGHT\n";
        assert_eq!(start(zone(sydney)).at, Some(at("2026-10-30T09:00:00+11:00")));
        assert_eq!(start(zone("BEGIN:STANDARD\nTZOFFSETFROM:+0530\nTZOFFSETTO:+0530\nDTSTART:19700101T000000\nEND:STANDARD\n")).at, Some(at("2026-10-30T09:00:00+05:30")));
        // A zone it names but doesn't explain, and none at all: as written.
        let bare = start("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=Europe/Berlin:20261030T090000\nEND:VEVENT\nEND:VCALENDAR".into());
        assert_eq!((bare.at, bare.local.as_deref(), bare.zone.as_deref()), (None, Some("2026-10-30T09:00"), Some("Europe/Berlin")));
    }

    #[test]
    fn whole_days_and_durations() {
        let e = |l: &str| parse(&format!("BEGIN:VCALENDAR\nMETHOD:PUBLISH\nBEGIN:VEVENT\nUID:1\n{l}\nEND:VEVENT\nEND:VCALENDAR")).unwrap();
        let days = e("DTSTART;VALUE=DATE:20261224\nDTEND;VALUE=DATE:20261227");
        assert_eq!((days.kind, days.answerable), (InviteKind::Event, false));
        assert_eq!((days.start.unwrap().date.unwrap(), days.end.unwrap().date.unwrap()), ("2026-12-24".into(), "2026-12-26".into()), "through its last day");
        assert_eq!(e("DTSTART;VALUE=DATE:20261224\nDURATION:P2D").end.unwrap().date.as_deref(), Some("2026-12-25"));
        assert_eq!(e("DTSTART:20261224T150000Z\nDURATION:PT1H30M").end.unwrap().at, Some(at("2026-12-24T16:30:00Z")));
        assert_eq!(e("DTSTART:20261224T230000\nDURATION:PT2H").end.unwrap().local.as_deref(), Some("2026-12-25T01:00"));
    }

    #[test]
    fn a_reply_names_the_event_and_the_answer() {
        let i = parse(EXCHANGE).unwrap();
        let me = Addr { name: Some("John \"JD\" Doe".into()), addr: "john.doe@example.com".into() };
        let ics = i.reply(&me, InviteAnswer::Tentative, at("2026-12-22T12:00:00Z"));
        assert!(ics.split("\r\n").all(|l| l.len() <= 75), "{ics}");
        for l in ["METHOD:REPLY", "UID:040000008200E00074C5B7101A82E008", "SEQUENCE:3", "DTSTAMP:20261222T120000Z", "DTSTART:20261224T150000Z", "DTEND:20261224T160000Z", "ORGANIZER;CN=Jane Doe:mailto:jane@example.com", "SUMMARY:Roadmap\\, part 2"] {
            assert!(ics.contains(&format!("{l}\r\n")), "{l} in {ics}");
        }
        let back = parse(&ics).unwrap();
        assert_eq!(back.kind, InviteKind::Reply);
        assert_eq!(back.guests, [Guest { name: Some("John JD Doe".into()), addr: me.addr.clone(), answer: Some(InviteAnswer::Tentative), optional: false }]);
        // One time of a series: that one, at its moment.
        let one = parse(&EXCHANGE.replace("SEQUENCE:3", "RECURRENCE-ID;TZID=Eastern Standard Time:20261231T100000\r\nSEQUENCE:3")).unwrap();
        assert!(one.one_of_series);
        assert!(one.reply(&me, InviteAnswer::Declined, 0).contains("RECURRENCE-ID:20261231T150000Z\r\n"));
        // A line of the organizer's own can't add others to the reply.
        let odd = parse(&EXCHANGE.replace("SEQUENCE:3", "SEQUENCE:3 x")).unwrap();
        assert!(!odd.reply(&me, InviteAnswer::Accepted, 0).contains("SEQUENCE"));
    }

    #[test]
    fn a_canceled_event_and_an_answer() {
        assert_eq!(parse(&EXCHANGE.replace("METHOD:REQUEST", "METHOD:CANCEL")).unwrap().kind, InviteKind::Cancel);
        assert_eq!(parse(&EXCHANGE.replace("SEQUENCE:3", "STATUS:CANCELLED")).unwrap().kind, InviteKind::Cancel);
        let no_organizer = EXCHANGE.replace("ORGANIZER;CN=Jane Doe:mailto:jane@example.com\r\n", "");
        assert!(!parse(&no_organizer).unwrap().answerable, "nobody to answer");
    }
}
