//! Settings kept in step between the user's computers (#146): each saves its settings in a
//! message in a folder no list shows (`FOLDER`), on the account the user chose for it, and takes
//! on what the others saved, as that computer is set to (`Mode`). The settings are those of a
//! settings file mailed to yourself (`settings_file`, #94), here as single entries, so that what
//! changed on one computer goes to the others without undoing what changed on them.
//!
//! This part is what changed where, and the message: pure, but for reading and taking the
//! settings (`settings_file::export` and `apply`). `Core::settings_sync` does a turn of it, and
//! `sync::SettingsOp` what it needs of the mail server.
//!
//! A computer remembers, for each entry, its own value when it last saved (`State::mine`) and the
//! one on the server it last dealt with (`State::theirs`). An entry of its own that's no longer
//! `mine` was changed here, and is saved; one on the server that's no longer `theirs` was changed
//! on another computer, and is taken on (or asked about, or left). No clocks are compared.

use std::collections::BTreeMap;

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::settings_file::{self, SettingsFile, Taking};
use crate::store::Store;

/// The folder the settings are in, as it's named on the server (where another mail app, or the
/// provider's website, may show it). Not among the app's own (`Store::sync_folder_list_from`).
pub const FOLDER: &str = "Email app settings";
/// How the messages' Message-IDs start: Gmail has them in All Mail too, where they're left out
/// (`Store::upsert_headers_since`).
pub const MESSAGE_ID: &str = "email-app-settings.";
const FILE_NAME: &str = "email-app-settings.json";
const FORMAT: &str = "email-settings-in-step";
/// The version this app writes and the newest it reads. Entries it doesn't know are kept as they
/// are, so a new kind of setting isn't a new version.
const VERSION: u32 = 1;

/// Each setting by its name ("ui/ui.theme", "tag/waiting_on", "account/john@example.com/nickname").
/// A signature is told by an id the computers share (`Store::signature_ids`), as are the ones an
/// account has chosen: two computers may each have a "Signature" that's another. One of a fixed set (an option, a field of an account) that isn't set has null; one that's
/// there or isn't (a signature, a tag, a picture rule: `comes_and_goes`) is absent.
pub type Entries = BTreeMap<String, Value>;

/// What a computer does with settings changed on another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// Taken on as they come, but for a few that always ask (`Change::asks`).
    Auto,
    #[default]
    Ask,
    /// Left. What's changed on this computer is still saved for the others.
    Ignore,
}

/// What this computer knows (kept in the store's `settings`, as one value).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    /// The account whose mailbox keeps them, by address. None: off.
    pub account: Option<String>,
    pub mode: Mode,
    /// This computer's entries when it last saved. None: it hasn't yet, and saves nothing until
    /// the user has said what to do with the settings already kept there.
    pub mine: Option<Entries>,
    /// The server's entries it has dealt with: taken on, left as the user said, or its own.
    /// None: it hasn't taken any side yet (all of them are asked about at once).
    pub theirs: Option<Entries>,
    /// The first saves of those it knows (`Saved::origins`): what's there now going back to
    /// another as well is news (`State::found`).
    pub origins: Vec<String>,
    /// The signatures here when this computer began to join, by their ids (`match_signatures`).
    /// None: it doesn't, or hasn't been asked yet.
    pub joining: Option<Entries>,
}

/// A save, by its name, and the entries it changed (the first: all of them).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Step {
    save: String,
    changed: Vec<String>,
}

const STEPS: usize = 50;

/// The settings as a message has them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    format: String,
    version: u32,
    /// The app version that wrote it.
    pub app: String,
    /// When (ms since the epoch), to show.
    pub made: i64,
    /// The computer that wrote it, to show.
    #[serde(default)]
    pub by: Option<String>,
    /// This save's own name (random).
    pub save: String,
    /// The saves it comes from, oldest first, itself the last (the newest `STEPS` of them). One of
    /// the others that's still there (taking it away failed) is only an older one; two that don't
    /// come from each other were saved at the same moment (`one_of`).
    #[serde(default)]
    steps: Vec<Step>,
    /// The lists (`LISTS`) it changed, as they were before.
    #[serde(default)]
    was: Entries,
    /// The first save all of this comes from (several, when computers started at the same moment).
    #[serde(default)]
    origins: Vec<String>,
    pub entries: Entries,
}

/// A setting changed on another computer, to show.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub kind: Kind,
    /// Which: a signature's or a tag's name, an account's or a sender's address, an option's key.
    pub name: String,
    pub removed: bool,
    /// Always asked about, however this computer is set: what could send mail, or a password,
    /// somewhere else, and accounts, which need signing in to.
    pub asks: bool,
    /// More to show: a new account's or a changed one's servers, its send-as addresses.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    NewAccount,
    /// Its name, color, notifications, default signatures…
    Account,
    Servers,
    SendAs,
    Signature,
    Tag,
    PictureRule,
    ForgottenAddress,
    Choice,
    Option,
}

// ---- entries ---------------------------------------------------------------------------------

/// An account's fields, as `settings_file::AccountSettings` has them (`notifications` one by one).
const ACCOUNT_FIELDS: [&str; 14] = [
    "provider", "signIn", "servers", "opensThrough", "mailByGraph", "contacts", "senderName", "nickname", "markLetter", "markColor", "offline",
    "newSignature", "replySignature", "sendAs",
];
/// Of an account that's here already, these stay as they are on each computer: how it signs in and
/// gets its mail there, and whether that computer keeps its attachments.
const OWN_FIELDS: [&str; 6] = ["provider", "signIn", "opensThrough", "mailByGraph", "contacts", "offline"];
/// How an account connects, which goes as a whole: a mail server is no use to one that's at Gmail
/// on another computer. So one added here again has all of it saved as it was just set up, and one
/// that's another kind of account here than the one kept (`same_kind`) takes and saves none of it.
const CONNECTS: [&str; 6] = ["provider", "signIn", "servers", "opensThrough", "mailByGraph", "contacts"];
/// The signatures an account uses, and each address it sends as.
const CHOSEN: [&str; 2] = ["newSignature", "replySignature"];
/// Every account has it: the account itself, there or not.
const THERE: &str = "provider";
/// Kept beside an account's fields (true) once it was removed on a computer, until one that has it
/// says so: it isn't offered to a computer without it. What's kept of it stays, so it's not lost
/// for the computers that have it, nor for that one should it be added again.
const GONE: &str = "gone";
/// Lists (and the keys, by command) that two computers can each add to: what was added, taken out
/// or changed here is done to the one kept, not put in its place.
const LISTS: [&str; 4] = ["ui/ui.favoriteFolders", "ui/ui.savedSearches", "ui/ui.keys", "/sendAs"];

/// Of a signature's key, its id.
fn signature_key(key: &str) -> Option<&str> {
    key.strip_prefix("signature/")
}

fn comes_and_goes(key: &str) -> bool {
    ["signature/", "tag/", "picture/", "forgotten/"].iter().any(|p| key.starts_with(p))
}

/// "account/john@example.com/sendAs": the address and the field.
fn account_key(key: &str) -> Option<(&str, &str)> {
    key.strip_prefix("account/")?.split_once('/')
}

fn has_account(e: &Entries, email: &str) -> bool {
    e.contains_key(&format!("account/{email}/{THERE}"))
}

/// Whether the account `email` is the same kind (Gmail, Microsoft, another) in both.
fn same_kind(a: &Entries, b: &Entries, email: &str) -> bool {
    let kind = format!("account/{email}/{THERE}");
    a.get(&kind) == b.get(&kind)
}

/// Whether the account `email` of `kept`, not here, can be added here: it isn't `GONE`, and this
/// version knows how it connects (the account a shared mailbox opens through as well, which may be
/// here already). One it can't add is left where it is, and doesn't stop the rest.
fn can_add(kept: &Entries, now: &Entries, email: &str) -> bool {
    let of = |e: &Entries, email: &str| -> Entries {
        let of = format!("account/{email}/");
        e.iter().filter(|(k, _)| k.starts_with(&of)).map(|(k, v)| (k.clone(), v.clone())).collect()
    };
    let opens = |email: &str| kept.get(&format!("account/{email}/opensThrough")).and_then(Value::as_str).map(str::to_lowercase);
    let mut e = of(kept, email);
    if let Some(through) = opens(email) {
        if !has_account(now, &through) && (opens(&through).is_some() || !can_add(kept, now, &through)) {
            return false;
        }
        e.extend(of(if has_account(now, &through) { now } else { kept }, &through));
    }
    !e.contains_key(&format!("account/{email}/{GONE}"))
        && to_file(&e).is_ok_and(|f| f.accounts.iter().find(|a| a.email == email).is_some_and(|a| settings_file::check(&f, a).is_ok()))
}

/// The accounts of `e`, by address.
fn accounts(e: &Entries) -> impl Iterator<Item = &str> {
    e.keys().filter_map(|k| account_key(k)).filter(|(_, field)| *field == THERE).map(|(email, _)| email)
}

/// Whether a computer whose settings are `now` knows the entry `key`: one it doesn't is a newer
/// version's.
fn knows(now: &Entries, key: &str) -> bool {
    comes_and_goes(key) || now.contains_key(key) || account_key(key).is_some_and(|(email, _)| !has_account(now, email))
}

/// The settings here as entries. `ui` has every option the window knows, null where it isn't set.
pub fn entries(store: &Store, ui: &Map<String, Value>) -> Result<Entries> {
    from_file(&settings_file::export_as(store, ui.clone(), false, 0, Some(store.signature_ids()?))?)
}

fn from_file(file: &SettingsFile) -> Result<Entries> {
    let mut out = Entries::new();
    for a in &file.accounts {
        let email = a.email.to_lowercase();
        let mut v = serde_json::to_value(a)?;
        for f in ACCOUNT_FIELDS {
            out.insert(format!("account/{email}/{f}"), v[f].take());
        }
        for (f, on) in v["notifications"].as_object().into_iter().flatten() {
            out.insert(format!("account/{email}/notifications/{f}"), on.clone());
        }
    }
    for s in &file.signatures {
        if let Some(id) = &s.id {
            out.insert(format!("signature/{id}"), json!({ "name": s.name, "html": s.html }));
        }
    }
    for t in &file.tags {
        out.insert(format!("tag/{}", t.keyword), json!({ "name": t.name, "color": t.color }));
    }
    for r in &file.picture_rules {
        out.insert(format!("picture/{}", r.to_lowercase()), json!(true));
    }
    for a in &file.forgotten_addresses {
        out.insert(format!("forgotten/{}", a.to_lowercase()), json!(true));
    }
    for (k, on) in &file.choices {
        out.insert(format!("choice/{k}"), json!(on));
    }
    for (k, v) in &file.ui {
        out.insert(format!("ui/{k}"), v.clone());
    }
    Ok(out)
}

/// Entries as a settings file to take in; its accounts aren't checked (`settings_file::check`).
/// What this version doesn't know is left out.
fn to_file(e: &Entries) -> Result<SettingsFile> {
    let mut accounts: BTreeMap<&str, Map<String, Value>> = BTreeMap::new();
    let (mut signatures, mut tags, mut rules, mut forgotten) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let (mut choices, mut ui) = (Map::new(), Map::new());
    for (key, v) in e {
        if let Some((email, field)) = account_key(key) {
            if !has_account(e, email) {
                continue;
            }
            let a = accounts.entry(email).or_default();
            if let Some(f) = field.strip_prefix("notifications/") {
                a.entry("notifications").or_insert_with(|| json!({}))[f] = v.clone();
            } else if !v.is_null() {
                a.insert(field.into(), v.clone());
            }
        } else if let Some(id) = signature_key(key) {
            if v["name"].is_string() && v["html"].is_string() {
                signatures.push(json!({ "id": id, "name": v["name"], "html": v["html"] }));
            }
        } else if let Some(keyword) = key.strip_prefix("tag/") {
            tags.push(json!({ "keyword": keyword, "name": v["name"], "color": v["color"] }));
        } else if let Some(addr) = key.strip_prefix("picture/") {
            rules.push(addr);
        } else if let Some(addr) = key.strip_prefix("forgotten/") {
            forgotten.push(addr);
        } else if let Some(k) = key.strip_prefix("choice/") {
            choices.insert(k.into(), v.clone());
        } else if let Some(k) = key.strip_prefix("ui/").filter(|_| !v.is_null()) {
            ui.insert(k.into(), v.clone());
        }
    }
    let mut accounts: Vec<Value> = accounts
        .into_iter()
        .map(|(email, mut a)| {
            a.insert("email".into(), json!(email));
            a.entry("senderName").or_insert_with(|| json!(""));
            Value::Object(a)
        })
        .collect();
    // (Several that are new here are listed by name: their ids say nothing.)
    signatures.sort_by_key(|s| s["name"].as_str().map(str::to_lowercase));
    // A shared mailbox after the account it opens through.
    accounts.sort_by_key(|a| a.get("opensThrough").is_some());
    let file = json!({
        "format": settings_file::FORMAT, "version": settings_file::VERSION, "app": env!("CARGO_PKG_VERSION"), "made": 0,
        "accounts": accounts, "signatures": signatures, "tags": tags, "pictureRules": rules,
        "forgottenAddresses": forgotten, "choices": choices, "ui": ui,
    });
    Ok(serde_json::from_value(file)?)
}

// ---- what changed ----------------------------------------------------------------------------

/// Entries to change: to a value, or (None) gone.
pub type Changes = BTreeMap<String, Option<Value>>;

