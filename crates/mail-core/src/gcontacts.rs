//! Google Contacts, two ways: a Gmail (or Workspace) account's contacts in the address book,
//! kept in step with the Google People API.
//!
//! Signing in needs an OAuth client of the user's own (a Desktop app client in Google Cloud
//! Console; its ID and secret are kept in the keychain), then each account is connected with a
//! browser sign-in (its refresh token kept in the keychain too).
//!
//! What a sync does, and the rules that keep the user's real contacts safe:
//! - Send first: contacts deleted here (`card_tombstones`) are deleted there; contacts changed
//!   or made here (`card_links.dirty`) are updated or created there. Only the user's own edits
//!   mark a card changed; a sync never does, so nothing echoes back and forth. An update sends
//!   only the fields the app edits, rebuilt from the person as last seen, so types ("work",
//!   "mobile"), titles and everything else stay as they were. A conflict (changed there since)
//!   reads it again and sends ours on top once; gone there, the card stays here, unlinked.
//! - Then read: what changed there since the last sync (a sync token), or everything the first
//!   time (or when the token has expired, after 7 days). Nothing is applied until every page
//!   has arrived. A contact changed there replaces the card here, unless it was changed here
//!   too (ours goes next time). After a whole-list read, cards whose contact wasn't in it are
//!   deleted here: only then, and never ones changed here.
//! - The first sync only reads. Cards already in the address book stay local.
//! - Disconnecting (or removing the account) removes its cards here and changes nothing there.
//!
//! The sync itself is also Outlook's (`ocontacts`): what differs is in `PeopleApi`.

use std::collections::HashSet;

use anyhow::{Result, anyhow};
use serde::Serialize;
use serde_json::{Value, json};

use crate::addressbook::Card;
use crate::store::Store;

/// The fields a sync reads, and the ones an update replaces. The others are shown with the
/// contact (`details`), and edited in Google.
pub const PERSON_FIELDS: &str =
    "names,emailAddresses,phoneNumbers,organizations,biographies,metadata,photos,addresses,birthdays,events,urls,nicknames,relations,imClients,memberships";
pub const UPDATE_FIELDS: &str = "names,emailAddresses,phoneNumbers,organizations,biographies";

/// Google's sync token only works with the fields it was made for, so it's kept tagged with
/// them: after `PERSON_FIELDS` changes, the next sync reads everything again (and so has the
/// new fields for every contact).
fn tag_token(fields: &str, t: &str) -> String {
    format!("{fields}|{t}")
}
fn untag_token<'a>(fields: &str, t: &'a str) -> Option<&'a str> {
    t.strip_prefix(fields)?.strip_prefix('|')
}

// ------------------------------------------------------------- what else Google has

/// A value with Google's name for its kind ("Mobile", "Work"; empty if it has none).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Labeled {
    pub value: String,
    pub label: String,
}

/// A date as Google keeps it: the year may be missing (a birthday without one).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Day {
    pub year: Option<i64>,
    pub month: i64,
    pub day: i64,
}

/// A Google contact's details beyond what the address book edits, for showing with it.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    /// The picture, as a data: URL (`Core::contact_details` fetches it).
    pub photo: Option<String>,
    pub title: String,
    pub department: String,
    pub nicknames: Vec<String>,
    /// With their kinds; the addresses themselves are edited in the address book.
    /// Postal addresses, as Google formats them (lines).
    pub addresses: Vec<Labeled>,
    pub birthday: Option<Day>,
    /// Anniversaries and other dates.
    pub events: Vec<(Day, String)>,
    pub websites: Vec<Labeled>,
    /// Spouse, child…: the person's name and how they're related.
    pub relations: Vec<Labeled>,
    /// Chat accounts (Skype, …).
    pub chat: Vec<Labeled>,
    /// The contact in Google Contacts, to edit what's here.
    pub link: Option<String>,
}

fn labeled(p: &Value, field: &str, value_key: &str, label_keys: &[&str]) -> Vec<Labeled> {
    p.get(field)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|e| {
                    let value = e.get(value_key).and_then(Value::as_str)?.trim().to_string();
                    let label = label_keys.iter().find_map(|k| e.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())).unwrap_or("");
                    (!value.is_empty()).then(|| Labeled { value, label: label.to_string() })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn day(d: &Value) -> Option<Day> {
    let month = d.get("month")?.as_i64().filter(|m| (1..=12).contains(m))?;
    let day = d.get("day")?.as_i64().filter(|x| (1..=31).contains(x))?;
    Some(Day { year: d.get("year").and_then(Value::as_i64).filter(|y| *y > 0), month, day })
}

/// What a person (as last seen) has besides the fields the address book shows itself.
pub fn details(p: &Value) -> Details {
    let org = first(p, "organizations");
    Details {
        photo: None,
        title: text(org, "title"),
        department: text(org, "department"),
        nicknames: labeled(p, "nicknames", "value", &[]).into_iter().map(|l| l.value).collect(),
        addresses: labeled(p, "addresses", "formattedValue", &["formattedType", "type"]),
        birthday: p.get("birthdays").and_then(Value::as_array).and_then(|a| a.iter().find_map(|b| b.get("date").and_then(day))),
        events: p
            .get("events")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|e| {
                        let label = ["formattedType", "type"].iter().find_map(|k| e.get(*k).and_then(Value::as_str)).unwrap_or("").to_string();
                        Some((day(e.get("date")?)?, label))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        websites: labeled(p, "urls", "value", &["formattedType", "type"]),
        relations: labeled(p, "relations", "person", &["formattedType", "type"]),
        chat: labeled(p, "imClients", "username", &["formattedProtocol", "protocol"]),
        link: resource_of(p).and_then(|r| r.strip_prefix("people/").map(|id| format!("https://contacts.google.com/person/{id}"))),
    }
}

/// The contact's own picture (not the letter Google makes up when there's none), at a size
/// for the address book.
pub fn photo_url(p: &Value) -> Option<String> {
    let photos = p.get("photos")?.as_array()?;
    let own = |ph: &&Value| !ph.get("default").and_then(Value::as_bool).unwrap_or(false);
    let primary = |ph: &&Value| ph.pointer("/metadata/primary").and_then(Value::as_bool).unwrap_or(false);
    let ph = photos.iter().filter(own).find(primary).or_else(|| photos.iter().find(own))?;
    let url = ph.get("url")?.as_str()?;
    if !url.starts_with("https://") {
        return None;
    }
    // Google's picture addresses end in their size ("=s100"): ask for a sharper one.
    Some(match url.rfind("=s") {
        Some(i) if url[i + 2..].chars().all(|c| c.is_ascii_digit()) && i + 2 < url.len() => format!("{}=s256", &url[..i]),
        _ => url.to_string(),
    })
}

/// Whose contacts a linked account's are.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Google,
    /// A Microsoft account's (`ocontacts`).
    Outlook,
}

/// An account linked to its Google (or Outlook) contacts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleLink {
    pub account_id: i64,
    pub kind: LinkKind,
    /// The Google (or Microsoft) account signed in with.
    pub google_email: String,
    #[serde(skip)]
    pub sync_token: Option<String>,
    /// Last good sync (Unix seconds).
    pub synced: Option<i64>,
    /// What went wrong last time, if anything ("sign in again" among them).
    pub error: Option<String>,
    /// Contacts here from it.
    pub count: u32,
    /// Its groups (as of the last sync), in the order to show them.
    pub groups: Vec<ContactGroup>,
    /// What can be done here with its contacts' pictures.
    pub photos: PhotoEdits,
}

/// What a service lets other apps do with a contact's picture: Google anything; Outlook change
/// it but not take it away, and in a personal account neither (Graph has no way to).
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PhotoEdits {
    Any,
    Change,
    None,
}

impl PhotoEdits {
    pub fn of(kind: LinkKind, email: &str) -> PhotoEdits {
        match kind {
            LinkKind::Google => PhotoEdits::Any,
            LinkKind::Outlook if crate::oauth::personal_address(email) => PhotoEdits::None,
            LinkKind::Outlook => PhotoEdits::Change,
        }
    }
}

/// One of an account's groups in Google Contacts ("labels" there): "My Contacts" (everyone the
/// user keeps; `contactGroups/myContacts`), "Starred", and the user's own (Family, Work…).
/// Google's other system groups (friends, family, coworkers, all, blocked…) are left out, as
/// Google Contacts itself does.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ContactGroup {
    /// `contactGroups/…` (Outlook: `category/…`), as in `Card::groups`.
    pub resource: String,
    pub name: String,
}

