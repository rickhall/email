//! The user's settings in a file they mail themselves (`email-settings.json`, issue #94): made
//! here (`export`), compared with what's set up on another install (`preview`) and taken in
//! there (`apply`). Who may offer one (the message's sender) is `Core::settings_offer`'s.
//!
//! Accounts are named by address, signatures by name: the ids differ from install to install.
//! No secrets: passwords, sign-in tokens and keys stay in this computer's keychain, so an
//! account added from the file asks for its sign-in.

use std::collections::{BTreeMap, HashMap};

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::gcontacts::LinkKind;
use crate::model::{Account, AccountNotifications, AuthKind, Provider};
use crate::signatures::Signature;
use crate::store::Store;

pub const FORMAT: &str = "email-settings";
/// The version this app writes and the newest it reads.
pub const VERSION: u32 = 1;
pub const FILE_NAME: &str = "email-settings.json";

/// The core's yes/no choices carried (Settings › General › Privacy), with their defaults.
const CHOICES: [(&str, bool); 3] = [("domain_rules", false), ("http_pictures", true), ("attachment_search", false)];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFile {
    pub format: String,
    pub version: u32,
    /// The app version that made it.
    pub app: String,
    /// When it was made (ms since the epoch).
    pub made: i64,
    #[serde(default)]
    pub accounts: Vec<AccountSettings>,
    #[serde(default)]
    pub signatures: Vec<SignatureSettings>,
    #[serde(default)]
    pub tags: Vec<TagSettings>,
    /// "Always load images from": addresses and "@domain"s.
    #[serde(default)]
    pub picture_rules: Vec<String>,
    /// Addresses taken out of the suggestions.
    #[serde(default)]
    pub forgotten_addresses: Vec<String>,
    #[serde(default)]
    pub choices: BTreeMap<String, bool>,
    /// The window's own options (theme, keys, list and search options, favorites…), by the
    /// key it keeps them under: the UI chooses and reads them (`lib/settingsFile.ts`).
    #[serde(default)]
    pub ui: Map<String, Value>,
    /// The user had their own Google OAuth client (not carried: it's kept with the secrets).
    #[serde(default)]
    pub own_google_client: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSettings {
    pub email: String,
    /// gmail | outlook | imap
    pub provider: String,
    /// How it signs in: password (or app password) | microsoft | google.
    pub sign_in: String,
    /// Only for accounts that aren't Gmail or Microsoft: theirs come from the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servers: Option<Servers>,
    /// A shared mailbox (Microsoft 365): the account it opens through, by address, before it in
    /// the file. It has no sign-in or servers of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opens_through: Option<String>,
    /// A Microsoft account: its mail through Microsoft Graph (true) or IMAP. None: a file from
    /// before this was in it (`by_graph`), or not a Microsoft account's own mailbox.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mail_by_graph: Option<bool>,
    /// Its contacts were connected: google | outlook (`contacts_name`). Only that they were: the
    /// connection has a sign-in of its own, which isn't carried. None: they weren't, or a file
    /// from before this was in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contacts: Option<String>,
    /// The name its mail is sent under.
    pub sender_name: String,
    #[serde(default)]
    pub nickname: Option<String>,
    #[serde(default)]
    pub mark_letter: Option<String>,
    #[serde(default)]
    pub mark_color: Option<String>,
    /// Offline: whole messages, attachments too.
    #[serde(default)]
    pub offline: bool,
    /// How its notifications show (its Notifications tab); a file from before has the defaults.
    #[serde(default)]
    pub notifications: AccountNotifications,
    /// Its default signatures (by name); None: none.
    #[serde(default)]
    pub new_signature: Option<String>,
    #[serde(default)]
    pub reply_signature: Option<String>,
    #[serde(default)]
    pub send_as: Vec<SendAs>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Servers {
    pub imap_host: String,
    pub imap_port: u16,
    #[serde(default)]
    pub smtp_host: Option<String>,
    #[serde(default)]
    pub smtp_port: Option<u16>,
}

/// Another address the account sends as.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SendAs {
    pub email: String,
    #[serde(default)]
    pub name: String,
    /// Its signatures: None, the account's; "", none; else that signature (by name).
    #[serde(default)]
    pub new_signature: Option<String>,
    #[serde(default)]
    pub reply_signature: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SignatureSettings {
    /// What it's known by among the user's computers (`settings_sync`), which its accounts then
    /// have in place of its name. None in a file mailed to yourself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagSettings {
    pub keyword: String,
    pub name: String,
    pub color: String,
}

/// What importing a file would do, for the user to tick: each account, new here or to
/// overwrite, and the settings as a whole. Ticked, the file's replace what's here.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub made: i64,
    pub app: String,
    pub accounts: Vec<PreviewAccount>,
    pub own_google_client: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewAccount {
    pub email: String,
    /// Not here yet: added, to sign in to. Else its settings are overwritten.
    pub new: bool,
    /// "Password", "Microsoft sign-in", "Google sign-in".
    pub sign_in: String,
    /// "imap.example.com:993, smtp.example.com:465", for a new one: shown in full, as a file
    /// from someone else could point an account at their server.
    pub servers: Option<String>,
    /// For one here, what overwriting it means beyond its settings: "Its mail is downloaded
    /// again from mail.example.net:993", "It signs in with Microsoft: asks for it again".
    pub notes: Vec<String>,
    /// A shared mailbox: the account it opens through.
    pub opens_through: Option<String>,
    /// Its contacts were connected where the file was made and aren't here: to connect again.
    pub contacts: Option<LinkKind>,
}

/// What an import did.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// Accounts added (to start, each waiting for its sign-in).
    pub added: Vec<i64>,
    /// The window's options to take on.
    pub ui: Map<String, Value>,
}

fn auth_name(a: AuthKind) -> &'static str {
    match a {
        AuthKind::Password => "password",
        AuthKind::Microsoft => "microsoft",
        AuthKind::Google => "google",
    }
}

fn parse_auth(s: &str) -> Result<AuthKind> {
    Ok(match s {
        "password" => AuthKind::Password,
        "microsoft" => AuthKind::Microsoft,
        "google" => AuthKind::Google,
        other => bail!("an account signs in in a way this version doesn't know (\"{other}\")"),
    })
}

fn contacts_name(k: LinkKind) -> &'static str {
    match k {
        LinkKind::Google => "google",
        LinkKind::Outlook => "outlook",
    }
}