/// What was changed here since `mine`: `now` against it, for the server's entries, `kept`.
/// - An option or a field this version came to know since isn't a change of the user's: the
///   server's stays (`remote_changes` brings it here).
/// - Neither is all of an account added here that's kept already: the kept one's settings come.
///   But how it connects (`CONNECTS`) is as it was just set up here: it may have moved since.
/// - An account removed here is only noted (`GONE`), until a computer that has it takes that back.
/// - Nor is it one that an account has no signature left when the one it used here, and not in
///   `kept`, was deleted: the one it uses there stays.
pub fn local_changes(mine: &Entries, now: &Entries, kept: &Entries) -> Changes {
    let mut out = Changes::new();
    let mine = &without_deleted(mine, now, kept);
    for key in mine.keys().chain(now.keys()) {
        let (was, is) = (mine.get(key), now.get(key));
        if was == is || out.contains_key(key) {
            continue;
        }
        if comes_and_goes(key) {
            out.insert(key.clone(), is.cloned());
            continue;
        }
        let account = account_key(key).map(|(email, _)| email);
        match (was, is) {
            (_, None) => {
                if let Some(email) = account.filter(|e| !has_account(now, e) && has_account(kept, e)) {
                    out.insert(format!("account/{email}/{GONE}"), Some(json!(true)));
                }
            }
            (None, Some(v)) if kept.contains_key(key) => {
                if account_key(key).is_some_and(|(email, field)| !has_account(mine, email) && CONNECTS.contains(&field)) && kept.get(key) != Some(v) {
                    out.insert(key.clone(), Some(v.clone()));
                }
            }
            (Some(_), Some(_)) if account_key(key).is_some_and(|(email, field)| CONNECTS.contains(&field) && has_account(kept, email) && !same_kind(now, kept, email)) => {}
            (_, Some(v)) => {
                let v = match (was, kept.get(key)) {
                    (Some(was), Some(there)) if is_list(key) => list_changed(was, v, there),
                    _ => v.clone(),
                };
                out.insert(key.clone(), Some(v));
            }
        }
    }
    for email in accounts(now) {
        if kept.contains_key(&format!("account/{email}/{GONE}")) {
            out.insert(format!("account/{email}/{GONE}"), None);
        }
        // Not kept at all (its folder was deleted, and another computer's settings are the first).
        if !has_account(kept, email) {
            let of = format!("account/{email}/");
            out.extend(now.iter().filter(|(k, _)| k.starts_with(&of)).map(|(k, v)| (k.clone(), Some(v.clone()))));
        }
    }
    out
}

/// Which signatures an account's entry (a default, or its send-as addresses) names.
fn signatures_in(v: &Value) -> Vec<&str> {
    match v {
        Value::String(id) => vec![id],
        Value::Array(list) => list.iter().flat_map(|a| CHOSEN.iter().filter_map(|f| a[*f].as_str())).collect(),
        _ => Vec::new(),
    }
}

/// `mine` with the signatures deleted here since, where an account used one that `kept` doesn't
/// have for it, as that account is now: not a change to save.
fn without_deleted(mine: &Entries, now: &Entries, kept: &Entries) -> Entries {
    let deleted = |v: &Value| v.as_str().is_some_and(|id| mine.contains_key(&format!("signature/{id}")) && !now.contains_key(&format!("signature/{id}")));
    let of = |list: &Value, email: &Value| list.as_array().and_then(|l| l.iter().find(|a| a["email"] == *email)).cloned();
    let mut out = mine.clone();
    for (key, v) in &mut out {
        let Some((_, field)) = account_key(key) else { continue };
        let (Some(is), Some(there)) = (now.get(key), kept.get(key)) else { continue };
        if CHOSEN.contains(&field) && deleted(v) && there != v {
            *v = is.clone();
        } else if field == "sendAs" {
            for a in v.as_array_mut().into_iter().flatten() {
                let (Some(is), Some(there)) = (of(is, &a["email"]), of(there, &a["email"])) else { continue };
                for f in CHOSEN {
                    if deleted(&a[f]) && there[f] != a[f] {
                        a[f] = is[f].clone();
                    }
                }
            }
        }
    }
    out
}

fn is_list(key: &str) -> bool {
    LISTS.iter().any(|l| key.ends_with(l))
}

/// The list `there` (one of `LISTS`) with what was changed in this computer's from `was` to `is`.
fn list_changed(was: &Value, is: &Value, there: &Value) -> Value {
    if was == there {
        return is.clone();
    }
    if [was, is, there].iter().any(|v| v.is_object()) {
        let of = |v: &Value| v.as_object().cloned().unwrap_or_default();
        let (was, is, mut out) = (of(was), of(is), of(there));
        out.retain(|k, _| !was.contains_key(k) || is.contains_key(k));
        out.extend(is.into_iter().filter(|(k, v)| was.get(k) != Some(v)));
        return Value::Object(out);
    }
    let of = |v: &Value| v.as_array().cloned().unwrap_or_default();
    // A saved search by its id, an address by itself; a folder is its own name.
    let name = |v: &Value| ["id", "email"].iter().find_map(|f| v[*f].as_str()).map_or_else(|| v.clone(), |s| json!(s.to_lowercase()));
    let (was, is, mut out) = (of(was), of(is), of(there));
    let has = |list: &[Value], v: &Value| list.iter().any(|x| name(x) == name(v));
    out.retain(|x| !has(&was, x) || has(&is, x));
    for v in is.iter().filter(|v| !was.contains(v)) {
        match out.iter_mut().find(|x| name(x) == name(v)) {
            Some(x) => *x = v.clone(),
            None => out.push(v.clone()),
        }
    }
    // Put in another order here: that goes too, what's only there after it.
    let order = |of: &[Value], both: &[Value]| -> Vec<Value> { of.iter().filter(|v| has(both, v)).map(&name).collect() };
    if order(&was, &is) != order(&is, &was) {
        out.sort_by_key(|x| is.iter().position(|v| name(v) == name(x)).unwrap_or(usize::MAX));
    }
    Value::Array(out)
}

/// The list `here` with what was changed in the one kept, from `was` to `is`: that one, if they
/// then differ only in their order.
fn list_taken(was: &Value, is: &Value, here: &Value) -> Value {
    let out = list_changed(was, is, here);
    match (out.as_array(), is.as_array()) {
        (Some(o), Some(i)) if o.iter().all(|v| i.contains(v)) && i.iter().all(|v| o.contains(v)) => is.clone(),
        _ => out,
    }
}