/// An account's groups to show, from Google's list: My Contacts, Starred, then the user's own
/// by name.
pub fn groups_from(list: &[Value]) -> Vec<ContactGroup> {
    let mut system = Vec::new();
    let mut own = Vec::new();
    for g in list {
        let Some(resource) = g.get("resourceName").and_then(Value::as_str) else { continue };
        let name = ["formattedName", "name"].iter().filter_map(|k| g.get(*k).and_then(Value::as_str)).find(|n| !n.trim().is_empty());
        let Some(name) = name else { continue };
        let group = ContactGroup { resource: resource.to_string(), name: name.trim().to_string() };
        match (g.get("groupType").and_then(Value::as_str), resource) {
            (Some("USER_CONTACT_GROUP"), _) => own.push(group),
            (_, "contactGroups/myContacts") => system.insert(0, group),
            (_, "contactGroups/starred") => system.push(group),
            _ => {}
        }
    }
    own.sort_by_key(|g| g.name.to_lowercase());
    system.extend(own);
    system
}

/// What a group's `resource` starts with when it's a category of Outlook's.
pub const CATEGORY: &str = "category/";

/// The groups a person is in (`contactGroups/…`; an Outlook contact, its categories).
pub fn groups_of(p: &Value) -> Vec<String> {
    let list = |key: &str| p.get(key).and_then(Value::as_array).into_iter().flatten();
    list("memberships")
        .filter_map(|m| m.pointer("/contactGroupMembership/contactGroupResourceName").and_then(Value::as_str))
        .map(str::to_string)
        .chain(list("categories").filter_map(Value::as_str).map(|c| format!("{CATEGORY}{c}")))
        .collect()
}

/// A card that is a Google contact.
#[derive(Debug, Clone, PartialEq)]
pub struct CardLink {
    pub card_id: i64,
    pub account_id: i64,
    /// `people/c…`; None: still to be created there.
    pub resource: Option<String>,
    pub etag: Option<String>,
    /// The person as last seen (JSON).
    pub raw: Option<String>,
    /// Changed here since: to send.
    pub dirty: bool,
}

#[derive(Debug)]
pub enum PeopleError {
    /// The sync token is too old: read everything again.
    ExpiredSyncToken,
    NotFound,
    /// Changed there since our copy (etag).
    Conflict,
    /// The sign-in is no good any more.
    SignIn(String),
    /// What was asked isn't allowed, or isn't right: no use asking again.
    Refused(String),
    Other(anyhow::Error),
}

impl std::fmt::Display for PeopleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PeopleError::ExpiredSyncToken => write!(f, "the sync token expired"),
            PeopleError::NotFound => write!(f, "no such contact"),
            PeopleError::Conflict => write!(f, "the contact changed there meanwhile"),
            PeopleError::SignIn(why) => write!(f, "you need to connect again ({why})"),
            PeopleError::Refused(why) => write!(f, "{why}"),
            PeopleError::Other(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for PeopleError {}

impl From<anyhow::Error> for PeopleError {
    fn from(e: anyhow::Error) -> Self {
        PeopleError::Other(e)
    }
}

/// One page of the contacts list.
pub struct ListPage {
    pub people: Vec<Value>,
    pub next_page: Option<String>,
    pub next_sync_token: Option<String>,
}

/// What a sync needs from Google (the People API; a fake in the tests).
#[allow(async_fn_in_trait)]
pub trait PeopleApi {
    async fn list(&self, sync_token: Option<&str>, page: Option<&str>) -> Result<ListPage, PeopleError>;
    async fn get(&self, resource: &str) -> Result<Value, PeopleError>;
    async fn create(&self, person: &Value) -> Result<Value, PeopleError>;
    async fn update(&self, resource: &str, person: &Value) -> Result<Value, PeopleError>;
    async fn delete(&self, resource: &str) -> Result<(), PeopleError>;
    /// A contact's picture (a JPEG), or None to take it away; the contact as it is then.
    async fn set_photo(&self, resource: &str, jpeg: Option<&[u8]>) -> Result<Value, PeopleError>;
    /// Every contact group (Google's `contactGroups` list, as JSON).
    async fn groups(&self) -> Result<Vec<Value>, PeopleError> {
        Ok(Vec::new())
    }

    // What a contact is there: Google's person, unless another service says otherwise.
    fn service(&self) -> &'static str {
        "Google"
    }
    fn fields(&self) -> &'static str {
        PERSON_FIELDS
    }
    fn card(&self, p: &Value, account_id: i64) -> Card {
        card_from_person(p, account_id)
    }
    fn to_create(&self, raw: &Value, card: &Card) -> Value {
        person_to_create(raw, card)
    }
    fn to_update(&self, raw: &Value, card: &Card) -> Value {
        person_from_card(raw, card)
    }
    fn resource(&self, p: &Value) -> Option<String> {
        resource_of(p)
    }
    fn etag(&self, p: &Value) -> Option<String> {
        etag_of(p)
    }
    /// Which picture a contact has (another one: another version; "": none).
    fn photo_version(&self, p: &Value) -> String {
        photo_url(p).unwrap_or_default()
    }
    fn deleted(&self, p: &Value) -> bool {
        p.pointer("/metadata/deleted").and_then(Value::as_bool).unwrap_or(false)
    }
    /// A changed contact as the list brought it (`new`), with what was known of it (`old`).
    fn merged(&self, _old: &Value, new: &Value) -> Value {
        new.clone()
    }
    /// The account's groups to show, once its contacts are in.
    async fn contact_groups(&self, _store: &Store, _account_id: i64) -> Result<Vec<ContactGroup>, PeopleError> {
        Ok(groups_from(&self.groups().await?))
    }
}

// ------------------------------------------------------------- mapping

fn first<'a>(p: &'a Value, field: &str) -> Option<&'a Value> {
    p.get(field)?.as_array()?.first()
}

fn text(v: Option<&Value>, key: &str) -> String {
    v.and_then(|v| v.get(key)).and_then(Value::as_str).unwrap_or("").trim().to_string()
}