/// None for a kind this version doesn't know: it has no way to connect them.
fn parse_contacts(s: &str) -> Option<LinkKind> {
    [LinkKind::Google, LinkKind::Outlook].into_iter().find(|k| contacts_name(*k) == s)
}

fn sign_in_label(provider: &str, auth: &str) -> String {
    match (provider, auth) {
        (_, "microsoft") => "Microsoft sign-in".into(),
        (_, "google") => "Google sign-in".into(),
        ("gmail", _) => "App password".into(),
        _ => "Password".into(),
    }
}

/// The settings as they are here, with the window's options `ui`.
pub fn export(store: &Store, ui: Map<String, Value>, own_google_client: bool, now_ms: i64) -> Result<SettingsFile> {
    export_as(store, ui, own_google_client, now_ms, None)
}

/// `export`, the signatures named by `ids` rather than by their names (`SignatureSettings::id`).
pub(crate) fn export_as(store: &Store, ui: Map<String, Value>, own_google_client: bool, now_ms: i64, ids: Option<HashMap<i64, String>>) -> Result<SettingsFile> {
    let sigs = store.signatures()?;
    let with_ids = ids.is_some();
    let sig_name: HashMap<i64, String> = ids.unwrap_or_else(|| sigs.signatures.iter().map(|s| (s.id, s.name.clone())).collect());
    let name_of = |id: Option<i64>| id.and_then(|id| sig_name.get(&id).cloned());
    let identities = store.identities()?;
    let links = store.google_links()?;
    let mut accounts = Vec::new();
    // Each shared mailbox after the account it opens through, which it names.
    let all = store.accounts()?;
    let mut ordered: Vec<&Account> = all.iter().filter(|a| a.shared_of.is_none()).collect();
    ordered.extend(all.iter().filter(|a| a.shared_of.is_some_and(|p| all.iter().any(|x| x.id == p))));
    for a in ordered {
        let opens_through = a.shared_of.and_then(|p| all.iter().find(|x| x.id == p)).map(|p| p.email.clone());
        let defaults = sigs.defaults.iter().find(|d| d.account_id == a.id);
        let servers = (a.provider == Provider::Imap).then(|| Servers {
            imap_host: a.imap_host.clone(),
            imap_port: a.imap_port,
            smtp_host: a.smtp_host.clone(),
            smtp_port: a.smtp_port,
        });
        let sig_choice = |id: Option<i64>| match id {
            None => None,
            Some(0) => Some(String::new()),
            Some(id) => sig_name.get(&id).cloned(),
        };
        accounts.push(AccountSettings {
            email: a.email.clone(),
            provider: a.provider.as_str().into(),
            sign_in: auth_name(a.auth).into(),
            servers,
            opens_through,
            mail_by_graph: (a.auth == AuthKind::Microsoft && a.shared_of.is_none()).then_some(a.mail_graph),
            contacts: links.iter().find(|l| l.account_id == a.id).map(|l| contacts_name(l.kind).into()),
            sender_name: a.display_name.clone(),
            nickname: a.nickname.clone(),
            mark_letter: a.mark_letter.clone(),
            mark_color: a.mark_color.clone(),
            offline: store.keeps_attachments(a.id)?,
            notifications: store.account_notifications(a.id)?,
            new_signature: name_of(defaults.and_then(|d| d.new_id)),
            reply_signature: name_of(defaults.and_then(|d| d.reply_id)),
            send_as: identities
                .iter()
                .filter(|i| i.account_id == a.id)
                .map(|i| SendAs {
                    email: i.email.clone(),
                    name: i.name.clone(),
                    new_signature: sig_choice(i.new_signature_id),
                    reply_signature: sig_choice(i.reply_signature_id),
                    is_default: i.is_default,
                })
                .collect(),
        });
    }
    let mut choices = BTreeMap::new();
    for (key, default) in CHOICES {
        choices.insert(key.to_string(), store.choice(key, default)?);
    }
    Ok(SettingsFile {
        format: FORMAT.into(),
        version: VERSION,
        app: env!("CARGO_PKG_VERSION").into(),
        made: now_ms,
        accounts,
        signatures: sigs.signatures.into_iter().map(|s| SignatureSettings { id: sig_name.get(&s.id).filter(|_| with_ids).cloned(), name: s.name, html: s.html }).collect(),
        tags: store
            .tags()?
            .into_iter()
            .filter(|t| t.defined)
            .map(|t| TagSettings { keyword: t.keyword, name: t.name, color: t.color })
            .collect(),
        picture_rules: store.remote_senders()?,
        forgotten_addresses: store.forgotten_addresses()?,
        choices,
        ui,
        own_google_client,
    })
}

/// Read a file: one this version can take in, whole and sensible, or why not.
pub fn parse(bytes: &[u8]) -> Result<SettingsFile> {
    let file: SettingsFile = serde_json::from_slice(bytes).map_err(|e| anyhow::anyhow!("This settings file can't be read: {e}"))?;
    if file.format != FORMAT {
        bail!("This isn't a settings file from Email.");
    }
    if file.version > VERSION {
        bail!("These settings were saved by a newer version of Email ({}). Update this one to import them.", file.app);
    }
    for a in &file.accounts {
        check(&file, a)?;
    }
    Ok(file)
}

/// Whether this version can add the account `a` of `file`, or why not.
pub(crate) fn check(file: &SettingsFile, a: &AccountSettings) -> Result<()> {
    if !a.email.contains('@') {
        bail!("This settings file has an account without an address (\"{}\").", a.email);
    }
    parse_auth(&a.sign_in)?;
    if let Some(p) = &a.opens_through {
        let before = &file.accounts[..file.accounts.iter().position(|x| std::ptr::eq(x, a)).unwrap_or(0)];
        if !before.iter().any(|x| x.opens_through.is_none() && x.email.eq_ignore_ascii_case(p) && x.sign_in == "microsoft") {
            bail!("The shared mailbox {} in this settings file doesn't say which Microsoft account opens it.", a.email);
        }
        return Ok(());
    }
    if Provider::parse(&a.provider) == Provider::Imap {
        match &a.servers {
            Some(s) if !s.imap_host.trim().is_empty() && s.imap_port != 0 => {}
            _ => bail!("The account {} in this settings file has no mail server.", a.email),
        }
    }
    Ok(())
}

