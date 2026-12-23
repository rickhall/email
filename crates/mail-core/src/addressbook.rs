//! The address book: people the user keeps, with their addresses, phones, company and notes.
//! Kept here (mail.db), apart from the suggestions built from the mail (`contacts`); its people
//! come first in the composer's suggestions, under the names given here.

use serde::{Deserialize, Serialize};

use crate::model::Addr;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    /// 0 for one not saved yet.
    pub id: i64,
    /// The whole name, as it's shown: `first` and `last`, with what a service has around them
    /// ("Dr.", "Jr."). Worked out from them when they change (`with_name`).
    pub name: String,
    #[serde(default)]
    pub first: String,
    #[serde(default)]
    pub last: String,
    pub emails: Vec<String>,
    pub phones: Vec<String>,
    /// What each address and number is, at the same place in its list: Google's names for them
    /// ("work", "homeFax", or the user's own), "" for none. Empty: not said (what's known stays).
    #[serde(default)]
    pub email_labels: Vec<String>,
    #[serde(default)]
    pub phone_labels: Vec<String>,
    pub company: String,
    pub notes: String,
    /// A Google contact of this account (Google Contacts linked in Settings); None: kept only
    /// here. For a new card, the account to create it in.
    #[serde(default)]
    pub google: Option<i64>,
    /// A Google contact's groups (`contactGroups/…`, see `gcontacts::ContactGroup`), as last
    /// read from Google; changed there, not here. Kept only here: `local/…`
    /// (`Store::set_card_group`). Saving a card doesn't change them; a new one starts in them.
    #[serde(default)]
    pub groups: Vec<String>,
}

impl Card {
    /// Trimmed, empty entries and repeated addresses (any case) dropped.
    pub fn cleaned(mut self) -> Card {
        self.name = self.name.trim().to_string();
        self.first = self.first.trim().to_string();
        self.last = self.last.trim().to_string();
        self.company = self.company.trim().to_string();
        self.notes = self.notes.trim().to_string();
        let mut seen = std::collections::HashSet::new();
        for e in &mut self.emails {
            *e = e.trim().trim_start_matches("mailto:").to_string();
        }
        for p in &mut self.phones {
            *p = p.trim().to_string();
        }
        (self.emails, self.email_labels) = kept(self.emails, self.email_labels, |e| seen.insert(e.to_ascii_lowercase()));
        (self.phones, self.phone_labels) = kept(self.phones, self.phone_labels, |_| true);
        self
    }

    /// Where its labels aren't said: those `was` has for the same addresses and numbers.
    pub fn with_labels(mut self, was: &Card) -> Card {
        let from = |values: &[String], old: &[String], labels: &[String]| -> Vec<String> {
            values.iter().map(|v| old.iter().position(|o| o.eq_ignore_ascii_case(v)).and_then(|i| labels.get(i)).cloned().unwrap_or_default()).collect()
        };
        if self.email_labels.is_empty() {
            self.email_labels = from(&self.emails, &was.emails, &was.email_labels);
        }
        if self.phone_labels.is_empty() {
            self.phone_labels = from(&self.phones, &was.phones, &was.phone_labels);
        }
        self
    }

    /// Its whole name and its two parts made to agree, for saving over `was` (None: a new
    /// one): the parts say, unless only the whole name was given or changed.
    pub fn with_name(self, was: Option<&Card>) -> Card {
        let mut c = self.cleaned();
        let no_parts = c.first.is_empty() && c.last.is_empty();
        let whole_only = match was {
            None => no_parts,
            Some(w) => c.name != w.name && (no_parts || (c.first == w.first && c.last == w.last)),
        };
        if whole_only {
            (c.first, c.last) = split_name(&c.name);
        } else {
            match was {
                Some(w) if (&c.first, &c.last) != (&w.first, &w.last) && c.name == w.name => c.name = renamed(w, &c.first, &c.last),
                None if c.name.is_empty() => c.name = join_name(&c.first, &c.last),
                // (All of it given, as a service has it.)
                _ => {}
            }
        }
        c
    }

