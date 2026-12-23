//! Outlook contacts, two ways: a Microsoft account's contacts in the address book, kept in step
//! through Microsoft Graph by the same sync as Google's (`gcontacts::sync`, whose rules it
//! follows). What's Outlook's own is here: how a contact there and a card here become each other,
//! and how its changes are read.
//!
//! - Outlook has room for three addresses and five numbers (a mobile, two at work, two at home;
//!   `too_many`). A number keeps its kind; a new one takes the kind of the one it replaces.
//! - An update sends only the fields that differ, so what the app doesn't show stays as it was.
//! - Contacts can be in folders, each with its own list of changes: the sync token is a delta link
//!   for each folder. Folders Outlook fills by itself are left out.
//! - Categories are the contact's groups (`category/{name}`).
//! - It has a sign-in of its own (`oauth::Session::contacts`), so a refusal doesn't touch the mail.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::addressbook::Card;
use crate::gcontacts::{CATEGORY, ContactGroup, Day, Details, Labeled, ListPage, PeopleApi, PeopleError};
use crate::store::Store;

const FIELDS: &str = "changeKey,displayName,givenName,middleName,surname,fileAs,nickName,companyName,jobTitle,department,\
emailAddresses,mobilePhone,businessPhones,homePhones,personalNotes,categories,birthday,homeAddress,businessAddress,otherAddress,\
spouseName,children,manager,assistantName,imAddresses,businessHomePage";

const MAX_EMAILS: usize = 3;
const MAX_PHONES: usize = 5;

/// Why Outlook can't keep a card, if it can't.
pub fn too_many(card: &Card) -> Option<&'static str> {
    let card = card.clone().cleaned();
    if card.emails.len() > MAX_EMAILS {
        Some("Outlook has room for three email addresses in a contact. Remove one, or save it on this computer instead.")
    } else if card.phones.len() > MAX_PHONES {
        Some("Outlook has room for five phone numbers in a contact. Remove one, or save it on this computer instead.")
    } else if ROOM.iter().any(|(k, most)| card.phone_labels.iter().filter(|l| Kind::of(l) == Some(*k)).count() > *most) {
        Some("Outlook has room for one mobile number, two work numbers and two home numbers in a contact. Give one of them another label.")
    } else {
        None
    }
}

/// How many numbers of each kind.
const ROOM: [(Kind, usize); 3] = [(Kind::Mobile, 1), (Kind::Work, 2), (Kind::Home, 2)];

// ------------------------------------------------------------- mapping

fn text(c: &Value, key: &str) -> String {
    c[key].as_str().unwrap_or("").replace("\r\n", "\n").trim().to_string()
}