fn local_account<'a>(accounts: &'a [Account], email: &str) -> Option<&'a Account> {
    accounts.iter().find(|a| a.email.eq_ignore_ascii_case(email))
}

pub(crate) fn servers_shown(s: &Servers) -> String {
    let mut out = format!("{}:{}", s.imap_host, s.imap_port);
    if let Some(h) = &s.smtp_host {
        out.push_str(&format!(", {h}:{}", s.smtp_port.unwrap_or(465)));
    }
    out
}

/// What importing `file` here would do.
pub fn preview(store: &Store, file: &SettingsFile) -> Result<Preview> {
    let accounts = store.accounts()?;
    let links = store.google_links()?;
    Ok(Preview {
        made: file.made,
        app: file.app.clone(),
        accounts: file
            .accounts
            .iter()
            .map(|a| {
                let here = local_account(&accounts, &a.email);
                let mut notes = Vec::new();
                if let Some(l) = here.filter(|_| a.opens_through.is_none()) {
                    if let Some(sv) = &a.servers {
                        let now = Servers { imap_host: l.imap_host.clone(), imap_port: l.imap_port, smtp_host: l.smtp_host.clone(), smtp_port: l.smtp_port };
                        if !sv.imap_host.eq_ignore_ascii_case(&l.imap_host) {
                            notes.push(format!("Its mail is downloaded again, from {}", servers_shown(sv)));
                        } else if servers_shown(sv) != servers_shown(&now) {
                            notes.push(format!("Servers: {}", servers_shown(sv)));
                        }
                    }
                    if auth_name(l.auth) != a.sign_in {
                        notes.push(format!("It signs in another way ({}): asks for it again", sign_in_label(&a.provider, &a.sign_in)));
                    }
                }
                PreviewAccount {
                    email: a.email.clone(),
                    new: here.is_none(),
                    sign_in: sign_in_label(&a.provider, &a.sign_in),
                    servers: if here.is_none() { a.servers.as_ref().map(servers_shown) } else { None },
                    notes,
                    opens_through: a.opens_through.clone(),
                    contacts: a
                        .contacts
                        .as_deref()
                        .and_then(parse_contacts)
                        .filter(|_| !here.is_some_and(|h| links.iter().any(|l| l.account_id == h.id))),
                }
            })
            .collect(),
        own_google_client: file.own_google_client,
    })
}

/// How long a file made to send stays: a draft may still be attaching it.
const KEEP_MS: i64 = 7 * 24 * 3600 * 1000;