/// The name a person shows as.
fn person_name(p: &Value) -> String {
    let n = first(p, "names");
    let shown = text(n, "displayName");
    if !shown.is_empty() {
        return shown;
    }
    let free = text(n, "unstructuredName");
    if !free.is_empty() {
        return free;
    }
    [text(n, "givenName"), text(n, "familyName")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// A service's first and last name: its given and middle names, and its family name. One it
/// keeps only a whole name for (a business, say) isn't taken apart: it's the first name.
pub fn name_parts(whole: &str, given: [String; 2], family: String) -> (String, String) {
    let first = given.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    if first.is_empty() && family.is_empty() { (whole.to_string(), family) } else { (first, family) }
}

fn values(p: &Value, field: &str) -> Vec<String> {
    p.get(field)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|e| e.get("value").and_then(Value::as_str)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

/// A Google person as a card (of account `account_id`).
pub fn card_from_person(p: &Value, account_id: i64) -> Card {
    let (email_labels, phone_labels) = labels_there(p);
    let n = first(p, "names");
    let name = person_name(p);
    let (first_name, last) = name_parts(&name, [text(n, "givenName"), text(n, "middleName")], text(n, "familyName"));
    Card {
        id: 0,
        name,
        first: first_name,
        last,
        emails: values(p, "emailAddresses"),
        phones: values(p, "phoneNumbers"),
        email_labels: email_labels.into_iter().map(|l| l.1).collect(),
        phone_labels: phone_labels.into_iter().map(|l| l.1).collect(),
        company: text(first(p, "organizations"), "name"),
        notes: first(p, "biographies").and_then(|b| b.get("value")).and_then(Value::as_str).unwrap_or("").trim().to_string(),
        google: Some(account_id),
        groups: groups_of(p),
    }
    .cleaned()
}

/// Only these keys of an entry are sent back (the rest is output only, or the server's).
fn keep(v: &Value, keys: &[&str]) -> Value {
    let mut out = serde_json::Map::new();
    for k in keys {
        if let Some(x) = v.get(*k) {
            out.insert((*k).to_string(), x.clone());
        }
    }
    Value::Object(out)
}

/// (value, label) of each address, and of each number, as Google or Outlook has them.
pub fn labels_there(raw: &Value) -> (Vec<(String, String)>, Vec<(String, String)>) {
    if raw.get("resourceName").is_none() && raw.get("phoneNumbers").is_none() && raw.pointer("/emailAddresses/0/value").is_none() {
        return crate::ocontacts::labels_there(raw);
    }
    let of = |field| labeled(raw, field, "value", &["type", "formattedType"]).into_iter().map(|l| (l.value, l.label)).collect();
    (of("emailAddresses"), of("phoneNumbers"))
}

/// Entries for `wanted` values, each the one there was for it (same value, any case) or a new
/// one, with the label it has here (none said: the one it had).
fn entries(raw: &Value, field: &str, wanted: &[String], labels: &[String], keys: &[&str]) -> Value {
    let old: Vec<Value> = raw.get(field).and_then(Value::as_array).cloned().unwrap_or_default();
    Value::Array(
        wanted
            .iter()
            .enumerate()
            .map(|(i, w)| {
                let mut entry = old.iter()
                    .find(|e| e.get("value").and_then(Value::as_str).is_some_and(|v| v.trim().eq_ignore_ascii_case(w)))
                    .map(|e| {
                        let mut k = keep(e, keys);
                        k["value"] = json!(w);
                        k
                    })
                    .unwrap_or_else(|| json!({ "value": w }));
                match labels.get(i).map(String::as_str) {
                    None => {}
                    Some("") => {
                        entry.as_object_mut().map(|e| e.remove("type"));
                    }
                    Some(l) => entry["type"] = json!(l),
                }
                entry
            })
            .collect(),
    )
}

/// The person to send for a card: the fields the app edits (`UPDATE_FIELDS`) from the card,
/// on top of the person as last seen (`raw`, empty for a new one).
pub fn person_from_card(raw: &Value, card: &Card) -> Value {
    let card = card.clone().cleaned();
    let was = card_from_person(raw, 0);
    let names = if card.name.is_empty() {
        json!([])
    } else if !was.name.is_empty() && (&was.first, &was.last) == (&card.first, &card.last) {
        let n = first(raw, "names").cloned().unwrap_or(json!({}));
        json!([keep(
            &n,
            &["givenName", "familyName", "middleName", "honorificPrefix", "honorificSuffix", "unstructuredName", "phoneticGivenName", "phoneticFamilyName"]
        )])
    } else {
        // What Google has around them stays, and the middle name with an unchanged first.
        let n = first(raw, "names").cloned().unwrap_or(json!({}));
        let mut n = keep(&n, if was.first == card.first { &["givenName", "middleName", "honorificPrefix", "honorificSuffix"][..] } else { &["honorificPrefix", "honorificSuffix"] });
        if !card.first.is_empty() && n.get("givenName").is_none() {
            n["givenName"] = json!(card.first);
        }
        if !card.last.is_empty() {
            n["familyName"] = json!(card.last);
        }
        json!([n])
    };
    let mut orgs: Vec<Value> = raw
        .get("organizations")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|o| keep(o, &["name", "title", "department", "type", "jobDescription", "location"]))
        .collect();
    match (orgs.first_mut(), card.company.is_empty()) {
        (Some(o), false) => o["name"] = json!(card.company),
        (Some(o), true) => {
            if let Some(m) = o.as_object_mut() {
                m.remove("name");
            }
            if o.as_object().is_some_and(|m| m.is_empty()) {
                orgs.remove(0);
            }
        }
        (None, false) => orgs.push(json!({ "name": card.company })),
        (None, true) => {}
    }
    let bios = if card.notes.is_empty() { json!([]) } else { json!([{ "value": card.notes, "contentType": "TEXT_PLAIN" }]) };
    let mut p = json!({
        "names": names,
        "emailAddresses": entries(raw, "emailAddresses", &card.emails, &card.email_labels, &["type"]),
        "phoneNumbers": entries(raw, "phoneNumbers", &card.phones, &card.phone_labels, &["type"]),
        "organizations": orgs,
        "biographies": bios,
    });
    // The version this is based on (for an update): the contact source's etag.
    if let Some(etag) = raw.get("etag") {
        p["etag"] = etag.clone();
    }
    if let Some(sources) = raw.pointer("/metadata/sources").and_then(Value::as_array) {
        let contact: Vec<Value> =
            sources.iter().filter(|s| s.get("type").and_then(Value::as_str) == Some("CONTACT")).map(|s| keep(s, &["type", "id", "etag"])).collect();
        if !contact.is_empty() {
            p["metadata"] = json!({ "sources": contact });
        }
    }
    p
}

fn resource_of(p: &Value) -> Option<String> {
    p.get("resourceName").and_then(Value::as_str).map(str::to_string)
}

fn etag_of(p: &Value) -> Option<String> {
    p.get("etag").and_then(Value::as_str).map(str::to_string)
}

/// The link of a card just made in an account's contacts, still to send: in `groups` (the
/// group being looked at) from the start, so it shows there before it's sent, and sent in them.
pub fn new_link(card_id: i64, account_id: i64, groups: &[String]) -> CardLink {
    let memberships: Vec<Value> = groups
        .iter()
        .filter(|g| g.starts_with("contactGroups/"))
        .map(|g| json!({ "contactGroupMembership": { "contactGroupResourceName": g } }))
        .collect();
    let categories: Vec<&str> = groups.iter().filter_map(|g| g.strip_prefix(CATEGORY)).collect();
    let raw = if !memberships.is_empty() {
        Some(json!({ "memberships": memberships }).to_string())
    } else {
        (!categories.is_empty()).then(|| json!({ "categories": categories }).to_string())
    };
    CardLink { card_id, account_id, resource: None, etag: None, raw, dirty: true }
}

/// A new contact to create: the card, in the groups it was made in. Not My Contacts: Google
/// puts every new contact there itself.
fn person_to_create(raw: &Value, card: &Card) -> Value {
    let mut p = person_from_card(&json!({}), card);
    let groups: Vec<Value> = raw
        .get("memberships")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|m| m.pointer("/contactGroupMembership/contactGroupResourceName").and_then(Value::as_str) != Some("contactGroups/myContacts"))
        .cloned()
        .collect();
    if !groups.is_empty() {
        p["memberships"] = json!(groups);
    }
    p
}

fn link_with<A: PeopleApi>(api: &A, card_id: i64, account_id: i64, p: &Value) -> CardLink {
    CardLink { card_id, account_id, resource: api.resource(p), etag: api.etag(p), raw: Some(p.to_string()), dirty: false }
}

// ------------------------------------------------------------- the sync

/// What a sync did.
#[derive(Debug, Default, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub sent: u32,
    pub added: u32,
    pub changed: u32,
    pub removed: u32,
    /// A picture chosen here that didn't go, and why; the rest synced.
    pub photo_error: Option<String>,
}

impl SyncReport {
    pub fn any(&self) -> bool {
        self.sent + self.added + self.changed + self.removed > 0
    }
}

/// Kept as a `PeopleError` (so `Core::google_sync` can tell a sign-in that ended).
fn other(e: PeopleError) -> anyhow::Error {
    anyhow::Error::new(e)
}

