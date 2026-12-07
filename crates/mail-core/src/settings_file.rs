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

use crate::model::{Account, AuthKind, Provider};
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

/// What importing a file would do, for the user to confirm.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub made: i64,
    pub app: String,
    /// Accounts to add, each to sign in to.
    pub add: Vec<NewAccount>,
    /// Accounts already here whose settings differ: what "Use these" would change.
    pub changes: Vec<AccountChanges>,
    /// App-wide settings that differ: what "Use these" would change.
    pub app_changes: Vec<Change>,
    /// The window's options (their keys) that differ; it names them.
    pub ui_changes: Vec<String>,
    /// Added either way (nothing here is replaced or removed): "2 signatures", "5 picture rules"…
    pub additions: Vec<String>,
    pub own_google_client: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NewAccount {
    pub email: String,
    /// "Password", "Microsoft sign-in", "Google sign-in".
    pub sign_in: String,
    /// "imap.example.com:993, smtp.example.com:465": shown in full, as a file from someone
    /// else could point an account at their server.
    pub servers: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountChanges {
    pub email: String,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub what: String,
    pub here: String,
    pub file: String,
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
    let sigs = store.signatures()?;
    let sig_name: HashMap<i64, String> = sigs.signatures.iter().map(|s| (s.id, s.name.clone())).collect();
    let name_of = |id: Option<i64>| id.and_then(|id| sig_name.get(&id).cloned());
    let identities = store.identities()?;
    let mut accounts = Vec::new();
    // Shared mailboxes open with another account's sign-in: not carried yet.
    for a in store.accounts()?.into_iter().filter(|a| a.shared_of.is_none()) {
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
            sender_name: a.display_name.clone(),
            nickname: a.nickname.clone(),
            mark_letter: a.mark_letter.clone(),
            mark_color: a.mark_color.clone(),
            offline: store.keeps_attachments(a.id)?,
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
        signatures: sigs.signatures.into_iter().map(|s| SignatureSettings { name: s.name, html: s.html }).collect(),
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
        if !a.email.contains('@') {
            bail!("This settings file has an account without an address (\"{}\").", a.email);
        }
        parse_auth(&a.sign_in)?;
        if Provider::parse(&a.provider) == Provider::Imap {
            match &a.servers {
                Some(s) if !s.imap_host.trim().is_empty() && s.imap_port != 0 => {}
                _ => bail!("The account {} in this settings file has no mail server.", a.email),
            }
        }
    }
    Ok(file)
}

fn local_account<'a>(accounts: &'a [Account], email: &str) -> Option<&'a Account> {
    accounts.iter().find(|a| a.email.eq_ignore_ascii_case(email))
}

fn shown(v: &Option<String>) -> String {
    v.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "(none)".into())
}

fn servers_shown(s: &Servers) -> String {
    let mut out = format!("{}:{}", s.imap_host, s.imap_port);
    if let Some(h) = &s.smtp_host {
        out.push_str(&format!(", {h}:{}", s.smtp_port.unwrap_or(465)));
    }
    out
}