fn texts(c: &Value, key: &str) -> Vec<String> {
    c[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

fn name_of(c: &Value) -> String {
    let shown = text(c, "displayName");
    if !shown.is_empty() {
        return shown;
    }
    ["givenName", "middleName", "surname"].iter().map(|k| text(c, k)).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// An address mail can go to: Exchange also keeps its own kind for colleagues (`/o=…`).
fn is_address(e: &Value) -> bool {
    e["address"].as_str().is_some_and(|a| a.contains('@'))
}

fn emails(c: &Value) -> Vec<String> {
    c["emailAddresses"].as_array().into_iter().flatten().filter(|e| is_address(e)).map(|e| text(e, "address")).collect()
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Mobile,
    Work,
    Home,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Kind::Mobile => "mobile",
            Kind::Work => "work",
            Kind::Home => "home",
        }
    }
    fn of(label: &str) -> Option<Kind> {
        ROOM.map(|r| r.0).into_iter().find(|k| k.label() == label)
    }
}

/// As `gcontacts::labels_there`: Outlook's addresses have none.
pub fn labels_there(c: &Value) -> (Vec<(String, String)>, Vec<(String, String)>) {
    (Vec::new(), phones(c).into_iter().map(|(k, p)| (p, k.label().to_string())).collect())
}

fn phones(c: &Value) -> Vec<(Kind, String)> {
    let mobile = Some(text(c, "mobilePhone")).filter(|m| !m.is_empty()).map(|m| (Kind::Mobile, m));
    mobile
        .into_iter()
        .chain(texts(c, "businessPhones").into_iter().map(|p| (Kind::Work, p)))
        .chain(texts(c, "homePhones").into_iter().map(|p| (Kind::Home, p)))
        .collect()
}

pub fn card_from_contact(c: &Value, account_id: i64) -> Card {
    let name = name_of(c);
    let (first, last) = crate::gcontacts::name_parts(&name, [text(c, "givenName"), text(c, "middleName")], text(c, "surname"));
    Card {
        id: 0,
        name,
        first,
        last,
        emails: emails(c),
        phones: phones(c).into_iter().map(|(_, p)| p).collect(),
        email_labels: vec![String::new(); emails(c).len()],
        phone_labels: phones(c).into_iter().map(|(k, _)| k.label().into()).collect(),
        company: text(c, "companyName"),
        notes: text(c, "personalNotes"),
        google: Some(account_id),
        groups: crate::gcontacts::groups_of(c),
    }
    .cleaned()
}

/// The kind each number gets: the one it's labeled here, else its own, else that of a number it
/// takes the place of, else the first with room.
fn placed(old: &[(Kind, String)], wanted: &[String], labels: &[String]) -> Vec<(Kind, String)> {
    let mut free: Vec<Option<&(Kind, String)>> = old.iter().map(Some).collect();
    let mut out: Vec<(Option<Kind>, &String)> = wanted
        .iter()
        .map(|w| {
            let had = free.iter_mut().find(|o| o.is_some_and(|o| o.1 == *w)).and_then(Option::take);
            (had.map(|o| o.0), w)
        })
        .collect();
    let mut left = free.into_iter().flatten().map(|l| l.0).collect::<Vec<_>>().into_iter();
    if labels.is_empty() {
        for o in out.iter_mut().filter(|o| o.0.is_none()) {
            o.0 = left.next();
        }
    } else {
        for (i, o) in out.iter_mut().enumerate() {
            o.0 = labels.get(i).and_then(|l| Kind::of(l));
        }
    }
    for i in 0..out.len() {
        if out[i].0.is_none() {
            let n = |k: Kind| out.iter().filter(|o| o.0 == Some(k)).count();
            let kind = if n(Kind::Mobile) == 0 {
                Kind::Mobile
            } else if n(Kind::Work) < 2 {
                Kind::Work
            } else {
                Kind::Home
            };
            out[i].0 = Some(kind);
        }
    }
    out.into_iter().map(|(k, w)| (k.unwrap_or(Kind::Home), w.clone())).collect()
}

/// The fields to send for a card: those that differ from the contact as last seen (`raw`, empty
/// for a new one).
pub fn contact_from_card(raw: &Value, card: &Card) -> Value {
    let card = card.clone().cleaned();
    let was = card_from_contact(raw, 0);
    let mut out = serde_json::Map::new();
    // (Null empties a field.)
    let or_null = |s: &str| if s.is_empty() { Value::Null } else { json!(s) };
    if (&card.name, &card.first, &card.last) != (&was.name, &was.first, &was.last) {
        // How Outlook sorts it, or it stays under the old name.
        let file_as = if card.first.is_empty() || card.last.is_empty() { card.name.clone() } else { format!("{}, {}", card.last, card.first) };
        out.insert("displayName".into(), or_null(&card.name));
        out.insert("surname".into(), or_null(&card.last));
        out.insert("fileAs".into(), or_null(&file_as));
        // The first name as Outlook has it, and its middle name, unless it was changed.
        if card.first != was.first || text(raw, "givenName").is_empty() {
            out.insert("givenName".into(), or_null(&card.first));
            if !text(raw, "middleName").is_empty() {
                out.insert("middleName".into(), Value::Null);
            }
        }
    }
    if card.emails != was.emails {
        let old: Vec<Value> = raw["emailAddresses"].as_array().cloned().unwrap_or_default();
        let list = card.emails.iter().map(|w| {
            let name = old.iter().find(|e| text(e, "address").eq_ignore_ascii_case(w)).map(|e| text(e, "name")).filter(|n| !n.is_empty());
            json!({ "address": w, "name": name.unwrap_or_else(|| if card.name.is_empty() { w.clone() } else { card.name.clone() }) })
        });
        let own = old.iter().filter(|e| !is_address(e)).cloned();
        out.insert("emailAddresses".into(), Value::Array(list.chain(own).take(MAX_EMAILS).collect()));
    }
    if card.phones != was.phones || (!card.phone_labels.is_empty() && card.phone_labels != was.phone_labels) {
        let list = placed(&phones(raw), &card.phones, &card.phone_labels);
        let of = |k: Kind| list.iter().filter(|p| p.0 == k).map(|p| p.1.clone()).collect::<Vec<_>>();
        let mobile = of(Kind::Mobile).into_iter().next().unwrap_or_default();
        if mobile != text(raw, "mobilePhone") {
            out.insert("mobilePhone".into(), or_null(&mobile));
        }
        for (key, kind) in [("businessPhones", Kind::Work), ("homePhones", Kind::Home)] {
            if of(kind) != texts(raw, key) {
                out.insert(key.into(), json!(of(kind)));
            }
        }
    }
    if card.company != was.company {
        out.insert("companyName".into(), or_null(&card.company));
    }
    if card.notes != was.notes {
        out.insert("personalNotes".into(), json!(card.notes));
    }
    // Renaming apart, Outlook may work the shown name out again: said each time.
    if !out.is_empty() && !card.name.is_empty() {
        out.insert("displayName".into(), json!(card.name));
    }
    Value::Object(out)
}

/// A postal address in lines, as its country writes it (near enough: the post code before the
/// city, but after the state).
fn address(a: &Value) -> String {
    let (city, state, code) = (text(a, "city"), text(a, "state"), text(a, "postalCode"));
    let joined = |parts: &[&String], by: &str| parts.iter().filter(|s| !s.is_empty()).map(|s| s.as_str()).collect::<Vec<_>>().join(by);
    let town = if state.is_empty() { joined(&[&code, &city], " ") } else { joined(&[&city, &joined(&[&state, &code], " ")], ", ") };
    joined(&[&text(a, "street"), &town, &text(a, "countryOrRegion")], "\n")
}

/// "1990-05-14T…" (Outlook keeps one without a year as in 1604).
fn day(s: &str) -> Option<Day> {
    let mut parts = s.get(..10)?.split('-').map(|p| p.parse::<i64>().ok());
    let (year, month, day) = (parts.next()??, parts.next()??, parts.next()??);
    ((1..=12).contains(&month) && (1..=31).contains(&day)).then_some(Day { year: Some(year).filter(|y| *y > 1604), month, day })
}

/// What a contact has besides the fields the address book shows itself. `personal`: an account
/// of Outlook.com's, not an organization's (whose contacts are at another address).
pub fn details(c: &Value, personal: bool) -> Details {
    let one = |key: &str, label: &str| Some(text(c, key)).filter(|v| !v.is_empty()).map(|value| Labeled { value, label: label.into() });
    Details {
        photo: None,
        title: text(c, "jobTitle"),
        department: text(c, "department"),
        nicknames: one("nickName", "").into_iter().map(|l| l.value).collect(),
        addresses: [("businessAddress", "Work"), ("homeAddress", "Home"), ("otherAddress", "")]
            .into_iter()
            .map(|(key, label)| Labeled { value: address(&c[key]), label: label.into() })
            .filter(|a| !a.value.is_empty())
            .collect(),
        birthday: c["birthday"].as_str().and_then(day),
        events: Vec::new(),
        websites: one("businessHomePage", "Work").into_iter().collect(),
        relations: one("spouseName", "Spouse")
            .into_iter()
            .chain(texts(c, "children").into_iter().map(|value| Labeled { value, label: "Child".into() }))
            .chain(one("manager", "Manager"))
            .chain(one("assistantName", "Assistant"))
            .collect(),
        chat: texts(c, "imAddresses").into_iter().map(|value| Labeled { value, label: String::new() }).collect(),
        link: Some(if personal { "https://outlook.live.com/people/" } else { "https://outlook.office.com/people/" }.into()),
    }
}

/// Which version of a contact its picture was fetched for (Outlook doesn't say whether there is
/// one): asked again once the contact has changed.
pub fn photo_version(c: &Value) -> Option<String> {
    Some(format!("outlook:{}", c["changeKey"].as_str()?))
}

// ------------------------------------------------------------- Outlook, through Graph

/// One request to Graph (a mailbox in memory in the tests).
#[allow(async_fn_in_trait)]
pub trait Calls {
    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value>;
    async fn put_jpeg(&self, path: &str, jpeg: &[u8]) -> Result<()>;
}

impl Calls for crate::graph::Graph {
    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        crate::graph::Graph::call(self, method, path, body).await
    }
    async fn put_jpeg(&self, path: &str, jpeg: &[u8]) -> Result<()> {
        self.request("PUT", path, Some(("image/jpeg", jpeg)), &Default::default()).await.map(|_| ())
    }
}