/// Remove the files made to send more than a week ago from `dir` (one folder each, named by
/// when it was made). Anything else there is left alone.
pub fn remove_old(dir: &std::path::Path, now_ms: i64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let made = e.file_name().to_str().and_then(|n| n.parse::<i64>().ok());
        if made.is_some_and(|m| m < now_ms - KEEP_MS) && e.path().is_dir() {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// What a file holds, for the message that carries it to say (a copy filed away says which
/// settings it has).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub accounts: Vec<String>,
    pub signatures: usize,
    pub tags: usize,
    pub picture_rules: usize,
}

pub fn summary(file: &SettingsFile) -> Summary {
    Summary {
        accounts: file.accounts.iter().map(|a| a.email.clone()).collect(),
        signatures: file.signatures.len(),
        tags: file.tags.len(),
        picture_rules: file.picture_rules.len(),
    }
}

/// How an account in the file connects: its servers and how it signs in.
struct Connection {
    provider: Provider,
    auth: AuthKind,
    host: String,
    port: u16,
    smtp: Option<(String, u16)>,
    /// Its mail through Microsoft Graph, not IMAP (`by_graph`).
    graph: bool,
}

impl Connection {
    /// Whether account `l`, here, connects otherwise.
    fn differs(&self, l: &Account) -> bool {
        let smtp_here = l.smtp_host.clone().map(|h| (h, l.smtp_port.unwrap_or(465)));
        !l.imap_host.eq_ignore_ascii_case(&self.host) || l.imap_port != self.port || l.auth != self.auth || smtp_here != self.smtp
    }
}

fn connection(a: &AccountSettings) -> Result<Connection> {
    let provider = Provider::parse(&a.provider);
    let auth = parse_auth(&a.sign_in)?;
    let (host, port) = match (provider, &a.servers) {
        (Provider::Gmail, _) => ("imap.gmail.com".to_string(), 993),
        (Provider::Outlook, _) => ("outlook.office365.com".to_string(), 993),
        (Provider::Imap, Some(s)) => (s.imap_host.clone(), s.imap_port),
        (Provider::Imap, None) => bail!("The account {} in this settings file has no mail server.", a.email),
    };
    let smtp = match (provider, auth, &a.servers) {
        (Provider::Outlook, AuthKind::Microsoft, _) => Some(crate::oauth::microsoft_smtp(&a.email)).map(|(h, p)| (h.to_string(), p)),
        (Provider::Imap, _, Some(Servers { smtp_host: Some(h), smtp_port, .. })) => Some((h.clone(), smtp_port.unwrap_or(465))),
        _ => None,
    };
    Ok(Connection { provider, auth, host, port, smtp, graph: auth == AuthKind::Microsoft && by_graph(a) })
}

/// Whether a Microsoft account's mail goes through Microsoft Graph: as the file says. One from
/// before it did: for a personal address, as when it's added (some of those never open over
/// IMAP); a work account's organization may not allow Graph, so IMAP.
fn by_graph(a: &AccountSettings) -> bool {
    a.mail_by_graph.unwrap_or_else(|| crate::oauth::personal_address(&a.email))
}

/// What of a file to take (`take`).
#[derive(Debug, Default)]
pub struct Taking {
    /// The accounts to add or overwrite, by address.
    pub accounts: Vec<String>,
    /// Of those, the ones whose servers and way to sign in are taken as well, when they're here.
    pub servers: Vec<String>,
    /// The rest of the settings.
    pub rest: bool,
    /// The file's signatures are told by their ids (`SignatureSettings::id`), not by their names.
    pub signature_ids: bool,
}

/// The accounts here, of those in `ticked`, that `apply` would point at other servers or sign in
/// otherwise: their sync stops first and starts again after.
pub fn reconnecting(store: &Store, file: &SettingsFile, ticked: &[String]) -> Result<Vec<i64>> {
    let accounts = store.accounts()?;
    let mut out = Vec::new();
    for a in file.accounts.iter().filter(|a| ticked.iter().any(|e| e.eq_ignore_ascii_case(&a.email))) {
        if let Some(l) = local_account(&accounts, &a.email).filter(|_| a.opens_through.is_none()) {
            if connection(a)?.differs(l) {
                out.push(l.id);
            }
        }
    }
    Ok(out)
}

/// Take `file` in, as ticked in the preview. Each account in `ticked` (by address) is added, or
/// overwritten: everything the file has for it replaces what's here, servers, how it signs in and
/// send-as addresses included (its sign-in itself and its mail stay, the mail synced again from
/// the start if its server is another). With `settings`, the rest (signatures, tags, picture
/// rules, the Privacy choices and forgotten addresses, the window's options) becomes the file's,
/// what isn't in it removed. What isn't ticked stays as it is.
pub fn apply(store: &Store, file: &SettingsFile, ticked: &[String], settings: bool) -> Result<Applied> {
    take(store, file, &Taking { accounts: ticked.to_vec(), servers: ticked.to_vec(), rest: settings, signature_ids: false })
}

/// `apply`, an account's servers apart.
pub fn take(store: &Store, file: &SettingsFile, taking: &Taking) -> Result<Applied> {
    let settings = taking.rest;
    let has = |list: &[String], email: &str| list.iter().any(|e| e.eq_ignore_ascii_case(email));
    let mut applied = Applied::default();

    // What a signature is called in the file: its name, or its id.
    let by_id = |store: &Store| -> Result<Option<HashMap<i64, String>>> { taking.signature_ids.then(|| store.signature_ids()).transpose() };
    fn called<'a>(s: &'a Signature, ids: &'a Option<HashMap<i64, String>>) -> Option<&'a str> {
        ids.as_ref().map_or(Some(&s.name), |ids| ids.get(&s.id)).map(String::as_str)
    }
    // Signatures first: accounts and send-as addresses name them.
    if settings {
        let local = store.signatures()?.signatures;
        let ids = by_id(store)?;
        let same = |l: &Signature, s: &SignatureSettings| if ids.is_some() { called(l, &ids) == s.id.as_deref() } else { l.name == s.name };
        for s in &file.signatures {
            // (Cleaned as one typed here is: it's shown in the app's own page.)
            let html = crate::mime::sanitize_signature(&s.html);
            match local.iter().find(|l| same(l, s)) {
                None => {
                    let id = store.save_signature(None, &s.name, &html)?;
                    if ids.is_some() {
                        store.set_signature_id(id, s.id.as_deref())?;
                    }
                }
                Some(l) if l.html != html || l.name != s.name => {
                    store.save_signature(Some(l.id), &s.name, &html)?;
                }
                Some(_) => {}
            }
        }
        for l in local.iter().filter(|l| !file.signatures.iter().any(|s| same(l, s))) {
            store.delete_signature(l.id)?;
        }
    }
    let (sigs, ids) = (store.signatures()?.signatures, by_id(store)?);
    // (By its id, one that isn't here leaves what's chosen here, `own`.)
    let sig_id = |name: &Option<String>, own: Option<i64>| {
        let n = name.as_ref()?;
        sigs.iter().find(|s| called(s, &ids) == Some(n)).map(|s| s.id).or(own.filter(|_| ids.is_some()))
    };
    // A send-as address's choice: None, the account's; "", none (0); else that one.
    let sig_choice = |name: &Option<String>, own: Option<i64>| match name.as_deref() {
        None => None,
        Some("") => Some(0),
        Some(_) => sig_id(name, own),
    };

    if settings {
        for t in &file.tags {
            store.set_tag(Some(&t.keyword), &t.name, &t.color)?;
        }
        for t in store.tags()?.into_iter().filter(|t| t.defined && !file.tags.iter().any(|f| f.keyword == t.keyword)) {
            store.delete_tag(&t.keyword)?;
        }
        let rules = store.remote_senders()?;
        for r in &file.picture_rules {
            store.set_remote_sender(r, true)?;
        }
        for r in rules.iter().filter(|r| !file.picture_rules.iter().any(|f| f.eq_ignore_ascii_case(r))) {
            store.set_remote_sender(r, false)?;
        }
        let forgotten = store.forgotten_addresses()?;
        for a in &file.forgotten_addresses {
            store.forget_address(a)?;
        }
        for a in forgotten.iter().filter(|a| !file.forgotten_addresses.iter().any(|f| f.eq_ignore_ascii_case(a))) {
            store.unforget_address(a)?;
        }
        for (key, default) in CHOICES {
            if let Some(&on) = file.choices.get(key) {
                if store.choice(key, default)? != on {
                    if key == "attachment_search" {
                        store.set_attachment_search(on)?;
                    } else {
                        store.set_choice(key, on)?;
                    }
                }
            }
        }
        applied.ui = file.ui.clone();
    }

    let accounts = store.accounts()?;
    let identities = store.identities()?;
    for a in &file.accounts {
        if !has(&taking.accounts, &a.email) {
            continue;
        }
        let id = if let Some(through) = &a.opens_through {
            // A shared mailbox: added under its account (here, or added above); its connection is its account's.
            match local_account(&accounts, &a.email) {
                Some(l) => l.id,
                None => {
                    let parents = store.accounts()?;
                    let Some(p) = local_account(&parents, through).filter(|p| p.shared_of.is_none()) else { continue };
                    let Some(added) = store.insert_shared_account(&a.email, p.id, &p.imap_host, p.imap_port)? else { continue };
                    applied.added.push(added);
                    added
                }
            }
        } else {
            let c = connection(a)?;
            let smtp = c.smtp.as_ref().map(|(h, p)| (h.as_str(), *p));
            match local_account(&accounts, &a.email) {
                // Overwritten: its servers and how it signs in too (`reconnecting`).
                Some(l) => {
                    if has(&taking.servers, &a.email) && c.differs(l) {
                        store.set_imap_server(l.id, &c.host, c.port)?;
                        store.set_account_auth(l.id, c.auth)?;
                        store.set_smtp_server(l.id, smtp)?;
                        // Signing in otherwise: its mail the file's way too. Else it stays as it
                        // is here: Graph needs a sign-in of its own.
                        if l.auth != c.auth {
                            store.set_mail_graph(l.id, c.graph)?;
                        }
                    }
                    l.id
                }
                None => {
                    let added = store.insert_account(&a.email, &a.sender_name, c.provider, &c.host, c.port)?;
                    store.set_account_auth(added.id, c.auth)?;
                    store.set_smtp_server(added.id, smtp)?;
                    store.set_mail_graph(added.id, c.graph)?;
                    applied.added.push(added.id);
                    added.id
                }
            }
        };
        store.set_display_name(id, &a.sender_name)?;
        store.set_account_nickname(id, a.nickname.as_deref())?;
        store.set_account_mark(id, a.mark_letter.as_deref(), a.mark_color.as_deref())?;
        store.set_keep_attachments(id, a.offline)?;
        store.set_account_notifications(id, a.notifications)?;
        let own = store.signatures()?.defaults.into_iter().find(|d| d.account_id == id);
        let own = own.map_or((None, None), |d| (d.new_id, d.reply_id));
        store.set_signature_defaults(id, sig_id(&a.new_signature, own.0), sig_id(&a.reply_signature, own.1))?;
        // Its send-as addresses: the file's, and only those.
        for i in identities.iter().filter(|i| i.account_id == id && !a.send_as.iter().any(|s| s.email.eq_ignore_ascii_case(&i.email))) {
            store.delete_identity(i.id)?;
        }
        for s in &a.send_as {
            let here = identities.iter().find(|i| i.account_id == id && i.email.eq_ignore_ascii_case(&s.email));
            store.save_identity(&crate::identities::Identity {
                id: here.map(|i| i.id).unwrap_or(0),
                account_id: id,
                email: s.email.clone(),
                name: s.name.clone(),
                new_signature_id: sig_choice(&s.new_signature, here.and_then(|i| i.new_signature_id)),
                reply_signature_id: sig_choice(&s.reply_signature, here.and_then(|i| i.reply_signature_id)),
                is_default: s.is_default,
            })?;
        }
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::ListedFolder;
    use serde_json::json;

    /// A store of its own in the temp folder (each call a new one).
    fn store() -> (Store, std::path::PathBuf) {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("mail-core-settings-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        (Store::open(&dir).unwrap(), dir)
    }

    /// Every account in `file`, all ticked as the preview starts.
    fn all(file: &SettingsFile) -> Vec<String> {
        file.accounts.iter().map(|a| a.email.clone()).collect()
    }

    /// John's setup: a Gmail account, a Microsoft one with a shared mailbox and one on his own
    /// server, a signature, a send-as address, a tag, a picture rule and his theme.
    fn johns() -> (Store, std::path::PathBuf) {
        let (s, dir) = store();
        let g = s.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        s.set_account_auth(g.id, AuthKind::Google).unwrap();
        s.set_account_nickname(g.id, Some("Home")).unwrap();
        s.set_account_mark(g.id, Some("H"), Some("teal")).unwrap();
        let m = s.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        s.set_account_auth(m.id, AuthKind::Microsoft).unwrap();
        let o = s.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        s.set_smtp_server(o.id, Some(("mail.example.org", 587))).unwrap();
        s.set_keep_attachments(o.id, true).unwrap();
        let sig = s.save_signature(None, "Work", "<p>John Doe, Example Co.</p>").unwrap();
        s.set_signature_defaults(m.id, Some(sig), None).unwrap();
        s.save_identity(&crate::identities::Identity {
            id: 0,
            account_id: g.id,
            email: "john.doe+lists@example.com".into(),
            name: "John".into(),
            new_signature_id: Some(0),
            reply_signature_id: None,
            is_default: false,
        })
        .unwrap();
        s.set_tag(None, "Waiting on", "#ff9500").unwrap();
        s.set_remote_sender("news@example.com", true).unwrap();
        s.set_domain_rules(true).unwrap();
        // A shared mailbox, opened through the Microsoft account.
        let team = s.insert_shared_account("team@example.net", m.id, "outlook.office365.com", 993).unwrap().unwrap();
        s.set_account_nickname(team, Some("Team")).unwrap();
        // Watched, not worked in: no new-mail notifications, and silent.
        s.set_account_notifications(team, AccountNotifications { new_mail: false, details: true, sound: false, muted: true, dock_count: false }).unwrap();
        (s, dir)
    }

    fn ui() -> Map<String, Value> {
        json!({ "ui.theme": "dark", "ui.keyPreset": "thunderbird" }).as_object().unwrap().clone()
    }

    fn round_trip(file: &SettingsFile) -> SettingsFile {
        parse(&serde_json::to_vec(file).unwrap()).unwrap()
    }

    #[test]
    fn a_signature_taken_in_is_cleaned_as_one_typed_here() {
        let (to, dir) = store();
        let (from, from_dir) = johns();
        let mut file = export(&from, Map::new(), false, 0).unwrap();
        file.signatures[0].html = "<p>John</p><script>x()</script><form action=\"https://example.net\"><b onclick=\"x()\">Doe</b></form>".into();
        apply(&to, &file, &[], true).unwrap();
        let html = to.signatures().unwrap().signatures[0].html.clone();
        assert!(html.contains("John"), "{html}");
        assert!(["script", "form", "onclick"].iter().all(|x| !html.contains(x)), "{html}");
        for d in [dir, from_dir] {
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn servers_only_for_accounts_that_arent_gmail_or_microsoft_and_no_secrets() {
        let (s, _d) = johns();
        let file = export(&s, ui(), true, 1).unwrap();
        let by = |e: &str| file.accounts.iter().find(|a| a.email == e).unwrap();
        assert_eq!(by("john.doe@example.com").servers, None);
        assert_eq!(by("john@example.net").servers, None);
        assert_eq!(
            by("jd@example.org").servers,
            Some(Servers { imap_host: "mail.example.org".into(), imap_port: 993, smtp_host: Some("mail.example.org".into()), smtp_port: Some(587) })
        );
        assert_eq!(by("john.doe@example.com").sign_in, "google");
        assert_eq!(by("john@example.net").new_signature.as_deref(), Some("Work"));
        assert!(file.own_google_client, "said, not carried");
        let text = serde_json::to_string(&file).unwrap();
        assert!(!text.contains("password\":") && !text.contains("token") && !text.contains("secret"), "{text}");
    }

    #[test]
    fn a_new_install_gets_every_account_waiting_for_its_sign_in_and_the_rest() {
        let (s, _d) = johns();
        let file = round_trip(&export(&s, ui(), false, 1).unwrap());
        let (fresh, _d2) = store();
        let p = preview(&fresh, &file).unwrap();
        assert_eq!(p.accounts.iter().map(|a| (a.email.as_str(), a.new, a.sign_in.as_str())).collect::<Vec<_>>(), [
            ("john.doe@example.com", true, "Google sign-in"),
            ("john@example.net", true, "Microsoft sign-in"),
            ("jd@example.org", true, "Password"),
            ("team@example.net", true, "Microsoft sign-in"),
        ]);
        assert_eq!(p.accounts[2].servers.as_deref(), Some("mail.example.org:993, mail.example.org:587"));
        assert_eq!(p.accounts[3].opens_through.as_deref(), Some("john@example.net"));

        let done = apply(&fresh, &file, &all(&file), true).unwrap();
        assert_eq!(done.added.len(), 4);
        assert_eq!(done.ui, ui());
        let accounts = fresh.accounts().unwrap();
        let g = accounts.iter().find(|a| a.email == "john.doe@example.com").unwrap();
        assert_eq!((g.imap_host.as_str(), g.auth, g.nickname.as_deref(), g.mark_letter.as_deref()), ("imap.gmail.com", AuthKind::Google, Some("Home"), Some("H")));
        let m = accounts.iter().find(|a| a.email == "john@example.net").unwrap();
        assert_eq!(m.smtp_host.as_deref(), Some("smtp.office365.com"));
        let o = accounts.iter().find(|a| a.email == "jd@example.org").unwrap();
        assert_eq!((o.imap_host.as_str(), o.smtp_port), ("mail.example.org", Some(587)));
        assert!(fresh.keeps_attachments(o.id).unwrap());
        let team = accounts.iter().find(|a| a.email == "team@example.net").unwrap();
        assert_eq!((team.shared_of, team.nickname.as_deref()), (Some(m.id), Some("Team")), "under its account");
        assert_eq!(fresh.account_notifications(team.id).unwrap(), AccountNotifications { new_mail: false, details: true, sound: false, muted: true, dock_count: false });
        assert_eq!(fresh.account_notifications(g.id).unwrap(), AccountNotifications::default());
        // Set up the same: the file it makes is the one it took in.
        let again = export(&fresh, ui(), false, 1).unwrap();
        assert_eq!(again, file);
        // And the preview there: every account to overwrite, no servers shown.
        let p = preview(&fresh, &again).unwrap();
        assert!(p.accounts.iter().all(|a| !a.new && a.servers.is_none()), "{p:?}");
    }

    #[test]
    fn a_file_from_before_per_account_notifications_notifies_as_usual() {
        let (s, _d) = johns();
        let mut json = serde_json::to_value(export(&s, ui(), false, 1).unwrap()).unwrap();
        for a in json["accounts"].as_array_mut().unwrap() {
            a.as_object_mut().unwrap().remove("notifications").unwrap();
        }
        let file = parse(&serde_json::to_vec(&json).unwrap()).unwrap();
        assert!(file.accounts.iter().all(|a| a.notifications == AccountNotifications::default()));
    }

    #[test]
    fn a_microsoft_accounts_mail_goes_the_way_it_does_there() {
        let (from, dir) = johns();
        let m = from.insert_account("john@outlook.example", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        from.set_account_auth(m.id, AuthKind::Microsoft).unwrap();
        from.set_mail_graph(m.id, true).unwrap();
        let mut file = parse(&serde_json::to_vec(&export(&from, Map::new(), false, 1).unwrap()).unwrap()).unwrap();
        let says = |f: &SettingsFile| f.accounts.iter().map(|a| (a.email.clone(), a.mail_by_graph)).collect::<HashMap<_, _>>();
        let said = says(&file);
        assert_eq!(said["john@outlook.example"], Some(true));
        assert_eq!(said["john@example.net"], Some(false));
        for other in ["john.doe@example.com", "jd@example.org", "team@example.net"] {
            assert_eq!(said[other], None, "{other}");
        }
        let graph = |s: &Store| s.accounts().unwrap().into_iter().map(|a| (a.email, a.mail_graph)).collect::<HashMap<_, _>>();
        let (to, dir2) = store();
        apply(&to, &file, &all(&file), true).unwrap();
        let here = graph(&to);
        assert!(here["john@outlook.example"], "it signs in for Graph");
        assert!(["john@example.net", "john.doe@example.com", "jd@example.org", "team@example.net"].iter().all(|a| !here[*a]), "{here:?}");

        // A file from before it said so: a personal address as when it's added, a work one on IMAP.
        file.accounts.iter_mut().for_each(|a| a.mail_by_graph = None);
        let (to_old, dir3) = store();
        apply(&to_old, &file, &all(&file), true).unwrap();
        let here = graph(&to_old);
        assert!(here["john@outlook.example"]);
        assert!(!here["john@example.net"]);

        // One here already, signed in the same way, keeps its own way; one that signed in with a
        // password takes the file's, and back.
        let (used, dir4) = store();
        let a = used.insert_account("john@outlook.example", "John", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        used.set_account_auth(a.id, AuthKind::Microsoft).unwrap();
        used.set_smtp_server(a.id, Some(crate::oauth::microsoft_smtp("john@outlook.example"))).unwrap();
        apply(&used, &file, &all(&file), false).unwrap();
        assert!(!graph(&used)["john@outlook.example"], "Graph needs a sign-in it hasn't had");
        used.set_account_auth(a.id, AuthKind::Password).unwrap();
        apply(&used, &file, &all(&file), false).unwrap();
        assert!(graph(&used)["john@outlook.example"]);
        file.accounts.iter_mut().filter(|a| a.email == "john@outlook.example").for_each(|a| a.sign_in = "password".into());
        apply(&used, &file, &all(&file), false).unwrap();
        assert!(!graph(&used)["john@outlook.example"], "no Graph with a password");
        for d in [dir, dir2, dir3, dir4] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn contacts_connected_there_are_to_connect_again_unless_they_are_here() {
        let (from, dir) = johns();
        let id = |s: &Store, email: &str| s.accounts().unwrap().into_iter().find(|a| a.email == email).unwrap().id;
        from.set_google_link(id(&from, "john.doe@example.com"), "john.doe@example.com").unwrap();
        from.set_google_link(id(&from, "john@example.net"), "john@example.net").unwrap();
        let mut file = round_trip(&export(&from, Map::new(), false, 1).unwrap());
        let noted = |s: &Store, f: &SettingsFile| preview(s, f).unwrap().accounts.into_iter().map(|a| a.contacts).collect::<Vec<_>>();
        let (to, dir2) = store();
        let both = [Some(LinkKind::Google), Some(LinkKind::Outlook), None, None];
        assert_eq!(noted(&to, &file), both, "new accounts");
        // Importing connects nothing: that takes a sign-in of its own.
        apply(&to, &file, &all(&file), true).unwrap();
        assert!(to.google_links().unwrap().is_empty());
        assert_eq!(noted(&to, &file), both, "here, not connected");
        // Connected here: nothing to do, and an import leaves it connected.
        to.set_google_link(id(&to, "john@example.net"), "john@example.net").unwrap();
        assert_eq!(noted(&to, &file), [Some(LinkKind::Google), None, None, None]);
        apply(&to, &file, &all(&file), true).unwrap();
        assert_eq!(to.google_links().unwrap().len(), 1);

        // A kind from a later version is no reason to refuse the file; one from before says nothing.
        file.accounts[0].contacts = Some("other".into());
        file.accounts[1].contacts = None;
        let (fresh, dir3) = store();
        assert_eq!(noted(&fresh, &round_trip(&file)), [None, None, None, None]);
        assert!(!serde_json::to_string(&file.accounts[1]).unwrap().contains("contacts"));
        for d in [dir, dir2, dir3] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn ticked_becomes_the_files_and_unticked_stays_as_it_is() {
        let (s, _d) = johns();
        let file = export(&s, ui(), false, 1).unwrap();
        // This install: the Gmail account with another nickname and a send-as address of its
        // own, the signature with other text and one more, a tag, a picture rule and a forgotten
        // address the file doesn't have, and an account it doesn't have.
        let setup = || {
            let (here, d) = store();
            let g = here.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
            here.set_account_auth(g.id, AuthKind::Google).unwrap();
            here.set_account_nickname(g.id, Some("Personal")).unwrap();
            here.save_identity(&crate::identities::Identity {
                id: 0,
                account_id: g.id,
                email: "jd@example.com".into(),
                name: "J".into(),
                new_signature_id: None,
                reply_signature_id: None,
                is_default: false,
            })
            .unwrap();
            here.save_signature(None, "Work", "<p>Old</p>").unwrap();
            here.save_signature(None, "Short", "<p>J</p>").unwrap();
            here.set_tag(None, "Later", "#007aff").unwrap();
            here.set_remote_sender("@example.net", true).unwrap();
            here.forget_address("old@example.com").unwrap();
            here.insert_account("jane.doe@example.com", "Jane Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
            (here, d)
        };
        let nick = |st: &Store| st.accounts().unwrap().into_iter().find(|a| a.email == "john.doe@example.com").unwrap().nickname;
        let sends_as = |st: &Store| st.identities().unwrap().into_iter().map(|i| i.email).collect::<Vec<_>>();
        let sig_names = |st: &Store| st.signatures().unwrap().signatures.into_iter().map(|s| s.name).collect::<Vec<_>>();

        // Nothing ticked: nothing changes.
        let (here, _d2) = setup();
        let p = preview(&here, &file).unwrap();
        assert_eq!(p.accounts.iter().map(|a| a.new).collect::<Vec<_>>(), [false, true, true, true]);
        assert!(p.accounts[0].notes.is_empty(), "the same servers and sign-in: {p:?}");
        let tags_before = here.tags().unwrap();
        let done = apply(&here, &file, &[], false).unwrap();
        assert_eq!(done, Applied::default());
        assert_eq!(nick(&here).as_deref(), Some("Personal"));
        assert_eq!(sends_as(&here), ["jd@example.com"]);
        assert_eq!(sig_names(&here), ["Work", "Short"]);
        assert_eq!(here.tags().unwrap(), tags_before);
        assert_eq!(here.remote_senders().unwrap(), ["@example.net"]);
        assert_eq!(here.forgotten_addresses().unwrap(), ["old@example.com"]);
        assert_eq!(here.accounts().unwrap().len(), 2);
        assert!(!here.domain_rules().unwrap());

        // The settings, not the accounts: the file's, what it hasn't removed; the account as it was.
        let done = apply(&here, &file, &[], true).unwrap();
        assert_eq!(done.ui, ui());
        assert_eq!(nick(&here).as_deref(), Some("Personal"));
        assert_eq!(sig_names(&here), ["Work"]);
        assert_eq!(here.signatures().unwrap().signatures[0].html, "<p>John Doe, Example Co.</p>");
        let tag_names = |st: &Store| st.tags().unwrap().into_iter().filter(|t| t.defined).map(|t| t.name).collect::<Vec<_>>();
        assert_eq!(tag_names(&here), tag_names(&s));
        assert_eq!(here.remote_senders().unwrap(), ["news@example.com"]);
        assert!(here.forgotten_addresses().unwrap().is_empty());
        assert!(here.domain_rules().unwrap());

        // Everything: the account overwritten, its send-as addresses the file's; Jane's account stays.
        let (here, _d3) = setup();
        apply(&here, &file, &all(&file), true).unwrap();
        assert_eq!(nick(&here).as_deref(), Some("Home"));
        assert_eq!(sends_as(&here), ["john.doe+lists@example.com"]);
        assert!(here.accounts().unwrap().iter().any(|a| a.email == "jane.doe@example.com"));
        assert_eq!(here.accounts().unwrap().len(), 5);
    }

    #[test]
    fn an_account_overwritten_takes_the_files_servers_and_sign_in_its_mail_synced_again_only_from_another_host() {
        let (s, _d) = johns();
        let file = export(&s, Map::new(), false, 1).unwrap();
        let (here, _d2) = store();
        // The same host without its outgoing server; another host; another way to sign in.
        let o = here.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        let m = here.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        let g = here.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        here.set_account_auth(g.id, AuthKind::Google).unwrap();
        let inbox = |st: &Store, id| {
            let lf = ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(crate::model::FolderRole::Inbox), selectable: true };
            st.sync_folder_list(id, &[lf]).unwrap();
            let f = st.folders(id).unwrap()[0].id;
            st.set_folder_sync_state(f, &crate::store::FolderSyncState { uidvalidity: 7, top_uid: 40, ..Default::default() }).unwrap();
            f
        };
        let o_inbox = inbox(&here, o.id);

        let p = preview(&here, &file).unwrap();
        let notes = |email: &str| p.accounts.iter().find(|a| a.email == email).unwrap().notes.clone();
        assert_eq!(notes("jd@example.org"), ["Servers: mail.example.org:993, mail.example.org:587"]);
        assert_eq!(notes("john@example.net"), ["It signs in another way (Microsoft sign-in): asks for it again"]);
        assert!(notes("john.doe@example.com").is_empty());
        let mut changing = reconnecting(&here, &file, &all(&file)).unwrap();
        changing.sort();
        assert_eq!(changing, [o.id, m.id]);
        assert_eq!(reconnecting(&here, &file, &[]).unwrap(), Vec::<i64>::new(), "unticked: as it is");

        apply(&here, &file, &all(&file), false).unwrap();
        let acc = |id| here.accounts().unwrap().into_iter().find(|a| a.id == id).unwrap();
        assert_eq!((acc(o.id).smtp_host.as_deref(), acc(o.id).smtp_port), (Some("mail.example.org"), Some(587)));
        assert_eq!(here.folder_sync_state(o_inbox).unwrap().uidvalidity, 7, "the same host: its mail stays synced");
        assert_eq!((acc(m.id).auth, acc(m.id).smtp_host.as_deref()), (AuthKind::Microsoft, Some("smtp.office365.com")));

        // Another host: every folder synced again.
        here.set_imap_server(o.id, "old.example.org", 993).unwrap();
        let o_inbox = inbox(&here, o.id);
        let p = preview(&here, &file).unwrap();
        assert_eq!(p.accounts.iter().find(|a| a.email == "jd@example.org").unwrap().notes, ["Its mail is downloaded again, from mail.example.org:993, mail.example.org:587"]);
        apply(&here, &file, &["jd@example.org".into()], false).unwrap();
        assert_eq!(acc(o.id).imap_host, "mail.example.org");
        assert_eq!(here.folder_sync_state(o_inbox).unwrap().uidvalidity, 0);
    }

    #[test]
    fn an_account_unticked_in_the_preview_isnt_added_and_the_summary_names_them_all() {
        let (s, _d) = johns();
        let file = export(&s, Map::new(), false, 1).unwrap();
        let sum = summary(&file);
        assert_eq!(sum.accounts, ["john.doe@example.com", "john@example.net", "jd@example.org", "team@example.net"]);
        // (The tags: the standard ones every install has, and John's.)
        let tags = s.tags().unwrap().into_iter().filter(|t| t.defined).count();
        assert_eq!((sum.signatures, sum.tags, sum.picture_rules), (1, tags, 1));
        let (fresh, _d2) = store();
        // The Microsoft account unticked: its shared mailbox can't come without it.
        let ticked = ["JOHN.DOE@example.com".to_string(), "jd@example.org".to_string(), "team@example.net".to_string()];
        let done = apply(&fresh, &file, &ticked, true).unwrap();
        assert_eq!(done.added.len(), 2);
        let here: Vec<String> = fresh.accounts().unwrap().into_iter().map(|a| a.email).collect();
        assert!(!here.contains(&"john@example.net".to_string()) && !here.contains(&"team@example.net".to_string()), "{here:?}");
    }

    #[test]
    fn a_shared_mailbox_here_is_overwritten_without_reconnecting_and_one_without_its_account_is_refused() {
        let (s, _d) = johns();
        let file = export(&s, Map::new(), false, 1).unwrap();
        let (here, _d2) = store();
        let m = here.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        here.set_account_auth(m.id, AuthKind::Microsoft).unwrap();
        here.set_smtp_server(m.id, Some(crate::oauth::microsoft_smtp("john@example.net"))).unwrap();
        let team = here.insert_shared_account("team@example.net", m.id, "outlook.office365.com", 993).unwrap().unwrap();
        let p = preview(&here, &file).unwrap();
        let t = p.accounts.iter().find(|a| a.email == "team@example.net").unwrap();
        assert!(!t.new && t.notes.is_empty(), "{t:?}");
        assert_eq!(reconnecting(&here, &file, &all(&file)).unwrap(), Vec::<i64>::new(), "it opens as its account does");
        apply(&here, &file, &["team@example.net".into()], false).unwrap();
        let after = here.accounts().unwrap().into_iter().find(|a| a.id == team).unwrap();
        assert_eq!((after.nickname.as_deref(), after.shared_of), (Some("Team"), Some(m.id)));

        let mut bad = file.clone();
        bad.accounts.retain(|a| a.email != "john@example.net");
        let e = parse(&serde_json::to_vec(&bad).unwrap()).unwrap_err().to_string();
        assert!(e.contains("doesn't say which Microsoft account opens it"), "{e}");
    }

    #[test]
    fn files_made_to_send_go_after_a_week() {
        let (_s, dir) = store();
        let sent = dir.join("settings");
        let now = 100 * 24 * 3600 * 1000;
        for name in [(now - KEEP_MS - 1).to_string(), (now - 1000).to_string(), "notes".into()] {
            std::fs::create_dir_all(sent.join(&name)).unwrap();
            std::fs::write(sent.join(&name).join(FILE_NAME), "{}").unwrap();
        }
        remove_old(&sent, now);
        let mut left: Vec<String> = std::fs::read_dir(&sent).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, [(now - 1000).to_string(), "notes".into()]);
    }

    #[test]
    fn a_file_from_a_newer_version_or_not_ours_or_without_a_server_is_refused() {
        let (s, _d) = johns();
        let mut file = export(&s, Map::new(), false, 1).unwrap();
        file.version = VERSION + 1;
        let e = parse(&serde_json::to_vec(&file).unwrap()).unwrap_err().to_string();
        assert!(e.contains("newer version of Email"), "{e}");
        assert!(parse(br#"{"format":"something-else","version":1,"app":"1","made":0}"#).is_err());
        assert!(parse(b"not json").unwrap_err().to_string().contains("can't be read"));
        let mut file = export(&s, Map::new(), false, 1).unwrap();
        file.accounts.iter_mut().find(|a| a.provider == "imap").unwrap().servers = None;
        let e = parse(&serde_json::to_vec(&file).unwrap()).unwrap_err().to_string();
        assert!(e.contains("has no mail server"), "{e}");
    }
}