/// Sync account `account_id`'s contacts there (Google's, or Outlook's) with the address book (see the module doc).
pub async fn sync<A: PeopleApi>(store: &Store, account_id: i64, api: &A, now: i64) -> Result<SyncReport> {
    let link = store.google_link(account_id)?.ok_or_else(|| anyhow!("{}'s contacts aren't connected for this account.", api.service()))?;
    let mut report = SyncReport::default();
    // Sent in this run: what the read brings back of them may be from before.
    let mut pushed: HashSet<String> = HashSet::new();

    // ---- send: deletions, then changes and new ones, one at a time.
    for resource in store.card_tombstones(account_id)? {
        match api.delete(&resource).await {
            Ok(()) | Err(PeopleError::NotFound) => store.remove_card_tombstone(account_id, &resource)?,
            Err(e) => return Err(other(e)),
        }
        report.sent += 1;
    }
    for l in store.card_links(account_id)?.into_iter().filter(|l| l.dirty) {
        // The edits this sends: any made while it's on its way stay to send next time.
        let edits = store.card_link_edits(l.card_id)?;
        let Some(card) = store.card(l.card_id)? else {
            store.delete_card_link(l.card_id)?;
            continue;
        };
        let raw: Value = l.raw.as_deref().and_then(|r| serde_json::from_str(r).ok()).unwrap_or(json!({}));
        let sent = match &l.resource {
            None => api.create(&api.to_create(&raw, &card)).await.map_err(other)?,
            Some(res) => match api.update(res, &api.to_update(&raw, &card)).await {
                Ok(p) => p,
                Err(PeopleError::Conflict) => {
                    // Changed there meanwhile: ours on top of theirs, once.
                    let fresh = match api.get(res).await {
                        Ok(f) => f,
                        Err(PeopleError::NotFound) => {
                            store.delete_card_link(l.card_id)?;
                            continue;
                        }
                        Err(e) => return Err(other(e)),
                    };
                    api.update(res, &api.to_update(&fresh, &card)).await.map_err(other)?
                }
                Err(PeopleError::NotFound) => {
                    // Gone there: kept here, as a card of this computer's.
                    store.delete_card_link(l.card_id)?;
                    continue;
                }
                Err(e) => return Err(other(e)),
            },
        };
        if let Some(r) = api.resource(&sent) {
            pushed.insert(r);
        }
        store.settle_card_link(&link_with(api, l.card_id, account_id, &sent), edits)?;
        report.sent += 1;
    }

    // ---- send: pictures chosen here. One that can't go doesn't stop the rest.
    let mut sent_now: Vec<Value> = Vec::new();
    for (card_id, resource, jpeg) in store.photos_to_send(account_id)? {
        let who = || store.card(card_id).ok().flatten().map(|c| c.title().to_string()).unwrap_or_default();
        match api.set_photo(&resource, (!jpeg.is_empty()).then_some(&jpeg[..])).await {
            Ok(p) => {
                store.photo_sent(card_id, &jpeg, &api.photo_version(&p))?;
                pushed.insert(resource);
                sent_now.push(p);
                report.sent += 1;
            }
            // (Gone there: the read below says so.)
            Err(PeopleError::NotFound) => {}
            Err(e @ PeopleError::SignIn(_)) => return Err(other(e)),
            Err(PeopleError::Refused(why)) => {
                store.set_own_photo(card_id, None)?;
                report.photo_error = Some(format!("{} didn't take the picture chosen for {}, so it's as it was: {why}", api.service(), who()));
            }
            Err(e) => report.photo_error = Some(format!("The picture chosen for {} hasn't been sent yet; the next sync tries again: {e}", who())),
        }
    }

    // ---- read: every page first, then apply.
    // A token from another set of fields (an older version of the app) can't be used.
    let mut token = link.sync_token.as_deref().and_then(|t| untag_token(api.fields(), t)).map(str::to_string);
    let (people, next_token, full) = 'read: loop {
        let full = token.is_none();
        let mut people = Vec::new();
        let mut page: Option<String> = None;
        loop {
            match api.list(token.as_deref(), page.as_deref()).await {
                Ok(p) => {
                    people.extend(p.people);
                    match p.next_page {
                        Some(next) => page = Some(next),
                        None => break 'read (people, p.next_sync_token, full),
                    }
                }
                Err(PeopleError::ExpiredSyncToken) if !full => {
                    token = None;
                    continue 'read;
                }
                Err(e) => return Err(other(e)),
            }
        }
    };

    let links = store.card_links(account_id)?;
    let by_resource = |r: &str| links.iter().find(|l| l.resource.as_deref() == Some(r));
    let mut seen: HashSet<String> = HashSet::new();
    // Moved to another folder (Outlook), it's gone from one list and new in the other.
    let there: HashSet<String> = people.iter().filter(|p| !api.deleted(p)).filter_map(|p| api.resource(p)).collect();
    // (A contact whose picture was just sent: as it came back, not the list's, which may lag.)
    for (p, now) in sent_now.iter().map(|p| (p, true)).chain(people.iter().map(|p| (p, false))) {
        let Some(res) = api.resource(p) else { continue };
        seen.insert(res.clone());
        if !now && pushed.contains(&res) {
            continue;
        }
        let deleted = api.deleted(p);
        if deleted && there.contains(&res) {
            continue;
        }
        let known = by_resource(&res);
        let was: Value = known.and_then(|l| l.raw.as_deref()).and_then(|r| serde_json::from_str(r).ok()).unwrap_or(json!({}));
        let p = &api.merged(&was, p);
        match known {
            Some(l) if deleted => {
                // Not if edited here (now, or since the sync looked): it's made there again.
                if !l.dirty && store.delete_card_if_unedited(l.card_id)? {
                    report.removed += 1;
                }
            }
            None if deleted => {}
            Some(l) if l.dirty => {
                // Changed on both sides: ours goes next time, on top of this version.
                store.apply_google_person(None, &link_with(api, l.card_id, account_id, p))?;
            }
            Some(l) => {
                let card = api.card(p, account_id);
                if card.title().is_empty() {
                    continue;
                }
                let before = store.card(l.card_id)?;
                let differs = before.as_ref().is_none_or(|b| !same(b, &card) || b.groups != card.groups);
                // Applied only if the user hasn't edited it since the sync looked (then theirs
                // goes next time, on top of this version).
                let applied = store.apply_google_person(differs.then_some(card), &link_with(api, l.card_id, account_id, p))?;
                // (Only its picture: what's on screen is asked for again too.)
                if applied || !now && api.photo_version(&was) != api.photo_version(p) {
                    report.changed += 1;
                }
            }
            None => {
                let card = api.card(p, account_id);
                // Nothing to show it by (a phone number alone): left out.
                if card.title().is_empty() {
                    continue;
                }
                let id = store.save_card(card)?;
                store.save_card_link(&link_with(api, id, account_id, p))?;
                report.added += 1;
            }
        }
    }
    if full {
        // Read whole: those not in it are gone there.
        // Not those sent in this run: Google's list can lag behind a contact just made.
        for l in store.card_links(account_id)? {
            if let Some(r) = &l.resource
                && !l.dirty
                && !seen.contains(r)
                && !pushed.contains(r)
                && store.delete_card_if_unedited(l.card_id)?
            {
                report.removed += 1;
            }
        }
    }
    // The groups' names (new ones, renamed ones): a short list, read whole every time.
    store.set_contact_groups(account_id, &api.contact_groups(store, account_id).await.map_err(other)?)?;
    store.set_google_sync(account_id, next_token.as_deref().map(|t| tag_token(api.fields(), t)).as_deref(), Some(now), None)?;
    Ok(report)
}

fn same(a: &Card, b: &Card) -> bool {
    a.name == b.name && a.first == b.first && a.last == b.last && a.emails == b.emails && a.phones == b.phones && a.email_labels == b.email_labels && a.phone_labels == b.phone_labels && a.company == b.company && a.notes == b.notes
}

// ------------------------------------------------------------- Google, over HTTPS

const PEOPLE_HOST: &str = "people.googleapis.com";

/// The People API with an access token.
pub struct GoogleApi {
    pub access_token: String,
}

impl GoogleApi {
    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, PeopleError> {
        let auth = format!("Bearer {}", self.access_token);
        let body_text = body.map(Value::to_string).unwrap_or_default();
        let mut headers = vec![("Authorization", auth.as_str())];
        if body.is_some() {
            headers.push(("Content-Type", "application/json"));
        }
        let (status, text) = crate::oauth::https(PEOPLE_HOST, method, path, &headers, &body_text).await?;
        if (200..300).contains(&status) {
            return Ok(if text.trim().is_empty() { json!({}) } else { serde_json::from_str(&text).map_err(|e| anyhow!("Google's answer: {e}"))? });
        }
        let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
        let message = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("").to_string();
        Err(match status {
            _ if text.contains("EXPIRED_SYNC_TOKEN") => PeopleError::ExpiredSyncToken,
            404 => PeopleError::NotFound,
            401 => PeopleError::SignIn(message),
            400 if text.contains("FAILED_PRECONDITION") || text.contains("failedPrecondition") => PeopleError::Conflict,
            400 | 403 | 413 => PeopleError::Refused(format!("Google Contacts answered {status}: {message}")),
            _ => PeopleError::Other(anyhow!("Google Contacts answered {status}: {message}")),
        })
    }
}

fn q(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

impl PeopleApi for GoogleApi {
    async fn list(&self, sync_token: Option<&str>, page: Option<&str>) -> Result<ListPage, PeopleError> {
        let mut path = format!("/v1/people/me/connections?personFields={}&pageSize=1000&requestSyncToken=true", q(PERSON_FIELDS));
        if let Some(t) = sync_token {
            path.push_str(&format!("&syncToken={}", q(t)));
        }
        if let Some(p) = page {
            path.push_str(&format!("&pageToken={}", q(p)));
        }
        let v = self.call("GET", &path, None).await?;
        Ok(ListPage {
            people: v.get("connections").and_then(Value::as_array).cloned().unwrap_or_default(),
            next_page: v.get("nextPageToken").and_then(Value::as_str).map(str::to_string),
            next_sync_token: v.get("nextSyncToken").and_then(Value::as_str).map(str::to_string),
        })
    }

    async fn get(&self, resource: &str) -> Result<Value, PeopleError> {
        self.call("GET", &format!("/v1/{resource}?personFields={}", q(PERSON_FIELDS)), None).await
    }

    async fn groups(&self) -> Result<Vec<Value>, PeopleError> {
        let mut all = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut path = "/v1/contactGroups?pageSize=1000&groupFields=name,groupType".to_string();
            if let Some(p) = &page {
                path.push_str(&format!("&pageToken={}", q(p)));
            }
            let v = self.call("GET", &path, None).await?;
            all.extend(v.get("contactGroups").and_then(Value::as_array).cloned().unwrap_or_default());
            match v.get("nextPageToken").and_then(Value::as_str) {
                Some(next) => page = Some(next.to_string()),
                None => return Ok(all),
            }
        }
    }

    async fn create(&self, person: &Value) -> Result<Value, PeopleError> {
        self.call("POST", &format!("/v1/people:createContact?personFields={}", q(PERSON_FIELDS)), Some(person)).await
    }

    async fn update(&self, resource: &str, person: &Value) -> Result<Value, PeopleError> {
        self.call(
            "PATCH",
            &format!("/v1/{resource}:updateContact?updatePersonFields={}&personFields={}", q(UPDATE_FIELDS), q(PERSON_FIELDS)),
            Some(person),
        )
        .await
    }

    async fn delete(&self, resource: &str) -> Result<(), PeopleError> {
        self.call("DELETE", &format!("/v1/{resource}:deleteContact"), None).await.map(|_| ())
    }

    async fn set_photo(&self, resource: &str, jpeg: Option<&[u8]>) -> Result<Value, PeopleError> {
        let v = match jpeg {
            Some(data) => {
                let bytes = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, data);
                let body = json!({ "photoBytes": bytes, "personFields": PERSON_FIELDS });
                self.call("PATCH", &format!("/v1/{resource}:updateContactPhoto"), Some(&body)).await?
            }
            None => self.call("DELETE", &format!("/v1/{resource}:deleteContactPhoto?personFields={}", q(PERSON_FIELDS)), None).await?,
        };
        match v.get("person") {
            Some(p) if resource_of(p).is_some() => Ok(p.clone()),
            _ => self.get(resource).await,
        }
    }
}