    /// What it's listed as: the name, else the company, else the first address.
    pub fn title(&self) -> &str {
        [self.name.as_str(), self.company.as_str()]
            .into_iter()
            .find(|s| !s.is_empty())
            .or_else(|| self.emails.first().map(String::as_str))
            .unwrap_or("")
    }
}

/// The values that aren't empty and pass `keep`, each with its label (none said: none).
fn kept(values: Vec<String>, labels: Vec<String>, mut keep: impl FnMut(&str) -> bool) -> (Vec<String>, Vec<String>) {
    let said = !labels.is_empty();
    let mut labels = labels.into_iter();
    let pairs = values.into_iter().map(|v| (v, labels.next().unwrap_or_default().trim().to_string()));
    let (values, labels): (Vec<_>, Vec<_>) = pairs.filter(|(v, _)| !v.is_empty() && keep(v)).unzip();
    (values, if said { labels } else { Vec::new() })
}

/// Follows a name without being one: "Jane Doe, PhD", "John Doe Jr.".
fn is_suffix(word: &str) -> bool {
    ["jr", "sr", "ii", "iii", "iv", "phd", "md", "dds", "esq", "cpa", "mba"].contains(&word.replace('.', "").to_lowercase().as_str())
}

/// Written in Chinese, Japanese or Korean: the last name first, with no space.
fn is_cjk(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}'))
}

/// A whole name as (first, last), as near as can be told: "Jane Q. Doe", or "Doe, Jane".
pub fn split_name(name: &str) -> (String, String) {
    let name = name.trim();
    if let Some((last, first)) = name.split_once(',')
        && !is_suffix(first.trim())
    {
        return (first.trim().to_string(), last.trim().to_string());
    }
    // (Its suffix stays with the last name.)
    let mut end = name.len();
    while let Some(at) = name[..end].trim_end().rfind(' ') {
        if !is_suffix(name[at..end].trim()) {
            return (name[..at].trim().to_string(), name[at..].trim().to_string());
        }
        end = at;
    }
    (name.to_string(), String::new())
}