pub struct OutlookApi<C>(pub C);

/// The folder every contact is in unless it was put in another, by the name Graph takes for its id.
const DEFAULT_FOLDER: &str = "contacts";

/// Folders Outlook and Skype or Teams fill by themselves (by their names in English, as Exchange makes them).
const NOT_THE_USERS: &[&str] = &[
    "recipient cache",
    "gal contacts",
    "organizational contacts",
    "peoplecentricconversation buddies",
    "companies",
    "externalcontacts",
    "suggested contacts",
    "skype for business contacts",
    "lync contacts",
];

/// Where reading the folders is: a page of `ListPage::next_page`.
#[derive(Serialize, Deserialize)]
struct At {
    folder: String,
    path: String,
    /// Still to read, each from its delta link or (None) whole.
    todo: Vec<(String, Option<String>)>,
    /// Read: each one's new delta link.
    done: BTreeMap<String, String>,
}

fn id(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

fn contact_path(resource: &str) -> String {
    format!("/v1.0/me/contacts/{}", id(resource))
}

pub fn photo_path(resource: &str) -> String {
    format!("{}/photo/$value", contact_path(resource))
}

fn whole(folder: &str) -> String {
    format!("/v1.0/me/contactFolders/{}/contacts/delta?$select={FIELDS}", id(folder))
}

fn here(link: &Value) -> Option<String> {
    link.as_str().map(|u| u.strip_prefix("https://graph.microsoft.com").unwrap_or(u).to_string())
}

fn failed(e: anyhow::Error) -> PeopleError {
    if e.downcast_ref::<crate::graph::DeltaExpired>().is_some() {
        PeopleError::ExpiredSyncToken
    } else if e.downcast_ref::<crate::graph::GraphGone>().is_some() {
        PeopleError::NotFound
    } else if let Some(s) = e.downcast_ref::<crate::oauth::SignInNeeded>() {
        PeopleError::SignIn(s.0.clone())
    } else if e.downcast_ref::<crate::graph::GraphRejected>().is_some() {
        PeopleError::Refused(format!("{e:#}"))
    } else {
        PeopleError::Other(e)
    }
}

impl<C: Calls> OutlookApi<C> {
    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, PeopleError> {
        self.0.call(method, path, body).await.map_err(failed)
    }

    /// The folders the user's contacts are in, those in other folders too.
    async fn folders(&self) -> Result<Vec<String>, PeopleError> {
        let mut out = vec![DEFAULT_FOLDER.to_string()];
        let mut inside = vec!["/v1.0/me/contactFolders?$select=id,displayName".to_string()];
        while let Some(path) = inside.pop() {
            let v = self.call("GET", &path, None).await?;
            for f in v["value"].as_array().into_iter().flatten() {
                let Some(fid) = f["id"].as_str() else { continue };
                if NOT_THE_USERS.contains(&text(f, "displayName").to_lowercase().as_str()) || out.iter().any(|o| o == fid) {
                    continue;
                }
                out.push(fid.to_string());
                inside.push(format!("/v1.0/me/contactFolders/{}/childFolders?$select=id,displayName", id(fid)));
            }
            inside.extend(here(&v["@odata.nextLink"]));
        }
        Ok(out)
    }
}

impl<C: Calls> PeopleApi for OutlookApi<C> {
    fn service(&self) -> &'static str {
        "Outlook"
    }
    fn fields(&self) -> &'static str {
        FIELDS
    }
    fn card(&self, p: &Value, account_id: i64) -> Card {
        card_from_contact(p, account_id)
    }
    fn to_create(&self, raw: &Value, card: &Card) -> Value {
        let mut c = contact_from_card(&json!({}), card);
        if raw["categories"].as_array().is_some_and(|a| !a.is_empty()) {
            c["categories"] = raw["categories"].clone();
        }
        c
    }
    fn to_update(&self, raw: &Value, card: &Card) -> Value {
        json!({ "changeKey": raw["changeKey"], "fields": contact_from_card(raw, card) })
    }
    fn resource(&self, p: &Value) -> Option<String> {
        p["id"].as_str().map(str::to_string)
    }
    fn etag(&self, p: &Value) -> Option<String> {
        p["changeKey"].as_str().map(str::to_string)
    }
    fn photo_version(&self, p: &Value) -> String {
        photo_version(p).unwrap_or_default()
    }
    fn deleted(&self, p: &Value) -> bool {
        !p["@removed"].is_null()
    }
    /// A change may come with only the fields that changed: put over the contact as last seen.
    fn merged(&self, old: &Value, new: &Value) -> Value {
        match (old.as_object(), new.as_object()) {
            (Some(o), Some(n)) => Value::Object(o.iter().chain(n.iter()).map(|(k, v)| (k.clone(), v.clone())).collect()),
            _ => new.clone(),
        }
    }

    async fn list(&self, sync_token: Option<&str>, page: Option<&str>) -> Result<ListPage, PeopleError> {
        let mut at: At = match page {
            Some(p) => serde_json::from_str(p).map_err(|e| anyhow!("reading Outlook's contacts: {e}"))?,
            None => {
                let mut links: BTreeMap<String, String> = sync_token.and_then(|t| serde_json::from_str(t).ok()).unwrap_or_default();
                let folders = self.folders().await?;
                // A folder gone takes its contacts with it, and nothing says so: all read again.
                if sync_token.is_some() && (links.is_empty() || links.keys().any(|k| !folders.contains(k))) {
                    return Err(PeopleError::ExpiredSyncToken);
                }
                let mut todo: Vec<(String, Option<String>)> = folders.into_iter().rev().map(|f| (f.clone(), links.remove(&f))).collect();
                let (folder, link) = todo.pop().ok_or_else(|| anyhow!("no contact folders"))?;
                At { path: link.unwrap_or_else(|| whole(&folder)), folder, todo, done: BTreeMap::new() }
            }
        };
        let v = match self.call("GET", &at.path, None).await {
            // Where the default folder doesn't go by that name.
            Err(PeopleError::NotFound | PeopleError::Refused(_) | PeopleError::Other(_)) if at.path == whole(DEFAULT_FOLDER) => {
                self.call("GET", &format!("/v1.0/me/contacts/delta?$select={FIELDS}"), None).await?
            }
            r => r?,
        };
        let people = v["value"].as_array().cloned().unwrap_or_default();
        if let Some(next) = here(&v["@odata.nextLink"]) {
            at.path = next;
        } else {
            let link = here(&v["@odata.deltaLink"]).ok_or_else(|| anyhow!("Outlook's list of contacts ended early"))?;
            at.done.insert(at.folder.clone(), link);
            let Some((folder, link)) = at.todo.pop() else {
                return Ok(ListPage { people, next_page: None, next_sync_token: Some(json!(at.done).to_string()) });
            };
            at.path = link.unwrap_or_else(|| whole(&folder));
            at.folder = folder;
        }
        Ok(ListPage { people, next_page: Some(json!(at).to_string()), next_sync_token: None })
    }

    async fn get(&self, resource: &str) -> Result<Value, PeopleError> {
        self.call("GET", &format!("{}?$select={FIELDS}", contact_path(resource)), None).await
    }

    async fn create(&self, person: &Value) -> Result<Value, PeopleError> {
        self.call("POST", "/v1.0/me/contacts", Some(person)).await
    }

    async fn update(&self, resource: &str, person: &Value) -> Result<Value, PeopleError> {
        let now = self.get(resource).await?;
        if now["changeKey"] != person["changeKey"] {
            return Err(PeopleError::Conflict);
        }
        let fields = &person["fields"];
        // Changed and changed back: nothing to send.
        if fields.as_object().is_none_or(|f| f.is_empty()) {
            return Ok(now);
        }
        self.call("PATCH", &contact_path(resource), Some(fields)).await
    }

    async fn delete(&self, resource: &str) -> Result<(), PeopleError> {
        self.call("DELETE", &contact_path(resource), None).await.map(|_| ())
    }

    async fn set_photo(&self, resource: &str, jpeg: Option<&[u8]>) -> Result<Value, PeopleError> {
        let Some(jpeg) = jpeg else { return Err(PeopleError::Refused("Outlook doesn't let other apps take a contact's picture away.".into())) };
        self.0.put_jpeg(&photo_path(resource), jpeg).await.map_err(failed)?;
        self.get(resource).await
    }

    /// The categories its contacts are in: Outlook's whole list is mostly for mail.
    async fn contact_groups(&self, store: &Store, account_id: i64) -> Result<Vec<ContactGroup>, PeopleError> {
        let mut names = BTreeSet::new();
        for l in store.card_links(account_id)? {
            let raw: Value = l.raw.as_deref().and_then(|r| serde_json::from_str(r).ok()).unwrap_or_default();
            names.extend(texts(&raw, "categories").into_iter().map(|n| (n.to_lowercase(), n)));
        }
        Ok(names.into_iter().map(|(_, name)| ContactGroup { resource: format!("{CATEGORY}{name}"), name }).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gcontacts::{self, SyncReport};
    use crate::model::{AuthKind, Provider};
    use std::cell::{Cell, RefCell};

    /// A mailbox's contacts, in memory: folders, a log of changes for the delta links, and pages of two.
    #[derive(Default)]
    struct Mailbox {
        /// (id, name, parent)
        folders: RefCell<Vec<(String, String, Option<String>)>>,
        /// By id: the folder it's in, and the contact.
        contacts: RefCell<BTreeMap<String, (String, Value)>>,
        /// (folder, contact id), in order: a delta link is a place in it.
        log: RefCell<Vec<(String, String)>>,
        made: Cell<u32>,
        expired: Cell<bool>,
        /// The default folder isn't known by its name.
        unnamed: Cell<bool>,
        sent: RefCell<Vec<(String, Value)>>,
    }

    impl Mailbox {
        fn stamp(&self) -> u32 {
            self.made.set(self.made.get() + 1);
            self.made.get()
        }
        fn put(&self, folder: &str, cid: &str, c: Value) {
            let mut c = c;
            c["id"] = json!(cid);
            c["changeKey"] = json!(format!("k{}", self.stamp()));
            self.contacts.borrow_mut().insert(cid.into(), (folder.into(), c));
            self.log.borrow_mut().push((folder.into(), cid.into()));
        }
        fn add(&self, folder: &str, c: Value) -> String {
            let cid = format!("AAk={}", self.stamp());
            self.put(folder, &cid, c);
            cid
        }
        fn edit(&self, cid: &str, fields: Value) {
            let (folder, mut c) = self.contacts.borrow()[cid].clone();
            for (k, v) in fields.as_object().unwrap() {
                c[k] = v.clone();
            }
            self.put(&folder, cid, c);
        }
        fn remove(&self, cid: &str) {
            let (folder, _) = self.contacts.borrow_mut().remove(cid).unwrap();
            self.log.borrow_mut().push((folder, cid.into()));
        }
        fn get(&self, cid: &str) -> Value {
            self.contacts.borrow()[cid].1.clone()
        }
        fn delta(&self, folder: &str, query: &str) -> Value {
            let base = format!("https://graph.microsoft.com/v1.0/me/contactFolders/{}/contacts/delta", id(folder));
            let log = self.log.borrow();
            let n = |key: &str| query.split('&').find_map(|q| q.strip_prefix(key)).map(|v| v.parse::<usize>().unwrap());
            let (since, skip) = (n("since="), n("skip=").unwrap_or(0));
            let mut ids: Vec<&String> = log.iter().skip(since.unwrap_or(0)).filter(|(f, _)| f == folder).map(|(_, c)| c).collect();
            ids.sort();
            ids.dedup();
            let contacts = self.contacts.borrow();
            let all: Vec<Value> = ids
                .into_iter()
                .filter_map(|c| match contacts.get(c) {
                    Some((f, v)) if f == folder => Some(v.clone()),
                    _ => since.map(|_| json!({ "id": c, "@removed": { "reason": "deleted" } })),
                })
                .collect();
            let page: Vec<Value> = all.iter().skip(skip).take(2).cloned().collect();
            if skip + 2 < all.len() {
                let since = since.map(|s| format!("since={s}&")).unwrap_or_default();
                json!({ "value": page, "@odata.nextLink": format!("{base}?{since}skip={}", skip + 2) })
            } else {
                json!({ "value": page, "@odata.deltaLink": format!("{base}?since={}", log.len()) })
            }
        }
    }

    impl Calls for &Mailbox {
        async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
            let gone = || anyhow::Error::new(crate::graph::GraphRejected("no such item".into())).context(crate::graph::GraphGone);
            let (path, query) = path.split_once('?').unwrap_or((path, ""));
            let parts: Vec<String> = path
                .trim_start_matches("/v1.0/me/")
                .split('/')
                .map(|p| form_urlencoded::parse(format!("x={p}").as_bytes()).next().unwrap().1.into_owned())
                .collect();
            let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
            let inside = |parent: Option<&str>| {
                let list: Vec<Value> = self
                    .folders
                    .borrow()
                    .iter()
                    .filter(|f| f.2.as_deref() == parent)
                    .map(|f| json!({ "id": f.0, "displayName": f.1 }))
                    .collect();
                json!({ "value": list })
            };
            match (method, parts.as_slice()) {
                ("GET", ["contactFolders"]) => Ok(inside(None)),
                ("GET", ["contactFolders", f, "childFolders"]) => Ok(inside(Some(f))),
                ("GET", ["contactFolders", f, "contacts", "delta"]) => {
                    if self.expired.get() && query.starts_with("since") {
                        return Err(crate::graph::DeltaExpired.into());
                    }
                    if self.unnamed.get() && *f == "contacts" && query.starts_with("$select") {
                        return Err(gone());
                    }
                    Ok(self.delta(f, query))
                }
                ("GET", ["contacts", "delta"]) => Ok(self.delta("contacts", query)),
                ("POST", ["contacts"]) => {
                    self.sent.borrow_mut().push(("POST".into(), body.unwrap().clone()));
                    Ok(self.get(&self.add("contacts", body.unwrap().clone())))
                }
                (_, ["contacts", c]) if !self.contacts.borrow().contains_key(*c) => Err(gone()),
                ("GET", ["contacts", c]) => Ok(self.get(c)),
                ("PATCH", ["contacts", c]) => {
                    self.sent.borrow_mut().push(("PATCH".into(), body.unwrap().clone()));
                    self.edit(c, body.unwrap().clone());
                    Ok(self.get(c))
                }
                ("DELETE", ["contacts", c]) => {
                    self.remove(c);
                    Ok(Value::Null)
                }
                other => panic!("{other:?}"),
            }
        }
        async fn put_jpeg(&self, path: &str, jpeg: &[u8]) -> Result<()> {
            let cid = path.strip_prefix("/v1.0/me/contacts/").and_then(|p| p.strip_suffix("/photo/$value")).unwrap().replace("%3D", "=");
            self.sent.borrow_mut().push(("PUT".into(), json!(jpeg.len())));
            self.edit(&cid, json!({}));
            Ok(())
        }
    }

    fn jane() -> Value {
        json!({
            "displayName": "Jane Doe", "givenName": "Jane", "surname": "Doe", "fileAs": "Doe, Jane", "companyName": "Example Inc.",
            "jobTitle": "Designer", "emailAddresses": [{ "name": "Jane D.", "address": "jane.doe@example.com" }],
            "mobilePhone": "555-0100", "businessPhones": ["555-0101"], "homePhones": [], "personalNotes": "Line one\r\nLine two",
            "categories": ["Friends"], "birthday": "1604-05-14T11:59:00Z",
            "homeAddress": { "street": "1 Main St", "city": "Portland", "state": "ME", "postalCode": "04101", "countryOrRegion": "USA" },
        })
    }

    fn setup(name: &str) -> (std::path::PathBuf, Store, i64) {
        let dir = std::env::temp_dir().join(format!("mail-core-oc-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("john.doe@example.com", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        store.set_account_auth(a.id, AuthKind::Microsoft).unwrap();
        store.set_google_link(a.id, "john.doe@example.com").unwrap();
        (dir, store, a.id)
    }
    fn sync(store: &Store, account: i64, m: &Mailbox) -> SyncReport {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        rt.block_on(gcontacts::sync(store, account, &OutlookApi(m), 100)).unwrap()
    }
    fn names(store: &Store) -> Vec<String> {
        let mut n: Vec<String> = store.cards().unwrap().into_iter().map(|c| c.name).collect();
        n.sort();
        n
    }
    /// The user's edit, as `Core::save_card` keeps it.
    fn change(store: &Store, name: &str, f: impl FnOnce(&mut Card)) {
        let mut c = store.cards().unwrap().into_iter().find(|c| c.name == name).unwrap();
        f(&mut c);
        let cid = store.save_card(c).unwrap();
        store.mark_card_edited(cid).unwrap();
    }

    #[test]
    fn contacts_of_every_folder_come_here_with_their_categories() {
        let (dir, store, a) = setup("read");
        let m = Mailbox::default();
        *m.folders.borrow_mut() = vec![
            ("f1".into(), "Club".into(), None),
            ("f2".into(), "Board".into(), Some("f1".into())),
            ("f3".into(), "Recipient Cache".into(), None),
        ];
        m.add("contacts", jane());
        for n in ["Ann Roe", "Bob Roe", "Cid Roe"] {
            m.add("contacts", json!({ "displayName": n }));
        }
        m.add("f1", json!({ "displayName": "Dan Roe", "categories": ["club", "Friends"] }));
        m.add("f2", json!({ "displayName": "Eve Roe" }));
        m.add("f3", json!({ "displayName": "Not kept by the user" }));
        let r = sync(&store, a, &m);
        assert_eq!((r.added, r.sent), (6, 0), "read only");
        assert_eq!(names(&store), ["Ann Roe", "Bob Roe", "Cid Roe", "Dan Roe", "Eve Roe", "Jane Doe"]);
        let link = store.google_link(a).unwrap().unwrap();
        assert_eq!(link.kind, gcontacts::LinkKind::Outlook);
        assert_eq!(link.groups.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["club", "Friends"]);
        let c = store.cards().unwrap().into_iter().find(|c| c.name == "Jane Doe").unwrap();
        assert_eq!((c.phones.join(" "), c.company.as_str(), c.notes.as_str()), ("555-0100 555-0101".into(), "Example Inc.", "Line one\nLine two"));
        assert_eq!(c.groups, ["category/Friends"]);
        assert_eq!(sync(&store, a, &m), SyncReport::default(), "nothing new");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn changes_moves_and_deletions_there_come_here() {
        let (dir, store, a) = setup("changes");
        let m = Mailbox::default();
        *m.folders.borrow_mut() = vec![("f1".into(), "Club".into(), None)];
        let j = m.add("contacts", jane());
        let bob = m.add("contacts", json!({ "displayName": "Bob Roe" }));
        m.add("f1", json!({ "displayName": "Dan Roe" }));
        sync(&store, a, &m);
        let before = store.cards().unwrap().into_iter().find(|c| c.name == "Jane Doe").unwrap().id;
        // Moved: gone from one folder's list, new in the other's.
        let (_, c) = m.contacts.borrow_mut().remove(&j).unwrap();
        m.log.borrow_mut().push(("contacts".into(), j.clone()));
        m.put("f1", &j, c);
        m.remove(&bob);
        let r = sync(&store, a, &m);
        assert_eq!((r.added, r.removed), (0, 1));
        assert_eq!(store.card(before).unwrap().unwrap().name, "Jane Doe", "the same card");
        // A folder deleted with what's in it: nothing says so, but they go.
        m.folders.borrow_mut().clear();
        assert_eq!(sync(&store, a, &m).removed, 2);
        assert!(names(&store).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_expired_link_or_an_unnamed_folder_reads_everything() {
        let (dir, store, a) = setup("expired");
        let m = Mailbox::default();
        m.unnamed.set(true);
        let j = m.add("contacts", jane());
        assert_eq!(sync(&store, a, &m).added, 1);
        m.remove(&j);
        m.add("contacts", json!({ "displayName": "Ann Roe" }));
        m.expired.set(true);
        let r = sync(&store, a, &m);
        assert_eq!((r.added, r.removed), (1, 1));
        assert_eq!(names(&store), ["Ann Roe"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_edit_here_sends_only_what_changed() {
        let (dir, store, a) = setup("edit");
        let m = Mailbox::default();
        let j = m.add("contacts", jane());
        sync(&store, a, &m);
        change(&store, "Jane Doe", |c| c.phones = vec!["555-0199".into(), "555-0101".into(), "555-0102".into()]);
        sync(&store, a, &m);
        let sent = m.sent.borrow().last().unwrap().1.clone();
        // The mobile's new number is the mobile's; the added one gets the first room there is.
        assert_eq!(sent, json!({ "displayName": "Jane Doe", "mobilePhone": "555-0199", "businessPhones": ["555-0101", "555-0102"] }));
        // Changed there meanwhile: theirs stays where it isn't ours.
        m.edit(&j, json!({ "jobTitle": "Head of Design" }));
        change(&store, "Jane Doe", |c| {
            c.name = "Jane Q. Roe".into();
            c.emails.push("jane.roe@example.net".into());
            c.company.clear();
        });
        sync(&store, a, &m);
        let c = m.get(&j);
        assert_eq!((c["givenName"].as_str(), c["surname"].as_str(), c["fileAs"].as_str()), (Some("Jane Q."), Some("Roe"), Some("Roe, Jane Q.")));
        assert_eq!((c["jobTitle"].as_str(), c["companyName"].as_str()), (Some("Head of Design"), None));
        assert_eq!(c["emailAddresses"][0]["name"], "Jane D.", "an address keeps its name");
        assert_eq!(c["emailAddresses"][1], json!({ "address": "jane.roe@example.net", "name": "Jane Q. Roe" }));
        assert_eq!(sync(&store, a, &m), SyncReport::default(), "and it doesn't echo");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pictures_chosen_here() {
        let (dir, store, a) = setup("photos");
        let m = Mailbox::default();
        let j = m.add("contacts", jane());
        sync(&store, a, &m);
        let id = store.cards().unwrap()[0].id;
        store.set_own_photo(id, Some(b"jpeg")).unwrap();
        assert_eq!(sync(&store, a, &m).sent, 1);
        assert_eq!(*m.sent.borrow(), [("PUT".to_string(), json!(4))]);
        // The contact's version once it has it: a later one there is asked for its picture.
        assert_eq!(store.own_photo(id).unwrap(), Some((b"jpeg".to_vec(), photo_version(&m.get(&j)))));
        assert_eq!(sync(&store, a, &m), SyncReport::default());
        use gcontacts::{LinkKind, PhotoEdits};
        assert_eq!(PhotoEdits::of(LinkKind::Outlook, "john.doe@example.com"), PhotoEdits::Change);
        assert_eq!(PhotoEdits::of(LinkKind::Outlook, "john.doe@outlook.com"), PhotoEdits::None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn made_and_deleted_here() {
        let (dir, store, a) = setup("made");
        let m = Mailbox::default();
        let j = m.add("contacts", jane());
        sync(&store, a, &m);
        let new = Card { name: "Ann Roe".into(), emails: vec!["ann@example.com".into()], google: Some(a), ..Default::default() };
        let cid = store.save_card(new).unwrap();
        store.save_card_link(&gcontacts::new_link(cid, a, &["category/Friends".into()])).unwrap();
        assert_eq!(store.card(cid).unwrap().unwrap().groups, ["category/Friends"], "there before it's sent");
        let old = store.cards().unwrap().into_iter().find(|c| c.name == "Jane Doe").unwrap().id;
        store.add_card_tombstone(a, &j).unwrap();
        store.delete_card(old).unwrap();
        assert_eq!(sync(&store, a, &m).sent, 2);
        let there: Vec<Value> = m.contacts.borrow().values().map(|c| c.1.clone()).collect();
        assert_eq!(there.len(), 1);
        assert_eq!((there[0]["displayName"].as_str(), there[0]["categories"][0].as_str()), (Some("Ann Roe"), Some("Friends")));
        assert_eq!(names(&store), ["Ann Roe"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_outlook_has_no_room_for() {
        let mut c = Card { emails: (0..3).map(|i| format!("a{i}@example.com")).collect(), ..Default::default() };
        assert_eq!(too_many(&c), None);
        c.emails.push(" ".into());
        c.emails.push("A1@example.com".into());
        assert_eq!(too_many(&c), None, "an empty line or a repeat isn't one more");
        c.emails.push("b@example.com".into());
        assert!(too_many(&c).unwrap().contains("three email addresses"));
        let c = Card { phones: (0..6).map(|i| format!("555-010{i}")).collect(), ..Default::default() };
        assert!(too_many(&c).unwrap().contains("five phone numbers"));
        let five = placed(&[], &c.phones[..5], &[]);
        assert_eq!(five.iter().map(|p| p.0).collect::<Vec<_>>(), [Kind::Mobile, Kind::Work, Kind::Work, Kind::Home, Kind::Home]);
    }

    #[test]
    fn labels_chosen_here() {
        let s = |l: &[&str]| l.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let mut c = card_from_contact(&jane(), 1);
        // Swapped, and one with a label Outlook doesn't have: where there's room.
        c.phone_labels = s(&["work", "mobile"]);
        let sent = contact_from_card(&jane(), &c);
        assert_eq!((&sent["mobilePhone"], &sent["businessPhones"]), (&json!("555-0101"), &json!(["555-0100"])));
        c.phones.push("555-0102".into());
        c.phone_labels = s(&["mobile", "work", "main"]);
        assert_eq!(contact_from_card(&jane(), &c)["businessPhones"], json!(["555-0101", "555-0102"]));
        assert_eq!(too_many(&c), None);
        c.phone_labels = s(&["mobile", "work", "mobile"]);
        assert!(too_many(&c).unwrap().contains("one mobile number"));
    }

    #[test]
    fn details_beyond_the_address_book() {
        let d = details(&jane(), true);
        assert_eq!(d.title, "Designer");
        assert_eq!(d.birthday, Some(Day { year: None, month: 5, day: 14 }));
        assert_eq!(d.addresses, [Labeled { value: "1 Main St\nPortland, ME 04101\nUSA".into(), label: "Home".into() }]);
        assert_eq!(card_from_contact(&jane(), 1).phone_labels, ["mobile", "work"]);
        assert_eq!(address(&json!({ "city": "Berlin", "postalCode": "10115" })), "10115 Berlin");
        // Exchange's own address for a colleague isn't one to write to, and stays there.
        let own = json!({ "displayName": "Bob", "emailAddresses": [{ "name": "Bob", "address": "/o=Example/cn=bob" }] });
        let mut c = card_from_contact(&own, 1);
        assert!(c.emails.is_empty());
        c.emails.push("bob@example.com".into());
        assert_eq!(contact_from_card(&own, &c)["emailAddresses"][1], own["emailAddresses"][0]);
    }
}