/// What importing `file` here would do, with the window's options as they are (`ui_now`).
pub fn preview(store: &Store, file: &SettingsFile, ui_now: &Map<String, Value>) -> Result<Preview> {
    let here = export(store, ui_now.clone(), false, 0)?;
    let accounts = store.accounts()?;
    let mut p = Preview { made: file.made, app: file.app.clone(), own_google_client: file.own_google_client, ..Default::default() };
    for a in &file.accounts {
        let Some(local) = local_account(&accounts, &a.email) else {
            p.add.push(NewAccount { email: a.email.clone(), sign_in: sign_in_label(&a.provider, &a.sign_in), servers: a.servers.as_ref().map(servers_shown) });
            continue;
        };
        let Some(mine) = here.accounts.iter().find(|h| h.email.eq_ignore_ascii_case(&local.email)) else { continue };
        let mut changes = Vec::new();
        let mut differ = |what: &str, here: String, file: String| {
            if here != file {
                changes.push(Change { what: what.into(), here, file });
            }
        };
        differ("Sender name", mine.sender_name.clone(), a.sender_name.clone());
        differ("Nickname", shown(&mine.nickname), shown(&a.nickname));
        differ("Marker letter", shown(&mine.mark_letter), shown(&a.mark_letter));
        differ("Marker color", shown(&mine.mark_color), shown(&a.mark_color));
        differ("Offline", on_off(mine.offline), on_off(a.offline));
        differ("Signature for new messages", shown(&mine.new_signature), shown(&a.new_signature));
        differ("Signature for replies", shown(&mine.reply_signature), shown(&a.reply_signature));
        let added: Vec<&str> = a
            .send_as
            .iter()
            .filter(|s| !mine.send_as.iter().any(|m| m.email.eq_ignore_ascii_case(&s.email)))
            .map(|s| s.email.as_str())
            .collect();
        if !added.is_empty() {
            p.additions.push(format!("Send-as addresses for {}: {}", a.email, added.join(", ")));
        }
        if !changes.is_empty() {
            p.changes.push(AccountChanges { email: a.email.clone(), changes });
        }
    }
    // Signatures: by name; one missing here is added either way, one that differs is a change.
    let new_sigs = file.signatures.iter().filter(|s| !here.signatures.iter().any(|h| h.name == s.name)).count();
    if new_sigs > 0 {
        p.additions.push(count(new_sigs, "signature"));
    }
    for s in &file.signatures {
        if here.signatures.iter().any(|h| h.name == s.name && h.html != s.html) {
            p.app_changes.push(Change { what: format!("Signature \"{}\"", s.name), here: "as it is here".into(), file: "as in the file".into() });
        }
    }
    let new_tags = file.tags.iter().filter(|t| !here.tags.iter().any(|h| h.keyword == t.keyword)).count();
    if new_tags > 0 {
        p.additions.push(count(new_tags, "tag"));
    }
    for t in &file.tags {
        if let Some(h) = here.tags.iter().find(|h| h.keyword == t.keyword && (h.name != t.name || h.color != t.color)) {
            p.app_changes.push(Change { what: format!("Tag {}", h.name), here: format!("{} {}", h.name, h.color), file: format!("{} {}", t.name, t.color) });
        }
    }
    let new_rules = file.picture_rules.iter().filter(|r| !here.picture_rules.contains(r)).count();
    if new_rules > 0 {
        p.additions.push(count(new_rules, "picture rule"));
    }
    let new_forgotten = file.forgotten_addresses.iter().filter(|r| !here.forgotten_addresses.contains(r)).count();
    if new_forgotten > 0 {
        p.additions.push(count(new_forgotten, "forgotten address"));
    }
    for (key, label) in [("domain_rules", "Rules for everyone at a domain"), ("http_pictures", "Pictures over plain http"), ("attachment_search", "Search inside attachments")] {
        if let (Some(&f), Some(&h)) = (file.choices.get(key), here.choices.get(key)) {
            if f != h {
                p.app_changes.push(Change { what: label.into(), here: on_off(h), file: on_off(f) });
            }
        }
    }
    p.ui_changes = file.ui.iter().filter(|(k, v)| ui_now.get(*k) != Some(*v)).map(|(k, _)| k.clone()).collect();
    Ok(p)
}

fn on_off(b: bool) -> String {
    if b { "On" } else { "Off" }.into()
}

fn count(n: usize, what: &str) -> String {
    if n == 1 { format!("1 {what}") } else { format!("{n} {what}s") }
}