/// Which question this is, for its answer to name: what's `asked`, and what's here of it (`now`).
/// Were either to change before the answer, that wasn't to this.
pub fn question(asked: &Changes, now: &Entries) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::hash::DefaultHasher::new();
    for (key, to) in asked {
        (key, json!([to, now.get(key)]).to_string()).hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

pub fn changed(e: &Entries, changes: &Changes) -> Entries {
    let mut out = e.clone();
    for (key, v) in changes {
        match v {
            Some(v) => out.insert(key.clone(), v.clone()),
            None => out.remove(key),
        };
    }
    out
}

/// The settings that `saves` (those in the folder, oldest first) come to: the newest's. More than
/// one is there when computers saved at the same moment: then what each changed since they went
/// apart too, the newest's before an older's. Every computer reads the same out of them, and the
/// next to save puts one in their place.
pub fn one_of(mut saves: Vec<Saved>) -> Option<Saved> {
    let older: Vec<bool> = saves.iter().map(|s| saves.iter().any(|o| o.save != s.save && o.comes_from(&s.save))).collect();
    let mut older = older.into_iter();
    saves.retain(|_| !older.next().unwrap_or(false));
    let mut out = saves.pop()?;
    while let Some(other) = saves.pop() {
        let ours: Vec<&String> = out.steps.iter().filter(|s| !other.comes_from(&s.save)).flat_map(|s| &s.changed).collect();
        let mut changes = Changes::new();
        for key in other.steps.iter().filter(|s| !out.comes_from(&s.save)).flat_map(|s| &s.changed) {
            let (is, there) = (other.entries.get(key), out.entries.get(key));
            if !ours.contains(&key) {
                changes.insert(key.clone(), is.cloned());
            } else if let (true, Some(is), Some(there)) = (is_list(key), is, there) {
                // (Changed by a save of its before this one: what it took out then isn't known.)
                changes.insert(key.clone(), Some(list_changed(other.was.get(key).unwrap_or(&Value::Null), is, there)));
            }
        }
        out.entries = changed(&out.entries, &changes);
        let mut steps: Vec<Step> = other.steps.iter().filter(|s| !out.comes_from(&s.save)).cloned().collect();
        steps.append(&mut out.steps);
        out.steps = steps;
        out.origins.extend(other.origins.iter().filter(|o| !out.origins.contains(o)).cloned().collect::<Vec<_>>());
        out.save = format!("{}+{}", out.save, other.save);
    }
    Some(out)
}

/// What the server has that this computer hasn't dealt with (`theirs`; None: nothing yet) and
/// that's otherwise here (`now`). Only what this version knows and an account here can take:
/// - An account removed elsewhere stays here: removing one deletes its mail from this computer.
/// - One added elsewhere is all of its fields (`Kind::NewAccount`). One this computer has dealt
///   with and doesn't have was left out, or removed here: nothing of it. Nor of one this
///   computer can't add (`can_add`).
/// - The mail servers of an account here only when they're of the same kind of account.
/// - Not a signature that's here just the same as another (`State::match_signatures`).
/// - Of a list (`LISTS`), what was changed in the one kept is done to the one here: the user may
///   have left it different, and what's only here is nowhere else. (Joining, there's no change to
///   go by: all of it.)
pub fn remote_changes(theirs: Option<&Entries>, kept: &Entries, now: &Entries) -> Changes {
    let none = Entries::new();
    let before = theirs.unwrap_or(&none);
    let new: Vec<&str> = accounts(kept).filter(|e| !has_account(now, e) && !has_account(before, e) && can_add(kept, now, e)).collect();
    let mut out = Changes::new();
    for key in before.keys().chain(kept.keys()) {
        let (was, is) = (before.get(key), kept.get(key));
        if was == is || is == now.get(key) {
            continue;
        }
        if comes_and_goes(key) {
            let twice = signature_key(key).is_some() && !now.contains_key(key) && now.iter().any(|(k, v)| signature_key(k).is_some() && Some(v) == is);
            if !twice {
                out.insert(key.clone(), is.cloned());
            }
            continue;
        }
        let Some(is) = is else { continue };
        let take = match account_key(key) {
            Some((email, field)) if has_account(now, email) => {
                now.contains_key(key) && !OWN_FIELDS.contains(&field) && (field != "servers" || same_kind(kept, now, email))
            }
            Some((email, _)) => new.contains(&email),
            None => now.contains_key(key),
        };
        let is = match now.get(key) {
            Some(here) if is_list(key) && theirs.is_some() => list_taken(was.unwrap_or(&Value::Null), is, here),
            _ => is.clone(),
        };
        if take && now.get(key) != Some(&is) {
            out.insert(key.clone(), Some(is));
        }
    }
    out
}

/// Whether a change is asked about however this computer is set (see `Change::asks`).
fn asks(key: &str, to: Option<&Value>, now: &Entries) -> bool {
    let Some((email, field)) = account_key(key) else { return false };
    // The addresses it sends as; not which signatures they have.
    let addresses = |v: Option<&Value>| -> Vec<[Value; 3]> {
        v.and_then(Value::as_array).into_iter().flatten().map(|s| [s["email"].clone(), s["name"].clone(), s["isDefault"].clone()]).collect()
    };
    !has_account(now, email) || field == "servers" || (field == "sendAs" && addresses(to) != addresses(now.get(key)))
}

/// `changes` split into those to take on by themselves and those to ask about. A signature that
/// isn't here as it was on the server before (`theirs`), as the user kept this computer's, is
/// asked about too: its text is nowhere else. And with it what an account that uses it is to use
/// then, or the answer would come after that was changed.
pub fn split(changes: Changes, theirs: &Entries, now: &Entries) -> (Changes, Changes) {
    let kept_own = |key: &str| signature_key(key).is_some() && now.contains_key(key) && now.get(key) != theirs.get(key);
    let own: Vec<String> = changes.keys().filter(|k| kept_own(k)).filter_map(|k| signature_key(k)).map(str::to_string).collect();
    let uses_own = |key: &str| account_key(key).is_some_and(|(_, f)| CHOSEN.contains(&f) || f == "sendAs") && theirs.get(key).is_some_and(|v| signatures_in(v).iter().any(|id| own.iter().any(|o| o == id)));
    changes.into_iter().partition(|(key, v)| !asks(key, v.as_ref(), now) && !kept_own(key) && !uses_own(key))
}

/// `theirs`, with every entry that's the same here as on the server dealt with.
pub fn settled(mut theirs: Entries, kept: &Entries, now: &Entries) -> Entries {
    // (An account just added here by hand, kept already: its settings are to come.)
    for (key, v) in kept {
        if now.get(key) == Some(v) {
            theirs.insert(key.clone(), v.clone());
        }
    }
    theirs.retain(|key, _| kept.contains_key(key) || (comes_and_goes(key) && now.contains_key(key)));
    theirs
}

/// `mine` with the accounts removed here since only noted as that (`GONE`): one added again before
/// this is saved is then a new one, whose kept settings come, and not one set back to the defaults.
pub fn removal_noted(mine: &Entries, now: &Entries) -> Entries {
    let mut out = mine.clone();
    for email in accounts(mine).filter(|e| !has_account(now, e)) {
        let of = format!("account/{email}/");
        out.retain(|k, _| !k.starts_with(&of));
        out.insert(format!("{of}{GONE}"), json!(true));
    }
    out
}

/// `theirs` without the accounts added here by hand since `mine`: what's kept of them hasn't been
/// dealt with, though it was when they weren't here.
pub fn without_new_here(mut theirs: Entries, mine: &Entries, now: &Entries) -> Entries {
    theirs.retain(|key, _| account_key(key).is_none_or(|(email, _)| has_account(mine, email) || !has_account(now, email)));
    theirs
}

/// The signatures here that aren't as the server's of the same id (`kept`), of those that are
/// `own` (by their key, as they are here), are others: this computer's own.
pub fn part_signatures(store: &Store, kept: &Entries, own: impl Fn(&str, &Value) -> bool) -> Result<()> {
    let ids = store.signature_ids()?;
    for s in store.signatures()?.signatures {
        let Some(key) = ids.get(&s.id).map(|id| format!("signature/{id}")) else { continue };
        let here = json!({ "name": s.name, "html": s.html });
        if kept.get(&key).is_some_and(|there| *there != here) && own(&key, &here) {
            store.set_signature_id(s.id, None)?;
        }
    }
    Ok(())
}

impl State {
    /// Before a turn: what's to be remembered of the settings here (`now`), whether or not the
    /// server can be reached.
    pub fn note(&mut self, now: &Entries) {
        self.mine = self.mine.as_ref().map(|mine| removal_noted(mine, now));
    }

    /// What's on the server is `saved`. Does it go back to a first save this computer doesn't know,
    /// it joins again: all that differs is asked about, and what that one never had isn't taken for
    /// removed. Either the folder was deleted and another computer made it anew, or both started
    /// at the same moment, each as the first.
    pub fn found(&mut self, saved: &Saved) {
        if saved.origins.iter().any(|o| !self.origins.contains(o)) {
            (self.mine, self.theirs) = (None, None);
        }
        self.origins = saved.origins.clone();
    }

    /// Which of the signatures here are the server's (`kept`), before the two are compared: one
    /// that's just the same there gets its id (of two known there already, the lower one stays).
    /// When this computer joins, so does one of the same name, for the user to say whether the
    /// one there is used in its place. Until then nothing is saved here: one that's changed or
    /// made meanwhile is this computer's own (`joining`).
    pub fn match_signatures(&mut self, store: &Store, kept: &Entries) -> Result<()> {
        let joins = self.mine.is_none();
        if joins && self.mode == Mode::Ignore {
            // (It isn't asked, and saves its changes from now on.)
            part_signatures(store, kept, |_, _| true)?;
        } else if let Some(then) = self.joining.as_ref().filter(|_| joins) {
            part_signatures(store, kept, |key, here| then.get(key) != Some(here))?;
        }
        let by_names = joins && self.mode != Mode::Ignore && self.joining.is_none();
        let mut ids = store.signature_ids()?;
        let mut there: Vec<(&str, &Value)> = kept.iter().filter_map(|(k, v)| Some((signature_key(k)?, v))).filter(|(id, _)| !ids.values().any(|x| x == id)).collect();
        for by_name in [false, true] {
            if there.is_empty() || (by_name && !by_names) {
                break;
            }
            for s in store.signatures()?.signatures {
                let Some(own) = ids.get(&s.id) else { continue };
                let known = kept.contains_key(&format!("signature/{own}"));
                let same = |(id, v): &(&str, &Value)| v["name"] == s.name && if by_name { !known } else { v["html"] == s.html && (!known || *id < own.as_str()) };
                if let Some(i) = there.iter().position(same) {
                    let (id, _) = there.remove(i);
                    store.set_signature_id(s.id, Some(id))?;
                    ids.insert(s.id, id.to_string());
                }
            }
        }
        if by_names {
            let here = store.signatures()?.signatures.into_iter().filter_map(|s| Some((format!("signature/{}", ids.get(&s.id)?), json!({ "name": s.name, "html": s.html }))));
            self.joining = Some(here.collect());
        } else if !joins {
            self.joining = None;
        }
        Ok(())
    }

    /// The settings here (`now`) were put there as the first, and `saved` is there now. Another
    /// computer's too, at the same moment: then this one joins like any other.
    pub fn first(&mut self, now: &Entries, saved: &Saved) {
        let alone = saved.entries == *now;
        (self.mine, self.theirs) = (alone.then(|| now.clone()), alone.then(|| now.clone()));
        self.origins = saved.origins.clone();
    }

    /// The server's entries `kept` with what was changed here (`now`) since the last time: what to
    /// put there. None: nothing was.
    pub fn to_save(&self, now: &Entries, kept: &Entries) -> Option<Entries> {
        let changes = local_changes(self.mine.as_ref()?, now, kept);
        let merged = changed(kept, &changes);
        (merged != *kept).then_some(merged)
    }

    /// The settings here (`now`) are saved: `next` was put there instead of `before`. What this
    /// computer changed in it, it has dealt with, unless what was there of it still waits here.
    pub fn saved(&mut self, now: &Entries, before: &Entries, next: &Entries) {
        if let (Some(theirs), Some(mine)) = (self.theirs.take(), &self.mine) {
            self.theirs = Some(without_new_here(theirs, mine, now));
        }
        self.mine = Some(now.clone());
        let Some(theirs) = &mut self.theirs else { return };
        for key in before.keys().chain(next.keys()).filter(|k| before.get(*k) != next.get(*k)) {
            if theirs.get(key) == before.get(key) {
                match next.get(key) {
                    Some(v) => theirs.insert(key.clone(), v.clone()),
                    None => theirs.remove(key),
                };
            }
        }
    }

    /// What the server has from other computers that this one hasn't dealt with, having saved its
    /// own (`saved`). The same settings already: it has.
    pub fn offered(&mut self, now: &Entries, kept: &Entries) -> Changes {
        if let (Some(theirs), Some(mine)) = (self.theirs.take(), &self.mine) {
            self.theirs = Some(settled(without_new_here(theirs, mine, now), kept, now));
        }
        let offered = remote_changes(self.theirs.as_ref(), kept, now);
        if self.theirs.is_none() && offered.is_empty() {
            self.theirs = Some(known(kept, now));
            self.mine = self.mine.take().or_else(|| Some(joined(now, kept)));
        } else if self.mine.is_some() || self.mode == Mode::Ignore {
            self.mine = Some(now.clone());
        }
        offered
    }

    /// `offered` as this computer is set: to take on by themselves, and to ask about.
    pub fn by_mode(&self, offered: Changes, now: &Entries) -> (Changes, Changes) {
        match (self.mode, &self.theirs) {
            (Mode::Ignore, _) => Default::default(),
            (Mode::Auto, Some(theirs)) => split(offered, theirs, now),
            // (Until it has taken a side once, all of them.)
            _ => (Changes::new(), offered),
        }
    }

    /// `changes` were taken on, or left; the settings here are `now` after it. (What's kept of
    /// them may be another than what was taken: `list_taken`.)
    pub fn dealt_with(&mut self, changes: &Changes, now: &Entries, kept: &Entries) {
        let theirs = self.theirs.get_or_insert_default();
        *theirs = changed(theirs, &changes.keys().map(|k| (k.clone(), kept.get(k).cloned())).collect());
        self.mine = Some(now.clone());
    }

    /// The user answered what was `offered` (all of it is dealt with then); the settings here are
    /// `now` after it.
    pub fn answered(&mut self, offered: &Changes, now: &Entries, kept: &Entries) {
        let joining = self.theirs.is_none();
        self.dealt_with(offered, now, kept);
        if joining {
            self.theirs = Some(known(kept, now));
            self.mine = Some(joined(now, kept));
        }
    }

    /// The window's options among `changes`, to be taken by it: not dealt with until it says so
    /// (`options_taken`), so what was before of them (`theirs`) is again. Were the app to end
    /// before that, they'd come again.
    pub fn options_handed(&mut self, changes: &Changes, before: Option<&Entries>, kept: &Entries) -> Handed {
        let handed = options(changes);
        if let Some(theirs) = &mut self.theirs {
            for key in handed.keys().map(|k| format!("ui/{k}")) {
                match before.and_then(|b| b.get(&key)) {
                    Some(v) => theirs.insert(key, v.clone()),
                    None => theirs.remove(&key),
                };
            }
        }
        handed.into_iter().map(|(k, v)| (k.clone(), (v, kept.get(&format!("ui/{k}")).cloned().unwrap_or_default()))).collect()
    }

    /// The window has taken the options `took`, of those `handed` to it.
    pub fn options_taken(&mut self, handed: &Handed, took: &[String]) {
        for k in took {
            let (Some((given, there)), Some(theirs), Some(mine)) = (handed.get(k), &mut self.theirs, &mut self.mine) else { continue };
            theirs.insert(format!("ui/{k}"), there.clone());
            // (As it was given: were it changed again since, that's a change to save.)
            mine.insert(format!("ui/{k}"), given.clone());
        }
    }
}

/// `kept` without what this version doesn't know (that's dealt with once an update knows it), nor
/// an account it can't add, which wasn't offered.
fn known(kept: &Entries, now: &Entries) -> Entries {
    let left: Vec<&str> = accounts(kept).filter(|e| !has_account(now, e) && !can_add(kept, now, e)).collect();
    let left = |key: &str| account_key(key).is_some_and(|(email, _)| left.contains(&email));
    kept.iter().filter(|(key, _)| knows(now, key) && !left(key)).map(|(k, v)| (k.clone(), v.clone())).collect()
}

/// What this computer counts as saved once it has taken a side for the first time: what the
/// server has too. A signature, a tag, a rule or an account only here is then new, and is saved.
pub fn joined(now: &Entries, kept: &Entries) -> Entries {
    now.iter()
        .filter(|(key, _)| match account_key(key) {
            Some((email, _)) => has_account(kept, email),
            None => !comes_and_goes(key) || kept.contains_key(*key),
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// `changes` to show: one line for each signature, tag, account and so on.
pub fn shown(changes: &Changes, now: &Entries) -> Vec<Change> {
    let mut out: Vec<Change> = Vec::new();
    let text = |v: &Option<Value>| v.as_ref().and_then(Value::as_str).unwrap_or_default().to_string();
    for (key, v) in changes {
        let mut detail = None;
        let (kind, name) = if let Some((email, field)) = account_key(key) {
            let servers = |v: &Option<Value>| v.clone().and_then(|v| serde_json::from_value(v).ok()).map(|s| settings_file::servers_shown(&s));
            let kind = if !has_account(now, email) {
                let of = |f: &str| changes.get(&format!("account/{email}/{f}")).unwrap_or(&None);
                detail = servers(of("servers")).or_else(|| Some(text(of("opensThrough"))).filter(|t| !t.is_empty()));
                Kind::NewAccount
            } else if field == "servers" {
                detail = servers(v);
                Kind::Servers
            } else if field == "sendAs" {
                let to: Vec<&str> = v.iter().filter_map(Value::as_array).flatten().filter_map(|s| s["email"].as_str()).collect();
                detail = Some(to.join(", ")).filter(|t| !t.is_empty());
                Kind::SendAs
            } else {
                Kind::Account
            };
            (kind, email.to_string())
        } else {
            let (what, name) = key.split_once('/').unwrap_or(("", key));
            match what {
                // Its name: one removed, as it's called here.
                "signature" | "tag" => {
                    let called = v.as_ref().or(now.get(key)).and_then(|t| t["name"].as_str()).unwrap_or(name);
                    (if what == "tag" { Kind::Tag } else { Kind::Signature }, called.to_string())
                }
                "picture" => (Kind::PictureRule, name.to_string()),
                "forgotten" => (Kind::ForgottenAddress, name.to_string()),
                "choice" => (Kind::Choice, name.to_string()),
                _ => (Kind::Option, name.to_string()),
            }
        };
        if out.iter().any(|c| c.kind == kind && c.name == name) {
            continue;
        }
        out.push(Change { kind, name, removed: v.is_none(), asks: asks(key, v.as_ref(), now), detail });
    }
    out
}

/// `changes` without the new accounts not in `accounts` (the ones the user left ticked), nor
/// what opens through them.
pub fn chosen(changes: &Changes, accounts: &[String], now: &Entries) -> Changes {
    let there = |email: &str| has_account(now, email) || accounts.iter().any(|a| a.eq_ignore_ascii_case(email));
    changes
        .iter()
        .filter(|(key, _)| match account_key(key) {
            Some((email, _)) => {
                let through = changes.get(&format!("account/{email}/opensThrough")).and_then(Option::as_ref).and_then(Value::as_str);
                there(email) && through.is_none_or(|t| there(&t.to_lowercase()))
            }
            None => true,
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// The settings file that takes `changes` on here, and what of it to take: what
/// `settings_file::take` needs. The window's options are its own to take (`options`).
pub fn to_take(now: &Entries, changes: &Changes) -> Result<(SettingsFile, Taking)> {
    let cant = "The settings kept for your computers can't be used";
    let file = to_file(&changed(now, changes)).context(cant)?;
    let mut accounts: Vec<String> = changes.keys().filter_map(|k| account_key(k)).map(|(email, _)| email.to_string()).collect();
    accounts.dedup();
    // (An account here whose servers aren't among them keeps its own, which the file doesn't have
    // for one at Gmail or Microsoft.)
    let servers: Vec<String> = accounts.iter().filter(|a| changes.contains_key(&format!("account/{a}/servers"))).cloned().collect();
    for a in file.accounts.iter().filter(|a| servers.contains(&a.email) || (accounts.contains(&a.email) && !has_account(now, &a.email))) {
        settings_file::check(&file, a).context(cant)?;
    }
    let rest = changes.keys().any(|k| account_key(k).is_none() && !k.starts_with("ui/"));
    Ok((file, Taking { accounts, servers, rest, signature_ids: true }))
}

/// Options given to the window, by key: each as it was given, and as it's kept.
pub type Handed = BTreeMap<String, (Value, Value)>;

/// The window's options among `changes`, by key (null: not set).
pub fn options(changes: &Changes) -> Map<String, Value> {
    changes.iter().filter_map(|(k, v)| Some((k.strip_prefix("ui/")?.to_string(), v.clone().unwrap_or_default()))).collect()
}

// ---- the message -----------------------------------------------------------------------------

impl Saved {
    /// `entries`, to be put there instead of `before` (none there: None).
    pub fn new(entries: Entries, before: Option<&Saved>, now_ms: i64) -> Saved {
        let was = before.map(|s| &s.entries);
        let changed = |key: &&String| was.is_none_or(|was| was.get(*key) != entries.get(*key));
        let mut keys: Vec<String> = entries.keys().chain(was.into_iter().flat_map(|w| w.keys())).filter(changed).cloned().collect();
        keys.sort_unstable();
        keys.dedup();
        let save = crate::compose::random_id();
        let lists = keys.iter().filter(|k| is_list(k)).filter_map(|k| Some((k.clone(), was?.get(k)?.clone()))).collect();
        let mut steps = before.map(|s| s.steps.clone()).unwrap_or_default();
        steps.push(Step { save: save.clone(), changed: keys });
        steps.drain(..steps.len().saturating_sub(STEPS));
        Saved {
            format: FORMAT.into(),
            version: VERSION,
            app: env!("CARGO_PKG_VERSION").into(),
            made: now_ms,
            by: computer_name(),
            origins: before.map(|s| s.origins.clone()).unwrap_or_else(|| vec![save.clone()]),
            save,
            steps,
            was: lists,
            entries,
        }
    }

    /// Whether it's `save`, or was saved from it.
    pub fn comes_from(&self, save: &str) -> bool {
        self.steps.iter().any(|s| s.save == save)
    }

    /// The message that keeps it, from and to the account's address: what it is, for whoever
    /// comes across it in another mail app, and the settings attached.
    pub fn message(&self, address: &str) -> Result<Vec<u8>> {
        use mail_builder::MessageBuilder;
        let domain = address.rsplit_once('@').map_or("localhost", |(_, d)| d);
        Ok(MessageBuilder::new()
            .message_id(format!("{MESSAGE_ID}{}@{domain}", self.save))
            .date(self.made / 1000)
            .from(address)
            .to(address)
            .subject("Email app settings")
            .text_body(
                "The Email app keeps your settings here, so your computers have the same ones.\n\
                 It replaces this message whenever you change a setting. It has no passwords.\n\n\
                 To stop: in Email, Settings > General > Another computer. This folder can then be deleted.\n",
            )
            .attachment("application/json", FILE_NAME, serde_json::to_vec_pretty(self)?)
            .write_to_vec()?)
    }

    /// The settings a message of the folder has. None: it's not one of these. Nor is one that came
    /// by mail (some servers file what's sent to "john+folder@" in that folder): the app puts
    /// its own there itself, and only who can open the mailbox can.
    pub fn read(raw: &[u8]) -> Result<Option<Saved>> {
        use mail_parser::MimeHeaders;
        let Some(msg) = mail_parser::MessageParser::default().parse(raw) else { return Ok(None) };
        let delivered = msg.headers_raw().any(|(name, v)| {
            ["Return-Path", "Delivered-To"].iter().any(|n| name.eq_ignore_ascii_case(n))
                || (name.eq_ignore_ascii_case("Received") && (v.to_ascii_uppercase().contains("SMTP") || v.to_ascii_uppercase().contains("LMTP")))
        });
        if delivered {
            return Ok(None);
        }
        let Some(part) = msg.attachments().find(|a| a.attachment_name() == Some(FILE_NAME)) else { return Ok(None) };
        let v: Value = serde_json::from_slice(part.contents()).map_err(|e| anyhow!("The settings kept for your computers can't be read: {e}"))?;
        if v["format"] != FORMAT {
            return Ok(None);
        }
        if v["version"].as_u64().is_none_or(|n| n > VERSION as u64) {
            bail!("The settings kept for your computers were saved by a newer version of Email ({}). Update this one.", v["app"].as_str().unwrap_or("?"));
        }
        Ok(Some(serde_json::from_value(v).map_err(|e| anyhow!("The settings kept for your computers can't be read: {e}"))?))
    }
}

/// This computer's name, to say where a change came from. None where it has none of its own.
pub(crate) fn computer_name() -> Option<String> {
    #[cfg(unix)]
    let name = {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is ours and its length is given.
        let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        ok.then(|| String::from_utf8_lossy(&buf[..end]).into_owned())
    };
    #[cfg(not(unix))]
    let name = std::env::var("COMPUTERNAME").ok();
    named(&name?)
}

fn named(host: &str) -> Option<String> {
    let name = host.split('.').next().unwrap_or_default().trim();
    (!name.is_empty() && !name.eq_ignore_ascii_case("localhost")).then(|| name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AuthKind, Provider};
    use crate::settings_file::take;

    fn store() -> (Store, std::path::PathBuf) {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("mail-core-settings-sync-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        (Store::open(&dir).unwrap(), dir)
    }

    /// One of John's computers: its store, its window's options, and what it remembers.
    struct Computer {
        store: Store,
        dir: std::path::PathBuf,
        ui: Map<String, Value>,
        state: State,
    }

    impl Drop for Computer {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    impl Computer {
        fn new(mode: Mode) -> Computer {
            let (store, dir) = store();
            let g = store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
            store.set_account_auth(g.id, AuthKind::Google).unwrap();
            let ui = json!({ "ui.theme": null, "ui.threaded": null, "ui.favoriteFolders": null }).as_object().unwrap().clone();
            Computer { store, dir, ui, state: State { account: Some("john.doe@example.com".into()), mode, ..Default::default() } }
        }

        fn now(&self) -> Entries {
            entries(&self.store, &self.ui).unwrap()
        }

        /// As it was when new, but for its store being the same one.
        fn again(&mut self) {
            for s in self.store.signatures().unwrap().signatures {
                self.store.delete_signature(s.id).unwrap();
            }
            self.store.set_account_nickname(self.account("john.doe@example.com").id, None).unwrap();
            self.ui.values_mut().for_each(|v| *v = Value::Null);
            self.state = State { account: self.state.account.clone(), mode: self.state.mode, ..Default::default() };
        }

        /// The signatures here, each as its name and text.
        fn signatures(&self) -> Vec<String> {
            self.store.signatures().unwrap().signatures.into_iter().map(|s| format!("{}: {}", s.name, s.html)).collect()
        }

        fn sign(&self, name: &str, html: &str) -> i64 {
            self.store.save_signature(None, name, html).unwrap()
        }

        fn account(&self, email: &str) -> crate::model::Account {
            self.store.accounts().unwrap().into_iter().find(|a| a.email == email).unwrap()
        }

        fn take(&mut self, changes: &Changes) {
            let (file, taking) = to_take(&self.now(), changes).unwrap();
            take(&self.store, &file, &taking).unwrap();
            self.ui.extend(options(changes));
        }

        /// A turn as `Core::settings_sync` does it: what's offered after it.
        fn turn(&mut self, server: &mut Option<Entries>) -> Changes {
            self.state.note(&self.now());
            let Some(kept) = server else {
                let now = self.now();
                *server = Some(now.clone());
                self.state.first(&now, &Saved::new(now.clone(), None, 0));
                return Changes::new();
            };
            self.state.match_signatures(&self.store, kept).unwrap();
            let now = self.now();
            if let Some(next) = self.state.to_save(&now, kept) {
                self.state.saved(&now, kept, &next);
                *kept = next;
            }
            let offered = self.state.offered(&now, kept);
            let (by_itself, asked) = self.state.by_mode(offered, &now);
            if !by_itself.is_empty() {
                self.take(&by_itself);
                let after = self.now();
                self.state.dealt_with(&by_itself, &after, kept);
            }
            asked
        }

        fn answer(&mut self, server: &Entries, take: bool, accounts: &[&str]) {
            let now = self.now();
            let offered = self.state.offered(&now, server);
            let accounts: Vec<String> = accounts.iter().map(|a| a.to_string()).collect();
            let chosen = if take { chosen(&offered, &accounts, &now) } else { Changes::new() };
            if take {
                self.take(&chosen);
            } else if self.state.theirs.is_none() {
                part_signatures(&self.store, server, |_, _| true).unwrap();
            }
            let after = self.now();
            self.state.answered(&offered, &after, server);
        }
    }

    /// What's asked about: each change's name.
    fn named_in(c: &Changes, now: &Entries) -> Vec<String> {
        shown(c, now).into_iter().map(|c| c.name).collect()
    }

    fn keys(c: &Changes) -> Vec<&str> {
        c.keys().map(String::as_str).collect()
    }

    /// Two computers in step: the first saved, the second said yes to it.
    fn two(mode: Mode) -> (Computer, Computer, Option<Entries>) {
        let (mut a, mut b, mut server) = (Computer::new(mode), Computer::new(mode), None);
        a.turn(&mut server);
        assert!(b.turn(&mut server).is_empty(), "the same settings: nothing to ask");
        (a, b, server)
    }

    #[test]
    fn entries_are_the_settings_whole() {
        let a = Computer::new(Mode::Ask);
        a.store.save_signature(None, "Work", "<p>John Doe</p>").unwrap();
        a.store.set_tag(None, "Waiting on", "#ff9500").unwrap();
        a.store.set_remote_sender("news@example.com", true).unwrap();
        let o = a.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        a.store.set_smtp_server(o.id, Some(("mail.example.org", 587))).unwrap();
        a.store.set_account_nickname(o.id, Some("Club")).unwrap();
        let now = a.now();
        assert_eq!(now["account/jd@example.org/nickname"], json!("Club"));
        assert_eq!(now["account/john.doe@example.com/nickname"], Value::Null, "a field not set is there, as null");
        assert_eq!(now["ui/ui.theme"], Value::Null);
        assert_eq!(from_file(&to_file(&now).unwrap()).unwrap(), now.into_iter().filter(|(k, v)| !(k.starts_with("ui/") && v.is_null())).collect());
    }

    #[test]
    fn a_change_goes_to_the_other_and_neither_undoes_the_others() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        // Both change something before either has seen the other's.
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.store.save_signature(None, "Work", "<p>John Doe</p>").unwrap();
        b.store.set_account_nickname(b.account("john.doe@example.com").id, Some("Home")).unwrap();
        b.store.set_remote_sender("news@example.com", true).unwrap();
        assert!(a.turn(&mut server).is_empty());
        assert!(b.turn(&mut server).is_empty());
        assert!(a.turn(&mut server).is_empty());
        for c in [&a, &b] {
            let now = c.now();
            assert_eq!(now["ui/ui.theme"], json!("dark"));
            assert_eq!(c.signatures(), ["Work: <p>John Doe</p>"]);
            assert_eq!(now["account/john.doe@example.com/nickname"], json!("Home"));
            assert!(now.contains_key("picture/news@example.com"));
            assert_eq!(&now, server.as_ref().unwrap());
        }
        // Removed on one: removed on the other, not brought back by it.
        a.store.set_remote_sender("news@example.com", false).unwrap();
        a.ui.insert("ui.theme".into(), Value::Null);
        a.turn(&mut server);
        b.turn(&mut server);
        assert!(!b.now().contains_key("picture/news@example.com"));
        assert_eq!(b.now()["ui/ui.theme"], Value::Null);
        a.turn(&mut server);
        assert_eq!(a.now(), b.now());
    }

    #[test]
    fn a_value_changed_back_elsewhere_comes_back() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        for theme in [json!("dark"), json!("light"), Value::Null, json!("dark")] {
            a.ui.insert("ui.theme".into(), theme.clone());
            a.turn(&mut server);
            b.turn(&mut server);
            assert_eq!(b.ui["ui.theme"], theme);
            b.ui.insert("ui.theme".into(), json!("paper"));
            b.turn(&mut server);
            a.turn(&mut server);
            assert_eq!(a.ui["ui.theme"], json!("paper"));
        }
    }

    #[test]
    fn asked_about_until_answered_and_left_once_said_so() {
        let (mut a, mut b, mut server) = two(Mode::Ask);
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.turn(&mut server);
        assert_eq!(keys(&b.turn(&mut server)), ["ui/ui.theme"]);
        assert_eq!(b.ui["ui.theme"], Value::Null, "not taken on without an answer");
        // What's changed here meanwhile is saved, and doesn't undo what's waiting.
        b.ui.insert("ui.threaded".into(), json!(false));
        assert_eq!(keys(&b.turn(&mut server)), ["ui/ui.theme"]);
        assert_eq!(server.as_ref().unwrap()["ui/ui.theme"], json!("dark"));
        assert_eq!(server.as_ref().unwrap()["ui/ui.threaded"], json!(false));
        // Kept as it is here: not asked again, and not saved over the other's.
        b.answer(server.as_ref().unwrap(), false, &[]);
        assert!(b.turn(&mut server).is_empty());
        assert_eq!((&b.ui["ui.theme"], &server.as_ref().unwrap()["ui/ui.theme"]), (&Value::Null, &json!("dark")));
        // Changed there again: asked again, and taken.
        a.answer(server.as_ref().unwrap(), true, &[]);
        a.ui.insert("ui.theme".into(), json!("light"));
        a.turn(&mut server);
        assert_eq!(keys(&b.turn(&mut server)), ["ui/ui.theme"]);
        b.answer(server.as_ref().unwrap(), true, &[]);
        assert_eq!(b.ui["ui.theme"], json!("light"));
        assert!(b.turn(&mut server).is_empty());
    }

    #[test]
    fn ignoring_leaves_the_others_changes_and_saves_ones_own() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        b.state.mode = Mode::Ignore;
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.turn(&mut server);
        b.ui.insert("ui.threaded".into(), json!(false));
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.ui["ui.theme"], Value::Null);
        assert_eq!(server.as_ref().unwrap()["ui/ui.threaded"], json!(false), "its own is saved");
        assert_eq!(server.as_ref().unwrap()["ui/ui.theme"], json!("dark"), "the other's is left there");
        // Set to ask later: what it left is offered then.
        b.state.mode = Mode::Ask;
        assert_eq!(keys(&b.turn(&mut server)), ["ui/ui.theme"]);
    }

    #[test]
    fn a_computer_joining_asks_first_however_it_is_set() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        a.ui.insert("ui.threaded".into(), json!(false));
        a.store.set_tag(None, "Waiting on", "#ff9500").unwrap();
        a.turn(&mut server);
        b.ui.insert("ui.theme".into(), json!("dark"));
        b.store.save_signature(None, "Mine", "<p>JD</p>").unwrap();
        let before = server.clone();
        let offered = b.turn(&mut server);
        assert!(offered.contains_key("ui/ui.theme") && offered.contains_key("ui/ui.threaded"), "{offered:?}");
        assert_eq!(server, before, "nothing saved over the others' before the answer");
        // Taken: the same as the other, but what was only here (a signature) isn't lost: it's saved.
        b.answer(server.as_ref().unwrap(), true, &[]);
        assert_eq!((&b.ui["ui.theme"], &b.ui["ui.threaded"]), (&Value::Null, &json!(false)));
        assert!(b.turn(&mut server).is_empty());
        assert!(server.as_ref().unwrap().iter().any(|(k, v)| signature_key(k).is_some() && v["name"] == "Mine"));
        a.turn(&mut server);
        assert_eq!(a.now(), b.now());
    }

    #[test]
    fn a_computer_that_keeps_its_own_when_joining_saves_only_what_changes_from_then() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        a.ui.insert("ui.threaded".into(), json!(false));
        a.turn(&mut server);
        b.ui.insert("ui.theme".into(), json!("dark"));
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), false, &[]);
        let before = server.clone();
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(server, before);
        b.ui.insert("ui.theme".into(), json!("light"));
        b.turn(&mut server);
        a.turn(&mut server);
        assert_eq!((&a.ui["ui.theme"], &a.ui["ui.threaded"]), (&json!("light"), &json!(false)));
    }

    #[test]
    fn accounts_servers_and_send_as_addresses_always_ask() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        let o = a.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        a.turn(&mut server);
        let asked = b.turn(&mut server);
        let lines = shown(&asked, &b.now());
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!((lines[0].kind, lines[0].name.as_str(), lines[0].asks), (Kind::NewAccount, "jd@example.org", true));
        assert_eq!(lines[0].detail.as_deref(), Some("mail.example.org:993"));
        assert_eq!(b.store.accounts().unwrap().len(), 1, "not added by itself");
        b.answer(server.as_ref().unwrap(), true, &["jd@example.org"]);
        assert_eq!(b.account("jd@example.org").imap_host, "mail.example.org");
        assert!(b.turn(&mut server).is_empty());

        a.store.set_imap_server(o.id, "imap.elsewhere.example", 993).unwrap();
        a.store.set_account_nickname(o.id, Some("Club")).unwrap();
        a.store
            .save_identity(&crate::identities::Identity {
                id: 0,
                account_id: o.id,
                email: "chair@example.org".into(),
                name: "The chair".into(),
                new_signature_id: None,
                reply_signature_id: None,
                is_default: false,
            })
            .unwrap();
        a.turn(&mut server);
        let asked = b.turn(&mut server);
        assert_eq!(keys(&asked), ["account/jd@example.org/sendAs", "account/jd@example.org/servers"]);
        assert_eq!(b.account("jd@example.org").nickname.as_deref(), Some("Club"), "its name comes by itself");
        assert_eq!(b.account("jd@example.org").imap_host, "mail.example.org", "its server doesn't");
        b.answer(server.as_ref().unwrap(), true, &[]);
        assert_eq!(b.account("jd@example.org").imap_host, "imap.elsewhere.example");
        assert_eq!(b.store.identities().unwrap()[0].email, "chair@example.org");
        assert!(b.turn(&mut server).is_empty());
    }

    #[test]
    fn an_account_removed_or_left_out_stays_so_on_each_computer() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        a.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        a.turn(&mut server);
        // Left out there: not asked again, though it changes.
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), true, &[]);
        a.store.set_account_nickname(a.account("jd@example.org").id, Some("Club")).unwrap();
        a.turn(&mut server);
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.store.accounts().unwrap().len(), 1);
        // Added there by hand later: what's kept of it comes.
        b.store.insert_account("jd@example.org", "John", Provider::Imap, "mail.example.org", 993).unwrap();
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.account("jd@example.org").nickname.as_deref(), Some("Club"));
        assert_eq!(b.account("jd@example.org").display_name, "J. Doe");
        // Removed on one: still on the other, whose changes don't bring it back there.
        a.store.delete_account(a.account("jd@example.org").id).unwrap();
        a.turn(&mut server);
        // (A computer without it isn't offered it, until one that has it says so.)
        let mut c = Computer::new(Mode::Ask);
        assert!(!c.turn(&mut server.clone()).keys().any(|k| k.contains("jd@example.org")));
        assert!(b.turn(&mut server).is_empty());
        assert!(c.turn(&mut server.clone()).keys().any(|k| k.contains("jd@example.org")));
        b.store.set_account_nickname(b.account("jd@example.org").id, Some("Old club")).unwrap();
        b.turn(&mut server);
        assert!(a.turn(&mut server).is_empty());
        assert_eq!((a.store.accounts().unwrap().len(), b.store.accounts().unwrap().len()), (1, 2));
        // Added there again: its settings come back, and the other's aren't lost to its defaults.
        a.store.insert_account("jd@example.org", "John", Provider::Imap, "mail.example.org", 993).unwrap();
        for _ in 0..2 {
            assert!(a.turn(&mut server).is_empty());
            assert!(b.turn(&mut server).is_empty());
        }
        for c in [&a, &b] {
            assert_eq!(c.account("jd@example.org").nickname.as_deref(), Some("Old club"));
        }
    }

    /// Nor when the other computer sees both, the removal and the adding, only after.
    #[test]
    fn an_account_added_again_while_the_other_computer_was_off_keeps_its_settings() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        b.store.set_account_nickname(b.account("john.doe@example.com").id, Some("Home")).unwrap();
        b.turn(&mut server);
        a.turn(&mut server);
        a.store.delete_account(a.account("john.doe@example.com").id).unwrap();
        a.turn(&mut server);
        a.store.insert_account("john.doe@example.com", "John", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        a.turn(&mut server);
        assert_eq!(a.account("john.doe@example.com").nickname.as_deref(), Some("Home"));
        b.turn(&mut server);
        assert_eq!(b.account("john.doe@example.com").nickname.as_deref(), Some("Home"));
        assert_eq!(b.account("john.doe@example.com").display_name, "John Doe");
    }

    /// Nor when no turn got through in between.
    #[test]
    fn an_account_added_again_with_the_server_away_keeps_its_settings() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        b.store.set_account_nickname(b.account("john.doe@example.com").id, Some("Home")).unwrap();
        b.turn(&mut server);
        a.turn(&mut server);
        a.store.delete_account(a.account("john.doe@example.com").id).unwrap();
        let now = a.now();
        a.state.note(&now);
        a.store.insert_account("john.doe@example.com", "John", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let now = a.now();
        a.state.note(&now);
        a.turn(&mut server);
        b.turn(&mut server);
        for c in [&a, &b] {
            assert_eq!(c.account("john.doe@example.com").nickname.as_deref(), Some("Home"));
        }
    }

    /// The folder deleted (on the provider's website), and a computer that lacks some of the
    /// settings the first to save again: the others join it anew, and lose nothing.
    #[test]
    fn a_folder_deleted_and_made_again_removes_nothing() {
        let mut b = Computer::new(Mode::Auto);
        b.store.save_signature(None, "Work", "<p>John</p>").unwrap();
        let first = Saved::new(b.now(), None, 1);
        b.state.first(&first.entries, &first);
        let next = Saved::new(first.entries.clone(), Some(&first), 2);
        b.state.found(&next);
        assert!(b.state.mine.is_some(), "what comes from it is the same");
        let mut fewer = first.entries.clone();
        fewer.retain(|k, _| signature_key(k).is_none());
        let other = Saved::new(fewer, None, 3);
        b.state.found(&other);
        let mut server = Some(other.entries.clone());
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.signatures(), ["Work: <p>John</p>"]);
        b.turn(&mut server);
        assert_eq!(server.unwrap(), first.entries, "and it's saved again");
    }

    /// Both the first at the same moment: each asks about the other's, though set to take them.
    #[test]
    fn two_starting_at_the_same_moment_are_both_asked() {
        let (mut a, mut b) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto));
        a.store.save_signature(None, "Work", "<p>From A</p>").unwrap();
        b.store.save_signature(None, "Work", "<p>From B</p>").unwrap();
        b.store.set_tag(None, "Waiting on", "#ff9500").unwrap();
        let (first, second) = (Saved::new(b.now(), None, 1), Saved::new(a.now(), None, 1));
        let both = one_of(vec![first.clone(), second]).unwrap();
        // B's save got there alone; A's was there with it.
        let now = b.now();
        b.state.first(&now, &first);
        assert!(b.state.mine.is_some());
        let now = a.now();
        a.state.first(&now, &both);
        b.state.found(&both);
        let mut server = Some(both.entries.clone());
        let (at_a, at_b) = (a.turn(&mut server), b.turn(&mut server));
        assert_eq!((named_in(&at_a, &a.now()), named_in(&at_b, &b.now())), (vec!["Work".to_string(), "Waiting on".to_string()], vec!["Work".to_string()]));
        assert_eq!((a.signatures(), b.signatures()), (vec!["Work: <p>From A</p>".to_string()], vec!["Work: <p>From B</p>".to_string()]), "not replaced unasked");
        assert_eq!(server.as_ref(), Some(&both.entries), "nor what's kept");
        // Known from then on, whichever's there.
        b.answer(&both.entries, false, &[]);
        b.state.found(&both);
        assert!(b.turn(&mut server).is_empty());
    }

    /// At Gmail on one computer and on a plain mail server on the other: each keeps its own way,
    /// and the rest of the settings go between them.
    #[test]
    fn an_account_thats_another_kind_on_another_computer_keeps_its_own_way() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Ask), Computer::new(Mode::Ask), None);
        let g = a.store.insert_account("jd@example.org", "J. Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        a.store.set_account_auth(g.id, AuthKind::Google).unwrap();
        a.store.set_account_nickname(g.id, Some("Club")).unwrap();
        a.ui.insert("ui.theme".into(), json!("dark"));
        let o = b.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        let before = a.now();
        for (x, y) in [(&mut a, &mut b)] {
            x.turn(&mut server);
            assert_eq!(keys(&y.turn(&mut server)), ["account/jd@example.org/nickname", "ui/ui.theme"]);
            y.answer(server.as_ref().unwrap(), true, &[]);
        }
        let jd = b.account("jd@example.org");
        assert_eq!((jd.nickname.as_deref(), jd.imap_host.as_str(), jd.provider, &b.ui["ui.theme"]), (Some("Club"), "mail.example.org", Provider::Imap, &json!("dark")));
        // Its server changed there: nothing for one at Gmail.
        b.store.set_imap_server(o.id, "imap.example.org", 993).unwrap();
        assert!(b.turn(&mut server).is_empty() && a.turn(&mut server).is_empty());
        assert_eq!(server.as_ref(), Some(&before));

        // The other way around.
        let (mut a, mut b, mut server) = (Computer::new(Mode::Ask), Computer::new(Mode::Ask), None);
        b.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        a.store.insert_account("jd@example.org", "John", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        b.turn(&mut server);
        assert_eq!(keys(&a.turn(&mut server)), ["account/jd@example.org/senderName"]);
        a.answer(server.as_ref().unwrap(), true, &[]);
        assert_eq!((a.account("jd@example.org").provider, a.account("jd@example.org").display_name.as_str()), (Provider::Gmail, "J. Doe"));
    }

    /// Removed and added again, at Gmail now or on another server: a new computer gets it as it is
    /// now, and one that had it isn't set back.
    #[test]
    fn an_account_that_moved_is_offered_where_it_is_now() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        let add = |c: &Computer, provider, host: &str| c.store.insert_account("jd@example.org", "J. Doe", provider, host, 993).unwrap().id;
        add(&a, Provider::Imap, "mail.example.org");
        a.store.set_account_nickname(a.account("jd@example.org").id, Some("Club")).unwrap();
        a.turn(&mut server);
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), true, &["jd@example.org"]);
        a.store.delete_account(a.account("jd@example.org").id).unwrap();
        a.turn(&mut server);
        let g = add(&a, Provider::Gmail, "imap.gmail.com");
        a.store.set_account_auth(g, AuthKind::Google).unwrap();
        assert!(a.turn(&mut server).is_empty(), "not asked to go back to the old server");
        assert_eq!(a.account("jd@example.org").nickname.as_deref(), Some("Club"));
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.account("jd@example.org").imap_host, "mail.example.org", "its own way there still");
        let mut c = Computer::new(Mode::Ask);
        let lines = shown(&c.turn(&mut server), &c.now());
        assert_eq!((lines[0].kind, lines[0].name.as_str(), lines[0].detail.as_deref()), (Kind::NewAccount, "jd@example.org", None));
        c.answer(server.as_ref().unwrap(), true, &["jd@example.org"]);
        let jd = c.account("jd@example.org");
        assert_eq!((jd.provider, jd.auth, jd.nickname.as_deref()), (Provider::Gmail, AuthKind::Google, Some("Club")));
        // And on another server: the others are asked about it.
        a.store.delete_account(a.account("jd@example.org").id).unwrap();
        a.turn(&mut server);
        add(&a, Provider::Imap, "imap.elsewhere.example");
        a.turn(&mut server);
        assert_eq!(keys(&b.turn(&mut server)), ["account/jd@example.org/servers"]);
        assert!(c.turn(&mut server).is_empty(), "at Gmail there");
    }

    /// One this version doesn't know how to add, or whose Microsoft account signs in otherwise
    /// here, waits for when it can: the rest is taken.
    #[test]
    fn an_account_that_cant_be_added_doesnt_stop_the_rest() {
        let mut b = Computer::new(Mode::Ask);
        b.store.insert_account("john@example.net", "John Doe", Provider::Imap, "mail.example.net", 993).unwrap();
        let mut kept = b.now();
        for (email, sign_in, opens) in [("jd@example.org", "passkey", Value::Null), ("team@example.net", "microsoft", json!("john@example.net")), ("ok@example.org", "google", Value::Null)] {
            for f in ACCOUNT_FIELDS {
                kept.insert(format!("account/{email}/{f}"), Value::Null);
            }
            kept.insert(format!("account/{email}/provider"), json!(if opens.is_null() { "gmail" } else { "outlook" }));
            kept.insert(format!("account/{email}/signIn"), json!(sign_in));
            kept.insert(format!("account/{email}/senderName"), json!("John"));
            kept.insert(format!("account/{email}/offline"), json!(false));
            kept.insert(format!("account/{email}/sendAs"), json!([]));
            kept.insert(format!("account/{email}/opensThrough"), opens);
        }
        kept.insert("ui/ui.theme".into(), json!("dark"));
        let mut server = Some(kept);
        let lines: Vec<String> = shown(&b.turn(&mut server), &b.now()).into_iter().map(|l| l.name).collect();
        assert_eq!(lines, ["ok@example.org", "ui.theme"]);
        b.answer(server.as_ref().unwrap(), true, &["jd@example.org", "team@example.net", "ok@example.org"]);
        assert_eq!((b.store.accounts().unwrap().len(), &b.ui["ui.theme"]), (3, &json!("dark")));
        assert!(b.turn(&mut server).is_empty());
        // Known by an update, as its own say.
        server.as_mut().unwrap().insert("account/jd@example.org/signIn".into(), json!("google"));
        assert_eq!(shown(&b.turn(&mut server), &b.now())[0].name, "jd@example.org");
    }

    /// A signature given another name, and another text, is still the one chosen for an account
    /// only another computer has, and for one chosen before that computer took the new name.
    #[test]
    fn a_signature_renamed_stays_the_one_chosen_everywhere() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        let work = a.sign("Work", "<p>John</p>");
        a.turn(&mut server);
        b.turn(&mut server);
        let theirs = Some(b.store.signatures().unwrap().signatures[0].id);
        let only = b.store.insert_account("only@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap().id;
        b.store.set_signature_defaults(only, theirs, theirs).unwrap();
        b.store
            .save_identity(&crate::identities::Identity { id: 0, account_id: only, email: "chair@example.org".into(), name: "".into(), new_signature_id: theirs, reply_signature_id: None, is_default: false })
            .unwrap();
        b.turn(&mut server);
        a.turn(&mut server);
        a.answer(server.as_ref().unwrap(), true, &[]);
        assert_eq!(a.store.accounts().unwrap().len(), 1, "left out there");
        a.store.save_signature(Some(work), "Office", "<p>John Doe</p>").unwrap();
        a.turn(&mut server);
        let john = b.account("john.doe@example.com").id;
        b.store.set_signature_defaults(john, theirs, None).unwrap();
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.signatures(), ["Office: <p>John Doe</p>"]);
        let of = |c: &Computer, id: i64| c.store.signatures().unwrap().defaults.into_iter().find(|d| d.account_id == id).map(|d| (d.new_id, d.reply_id));
        assert_eq!((of(&b, only), b.store.identities().unwrap()[0].new_signature_id, of(&b, john)), (Some((theirs, theirs)), theirs, Some((theirs, None))));
        assert!(a.turn(&mut server).is_empty() && b.turn(&mut server).is_empty());
        assert_eq!(of(&a, a.account("john.doe@example.com").id), Some((Some(work), None)));
        assert_eq!(&b.now(), server.as_ref().unwrap());
    }

    /// Two of one name, as the app proposes one ("Signature"), are two: whatever each computer is
    /// set to, and whichever is made first, neither goes in the other's place, nor with it.
    #[test]
    fn signatures_of_one_name_are_each_their_own() {
        for (mode, answered) in [(Mode::Auto, true), (Mode::Ask, true), (Mode::Ask, false), (Mode::Ignore, false)] {
            let (mut a, mut b, mut server) = two(Mode::Auto);
            b.state.mode = mode;
            let first = a.sign("Signature", "<p>John Doe</p>");
            a.turn(&mut server);
            b.turn(&mut server);
            if answered && mode == Mode::Ask {
                b.answer(server.as_ref().unwrap(), true, &[]);
            }
            let own = b.sign("Signature", "");
            b.turn(&mut server);
            a.turn(&mut server);
            b.store.save_signature(Some(own), "Private", "<p>J</p>").unwrap();
            b.turn(&mut server);
            assert!(a.turn(&mut server).is_empty());
            assert_eq!(a.signatures(), ["Signature: <p>John Doe</p>", "Private: <p>J</p>"], "{mode:?}");
            assert_eq!(b.signatures().last().unwrap(), "Private: <p>J</p>", "{mode:?}");
            // One removed goes, the other stays.
            a.store.delete_signature(first).unwrap();
            a.turn(&mut server);
            b.turn(&mut server);
            if answered && mode == Mode::Ask {
                b.answer(server.as_ref().unwrap(), true, &[]);
            }
            assert_eq!((a.signatures(), b.signatures()), (vec!["Private: <p>J</p>".to_string()], vec!["Private: <p>J</p>".to_string()]), "{mode:?}");
        }
    }

    /// Joining with a signature of a name that's there with another text: one used in the other's
    /// place if the user says so, and two if not, however each is changed later.
    #[test]
    fn a_signature_kept_when_joining_is_this_computers_own() {
        for take in [true, false] {
            for later in ["edited", "renamed", "removed"] {
                let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
                let work = a.sign("Work", "<p>From A</p>");
                let of_b = b.sign("Work", "<p>From B</p>");
                b.store.set_signature_defaults(b.account("john.doe@example.com").id, Some(of_b), None).unwrap();
                a.turn(&mut server);
                let offered = b.turn(&mut server);
                assert!(named_in(&offered, &b.now()).contains(&"Work".to_string()));
                b.answer(server.as_ref().unwrap(), take, &[]);
                if take {
                    assert_eq!(b.signatures(), ["Work: <p>From A</p>"]);
                    continue;
                }
                for c in [&mut b, &mut a] {
                    assert!(c.turn(&mut server).is_empty());
                }
                assert_eq!((b.signatures(), a.signatures()), (vec!["Work: <p>From B</p>".to_string()], vec!["Work: <p>From A</p>".to_string(), "Work: <p>From B</p>".to_string()]));
                match later {
                    "edited" => _ = a.store.save_signature(Some(work), "Work", "<p>New</p>").unwrap(),
                    "renamed" => _ = a.store.save_signature(Some(work), "Office", "<p>From A</p>").unwrap(),
                    _ => a.store.delete_signature(work).unwrap(),
                }
                a.turn(&mut server);
                b.turn(&mut server);
                assert_eq!(b.signatures()[0], "Work: <p>From B</p>", "{later}");
                let d = b.store.signatures().unwrap().defaults;
                assert_eq!(d[0].new_id, Some(of_b), "{later}: still the one it uses");
                b.store.save_signature(Some(of_b), "Work", "<p>B again</p>").unwrap();
                b.turn(&mut server);
                a.turn(&mut server);
                assert!(!a.signatures().contains(&"Work: <p>From B</p>".to_string()) && a.signatures().contains(&"Work: <p>B again</p>".to_string()), "{later}");
            }
        }
    }

    /// Written while the question of joining is open, a signature is this computer's own, whatever
    /// the answer: a new one of a name that's there, one given another name, another text, or both.
    #[test]
    fn a_signature_written_before_the_answer_isnt_replaced_by_it() {
        for case in ["new", "renamed", "edited"] {
            let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Ask), None);
            a.sign("Signature", "<p>From A</p>");
            let old = (case != "new").then(|| b.sign("Signature", "<p>From B</p>"));
            a.turn(&mut server);
            let first = b.turn(&mut server);
            assert_eq!(named_in(&first, &b.now()), ["Signature"]);
            assert_eq!(b.turn(&mut server), first, "{case}: the same question");
            let written = match case {
                "new" => ("Signature", "<p>New</p>"),
                "renamed" => ("Private", "<p>From B</p>"),
                _ => ("Signature", "<p>Better</p>"),
            };
            b.store.save_signature(old, written.0, written.1).unwrap();
            assert!(!b.turn(&mut server).is_empty());
            b.answer(server.as_ref().unwrap(), true, &[]);
            for _ in 0..2 {
                b.turn(&mut server);
                a.turn(&mut server);
            }
            let written = format!("{}: {}", written.0, written.1);
            for c in [&a, &b] {
                let mut here = c.signatures();
                here.sort();
                let mut both = ["Signature: <p>From A</p>".to_string(), written.clone()];
                both.sort();
                assert_eq!(here, both, "{case}");
            }
        }
    }

    /// A default signature chosen elsewhere that this computer hasn't got leaves its own.
    #[test]
    fn a_default_signature_that_isnt_here_leaves_the_one_that_is() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        let set = |c: &Computer, id: i64| {
            let john = c.account("john.doe@example.com").id;
            c.store.set_signature_defaults(john, Some(id), Some(id)).unwrap();
            for i in c.store.identities().unwrap() {
                c.store.save_identity(&crate::identities::Identity { new_signature_id: Some(id), ..i }).unwrap();
            }
        };
        for c in [&a, &b] {
            sends_as(c, "chair@example.org");
        }
        set(&a, a.sign("Work", "<p>From A</p>"));
        let other = a.sign("Other", "<p>A's other</p>");
        let own = b.sign("Mine", "<p>From B</p>");
        set(&b, own);
        a.turn(&mut server);
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), false, &[]);
        b.turn(&mut server);
        set(&a, other);
        a.turn(&mut server);
        b.turn(&mut server);
        let d = b.store.signatures().unwrap().defaults;
        assert_eq!((d[0].new_id, d[0].reply_id, b.store.identities().unwrap()[0].new_signature_id), (Some(own), Some(own), Some(own)));
        assert!(b.turn(&mut server).is_empty() && a.turn(&mut server).is_empty());
        // None chosen there: none here.
        a.store.set_signature_defaults(a.account("john.doe@example.com").id, None, Some(other)).unwrap();
        a.turn(&mut server);
        b.turn(&mut server);
        assert_eq!((b.store.signatures().unwrap().defaults[0].new_id, b.store.signatures().unwrap().defaults[0].reply_id), (None, Some(own)));
    }

    /// Each with a signature of its own, by default and for an address it sends as: one deleted
    /// here leaves the other's in use there.
    #[test]
    fn a_signature_deleted_here_leaves_the_others_default() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        let mut own = Vec::new();
        for (c, html) in [(&a, "<p>From A</p>"), (&b, "<p>From B</p>")] {
            let id = c.sign("Signature", html);
            uses(c, Some(id));
            own.push(id);
        }
        a.turn(&mut server);
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), false, &[]);
        for _ in 0..2 {
            b.turn(&mut server);
            a.turn(&mut server);
        }
        b.store.delete_signature(own[1]).unwrap();
        for _ in 0..2 {
            b.turn(&mut server);
            assert!(a.turn(&mut server).is_empty());
        }
        assert_eq!((used(&a), a.signatures().len()), (vec![Some(own[0]); 3], 1));
        // One both use, deleted: neither has one then.
        a.store.delete_signature(own[0]).unwrap();
        let both = a.sign("Both", "<p>J</p>");
        uses(&a, Some(both));
        a.turn(&mut server);
        b.turn(&mut server);
        assert_eq!(used(&b), vec![Some(b.store.signatures().unwrap().signatures[0].id); 3]);
        b.store.delete_signature(b.store.signatures().unwrap().signatures[0].id).unwrap();
        b.turn(&mut server);
        a.turn(&mut server);
        assert_eq!((used(&a), a.signatures().len()), (vec![None, None, Some(0)], 0));
    }

    /// The text of a signature left as it was here, and then deleted elsewhere: kept, it's still
    /// the one in use; not, it goes and none is.
    #[test]
    fn a_signature_kept_is_still_the_one_in_use() {
        for take in [false, true] {
            let (mut a, mut b, mut server) = two(Mode::Auto);
            let work = a.sign("Work", "<p>One</p>");
            uses(&a, Some(work));
            a.turn(&mut server);
            b.turn(&mut server);
            if !b.store.identities().unwrap().iter().any(|i| i.new_signature_id.is_some()) {
                b.answer(server.as_ref().unwrap(), true, &[]);
            }
            let here = b.store.signatures().unwrap().signatures[0].id;
            assert_eq!(used(&b), vec![Some(here); 3]);
            b.state.mode = Mode::Ask;
            a.store.save_signature(Some(work), "Work", "<p>Two</p>").unwrap();
            a.turn(&mut server);
            b.turn(&mut server);
            b.answer(server.as_ref().unwrap(), false, &[]);
            b.state.mode = Mode::Auto;
            a.store.delete_signature(work).unwrap();
            a.turn(&mut server);
            assert!(named_in(&b.turn(&mut server), &b.now()).contains(&"Work".to_string()));
            assert_eq!(used(&b), vec![Some(here); 3], "nothing changed before the answer");
            b.answer(server.as_ref().unwrap(), take, &[]);
            assert_eq!(used(&b), if take { vec![None, None, Some(0)] } else { vec![Some(here); 3] });
            assert!(b.turn(&mut server).is_empty());
        }
    }

    /// `c`'s account uses the signature `id`, and so does the address it sends as.
    fn uses(c: &Computer, id: Option<i64>) {
        let john = c.account("john.doe@example.com").id;
        c.store.set_signature_defaults(john, id, id).unwrap();
        if c.store.identities().unwrap().is_empty() {
            sends_as(c, "chair@example.org");
        }
        let i = c.store.identities().unwrap().remove(0);
        c.store.save_identity(&crate::identities::Identity { new_signature_id: id, ..i }).unwrap();
    }

    /// Those it uses: for new messages, for replies, and for the address it sends as (0: none).
    fn used(c: &Computer) -> Vec<Option<i64>> {
        let d = c.store.signatures().unwrap().defaults.remove(0);
        vec![d.new_id, d.reply_id, c.store.identities().unwrap()[0].new_signature_id]
    }

    /// An answer is to what was asked, and to what was here then.
    #[test]
    fn a_question_is_another_once_what_it_asks_changes_on_either_side() {
        let (mut a, mut b, mut server) = two(Mode::Ask);
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.turn(&mut server);
        let asked = b.turn(&mut server);
        let first = question(&asked, &b.now());
        b.store.set_remote_sender("news@example.com", true).unwrap();
        assert_eq!(question(&asked, &b.now()), first, "something else");
        b.ui.insert("ui.theme".into(), json!("paper"));
        assert_ne!(question(&asked, &b.now()), first);
        b.ui.insert("ui.theme".into(), Value::Null);
        a.ui.insert("ui.theme".into(), json!("light"));
        a.turn(&mut server);
        assert_ne!(question(&b.turn(&mut server), &b.now()), first);
    }

    /// Asked whether its signature is to be another's of that name, and set to Ignore instead of
    /// answered: it's its own then, and what's changed in it isn't done to the other's.
    #[test]
    fn a_signature_is_its_own_when_the_others_are_ignored() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Ask), None);
        a.sign("Work", "<p>From A</p>");
        let own = b.sign("Work", "<p>From B</p>");
        a.turn(&mut server);
        assert_eq!(named_in(&b.turn(&mut server), &b.now()), ["Work"]);
        b.state.mode = Mode::Ignore;
        b.turn(&mut server);
        b.store.save_signature(Some(own), "Work", "<p>B again</p>").unwrap();
        b.turn(&mut server);
        a.turn(&mut server);
        assert_eq!(a.signatures(), ["Work: <p>From A</p>", "Work: <p>B again</p>"]);
    }

    /// A change to a signature left as it was here isn't taken over it without asking, on
    /// Apply automatically neither: the text here is nowhere else.
    #[test]
    fn a_signature_left_as_it_was_isnt_replaced_unasked() {
        for removed in [true, false] {
            let (mut a, mut b, mut server) = two(Mode::Auto);
            let work = a.sign("Work", "<p>One</p>");
            a.turn(&mut server);
            b.turn(&mut server);
            b.state.mode = Mode::Ask;
            a.store.save_signature(Some(work), "Work", "<p>Two</p>").unwrap();
            a.turn(&mut server);
            assert_eq!(named_in(&b.turn(&mut server), &b.now()), ["Work"]);
            b.answer(server.as_ref().unwrap(), false, &[]);
            b.state.mode = Mode::Auto;
            assert!(b.turn(&mut server).is_empty());
            if removed {
                a.store.delete_signature(work).unwrap();
            } else {
                a.store.save_signature(Some(work), "Work", "<p>Three</p>").unwrap();
            }
            a.turn(&mut server);
            let asked = b.turn(&mut server);
            let lines = shown(&asked, &b.now());
            assert_eq!((lines[0].name.as_str(), lines[0].removed, b.signatures()), ("Work", removed, vec!["Work: <p>One</p>".to_string()]));
            b.answer(server.as_ref().unwrap(), true, &[]);
            assert_eq!(b.signatures(), if removed { vec![] } else { vec!["Work: <p>Three</p>".to_string()] });
        }
    }

    #[test]
    fn signatures_new_here_are_listed_by_name() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        for name in ["Work", "Short", "club", "Home", "Band", "School"] {
            a.sign(name, "<p>J</p>");
        }
        a.turn(&mut server);
        b.turn(&mut server);
        assert_eq!(b.store.signatures().unwrap().signatures.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["Band", "club", "Home", "School", "Short", "Work"]);
    }

    /// The same signature on both, set up by hand on each before: one, whatever ids they had.
    #[test]
    fn the_same_signature_on_both_is_one() {
        for ids in [["1", "2"], ["2", "1"]] {
            the_same_signature(ids);
        }
    }

    fn the_same_signature(ids: [&str; 2]) {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        for c in [&a, &b] {
            c.sign("Work", "<p>John</p>");
        }
        a.turn(&mut server);
        assert!(b.turn(&mut server).is_empty());
        // Made on both at the same moment, once in step: each saved before it saw the other's.
        let mut both = server.clone().unwrap();
        for (c, id) in [&a, &b].into_iter().zip(ids) {
            c.store.set_signature_id(c.sign("Short", "<p>J</p>"), Some(id)).unwrap();
            both.extend(c.now());
        }
        for c in [&mut a, &mut b] {
            c.state.mine = Some(c.now());
            c.state.theirs = Some(c.now());
        }
        let mut server = Some(both);
        for _ in 0..2 {
            for c in [&mut a, &mut b] {
                assert!(c.turn(&mut server).is_empty());
                assert_eq!(c.signatures(), ["Work: <p>John</p>", "Short: <p>J</p>"]);
            }
        }
        assert_eq!((&a.now(), &b.now()), (server.as_ref().unwrap(), server.as_ref().unwrap()));
    }

    #[test]
    fn a_change_to_an_account_leaves_its_servers_alone() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        // A Gmail account's own server to send through, which a settings file doesn't have.
        let g = b.account("john.doe@example.com").id;
        b.store.set_smtp_server(g, Some(("smtp.example.com", 587))).unwrap();
        b.store.set_imap_server(g, "imap.example.com", 993).unwrap();
        b.turn(&mut server);
        a.store.set_account_nickname(a.account("john.doe@example.com").id, Some("Home")).unwrap();
        a.turn(&mut server);
        assert!(b.turn(&mut server).is_empty());
        let g = b.account("john.doe@example.com");
        assert_eq!((g.nickname.as_deref(), g.smtp_host.as_deref(), g.imap_host.as_str()), (Some("Home"), Some("smtp.example.com"), "imap.example.com"));
    }

    #[test]
    fn what_each_computer_adds_to_a_list_is_kept() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        let list = |v: Value| Map::from_iter([("ui.favoriteFolders".to_string(), v)]);
        a.ui.extend(list(json!(["inbox", "work"])));
        a.turn(&mut server);
        b.turn(&mut server);
        // Both change it before either has seen the other's: one adds, the other adds and takes out.
        a.ui.extend(list(json!(["inbox", "work", "search:1"])));
        b.ui.extend(list(json!(["travel", "inbox"])));
        a.turn(&mut server);
        b.turn(&mut server);
        a.turn(&mut server);
        let sorted = |c: &Computer| {
            let mut l: Vec<String> = serde_json::from_value(c.ui["ui.favoriteFolders"].clone()).unwrap();
            l.sort();
            l
        };
        assert_eq!((sorted(&a), sorted(&b)), (vec!["inbox".into(), "search:1".into(), "travel".into()], sorted(&a)));
        // Only put in another order: the order goes.
        a.ui.extend(list(json!(["travel", "search:1", "inbox"])));
        a.turn(&mut server);
        b.turn(&mut server);
        assert_eq!(b.ui["ui.favoriteFolders"], json!(["travel", "search:1", "inbox"]));

        // Put in another order on one while the other adds: both.
        assert_eq!(list_changed(&json!(["a", "b"]), &json!(["b", "a"]), &json!(["a", "b", "c"])), json!(["b", "a", "c"]));

        // By command, and by a search's id: one renamed isn't there twice.
        assert_eq!(list_changed(&json!({"a": 1, "b": 1}), &json!({"a": 2}), &json!({"a": 1, "b": 1, "c": 1})), json!({"a": 2, "c": 1}));
        let s = |id: &str, name: &str| json!({"id": id, "name": name});
        assert_eq!(list_changed(&json!([s("1", "x")]), &json!([s("1", "y")]), &json!([s("1", "x"), s("2", "z")])), json!([s("1", "y"), s("2", "z")]));
        assert_eq!(list_changed(&Value::Null, &json!(["a"]), &json!(["b"])), json!(["b", "a"]));
    }

    /// Kept as it was here, a list differs from the others' for good: what's added to it goes to
    /// theirs, and theirs isn't asked about again.
    #[test]
    fn a_list_left_different_stays_so() {
        let (mut a, mut b, mut server) = two(Mode::Ask);
        a.ui.insert("ui.favoriteFolders".into(), json!(["work"]));
        a.turn(&mut server);
        assert_eq!(b.turn(&mut server).len(), 1);
        b.answer(server.as_ref().unwrap(), false, &[]);
        b.ui.insert("ui.favoriteFolders".into(), json!(["travel"]));
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(server.as_ref().unwrap()["ui/ui.favoriteFolders"], json!(["work", "travel"]));
        assert!(b.turn(&mut server).is_empty());
        assert_eq!(b.ui["ui.favoriteFolders"], json!(["travel"]));

        // What's added to theirs, or taken out, is done to this one, which stays its own.
        b.state.mode = Mode::Auto;
        for (theirs, here) in [(json!(["work", "travel", "home"]), json!(["travel", "home"])), (json!(["work", "home"]), json!(["home"])), (json!(["home"]), json!(["home"]))] {
            a.turn(&mut server);
            a.ui.insert("ui.favoriteFolders".into(), theirs.clone());
            a.turn(&mut server);
            assert!(b.turn(&mut server).is_empty());
            assert_eq!((&b.ui["ui.favoriteFolders"], &server.as_ref().unwrap()["ui/ui.favoriteFolders"]), (&here, &theirs));
        }
    }

    /// Joining with lists of its own, and leaving this computer as it is: what another adds later
    /// comes, and what's only here stays, on Apply automatically too. The same for the addresses
    /// an account sends as, which are asked about.
    #[test]
    fn lists_kept_when_joining_are_added_to_not_replaced() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        let search = |id: &str| json!({ "id": id, "name": id });
        for (c, n) in [(&mut a, "a"), (&mut b, "b")] {
            c.ui.insert("ui.favoriteFolders".into(), json!([n]));
            c.ui.insert("ui.savedSearches".into(), json!([search(n)]));
            c.ui.insert("ui.keys".into(), json!({ n: "x" }));
            sends_as(c, &format!("{n}@example.com"));
        }
        a.turn(&mut server);
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), false, &[]);
        assert!(b.turn(&mut server).is_empty());
        a.ui.insert("ui.favoriteFolders".into(), json!(["a", "a2"]));
        a.ui.insert("ui.savedSearches".into(), json!([search("a"), search("a2")]));
        a.ui.insert("ui.keys".into(), json!({ "a": "x", "a2": "y" }));
        sends_as(&a, "a2@example.com");
        a.turn(&mut server);
        let asked = b.turn(&mut server);
        assert_eq!((&b.ui["ui.favoriteFolders"], &b.ui["ui.savedSearches"], &b.ui["ui.keys"]), (&json!(["b", "a2"]), &json!([search("b"), search("a2")]), &json!({ "a2": "y", "b": "x" })));
        assert_eq!(shown(&asked, &b.now())[0].detail.as_deref(), Some("b@example.com, a2@example.com"));
        b.answer(server.as_ref().unwrap(), true, &[]);
        let mut from: Vec<String> = b.store.identities().unwrap().into_iter().map(|i| i.email).collect();
        from.sort();
        assert_eq!(from, ["a2@example.com", "b@example.com"]);
        assert!(b.turn(&mut server).is_empty() && a.turn(&mut server).is_empty());
        assert_eq!(server.unwrap()["ui/ui.favoriteFolders"], json!(["a", "a2"]), "what's only here stays here");
    }

    fn sends_as(c: &Computer, email: &str) {
        let account_id = c.account("john.doe@example.com").id;
        c.store.save_identity(&crate::identities::Identity { id: 0, account_id, email: email.into(), name: "".into(), new_signature_id: None, reply_signature_id: None, is_default: false }).unwrap();
    }

    #[test]
    fn how_an_account_signs_in_stays_each_computers_own() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        let g = b.account("john.doe@example.com").id;
        b.store.set_account_auth(g, AuthKind::Password).unwrap();
        b.store.set_keep_attachments(g, true).unwrap();
        b.turn(&mut server);
        assert!(a.turn(&mut server).is_empty());
        assert_eq!(a.account("john.doe@example.com").auth, AuthKind::Google);
        assert!(!a.store.keeps_attachments(a.account("john.doe@example.com").id).unwrap());
    }

    #[test]
    fn an_update_that_knows_more_settings_changes_none() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        // The first is updated, and its user sets an option the other doesn't know.
        a.ui.insert("ui.new".into(), Value::Null);
        a.turn(&mut server);
        a.ui.insert("ui.new".into(), json!("on"));
        a.turn(&mut server);
        assert!(b.turn(&mut server).is_empty());
        assert!(!b.ui.contains_key("ui.new"), "one it doesn't know isn't taken on");
        b.ui.insert("ui.theme".into(), json!("dark"));
        b.turn(&mut server);
        assert_eq!(server.as_ref().unwrap()["ui/ui.new"], json!("on"), "nor lost when it saves");
        // Updated too: the option comes, instead of its default going out.
        b.ui.insert("ui.new".into(), Value::Null);
        b.turn(&mut server);
        assert_eq!(b.ui["ui.new"], json!("on"));
        a.turn(&mut server);
        assert_eq!(a.ui["ui.new"], json!("on"));
    }

    /// Set before the older one joined: its update brings it too.
    #[test]
    fn what_an_older_version_joined_without_comes_with_its_update() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        a.ui.insert("ui.new".into(), json!("on"));
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.turn(&mut server);
        assert_eq!(keys(&b.turn(&mut server)), ["ui/ui.theme"]);
        b.answer(server.as_ref().unwrap(), true, &[]);
        assert!(b.turn(&mut server).is_empty());
        b.ui.insert("ui.new".into(), Value::Null);
        b.turn(&mut server);
        assert_eq!(b.ui["ui.new"], json!("on"));
        assert_eq!(server.as_ref().unwrap()["ui/ui.new"], json!("on"));
    }

    #[test]
    fn a_new_shared_mailbox_needs_its_account() {
        let (mut a, mut b, mut server) = two(Mode::Ask);
        let m = a.store.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        a.store.set_account_auth(m.id, AuthKind::Microsoft).unwrap();
        a.store.insert_shared_account("team@example.net", m.id, "outlook.office365.com", 993).unwrap().unwrap();
        a.turn(&mut server);
        let asked = b.turn(&mut server);
        let now = b.now();
        assert!(chosen(&asked, &["team@example.net".into()], &now).is_empty());
        assert_eq!(shown(&asked, &now).iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["john@example.net", "team@example.net"]);
        b.answer(server.as_ref().unwrap(), true, &["john@example.net", "team@example.net"]);
        assert_eq!(b.account("team@example.net").shared_of, Some(b.account("john@example.net").id));
    }

    #[test]
    fn the_message_says_what_it_is_and_reads_back() {
        let a = Computer::new(Mode::Ask);
        a.store.save_signature(None, "Work", &format!("<p>Jürgen</p><img src=\"data:image/png;base64,{}\">", "A".repeat(5000))).unwrap();
        let saved = Saved::new(a.now(), None, 1_767_225_600_000);
        let raw = saved.message("john.doe@example.com").unwrap();
        assert_eq!(Saved::read(&raw).unwrap(), Some(saved.clone()));
        let msg = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert!(msg.message_id().unwrap().starts_with(MESSAGE_ID));
        assert!(msg.body_text(0).unwrap().contains("keeps your settings here"));
        assert_eq!(Saved::read(b"Subject: Lunch\r\n\r\nAt noon?").unwrap(), None, "another message in the folder");
        // One sent to "john.doe+Email app settings@…" isn't the app's, whatever it has.
        for by_mail in ["Return-Path: <x@example.net>", "Delivered-To: john.doe@example.com", "Received: from x (x [192.0.2.1])\r\n\tby mx.example.com with ESMTPS; Thu, 1 Jan 2026 00:00:00 +0000"] {
            assert_eq!(Saved::read(&[by_mail.as_bytes(), b"\r\n", &raw].concat()).unwrap(), None, "{by_mail}");
        }
        let newer = String::from_utf8(serde_json::to_vec(&saved).unwrap()).unwrap().replace("\"version\":1", "\"version\":2");
        let v: Value = serde_json::from_str(&newer).unwrap();
        assert_eq!(v["version"], json!(2));
        let raw = mail_builder::MessageBuilder::new().text_body("x").attachment("application/json", FILE_NAME, newer.into_bytes()).write_to_vec().unwrap();
        assert!(Saved::read(&raw).unwrap_err().to_string().contains("newer version"));
    }

    #[test]
    fn two_saves_at_once_count_both() {
        let base: Entries = [("ui/a", json!(1)), ("ui/b", json!(1)), ("ui/c", json!(1)), ("tag/x", json!({}))].map(|(k, v)| (k.to_string(), v)).into();
        let base = Saved::new(base, None, 1);
        let (mut mine, mut other) = (base.entries.clone(), base.entries.clone());
        mine.insert("ui/a".into(), json!(2));
        mine.insert("ui/c".into(), json!(2));
        other.insert("ui/b".into(), json!(3));
        other.insert("ui/c".into(), json!(3));
        other.insert("tag/y".into(), json!({}));
        other.remove("tag/x");
        let next = |e: Entries, before: &Saved| Saved::new(e, Some(before), 2);
        let (mine, other) = (next(mine, &base), next(other, &base));
        // (The one both replace may be there still, or not.)
        for saves in [vec![base.clone(), other.clone(), mine.clone()], vec![other.clone(), mine.clone()]] {
            let both = one_of(saves).unwrap();
            assert_eq!((&both.entries["ui/a"], &both.entries["ui/b"], &both.entries["ui/c"]), (&json!(2), &json!(3), &json!(2)));
            assert!(both.entries.contains_key("tag/y") && !both.entries.contains_key("tag/x"));
            assert!(both.save != mine.save && both.save != other.save, "an answer to one of them isn't one to both");
        }
        // One that should have been taken away is only an older one: what it changed isn't put back.
        let both = one_of(vec![other.clone(), mine.clone()]).unwrap();
        let mut e = both.entries.clone();
        e.insert("ui/a".into(), json!(4));
        let last = Saved::new(e, Some(&both), 3);
        assert_eq!(one_of(vec![other.clone(), mine.clone(), last.clone()]), Some(last));
        // Slow to get there, while the other computer saved twice: both of those count.
        let mut e = other.entries.clone();
        e.insert("tag/z".into(), json!({}));
        let twice = one_of(vec![next(e, &other), mine]).unwrap().entries;
        assert_eq!((&twice["ui/a"], &twice["ui/b"]), (&json!(2), &json!(3)));
        assert!(twice.contains_key("tag/y") && twice.contains_key("tag/z") && !twice.contains_key("tag/x"));
        assert_eq!(one_of(Vec::new()), None);
    }

    /// Three computers changing things at random, two of them saving at the same moment at times:
    /// in the end all have the same, and nothing that one added is lost.
    #[test]
    fn whatever_the_order_they_end_up_the_same() {
        let mut computers: Vec<Computer> = (0..3).map(|_| Computer::new(Mode::Auto)).collect();
        for seed in 1..=std::env::var("SEEDS").ok().and_then(|n| n.parse().ok()).unwrap_or(40u64) {
            computers.iter_mut().for_each(Computer::again);
            let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
            let mut rnd = |n: u64| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 11) % n
            };
            let mut folder: Vec<Saved> = Vec::new();
            let (mut signatures, mut favorites, mut log) = (Vec::new(), Vec::new(), Vec::new());
            // `luck`: 1, what it replaces can't be taken away; 2, the app ends once it has saved.
            let finish = |c: &mut Computer, seen: Vec<Saved>, folder: &mut Vec<Saved>, luck: u64| {
                let names: Vec<String> = seen.iter().map(|s| s.save.clone()).collect();
                let mut put = |entries: Entries, before: Option<&Saved>| {
                    folder.push(Saved::new(entries, before, 0));
                    folder.retain(|s| luck == 1 || !names.contains(&s.save));
                    one_of(folder.clone()).unwrap().entries
                };
                let Some(saved) = one_of(seen.clone()) else {
                    let now = c.now();
                    put(now.clone(), None);
                    c.state.first(&now, &Saved::new(now.clone(), None, 0));
                    return;
                };
                c.state.match_signatures(&c.store, &saved.entries).unwrap();
                let now = c.now();
                let mut kept = saved.entries.clone();
                if let Some(next) = c.state.to_save(&now, &kept) {
                    let there = put(next.clone(), Some(&saved));
                    if luck == 2 {
                        return;
                    }
                    c.state.saved(&now, &kept, &next);
                    kept = there;
                }
                let offered = c.state.offered(&now, &kept);
                let (by_itself, asked) = c.state.by_mode(offered, &now);
                assert!(asked.is_empty(), "{asked:?}");
                if !by_itself.is_empty() {
                    c.take(&by_itself);
                    let after = c.now();
                    c.state.dealt_with(&by_itself, &after, &kept);
                }
            };
            for c in &mut computers {
                finish(c, folder.clone(), &mut folder, 0);
            }
            for n in 0..40 {
                let i = rnd(3) as usize;
                let c = &mut computers[i];
                match rnd(10) {
                    0 => _ = c.ui.insert("ui.theme".into(), json!(n)),
                    1 => _ = c.store.set_account_nickname(c.account("john.doe@example.com").id, Some(&format!("N{n}"))).unwrap(),
                    2 => {
                        // (All of one name, as the app proposes it, some given another later.)
                        let mine = c.store.signatures().unwrap().signatures;
                        match mine.get(rnd(6) as usize) {
                            Some(s) => _ = c.store.save_signature(Some(s.id), &format!("S{n}"), &s.html).unwrap(),
                            None => {
                                c.sign("Signature", &format!("<p>{n}</p>"));
                                signatures.push(json!(format!("<p>{n}</p>")));
                            }
                        }
                    }
                    3 => {
                        let mut l = c.ui["ui.favoriteFolders"].as_array().cloned().unwrap_or_default();
                        l.push(json!(format!("F{n}")));
                        c.ui.insert("ui.favoriteFolders".into(), Value::Array(l));
                        favorites.push((n, i, json!(format!("F{n}"))));
                    }
                    4 | 5 => {
                        // Each before it can see the other's.
                        let (other, at) = ((i + 1) % 3, folder.clone());
                        finish(c, at.clone(), &mut folder, 0);
                        finish(&mut computers[other], at, &mut folder, 0);
                        log.push(format!("{n}: {i} and {other} at once"));
                        continue;
                    }
                    6 => {
                        // Slow to save, while another does twice.
                        let (other, at) = ((i + 1) % 3, folder.clone());
                        finish(&mut computers[other], folder.clone(), &mut folder, 0);
                        computers[other].sign("Signature", &format!("<p>{n}</p>"));
                        signatures.push(json!(format!("<p>{n}</p>")));
                        finish(&mut computers[other], folder.clone(), &mut folder, 0);
                        finish(&mut computers[i], at, &mut folder, 0);
                        log.push(format!("{n}: {other} twice, then {i}"));
                        continue;
                    }
                    7 => {
                        let luck = 1 + rnd(2);
                        finish(c, folder.clone(), &mut folder, luck);
                        log.push(format!("{n}: {i}'s turn, luck {luck}"));
                        continue;
                    }
                    _ => {
                        finish(c, folder.clone(), &mut folder, 0);
                        log.push(format!("{n}: {i}'s turn"));
                        continue;
                    }
                }
                log.push(format!("{n}: {i} changes something"));
            }
            for _ in 0..4 {
                for c in &mut computers {
                    finish(c, folder.clone(), &mut folder, 0);
                }
            }
            let last = one_of(folder.clone()).unwrap().entries;
            for c in &computers {
                assert_eq!(c.now(), last, "seed {seed}: {log:#?}");
            }
            for s in &signatures {
                assert!(last.iter().any(|(k, v)| signature_key(k).is_some() && v["html"] == *s), "seed {seed}: {s} was lost: {log:#?}");
            }
            let lost: Vec<_> = favorites.iter().filter(|(_, _, f)| !last["ui/ui.favoriteFolders"].as_array().unwrap().contains(f)).collect();
            assert!(lost.is_empty(), "seed {seed}: {lost:?} lost: {log:#?}");
        }
    }

    #[test]
    fn options_the_window_never_took_come_again() {
        let (mut a, mut b, mut server) = two(Mode::Auto);
        a.ui.insert("ui.theme".into(), json!("dark"));
        a.turn(&mut server);
        let kept = server.clone().unwrap();
        let (now, mut ui) = (b.now(), b.ui.clone());
        assert_eq!(b.state.to_save(&now, &kept), None);
        let offered = b.state.offered(&now, &kept);
        let before = b.state.theirs.clone();
        b.state.dealt_with(&offered, &now, &kept);
        let handed = b.state.options_handed(&offered, before.as_ref(), &kept);
        assert_eq!(handed["ui.theme"], (json!("dark"), json!("dark")));
        // The app ended there: its theme isn't taken for a change back, and comes again.
        assert_eq!(b.state.to_save(&now, &kept), None);
        assert_eq!(keys(&b.state.offered(&now, &kept)), ["ui/ui.theme"]);
        // Taken this time.
        ui.insert("ui.theme".into(), handed["ui.theme"].0.clone());
        b.state.options_taken(&handed, &["ui.theme".into()]);
        b.ui = ui;
        let now = b.now();
        assert_eq!(b.state.to_save(&now, &kept), None);
        assert!(b.state.offered(&now, &kept).is_empty());
    }

    /// A list left different, given to the window with what another added: it comes again whole if
    /// the window didn't take it, and once it did, what's only here isn't taken for a difference.
    #[test]
    fn a_list_the_window_is_given_stays_this_computers_own() {
        let (mut a, mut b, mut server) = (Computer::new(Mode::Auto), Computer::new(Mode::Auto), None);
        let list = "ui.favoriteFolders";
        a.ui.insert(list.into(), json!(["a"]));
        b.ui.insert(list.into(), json!(["b"]));
        a.turn(&mut server);
        b.turn(&mut server);
        b.answer(server.as_ref().unwrap(), false, &[]);
        a.ui.insert(list.into(), json!(["a", "a2"]));
        a.turn(&mut server);
        let (now, kept) = (b.now(), server.unwrap());
        for took in [false, true] {
            let offered = b.state.offered(&now, &kept);
            assert_eq!(options(&offered)[list], json!(["b", "a2"]), "took: {took}");
            let before = b.state.theirs.clone();
            b.state.dealt_with(&offered, &now, &kept);
            let handed = b.state.options_handed(&offered, before.as_ref(), &kept);
            if took {
                b.ui.insert(list.into(), handed[list].0.clone());
                b.state.options_taken(&handed, &[list.into()]);
            }
        }
        let now = b.now();
        assert_eq!((b.state.to_save(&now, &kept), b.state.offered(&now, &kept)), (None, Changes::new()));
    }

    #[test]
    fn a_computers_name() {
        assert_eq!(named("Johns-Laptop.local").as_deref(), Some("Johns-Laptop"));
        assert_eq!(named("localhost"), None);
        assert_eq!(named(""), None);
    }
}