pub fn join_name(first: &str, last: &str) -> String {
    if is_cjk(first) && is_cjk(last) {
        return format!("{last}{first}");
    }
    [first, last].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `was`'s whole name with other parts: what's around them ("Dr.", "Jr.") stays.
fn renamed(was: &Card, first: &str, last: &str) -> String {
    let (old, new) = (join_name(&was.first, &was.last), join_name(first, last));
    if old.is_empty() || new.is_empty() || !was.name.contains(&old) {
        return new;
    }
    was.name.replacen(&old, &new, 1)
}

/// The cards' addresses matching what's typed (the start of a name word, the company, or an
/// address), in the order of the cards' names; one per address, named as in the card.
pub fn suggest(cards: &[Card], query: &str, limit: usize) -> Vec<Addr> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let words = |s: &str| s.to_lowercase().split([' ', '.', '_', '-', '\'', '@']).any(|w| !w.is_empty() && w.starts_with(&q));
    let mut hits: Vec<(&Card, &String)> = Vec::new();
    for c in cards {
        let card_hit = c.name.to_lowercase().starts_with(&q) || words(&c.name) || words(&c.company) || (q.contains(' ') && c.name.to_lowercase().contains(&q));
        for e in &c.emails {
            if card_hit || e.to_lowercase().starts_with(&q) || words(e) {
                hits.push((c, e));
            }
        }
    }
    hits.sort_by(|a, b| a.0.title().to_lowercase().cmp(&b.0.title().to_lowercase()).then_with(|| a.1.cmp(b.1)));
    hits.into_iter()
        .take(limit)
        .map(|(c, e)| Addr { name: (!c.name.is_empty()).then(|| c.name.clone()), addr: e.clone() })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_stay_with_their_values() {
        let s = |l: &[&str]| l.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let c = Card {
            emails: s(&["", "a@example.com", "A@example.com", "b@example.com"]),
            email_labels: s(&["home", "work", "other"]),
            phones: s(&[" ", "555-0100"]),
            ..Default::default()
        }
        .cleaned();
        assert_eq!((c.emails.clone(), c.email_labels.clone()), (s(&["a@example.com", "b@example.com"]), s(&["work", ""])));
        assert!(c.phone_labels.is_empty(), "not said");
        // Not said: as they were, where the value is the same.
        let now = Card { emails: s(&["b@example.com", "A@EXAMPLE.com"]), ..Default::default() }.with_labels(&c);
        assert_eq!(now.email_labels, s(&["", "work"]));
    }

    fn card(name: &str, emails: &[&str], company: &str) -> Card {
        Card { name: name.into(), emails: emails.iter().map(|s| s.to_string()).collect(), company: company.into(), ..Default::default() }
    }

    #[test]
    fn suggestions_by_name_company_or_address() {
        let cards = [card("Åsa Berg", &["asa@x.example", "asa.berg@y.example"], "Acme"), card("Bob Ek", &["bob@acme.example"], "")];
        let got = |q: &str| suggest(&cards, q, 10).into_iter().map(|a| a.addr).collect::<Vec<_>>();
        assert_eq!(got("åsa"), ["asa.berg@y.example", "asa@x.example"]);
        assert_eq!(got("berg"), ["asa.berg@y.example", "asa@x.example"]);
        assert_eq!(got("acme"), ["bob@acme.example", "asa.berg@y.example", "asa@x.example"], "the address's domain, or the company (Å after B)");
        assert_eq!(got("bob"), ["bob@acme.example"]);
        assert!(got("zed").is_empty() && got(" ").is_empty());
        assert_eq!(suggest(&cards, "bob", 1)[0].name.as_deref(), Some("Bob Ek"));
    }

    #[test]
    fn first_and_last_names() {
        let split = |n: &str| split_name(n);
        let two = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(split("Jane Q. Doe"), two("Jane Q.", "Doe"));
        assert_eq!(split(" Doe, Jane "), two("Jane", "Doe"));
        assert_eq!(split("John Doe Jr."), two("John", "Doe Jr."));
        assert_eq!(split("Jane Doe, Ph.D."), two("Jane", "Doe, Ph.D."));
        assert_eq!(split("Jane"), two("Jane", ""));
        assert_eq!(split(""), two("", ""));
        assert_eq!(join_name("小明", "王"), "王小明");

        let named = |name: &str, first: &str, last: &str| Card { name: name.into(), first: first.into(), last: last.into(), ..Default::default() };
        let of = |c: Card| (c.name, c.first, c.last);
        let three = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        // New: from its parts, or only a whole name.
        assert_eq!(of(named("", "Jane", "van der Doe").with_name(None)), three("Jane van der Doe", "Jane", "van der Doe"));
        assert_eq!(of(named("Jane Doe", "", "").with_name(None)), three("Jane Doe", "Jane", "Doe"));
        // Changed: what a service has around them stays; the same parts leave it alone.
        let was = named("Dr. Jane Doe Jr.", "Jane", "Doe");
        assert_eq!(of(named("Dr. Jane Doe Jr.", "Jane", "Roe").with_name(Some(&was))), three("Dr. Jane Roe Jr.", "Jane", "Roe"));
        assert_eq!(of(was.clone().with_name(Some(&was))), three("Dr. Jane Doe Jr.", "Jane", "Doe"));
        assert_eq!(of(named("Ann Roe", "Jane", "Doe").with_name(Some(&was))), three("Ann Roe", "Ann", "Roe"), "only the whole name changed");
        assert_eq!(of(named("Dr. Jane Doe Jr.", "", "").with_name(Some(&was))), three("", "", ""), "both emptied");
    }

    #[test]
    fn cleaned_and_titled() {
        let c = card("  ", &[" a@x ", "A@X", "", "mailto:b@y"], " Co ").cleaned();
        assert_eq!(c.emails, ["a@x", "b@y"]);
        assert_eq!(c.title(), "Co");
    }
}