/// Take `file` in. Nothing is removed. Accounts not here are added; those here keep their
/// settings with `keep_accounts`, else take the file's (send-as addresses missing here are
/// added either way). Likewise app-wide with `keep_app`: signatures, tags, picture rules and
/// forgotten addresses missing here are added either way; with it, nothing here changes.
pub fn apply(store: &Store, file: &SettingsFile, keep_accounts: bool, keep_app: bool, ui_now: &Map<String, Value>) -> Result<Applied> {
    let mut applied = Applied::default();

    // Signatures first: accounts and send-as addresses name them.
    let local = store.signatures()?;
    for s in &file.signatures {
        match local.signatures.iter().find(|l| l.name == s.name) {
            None => {
                store.save_signature(None, &s.name, &s.html)?;
            }
            Some(l) if !keep_app && l.html != s.html => {
                store.save_signature(Some(l.id), &s.name, &s.html)?;
            }
            Some(_) => {}
        }
    }
    let sigs = store.signatures()?.signatures;
    let sig_id = |name: &Option<String>| name.as_ref().and_then(|n| sigs.iter().find(|s| &s.name == n).map(|s| s.id));
    // A send-as address's choice: None, the account's; "", none (0); else that one.
    let sig_choice = |name: &Option<String>| match name.as_deref() {
        None => None,
        Some("") => Some(0),
        Some(_) => sig_id(name),
    };

    let tags = store.tags()?;
    for t in &file.tags {
        let here = tags.iter().find(|h| h.keyword == t.keyword && h.defined);
        if here.is_none() || !keep_app {
            store.set_tag(Some(&t.keyword), &t.name, &t.color)?;
        }
    }
    for r in &file.picture_rules {
        store.set_remote_sender(r, true)?;
    }
    for a in &file.forgotten_addresses {
        store.forget_address(a)?;
    }
    if !keep_app {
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
    }

    let accounts = store.accounts()?;
    let identities = store.identities()?;
    for a in &file.accounts {
        let (id, fresh) = match local_account(&accounts, &a.email) {
            Some(l) => (l.id, false),
            None => {
                let provider = Provider::parse(&a.provider);
                let auth = parse_auth(&a.sign_in)?;
                let (host, port) = match (provider, &a.servers) {
                    (Provider::Gmail, _) => ("imap.gmail.com".to_string(), 993),
                    (Provider::Outlook, _) => ("outlook.office365.com".to_string(), 993),
                    (Provider::Imap, Some(s)) => (s.imap_host.clone(), s.imap_port),
                    (Provider::Imap, None) => bail!("The account {} in this settings file has no mail server.", a.email),
                };
                let added = store.insert_account(&a.email, &a.sender_name, provider, &host, port)?;
                store.set_account_auth(added.id, auth)?;
                match (provider, auth, &a.servers) {
                    (Provider::Outlook, AuthKind::Microsoft, _) => store.set_smtp_server(added.id, Some(crate::oauth::microsoft_smtp(&a.email)))?,
                    (Provider::Imap, _, Some(Servers { smtp_host: Some(h), smtp_port, .. })) => store.set_smtp_server(added.id, Some((h.as_str(), smtp_port.unwrap_or(465))))?,
                    _ => {}
                }
                applied.added.push(added.id);
                (added.id, true)
            }
        };
        if fresh || !keep_accounts {
            store.set_display_name(id, &a.sender_name)?;
            store.set_account_nickname(id, a.nickname.as_deref())?;
            store.set_account_mark(id, a.mark_letter.as_deref(), a.mark_color.as_deref())?;
            store.set_keep_attachments(id, a.offline)?;
            store.set_signature_defaults(id, sig_id(&a.new_signature), sig_id(&a.reply_signature))?;
        }
        for s in &a.send_as {
            let here = identities.iter().find(|i| i.account_id == id && i.email.eq_ignore_ascii_case(&s.email));
            if here.is_some() && keep_accounts && !fresh {
                continue;
            }
            store.save_identity(&crate::identities::Identity {
                id: here.map(|i| i.id).unwrap_or(0),
                account_id: id,
                email: s.email.clone(),
                name: s.name.clone(),
                new_signature_id: sig_choice(&s.new_signature),
                reply_signature_id: sig_choice(&s.reply_signature),
                is_default: s.is_default,
            })?;
        }
    }

    applied.ui = file
        .ui
        .iter()
        .filter(|(k, _)| !keep_app || !ui_now.contains_key(*k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A store of its own in the temp folder (each call a new one).
    fn store() -> (Store, std::path::PathBuf) {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("mail-core-settings-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        (Store::open(&dir).unwrap(), dir)
    }

    /// John's setup: a Gmail account, a Microsoft one and one on his own server, a signature,
    /// a send-as address, a tag, a picture rule and his theme.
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
        (s, dir)
    }

    fn ui() -> Map<String, Value> {
        json!({ "ui.theme": "dark", "ui.keyPreset": "thunderbird" }).as_object().unwrap().clone()
    }

    fn round_trip(file: &SettingsFile) -> SettingsFile {
        parse(&serde_json::to_vec(file).unwrap()).unwrap()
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
        let p = preview(&fresh, &file, &Map::new()).unwrap();
        assert_eq!(p.add.iter().map(|a| (a.email.as_str(), a.sign_in.as_str())).collect::<Vec<_>>(), [
            ("john.doe@example.com", "Google sign-in"),
            ("john@example.net", "Microsoft sign-in"),
            ("jd@example.org", "Password"),
        ]);
        assert_eq!(p.add[2].servers.as_deref(), Some("mail.example.org:993, mail.example.org:587"));
        assert!(p.changes.is_empty());
        // The defaults here are choices too: the file's differ.
        assert_eq!(p.app_changes, [Change { what: "Rules for everyone at a domain".into(), here: "Off".into(), file: "On".into() }]);

        let done = apply(&fresh, &file, true, false, &Map::new()).unwrap();
        assert_eq!(done.added.len(), 3);
        assert_eq!(done.ui, ui(), "the window's options, none set there yet");
        let accounts = fresh.accounts().unwrap();
        let g = accounts.iter().find(|a| a.email == "john.doe@example.com").unwrap();
        assert_eq!((g.imap_host.as_str(), g.auth, g.nickname.as_deref(), g.mark_letter.as_deref()), ("imap.gmail.com", AuthKind::Google, Some("Home"), Some("H")));
        let m = accounts.iter().find(|a| a.email == "john@example.net").unwrap();
        assert_eq!(m.smtp_host.as_deref(), Some("smtp.office365.com"));
        let o = accounts.iter().find(|a| a.email == "jd@example.org").unwrap();
        assert_eq!((o.imap_host.as_str(), o.smtp_port), ("mail.example.org", Some(587)));
        assert!(fresh.keeps_attachments(o.id).unwrap());
        // The same again here: nothing left to add or change.
        let again = export(&fresh, ui(), false, 1).unwrap();
        let p = preview(&fresh, &again, &ui()).unwrap();
        assert_eq!(p, Preview { made: 1, app: again.app.clone(), ..Default::default() });
        assert_eq!(fresh.identities().unwrap()[0].new_signature_id, Some(0), "send as: no signature, as there");
        assert!(fresh.domain_rules().unwrap());
        assert_eq!(fresh.remote_senders().unwrap(), ["news@example.com"]);
    }

    #[test]
    fn keep_what_is_here_or_use_the_files_and_nothing_is_removed() {
        let (s, _d) = johns();
        let file = export(&s, ui(), false, 1).unwrap();
        // This install: the Gmail account with another nickname, its own signature text and
        // an account the file doesn't have.
        let (here, _d2) = store();
        let g = here.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        here.set_account_auth(g.id, AuthKind::Google).unwrap();
        here.set_account_nickname(g.id, Some("Personal")).unwrap();
        here.save_signature(None, "Work", "<p>Old</p>").unwrap();
        here.insert_account("jane.doe@example.com", "Jane Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let mine = json!({ "ui.theme": "light" }).as_object().unwrap().clone();

        let p = preview(&here, &file, &mine).unwrap();
        let gmail = p.changes.iter().find(|c| c.email == "john.doe@example.com").unwrap();
        assert!(gmail.changes.contains(&Change { what: "Nickname".into(), here: "Personal".into(), file: "Home".into() }), "{gmail:?}");
        assert_eq!(p.app_changes.iter().map(|c| c.what.as_str()).collect::<Vec<_>>(), ["Signature \"Work\"", "Rules for everyone at a domain"]);
        assert_eq!(p.ui_changes, ["ui.keyPreset", "ui.theme"]);

        // Keep what's here: the nickname, the signature and the theme stay; what's missing comes.
        let done = apply(&here, &file, true, true, &mine).unwrap();
        assert_eq!(done.ui, json!({ "ui.keyPreset": "thunderbird" }).as_object().unwrap().clone());
        let nick = |st: &Store| st.accounts().unwrap().into_iter().find(|a| a.email == "john.doe@example.com").unwrap().nickname;
        assert_eq!(nick(&here).as_deref(), Some("Personal"));
        assert_eq!(here.signatures().unwrap().signatures[0].html, "<p>Old</p>");
        assert_eq!(here.identities().unwrap().len(), 1, "its send-as address, missing here, added");
        assert!(!here.domain_rules().unwrap());
        // Use these: the file's.
        let done = apply(&here, &file, false, false, &mine).unwrap();
        assert_eq!(done.ui, ui());
        assert_eq!(nick(&here).as_deref(), Some("Home"));
        assert_eq!(here.signatures().unwrap().signatures.len(), 1, "replaced by name, not added again");
        assert_eq!(here.signatures().unwrap().signatures[0].html, "<p>John Doe, Example Co.</p>");
        assert!(here.domain_rules().unwrap());
        // Nothing removed: Jane's account is still here.
        assert!(here.accounts().unwrap().iter().any(|a| a.email == "jane.doe@example.com"));
        assert_eq!(here.accounts().unwrap().len(), 4);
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