// ------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Provider;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    /// Google, in memory: contacts by resource, a change log for sync tokens, and switches for
    /// what can go wrong.
    #[derive(Default)]
    struct Fake {
        people: RefCell<BTreeMap<String, Value>>,
        /// (version, resource) of every change; a token is the version it was given at.
        log: RefCell<Vec<(u32, String)>>,
        version: RefCell<u32>,
        seq: RefCell<u32>,
        /// What the next picture sent is answered with, instead of being taken.
        photo_fails: RefCell<Option<PeopleError>>,
        page_size: usize,
        fail_page: RefCell<Option<usize>>,
        expire: RefCell<bool>,
        calls: RefCell<Vec<String>>,
        /// Google's list of groups.
        groups: RefCell<Vec<Value>>,
        /// Run once, while the next update is on its way (the user acting while a sync runs).
        during_update: RefCell<Option<Box<dyn FnOnce()>>>,
        /// Contacts made here that the whole list doesn't show yet (Google lagging behind).
        lagging: RefCell<bool>,
        lagged: RefCell<std::collections::HashSet<String>>,
    }

    impl Fake {
        fn new(page_size: usize) -> Fake {
            Fake { page_size, ..Default::default() }
        }
        fn bump(&self, res: &str) {
            *self.version.borrow_mut() += 1;
            let v = *self.version.borrow();
            self.log.borrow_mut().push((v, res.to_string()));
        }
        /// A contact made in Google (not by the app).
        fn add(&self, name: &str, email: &str, kind: &str) -> String {
            *self.seq.borrow_mut() += 1;
            let res = format!("people/c{}", self.seq.borrow());
            let etag = format!("e{}", self.version.borrow());
            self.people.borrow_mut().insert(
                res.clone(),
                json!({
                    "resourceName": res, "etag": etag,
                    "metadata": { "sources": [{ "type": "CONTACT", "id": "x", "etag": etag }] },
                    "names": [{ "displayName": name, "givenName": name }],
                    "emailAddresses": [{ "value": email, "type": kind, "formattedType": "Work" }],
                    "organizations": [{ "name": "Acme", "title": "CTO" }],
                }),
            );
            self.bump(&res);
            res
        }
        fn edit(&self, res: &str, f: impl FnOnce(&mut Value)) {
            let mut people = self.people.borrow_mut();
            let p = people.get_mut(res).unwrap();
            f(p);
            let etag = format!("e{}x", self.version.borrow());
            p["etag"] = json!(etag);
            p["metadata"]["sources"][0]["etag"] = json!(etag);
            drop(people);
            self.bump(res);
        }
        fn remove(&self, res: &str) {
            self.people.borrow_mut().remove(res);
            self.bump(res);
        }
    }

    impl PeopleApi for Fake {
        async fn list(&self, sync_token: Option<&str>, page: Option<&str>) -> Result<ListPage, PeopleError> {
            self.calls.borrow_mut().push(format!("list {sync_token:?} {page:?}"));
            if sync_token.is_some() && *self.expire.borrow() {
                *self.expire.borrow_mut() = false;
                return Err(PeopleError::ExpiredSyncToken);
            }
            let all: Vec<Value> = match sync_token {
                None => self.people.borrow().iter().filter(|(r, _)| !self.lagged.borrow().contains(*r)).map(|(_, p)| p.clone()).collect(),
                Some(t) => {
                    let since: u32 = t.parse().unwrap();
                    let mut changed: Vec<String> =
                        self.log.borrow().iter().filter(|(v, _)| *v > since).map(|(_, r)| r.clone()).collect();
                    changed.dedup();
                    changed
                        .into_iter()
                        .collect::<std::collections::BTreeSet<_>>()
                        .into_iter()
                        .map(|r| self.people.borrow().get(&r).cloned().unwrap_or(json!({ "resourceName": r, "metadata": { "deleted": true } })))
                        .collect()
                }
            };
            let at: usize = page.map(|p| p.parse().unwrap()).unwrap_or(0);
            if *self.fail_page.borrow() == Some(at) {
                return Err(PeopleError::Other(anyhow!("network")));
            }
            let end = (at + self.page_size).min(all.len());
            let last = end >= all.len();
            Ok(ListPage {
                people: all[at..end].to_vec(),
                next_page: (!last).then(|| end.to_string()),
                next_sync_token: last.then(|| self.version.borrow().to_string()),
            })
        }
        async fn get(&self, resource: &str) -> Result<Value, PeopleError> {
            self.people.borrow().get(resource).cloned().ok_or(PeopleError::NotFound)
        }
        async fn create(&self, person: &Value) -> Result<Value, PeopleError> {
            self.calls.borrow_mut().push("create".into());
            *self.seq.borrow_mut() += 1;
            let res = format!("people/c{}", self.seq.borrow());
            let mut p = person.clone();
            p["resourceName"] = json!(res);
            p["etag"] = json!("new");
            p["metadata"] = json!({ "sources": [{ "type": "CONTACT", "id": "y", "etag": "new" }] });
            self.people.borrow_mut().insert(res.clone(), p.clone());
            if *self.lagging.borrow() {
                self.lagged.borrow_mut().insert(res.clone());
            }
            self.bump(&res);
            Ok(p)
        }
        async fn update(&self, resource: &str, person: &Value) -> Result<Value, PeopleError> {
            self.calls.borrow_mut().push(format!("update {resource}"));
            if let Some(f) = self.during_update.borrow_mut().take() {
                f();
            }
            let mut people = self.people.borrow_mut();
            let Some(cur) = people.get_mut(resource) else { return Err(PeopleError::NotFound) };
            if person.pointer("/metadata/sources/0/etag") != cur.pointer("/metadata/sources/0/etag") {
                return Err(PeopleError::Conflict);
            }
            for f in UPDATE_FIELDS.split(',') {
                cur[f] = person[f].clone();
            }
            // The server works out the shown name.
            if let Some(n) = cur["names"].get_mut(0) {
                let parts = ["honorificPrefix", "givenName", "middleName", "familyName", "honorificSuffix"];
                n["displayName"] = json!(parts.iter().filter_map(|k| n[*k].as_str()).collect::<Vec<_>>().join(" "));
            }
            let etag = format!("u{}", self.version.borrow());
            cur["etag"] = json!(etag);
            cur["metadata"]["sources"][0]["etag"] = json!(etag);
            let out = cur.clone();
            drop(people);
            self.bump(resource);
            Ok(out)
        }
        async fn groups(&self) -> Result<Vec<Value>, PeopleError> {
            Ok(self.groups.borrow().clone())
        }
        async fn set_photo(&self, resource: &str, jpeg: Option<&[u8]>) -> Result<Value, PeopleError> {
            self.calls.borrow_mut().push(format!("photo {resource} {:?}", jpeg.map(<[u8]>::len)));
            if let Some(e) = self.photo_fails.borrow_mut().take() {
                return Err(e);
            }
            if !self.people.borrow().contains_key(resource) {
                return Err(PeopleError::NotFound);
            }
            let photo = jpeg.map_or(json!([]), |_| json!([{ "url": format!("https://photos.example/{}", self.version.borrow()) }]));
            self.edit(resource, |p| p["photos"] = photo);
            Ok(self.people.borrow()[resource].clone())
        }
        async fn delete(&self, resource: &str) -> Result<(), PeopleError> {
            self.calls.borrow_mut().push(format!("delete {resource}"));
            if self.people.borrow_mut().remove(resource).is_none() {
                return Err(PeopleError::NotFound);
            }
            self.bump(resource);
            Ok(())
        }
    }

    fn setup(name: &str) -> (std::path::PathBuf, Store, i64) {
        let dir = std::env::temp_dir().join(format!("mail-core-gc-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir).unwrap();
        let a = store.insert_account("me@gmail.com", "me", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        store.set_google_link(a.id, "me@gmail.com").unwrap();
        (dir, store, a.id)
    }
    fn names(store: &Store) -> Vec<String> {
        store.cards().unwrap().into_iter().map(|c| c.name).collect()
    }
    fn block<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(f)
    }

    #[test]
    fn groups_come_with_their_contacts() {
        let (dir, store, acct) = setup("groups");
        let g = Fake::new(10);
        let member = |r: &str| json!({ "contactGroupMembership": { "contactGroupResourceName": r } });
        *g.groups.borrow_mut() = vec![
            json!({ "resourceName": "contactGroups/starred", "groupType": "SYSTEM_CONTACT_GROUP", "name": "starred", "formattedName": "Starred" }),
            json!({ "resourceName": "contactGroups/friends", "groupType": "SYSTEM_CONTACT_GROUP", "name": "friends", "formattedName": "Friends" }),
            json!({ "resourceName": "contactGroups/b2", "groupType": "USER_CONTACT_GROUP", "name": "kolleger", "formattedName": "Kolleger" }),
            json!({ "resourceName": "contactGroups/a1", "groupType": "USER_CONTACT_GROUP", "name": "Familie", "formattedName": "Familie" }),
            json!({ "resourceName": "contactGroups/myContacts", "groupType": "SYSTEM_CONTACT_GROUP", "name": "myContacts", "formattedName": "My Contacts" }),
        ];
        let ann = g.add("Ann", "ann@x.com", "work");
        g.edit(&ann, |p| p["memberships"] = json!([member("contactGroups/myContacts"), member("contactGroups/a1"), member("contactGroups/starred")]));
        g.add("Bob", "bob@x.com", "home");
        block(sync(&store, acct, &g, 100)).unwrap();

        let shown: Vec<(String, String)> =
            store.google_link(acct).unwrap().unwrap().groups.into_iter().map(|g| (g.resource, g.name)).collect();
        let want = [("myContacts", "My Contacts"), ("starred", "Starred"), ("a1", "Familie"), ("b2", "Kolleger")];
        assert_eq!(shown, want.map(|(r, n)| (format!("contactGroups/{r}"), n.to_string())), "Google's old system groups left out");
        let card = |name: &str| store.cards().unwrap().into_iter().find(|c| c.name == name).unwrap();
        assert_eq!(card("Ann").groups, ["contactGroups/myContacts", "contactGroups/a1", "contactGroups/starred"]);
        assert!(card("Bob").groups.is_empty());

        // Put in a group there, nothing else changed: changed here.
        g.edit(&ann, |p| p["memberships"] = json!([member("contactGroups/myContacts")]));
        let r = block(sync(&store, acct, &g, 101)).unwrap();
        assert_eq!(r.changed, 1);
        assert_eq!(card("Ann").groups, ["contactGroups/myContacts"]);
        // A card kept here has none.
        let id = store.save_card(Card { name: "Local".into(), emails: vec!["l@x.com".into()], ..Default::default() }).unwrap();
        assert!(store.card(id).unwrap().unwrap().groups.is_empty());

        store.remove_google_link(acct).unwrap();
        assert!(store.contact_groups(acct).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn first_sync_reads_only_and_keeps_local_cards() {
        let (dir, store, acct) = setup("first");
        store.save_card(Card { name: "Local Person".into(), emails: vec!["l@x.com".into()], ..Default::default() }).unwrap();
        let g = Fake::new(2);
        g.add("Ann", "ann@x.com", "work");
        g.add("Bob", "bob@x.com", "home");
        g.add("Cid", "cid@x.com", "work");
        let r = block(sync(&store, acct, &g, 100)).unwrap();
        assert_eq!(r, SyncReport { added: 3, ..Default::default() });
        assert_eq!(names(&store), ["Ann", "Bob", "Cid", "Local Person"]);
        assert!(g.calls.borrow().iter().all(|c| c.starts_with("list")), "nothing written: {:?}", g.calls.borrow());
        let local = store.cards().unwrap().into_iter().find(|c| c.name == "Local Person").unwrap();
        assert_eq!(local.google, None, "stays local");
        let ann = store.cards().unwrap().into_iter().find(|c| c.name == "Ann").unwrap();
        assert_eq!((ann.google, ann.company.as_str()), (Some(acct), "Acme"));
        // Nothing changed: nothing happens.
        assert!(!block(sync(&store, acct, &g, 101)).unwrap().any());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changes_there_come_here_and_deletes_go() {
        let (dir, store, acct) = setup("pull");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        let bob = g.add("Bob", "bob@x.com", "home");
        block(sync(&store, acct, &g, 1)).unwrap();
        g.edit(&ann, |p| p["names"][0]["displayName"] = json!("Ann Smith"));
        g.remove(&bob);
        let r = block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!((r.changed, r.removed), (1, 1));
        assert_eq!(names(&store), ["Ann Smith"]);
        assert!(g.calls.borrow().iter().any(|c| c.starts_with("list Some")), "incremental");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_expired_token_reads_everything_again() {
        let (dir, store, acct) = setup("expired");
        let g = Fake::new(10);
        g.add("Ann", "ann@x.com", "work");
        let bob = g.add("Bob", "bob@x.com", "home");
        block(sync(&store, acct, &g, 1)).unwrap();
        // Gone there while the token aged: the whole list doesn't have it.
        g.people.borrow_mut().remove(&bob);
        *g.expire.borrow_mut() = true;
        let r = block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(r.removed, 1);
        assert_eq!(names(&store), ["Ann"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_token_from_other_fields_reads_everything_again() {
        let (dir, store, acct) = setup("oldfields");
        let g = Fake::new(10);
        g.add("Ann", "ann@x.com", "work");
        // Saved by a version that asked for fewer fields: not sent back to Google.
        store.set_google_sync(acct, Some("10"), Some(1), None).unwrap();
        block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(g.calls.borrow().last().unwrap(), "list None None", "{:?}", g.calls.borrow());
        // Its own token is used next time.
        block(sync(&store, acct, &g, 3)).unwrap();
        assert!(g.calls.borrow().last().unwrap().starts_with("list Some("), "{:?}", g.calls.borrow());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn details_beyond_the_address_book() {
        let p = json!({
            "resourceName": "people/c123",
            "organizations": [{ "name": "Acme", "title": "Engineer", "department": "R&D" }],
            "nicknames": [{ "value": "Lasse" }],
            "emailAddresses": [{ "value": "a@x.com", "type": "work", "formattedType": "Work" }, { "value": "b@x.com" }],
            "phoneNumbers": [{ "value": "+61 400 000 000", "formattedType": "Mobile" }],
            "addresses": [{ "formattedValue": "1 Main St\nMelbourne VIC 3000", "formattedType": "Home" }],
            "birthdays": [{ "date": { "month": 5, "day": 14 } }],
            "events": [{ "date": { "year": 2001, "month": 6, "day": 2 }, "formattedType": "Anniversary" }],
            "urls": [{ "value": "https://example.com", "formattedType": "Homepage" }],
            "relations": [{ "person": "Oliver", "formattedType": "Child" }],
            "imClients": [{ "username": "john.d", "formattedProtocol": "Skype" }],
        });
        let d = details(&p);
        assert_eq!((d.title.as_str(), d.department.as_str()), ("Engineer", "R&D"));
        assert_eq!(d.nicknames, ["Lasse"]);
        let c = card_from_person(&p, 1);
        assert_eq!(c.email_labels, ["work", ""]);
        assert_eq!(c.phone_labels, ["Mobile"]);
        assert_eq!(d.addresses[0].value, "1 Main St\nMelbourne VIC 3000");
        assert_eq!(d.birthday, Some(Day { year: None, month: 5, day: 14 }));
        assert_eq!(d.events, [(Day { year: Some(2001), month: 6, day: 2 }, "Anniversary".to_string())]);
        assert_eq!(d.websites[0].value, "https://example.com");
        assert_eq!(d.relations[0], Labeled { value: "Oliver".into(), label: "Child".into() });
        assert_eq!(d.chat[0], Labeled { value: "john.d".into(), label: "Skype".into() });
        assert_eq!(d.link.as_deref(), Some("https://contacts.google.com/person/c123"));
        // A person with nothing more: empty, no errors.
        assert_eq!(details(&json!({})), Details::default());
    }

    #[test]
    fn the_contacts_own_photo_only() {
        // The letter Google makes up isn't a photo.
        assert_eq!(photo_url(&json!({ "photos": [{ "url": "https://lh3.googleusercontent.com/cm/abc=s100", "default": true }] })), None);
        assert_eq!(
            photo_url(&json!({ "photos": [
                { "url": "https://lh3.googleusercontent.com/cm/abc=s100", "default": true },
                { "url": "https://lh3.googleusercontent.com/contacts/xyz=s100", "metadata": { "primary": true } }
            ] })),
            Some("https://lh3.googleusercontent.com/contacts/xyz=s256".to_string())
        );
        assert_eq!(photo_url(&json!({ "photos": [{ "url": "https://lh3.googleusercontent.com/a/x" }] })).as_deref(), Some("https://lh3.googleusercontent.com/a/x"));
        assert_eq!(photo_url(&json!({ "photos": [{ "url": "http://insecure.example/p.jpg" }] })), None);
    }

    #[test]
    fn a_senders_google_contact() {
        // Whose picture a sender gets: a Google contact with the address, whatever its case;
        // not a card kept only here.
        let (dir, store, acct) = setup("sendercard");
        let g = Fake::new(1);
        g.add("Ann", "Ann@X.com", "work");
        block(sync(&store, acct, &g, 1)).unwrap();
        let ann = store.cards().unwrap().into_iter().find(|c| c.name == "Ann").unwrap().id;
        let local = store
            .save_card(crate::addressbook::Card { id: 0, name: "Bob".into(), emails: vec!["bob@x.com".into()], phones: vec![], company: String::new(), notes: String::new(), google: None, ..Default::default() })
            .unwrap();
        assert_eq!(store.pictured_cards_with_email("ann@x.com").unwrap(), vec![ann]);
        assert_eq!(store.pictured_cards_with_email(" ANN@x.com ").unwrap(), vec![ann]);
        assert!(store.pictured_cards_with_email("bob@x.com").unwrap().is_empty(), "card {local} isn't a Google contact");
        assert!(store.pictured_cards_with_email("nobody@x.com").unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_page_failing_changes_nothing() {
        let (dir, store, acct) = setup("pagefail");
        let g = Fake::new(1);
        g.add("Ann", "ann@x.com", "work");
        g.add("Bob", "bob@x.com", "home");
        *g.fail_page.borrow_mut() = Some(1);
        assert!(block(sync(&store, acct, &g, 1)).is_err());
        assert!(names(&store).is_empty(), "nothing applied from the first page alone");
        *g.fail_page.borrow_mut() = None;
        block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(names(&store), ["Ann", "Bob"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn edits_here_go_there_keeping_what_the_app_doesnt_edit() {
        let (dir, store, acct) = setup("push");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        block(sync(&store, acct, &g, 1)).unwrap();
        let card = store.cards().unwrap().into_iter().find(|c| c.name == "Ann").unwrap();
        // A user's edit: the card changes and its link is marked (what Core::save_card does).
        store.save_card(Card { emails: vec!["ANN@x.com".into(), "ann@home.org".into()], notes: "Met at the fair".into(), ..card.clone() }).unwrap();
        let mut l = store.card_link(card.id).unwrap().unwrap();
        l.dirty = true;
        store.save_card_link(&l).unwrap();
        let r = block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(r.sent, 1);
        let there = g.people.borrow()[&ann].clone();
        assert_eq!(there["emailAddresses"][0], json!({ "value": "ANN@x.com", "type": "work" }), "type kept, output-only fields not sent");
        assert_eq!(there["emailAddresses"][1], json!({ "value": "ann@home.org" }));
        assert_eq!(there["organizations"][0]["title"], "CTO", "kept");
        assert_eq!(there["biographies"][0]["value"], "Met at the fair");
        assert_eq!(there["names"][0]["givenName"], "Ann", "the name unchanged: sent as it was");
        assert!(!store.card_link(card.id).unwrap().unwrap().dirty);
        // A sync after it doesn't bring it back as a change.
        assert!(!block(sync(&store, acct, &g, 3)).unwrap().any());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_conflict_reads_theirs_and_sends_ours_on_top() {
        let (dir, store, acct) = setup("conflict");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        block(sync(&store, acct, &g, 1)).unwrap();
        g.edit(&ann, |p| p["organizations"][0]["title"] = json!("CEO"));
        let card = store.cards().unwrap()[0].clone();
        store.save_card(Card { company: "Acme Ltd".into(), ..card.clone() }).unwrap();
        let mut l = store.card_link(card.id).unwrap().unwrap();
        l.dirty = true;
        store.save_card_link(&l).unwrap();
        block(sync(&store, acct, &g, 2)).unwrap();
        let there = g.people.borrow()[&ann].clone();
        assert_eq!((there["organizations"][0]["name"].as_str(), there["organizations"][0]["title"].as_str()), (Some("Acme Ltd"), Some("CEO")));
        assert_eq!(store.cards().unwrap()[0].company, "Acme Ltd");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn first_and_last_names() {
        let (dir, store, acct) = setup("names");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        g.edit(&ann, |p| p["names"] = json!([{ "displayName": "Dr. Ann B. van der Doe", "honorificPrefix": "Dr.", "givenName": "Ann", "middleName": "B.", "familyName": "van der Doe" }]));
        block(sync(&store, acct, &g, 1)).unwrap();
        let card = || store.cards().unwrap().remove(0);
        let parts = |c: Card| (c.name, c.first, c.last);
        let three = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        assert_eq!(parts(card()), three("Dr. Ann B. van der Doe", "Ann B.", "van der Doe"));
        // The last name changed here: the rest of the name there stays.
        store.save_card(Card { last: "Roe".into(), ..card() }).unwrap();
        store.mark_card_edited(card().id).unwrap();
        assert_eq!(card().name, "Dr. Ann B. Roe");
        assert_eq!(block(sync(&store, acct, &g, 2)).unwrap().sent, 1);
        let n = g.people.borrow()[&ann]["names"][0].clone();
        assert_eq!(n, json!({ "displayName": "Dr. Ann B. Roe", "honorificPrefix": "Dr.", "givenName": "Ann", "middleName": "B.", "familyName": "Roe" }));
        assert!(!block(sync(&store, acct, &g, 3)).unwrap().any());
        assert_eq!(parts(card()), three("Dr. Ann B. Roe", "Ann B.", "Roe"));
        // The first: the middle name was part of it.
        store.save_card(Card { first: "Bea".into(), ..card() }).unwrap();
        store.mark_card_edited(card().id).unwrap();
        block(sync(&store, acct, &g, 4)).unwrap();
        let n = g.people.borrow()[&ann]["names"][0].clone();
        assert_eq!((n["givenName"].as_str(), n.get("middleName"), n["familyName"].as_str()), (Some("Bea"), None, Some("Roe")));
        // Only its last name changed there.
        g.edit(&ann, |p| p["names"][0]["familyName"] = json!("Poe"));
        assert_eq!(block(sync(&store, acct, &g, 5)).unwrap().changed, 1);
        assert_eq!(card().last, "Poe");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn labels_chosen_here() {
        let (dir, store, acct) = setup("labels");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        g.edit(&ann, |p| p["phoneNumbers"] = json!([{ "value": "555-0100", "type": "mobile" }, { "value": "555-0101", "type": "Boat" }]));
        block(sync(&store, acct, &g, 1)).unwrap();
        let card = || store.cards().unwrap().remove(0);
        assert_eq!((card().email_labels, card().phone_labels), (vec!["work".to_string()], vec!["mobile".to_string(), "Boat".into()]));
        // A card synced before labels were kept: from the contact as last seen.
        store.forget_labels(card().id);
        assert_eq!(card().phone_labels, ["mobile", "Boat"]);
        // A number corrected keeps its label; another gets a new one; one is taken off.
        let c = card();
        store
            .save_card(Card {
                phones: vec!["555-0199".into(), "555-0101".into(), "555-0102".into()],
                phone_labels: vec!["mobile".into(), "workFax".into(), "home".into()],
                email_labels: vec!["".into()],
                ..c.clone()
            })
            .unwrap();
        store.mark_card_edited(c.id).unwrap();
        block(sync(&store, acct, &g, 2)).unwrap();
        let there = g.people.borrow()[&ann].clone();
        assert_eq!(
            there["phoneNumbers"],
            json!([{ "value": "555-0199", "type": "mobile" }, { "value": "555-0101", "type": "workFax" }, { "value": "555-0102", "type": "home" }])
        );
        assert!(there["emailAddresses"][0].get("type").is_none());
        assert_eq!(card().phone_labels, ["mobile", "workFax", "home"]);
        // Changed there: here too.
        g.edit(&ann, |p| p["phoneNumbers"][2]["type"] = json!("work"));
        assert_eq!(block(sync(&store, acct, &g, 3)).unwrap().changed, 1);
        assert_eq!(card().phone_labels[2], "work");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pictures_chosen_here() {
        let (dir, store, acct) = setup("photos");
        let g = Fake::new(10);
        let ann = g.add("Ann", "ann@x.com", "work");
        block(sync(&store, acct, &g, 1)).unwrap();
        let id = store.cards().unwrap()[0].id;
        let photos = |g: &Fake| g.calls.borrow().iter().filter(|c| c.starts_with("photo")).cloned().collect::<Vec<_>>();
        let version = || photo_url(&serde_json::from_str(&store.card_link(id).unwrap().unwrap().raw.unwrap()).unwrap());
        // Sent once, and known here as the version Google answered with.
        store.set_own_photo(id, Some(b"jpeg")).unwrap();
        assert_eq!(store.own_photo(id).unwrap(), Some((b"jpeg".to_vec(), None)));
        assert_eq!(block(sync(&store, acct, &g, 2)).unwrap().sent, 1);
        assert_eq!(photos(&g), [format!("photo {ann} Some(4)")]);
        assert!(version().is_some());
        assert_eq!(store.own_photo(id).unwrap(), Some((b"jpeg".to_vec(), version())));
        block(sync(&store, acct, &g, 3)).unwrap();
        assert_eq!(photos(&g).len(), 1, "not again");
        // Something else changed there meanwhile comes with the answer.
        g.edit(&ann, |p| p["organizations"][0]["name"] = json!("Fabrikam"));
        store.set_own_photo(id, Some(b"")).unwrap();
        block(sync(&store, acct, &g, 4)).unwrap();
        assert_eq!(photos(&g)[1], format!("photo {ann} None"), "taken away");
        assert_eq!((version(), store.card(id).unwrap().unwrap().company.as_str()), (None, "Fabrikam"));
        // Not reached: said, kept and tried again; the rest syncs.
        *g.photo_fails.borrow_mut() = Some(PeopleError::Other(anyhow!("network")));
        store.set_own_photo(id, Some(b"next")).unwrap();
        g.add("Bob", "bob@x.com", "work");
        let r = block(sync(&store, acct, &g, 5)).unwrap();
        assert_eq!((r.added, r.sent), (1, 0));
        assert!(r.photo_error.unwrap().contains("Ann hasn't been sent yet"));
        assert_eq!(block(sync(&store, acct, &g, 6)).unwrap(), SyncReport { sent: 1, changed: 0, ..Default::default() });
        // Only the picture changed there: a change, so what's shown is asked for again.
        g.edit(&ann, |p| p["photos"] = json!([{ "url": "https://photos.example/there" }]));
        assert_eq!(block(sync(&store, acct, &g, 6)).unwrap(), SyncReport { changed: 1, ..Default::default() });
        // Refused: said, and not tried again.
        *g.photo_fails.borrow_mut() = Some(PeopleError::Refused("too small".into()));
        store.set_own_photo(id, Some(b"bad")).unwrap();
        assert!(block(sync(&store, acct, &g, 7)).unwrap().photo_error.unwrap().contains("didn't take the picture chosen for Ann"));
        assert_eq!(store.own_photo(id).unwrap(), None);
        assert_eq!(block(sync(&store, acct, &g, 8)).unwrap(), SyncReport::default());
        // A new contact's goes after it's made there.
        let new = store.save_card(Card { name: "Kid".into(), ..Default::default() }).unwrap();
        store.save_card_link(&new_link(new, acct, &[])).unwrap();
        store.set_own_photo(new, Some(b"kid")).unwrap();
        assert_eq!(block(sync(&store, acct, &g, 9)).unwrap().sent, 2);
        store.delete_card(new).unwrap();
        assert_eq!(store.own_photo(new).unwrap(), None, "goes with the contact");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn made_in_a_group() {
        let (dir, store, acct) = setup("ingroup");
        let g = Fake::new(10);
        block(sync(&store, acct, &g, 1)).unwrap();
        // Made while looking at "Family" (Core::save_card): in it here at once…
        let id = store.save_card(Card { name: "Kid".into(), ..Default::default() }).unwrap();
        store.save_card_link(&new_link(id, acct, &["contactGroups/family1".into()])).unwrap();
        assert_eq!(store.card(id).unwrap().unwrap().groups, ["contactGroups/family1"]);
        // …and created in it there.
        block(sync(&store, acct, &g, 2)).unwrap();
        let there = g.people.borrow().values().next().cloned().unwrap();
        assert_eq!(groups_of(&there), ["contactGroups/family1"]);
        assert_eq!(store.card(id).unwrap().unwrap().groups, ["contactGroups/family1"]);
        // My Contacts isn't sent: Google adds every new contact to it.
        let id = store.save_card(Card { name: "Other".into(), ..Default::default() }).unwrap();
        store.save_card_link(&new_link(id, acct, &["contactGroups/myContacts".into()])).unwrap();
        assert_eq!(store.card(id).unwrap().unwrap().groups, ["contactGroups/myContacts"], "shown in My Contacts meanwhile");
        let p = person_to_create(&serde_json::from_str(&store.card_link(id).unwrap().unwrap().raw.unwrap()).unwrap(), &store.card(id).unwrap().unwrap());
        assert!(p.get("memberships").is_none());
        // None: as before.
        assert!(new_link(1, acct, &[]).raw.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn made_and_deleted_here() {
        let (dir, store, acct) = setup("create");
        let g = Fake::new(10);
        let bob = g.add("Bob", "bob@x.com", "home");
        block(sync(&store, acct, &g, 1)).unwrap();
        // New in this account's contacts (Core::save_card with google = account).
        let id = store.save_card(Card { name: "New One".into(), emails: vec!["n@x.com".into()], ..Default::default() }).unwrap();
        store.save_card_link(&CardLink { card_id: id, account_id: acct, resource: None, etag: None, raw: None, dirty: true }).unwrap();
        // Bob deleted here (Core::delete_card).
        let b = store.cards().unwrap().into_iter().find(|c| c.name == "Bob").unwrap();
        store.add_card_tombstone(acct, &bob).unwrap();
        store.delete_card(b.id).unwrap();
        block(sync(&store, acct, &g, 2)).unwrap();
        let there: Vec<String> = g.people.borrow().values().map(person_name).collect();
        assert_eq!(there, ["New One"]);
        assert_eq!(names(&store), ["New One"]);
        assert!(store.card_link(id).unwrap().unwrap().resource.is_some());
        assert!(store.card_tombstones(acct).unwrap().is_empty());
        // Disconnecting takes its cards here, nothing there.
        store.remove_google_link(acct).unwrap();
        assert!(names(&store).is_empty());
        assert_eq!(g.people.borrow().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_edit_made_while_a_sync_sends_the_last_one_is_kept_and_sent() {
        let (dir, store, acct) = setup("editduring");
        let store = std::sync::Arc::new(store);
        let g = Fake::new(10);
        let bob = g.add("Bob", "bob@x.com", "home");
        block(sync(&store, acct, &g, 1)).unwrap();
        let card = || store.cards().unwrap().into_iter().find(|c| c.name == "Bob").unwrap();
        let id = card().id;
        store.save_card(Card { notes: "first".into(), ..card() }).unwrap();
        store.mark_card_edited(id).unwrap();
        // Edited again while the first edit is on its way to Google.
        let s = store.clone();
        *g.during_update.borrow_mut() = Some(Box::new(move || {
            let c = s.card(id).unwrap().unwrap();
            s.save_card(Card { notes: "second".into(), ..c }).unwrap();
            s.mark_card_edited(id).unwrap();
        }));
        block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(g.people.borrow()[&bob]["biographies"][0]["value"], "first");
        assert_eq!(card().notes, "second", "not overwritten by what Google has");
        assert!(store.card_link(id).unwrap().unwrap().dirty, "the second edit still to send");
        block(sync(&store, acct, &g, 3)).unwrap();
        assert_eq!(g.people.borrow()[&bob]["biographies"][0]["value"], "second", "sent at the next sync");
        assert!(!store.card_link(id).unwrap().unwrap().dirty);
        drop(g);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_contact_just_made_isnt_lost_when_googles_list_lags() {
        let (dir, store, acct) = setup("lag");
        let g = Fake::new(10);
        g.add("Ann", "ann@x.com", "work");
        block(sync(&store, acct, &g, 1)).unwrap();
        // Made here; the token has expired, so the sync reads the whole list, which doesn't
        // show the new contact yet.
        let id = store.save_card(Card { name: "New One".into(), emails: vec!["n@x.com".into()], ..Default::default() }).unwrap();
        store.save_card_link(&CardLink { card_id: id, account_id: acct, resource: None, etag: None, raw: None, dirty: true }).unwrap();
        *g.expire.borrow_mut() = true;
        *g.lagging.borrow_mut() = true;
        let r = block(sync(&store, acct, &g, 2)).unwrap();
        assert_eq!(r.removed, 0);
        assert_eq!(names(&store), ["Ann", "New One"], "kept");
        assert!(store.card_link(id).unwrap().unwrap().resource.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn people_without_a_name_or_address_are_left_out() {
        let p = json!({ "resourceName": "people/c1", "phoneNumbers": [{ "value": "+1 555" }] });
        assert!(card_from_person(&p, 1).title().is_empty());
        let p = json!({ "names": [{ "unstructuredName": "Jo" }] });
        assert_eq!(card_from_person(&p, 1).name, "Jo");
    }

    /// The real People API: `GOOGLE_ACCESS_TOKEN=… cargo test -p mail-core gcontacts::tests::live -- --ignored`
    /// (reads only).
    #[tokio::test]
    #[ignore]
    async fn live() {
        let token = std::env::var("GOOGLE_ACCESS_TOKEN").expect("GOOGLE_ACCESS_TOKEN");
        let api = GoogleApi { access_token: token };
        let page = api.list(None, None).await.unwrap();
        println!("{} people, next page: {}", page.people.len(), page.next_page.is_some());
    }
}
