//! Mail core: local store, IMAP sync engine and MIME rendering, independent of any UI.

pub mod imap;
pub mod invite;
pub mod actions;
pub mod addressbook;
pub mod ai;
pub mod directory;
pub mod file_message;
pub mod gcontacts;
pub mod icons;
pub mod identities;
pub mod mcp;
pub mod compose;
pub mod contacts;
pub mod graph;
pub mod mime;
pub mod net;
pub mod oauth;
pub mod ocontacts;
pub mod model;
pub mod partial;
pub mod pdf_helper;
pub mod search;
pub mod settings_file;
pub mod settings_sync;
pub mod settings_turn;
pub mod signatures;
pub mod smtp;
pub mod sort;
pub mod store;
pub mod sync;
pub mod tags;
pub mod trackers;
pub mod unsubscribe;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow, bail};
use tokio::sync::broadcast;

use crate::imap::{Credentials, ServerConfig};
use crate::model::*;
use crate::store::Store;
use crate::sync::{AccountSync, HeaderSync, SyncOptions};

const KEYRING_SERVICE: &str = "dev.mail-client.imap";
/// The one keychain item holding every secret (a JSON object, name → secret). macOS asks
/// whether the app may read an item once per item for each new build of the app; one item, one
/// question.
const VAULT_SERVICE: &str = "dev.mail-client";
const VAULT_NAME: &str = "secrets";

/// Where account secrets live.
pub enum Secrets {
    /// OS keychain (macOS Keychain, Secret Service on Linux): one item for all of them, read
    /// once and kept in memory. Secrets saved by earlier versions (an item each, under
    /// `KEYRING_SERVICE`) move into it as they're first read; those items stay, for older builds.
    Keyring(Mutex<Vault>),
    /// In-memory only; for tests and benchmarks.
    Memory(Mutex<HashMap<String, String>>),
}

/// The keychain item's state in this copy of the app.
pub struct Vault {
    /// The secrets as last read or saved.
    cache: Option<HashMap<String, String>>,
    /// A file in the data folder saying the item exists (made once it's been read or saved).
    /// Without it, an item that isn't there means none yet; with it, the keychain isn't
    /// answering (locked at login, not started yet), and nothing may be saved over it.
    marker: PathBuf,
    /// The first read has been waited for (a keychain unlocked just after the app starts).
    waited: bool,
}

/// How long the first read waits for a keychain that isn't answering yet: the app can start
/// at login a moment before the keychain is unlocked.
const VAULT_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
const VAULT_MARKER: &str = "keychain-vault";

impl Vault {
    /// The item as it's in the keychain now (`vault_waited`), the marker made once it's there.
    fn fresh(&mut self) -> Result<Option<HashMap<String, String>>> {
        let known = self.marker.exists();
        let wait = if self.waited { std::time::Duration::ZERO } else { VAULT_WAIT };
        let got = vault_waited(known, wait, vault_read);
        self.waited = true;
        if matches!(got, Ok(Some(_))) && !known {
            self.mark();
        }
        got
    }

    fn mark(&self) {
        let note = "The app's secrets are in the system keychain (item \"secrets\" of dev.mail-client).\n\
            While this file is here, a keychain that doesn't show that item is taken as locked, and\n\
            nothing is saved over it. Delete this file only if the item was removed on purpose.\n";
        if let Err(e) = std::fs::write(&self.marker, note) {
            tracing::warn!("keychain: couldn't note that the app's item exists: {e}");
        }
    }

    /// The secrets, read from the keychain the first time.
    fn loaded(&mut self) -> Result<&mut HashMap<String, String>> {
        if self.cache.is_none() {
            self.cache = Some(self.fresh()?.unwrap_or_default());
        }
        Ok(self.cache.as_mut().unwrap())
    }

    /// Save `map` as the whole item, noting that it exists.
    fn save(&mut self, map: HashMap<String, String>) -> Result<()> {
        vault_save(&map)?;
        if !self.marker.exists() {
            self.mark();
        }
        self.cache = Some(map);
        Ok(())
    }
}

/// The item read with `read`, waiting up to `wait` while it doesn't answer: an error, or no item
/// though one is `known` to exist. Still so after that: an error, never "no item", so that
/// nothing is saved over the real one when the keychain comes back.
fn vault_waited(
    known: bool,
    wait: std::time::Duration,
    mut read: impl FnMut() -> Result<Option<HashMap<String, String>>>,
) -> Result<Option<HashMap<String, String>>> {
    let start = std::time::Instant::now();
    loop {
        let got = read();
        let answered = match &got {
            Ok(Some(_)) => true,
            Ok(None) => !known,
            Err(_) => false,
        };
        if answered {
            return got;
        }
        if start.elapsed() >= wait {
            return match got {
                Err(e) => Err(e),
                _ => Err(anyhow!(
                    "The system keychain is locked or not answering: the app's item with your passwords can't be read. Unlock the keychain, then try again."
                )),
            };
        }
        std::thread::sleep(std::time::Duration::from_millis(500).min(wait));
    }
}

/// The app's item read again once an older item has been read (so the keychain answers), when
/// it hadn't shown before: still none means it was never made (true: start it from nothing),
/// not a locked one.
fn vault_after_older_read(read: Result<Option<HashMap<String, String>>>) -> (Result<Option<HashMap<String, String>>>, bool) {
    match read {
        Ok(None) => (Ok(None), true),
        other => (other, false),
    }
}

fn vault_entry() -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(VAULT_SERVICE, VAULT_NAME)?)
}

/// Windows' Credential Manager keeps at most 2,560 bytes (1,280 UTF-16 characters) in an item,
/// less than a couple of Microsoft refresh tokens: there the vault goes in pieces of this many
/// characters. Elsewhere it's one item.
const VAULT_CHUNK: usize = if cfg!(windows) { 1000 } else { usize::MAX };
/// In the main item when the vault is in pieces: how many follow (`secrets.1` …).
const VAULT_PARTS: &str = "#vault-parts";

fn vault_part(i: usize) -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(VAULT_SERVICE, &format!("{VAULT_NAME}.{i}"))?)
}

/// What to store for the vault's JSON: the JSON itself when it fits in `chunk` characters, else
/// a marker saying how many parts there are, then the parts.
fn vault_pieces(json: &str, chunk: usize) -> Vec<String> {
    if json.chars().count() <= chunk {
        return vec![json.to_string()];
    }
    let chars: Vec<char> = json.chars().collect();
    let parts: Vec<String> = chars.chunks(chunk).map(|c| c.iter().collect()).collect();
    let mut out = vec![format!("{{\"{VAULT_PARTS}\":{}}}", parts.len())];
    out.extend(parts);
    out
}

/// The vault's JSON from its main item, with the parts it names (`part(i)`, from 1).
fn vault_join(first: &str, mut part: impl FnMut(usize) -> Result<String>) -> Result<String> {
    let v: serde_json::Value = serde_json::from_str(first).context("reading the app's keychain item")?;
    let Some(n) = v.get(VAULT_PARTS).and_then(serde_json::Value::as_u64) else {
        return Ok(first.to_string());
    };
    let mut json = String::new();
    for i in 1..=n as usize {
        json.push_str(&part(i)?);
    }
    Ok(json)
}

/// The vault as it's in the keychain now: None when there's no item yet.
fn vault_read() -> Result<Option<HashMap<String, String>>> {
    match vault_entry()?.get_password() {
        Ok(first) => {
            let json = vault_join(&first, |i| {
                vault_part(i)?.get_password().with_context(|| format!("reading part {i} of the app's keychain item"))
            })?;
            Ok(Some(serde_json::from_str(&json).context("reading the app's keychain item")?))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(anyhow::Error::new(e).context("reading the app's secrets from the system keychain")),
    }
}

/// What to save when one secret changes: the vault as just read from the keychain (`fresh`,
/// with whatever another copy of the app saved meanwhile), with only that change. Never the copy
/// kept in memory (`cached`) as a whole: an old or incomplete one would erase the others. No
/// item at all while this copy knew of secrets is taken for a keychain that didn't answer
/// properly (locked, restarting): refused, rather than saved over as empty.
fn vault_updated(
    cached: Option<&HashMap<String, String>>,
    fresh: Result<Option<HashMap<String, String>>>,
    change: impl FnOnce(&mut HashMap<String, String>) -> bool,
) -> Result<Option<HashMap<String, String>>> {
    let mut map = match fresh? {
        Some(m) => m,
        None if cached.is_some_and(|c| !c.is_empty()) => bail!("The app's keychain item couldn't be read (is the keychain locked?); nothing was saved."),
        None => HashMap::new(),
    };
    Ok(change(&mut map).then_some(map))
}

fn vault_save(map: &HashMap<String, String>) -> Result<()> {
    let pieces = vault_pieces(&serde_json::to_string(map)?, VAULT_CHUNK);
    // The parts first, the item naming them last.
    for (i, p) in pieces.iter().enumerate().skip(1) {
        vault_part(i)?.set_password(p).context("saving to the system keychain")?;
    }
    vault_entry()?.set_password(&pieces[0]).context("saving to the system keychain")?;
    // Parts left over from a longer vault (only where it's split at all).
    if VAULT_CHUNK != usize::MAX {
        let mut i = pieces.len().max(1);
        while let Ok(e) = vault_part(i) {
            if e.delete_credential().is_err() {
                break;
            }
            i += 1;
        }
    }
    Ok(())
}

impl Secrets {
    pub fn memory() -> Secrets {
        Secrets::Memory(Mutex::new(HashMap::new()))
    }

    /// The keychain item is known to exist (there are accounts): see `Vault::marker`.
    fn note_existing(&self) {
        if let Secrets::Keyring(vault) = self {
            let vault = vault.lock().unwrap();
            if !vault.marker.exists() {
                vault.mark();
            }
        }
    }

    /// The OS keychain, for the app whose data folder is `data_dir` (where it notes that its
    /// keychain item exists).
    pub fn keyring(data_dir: &Path) -> Secrets {
        Secrets::Keyring(Mutex::new(Vault { cache: None, marker: data_dir.join(VAULT_MARKER), waited: false }))
    }

    fn set(&self, email: &str, password: &str) -> Result<()> {
        match self {
            Secrets::Keyring(vault) => {
                let mut vault = vault.lock().unwrap();
                let fresh = vault.fresh();
                let map = vault_updated(vault.cache.as_ref(), fresh, |m| {
                    m.insert(email.into(), password.into());
                    true
                })?
                .expect("changed");
                let n = map.len();
                vault.save(map)?;
                tracing::info!(name = %secret_name(email), entries = n, "keychain: secret saved");
                Ok(())
            }
            Secrets::Memory(m) => {
                m.lock().unwrap().insert(email.into(), password.into());
                Ok(())
            }
        }
    }

    fn get(&self, email: &str) -> Result<String> {
        match self {
            Secrets::Keyring(vault) => {
                let mut vault = vault.lock().unwrap();
                // The app's item, waited for at first; one known to exist that doesn't show:
                // `unanswered`, for now.
                let mut unanswered = None;
                match vault.loaded() {
                    Ok(m) => {
                        if let Some(s) = m.get(email) {
                            return Ok(s.clone());
                        }
                    }
                    Err(e) => unanswered = Some(e),
                }
                // Not in the copy read before: saved since, perhaps (by another copy of the app).
                if unanswered.is_none() {
                    match vault.fresh() {
                        Ok(Some(fresh)) => {
                            let found = fresh.get(email).cloned();
                            vault.cache = Some(fresh);
                            if let Some(s) = found {
                                return Ok(s);
                            }
                        }
                        Ok(None) => {}
                        Err(e) => unanswered = Some(e),
                    }
                }
                // Saved by an earlier version (an item of its own): move it in, never over an
                // item that's there but can't be read (`Vault::fresh` errs then).
                let old = match keyring::Entry::new(KEYRING_SERVICE, email)?.get_password() {
                    Ok(old) => old,
                    Err(e) => return Err(unanswered.unwrap_or_else(|| anyhow::Error::new(e).context("reading password from the system keychain"))),
                };
                // The keychain answers (that older item was read), and the app's item still
                // doesn't show after the wait: it was never made (an install from before it,
                // updated; the note that it exists came from its accounts). A locked keychain
                // would have kept the older item from being read too.
                let fresh = match unanswered {
                    Some(_) => {
                        let (fresh, never_made) = vault_after_older_read(vault_read());
                        if never_made {
                            tracing::info!("keychain: the app's item isn't there yet; making it from the older items");
                            vault.cache = Some(HashMap::new());
                        }
                        fresh
                    }
                    None => vault.fresh(),
                };
                match vault_updated(vault.cache.as_ref(), fresh, |m| {
                    m.insert(email.into(), old.clone());
                    true
                })
                .and_then(|m| {
                    let m = m.expect("changed");
                    let n = m.len();
                    vault.save(m).map(|_| n)
                }) {
                    Ok(n) => tracing::info!(name = %secret_name(email), entries = n, "keychain: secret moved in from an older item"),
                    Err(e) => tracing::warn!("couldn't move a secret into the app's keychain item: {e:#}"),
                }
                Ok(old)
            }
            Secrets::Memory(m) => m
                .lock()
                .unwrap()
                .get(email)
                .cloned()
                .ok_or_else(|| anyhow!("no password stored for {email}")),
        }
    }

    fn delete(&self, email: &str) {
        match self {
            Secrets::Keyring(vault) => {
                let mut vault = vault.lock().unwrap();
                let fresh = vault.fresh();
                match vault_updated(vault.cache.as_ref(), fresh, |m| m.remove(email).is_some()) {
                    Ok(Some(map)) => {
                        let n = map.len();
                        match vault.save(map) {
                            Ok(()) => tracing::info!(name = %secret_name(email), entries = n, "keychain: secret removed"),
                            Err(e) => tracing::warn!(name = %secret_name(email), "keychain: couldn't remove a secret: {e:#}"),
                        }
                    }
                    Ok(None) => {}
                    Err(e) => tracing::warn!(name = %secret_name(email), "keychain: couldn't remove a secret: {e:#}"),
                }
                if let Ok(e) = keyring::Entry::new(KEYRING_SERVICE, email) {
                    let _ = e.delete_credential();
                }
            }
            Secrets::Memory(m) => {
                m.lock().unwrap().remove(email);
            }
        }
    }
}

/// A secret's name for the log: what it is, not whose (an account's address isn't written out).
fn secret_name(name: &str) -> String {
    if !name.contains('@') {
        return name.into();
    }
    // "someone@example.com#graph" and the like: what it is, and that it's an account's
    match name.split_once('#') {
        Some((_, kind)) => format!("<account>#{kind}"),
        None => "<account password>".into(),
    }
}

pub struct NewAccount {
    pub email: String,
    pub password: String,
    pub display_name: Option<String>,
    pub imap_host: Option<String>,
    pub imap_port: Option<u16>,
    /// The outgoing server, when it isn't the one that goes with the IMAP server (none: found
    /// by trying the usual ones, for a server without a known one).
    pub smtp_host: Option<String>,
    pub smtp_port: Option<u16>,
}

/// The undo-send window: queued mail waits this long before it goes out, unless the request
/// says otherwise (`SendRequest::delay_secs`, the user's choice).
pub const SEND_DELAY_MS: i64 = 10_000;
/// The longest a request can ask for.
pub const MAX_SEND_DELAY_MS: i64 = 60_000;

/// Keychain names: the user's Google OAuth client, and each account's Google sign-in.
const GOOGLE_CLIENT_KEY: &str = "#google:client";

/// A client kept with a sign-in, as it is now: the app's own is this build's (its secret may
/// have been replaced since), any other as kept.
fn current_google_client(kept: oauth::GoogleClient) -> oauth::GoogleClient {
    match oauth::built_in_google_client() {
        Some(b) if b.id == kept.id => b,
        _ => kept,
    }
}
fn google_key(account_id: i64) -> String {
    format!("#google-contacts:{account_id}")
}
/// The client an account's Google contacts were connected with (its refresh token is that
/// client's); missing for those connected before it was kept: Settings' client, then.
fn google_contacts_client_key(account_id: i64) -> String {
    format!("#google-contacts-client:{account_id}")
}

/// Google Contacts as Settings shows it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleStatus {
    /// The user's own OAuth client's ID (None: not set).
    pub client_id: Option<String>,
    /// Whether this build has the app's own client (`oauth::built_in_google_client`): Google
    /// sign-in works without one of the user's.
    pub built_in: bool,
    pub links: Vec<gcontacts::GoogleLink>,
    /// The work accounts, and whether their company directory is searched.
    pub directories: Vec<directory::Directory>,
    /// The groups of contacts kept only here (`local/…`).
    pub local_groups: Vec<gcontacts::ContactGroup>,
}

/// A picture found is looked up again after this long; a domain without one, sooner.
const ICON_KEEP_SECS: i64 = 30 * 24 * 3600;
const ICON_MISS_SECS: i64 = 7 * 24 * 3600;

/// One that couldn't be built (an attachment not downloaded, a file gone) is tried again.
const DRAFT_AGAIN_MS: i64 = 5 * 60_000;
/// Larger ones stay here: servers refuse them, as they would the message.
const DRAFT_UPLOAD_MAX: usize = 30 * 1024 * 1024;

/// A time to send at (ms), to the minute, as the server's Drafts keep it (`tags::SEND_PREFIX`):
/// never before the time asked for.
fn whole_minute(ms: i64) -> i64 {
    (ms + 59_999) / 60_000 * 60_000
}

/// One whose images always load (`Core::remote_senders`): an address, or "@domain".
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSender {
    pub addr: String,
    pub added: i64,
    pub name: Option<String>,
    pub messages: i64,
    pub latest: Option<i64>,
    pub icon: Option<String>,
}

pub struct Core {
    /// One Google Contacts sync per account at a time.
    google_locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
    /// The sign-in of each account's Outlook contacts, kept for its access token.
    outlook_sessions: Mutex<HashMap<i64, Arc<oauth::Session>>>,
    directory_sessions: Mutex<HashMap<i64, Arc<oauth::Session>>>,
    /// Sender pictures being looked up (one lookup per domain), and at most a few at a time.
    icon_lookups: Mutex<HashMap<String, Arc<tokio::sync::OnceCell<Option<String>>>>>,
    icon_slots: tokio::sync::Semaphore,
    pub store: Arc<Store>,
    events: broadcast::Sender<CoreEvent>,
    secrets: Arc<Secrets>,
    strategy: Arc<dyn HeaderSync>,
    options: SyncOptions,
    running: Mutex<HashMap<i64, AccountSync>>,
    /// The running syncs, for one account's queue to reach another's (#107, `sync::Syncs`).
    syncs: Arc<sync::Syncs>,
    /// The export under way, if any (one at a time): its status and how to stop it.
    export: Mutex<Option<(ExportStatus, Arc<std::sync::atomic::AtomicBool>)>>,
    /// Accounts with no usable stored password (e.g. missing from the keychain).
    needs_password: Mutex<std::collections::HashSet<i64>>,
    /// Address suggestions (see `contacts`): built from the stored mail, kept current.
    contacts: Arc<Mutex<Contacts>>,
    /// Stops a browser sign-in that's waiting (`cancel_sign_in`).
    sign_in_cancel: tokio::sync::Notify,
    /// Microsoft mail sessions, by address (`microsoft_session`).
    microsoft_sessions: Mutex<HashMap<String, std::sync::Weak<oauth::Session>>>,
    /// Held while a shared mailbox is saved and while an account is removed, so that one being
    /// added as its account is removed is either removed with it or not saved at all.
    accounts_change: Mutex<()>,
    /// A draft was saved: when the next is to be uploaded may have changed (`upload_drafts`).
    drafts_changed: tokio::sync::Notify,
    /// Messages opened from files, each in its window (`file_message`).
    files: file_message::FileMessages,
    /// One turn of the settings kept in step at a time, and what it leaves for the next.
    settings_turn: tokio::sync::Mutex<settings_turn::Turn>,
    /// How they stood after the last one, to show without waiting for one under way.
    settings_standing: Mutex<settings_turn::SettingsSynced>,
}

/// A Microsoft account's refresh token lives in the keychain entry a password would use.
impl oauth::TokenStore for Secrets {
    fn refresh_token(&self, email: &str) -> Result<String> {
        self.get(email).map_err(|e| anyhow!(oauth::SignInNeeded(format!("no saved sign-in ({e:#})"))))
    }
    fn save_refresh_token(&self, email: &str, token: &str) -> Result<()> {
        self.set(email, token)
    }
}

#[derive(Default)]
struct Contacts {
    list: Option<Vec<contacts::Contact>>,
    built: Option<std::time::Instant>,
    building: bool,
}

/// Rebuilt this often (in the background) to take in new correspondents.
const CONTACTS_REFRESH: std::time::Duration = std::time::Duration::from_secs(30 * 60);

impl Core {
    pub fn open(data_dir: &Path, secrets: Secrets) -> Result<Core> {
        Self::with_strategy(data_dir, secrets, Arc::new(sync::chunked::ChunkedNewestFirst::default()), SyncOptions::default())
    }

    pub fn with_strategy(
        data_dir: &Path,
        secrets: Secrets,
        strategy: Arc<dyn HeaderSync>,
        options: SyncOptions,
    ) -> Result<Core> {
        let (events, _) = broadcast::channel(4096);
        let store = Store::open(data_dir)?;
        // Actions interrupted mid-send (quit, crash) are sent again.
        store.reset_started_ops()?;
        // Accounts mean their secrets are in the keychain: noted, so a keychain still locked
        // when the app starts is never taken for an empty one (installs from before the note).
        // In older per-account items only, on an install updated from before the app's own
        // item: that's made once one of them is read (`Secrets::get`).
        if !store.accounts()?.is_empty() {
            secrets.note_existing();
        }
        let store = Arc::new(store);
        Self::mark_vouched_senders(store.clone(), events.clone());
        Self::mark_list_ids(store.clone());
        Ok(Core {
            google_locks: Mutex::new(HashMap::new()),
            outlook_sessions: Mutex::new(HashMap::new()),
            directory_sessions: Mutex::new(HashMap::new()),
            icon_lookups: Mutex::new(HashMap::new()),
            icon_slots: tokio::sync::Semaphore::new(4),
            store,
            events,
            secrets: Arc::new(secrets),
            strategy,
            options,
            running: Mutex::new(HashMap::new()),
            syncs: Arc::default(),
            export: Mutex::new(None),
            needs_password: Mutex::new(Default::default()),
            contacts: Default::default(),
            sign_in_cancel: tokio::sync::Notify::new(),
            microsoft_sessions: Mutex::new(HashMap::new()),
            accounts_change: Mutex::new(()),
            drafts_changed: tokio::sync::Notify::new(),
            files: Default::default(),
            settings_turn: Default::default(),
            settings_standing: Default::default(),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    /// Where and how an account signs in: its password, or (Microsoft, Google) a session that
    /// supplies current access tokens.
    /// With Graph allowed (`Account::graph`), also a Graph client for its tags and snooze.
    fn server_config(&self, account: &Account) -> Result<(ServerConfig, Option<Arc<oauth::Session>>, Option<Arc<graph::Graph>>)> {
        // A shared mailbox signs in as its parent (the token is the parent's) and opens the
        // mailbox by its own address.
        if let Some(parent_id) = account.shared_of {
            let parent = self.account(parent_id)?;
            self.secrets.get(&parent.email)?;
            let session = self.microsoft_session(&parent.email);
            let server = ServerConfig {
                host: account.imap_host.clone(),
                port: account.imap_port,
                user: account.email.clone(),
                credentials: Credentials::OAuth2 { access_token: String::new() },
            };
            // Its mail through Graph: the parent's Graph sign-in, for shared mail, at its address.
            let graph = account.mail_graph.then(|| {
                let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
                let session = oauth::Session::graph(&parent.email, store).for_scopes(oauth::GRAPH_SHARED_SCOPES);
                Arc::new(graph::Graph::for_mailbox(Arc::new(session), &account.email))
            });
            return Ok((server, Some(session), graph));
        }
        let (credentials, session, graph) = match account.auth {
            AuthKind::Password => (Credentials::Password(self.secrets.get(&account.email)?), None, None),
            AuthKind::Microsoft => {
                // The token itself must be there; it's read again at each renewal.
                self.secrets.get(&account.email)?;
                let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
                let graph = account
                    .graph
                    .then(|| Arc::new(graph::Graph::new(Arc::new(oauth::Session::graph(&account.email, store.clone())))));
                // Placeholder until the session supplies a token for each connection.
                (Credentials::OAuth2 { access_token: String::new() }, Some(self.microsoft_session(&account.email)), graph)
            }
            AuthKind::Google => {
                self.secrets.get(&account.email)?;
                let client = self.account_google_client(&account.email)?;
                let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
                (Credentials::OAuth2 { access_token: String::new() }, Some(Arc::new(oauth::Session::google(&account.email, client, store))), None)
            }
        };
        Ok((ServerConfig { host: account.imap_host.clone(), port: account.imap_port, user: account.email.clone(), credentials }, session, graph))
    }

    /// The session renewing a Microsoft account's mail token: one per address, so the account
    /// and the shared mailboxes opened through it renew it together. Each renewing it on its own,
    /// two renewals of one refresh token can race, and a refused mail renewal stops the account
    /// until a new sign-in. One refused is left behind: a new sign-in starts a new one.
    fn microsoft_session(&self, email: &str) -> Arc<oauth::Session> {
        let mut all = self.microsoft_sessions.lock().unwrap();
        all.retain(|_, s| s.strong_count() > 0);
        let key = email.to_ascii_lowercase();
        if let Some(s) = all.get(&key).and_then(|s| s.upgrade()).filter(|s| !s.is_refused()) {
            return s;
        }
        let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
        let s = Arc::new(oauth::Session::new(email, store));
        all.insert(key, Arc::downgrade(&s));
        s
    }

    /// Start syncing every stored account. Accounts whose secret is missing are skipped.
    pub fn start(&self) -> Result<()> {
        imap::spawn_wake_detector();
        self.refresh_contacts();
        self.spawn_body_indexer();
        spawn_memory_returner();
        for account in self.store.accounts()? {
            if let Err(e) = self.start_account(account.clone()) {
                tracing::warn!(account = account.email, "not starting sync: {e:#}");
                self.needs_password.lock().unwrap().insert(account.id);
            }
        }
        Ok(())
    }

    /// Makes the text of downloaded messages searchable, in the background, for the app's life:
    /// those already here (after the upgrade that added it, all of them, newest first), then
    /// each body as it arrives, within seconds.
    fn spawn_body_indexer(&self) {
        let store = self.store.clone();
        let spawned = std::thread::Builder::new().name("body-index".into()).spawn(move || {
            match store.index_attachment_text_once() {
                Ok(0) => {}
                Ok(n) => tracing::info!(messages = n, "making the text in attachments searchable"),
                Err(e) => tracing::warn!("making the text in attachments searchable: {e:#}"),
            }
            let mut started: Option<(std::time::Instant, usize)> = None;
            loop {
                // The headers first: only their start is read, so they're quick.
                match store.index_headers(200).and_then(|h| Ok(h + store.index_bodies(100)?)) {
                    Ok(0) => {
                        if let Some((t, n)) = started.take()
                            && n > 1000
                        {
                            tracing::info!(messages = n, secs = t.elapsed().as_secs(), "message text made searchable");
                        }
                        std::thread::sleep(std::time::Duration::from_secs(3));
                    }
                    Ok(n) => {
                        let s = started.get_or_insert((std::time::Instant::now(), 0));
                        s.1 += n;
                        // Gentle: the window's queries and the sync share the database.
                        std::thread::sleep(std::time::Duration::from_millis(30));
                    }
                    Err(e) => {
                        tracing::warn!("making message text searchable: {e:#}");
                        std::thread::sleep(std::time::Duration::from_secs(60));
                    }
                }
            }
        });
        if let Err(e) = spawned {
            tracing::warn!("no search in message text: {e}");
        }
    }

    fn start_account(&self, account: Account) -> Result<()> {
        let (server, microsoft, graph) = self.server_config(&account)?;
        let sync = AccountSync::start(
            self.store.clone(),
            account.clone(),
            server,
            microsoft,
            graph,
            self.strategy.clone(),
            self.events.clone(),
            self.options.clone(),
            self.syncs.clone(),
        );
        self.running.lock().unwrap().insert(account.id, sync);
        Ok(())
    }

    /// Verify credentials against the server, then save the account and start syncing.
    pub async fn add_account(&self, new: NewAccount) -> Result<Account> {
        let email = new.email.trim().to_string();
        let known = imap::discover_server(&email).await;
        let host = new
            .imap_host
            .filter(|h| !h.trim().is_empty())
            .or_else(|| known.map(|k| k.0.to_string()))
            .ok_or_else(|| anyhow!("Couldn't find the mail server for {email}; enter the IMAP server under Advanced."))?;
        let port = new.imap_port.or(known.map(|k| k.1)).unwrap_or(993);

        let cfg = ServerConfig {
            host: host.clone(),
            port,
            user: email.clone(),
            credentials: Credentials::Password(new.password.clone()),
        };
        let conn = imap::connect(&cfg).await?;
        let provider = if conn.caps.gmail {
            Provider::Gmail
        } else {
            known.map(|k| k.2).unwrap_or(Provider::Imap)
        };
        conn.logout().await;

        // The outgoing server: the one typed, tried first; else, for a server without a known
        // one, the first of the usual ones that takes the sign-in (none: set it in Settings).
        let password = Credentials::Password(new.password.clone());
        let smtp = match new.smtp_host.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
            Some(h) => {
                let p = new.smtp_port.unwrap_or(465);
                let cfg = smtp::SmtpConfig { host: h.to_string(), port: p, user: email.clone(), credentials: password.clone() };
                smtp::check(&cfg).await.map_err(|e| anyhow!("Couldn't use the outgoing server {h}:{p}: {e:#}"))?;
                Some((h.to_string(), p))
            }
            None if smtp::default_for(&host).is_none() => smtp::discover(&smtp::candidates(&host, &email), &email, &password).await,
            None => None,
        };

        self.secrets.set(&email, &new.password)?;
        let display_name = new.display_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| email.clone());
        let account = self.store.insert_account(&email, &display_name, provider, &host, port)?;
        if let Some((h, p)) = &smtp {
            self.store.set_smtp_server(account.id, Some((h, *p)))?;
        }
        let account = self.account(account.id)?;
        if let Some(old) = self.running.lock().unwrap().remove(&account.id) {
            old.stop();
        }
        self.start_account(account.clone())?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        Ok(account)
    }

    /// Replace a rejected or missing password: verify it, store it, restart the account's sync.
    pub async fn update_password(&self, account_id: i64, password: String) -> Result<()> {
        let account = self
            .store
            .accounts()?
            .into_iter()
            .find(|a| a.id == account_id)
            .ok_or_else(|| anyhow!("no such account"))?;
        let cfg = ServerConfig {
            host: account.imap_host.clone(),
            port: account.imap_port,
            user: account.email.clone(),
            credentials: Credentials::Password(password.clone()),
        };
        match imap::connect(&cfg).await {
            Ok(conn) => conn.logout().await,
            Err(e) if imap::is_auth_error(&e) => {
                return Err(anyhow!("That password was rejected. Check it and try again."));
            }
            Err(e) if imap::is_limit_error(&e) => {
                return Err(anyhow!(
                    "The server refused the connection because this account has too many simultaneous \
                     connections (other mail apps or devices). The password wasn't checked; close another \
                     mail app or wait a minute and try again."
                ));
            }
            Err(e) => return Err(e),
        }
        self.secrets.set(&account.email, &password)?;
        if let Some(old) = self.running.lock().unwrap().remove(&account_id) {
            old.stop();
        }
        self.needs_password.lock().unwrap().remove(&account_id);
        self.start_account(account)?;
        Ok(())
    }

    /// Add a Microsoft account (outlook.com or Microsoft 365) by signing in in the browser:
    /// `open` shows Microsoft's sign-in page (`login_hint`: the address typed, filled in there).
    /// Waits for the browser (up to 5 minutes, or `cancel_sign_in`), checks the account against
    /// Microsoft's IMAP server, then saves it and starts syncing.
    ///
    /// Its mail goes through Microsoft Graph (`Account::mail_graph`), which Microsoft steers apps
    /// to: the sign-in asks for the mail and Graph together, and Graph is checked. Where Graph
    /// isn't allowed (an organization that doesn't consent to it for the app, at Microsoft's page
    /// or after), its mail goes over IMAP as before, which takes a second sign-in when the page
    /// refused: `open` may be called twice.
    pub async fn add_microsoft_account(&self, login_hint: Option<String>, display_name: Option<String>, open: impl Fn(String)) -> Result<Account> {
        let hint = login_hint.as_deref();
        let (email, refresh, graph) = match self.microsoft_browser(hint, &open, true).await {
            Ok((email, refresh, access)) => match self.keep_graph_token(&email, &refresh).await {
                Ok(()) => (email, refresh, true),
                Err(e) => {
                    tracing::warn!("microsoft sign-in: Microsoft Graph isn't available; the mail goes over IMAP: {e:#}");
                    self.microsoft_imap_check(&email, access, false).await?;
                    (email, refresh, false)
                }
            },
            Err(e) if graph_refused(&e) => {
                tracing::warn!("microsoft sign-in: Microsoft Graph refused at the sign-in; signing in for IMAP alone: {e:#}");
                let (email, refresh) = self.microsoft_sign_in(hint, &open, false, false).await?;
                (email, refresh, false)
            }
            Err(e) => return Err(e),
        };
        let host = "outlook.office365.com";
        self.secrets.set(&email, &refresh)?;
        let display_name = display_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| email.clone());
        let account = self.store.insert_account(&email, &display_name, Provider::Outlook, host, 993)?;
        self.store.set_account_auth(account.id, AuthKind::Microsoft)?;
        self.store.set_smtp_server(account.id, Some(oauth::microsoft_smtp(&email)))?;
        if graph {
            self.store.set_account_graph(account.id, true)?;
            self.store.set_mail_graph(account.id, true)?;
            tracing::info!(account = email, "added with its mail through Microsoft Graph");
        }
        let account = self.store.accounts()?.into_iter().find(|a| a.id == account.id).ok_or_else(|| anyhow!("account vanished"))?;
        if let Some(old) = self.running.lock().unwrap().remove(&account.id) {
            old.stop();
        }
        self.needs_password.lock().unwrap().remove(&account.id);
        self.start_account(account.clone())?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        Ok(account)
    }

    /// A Microsoft account's sign-in expired or was revoked: sign in again (as the same address)
    /// and restart its sync.
    pub async fn microsoft_sign_in_again(&self, account_id: i64, open: impl FnOnce(String)) -> Result<()> {
        let mut account = self.store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
        // A shared mailbox signs in with its parent's account.
        if let Some(parent) = account.shared_of {
            account = self.account(parent)?;
        }
        // Its mail through Graph: Graph's sign-in, which renews Graph's own token too.
        if account.mail_graph {
            self.enable_graph(account.id, open).await?;
        } else {
            let (email, refresh) = self.microsoft_sign_in(Some(&account.email), open, false, false).await?;
            if !email.eq_ignore_ascii_case(&account.email) {
                bail!("You signed in as {email}, not {}. Sign in with that account instead.", account.email);
            }
            self.secrets.set(&account.email, &refresh)?;
            self.restart_account(account.id)?;
        }
        for shared in self.shared_accounts(account.id)? {
            self.restart_account(shared.id)?;
        }
        Ok(())
    }

    /// The shared mailboxes added to an account.
    fn shared_accounts(&self, parent_id: i64) -> Result<Vec<Account>> {
        Ok(self.store.accounts()?.into_iter().filter(|a| a.shared_of == Some(parent_id)).collect())
    }

    /// Open `address`, a mailbox the account has access to, as an account of its own in the
    /// list: checked by signing in to it with the account's sign-in, then saved and synced.
    pub async fn add_shared_mailbox(&self, account_id: i64, address: &str) -> Result<Account> {
        let parent = self.account(account_id)?;
        if parent.auth != AuthKind::Microsoft || parent.shared_of.is_some() {
            bail!("Only a Microsoft 365 account has shared mailboxes.");
        }
        let address = address.trim().to_string();
        if !address.contains('@') || address.contains(char::is_whitespace) {
            bail!("That isn't an email address.");
        }
        if let Some(existing) = self.store.accounts()?.into_iter().find(|a| a.email.eq_ignore_ascii_case(&address)) {
            bail!("{} is already in the list{}.", address, if existing.shared_of.is_some() { " as a shared mailbox" } else { " as an account" });
        }
        self.secrets.get(&parent.email)?;
        // The account's mail through Graph: the mailbox's too, if Graph opens it (shared mail
        // allowed, Full Access), else IMAP, as for an account on IMAP; moving the account to
        // Graph again (`set_mail_graph`) asks for shared mail and tries once more.
        let mut by_graph = false;
        if parent.mail_graph {
            let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
            let session = oauth::Session::graph(&parent.email, store).for_scopes(oauth::GRAPH_SHARED_SCOPES);
            let check = graph::Graph::for_mailbox(Arc::new(session), &address);
            match check.call("GET", "/v1.0/me/mailFolders/inbox?$select=id", None).await {
                Ok(_) => by_graph = true,
                Err(e) => tracing::info!(mailbox = address, "the shared mailbox doesn't open through Microsoft Graph, so IMAP: {e:#}"),
            }
        }
        let token = self.microsoft_session(&parent.email).access_token().await?;
        let cfg = ServerConfig {
            host: parent.imap_host.clone(),
            port: parent.imap_port,
            user: address.clone(),
            credentials: Credentials::OAuth2 { access_token: token },
        };
        match if by_graph { Ok(None) } else { imap::connect(&cfg).await.map(Some) } {
            Ok(Some(conn)) => conn.logout().await,
            Ok(None) => {}
            // Exchange answers the same whether there's no such mailbox, no Full Access to it, or
            // IMAP is off for it: all three said.
            Err(e) if imap::is_auth_error(&e) => bail!(
                "{} can't open {address}. Either there's no mailbox at that address, {} doesn't have Full Access to it, or IMAP is turned off for it: your administrator can tell which. (Exchange said: {})",
                parent.email,
                parent.email,
                imap::readable(&e)
            ),
            Err(e) => return Err(e),
        }
        // Checked again now, with removing held off: the account may have gone, or the address
        // come in, while Exchange was asked.
        let account = {
            let _change = self.accounts_change.lock().unwrap();
            let Some(id) = self.store.insert_shared_account(&address, account_id, &parent.imap_host, parent.imap_port)? else {
                if self.store.accounts()?.iter().any(|a| a.id == account_id) {
                    bail!("{address} is already in the list.");
                }
                bail!("{} was removed, and {address} with it.", parent.email);
            };
            if by_graph {
                self.store.set_mail_graph(id, true)?;
            }
            let account = self.account(id)?;
            self.start_account(account.clone())?;
            account
        };
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        Ok(account)
    }

    fn restart_account(&self, account_id: i64) -> Result<()> {
        let account = self.account(account_id)?;
        if let Some(old) = self.running.lock().unwrap().remove(&account_id) {
            old.stop();
        }
        self.needs_password.lock().unwrap().remove(&account_id);
        self.start_account(account)?;
        Ok(())
    }

    /// Let a Microsoft account keep tags and snooze through Microsoft Graph (`graph`): a sign-in
    /// in the browser that also asks for Graph, checked against Graph, then the account starts
    /// over with it. A work account whose organisation needs an administrator's consent fails
    /// at Microsoft's page, and the account stays as it was.
    pub async fn enable_graph(&self, account_id: i64, open: impl FnOnce(String)) -> Result<()> {
        let account = self.account(account_id)?;
        if account.auth != AuthKind::Microsoft || account.shared_of.is_some() {
            bail!("Only Microsoft accounts need this.");
        }
        let (email, refresh) = self.microsoft_sign_in(Some(&account.email), open, true, account.mail_graph).await?;
        if !email.eq_ignore_ascii_case(&account.email) {
            bail!("You signed in as {email}, not {}. Sign in with that account instead.", account.email);
        }
        self.secrets.set(&account.email, &refresh)?;
        self.keep_graph_token(&account.email, &refresh).await?;
        self.store.set_account_graph(account_id, true)?;
        tracing::info!(account = account.email, "tags and snooze through Microsoft Graph");
        self.restart_account(account_id)?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        Ok(())
    }

    /// A Microsoft account's mail through Microsoft Graph (`on`) or IMAP, its shared mailboxes'
    /// with it, their messages kept (`Store::set_mail_graph`). To Graph: Graph's sign-in first
    /// when it isn't allowed yet, and the account switches. Its shared mailboxes need shared mail
    /// allowed (`oauth::GRAPH_SHARED_SCOPES`), which an organization may keep for its
    /// administrator: tried quietly first (allowed already, or approved since), else a sign-in
    /// of its own asks for it. Not allowed, they stay on IMAP and the error says what approval
    /// is missing; the account has switched all the same. Each one's Inbox changes are asked for
    /// through Graph before it moves: one Graph won't open stays on IMAP, and the error names it.
    /// Called again with `on` while the account is on Graph, moves those left on IMAP.
    pub async fn set_mail_graph(&self, account_id: i64, on: bool, open: impl Fn(String)) -> Result<()> {
        let account = self.account(account_id)?;
        if account.auth != AuthKind::Microsoft || account.shared_of.is_some() {
            bail!("Only a Microsoft account's own mailbox can choose how its mail is reached.");
        }
        let shared: Vec<Account> = self.shared_accounts(account_id)?.into_iter().filter(|a| a.mail_graph != on).collect();
        if account.mail_graph == on && shared.is_empty() {
            return Ok(());
        }
        for a in std::iter::once(&account).chain(&shared) {
            if self.store.has_pending_ops(a.id)? {
                bail!(
                    "Some changes to {}'s mail haven't reached the server yet. Try again once they have: in a moment, \
                     unless the account is offline or has to sign in again.",
                    a.email
                );
            }
        }
        if on && !account.graph {
            self.enable_graph(account_id, &open).await?;
        }
        if account.mail_graph != on {
            if let Some(old) = self.running.lock().unwrap().remove(&account_id) {
                old.stop();
            }
            self.store.set_mail_graph(account_id, on)?;
            tracing::info!(account = account.email, graph = on, "mail switched");
            self.restart_account(account_id)?;
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        }
        if shared.is_empty() {
            return Ok(());
        }
        // Shared mail allowed? Quietly first; else its own sign-in.
        let mut refused = Vec::new();
        if on {
            let shared_session = || {
                let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
                oauth::Session::graph(&account.email, store).for_scopes(oauth::GRAPH_SHARED_SCOPES)
            };
            if let Err(quiet) = shared_session().access_token().await {
                tracing::info!(account = account.email, "shared mail through Microsoft Graph isn't allowed yet: {quiet:#}");
                let asked = async {
                    let scopes = oauth::microsoft_scopes(true, false, true);
                    let (email, refresh, _) = self.microsoft_browser_for(Some(&account.email), &open, &scopes).await?;
                    if !email.eq_ignore_ascii_case(&account.email) {
                        bail!("You signed in as {email}, not {}.", account.email);
                    }
                    self.secrets.set(&account.email, &refresh)?;
                    self.keep_graph_token(&account.email, &refresh).await
                };
                if let Err(e) = asked.await {
                    bail!(
                        "{}'s mail now goes through Microsoft Graph, but its shared mailboxes ({}) stay on IMAP: opening shared \
                         mail through Graph wasn't allowed. Your organization may need its administrator to approve it for \
                         this app (Microsoft Graph's Mail.ReadWrite.Shared and Mail.Send.Shared). Once it's approved, switch \
                         the account to IMAP and back. ({e:#})",
                        account.email,
                        shared.iter().map(|a| a.email.as_str()).collect::<Vec<_>>().join(", ")
                    );
                }
            }
            for a in &shared {
                let check = graph::Graph::for_mailbox(Arc::new(shared_session()), &a.email);
                if let Err(e) = check.call("GET", "/v1.0/me/mailFolders/inbox/messages/delta?$select=id", None).await {
                    tracing::warn!(mailbox = a.email, "the shared mailbox doesn't open through Microsoft Graph: {e:#}");
                    refused.push((a.id, format!("{} ({e:#})", a.email)));
                }
            }
        }
        for a in shared.iter().filter(|a| !refused.iter().any(|(id, _)| *id == a.id)) {
            if let Some(old) = self.running.lock().unwrap().remove(&a.id) {
                old.stop();
            }
            self.store.set_mail_graph(a.id, on)?;
            tracing::info!(account = a.email, graph = on, "shared mailbox's mail switched");
            self.restart_account(a.id)?;
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id: a.id });
        }
        if !refused.is_empty() {
            let names: Vec<&str> = refused.iter().map(|(_, r)| r.as_str()).collect();
            bail!(
                "{}'s mail now goes through Microsoft Graph, but Graph didn't open {}, so it stays on IMAP. Either {} has no \
                 Full Access to it, or the organization doesn't let apps open shared mail through Graph: your administrator \
                 can tell which.",
                account.email,
                names.join(", "),
                account.email
            );
        }
        Ok(())
    }

    /// Stop keeping tags and snooze through Graph (they stay on the messages in Outlook).
    pub fn disable_graph(&self, account_id: i64) -> Result<()> {
        self.store.set_account_graph(account_id, false)?;
        let account = self.account(account_id)?;
        self.secrets.delete(&oauth::graph_key(&account.email));
        self.restart_account(account_id)?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        Ok(())
    }

    /// Whose mail service an address is on (known domains, else its MX records), for the
    /// add-account form: Microsoft accounts sign in in the browser instead of with a password.
    pub async fn detect_provider(&self, email: &str) -> Option<Provider> {
        imap::discover_server(email.trim()).await.map(|k| k.2)
    }

    /// Stop waiting for a browser sign-in.
    pub fn cancel_sign_in(&self) {
        self.sign_in_cancel.notify_waiters();
    }

    /// Add a Gmail or Google Workspace account by signing in in the browser, with the Google
    /// client in Settings (the user's own), else the app's. Like `add_microsoft_account`. An account
    /// already here with an app password switches to the sign-in.
    pub async fn add_google_account(&self, login_hint: Option<String>, display_name: Option<String>, open: impl FnOnce(String)) -> Result<Account> {
        let client = self.google_client().ok_or_else(|| anyhow!("Add your Google client ID and secret first."))?;
        let (email, refresh) = self.google_mail_sign_in(&client, login_hint.as_deref(), open).await?;
        let display_name = display_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| email.clone());
        let account = self.store.insert_account(&email, &display_name, Provider::Gmail, "imap.gmail.com", 993)?;
        self.keep_google_sign_in(account.id, &email, &client, &refresh)?;
        let account = self.account(account.id)?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        Ok(account)
    }

    /// Sign a Gmail account in with Google (as the same address), and restart its sync: one
    /// signed in with Google whose sign-in expired or was revoked, or one on an app password
    /// switching to the sign-in (the sign-in takes the password's place in the keychain).
    pub async fn google_sign_in(&self, account_id: i64, open: impl FnOnce(String)) -> Result<()> {
        let account = self.account(account_id)?;
        if account.provider != Provider::Gmail {
            bail!("Only Gmail and Google Workspace accounts sign in with Google.");
        }
        // An account signed in already keeps its own client; else (or if that's gone) Settings',
        // or the app's.
        let client = match account.auth {
            AuthKind::Google => self.account_google_client(&account.email).ok().or_else(|| self.google_client()),
            _ => self.google_client(),
        }
        .ok_or_else(|| anyhow!("Add your Google client ID and secret first."))?;
        let (email, refresh) = self.google_mail_sign_in(&client, Some(&account.email), open).await?;
        if !email.eq_ignore_ascii_case(&account.email) {
            bail!("You signed in as {email}, not {}. Sign in with that account instead.", account.email);
        }
        self.keep_google_sign_in(account_id, &account.email, &client, &refresh)?;
        tracing::info!(account = account.email, "signed in with Google");
        Ok(())
    }

    /// Save a Google sign-in for an account (its refresh token where a password would be, and
    /// the client it belongs to), make it the account's way in, and start its sync over.
    fn keep_google_sign_in(&self, account_id: i64, email: &str, client: &oauth::GoogleClient, refresh: &str) -> Result<()> {
        self.secrets.set(&oauth::google_client_key(email), &serde_json::to_string(client)?)?;
        self.secrets.set(email, refresh)?;
        self.store.set_account_auth(account_id, AuthKind::Google)?;
        self.restart_account(account_id)
    }

    /// The client an account signed in to Google with (`oauth::google_client_key`).
    fn account_google_client(&self, email: &str) -> Result<oauth::GoogleClient> {
        let json = self.secrets.get(&oauth::google_client_key(email))?;
        Ok(current_google_client(serde_json::from_str(&json)?))
    }

    /// The browser sign-in for Google mail: (address, refresh token), checked by signing in to
    /// Gmail's IMAP server with it.
    async fn google_mail_sign_in(&self, client: &oauth::GoogleClient, login_hint: Option<&str>, open: impl FnOnce(String)) -> Result<(String, String)> {
        let redirect = oauth::Redirect::listen().await?;
        let uri = oauth::google_redirect(&redirect.uri);
        let pkce = oauth::Pkce::new();
        let hint = login_hint.map(str::trim).filter(|h| !h.is_empty());
        open(oauth::google_authorize_url(client, oauth::GOOGLE_MAIL_SCOPES, &uri, redirect.state(), &pkce.challenge, hint));
        let code = tokio::select! {
            code = redirect.code() => code?,
            _ = self.sign_in_cancel.notified() => bail!("Sign-in canceled."),
        };
        let tokens = oauth::google_exchange(client, &code, &pkce.verifier, &uri).await?;
        if !oauth::grants_google_mail(&tokens) {
            bail!(
                "Google didn't give access to your mail: on Google's page, tick \"Read, compose, send, and \
                 permanently delete all your email from Gmail\", and try again."
            );
        }
        let email = tokens
            .id_token
            .as_deref()
            .and_then(oauth::email_from_id_token)
            .ok_or_else(|| anyhow!("Google didn't say which address you signed in with."))?;
        let refresh = tokens.refresh_token.clone().ok_or_else(|| anyhow!("Google didn't allow staying signed in (no refresh token)."))?;
        let cfg = ServerConfig {
            host: "imap.gmail.com".into(),
            port: 993,
            user: email.clone(),
            credentials: Credentials::OAuth2 { access_token: tokens.access_token },
        };
        match imap::connect(&cfg).await {
            Ok(conn) => conn.logout().await,
            Err(e) if imap::is_auth_error(&e) => bail!(
                "You're signed in, but Gmail's mail server refused this account ({e:#}). On Google's \
                 page, allow access to your mail; for a Workspace account, your administrator may \
                 need to allow IMAP or this app."
            ),
            Err(e) => return Err(e),
        }
        Ok((email, refresh))
    }

    /// Graph's own refresh token for `email`, from the account's (`refresh`), kept apart from the
    /// mail one (see `oauth::graph_key`), and checked against Graph.
    async fn keep_graph_token(&self, email: &str, refresh: &str) -> Result<()> {
        let graph_token = oauth::microsoft_refresh_for(refresh, oauth::GRAPH_SCOPES)
            .await
            .map_err(|e| anyhow!("Signed in, but Microsoft Graph isn't available for this account: {e:#}"))?;
        self.secrets.set(&oauth::graph_key(email), graph_token.refresh_token.as_deref().unwrap_or(refresh))?;
        let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
        let check = graph::Graph::new(Arc::new(oauth::Session::graph(email, store)));
        if let Err(e) = check.check().await {
            self.secrets.delete(&oauth::graph_key(email));
            bail!("Signed in, but Microsoft Graph isn't available for this account: {e:#}");
        }
        Ok(())
    }

    /// The browser sign-in: (address, refresh token), checked by signing in to IMAP with it.
    /// `mail_by_graph`: the account's mail goes through Microsoft Graph, so a mailbox IMAP
    /// won't open, or an account it refuses, is no failure.
    async fn microsoft_sign_in(&self, login_hint: Option<&str>, open: impl FnOnce(String), graph: bool, mail_by_graph: bool) -> Result<(String, String)> {
        let (email, refresh, access) = self.microsoft_browser(login_hint, open, graph).await?;
        self.microsoft_imap_check(&email, access, mail_by_graph).await?;
        Ok((email, refresh))
    }

    /// The browser sign-in alone: (address, refresh token, access token). `graph`: Graph asked
    /// for too.
    async fn microsoft_browser(&self, login_hint: Option<&str>, open: impl FnOnce(String), graph: bool) -> Result<(String, String, String)> {
        // Sending through Graph only where nobody must approve it first (see `GRAPH_SEND_SCOPES`).
        let send = graph && login_hint.is_some_and(oauth::personal_address);
        self.microsoft_browser_for(login_hint, open, &oauth::microsoft_scopes(graph, send, false)).await
    }

    /// [`Core::microsoft_browser`], asking for these `scopes` (`oauth::microsoft_scopes`).
    async fn microsoft_browser_for(&self, login_hint: Option<&str>, open: impl FnOnce(String), scopes: &str) -> Result<(String, String, String)> {
        let redirect = oauth::Redirect::listen().await?;
        let pkce = oauth::Pkce::new();
        let uri = redirect.uri.clone();
        open(oauth::microsoft_authorize_url_for(&uri, redirect.state(), &pkce.challenge, login_hint.map(str::trim).filter(|h| !h.is_empty()), scopes));
        let code = tokio::select! {
            code = redirect.code() => code?,
            _ = self.sign_in_cancel.notified() => bail!("Sign-in canceled."),
        };
        // A code is traded for one resource's token: the mail's, unless only contacts or the directory were asked for.
        let tokens = if [oauth::MICROSOFT_CONTACTS_SCOPES, oauth::MICROSOFT_DIRECTORY_SCOPES].contains(&scopes) {
            oauth::microsoft_exchange_for(&code, &pkce.verifier, &uri, scopes).await?
        } else {
            oauth::microsoft_exchange(&code, &pkce.verifier, &uri).await?
        };
        let email = tokens
            .id_token
            .as_deref()
            .and_then(oauth::email_from_id_token)
            .ok_or_else(|| anyhow!("Microsoft didn't say which address you signed in with."))?;
        let refresh = tokens
            .refresh_token
            .clone()
            .ok_or_else(|| anyhow!("Microsoft didn't allow staying signed in (no refresh token)."))?;
        Ok((email, refresh, tokens.access_token))
    }

    /// The sign-in checked by opening the mailbox over IMAP with its access token. `mail_by_graph`:
    /// see `microsoft_sign_in`.
    async fn microsoft_imap_check(&self, email: &str, access_token: String, mail_by_graph: bool) -> Result<()> {
        let email = email.to_string();
        let cfg = ServerConfig {
            host: "outlook.office365.com".into(),
            port: 993,
            user: email.clone(),
            credentials: Credentials::OAuth2 { access_token },
        };
        // Exchange can accept the sign-in and still not open the mailbox ("authenticated but not
        // connected"): for a moment, or until a new mailbox is ready for IMAP. A few tries, a few
        // seconds apart, before saying so.
        let mut tries = 0;
        let result = loop {
            tries += 1;
            match imap::connect(&cfg).await {
                Err(e) if mail_by_graph => {
                    tracing::info!("microsoft sign-in: the mailbox doesn't open over IMAP; its mail goes through Microsoft Graph: {e:#}");
                    return Ok(());
                }
                Err(e) if imap::is_not_opened_error(&e) && tries < 4 => {
                    tracing::info!(tries, "microsoft sign-in: mailbox not opened yet, trying again");
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                }
                other => break other,
            }
        };
        match result {
            Ok(conn) => conn.logout().await,
            Err(e) => {
                tracing::warn!("microsoft sign-in: the mailbox didn't open: {e:#}");
                if imap::is_not_opened_error(&e) {
                    bail!(
                        "You're signed in, but Microsoft's mail server didn't open the mailbox for {email}: IMAP \
                         may be turned off for it. On Outlook.com and Hotmail, turn on Settings › Mail › Forwarding \
                         and IMAP › Let devices and apps use IMAP, then try again. A new account may not be allowed \
                         to turn it on for a while: try again later. For a work or school account, your administrator can turn IMAP on."
                    );
                }
                if imap::is_auth_error(&e) {
                    bail!(
                        "You're signed in, but Microsoft's mail server refused this account ({e:#}). For a work or \
                         school account, IMAP may be turned off for your mailbox; your administrator can turn it on."
                    );
                }
                return Err(e);
            }
        }
        Ok(())
    }

    /// What exporting an account involves: its messages, and how many must be downloaded.
    pub fn export_plan(&self, account_id: i64) -> Result<ExportPlan> {
        let (messages, to_download, download_bytes) = self.store.export_plan(account_id)?;
        Ok(ExportPlan { messages, to_download, download_bytes })
    }

    /// The export under way, if any.
    pub fn export_status(&self) -> Option<ExportStatus> {
        self.export.lock().unwrap().as_ref().map(|e| e.0.clone())
    }

    /// Stop the export under way (between messages; what's written stays, marked incomplete).
    pub fn cancel_export(&self) {
        if let Some((_, cancel)) = self.export.lock().unwrap().as_ref() {
            cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// Export an account's mail into a new folder in `dir` (see `sync::export`): progress and
    /// the end as events (`ExportProgress`, `ExportFinished`). Runs until done; one at a time.
    pub async fn export_account(&self, account_id: i64, dir: &Path) -> Result<()> {
        let exporter = self
            .running
            .lock()
            .unwrap()
            .get(&account_id)
            .map(|s| s.exporter())
            .ok_or_else(|| anyhow!("This account isn't connected; check its sign-in in Settings › Accounts."))?;
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut export = self.export.lock().unwrap();
            if export.is_some() {
                bail!("An export is already under way.");
            }
            *export = Some((ExportStatus { account_id, done: 0, total: 0 }, cancel.clone()));
        }
        let events = self.events.clone();
        let last = Mutex::new(std::time::Instant::now() - std::time::Duration::from_secs(1));
        let progress = |done: u32, total: u32| {
            if let Some(e) = self.export.lock().unwrap().as_mut() {
                e.0.done = done;
                e.0.total = total;
            }
            // At most five a second, and the last one.
            let mut last = last.lock().unwrap();
            if done == total || last.elapsed() >= std::time::Duration::from_millis(200) {
                *last = std::time::Instant::now();
                let _ = events.send(CoreEvent::ExportProgress { account_id, done, total });
            }
        };
        let result = exporter.run(dir, &cancel, progress).await;
        *self.export.lock().unwrap() = None;
        let finished = match &result {
            Ok(s) => ExportResult {
                account_id,
                path: Some(s.path.display().to_string()),
                written: s.written,
                partial: s.partial,
                failed: s.failed,
                cancelled: s.cancelled,
                error: None,
            },
            Err(e) => ExportResult { account_id, path: None, written: 0, partial: 0, failed: 0, cancelled: false, error: Some(format!("{e:#}")) },
        };
        tracing::info!(account_id, ?finished, "export finished");
        let _ = self.events.send(CoreEvent::ExportFinished(finished));
        result.map(|_| ())
    }

    /// Remove an account from this computer: its sync stops, its sign-in leaves the keychain,
    /// and everything stored for it goes (the space given back in the background). Nothing
    /// changes on the server.
    pub fn remove_account(&self, account_id: i64) -> Result<()> {
        let _change = self.accounts_change.lock().unwrap();
        // A mailbox shared through this account can't be opened without it.
        for shared in self.shared_accounts(account_id)? {
            self.remove_one_account(shared.id)?;
        }
        self.remove_one_account(account_id)
    }

    fn remove_one_account(&self, account_id: i64) -> Result<()> {
        if self.export_status().is_some_and(|e| e.account_id == account_id) {
            self.cancel_export();
        }
        if let Some(s) = self.running.lock().unwrap().remove(&account_id) {
            s.stop();
        }
        if let Some(a) = self.store.accounts()?.into_iter().find(|a| a.id == account_id && a.shared_of.is_none()) {
            self.secrets.delete(&a.email);
            self.secrets.delete(&oauth::graph_key(&a.email));
            self.secrets.delete(&oauth::google_client_key(&a.email));
        }
        self.needs_password.lock().unwrap().remove(&account_id);
        // Its Google contacts here go with it (nothing changes in Google).
        self.store.remove_google_link(account_id)?;
        self.secrets.delete(&google_key(account_id));
        self.secrets.delete(&google_contacts_client_key(account_id));
        self.forget_outlook_contacts(account_id);
        self.directory_disconnect(account_id);
        self.store.delete_account(account_id)?;
        tracing::info!(account_id, "account removed");
        // Its space is free inside the databases; the app offers to compact (`compact_storage`).
        Ok(())
    }

    /// Email's databases on disk and what compacting would give back.
    pub fn disk_usage(&self) -> Result<DiskUsage> {
        self.store.disk_usage()
    }

    /// Compact both databases, giving back the space deleted mail left: the bytes freed. Every
    /// write waits until it's done (minutes for a large mailbox), so the app asks first and
    /// waits with it. Refused when the disk hasn't the room it needs on the way.
    pub fn compact_storage(&self) -> Result<u64> {
        let before = self.store.disk_usage()?;
        if before.available_bytes.is_some_and(|a| a < before.needed_bytes) {
            let gb = before.needed_bytes as f64 / (1u64 << 30) as f64;
            return Err(anyhow!("Compacting needs about {gb:.1} GB free on the disk on the way."));
        }
        let t = std::time::Instant::now();
        self.store.compact()?;
        let freed = before.bytes.saturating_sub(self.store.disk_usage()?.bytes);
        tracing::info!(ms = t.elapsed().as_millis() as u64, freed, "databases compacted");
        Ok(freed)
    }

    pub fn accounts(&self) -> Result<Vec<Account>> {
        self.store.accounts()
    }

    pub fn folders(&self, account_id: i64) -> Result<Vec<Folder>> {
        self.store.folders(account_id)
    }

    /// Make a folder `name` on the server: under the folder `parent_id`, or with None at the
    /// top of the account (under INBOX on servers that keep every folder there). Its id once
    /// the folder list is read again.
    pub async fn create_folder(&self, account_id: i64, parent_id: Option<i64>, name: &str) -> Result<i64> {
        let account = self.store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
        let folders = self.store.folders(account_id)?;
        let parent = match parent_id {
            Some(id) => Some(folders.iter().find(|f| f.id == id).ok_or_else(|| anyhow!("no such folder"))?),
            None => folder_rules::top_parent(&folders),
        };
        if let Some(p) = parent.filter(|_| parent_id.is_some()) {
            if account.provider == Provider::Gmail && !folder_rules::takes_gmail_label(p) {
                bail!("Gmail can't have labels under {}.", p.display_name);
            }
        }
        if account.provider == Provider::Gmail && parent.is_none() && let Some(why) = folder_rules::gmail_reserved(name) {
            bail!(why);
        }
        if let Some(clash) = folder_rules::sibling_named(&folders, parent, name) {
            bail!("There's already a folder called “{}” there.", clash.path.last().cloned().unwrap_or_default());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let op = sync::FolderOp::Create { parent: parent.map(|p| p.raw_name.clone()), name: name.to_string() };
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.folder_op(sync::FolderRequest { op, touches: Vec::new(), reply: tx }),
            None => bail!("This account isn't connected."),
        }
        let raw = match folder_reply(rx).await? {
            sync::FolderDone::Created(raw) => raw,
            other => bail!("unexpected: {other:?}"),
        };
        self.store
            .folders(account_id)?
            .into_iter()
            .find(|f| f.raw_name == raw)
            .map(|f| f.id)
            .ok_or_else(|| anyhow!("The folder was made, but the server doesn't list it."))
    }

    /// Delete a folder and its subfolders. Outside Gmail it goes into Trash (renamed there, its
    /// subfolders and mail along, keeping its id; "Work 2" if Trash has a "Work"), as Thunderbird
    /// and Outlook do: nothing is lost, and `move_folder` puts it back. Where Trash takes no
    /// folders, its mail goes to Trash and the emptied folders are deleted. On Gmail (labels:
    /// the mail stays in All Mail), for a folder already in Trash, or on an account without
    /// one, it's deleted on the server for good, unless the server counts more than `seen`
    /// messages in it (the number the user was warned about; 0 when not): then nothing is
    /// deleted and the count comes back, to warn about. Not Inbox, Sent, Trash and the like.
    pub async fn delete_folder(&self, folder_id: i64, seen: u32) -> Result<FolderDeleted> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("no such folder"))?;
        let account = self.store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
        let folders = self.store.folders(account_id)?;
        let f = folders.iter().find(|f| f.id == folder_id).ok_or_else(|| anyhow!("no such folder"))?;
        if !folder_rules::deletable(f) {
            bail!("{} can't be deleted.", f.display_name);
        }
        let doomed = folder_rules::with_subfolders(&folders, f);
        if let Some(locked) = doomed.iter().find(|d| !folder_rules::deletable(d)) {
            bail!("{} can't be deleted: {} is in it.", f.display_name, locked.display_name);
        }
        let touches: Vec<i64> = doomed.iter().map(|d| d.id).collect();
        let raws: Vec<(String, bool)> = doomed.iter().map(|d| (d.raw_name.clone(), d.selectable)).collect();
        let trash = folder_rules::trash_for(account.provider, &folders, f);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let op = match trash {
            Some(t) => sync::FolderOp::Move {
                raw: f.raw_name.clone(),
                subfolders: raws.iter().filter(|(r, _)| *r != f.raw_name).map(|(r, _)| r.clone()).collect(),
                to: Some(t.raw_name.clone()),
                name: folder_rules::free_name(&folders, Some(t), f.path.last().map(String::as_str).unwrap_or("Folder")),
                fallback: true,
                folders: raws,
            },
            None => sync::FolderOp::Delete { folders: raws, seen },
        };
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.folder_op(sync::FolderRequest { op, touches, reply: tx }),
            None => bail!("This account isn't connected."),
        }
        Ok(match folder_reply(rx).await? {
            sync::FolderDone::Deleted => FolderDeleted { deleted: true, messages: seen, trashed: false, kept: false },
            sync::FolderDone::HasMessages(messages) => FolderDeleted { deleted: false, messages, trashed: false, kept: false },
            sync::FolderDone::Moved(_) => FolderDeleted { deleted: true, messages: 0, trashed: true, kept: true },
            sync::FolderDone::MailMoved => FolderDeleted { deleted: true, messages: 0, trashed: true, kept: false },
            other => bail!("unexpected: {other:?}"),
        })
    }

    /// Move a folder (its subfolders along) under `parent_id` (None: at the top of the
    /// account), as `name`: a folder put in Trash by `delete_folder`, back where it was (Undo).
    /// It keeps its id, messages and sync state.
    pub async fn move_folder(&self, folder_id: i64, parent_id: Option<i64>, name: &str) -> Result<()> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("no such folder"))?;
        let folders = self.store.folders(account_id)?;
        let f = folders.iter().find(|f| f.id == folder_id).ok_or_else(|| anyhow!("no such folder"))?;
        if !folder_rules::deletable(f) {
            bail!("{} can't be moved.", f.display_name);
        }
        let parent = match parent_id {
            Some(id) => Some(folders.iter().find(|p| p.id == id).ok_or_else(|| anyhow!("The folder it was in is gone."))?),
            None => folder_rules::top_parent(&folders),
        };
        if let Some(clash) = folder_rules::sibling_named(&folders, parent, name).filter(|c| c.id != f.id) {
            bail!("There's already a folder called “{}” there.", clash.path.last().cloned().unwrap_or_default());
        }
        let moved = folder_rules::with_subfolders(&folders, f);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let op = sync::FolderOp::Move {
            raw: f.raw_name.clone(),
            subfolders: moved.iter().filter(|g| g.id != f.id).map(|g| g.raw_name.clone()).collect(),
            to: parent.map(|p| p.raw_name.clone()),
            name: name.to_string(),
            fallback: false,
            folders: Vec::new(),
        };
        let touches = moved.iter().map(|g| g.id).collect();
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.folder_op(sync::FolderRequest { op, touches, reply: tx }),
            None => bail!("This account isn't connected."),
        }
        match folder_reply(rx).await? {
            sync::FolderDone::Moved(_) => Ok(()),
            other => bail!("unexpected: {other:?}"),
        }
    }

    /// Rename a folder (its subfolders move along), keeping it where it is. Not Inbox, Sent,
    /// Trash and the like. Its id, messages and sync state are kept.
    pub async fn rename_folder(&self, folder_id: i64, name: &str) -> Result<()> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("no such folder"))?;
        let folders = self.store.folders(account_id)?;
        let f = folders.iter().find(|f| f.id == folder_id).ok_or_else(|| anyhow!("no such folder"))?;
        if !folder_rules::deletable(f) {
            bail!("{} can't be renamed.", f.display_name);
        }
        let parent_path = &f.path[..f.path.len().saturating_sub(1)];
        let parent = folders.iter().find(|p| p.path == parent_path);
        if parent_path.is_empty()
            && self.store.accounts()?.iter().any(|a| a.id == account_id && a.provider == Provider::Gmail)
            && let Some(why) = folder_rules::gmail_reserved(name)
        {
            bail!(why);
        }
        if let Some(clash) = folder_rules::sibling_named(&folders, parent, name).filter(|c| c.id != f.id) {
            bail!("There's already a folder called “{}” there.", clash.path.last().cloned().unwrap_or_default());
        }
        if f.path.last().is_some_and(|l| l == name.trim()) {
            return Ok(());
        }
        let renamed = folder_rules::with_subfolders(&folders, f);
        let subfolders = renamed.iter().filter(|g| g.id != f.id).map(|g| g.raw_name.clone()).collect();
        let touches = renamed.iter().map(|g| g.id).collect();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let op = sync::FolderOp::Rename { raw: f.raw_name.clone(), subfolders, name: name.to_string() };
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.folder_op(sync::FolderRequest { op, touches, reply: tx }),
            None => bail!("This account isn't connected."),
        }
        match folder_reply(rx).await? {
            sync::FolderDone::Renamed(_) => Ok(()),
            other => bail!("unexpected: {other:?}"),
        }
    }

    /// Per account, how many changes (server commands) are waiting to be sent: a big batch of
    /// label changes goes at about one a second on Gmail.
    pub fn pending_actions(&self) -> Result<Vec<PendingActions>> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
        Ok(self.store.pending_action_counts(now)?.into_iter().map(|(account_id, commands)| PendingActions { account_id, commands }).collect())
    }

    pub fn open_folder(&self, folder_id: i64) -> Result<()> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("no such folder"))?;
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.focus(folder_id);
        }
        Ok(())
    }

    /// Check every account for new mail now (the user asked: a refresh button, F5). Returns
    /// once every account has (or after a while: see `sync::CHECK_WAIT`).
    pub async fn check_now(&self) {
        let checks: Vec<_> = self.running.lock().unwrap().values().map(|s| s.check_now()).collect();
        futures::future::join_all(checks).await;
    }

    pub fn list_messages(&self, folder_id: i64, offset: u32, limit: u32) -> Result<MessagePage> {
        self.store.list_messages(folder_id, offset, limit)
    }

    /// A page of the folder's messages in `sort`'s order.
    pub fn list_messages_by(&self, folder_id: i64, sort: sort::ListSort, filter: &sort::ListFilter, offset: u32, limit: u32) -> Result<MessagePage> {
        self.store.list_messages_by(folder_id, sort, filter, offset, limit)
    }

    /// The groups of a folder's list (see `Store::list_groups`).
    pub fn list_groups(&self, folder_id: i64, threaded: bool, sort: sort::ListSort, filter: &sort::ListFilter, bounds: &[i64]) -> Result<Vec<sort::ListGroup>> {
        self.store.list_groups(folder_id, threaded, sort, filter, bounds)
    }

    /// An attachment's (name, mime, bytes): from the stored message, the attachment cache, or
    /// (for attachments omitted from the body download) fetched from the server and cached.
    pub async fn attachment(&self, message_id: i64, index: usize) -> Result<(String, String, Vec<u8>)> {
        if let Some(f) = self.files.get(message_id) {
            return mime::stored_attachment(&f.raw, index).ok_or_else(|| anyhow!("attachment not found"));
        }
        let raw = self
            .store
            .body(message_id)?
            .ok_or_else(|| anyhow!("This message hasn't been downloaded yet."))?;
        let stored = mime::stored_attachment_count(&raw);
        if index < stored {
            return mime::stored_attachment(&raw, index).ok_or_else(|| anyhow!("attachment not found"));
        }
        let omitted: Vec<partial::OmittedPart> = self
            .store
            .omitted(message_id)?
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default();
        let ordinal = index - stored;
        let part = omitted.get(ordinal).ok_or_else(|| anyhow!("attachment not found"))?;
        if let Some(data) = self.store.cached_attachment(message_id, index)? {
            return Ok((part.name.clone(), part.mime.clone(), data));
        }
        let account_id = self.store.message_account(message_id)?.ok_or_else(|| anyhow!("no such message"))?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = sync::PartRequest {
            message_id,
            whole: false,
            ordinal,
            section: part.section.clone(),
            encoding: part.encoding.clone(),
            reply: tx,
        };
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.fetch_part(req),
            None => return Err(anyhow!("This account isn't connected.")),
        }
        let data = rx.await.map_err(|_| anyhow!("download was canceled"))??;
        self.store.cache_attachment(message_id, index, &data)?;
        Ok((part.name.clone(), part.mime.clone(), data))
    }

    /// Which of a message's attachments (their `index`) have one of `words` (lowercase, as
    /// typed in search) in their name or, with `attachment_search` on, their text: those stored
    /// with the body and those downloaded since.
    /// Read now, not from the index (which only knows the message): a large PDF can take a few
    /// seconds.
    pub fn attachment_matches(&self, message_id: i64, words: &[String]) -> Result<Vec<usize>> {
        let Some(raw) = self.store.body(message_id)? else { return Ok(Vec::new()) };
        // Their text only if the user turned that on (PDFs through the helper, like search).
        let read = self.store.attachment_search()?;
        let stored = mime::stored_attachment_parts(&raw);
        let omitted: Vec<partial::OmittedPart> = self.store.omitted(message_id)?.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let mut files: Vec<(usize, String, String, Vec<u8>)> = Vec::new();
        let n = stored.len();
        for (i, (name, mime, data)) in stored.into_iter().enumerate() {
            files.push((i, name, mime, data));
        }
        for idx in self.store.cached_attachment_indices(message_id)? {
            if let (Some(part), Some(data)) = (idx.checked_sub(n).and_then(|o| omitted.get(o)), self.store.cached_attachment(message_id, idx)?) {
                files.push((idx, part.name.clone(), part.mime.clone(), data));
            }
        }
        let mut out: Vec<usize> = files
            .into_iter()
            .filter(|(_, name, mime, data)| {
                mime::has_word_prefix(name, words) || read && mime::attachment_text(name, mime, data).is_some_and(|t| mime::has_word_prefix(&t, words))
            })
            .map(|(i, ..)| i)
            .collect();
        out.sort_unstable();
        Ok(out)
    }

    /// The whole message as sent (RFC 822 bytes) and its subject: the stored copy when it's
    /// complete, else downloaded (bodies kept without their attachments). For forwarding as an
    /// attachment, and saving it.
    pub async fn whole_message(&self, message_id: i64) -> Result<(Vec<u8>, String)> {
        if let Some(f) = self.files.get(message_id) {
            return Ok((f.raw.to_vec(), mime::parse_header_block(&f.raw).subject));
        }
        let subject = self.store.message_subject(message_id)?.unwrap_or_default();
        let complete = self.store.omitted(message_id)?.is_none_or(|j| j.trim().is_empty() || j.trim() == "[]");
        if complete && let Some(raw) = self.store.body(message_id)? {
            return Ok((raw, subject));
        }
        let account_id = self.store.message_account(message_id)?.ok_or_else(|| anyhow!("no such message"))?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = sync::PartRequest { message_id, whole: true, ordinal: 0, section: None, encoding: None, reply: tx };
        match self.running.lock().unwrap().get(&account_id) {
            Some(s) => s.fetch_part(req),
            None => return Err(anyhow!("This account isn't connected.")),
        }
        let raw = rx.await.map_err(|_| anyhow!("download was canceled"))??;
        Ok((raw, subject))
    }

    /// The file name `whole_message` is saved under (Save message as…): its subject, `.eml`.
    pub fn message_file_name(&self, message_id: i64) -> Result<String> {
        if let Some(f) = self.files.get(message_id) {
            return Ok(mime::safe_file_name(&eml_name(&mime::parse_header_block(&f.raw).subject)));
        }
        self.store.message_account(message_id)?.ok_or_else(|| anyhow!("no such message"))?;
        Ok(mime::safe_file_name(&eml_name(&self.store.message_subject(message_id)?.unwrap_or_default())))
    }

    /// Open the message in a file's bytes (`.eml`), to be shown in a window of its own: its id,
    /// until `close_file_message`. It isn't added to the mail.
    pub fn open_file_message(&self, bytes: &[u8]) -> Result<i64> {
        self.files.open(bytes)
    }

    pub fn close_file_message(&self, id: i64) {
        self.files.close(id);
    }

    /// A message's source as text (the whole message as sent; downloaded if it's kept here
    /// without its attachments).
    pub async fn message_source(&self, message_id: i64) -> Result<String> {
        let (raw, _) = self.whole_message(message_id).await?;
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }

    /// Number of attachments (stored + omitted) and the message subject, for "save all".
    pub fn attachment_summary(&self, message_id: i64) -> Result<(usize, String)> {
        if let Some(f) = self.files.get(message_id) {
            return Ok((mime::stored_attachment_count(&f.raw), mime::parse_header_block(&f.raw).subject));
        }
        let raw = self.store.body(message_id)?.ok_or_else(|| anyhow!("This message hasn't been downloaded yet."))?;
        let stored = mime::stored_attachment_count(&raw);
        let omitted: Vec<partial::OmittedPart> = self
            .store
            .omitted(message_id)?
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default();
        let subject = mail_parser::MessageParser::default()
            .parse_headers(&raw)
            .and_then(|m| m.subject().map(crate::mime::clean_subject))
            .unwrap_or_default();
        Ok((stored + omitted.len(), subject))
    }

    /// Apply a user action to messages viewed in `folder_id`: locally at once, on the server via
    /// the outbox (moves after the undo window). Returns the op id to pass to `undo_action`.
    pub fn apply_action(&self, action: actions::Action, message_ids: &[i64], folder_id: i64) -> Result<ActionResult> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("unknown folder"))?;
        // A draft written here (in the composer or by an AI app) that the server doesn't have as
        // it is (not uploaded yet, #24): deleting its copy in Drafts deletes the draft. One it has
        // goes to Trash like any message. Not `discard_draft`: that's
        // the composer's "never mind", which puts back a server draft this one replaced; one
        // deleted on purpose leaves that in Trash, or it would come back to Drafts. So is the
        // copy of a message the server refused to send (in Sent), or to be sent later (in Drafts):
        // deleting it drops the message.
        let mut kept = Vec::with_capacity(message_ids.len());
        if matches!(action, actions::Action::Trash | actions::Action::DeleteForever) {
            for &id in message_ids {
                if let Some(draft) = self.store.message_draft(id)?.map(|d| Ok::<_, anyhow::Error>((d, self.store.draft_is_on_server(d)?))).transpose()?.and_then(|(d, there)| (!there).then_some(d)) {
                    self.delete_draft(draft)?;
                } else if let Some(outgoing) = self.store.failed_send_of(id)? {
                    self.cancel_send(outgoing)?;
                } else if let Some((waiting, _)) = self.store.waiting(id)?.filter(|_| self.store.is_local_copy(id).unwrap_or(false)) {
                    match waiting {
                        store::Waiting::Here(outgoing) => drop(self.cancel_send(outgoing)?),
                        // On its way to the server's Drafts: from there too.
                        store::Waiting::Server(_, outgoing) => {
                            let folder_ids = self.store.throw_away_waiting(outgoing.unwrap_or_default())?;
                            if let Some(s) = self.running.lock().unwrap().get(&account_id) {
                                s.wake_sender();
                            }
                            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids });
                            let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
                        }
                    }
                } else {
                    kept.push(id);
                }
            }
            if kept.is_empty() {
                return Ok(ActionResult { op_id: None, undoable: false, changed: !message_ids.is_empty() });
            }
        }
        let dropped = !kept.is_empty() && kept.len() < message_ids.len();
        let message_ids = if kept.is_empty() { message_ids } else { &kept };
        if matches!(action, actions::Action::Archive | actions::Action::Move { .. } | actions::Action::Spam) {
            for &id in message_ids {
                if self.store.waiting(id)?.is_some() {
                    bail!("A message to be sent later stays in Drafts until then: edit it to stop it going out, or delete it.");
                }
            }
        }
        // A chat's mark on a message going to Trash or Spam: the conversation stays a chat.
        let leaving = matches!(action, actions::Action::Trash | actions::Action::DeleteForever | actions::Action::Spam);
        let mut chats = Vec::new();
        if leaving {
            for &id in message_ids {
                if crate::tags::parse(&self.store.message_keywords(id)?).iter().any(|k| k == crate::tags::CHAT_KEYWORD) {
                    chats.extend(self.store.message_thread_id(id)?);
                }
            }
        }
        let mut result = queue_action(&self.store, &self.events, action, message_ids, folder_id)?;
        result.changed |= dropped;
        if result.op_id.is_some() {
            if let Some(s) = self.running.lock().unwrap().get(&account_id) {
                s.wake_outbox();
            }
        }
        for thread_id in chats {
            if let Err(e) = self.keep_chat_mark(thread_id, message_ids) {
                tracing::warn!("keeping a chat's mark: {e:#}");
            }
        }
        Ok(result)
    }

    /// What a move or copy to a folder of another account (#107) takes at a time, for now: each
    /// message is downloaded and kept here (`transfer_bodies`) before the action is queued.
    pub const TRANSFER_MAX_MESSAGES: usize = 1_000;
    pub const TRANSFER_MAX_BYTES: u64 = 500 * 1024 * 1024;

    /// The transfers of a move (or with `copy`, a copy) of messages of `account` to
    /// `target_folder` of `target` (#107):
    /// each message whole, downloaded first (`whole_message`: this account must be connected for
    /// one kept here without its attachments) and kept apart (`stage_transfer_body`), with its
    /// flags, tags where that server is known to keep them, and its date. Returns the commands
    /// and the messages kept for them, to queue together (`enqueue_transfer`); on an error,
    /// those kept so far are dropped.
    async fn transfers(&self, message_ids: &[i64], account: &Account, target: &Account, target_folder: &str, copy: bool) -> Result<(Vec<actions::ServerOp>, Vec<i64>)> {
        let (moved, verb, moving, mv) = if copy { ("copied", "Copy to", "Copying", "copy") } else { ("moved", "Move to", "Moving", "move") };
        if target.mail_graph {
            bail!("Mail can't be {moved} to {} yet: its mail goes through Microsoft Graph, which only takes drafts.", target.email);
        }
        for &id in message_ids {
            if self.store.message_account(id)? != Some(account.id) {
                bail!("{verb} another account takes the mail of one account at a time.");
            }
            if self.store.message_draft(id)?.is_some() || self.store.failed_send_of(id)?.is_some() || self.store.waiting(id)?.is_some() {
                bail!("A draft, or a message that wasn't sent, can't be {moved} to another account: send it or delete it first.");
            }
        }
        let bytes = self.store.messages_size(message_ids)?;
        if message_ids.len() > Self::TRANSFER_MAX_MESSAGES || bytes > Self::TRANSFER_MAX_BYTES {
            bail!(
                "{moving} to another account takes up to {} messages or {} MB at a time for now (each is downloaded first), and these are {} messages, {} MB: {mv} them in smaller parts.",
                Self::TRANSFER_MAX_MESSAGES,
                Self::TRANSFER_MAX_BYTES / (1024 * 1024),
                message_ids.len(),
                bytes.div_ceil(1024 * 1024)
            );
        }
        // Tags only where that server is known to keep them (one that refuses them would undo
        // the whole move); a reminder stays behind (it would bring the message back to that
        // account's Inbox).
        let keywords = target.keywords == Some(true);
        let mut ops = Vec::with_capacity(message_ids.len());
        let mut staged = Vec::with_capacity(message_ids.len());
        let made: Result<()> = async {
            for &id in message_ids {
                let (raw, _) = self.whole_message(id).await.map_err(|e| anyhow!("Couldn't download a message to {mv} it: {e:#}"))?;
                let body = self.store.stage_transfer_body(&raw)?;
                staged.push(body);
                let bits = self.store.message_flags(id)?;
                let mut flags: Vec<String> = [(flags::SEEN, "\\Seen"), (flags::FLAGGED, "\\Flagged"), (flags::ANSWERED, "\\Answered")]
                    .iter()
                    .filter(|(bit, _)| bits & bit != 0)
                    .map(|(_, f)| f.to_string())
                    .collect();
                if keywords {
                    flags.extend(
                        crate::tags::parse(&self.store.message_keywords(id)?)
                            .into_iter()
                            .filter(|k| !k.starts_with(crate::tags::SNOOZE_PREFIX)),
                    );
                }
                ops.push(actions::ServerOp::Transfer {
                    account_id: target.id,
                    folder: target_folder.to_string(),
                    body,
                    flags: format!("({})", flags.join(" ")),
                    date: self.store.message_date(id)?,
                    message_id: self.store.message_id_header(id)?.map(|m| m.trim_start_matches('<').trim_end_matches('>').to_string()),
                });
            }
            Ok(())
        }
        .await;
        if let Err(e) = made {
            let _ = self.store.drop_staged_transfer_bodies(&staged);
            return Err(e);
        }
        Ok((ops, staged))
    }

    /// Copy messages viewed in `folder_id` to `target_folder_id`, a folder of another account
    /// (#107): the transfers of a move to it, and nothing taken out here, as one queued action,
    /// so Undo takes it back within the usual time. Nothing changes here: the copies show there
    /// once that account syncs the folder, and this account's sync doesn't wait for it
    /// (`Store::has_pending_ops`).
    pub async fn copy_to_account(&self, message_ids: &[i64], folder_id: i64, target_folder_id: i64) -> Result<ActionResult> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("unknown folder"))?;
        let (target_id, target_folder) =
            self.store.folder(target_folder_id)?.ok_or_else(|| anyhow!("The folder it's copied to isn't there any more."))?;
        if target_id == account_id {
            bail!("Copy to… is for another account's folders.");
        }
        let accounts = self.store.accounts()?;
        let find = |id: i64| accounts.iter().find(|a| a.id == id).ok_or_else(|| anyhow!("no such account"));
        let (account, target) = (find(account_id)?, find(target_id)?);
        let (ops, staged) = self.transfers(message_ids, account, target, &target_folder, true).await?;
        let queued: Result<i64> = (|| {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as i64;
            // No snapshot and no folders: nothing here to put back if it's refused (flags the user
            // changes meanwhile stay as they are), and the transfer has the other account sync its
            // folder itself.
            self.store.enqueue_transfer(account_id, &serde_json::to_string(&ops)?, &serde_json::to_string(&store::Snapshot::default())?, "[]", now + actions::UNDO_WINDOW_MS, &staged)
        })();
        let op_id = match queued {
            Ok(id) => id,
            Err(e) => {
                let _ = self.store.drop_staged_transfer_bodies(&staged);
                return Err(e);
            }
        };
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.wake_outbox();
        }
        Ok(ActionResult { op_id: Some(op_id), undoable: true, changed: true })
    }

    /// Move messages viewed in `folder_id` to `target_folder_id`, a folder of another account
    /// (#107): each one whole, with its flags, tags and date, added there first, and only then
    /// taken out of this account (to its Trash; on Gmail out of every label, as Gmail's own
    /// delete), as one queued action, so Undo takes it back within the usual time. The action
    /// is stored, with the messages it sends, before anything changes here. Downloads what's
    /// kept here without its attachments first, so this account must be connected.
    pub async fn move_to_account(&self, message_ids: &[i64], folder_id: i64, target_folder_id: i64) -> Result<ActionResult> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("unknown folder"))?;
        let (target_id, target_folder) =
            self.store.folder(target_folder_id)?.ok_or_else(|| anyhow!("The folder it's moved to isn't there any more."))?;
        if target_id == account_id {
            return self.apply_action(actions::Action::Move { target_folder_id }, message_ids, folder_id);
        }
        let accounts = self.store.accounts()?;
        let find = |id: i64| accounts.iter().find(|a| a.id == id).ok_or_else(|| anyhow!("no such account"));
        let (account, target) = (find(account_id)?, find(target_id)?);
        let (mut ops, staged) = self.transfers(message_ids, account, target, &target_folder, false).await?;
        let queued: Result<(i64, actions::Planned, Vec<i64>)> = (|| {
            // Taken out here: to Trash, or for good from Trash and Spam.
            let role = self.store.folders(account_id)?.into_iter().find(|f| f.id == folder_id).and_then(|f| f.role);
            let removal = if matches!(role, Some(FolderRole::Trash | FolderRole::Junk)) { actions::Action::DeleteForever } else { actions::Action::Trash };
            let mut chats = Vec::new();
            for &id in message_ids {
                if crate::tags::parse(&self.store.message_keywords(id)?).iter().any(|k| k == crate::tags::CHAT_KEYWORD) {
                    chats.extend(self.store.message_thread_id(id)?);
                }
            }
            let gmail = account.provider == Provider::Gmail;
            let planned = actions::plan(&self.store, account_id, gmail, removal, message_ids, folder_id)?;
            let snapshot = self.store.snapshot(message_ids)?;
            // Added there first: the commands taking them out here go only once that's done.
            ops.extend(planned.ops.iter().cloned());
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as i64;
            let op_id = self.store.enqueue_transfer(
                account_id,
                &serde_json::to_string(&ops)?,
                &serde_json::to_string(&snapshot)?,
                &serde_json::to_string(&planned.folders)?,
                now + planned.delay_ms,
                &staged,
            )?;
            Ok((op_id, planned, chats))
        })();
        let (op_id, planned, chats) = match queued {
            Ok(q) => q,
            Err(e) => {
                let _ = self.store.drop_staged_transfer_bodies(&staged);
                return Err(e);
            }
        };
        // Stored: now it changes here (if that fails, the action goes, with its messages).
        let mut changed = match self.store.apply_local(&planned.change) {
            Ok(changed) => changed,
            Err(e) => {
                let _ = self.store.cancel_op(op_id);
                return Err(e);
            }
        };
        for id in message_ids {
            changed.extend(self.store.message_folder_ids(*id)?);
        }
        changed.sort_unstable();
        changed.dedup();
        let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: changed });
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.wake_outbox();
        }
        for thread_id in chats {
            if let Err(e) = self.keep_chat_mark(thread_id, message_ids) {
                tracing::warn!("keeping a chat's mark: {e:#}");
            }
        }
        Ok(ActionResult { op_id: Some(op_id), undoable: planned.delay_ms > 0, changed: true })
    }

    /// A conversation is shown as a chat on every device (#131): the `$chat` keyword
    /// (`tags::CHAT_KEYWORD`) on at least one of its messages, its newest outside Trash and Spam
    /// when it has none (and on another should that one be deleted, `keep_chat_mark`). Off: from
    /// each that has it, those in Trash and Spam too. Here it's recorded with the conversation
    /// (`Store::record_chat`), which is what the app goes by.
    pub fn set_chat(&self, thread_id: i64, on: bool) -> Result<()> {
        let marks = self.store.chat_marks(thread_id)?;
        if on {
            if !marks.is_empty() {
                return self.store.record_chat(thread_id, true);
            }
            let Some((id, folder)) = self.store.chat_mark_place(thread_id, &[])? else {
                bail!("This conversation has no message outside Trash and Spam to show as a chat.");
            };
            self.chat_keyword(id, folder, true)?;
            return self.store.record_chat(thread_id, true);
        }
        for (id, folder) in marks.into_iter().chain(self.store.binned_chat_marks(thread_id)?) {
            self.chat_keyword(id, folder, false)?;
        }
        // (Also when none of its messages here has the mark: the one that did was deleted elsewhere.)
        self.store.record_chat(thread_id, false)
    }

    /// The marked message of a chat went to Trash or Spam (`gone`): the mark goes on another.
    fn keep_chat_mark(&self, thread_id: i64, gone: &[i64]) -> Result<()> {
        if !self.store.chat_marks(thread_id)?.is_empty() {
            return Ok(());
        }
        match self.store.chat_mark_place(thread_id, gone)? {
            Some((id, folder)) => self.chat_keyword(id, folder, true),
            None => Ok(()),
        }
    }

    fn chat_keyword(&self, id: i64, folder: i64, on: bool) -> Result<()> {
        let action = actions::Action::SetKeyword { keyword: crate::tags::CHAT_KEYWORD.into(), on };
        self.apply_action(action, &[id], folder).map(|_| ())
    }

    /// The conversations shown as chats (see `Store::list_chats`).
    pub fn list_chats(&self, account_id: Option<i64>, extra: &[i64], offset: u32, limit: u32) -> Result<ThreadPage> {
        self.store.list_chats(account_id, extra, offset, limit)
    }

    /// The user's own name for a chat (see `Store::set_chat_name`).
    pub fn set_chat_name(&self, thread_id: i64, name: &str) -> Result<()> {
        self.store.set_chat_name(thread_id, name)
    }

    /// A new message's chat, for a notification that says it's one: None when its
    /// conversation isn't shown as a chat (or only on this computer, `chat.threads`).
    pub fn chat_note(&self, message_id: i64) -> Result<Option<ChatNote>> {
        let Some(mut note) = self.store.chat_note(message_id)? else { return Ok(None) };
        // What it adds, from its body (stored before it's announced): not the quote a chat's
        // reply has above its answer. Without one, the start of its text.
        if note.reaction.is_none()
            && let Some(text) = self.store.body(message_id)?.and_then(|raw| crate::mime::chat_text(&raw))
        {
            note.text = Some(text);
        }
        Ok(Some(note))
    }

    /// The picture for a sender's address (a data: URL): their own when they're a Google
    /// contact with a photo, else their domain's, from what's kept or looked up now (see
    /// `icons`). None: no picture (a shared mail service, or the domain has none).
    /// `vouched`: the message is vouched for by its domain (`MessageSummary.from_vouched`), or
    /// it's not a message (a contact): a domain's logo or icon only then, so a forged message
    /// doesn't wear the company's picture (#103).
    pub async fn sender_icon(&self, addr: &str, scope: icons::PictureScope, vouched: bool) -> Result<Option<String>> {
        match self.contact_photo(addr).await {
            Ok(Some(photo)) => return Ok(Some(photo)),
            Ok(None) => {}
            Err(e) => tracing::warn!("contact photo for a sender: {e:#}"),
        }
        if !vouched {
            return Ok(None);
        }
        let Some(domain) = icons::icon_domain(addr) else { return Ok(None) };
        match scope {
            icons::PictureScope::Contacts => return Ok(None),
            icons::PictureScope::Known if !self.known_domain(&domain)? => return Ok(None),
            _ => {}
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64;
        if let Some((icon, fetched)) = self.store.sender_icon(&domain)? {
            let fresh = now - fetched < if icon.is_some() { ICON_KEEP_SECS } else { ICON_MISS_SECS };
            if fresh {
                return Ok(icon.map(|i| i.data_url()));
            }
        }
        let cell = self.icon_lookups.lock().unwrap().entry(domain.clone()).or_default().clone();
        let url = cell
            .get_or_init(|| async {
                let _slot = self.icon_slots.acquire().await.ok();
                let found = match tokio::time::timeout(std::time::Duration::from_secs(25), icons::fetch(&domain)).await {
                    Ok(Ok(found)) => found,
                    Ok(Err(e)) => {
                        tracing::debug!(domain, "sender picture: {e:#}");
                        None
                    }
                    Err(_) => None,
                };
                if let Err(e) = self.store.save_sender_icon(&domain, found.as_ref(), now) {
                    tracing::warn!("keeping a sender picture: {e:#}");
                }
                found.map(|i| i.data_url())
            })
            .await
            .clone();
        self.icon_lookups.lock().unwrap().remove(&domain);
        Ok(url)
    }

    /// Where these messages' senders' mail is kept: (folder, count), most first.
    pub fn sender_folders(&self, message_ids: &[i64]) -> Result<Vec<(i64, u32)>> {
        self.store.sender_folder_counts(message_ids)
    }

    /// The list's row ids from `offset` (see `Store::list_item_ids`).
    pub fn list_item_ids(
        &self,
        folder_id: i64,
        threaded: bool,
        sort: sort::ListSort,
        filter: &sort::ListFilter,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<i64>> {
        self.store.list_item_ids(folder_id, threaded, sort, filter, offset, limit)
    }

    /// The messages behind several picked rows, and their state for the action bar.
    pub fn selection_info(&self, folder_id: i64, items: &[i64], threaded: bool) -> Result<SelectionInfo> {
        let rows = self.store.selection_messages(folder_id, items, threaded)?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64;
        Ok(SelectionInfo {
            any_unread: rows.iter().any(|r| r.1 & flags::SEEN == 0),
            all_flagged: !rows.is_empty() && rows.iter().all(|r| r.1 & flags::FLAGGED != 0),
            tag_sets: rows.iter().map(|r| tags::visible(&r.2)).collect(),
            snoozed_until: rows.iter().filter_map(|r| tags::snoozed_until(&r.2)).filter(|&t| t > now).max(),
            size: rows.iter().map(|r| r.3).sum(),
            sizes: rows.iter().map(|r| r.3).collect(),
            subjects: rows.iter().map(|r| r.4.clone()).collect(),
            ids: rows.into_iter().map(|r| r.0).collect(),
        })
    }

    /// Mark every message in a folder read (on the server too, in one command per folder).
    /// Returns how many were unread.
    pub fn mark_folder_read(&self, folder_id: i64) -> Result<usize> {
        let ids = self.store.unread_in_folder(folder_id)?;
        if !ids.is_empty() {
            self.apply_action(actions::Action::Read, &ids, folder_id)?;
        }
        Ok(ids.len())
    }

    /// Delete every message in Trash or Spam for good (on the server too, a few hundred to a
    /// command), after the undo window as any action. Only the ones already synced: mail that
    /// arrives meanwhile stays.
    pub fn empty_folder(&self, folder_id: i64) -> Result<FolderEmptied> {
        let (account_id, _) = self.store.folder(folder_id)?.ok_or_else(|| anyhow!("unknown folder"))?;
        let role = self.store.folders(account_id)?.into_iter().find(|f| f.id == folder_id).and_then(|f| f.role);
        if !matches!(role, Some(model::FolderRole::Trash | model::FolderRole::Junk)) {
            bail!("Only Trash and Spam can be emptied.");
        }
        let ids = self.store.all_in_folder(folder_id)?;
        let action = if ids.is_empty() {
            ActionResult { op_id: None, undoable: false, changed: false }
        } else {
            self.apply_action(actions::Action::DeleteForever, &ids, folder_id)?
        };
        Ok(FolderEmptied { count: ids.len(), action })
    }

    /// Undo an action that hasn't been sent yet (within the undo window).
    pub fn undo_action(&self, op_id: i64) -> Result<()> {
        let snapshot = self
            .store
            .cancel_op(op_id)?
            .ok_or_else(|| anyhow!("Too late to undo: the change was already sent to the server."))?;
        let snapshot: store::Snapshot = serde_json::from_str(&snapshot)?;
        let mut changed = self.store.restore(&snapshot)?;
        changed.extend(snapshot.entries.iter().map(|e| e.folder_id));
        changed.sort_unstable();
        changed.dedup();
        let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: changed.clone() });
        for (account_id, _) in changed.iter().filter_map(|f| self.store.folder(*f).ok().flatten()).collect::<std::collections::HashSet<_>>() {
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        }
        Ok(())
    }

    /// A message's Message-ID header (kept by a notification, to find the message again if
    /// another app moves it before the click).
    pub fn message_id_header(&self, id: i64) -> Result<Option<String>> {
        self.store.message_id_header(id)
    }

    /// Where message `id`, last seen in `folder_id`, is now (folder, message): see
    /// [`Store::whereabouts`].
    pub fn whereabouts(&self, folder_id: i64, id: i64, header: Option<&str>) -> Result<Option<(i64, i64)>> {
        self.store.whereabouts(folder_id, id, header)
    }

    pub fn index_of(&self, folder_id: i64, id: i64, threaded: bool, sort: sort::ListSort, filter: &sort::ListFilter) -> Result<Option<u32>> {
        self.store.index_of_by(folder_id, id, threaded, sort, filter)
    }

    /// Where a message shows in the folder's list: its row (the message, or with `threaded` its
    /// conversation) and that row's position; None if it isn't in the folder.
    pub fn locate_message(
        &self,
        folder_id: i64,
        message_id: i64,
        threaded: bool,
        sort: sort::ListSort,
        filter: &sort::ListFilter,
    ) -> Result<Option<(i64, u32)>> {
        let item = if threaded { self.store.message_thread_id(message_id)? } else { Some(message_id) };
        let Some(item) = item else { return Ok(None) };
        Ok(self.store.index_of_by(folder_id, item, threaded, sort, filter)?.map(|i| (item, i)))
    }

    /// A message's detail, downloading its body first if it isn't local yet (waits up to 30 s).
    pub async fn detail_now(&self, id: i64) -> Result<MessageDetail> {
        let mut rx = self.events.subscribe();
        if let Some(d) = self.get_message(id)? {
            return Ok(d);
        }
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Err(_) => bail!("Couldn't download the original message."),
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => bail!("shutting down"),
                Ok(_) => {}
            }
            if let Some(d) = self.get_message(id)? {
                return Ok(d);
            }
        }
    }

    /// Prefill a reply, reply-all or forward of message `id`: recipients (Reply-To honoured; our
    /// own address left out), subject, and the quoted original in Gmail's markup.
    pub async fn reply_context(&self, id: i64, mode: ReplyMode) -> Result<ReplyContext> {
        let account_id = self.store.message_account(id)?.ok_or_else(|| anyhow!("no such message"))?;
        let account = self.store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
        let d = self.detail_now(id).await?;
        let raw = self.store.body(id)?.unwrap_or_default();
        // Answered from the address it came to (an alias, a catch-all's), else the default.
        let ids: Vec<identities::Identity> = self.store.identities()?.into_iter().filter(|i| i.account_id == account_id).collect();
        let came_to: Vec<String> = d.to.iter().chain(&d.cc).map(|a| a.addr.clone()).chain(mime::delivered_to(&raw)).collect();
        let from_identity = identities::for_reply(&account.email, &ids, &came_to);
        let original = d.html.clone().unwrap_or_else(|| compose::text_to_html(d.text.as_deref().unwrap_or("")));
        let when = chrono::DateTime::from_timestamp(d.date, 0)
            .map(|t| t.with_timezone(&chrono::Local).format("%a, %b %-d, %Y at %-I:%M %p").to_string())
            .unwrap_or_default();
        if mode == ReplyMode::Forward {
            let list = |l: &[Addr]| l.iter().map(compose::display_addr).collect::<Vec<_>>().join(", ");
            let headers = [
                ("From", compose::display_addr(&d.from)),
                ("Date", compose::escape_html(&when)),
                ("Subject", compose::escape_html(&d.subject)),
                ("To", list(&d.to)),
                ("Cc", list(&d.cc)),
            ];
            return Ok(ReplyContext {
                account_id,
                to: vec![],
                cc: vec![],
                subject: compose::forward_subject(&d.subject),
                quote_html: compose::forward_quote(&headers, &original),
                replying_to: None,
                forwarding: Some(id),
                attachments: d.attachments,
                from_identity,
                remote_allowed: d.remote_allowed,
            });
        }
        let orig = compose::Original {
            from: vec![d.from.clone()],
            reply_to: mime::reply_to(&raw),
            to: d.to.clone(),
            cc: d.cc.clone(),
            ..Default::default()
        };
        let own: Vec<String> = std::iter::once(account.email.clone()).chain(ids.iter().map(|i| i.email.clone())).collect();
        let (to, cc) = compose::reply_recipients(&orig, &own, mode == ReplyMode::ReplyAll);
        let attribution = format!("On {}, {} wrote:", compose::escape_html(&when), compose::display_addr(&d.from));
        Ok(ReplyContext {
            account_id,
            to,
            cc,
            subject: compose::reply_subject(&d.subject),
            quote_html: compose::reply_quote(&attribution, &original),
            replying_to: Some(id),
            forwarding: None,
            attachments: vec![],
            from_identity,
            remote_allowed: d.remote_allowed,
        })
    }

    /// Every account's other addresses to send as.
    pub fn identities(&self) -> Result<Vec<identities::Identity>> {
        self.store.identities()
    }

    /// Add (`id` 0) or change an address to send as. Returns its id.
    pub fn save_identity(&self, mut i: identities::Identity) -> Result<i64> {
        let account = self.account(i.account_id)?;
        let others: Vec<identities::Identity> = self.store.identities()?.into_iter().filter(|o| o.account_id == i.account_id).collect();
        if i.id != 0 && !others.iter().any(|o| o.id == i.id) {
            bail!("That address is no longer there.");
        }
        (i.email, i.name) = identities::check(&i, &account.email, &others).map_err(|e| anyhow!(e))?;
        self.store.save_identity(&i)
    }

    pub fn delete_identity(&self, id: i64) -> Result<()> {
        self.store.delete_identity(id)
    }

    /// Queue a message: built now, sent after the undo window (`SEND_DELAY_MS`) unless taken
    /// back with `cancel_send`.
    pub async fn send_message(&self, req: SendRequest) -> Result<SendQueued> {
        self.queue_message(req, true, None).await
    }

    /// `send_message`; `suggest`: its recipients go to the top of the composer's suggestions
    /// (not a list's unsubscribe address).
    async fn queue_message(&self, req: SendRequest, suggest: bool, calendar_reply: Option<String>) -> Result<SendQueued> {
        let account = self.account(req.account_id)?;
        if account.smtp().is_none() {
            bail!("No outgoing (SMTP) server is set for {}: set one in Settings › Accounts › Connection.", account.email);
        }
        let draft_id = req.draft_id;
        let mut msg = self.outgoing_of(&account, &req)?;
        msg.calendar_reply = calendar_reply;
        let recipients = msg.recipients();
        if recipients.is_empty() {
            bail!("Add at least one recipient.");
        }
        if suggest {
            self.note_sent_to(&msg.to.iter().chain(&msg.cc).chain(&msg.bcc).cloned().collect::<Vec<_>>());
        }
        self.attach_files(&req, &mut msg).await?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
        let raw = compose::build(&msg, &compose::new_message_id(&account.email), now.as_secs() as i64)?;
        let delay = req.delay_secs.map_or(SEND_DELAY_MS, |s| (i64::from(s) * 1000).min(MAX_SEND_DELAY_MS));
        let send_at = match req.send_at {
            Some(at) if at <= now.as_millis() as i64 => bail!("That time has passed: choose a later one, or send it now."),
            Some(at) => whole_minute(at),
            None => now.as_millis() as i64 + delay,
        };
        let later = req.send_at.is_some();
        let id = self.store.enqueue_outgoing(&store::NewOutgoing {
            account_id: account.id,
            raw,
            envelope_from: account.email.clone(),
            recipients,
            not_before_ms: send_at,
            replied: req.replying_to,
            forwarded: req.forwarding,
            draft: req.draft.map(|d| d.to_string()),
            scheduled: later.then(|| now.as_millis() as i64 + self.options.later_wait.as_millis() as i64),
        })?;
        if let Some(s) = self.running.lock().unwrap().get(&account.id) {
            s.wake_sender();
        }
        let before = draft_id.map(|d| self.store.draft_copy(d)).transpose()?.flatten().or(req.replaces);
        if let Some(d) = draft_id {
            self.delete_draft(d)?;
        }
        if let Some(old) = req.replaces {
            self.retire_replaced_draft(old);
        }
        // Shown in Sent (and its conversation) right away, marked as sending; one to be sent later
        // in Drafts, until its time comes (`Store::claim_due_outgoing`).
        let folders = self.store.folders(account.id)?;
        let role = |r: FolderRole| folders.iter().find(|f| f.role == Some(r));
        let mut message_id = None;
        if let Some(folder) = later.then(|| role(FolderRole::Drafts)).flatten().or_else(|| role(FolderRole::Sent)) {
            let raw = self.store.outgoing_raw(id)?.unwrap_or_default();
            let copy = if later {
                self.store.insert_scheduled_copy(account.id, folder.id, &raw, id)?
            } else {
                self.store.insert_local_copy(account.id, folder.id, &raw, id)?
            };
            message_id = Some(copy);
            // (Its upload waits for this row.)
            if let Some(s) = self.running.lock().unwrap().get(&account.id).filter(|_| later) {
                s.wake_sender();
            }
            if let Some(before) = before.filter(|_| later) {
                self.replaced(before, copy, folder.id)?;
            }
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: self.store.message_folder_ids(copy)? });
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        }
        Ok(SendQueued { id, send_at, message_id })
    }

    /// Message `from` is `to` now, in `folder_id`: what showed it goes on with that one.
    fn replaced(&self, from: i64, to: i64, folder_id: i64) -> Result<()> {
        if from != to {
            let _ = self.events.send(CoreEvent::MessageReplaced { from, to, folder_id, thread_id: self.store.message_thread_id(to)? });
        }
        Ok(())
    }

    /// Put a request's attachments in its message: files, a forwarded message's, whole messages.
    async fn attach_files(&self, req: &SendRequest, msg: &mut compose::Outgoing) -> Result<()> {
        if let Some(fwd) = req.forwarding {
            for &index in &req.forward_attachments {
                let (name, content_type, data) = self.attachment(fwd, index).await?;
                msg.attachments.push(compose::OutAttachment { name, content_type, data });
            }
        }
        for &id in &req.forward_messages {
            let (data, subject) = self.whole_message(id).await?;
            msg.attachments.push(compose::OutAttachment { name: eml_name(&subject), content_type: "message/rfc822".into(), data });
        }
        for path in &req.attachments {
            let p = std::path::Path::new(path);
            let data = std::fs::read(p).with_context(|| format!("reading {}", p.display()))?;
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "attachment".into());
            msg.attachments.push(compose::OutAttachment { content_type: compose::content_type_for(&name).into(), name, data });
        }
        Ok(())
    }

    fn account(&self, id: i64) -> Result<Account> {
        self.store.accounts()?.into_iter().find(|a| a.id == id).ok_or_else(|| anyhow!("no such account"))
    }

    /// The message a composer request describes (without attachments): From, recipients,
    /// subject, body, and threading headers for a reply.
    fn outgoing_of(&self, account: &Account, req: &SendRequest) -> Result<compose::Outgoing> {
        let ids: Vec<identities::Identity> = self.store.identities()?.into_iter().filter(|i| i.account_id == account.id).collect();
        let from = identities::sender(&account.email, &account.display_name, &ids, req.from_identity)
            .ok_or_else(|| anyhow!("The address to send from is no longer one of {}'s.", account.email))?;
        let mut msg = compose::Outgoing {
            from: Some(from),
            to: req.to.clone(),
            cc: req.cc.clone(),
            bcc: req.bcc.clone(),
            subject: req.subject.clone(),
            html: req.html.clone(),
            ..Default::default()
        };
        if let Some(orig) = req.replying_to.map(|id| self.store.threading_of(id)).transpose()?.flatten() {
            (msg.in_reply_to, msg.references) = compose::reply_threading(&orig);
            // (Only a reply can be a reaction: it's to the message In-Reply-To names.) What other
            // mail programs show goes under the quote the app sends as its body, as an answer.
            msg.reaction = req.reaction.clone().filter(|_| msg.in_reply_to.is_some());
            if let Some(e) = &msg.reaction {
                msg.html = format!("{}{}", msg.html, compose::reaction_html(e));
            }
            // An edit corrects the message it replies to, its text only (#149).
            if req.edit && req.attachments.is_empty() && req.forwarding.is_none() {
                msg.edit_of = msg.in_reply_to.clone();
            }
        }
        Ok(msg)
    }

    /// Save the composer's state as draft `id` (created when None): kept in the core, and
    /// shown in Drafts with "Edit draft". Returns the draft id.
    pub fn save_draft(&self, id: Option<i64>, req: SendRequest) -> Result<i64> {
        let account = self.account(req.account_id)?;
        let state = req.draft.as_ref().map(|d| d.to_string()).unwrap_or_else(|| "{}".into());
        let (id, message_id) = match id.map(|i| self.store.draft(i)).transpose()?.flatten() {
            Some((before, _, mid)) => {
                let id = id.unwrap();
                // Written from another account now: it leaves the one it was in, there and here.
                if before != account.id {
                    self.remove_draft_from_server(id)?;
                    self.store.delete_draft_copy(id)?;
                }
                // Deleted or moved meanwhile: that stays where it went, this is another draft.
                self.store.let_go_moved_draft(id)?;
                self.store.update_draft(id, account.id, &state)?;
                (id, mid)
            }
            None => {
                let mid = compose::new_message_id(&account.email);
                (self.store.create_draft(account.id, &state, &mid)?, mid)
            }
        };
        let msg = self.draft_message(&account, &req)?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64;
        let raw = compose::build(&msg, &message_id, now)?;
        // A just-opened, still empty composer isn't a draft worth listing.
        let empty = !req.listed
            || msg.recipients().is_empty()
            && msg.subject.trim().is_empty()
            && mail_parser::decoders::html::html_to_text(&req.html).trim().is_empty();
        if !empty {
            if let Some(old) = req.replaces {
                self.retire_replaced_draft(old);
            }
        }
        if let Some(drafts) = self.store.folders(account.id)?.into_iter().find(|f| f.role == Some(FolderRole::Drafts)) {
            let folders = if empty {
                self.remove_draft_from_server(id)?;
                self.store.delete_draft_copy(id)?
            } else {
                let (folders, rewritten) = self.store.upsert_draft_copy(id, account.id, drafts.id, &raw)?;
                if let (None, Some(old), Some(copy)) = (rewritten, req.replaces, self.store.draft_copy(id)?) {
                    self.replaced(old, copy, drafts.id)?;
                }
                // Its new text, for windows showing (or keeping) the one saved before.
                if let Some(copy) = rewritten {
                    let _ = self.events.send(CoreEvent::MessageReady { id: copy });
                }
                folders
            };
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: folders });
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
            if !empty {
                let request = serde_json::to_string(&SendRequest { draft: None, draft_id: None, replaces: None, ..req })?;
                self.store.draft_changed(id, &request, chrono::Utc::now().timestamp_millis(), self.options.drafts_wait.as_millis() as i64, self.options.drafts_apart.as_millis() as i64)?;
                self.drafts_changed.notify_one();
            }
        }
        Ok(id)
    }

    /// The message a draft describes (without attachments). One from an address since removed is
    /// kept, as from the account's own.
    fn draft_message(&self, account: &Account, req: &SendRequest) -> Result<compose::Outgoing> {
        match self.outgoing_of(account, req) {
            Err(_) if req.from_identity.is_some() => self.outgoing_of(account, &SendRequest { from_identity: None, ..req.clone() }),
            m => m,
        }
    }

    /// Keep the server's Drafts up to date with the drafts written here (#24), for the app's
    /// life: each a few seconds after its last change, and not more often than every
    /// `SyncOptions::drafts_apart`. One for an account that isn't running waits for it.
    pub async fn upload_drafts(&self) {
        if let Err(e) = self.store.forget_gone_drafts() {
            tracing::warn!("forgetting drafts that are gone: {e:#}");
        }
        if let Err(e) = self.store.resume_draft_uploads(chrono::Utc::now().timestamp_millis()) {
            tracing::warn!("drafts still to upload: {e:#}");
        }
        loop {
            let now = chrono::Utc::now().timestamp_millis();
            let mut next = 60_000;
            for (id, account_id, due) in self.store.drafts_to_upload().unwrap_or_default() {
                if !self.running.lock().unwrap().contains_key(&account_id) {
                    continue;
                }
                if due > now {
                    next = next.min(due - now);
                    continue;
                }
                if let Err(e) = self.upload_draft(id, account_id).await {
                    tracing::warn!(draft = id, "a draft wasn't uploaded: {e:#}");
                    let _ = self.store.draft_upload_again(id, now + DRAFT_AGAIN_MS);
                }
            }
            let wait = std::time::Duration::from_millis(next.max(200) as u64);
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.drafts_changed.notified() => {}
            }
        }
    }

    /// Queue draft `id` as it is now, with its attachments, for its account's Drafts.
    async fn upload_draft(&self, id: i64, account_id: i64) -> Result<()> {
        let account = self.account(account_id)?;
        let now = chrono::Utc::now();
        // A Message-ID for each version: which of them is there can be told apart.
        let message_id = compose::new_message_id(&account.email);
        let Some((request, stale)) = self.store.begin_draft_upload(id, &message_id, now.timestamp_millis())? else { return Ok(()) };
        let req: SendRequest = serde_json::from_str(&request)?;
        let mut msg = self.draft_message(&account, &req)?;
        self.attach_files(&req, &mut msg).await?;
        let raw = compose::build(&msg, &message_id, now.timestamp())?;
        if raw.len() > DRAFT_UPLOAD_MAX {
            tracing::info!(draft = id, bytes = raw.len(), "a draft this large stays on this computer");
            return Ok(());
        }
        let raw = compose::marked_draft(&message_id, &raw);
        self.queue_draft(id, account_id, Some((message_id, raw)), stale)
    }

    /// Take the versions of draft `id` on the server away, if there are any.
    fn remove_draft_from_server(&self, id: i64) -> Result<()> {
        let Some((account_id, _, _)) = self.store.draft(id)? else { return Ok(()) };
        let stale = self.store.take_draft_server_ids(id)?;
        if stale.is_empty() { Ok(()) } else { self.queue_draft(id, account_id, None, stale) }
    }

    fn queue_draft(&self, draft: i64, account_id: i64, new: Option<(String, Vec<u8>)>, stale: Vec<String>) -> Result<()> {
        let folders = self.store.folders(account_id)?;
        let role = |r: FolderRole| folders.iter().find(|f| f.role == Some(r));
        let Some(drafts) = role(FolderRole::Drafts) else { return Ok(()) };
        let body = new.as_ref().map(|(_, raw)| self.store.stage_transfer_body(raw)).transpose()?;
        let uploads = new.as_ref().map(|(id, _)| id.clone());
        let op = actions::ServerOp::Draft {
            draft,
            folder: drafts.raw_name.clone(),
            trash: role(FolderRole::Trash).map(|f| f.raw_name.clone()),
            message_id: new.map(|(id, _)| id),
            body,
            stale,
        };
        let ops = serde_json::to_string(&[op])?;
        // (With its folder, so a sync started before it doesn't bring back what it takes away.)
        match uploads.zip(body) {
            Some((message_id, body)) => {
                if self.store.enqueue_draft_upload(draft, account_id, &message_id, &ops, drafts.id, body)?.is_none() {
                    return Ok(());
                }
            }
            None => {
                let snapshot = serde_json::to_string(&store::Snapshot::default())?;
                self.store.enqueue_ops(account_id, &ops, &snapshot, &serde_json::to_string(&[drafts.id])?, 0)?;
            }
        }
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.wake_outbox();
        }
        Ok(())
    }

    /// A server draft (written in another app) that a draft here was opened from: to Trash, so
    /// Drafts doesn't show both. Only while it's still in Drafts (nothing to do the second time);
    /// a failure is logged, not passed on: the draft here is saved either way.
    fn retire_replaced_draft(&self, message_id: i64) {
        let in_drafts = (|| -> Result<Option<i64>> {
            let folders = self.store.message_folder_ids(message_id)?;
            let Some(&first) = folders.first() else { return Ok(None) };
            let Some((account_id, _)) = self.store.folder(first)? else { return Ok(None) };
            let drafts = self.store.folders(account_id)?.into_iter().find(|f| f.role == Some(FolderRole::Drafts));
            Ok(drafts.map(|d| d.id).filter(|d| folders.contains(d)))
        })()
        .unwrap_or(None);
        if let Some(folder) = in_drafts {
            tracing::info!("a draft opened from a server draft was changed: the server's goes to Trash");
            if let Err(e) = self.apply_action(actions::Action::Trash, &[message_id], folder) {
                tracing::warn!("moving the replaced draft to Trash: {e:#}");
            }
        }
    }

    /// Throw a draft away (the composer's Discard, or closing it without saving). One opened
    /// from a server draft that has already gone to Trash (`retire_replaced_draft`) puts that
    /// back in Drafts, so what was written elsewhere isn't left only in Trash.
    pub fn discard_draft(&self, id: i64) -> Result<()> {
        if let Some((account_id, state, _)) = self.store.draft(id)? {
            let replaces = serde_json::from_str::<serde_json::Value>(&state).ok().and_then(|v| v.get("replaces")?.as_i64());
            if let Some(old) = replaces {
                match self.restore_replaced_draft(account_id, old) {
                    Ok(Some((back, drafts))) => {
                        if let Some(copy) = self.store.draft_copy(id)? {
                            self.replaced(copy, back, drafts)?;
                        }
                    }
                    Ok(None) => {}
                    Err(e) => tracing::warn!("putting the replaced draft back in Drafts: {e:#}"),
                }
            }
        }
        self.delete_draft(id)
    }

    /// The message put back and Drafts, if it was in Trash.
    fn restore_replaced_draft(&self, account_id: i64, message_id: i64) -> Result<Option<(i64, i64)>> {
        let folders = self.store.folders(account_id)?;
        let role = |r: FolderRole| folders.iter().find(|f| f.role == Some(r)).map(|f| f.id);
        let (Some(trash), Some(drafts)) = (role(FolderRole::Trash), role(FolderRole::Drafts)) else { return Ok(None) };
        // The same message, or, once the move reached the server and came back, the copy in
        // Trash with its Message-ID.
        let in_trash = if self.store.message_folder_ids(message_id)?.contains(&trash) {
            Some(message_id)
        } else {
            match self.store.message_header_id(message_id)? {
                Some(h) => self.store.message_in_folder_by_header(trash, &h)?,
                None => None,
            }
        };
        if let Some(m) = in_trash {
            tracing::info!("discarded: the server draft it replaced goes back to Drafts");
            self.apply_action(actions::Action::Move { target_folder_id: drafts }, &[m], trash)?;
        }
        Ok(in_trash.map(|m| (m, drafts)))
    }

    /// The files of drafts opened from server drafts (`draft-files/` in the data folder) that no
    /// draft or queued message uses any more: what to clean up.
    pub fn unused_draft_file_dirs(&self, root: &std::path::Path) -> Result<Vec<std::path::PathBuf>> {
        let Ok(entries) = std::fs::read_dir(root) else { return Ok(Vec::new()) };
        let states = self.store.draft_states()?;
        Ok(entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .filter(|p| {
                let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                !states.iter().any(|s| s.contains(&name))
            })
            .collect())
    }

    /// The composer state of a draft (to open it in a window).
    pub fn open_draft(&self, id: i64) -> Result<serde_json::Value> {
        let (_, state, _) = self.store.draft(id)?.ok_or_else(|| anyhow!("That draft no longer exists."))?;
        Ok(serde_json::from_str(&state)?)
    }

    /// Discard a draft (and its copy in Drafts, here and on the server).
    pub fn delete_draft(&self, id: i64) -> Result<()> {
        self.store.let_go_moved_draft(id)?;
        self.remove_draft_from_server(id)?;
        let folders = self.store.delete_draft(id)?;
        if !folders.is_empty() {
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: folders.clone() });
            for (account_id, _) in folders.iter().filter_map(|f| self.store.folder(*f).ok().flatten()).collect::<std::collections::HashSet<_>>() {
                let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
            }
        }
        Ok(())
    }

    /// Take back a queued message before it's sent (undo send): its draft, to reopen.
    pub fn cancel_send(&self, id: i64) -> Result<Option<serde_json::Value>> {
        let draft = self.store.cancel_outgoing(id)?.ok_or_else(|| anyhow!("Too late to undo: the message was already sent."))?;
        for s in self.running.lock().unwrap().values() {
            s.wake_sender();
        }
        let folders = self.store.drop_local_copy(id)?;
        if !folders.is_empty() {
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: folders.clone() });
            for (account_id, _) in folders.iter().filter_map(|f| self.store.folder(*f).ok().flatten()).collect::<std::collections::HashSet<_>>() {
                let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
            }
        }
        Ok(serde_json::from_str(&draft).ok())
    }

    /// When message `id` goes out, if it's to be sent later (#26) and its time hasn't come.
    pub fn scheduled(&self, id: i64) -> Result<Option<model::Scheduled>> {
        self.store.scheduled(id)
    }

    /// Message `id`, to be sent later (#26), at another time (Unix milliseconds), or now (None):
    /// sent now, its queue entry. One waiting in the server's Drafts is changed there first, so
    /// no other computer sends it as it was.
    pub async fn reschedule_send(&self, id: i64, send_at: Option<i64>) -> Result<Option<i64>> {
        let now = chrono::Utc::now().timestamp_millis();
        if send_at.is_some_and(|at| at <= now) {
            bail!("That time has passed: choose a later one, or send it now.");
        }
        let send_at = send_at.map(whole_minute);
        let too_late = "It's too late to change when this message goes out: it was just sent, or it's being sent now.";
        let queued = match self.store.waiting(id)?.map(|w| w.0) {
            Some(store::Waiting::Here(queued)) => queued,
            Some(store::Waiting::Server(server_id, _)) => {
                let ask = send_at.map_or(sync::later::LaterAsk::Now, sync::later::LaterAsk::At);
                return Ok(self.ask_later(id, server_id, ask).await?.0);
            }
            None => bail!("{too_late}"),
        };
        let Some(account_id) = self.store.reschedule(queued, send_at.unwrap_or(now))? else { bail!("{too_late}") };
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.wake_sender();
        }
        let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: self.store.message_folder_ids(id)? });
        Ok(send_at.is_none().then_some(queued))
    }

    async fn ask_later(&self, message_id: i64, server_id: String, ask: sync::later::LaterAsk) -> Result<(Option<i64>, Option<String>)> {
        let account_id = self.store.message_account(message_id)?.ok_or_else(|| anyhow!("That message isn't here any more."))?;
        let (reply, answer) = tokio::sync::oneshot::channel();
        self.running
            .lock()
            .unwrap()
            .get(&account_id)
            .ok_or_else(|| anyhow!("This account isn't connected: sign in to it first."))?
            .ask_later(sync::later::LaterRequest { server_id, ask, reply });
        answer.await.map_err(|_| anyhow!("This account isn't connected."))?
    }

    /// What `edit_scheduled` will answer for message `id`, at once and without changing anything:
    /// the composer opens with it while the message is taken back.
    pub fn scheduled_draft(&self, id: i64) -> Result<model::TakenBack> {
        let (queued, in_drafts) = match self.store.waiting(id)?.map(|w| w.0) {
            Some(store::Waiting::Here(queued)) => (Some(queued), false),
            Some(store::Waiting::Server(_, queued)) => (queued, true),
            None => bail!("It's too late to edit this message: it was just sent, or it's being sent now."),
        };
        let draft = queued.map(|q| self.store.outgoing_draft(q)).transpose()?.flatten();
        Ok(model::TakenBack { draft: draft.and_then(|d| serde_json::from_str(&d).ok()), in_drafts, replying_to: self.store.answered_by(id)? })
    }

    /// Take back message `id`, to be sent later (#26), to edit it. One on the server stays in
    /// Drafts, as a draft like any other.
    pub async fn edit_scheduled(&self, id: i64) -> Result<model::TakenBack> {
        match self.store.waiting(id)?.map(|w| w.0) {
            Some(store::Waiting::Here(queued)) => Ok(model::TakenBack { draft: self.cancel_send(queued)?, in_drafts: false, replying_to: None }),
            Some(store::Waiting::Server(server_id, _)) => {
                let state = self.ask_later(id, server_id, sync::later::LaterAsk::Never).await?.1;
                let draft = state.and_then(|d| serde_json::from_str(&d).ok());
                Ok(model::TakenBack { draft, in_drafts: true, replying_to: self.store.answered_by(id)? })
            }
            None => bail!("It's too late to edit this message: it was just sent, or it's being sent now."),
        }
    }

    /// Why message `id`, one of ours, wasn't sent (None: it was, or it's still on its way).
    pub fn unsent(&self, id: i64) -> Result<Option<model::Unsent>> {
        self.store.unsent(id)
    }

    /// Send a message that failed (its queue entry, `Unsent::id`) again, now.
    pub fn send_again(&self, id: i64) -> Result<()> {
        let Some(account_id) = self.store.send_again(id, chrono::Utc::now().timestamp_millis())? else {
            bail!("There's nothing to send again: the message has gone, or it's being sent now.");
        };
        if let Some(s) = self.running.lock().unwrap().get(&account_id) {
            s.wake_sender();
        }
        if let Some(copy) = self.store.local_copy_of(id)? {
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: self.store.message_folder_ids(copy)? });
        }
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        Ok(())
    }

    /// Every account with its servers (Settings › Accounts).
    pub fn account_details(&self) -> Result<Vec<AccountDetails>> {
        self.store
            .accounts()?
            .into_iter()
            .map(|a| {
                let smtp = a.smtp();
                Ok(AccountDetails {
                    keep_attachments: self.store.keeps_attachments(a.id)?,
                    notifications: self.store.account_notifications(a.id)?,
                    id: a.id,
                    smtp_default: a.smtp_host.as_deref().is_none_or(|h| h.trim().is_empty()),
                    smtp_usual: smtp::default_for(&a.imap_host).map(|(h, p)| format!("{h}:{p}")),
                    smtp_host: smtp.as_ref().map(|s| s.0.clone()),
                    smtp_port: smtp.map(|s| s.1),
                    email: a.email,
                    display_name: a.display_name,
                    provider: a.provider,
                    imap_host: a.imap_host,
                    imap_port: a.imap_port,
                })
            })
            .collect()
    }

    /// Settings › Accounts: send through `server` once it's shown to take the account's sign-in
    /// (connects and signs in, sends nothing), or with `None` through the default for its IMAP
    /// server. The error says what the server answered; nothing changes then.
    pub async fn change_smtp_server(&self, account_id: i64, server: Option<(String, u16)>) -> Result<()> {
        // A Microsoft sign-in is taken by Microsoft's server only: it can go back to that one.
        if server.is_some() && self.account(account_id)?.auth == AuthKind::Microsoft {
            bail!("Mail signed in with Microsoft goes out through Microsoft's server only.");
        }
        if let Some((host, port)) = &server {
            let host = host.trim();
            if host.is_empty() || host.contains(char::is_whitespace) || host.contains('/') {
                bail!("Enter the outgoing server's name, like smtp.example.com.");
            }
            let checker = self
                .running
                .lock()
                .unwrap()
                .get(&account_id)
                .map(|s| s.smtp_checker())
                .ok_or_else(|| anyhow!("This account isn't signed in: sign in first, then set its outgoing server."))?;
            checker.check(host, *port).await.map_err(|e| anyhow!("Couldn't use {host}:{port}: {e:#}"))?;
        } else {
            let account = self.account(account_id)?;
            if smtp::default_for(&account.imap_host).is_none() {
                bail!("There's no usual outgoing server for {}: enter one.", account.imap_host);
            }
        }
        self.set_smtp_server(account_id, server.as_ref().map(|(h, p)| (h.trim(), *p)))
    }

    /// Send `account_id`'s mail through `server` (host, port), or with `None` through the default
    /// for its IMAP server. Its sync restarts to pick it up.
    pub fn set_smtp_server(&self, account_id: i64, server: Option<(&str, u16)>) -> Result<()> {
        self.store.set_smtp_server(account_id, server)?;
        let account = self.store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
        // (Not in the `if let`: it'd hold the lock while `start_account` waits for it.)
        let old = self.running.lock().unwrap().remove(&account_id);
        if let Some(old) = old {
            old.stop();
            self.start_account(account)?;
        }
        Ok(())
    }

    /// Remove the attachments stored for `account_id` (they're fetched again when opened) and
    /// say how many messages changed; the space goes back to the disk when the user compacts.
    /// Takes a while: call off the UI's path. Refused while the account keeps attachments.
    pub fn remove_attachments(&self, account_id: i64) -> Result<u64> {
        if self.store.keeps_attachments(account_id)? {
            return Err(anyhow!("Turn off keeping attachments first."));
        }
        let done = self.store.remove_attachments(account_id)?;
        tracing::info!(account_id, messages = done, "removed stored attachments");
        if let Some(folders) = self.store.folders(account_id).ok() {
            let _ = self.events.send(CoreEvent::MessagesChanged { folder_ids: folders.iter().map(|f| f.id).collect() });
        }
        Ok(done)
    }

    /// Per account, messages with attachments still to download and already stored.
    pub fn attachment_counts(&self) -> Result<Vec<AttachmentCounts>> {
        self.store.attachment_counts()
    }

    /// Messages and space used per account (slow on a cold disk: call off the UI's path).
    pub fn account_storage(&self) -> Result<Vec<AccountStorage>> {
        self.store.account_storage()
    }

    /// The name mail from `account_id` is sent under. Empty means none: the address alone (as
    /// when an account is added without a name).
    pub fn set_display_name(&self, account_id: i64, name: &str) -> Result<()> {
        let account = self.account(account_id)?;
        let name = name.trim();
        self.store.set_display_name(account_id, if name.is_empty() { &account.email } else { name })?;
        Ok(())
    }

    /// The order accounts are listed in: `ids` first to last (any others after them).
    pub fn set_account_order(&self, ids: &[i64]) -> Result<()> {
        self.store.set_account_order(ids)
    }

    /// An account's nickname, how the app names it (Settings › the account › Identity); empty:
    /// none (its address).
    pub fn set_account_nickname(&self, account_id: i64, nickname: Option<&str>) -> Result<()> {
        self.account(account_id)?;
        self.store.set_account_nickname(account_id, nickname)
    }

    /// The letter and colour of an account's marker; None (or empty) for automatic. The letter
    /// is one character, the colour a name from the app's palette (lowercase letters).
    pub fn set_account_mark(&self, account_id: i64, letter: Option<&str>, color: Option<&str>) -> Result<()> {
        self.account(account_id)?;
        let letter = letter.map(str::trim).filter(|l| !l.is_empty()).map(|l| l.to_uppercase());
        if letter.as_ref().is_some_and(|l| l.chars().count() > 1) {
            bail!("a marker is one letter");
        }
        let color = color.map(str::trim).filter(|c| !c.is_empty());
        if color.is_some_and(|c| c.len() > 16 || !c.chars().all(|ch| ch.is_ascii_lowercase())) {
            bail!("not a marker color");
        }
        self.store.set_account_mark(account_id, letter.as_deref(), color)
    }

    /// How `account_id`'s notifications show (the app's notifier asks for each one).
    pub fn account_notifications(&self, account_id: i64) -> Result<AccountNotifications> {
        self.store.account_notifications(account_id)
    }

    pub fn set_account_notifications(&self, account_id: i64, n: AccountNotifications) -> Result<()> {
        self.store.set_account_notifications(account_id, n)
    }

    /// Download whole messages for `account_id` (attachments for offline use), or stop doing so.
    /// Turning it on also fetches, in the background, the messages already stored without them.
    pub fn set_keep_attachments(&self, account_id: i64, keep: bool) -> Result<()> {
        self.store.set_keep_attachments(account_id, keep)?;
        if keep {
            if let Some(s) = self.running.lock().unwrap().get(&account_id) {
                s.wake_bodies();
            }
        }
        Ok(())
    }

    /// Addresses for the composer's To/Cc/Bcc matching what's typed, best first.
    pub fn suggest_addresses(&self, query: &str, limit: usize) -> Result<Vec<Addr>> {
        self.ensure_contacts()?;
        // The address book first (its names), then the people from the mail not in it.
        let mut out = addressbook::suggest(&self.store.cards()?, query, limit);
        let c = self.contacts.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        for a in contacts::suggest(c.list.as_deref().unwrap_or_default(), query, limit, now) {
            if out.len() >= limit {
                break;
            }
            if !out.iter().any(|x| x.addr.eq_ignore_ascii_case(&a.addr)) {
                out.push(a);
            }
        }
        Ok(out)
    }

    /// People matching `query` for something that may use only these `accounts`: the address
    /// book's (those of these accounts' contacts, and those kept only here, which are no
    /// account's), and the people in their mail alone.
    pub fn people_in(&self, accounts: &[i64], query: &str, limit: usize) -> Result<(Vec<addressbook::Card>, Vec<Addr>)> {
        let cards: Vec<_> = self.store.cards()?.into_iter().filter(|c| c.google.is_none_or(|a| accounts.contains(&a))).collect();
        let mut found = addressbook::suggest(&cards, query, limit);
        // (Read each time: the list kept for the composer is of all accounts.)
        let list = contacts::build(self.store.contact_rows_in(Some(accounts))?, &not_suggested(&self.store)?);
        for a in contacts::suggest(&list, query, limit, chrono::Utc::now().timestamp()) {
            if found.len() < limit && !found.iter().any(|x| x.addr.eq_ignore_ascii_case(&a.addr)) {
                found.push(a);
            }
        }
        Ok((cards, found))
    }

    pub fn cards(&self) -> Result<Vec<addressbook::Card>> {
        self.store.cards()
    }

    /// Save a card the user changed or made. A Google contact is marked to send at the next
    /// sync; a new card with `google` set is made in that account's Google contacts.
    pub fn save_card(&self, card: addressbook::Card) -> Result<i64> {
        let new_in = (card.id == 0).then_some(card.google).flatten();
        if let Some(acct) = new_in
            && self.store.google_link(acct)?.is_none()
        {
            bail!("Contacts aren't connected for that account.");
        }
        let account = match new_in {
            Some(a) => Some(a),
            None => self.store.card_link(card.id)?.map(|l| l.account_id),
        };
        if let Some(why) = account.filter(|a| self.is_outlook(*a)).and_then(|_| ocontacts::too_many(&card)) {
            bail!("{why}");
        }
        let (groups, new) = (card.groups.clone(), card.id == 0);
        let id = self.store.save_card(card)?;
        if let Some(account_id) = new_in {
            // In the group it was made in (the one being looked at), here and there.
            self.store.save_card_link(&gcontacts::new_link(id, account_id, &groups))?;
        } else if new {
            for g in &groups {
                self.store.set_card_group(id, g, true)?;
            }
        } else {
            // One more edit to send (counted, so a sync running now doesn't take it as sent).
            self.store.mark_card_edited(id)?;
        }
        Ok(id)
    }

    /// Make (`resource` None) or rename a group of contacts kept only here; returns its resource.
    pub fn save_local_group(&self, resource: Option<&str>, name: &str) -> Result<String> {
        self.store.save_local_group(resource, name)
    }

    pub fn delete_local_group(&self, resource: &str) -> Result<()> {
        self.store.delete_local_group(resource)
    }

    /// Put a contact kept only here in one of those groups (or star it), or take it out.
    pub fn set_card_group(&self, card_id: i64, resource: &str, on: bool) -> Result<()> {
        self.store.set_card_group(card_id, resource, on)
    }

    /// Delete a card; a Google contact is deleted there too at the next sync.
    pub fn delete_card(&self, id: i64) -> Result<()> {
        if let Some(l) = self.store.card_link(id)?
            && let Some(res) = &l.resource
        {
            self.store.add_card_tombstone(l.account_id, res)?;
        }
        self.store.delete_card(id)
    }

    // ---- Google Contacts ---------------------------------------------------------------------

    /// The client a new Google sign-in uses: the user's own (Settings), else the app's.
    fn google_client(&self) -> Option<oauth::GoogleClient> {
        self.own_google_client().or_else(oauth::built_in_google_client)
    }

    fn own_google_client(&self) -> Option<oauth::GoogleClient> {
        self.secrets.get(GOOGLE_CLIENT_KEY).ok().and_then(|j| serde_json::from_str(&j).ok())
    }

    /// The OAuth client to sign in with (None: forget it).
    pub fn set_google_client(&self, client: Option<oauth::GoogleClient>) -> Result<()> {
        match client {
            Some(c) => {
                let c = oauth::GoogleClient { id: c.id.trim().to_string(), secret: c.secret.trim().to_string() };
                if !c.id.ends_with(".apps.googleusercontent.com") {
                    bail!("That isn't a Google client ID (it ends in .apps.googleusercontent.com).");
                }
                self.secrets.set(GOOGLE_CLIENT_KEY, &serde_json::to_string(&c)?)
            }
            None => {
                self.secrets.delete(GOOGLE_CLIENT_KEY);
                Ok(())
            }
        }
    }

    /// Whether the client is set, and the accounts linked to their Google contacts.
    pub fn google_status(&self) -> Result<GoogleStatus> {
        Ok(GoogleStatus {
            client_id: self.own_google_client().map(|c| c.id),
            built_in: oauth::built_in_google_client().is_some(),
            links: self.store.google_links()?,
            directories: self.directories()?,
            local_groups: self.store.local_groups()?,
        })
    }

    /// Connect an account to its Google contacts: a browser sign-in (`open` shows the page),
    /// then a first sync (reading only). Returns the Google address signed in with.
    pub async fn google_connect(&self, account_id: i64, open: impl FnOnce(String)) -> Result<String> {
        let client = self.google_client().ok_or_else(|| anyhow!("Add your Google client ID and secret first."))?;
        let account = self.account(account_id)?;
        let redirect = oauth::Redirect::listen().await?;
        let uri = oauth::google_redirect(&redirect.uri);
        let pkce = oauth::Pkce::new();
        open(oauth::google_authorize_url(&client, oauth::GOOGLE_CONTACTS_SCOPES, &uri, redirect.state(), &pkce.challenge, Some(&account.email)));
        let code = tokio::select! {
            code = redirect.code() => code?,
            _ = self.sign_in_cancel.notified() => bail!("Sign-in canceled."),
        };
        let tokens = oauth::google_exchange(&client, &code, &pkce.verifier, &uri).await?;
        let refresh = tokens.refresh_token.clone().ok_or_else(|| anyhow!("Google didn't allow staying signed in (no refresh token)."))?;
        let email = tokens.id_token.as_deref().and_then(oauth::email_from_id_token).unwrap_or_else(|| account.email.clone());
        self.secrets.set(&google_key(account_id), &refresh)?;
        self.secrets.set(&google_contacts_client_key(account_id), &serde_json::to_string(&client)?)?;
        self.store.set_google_link(account_id, &email)?;
        Ok(email)
    }

    /// Stop syncing an account's Google contacts: its cards here go; Google is left as it is.
    pub fn google_disconnect(&self, account_id: i64) -> Result<()> {
        self.store.remove_google_link(account_id)?;
        self.secrets.delete(&google_key(account_id));
        self.secrets.delete(&google_contacts_client_key(account_id));
        self.forget_outlook_contacts(account_id);
        Ok(())
    }

    // ---- Outlook contacts (`ocontacts`) ------------------------------------------------------

    fn is_outlook(&self, account_id: i64) -> bool {
        self.account(account_id).is_ok_and(|a| a.auth == AuthKind::Microsoft)
    }

    fn outlook_contacts(&self, account_id: i64) -> Result<graph::Graph> {
        let email = self.account(account_id)?.email;
        let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
        let session = self.outlook_sessions.lock().unwrap().entry(account_id).or_insert_with(|| Arc::new(oauth::Session::contacts(&email, store))).clone();
        Ok(graph::Graph::new(session))
    }

    fn forget_outlook_contacts(&self, account_id: i64) {
        self.outlook_sessions.lock().unwrap().remove(&account_id);
        if let Ok(a) = self.account(account_id) {
            self.secrets.delete(&oauth::contacts_key(&a.email));
        }
    }

    /// Connect a Microsoft account to its Outlook contacts: a browser sign-in of their own (the
    /// mail's stays as it is, whatever comes of it).
    pub async fn outlook_connect(&self, account_id: i64, open: impl FnOnce(String)) -> Result<()> {
        let account = self.account(account_id)?;
        if account.auth != AuthKind::Microsoft || account.shared_of.is_some() {
            bail!("Only an account signed in with Microsoft has Outlook contacts to connect.");
        }
        let signed_in = self.microsoft_browser_for(Some(&account.email), open, oauth::MICROSOFT_CONTACTS_SCOPES).await;
        let (email, refresh, _) = signed_in.map_err(|e| match e.to_string() {
            why if why == "Sign-in canceled." => e,
            why => anyhow!(
                "Outlook contacts aren't connected: {why} If you didn't turn it down yourself, your organization may need its \
                 administrator to approve Email's access to contacts (Microsoft Graph's Contacts.ReadWrite). Your mail isn't affected."
            ),
        })?;
        if !email.eq_ignore_ascii_case(&account.email) {
            bail!("You signed in as {email}, not {}. Sign in with that account instead.", account.email);
        }
        self.secrets.set(&oauth::contacts_key(&account.email), &refresh)?;
        self.outlook_sessions.lock().unwrap().remove(&account_id);
        self.store.set_google_link(account_id, &account.email)
    }

    // ---- The company directory (`directory`) -------------------------------------------------

    fn directories(&self) -> Result<Vec<directory::Directory>> {
        let work = |a: &model::Account| a.auth == AuthKind::Microsoft && a.shared_of.is_none() && !oauth::personal_address(&a.email);
        let on = |a: &model::Account| self.secrets.get(&oauth::directory_key(&a.email)).is_ok();
        Ok(self.store.accounts()?.iter().filter(|a| work(a)).map(|a| directory::Directory { account_id: a.id, on: on(a) }).collect())
    }

    fn directory(&self, account_id: i64) -> Result<graph::Graph> {
        let email = self.account(account_id)?.email;
        // (Without a sign-in of its own the session would try the mail's.)
        if self.secrets.get(&oauth::directory_key(&email)).is_err() {
            bail!("The company directory isn't turned on for {email}. Turn it on in Settings › Accounts, on the account's Services tab.");
        }
        let store: Arc<dyn oauth::TokenStore> = self.secrets.clone();
        let session = self.directory_sessions.lock().unwrap().entry(account_id).or_insert_with(|| Arc::new(oauth::Session::directory(&email, store))).clone();
        Ok(graph::Graph::new(session))
    }

    /// Turn on searching a work account's directory: a browser sign-in of its own, then a try.
    pub async fn directory_connect(&self, account_id: i64, open: impl FnOnce(String)) -> Result<()> {
        let account = self.account(account_id)?;
        if !self.directories()?.iter().any(|d| d.account_id == account_id) {
            bail!("Only a work or school account signed in with Microsoft has a company directory.");
        }
        let refused = |why: String| {
            anyhow!(
                "The company directory isn't turned on: {why} If you didn't turn it down yourself, your organization may need its \
                 administrator to approve Email's access to it (Microsoft Graph's User.ReadBasic.All), or may keep its directory closed. \
                 Your mail and contacts aren't affected."
            )
        };
        let signed_in = self.microsoft_browser_for(Some(&account.email), open, oauth::MICROSOFT_DIRECTORY_SCOPES).await;
        let (email, refresh, _) = signed_in.map_err(|e| match e.to_string() {
            why if why == "Sign-in canceled." => e,
            why => refused(why),
        })?;
        if !email.eq_ignore_ascii_case(&account.email) {
            bail!("You signed in as {email}, not {}. Sign in with that account instead.", account.email);
        }
        // (Removed while signing in: nothing to keep it for.)
        self.account(account_id)?;
        self.secrets.set(&oauth::directory_key(&account.email), &refresh)?;
        self.directory_sessions.lock().unwrap().remove(&account_id);
        if let Err(e) = directory::check(&self.directory(account_id)?).await {
            self.directory_disconnect(account_id);
            return Err(refused(format!("{e:#}.")));
        }
        Ok(())
    }

    pub fn directory_disconnect(&self, account_id: i64) {
        self.directory_sessions.lock().unwrap().remove(&account_id);
        if let Ok(a) = self.account(account_id) {
            self.secrets.delete(&oauth::directory_key(&a.email));
        }
    }

    /// The coworkers matching what's typed, by name. (`oauth::SignInNeeded`: `directory_connect`
    /// again.)
    pub async fn directory_search(&self, account_id: i64, query: &str, limit: usize) -> Result<Vec<directory::Person>> {
        directory::search(&self.directory(account_id)?, query, limit.clamp(1, 100)).await.inspect_err(|e| {
            if let Some(why) = e.downcast_ref::<oauth::SignInNeeded>() {
                tracing::warn!("the company directory needs a new sign-in: {}", why.0);
            }
        })
    }

    /// An Outlook contact's picture: asked for once for each version of the contact, and that
    /// there is none kept too (`card_photos` with no data).
    async fn outlook_photo(&self, l: &gcontacts::CardLink, contact: &serde_json::Value) -> Result<Option<icons::Icon>> {
        let (Some(resource), Some(version)) = (&l.resource, ocontacts::photo_version(contact)) else { return Ok(None) };
        if let Some((v, mime, data)) = self.store.card_photo(l.card_id)?
            && v == version
        {
            return Ok((!data.is_empty()).then_some(icons::Icon { mime, data }));
        }
        let graph = self.outlook_contacts(l.account_id)?;
        let _slot = self.icon_slots.acquire().await.ok();
        let (path, activity) = (ocontacts::photo_path(resource), Default::default());
        let asked = tokio::time::timeout(std::time::Duration::from_secs(25), graph.request("GET", &path, None, &activity)).await;
        let data = match asked {
            Ok(Ok(data)) => data,
            Ok(Err(e)) if e.downcast_ref::<graph::GraphGone>().is_some() => Vec::new(),
            Ok(Err(e)) => {
                tracing::warn!(card_id = l.card_id, "contact photo: {e:#}");
                return Ok(None);
            }
            Err(_) => {
                tracing::warn!(card_id = l.card_id, "contact photo: timed out");
                return Ok(None);
            }
        };
        let icon = icons::sniff(&data).map(|mime| icons::Icon { mime: mime.to_string(), data });
        let (mime, data) = icon.as_ref().map_or(("", &[][..]), |i| (i.mime.as_str(), i.data.as_slice()));
        self.store.save_card_photo(l.card_id, &version, mime, data)?;
        Ok(icon)
    }

    /// What Google (or Outlook) has for a contact beyond what the address book edits (None: not
    /// one of theirs, or not synced yet). Its picture is fetched the first time (and again when it
    /// changes there), then kept.
    pub async fn contact_details(&self, card_id: i64) -> Result<Option<gcontacts::Details>> {
        let l = self.store.card_link(card_id)?;
        let Some((l, raw)) = l.as_ref().and_then(|l| Some((l, l.raw.as_ref()?))) else {
            // Kept only here (or not sent yet): only a picture chosen for it.
            let photo = self.photo_of(card_id).await?.map(|i| i.data_url());
            return Ok(photo.map(|p| gcontacts::Details { photo: Some(p), ..Default::default() }));
        };
        let person: serde_json::Value = serde_json::from_str(raw)?;
        let mut d = if self.is_outlook(l.account_id) {
            ocontacts::details(&person, oauth::personal_address(&self.account(l.account_id)?.email))
        } else {
            gcontacts::details(&person)
        };
        d.photo = self.photo_of(card_id).await?.map(|i| i.data_url());
        Ok(Some(d))
    }

    /// A contact's picture: the one chosen here, until Google or Outlook has another; else theirs.
    async fn photo_of(&self, card_id: i64) -> Result<Option<icons::Icon>> {
        let link = self.store.card_link(card_id)?;
        let person: Option<serde_json::Value> = link.as_ref().and_then(|l| serde_json::from_str(l.raw.as_deref()?).ok());
        if let Some((data, sent)) = self.store.own_photo(card_id)? {
            let there = match (&link, &person) {
                (Some(l), Some(p)) if self.is_outlook(l.account_id) => ocontacts::photo_version(p).unwrap_or_default(),
                (Some(_), Some(p)) => gcontacts::photo_url(p).unwrap_or_default(),
                _ => String::new(),
            };
            if link.is_none() || sent.is_none_or(|s| s == there) {
                return Ok((!data.is_empty()).then(|| icons::Icon { mime: "image/jpeg".into(), data }));
            }
        }
        match (&link, &person) {
            (Some(l), Some(p)) => self.card_photo(l, p).await,
            _ => Ok(None),
        }
    }

    /// Choose a contact's picture (a JPEG as a data: URL), or None to take it away; a linked
    /// contact's goes to Google or Outlook at the next sync.
    pub fn set_card_photo(&self, card_id: i64, data_url: Option<&str>) -> Result<()> {
        let link = self.store.card_link(card_id)?;
        if let Some(l) = &link
            && self.is_outlook(l.account_id)
        {
            match gcontacts::PhotoEdits::of(gcontacts::LinkKind::Outlook, &self.account(l.account_id)?.email) {
                gcontacts::PhotoEdits::None => bail!("Microsoft doesn't let other apps change the pictures of contacts in a personal account. Change it in Outlook."),
                gcontacts::PhotoEdits::Change if data_url.is_none() => bail!("Outlook doesn't let other apps take a contact's picture away. Remove it in Outlook, or choose another."),
                _ => {}
            }
        }
        let Some(url) = data_url else {
            // Nothing to tell anyone where there's no contact but this one.
            let there = link.is_some_and(|l| l.resource.is_some());
            return self.store.set_own_photo(card_id, there.then_some(&[][..]));
        };
        let data = url
            .strip_prefix("data:image/jpeg;base64,")
            .and_then(|b| base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b).ok())
            .filter(|d| icons::sniff(d) == Some("image/jpeg"))
            .ok_or_else(|| anyhow!("That isn't a picture the app can use."))?;
        if data.len() > 2 * 1024 * 1024 {
            bail!("That picture is too big.");
        }
        self.store.set_own_photo(card_id, Some(&data))
    }

    /// A Google contact's own picture: kept once fetched (`card_photos`), fetched again when
    /// Google's address for it changes. None: no picture of their own, or it can't be had now.
    async fn card_photo(&self, l: &gcontacts::CardLink, person: &serde_json::Value) -> Result<Option<icons::Icon>> {
        if self.is_outlook(l.account_id) {
            return self.outlook_photo(l, person).await;
        }
        let card_id = l.card_id;
        let Some(url) = gcontacts::photo_url(person) else { return Ok(None) };
        if let Some((u, mime, data)) = self.store.card_photo(card_id)?
            && u == url
        {
            return Ok(Some(icons::Icon { mime, data }));
        }
        let _slot = self.icon_slots.acquire().await.ok();
        match tokio::time::timeout(std::time::Duration::from_secs(25), icons::get_image(&url)).await {
            Ok(Ok(icon)) => {
                self.store.save_card_photo(card_id, &url, &icon.mime, &icon.data)?;
                Ok(Some(icon))
            }
            Ok(Err(e)) => {
                tracing::warn!(card_id, "contact photo: {e:#}");
                Ok(None)
            }
            Err(_) => {
                tracing::warn!(card_id, "contact photo: timed out");
                Ok(None)
            }
        }
    }

    /// The picture of the Google (or Outlook) contact with this address, if they have one of their own.
    async fn contact_photo(&self, addr: &str) -> Result<Option<String>> {
        for card_id in self.store.pictured_cards_with_email(addr)? {
            if let Some(icon) = self.photo_of(card_id).await? {
                return Ok(Some(icon.data_url()));
            }
        }
        Ok(None)
    }

    /// The client an account's Google contacts were connected with. One connected before that
    /// was kept used Settings' client: kept now, so forgetting that client later doesn't stop it.
    fn google_contacts_client(&self, account_id: i64) -> Option<oauth::GoogleClient> {
        let key = google_contacts_client_key(account_id);
        if let Some(c) = self.secrets.get(&key).ok().and_then(|j| serde_json::from_str(&j).ok()) {
            return Some(current_google_client(c));
        }
        let c = self.google_client()?;
        if let Ok(j) = serde_json::to_string(&c) {
            let _ = self.secrets.set(&key, &j);
        }
        Some(c)
    }

    /// Sync one account's Google (or Outlook) contacts (one sync per account at a time); what it did.
    pub async fn google_sync(&self, account_id: i64) -> Result<gcontacts::SyncReport> {
        let lock = self.google_locks.lock().unwrap().entry(account_id).or_default().clone();
        let _held = lock.lock().await;
        let service = if self.is_outlook(account_id) { "Outlook" } else { "Google" };
        let result = async {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64;
            if self.is_outlook(account_id) {
                return gcontacts::sync(&self.store, account_id, &ocontacts::OutlookApi(self.outlook_contacts(account_id)?), now).await;
            }
            let client = self.google_contacts_client(account_id).ok_or_else(|| anyhow!("Add your Google client ID and secret first."))?;
            let refresh = self.secrets.get(&google_key(account_id)).map_err(|_| anyhow!(gcontacts::PeopleError::SignIn("no saved sign-in".into())))?;
            let tokens = oauth::google_refresh(&client, &refresh).await?;
            let api = gcontacts::GoogleApi { access_token: tokens.access_token };
            gcontacts::sync(&self.store, account_id, &api, now).await
        }
        .await;
        match &result {
            Ok(r) => {
                if let Some(why) = &r.photo_error {
                    tracing::warn!(account_id, service, "contacts: {why}");
                    let _ = self.store.set_google_sync(account_id, None, None, Some(why));
                }
                tracing::info!(account_id, sent = r.sent, added = r.added, changed = r.changed, removed = r.removed, service, "contacts synced")
            }
            Err(e) => {
                tracing::warn!(account_id, service, "contacts: {e:#}");
                let why = if e.downcast_ref::<gcontacts::PeopleError>().is_some_and(|p| matches!(p, gcontacts::PeopleError::SignIn(_))) {
                    format!("{service} needs you to connect again.")
                } else {
                    format!("{e:#}")
                };
                let _ = self.store.set_google_sync(account_id, None, None, Some(&why));
            }
        }
        result
    }

    /// Sync every linked account; whether anything changed here.
    pub async fn google_sync_all(&self) -> bool {
        let mut any = false;
        for l in self.store.google_links().unwrap_or_default() {
            if let Ok(r) = self.google_sync(l.account_id).await {
                // Sent counts too: a new contact comes back with Google's groups (My Contacts).
                any |= r.any();
            }
        }
        any
    }

    /// The correspondents list, built (now, if the background build hasn't finished) and
    /// refreshed in the background when it's old.
    fn ensure_contacts(&self) -> Result<()> {
        let stale = {
            let c = self.contacts.lock().unwrap();
            c.list.is_none() || c.built.is_some_and(|t| t.elapsed() > CONTACTS_REFRESH)
        };
        if stale {
            self.refresh_contacts();
        }
        if self.contacts.lock().unwrap().list.is_none() {
            // First use before the background build finished: build it now.
            let list = self.build_contacts()?;
            let mut c = self.contacts.lock().unwrap();
            c.list.get_or_insert(list);
            c.built.get_or_insert_with(std::time::Instant::now);
        }
        Ok(())
    }

    /// A domain whose picture may be looked up: one the user corresponds with, where they've
    /// written to someone or someone in the address book has an address. Looking a domain up
    /// contacts it, so a stranger's mail (a spammer's, which can name any domain it owns) never
    /// makes this computer tell them it's here and reading.
    fn known_domain(&self, domain: &str) -> Result<bool> {
        let at = |addr: &str| icons::icon_domain(addr).as_deref() == Some(domain);
        if self.store.address_book_emails()?.iter().any(|e| at(e)) {
            return Ok(true);
        }
        self.ensure_contacts()?;
        let c = self.contacts.lock().unwrap();
        Ok(c.list.iter().flatten().any(|p| p.sent > 0.0 && at(&p.addr)))
    }

    fn build_contacts(&self) -> Result<Vec<contacts::Contact>> {
        Ok(contacts::build(self.store.contact_rows()?, &not_suggested(&self.store)?))
    }

    /// Take `addr` out of the address suggestions, now and from then on.
    pub fn forget_address(&self, addr: &str) -> Result<()> {
        self.store.forget_address(addr)?;
        let addr = addr.trim().to_ascii_lowercase();
        if let Some(list) = self.contacts.lock().unwrap().list.as_mut() {
            list.retain(|c| !c.addr.eq_ignore_ascii_case(&addr));
        }
        Ok(())
    }

    /// Rebuild the suggestions in the background (once at a time).
    fn refresh_contacts(&self) {
        {
            let mut c = self.contacts.lock().unwrap();
            if c.building {
                return;
            }
            c.building = true;
        }
        let (store, contacts) = (self.store.clone(), self.contacts.clone());
        std::thread::spawn(move || {
            let t = std::time::Instant::now();
            let list = not_suggested(&store).and_then(|me| Ok(contacts::build(store.contact_rows()?, &me)));
            let mut c = contacts.lock().unwrap();
            c.building = false;
            match list {
                Ok(list) => {
                    tracing::info!(n = list.len(), ms = t.elapsed().as_millis() as u64, "address suggestions built");
                    c.list = Some(list);
                    c.built = Some(std::time::Instant::now());
                }
                Err(e) => tracing::warn!("address suggestions: {e:#}"),
            }
        });
    }

    /// Bodies stored before `from_vouched` or `sender_auth` was recorded get it (`Store::mark_vouched_senders`),
    /// in the background a batch at a time; the lists are told once it's done, so domain
    /// pictures show where they may.
    fn mark_vouched_senders(store: Arc<Store>, events: broadcast::Sender<CoreEvent>) {
        std::thread::spawn(move || {
            let t = std::time::Instant::now();
            let (mut after, mut batches) = (0, 0);
            loop {
                match store.mark_vouched_senders(after, 500) {
                    Ok(Some(last)) => (after, batches) = (last, batches + 1),
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!("checking stored mail's senders: {e:#}");
                        return;
                    }
                }
            }
            if batches == 0 {
                return;
            }
            tracing::info!(batches, ms = t.elapsed().as_millis() as u64, "stored mail's senders checked");
            let accounts = store.accounts().unwrap_or_default();
            let folder_ids = accounts.iter().flat_map(|a| store.folders(a.id).unwrap_or_default()).map(|f| f.id).collect();
            let _ = events.send(CoreEvent::MessagesChanged { folder_ids });
        });
    }

    /// Bodies stored before their List-Id was recorded get it (`Store::mark_list_ids`), in the
    /// background a batch at a time, for Unsubscribe's counts.
    fn mark_list_ids(store: Arc<Store>) {
        std::thread::spawn(move || {
            let (mut after, mut batches) = (0, 0);
            loop {
                match store.mark_list_ids(after, 500) {
                    Ok(Some(last)) => (after, batches) = (last, batches + 1),
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!("reading stored mail's List-Ids: {e:#}");
                        return;
                    }
                }
            }
            if batches > 0 {
                tracing::info!(batches, "stored mail's List-Ids read");
            }
        });
    }

    /// Mail just sent: its recipients go to the top of the suggestions now.
    fn note_sent_to(&self, recipients: &[Addr]) {
        let now = chrono::Utc::now().timestamp();
        let mut c = self.contacts.lock().unwrap();
        let Some(list) = c.list.as_mut() else { return };
        for r in recipients {
            let addr = r.addr.trim().to_ascii_lowercase();
            match list.iter_mut().find(|x| x.addr == addr) {
                Some(x) => {
                    x.sent += contacts::weight(now);
                    x.last = now;
                    if r.name.is_some() {
                        x.name = r.name.clone();
                    }
                }
                None => list.push(contacts::Contact { name: r.name.clone(), addr, sent: contacts::weight(now), received: 0.0, last: now }),
            }
        }
    }

    /// The next unread item below `after` in a folder list (wrapping to the top), or with `back`
    /// the previous one above it (wrapping to the bottom).
    pub fn next_unread(
        &self,
        folder_id: i64,
        after: Option<i64>,
        threaded: bool,
        back: bool,
        sort: sort::ListSort,
        filter: &sort::ListFilter,
    ) -> Result<Option<NextUnread>> {
        Ok(self.store.next_unread_by(folder_id, after, threaded, back, sort, filter)?.map(|(id, index)| NextUnread { id, index }))
    }

    pub fn tags(&self) -> Result<Vec<tags::TagDef>> {
        self.store.tags()
    }

    pub fn set_tag(&self, keyword: Option<&str>, name: &str, color: &str) -> Result<String> {
        self.store.set_tag(keyword, name, color)
    }

    pub fn delete_tag(&self, keyword: &str) -> Result<()> {
        self.store.delete_tag(keyword)
    }

    /// The messages from a message's sender (see `Store::sender_messages`).
    pub fn sender_messages(&self, message_id: i64, offset: u32, limit: u32) -> Result<Option<SenderPage>> {
        self.store.sender_messages(message_id, offset, limit)
    }

    /// The messages from an address in an account (see `Store::messages_from`).
    pub fn messages_from(&self, account_id: i64, addr: &str, offset: u32, limit: u32) -> Result<SenderPage> {
        self.store.messages_from(account_id, "", addr, offset, limit)
    }

    // ---- writing help (see `ai`) ---------------------------------------------------------

    /// Keep (Some) or forget (None) the Anthropic API key, in the system keychain.
    pub fn set_ai_key(&self, key: Option<&str>) -> Result<()> {
        match key.map(str::trim).filter(|k| !k.is_empty()) {
            Some(k) => self.secrets.set(ai::SECRET_NAME, k),
            None => {
                self.secrets.delete(ai::SECRET_NAME);
                Ok(())
            }
        }
    }

    /// Is there an API key to use?
    pub fn ai_configured(&self) -> bool {
        self.secrets.get(ai::SECRET_NAME).is_ok_and(|k| !k.is_empty())
    }

    /// Run a writing task with `model`, its text streamed to `on_text` as it comes.
    pub async fn ai_run(
        &self,
        model: &str,
        task: &ai::Task,
        request: &ai::Request,
        cancel: tokio::sync::watch::Receiver<bool>,
        on_text: impl FnMut(&str),
    ) -> Result<ai::Outcome> {
        let key = self
            .secrets
            .get(ai::SECRET_NAME)
            .map_err(|_| anyhow!("Add your Anthropic API key in Settings › AI first."))?;
        ai::run(&key, model, task, request, cancel, on_text).await
    }

    pub fn signatures(&self) -> Result<signatures::Signatures> {
        self.store.signatures()
    }

    pub fn save_signature(&self, id: Option<i64>, name: &str, html: &str) -> Result<i64> {
        self.store.save_signature(id, name, &mime::sanitize_signature(html))
    }

    pub fn delete_signature(&self, id: i64) -> Result<()> {
        self.store.delete_signature(id)
    }

    pub fn set_signature_defaults(&self, account_id: i64, new_id: Option<i64>, reply_id: Option<i64>) -> Result<()> {
        self.store.set_signature_defaults(account_id, new_id, reply_id)
    }

    pub fn message_in_folder(&self, id: i64, folder_id: Option<i64>) -> Result<bool> {
        self.store.message_in_folder(id, folder_id)
    }

    pub fn list_threads(&self, folder_id: i64, scope: ThreadScope, filter: &sort::ListFilter, offset: u32, limit: u32) -> Result<ThreadPage> {
        self.store.list_threads_filtered(folder_id, scope, filter, offset, limit)
    }

    /// `account_id` None: every account.
    pub fn search(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage> {
        self.store.search(account_id, folder_id, query, fields, offset, limit)
    }

    /// `search`, of only the mail `filter` shows (View options › Show), in `sort`'s order.
    #[allow(clippy::too_many_arguments)]
    pub fn search_with(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &sort::ListFilter,
        sort: sort::ListSort,
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage> {
        self.store.search_with(account_id, folder_id, query, fields, filter, sort, offset, limit)
    }

    /// The ids of a search's results, as `search_with` pages them.
    #[allow(clippy::too_many_arguments)]
    pub fn search_ids(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &sort::ListFilter,
        sort: sort::ListSort,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<i64>> {
        self.store.search_ids_with(account_id, folder_id, query, fields, filter, sort, offset, limit)
    }

    /// A search's groups, as `list_groups` gives a folder's (see `Store::search_groups`).
    #[allow(clippy::too_many_arguments)]
    pub fn search_groups(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &sort::ListFilter,
        sort: sort::ListSort,
        bounds: &[i64],
    ) -> Result<Vec<sort::ListGroup>> {
        self.store.search_groups(account_id, folder_id, query, fields, filter, sort, bounds)
    }

    /// The folder each search result shows in (see `Store::result_folders`).
    pub fn result_folders(&self, ids: &[i64], folder_id: Option<i64>) -> Result<Vec<(i64, i64)>> {
        self.store.result_folders(ids, folder_id)
    }

    /// `search_index_of`, among only the mail `filter` shows.
    pub fn search_index_of_with(
        &self,
        account_id: impl Into<Option<i64>>,
        folder_id: Option<i64>,
        query: &str,
        fields: &[&str],
        filter: &sort::ListFilter,
        sort: sort::ListSort,
        id: i64,
    ) -> Result<Option<u32>> {
        self.store.search_index_of_with(account_id, folder_id, query, fields, filter, sort, id)
    }

    /// Where message `id` is among a search's results, or None if it isn't one.
    pub fn search_index_of(&self, account_id: impl Into<Option<i64>>, folder_id: Option<i64>, query: &str, fields: &[&str], id: i64) -> Result<Option<u32>> {
        self.store.search_index_of(account_id, folder_id, query, fields, id)
    }

    pub fn thread_messages(&self, thread_id: i64, folder_id: i64, scope: ThreadScope) -> Result<ThreadView> {
        self.store.thread_messages(thread_id, folder_id, scope)
    }

    /// The rendered message, or `None` after queueing its download at top priority.
    pub fn get_message(&self, id: i64) -> Result<Option<MessageDetail>> {
        let detail = self.stored_message(id)?;
        if detail.is_none() && !self.store.has_body(id)? {
            let account_id = self.store.message_account(id)?.ok_or_else(|| anyhow!("no such message"))?;
            if let Some(s) = self.running.lock().unwrap().get(&account_id) {
                s.request_body(id);
            }
        }
        Ok(detail)
    }

    /// [`Self::get_message`], only if it's here already: None asks for no download. For reading
    /// ahead what may be opened next.
    pub fn stored_message(&self, id: i64) -> Result<Option<MessageDetail>> {
        if let Some(f) = self.files.get(id) {
            return Ok(f.detail(id));
        }
        match self.store.body(id)? {
            Some(raw) => {
                let mut detail = mime::render(id, &raw, self.store.message_date(id)?);
                if let Some(d) = detail.as_mut() {
                    // The user's own (Sent, Drafts): no server checked it, as it never came in,
                    // so it isn't "not verified"; but what's in it may be anyone's (a forwarded
                    // message, a quote), so no sender's or domain's rule loads its images either.
                    // A reply's do load when the message it answers would load its own (#105).
                    if self.store.in_sent_or_drafts(id)? {
                        d.sender_own = true;
                        d.sender_check = None;
                        d.spam = None;
                        d.sender_domain = None;
                        d.remote_allowed = self.store.allow_remote(id, false, false)? || self.original_loads_images(id)?;
                    } else {
                        d.remote_allowed = self.incoming_images(id, d)?;
                        // Only a warning (#104): a pass proves the address, not the sender.
                        d.sender_check.take_if(|c| c.state != crate::model::SenderState::Failed);
                        // In Spam, or a spam filter's mark: a warning too, wherever it's seen
                        // (search, All Mail, a conversation).
                        if self.store.in_junk(id)? {
                            d.spam = Some(crate::model::SpamMark::Folder);
                        }
                        d.unsubscribe = self.unsubscribe_offer(id, &raw)?.map(|(offer, _)| offer);
                    }
                    d.invite = self.invite_in(id, &raw)?;
                    d.tags = self.store.message_tags(id)?;
                    d.from_vouched = self.store.is_from_vouched(id)?;
                }
                // Attachments not downloaded yet are still listed, numbered after the stored ones.
                if let (Some(d), Some(json)) = (detail.as_mut(), self.store.omitted(id)?) {
                    let omitted: Vec<partial::OmittedPart> = serde_json::from_str(&json).unwrap_or_default();
                    let first = d.attachments.len();
                    let cached = self.store.cached_attachment_indices(id)?;
                    d.attachments.extend(omitted.into_iter().enumerate().map(|(k, o)| Attachment {
                        index: first + k,
                        openable: mime::is_openable(&o.name),
                        downloaded: cached.contains(&(first + k)),
                        name: o.name,
                        mime: o.mime,
                        size: o.size,
                    }));
                }
                Ok(detail)
            }
            None => Ok(None),
        }
    }

    /// The pictures accounts have as their markers: (account, data: URL).
    pub fn account_logos(&self) -> Result<Vec<(i64, String)>> {
        self.store.account_logos()
    }

    pub fn set_account_logo(&self, account_id: i64, data_url: Option<&str>) -> Result<()> {
        self.store.set_account_logo(account_id, data_url)?;
        let _ = self.events.send(CoreEvent::FoldersChanged { account_id });
        Ok(())
    }

    /// Always load remote images in mail from this message's sender; returns the address.
    pub fn allow_remote_from_sender(&self, id: i64) -> Result<String> {
        let addr = self.store.message_from_addr(id)?.filter(|a| !a.trim().is_empty()).ok_or_else(|| anyhow!("This message has no sender."))?;
        self.store.set_remote_sender(&addr, true)?;
        Ok(addr)
    }

    /// Whether mail that came in loads its images: its own "Load images", or a rule for its
    /// sender, or its domain's when the user turned those on. Rules trust the From address only
    /// as far as the account's server checks it (`from_believed`); `d` is marked to match.
    fn incoming_images(&self, id: i64, d: &mut MessageDetail) -> Result<bool> {
        // The sender's check (#104) only where the account's server wrote it.
        if !self.server_checked(id, d.auth_server.as_deref())? {
            d.sender_check = None;
        }
        let believed = self.from_believed(id, d.auth_server.as_deref(), d.sender_verified)?;
        if !believed {
            d.sender_domain = None;
        }
        d.sender_unverified = !believed;
        let domains = d.sender_domain.is_some() && self.store.domain_rules()?;
        self.store.allow_remote(id, domains, believed)
    }

    /// Whether the message `id` replies to (stored, in the same account) loads its images, by its
    /// own trust, decided as when it's opened: a forged message that only claims a trusted sender
    /// gives its reply nothing, and one of the user's own gives only its own "Load images".
    fn original_loads_images(&self, id: i64) -> Result<bool> {
        let Some(original) = self.store.replied_to(id)? else { return Ok(false) };
        if self.store.in_sent_or_drafts(original)? {
            return self.store.allow_remote(original, false, false);
        }
        // Its sender is checked from its own headers: without its body, not believed.
        let Some(raw) = self.store.body(original)? else { return Ok(false) };
        let Some(mut d) = mime::render(original, &raw, self.store.message_date(original)?) else { return Ok(false) };
        self.incoming_images(original, &mut d)
    }

    /// Whether picture rules may believe message `id` is from its From address. Where the
    /// account's server checks senders, only when that check vouched for the sender's domain
    /// (`vouched`, `mime::sender_vouched`); elsewhere the address is taken as written, and a
    /// rule is only as safe as that. A server checks when it's Gmail or Microsoft (they write
    /// their own Authentication-Results on top of every message they receive), or when the
    /// topmost one carries the name of the account's own server (`auth_server`): then that's
    /// the one it wrote. A server that writes none leaves the sender free to write one, so a
    /// name that doesn't match proves nothing, and only ever makes this stricter.
    fn from_believed(&self, id: i64, auth_server: Option<&str>, vouched: bool) -> Result<bool> {
        let Some(account_id) = self.store.message_account(id)? else { return Ok(false) };
        let Some(account) = self.store.accounts()?.into_iter().find(|a| a.id == account_id) else { return Ok(false) };
        Ok(!Self::server_checks_senders(&account, auth_server) || vouched)
    }

    /// Whether message `id`'s topmost Authentication-Results is its account's server's own
    /// (`server_checks_senders`), so what it says can be shown.
    fn server_checked(&self, id: i64, auth_server: Option<&str>) -> Result<bool> {
        let Some(account_id) = self.store.message_account(id)? else { return Ok(false) };
        let Some(account) = self.store.accounts()?.into_iter().find(|a| a.id == account_id) else { return Ok(false) };
        Ok(Self::server_checks_senders(&account, auth_server))
    }

    /// Whether `account`'s server checks who mail is from (`from_believed`).
    pub(crate) fn server_checks_senders(account: &Account, auth_server: Option<&str>) -> bool {
        let own = |host: &str| icons::registrable_domain(&format!("x@{host}"));
        matches!(account.provider, Provider::Gmail | Provider::Outlook)
            || auth_server.is_some_and(|s| {
                [Some(account.imap_host.as_str()), account.smtp_host.as_deref()].into_iter().flatten().any(|h| own(h).as_deref() == Some(s))
            })
    }

    // ---- unsubscribing by the message's List-Unsubscribe headers (#117) --------------------

    /// How the list message `id` (with the stored message `raw`) came from can be left, and its
    /// headers; None for mail without a usable List-Unsubscribe, the user's own (in Sent or
    /// Drafts, or from one of their addresses), and mail only in Trash or Spam. One-click only
    /// where the account's server checks senders (`server_checks_senders`: its topmost
    /// Authentication-Results is its own) and passed a DKIM signature covering both headers.
    fn unsubscribe_offer(&self, id: i64, raw: &[u8]) -> Result<Option<(UnsubscribeOffer, unsubscribe::ListHeaders)>> {
        let Some(msg) = mail_parser::MessageParser::default().parse_headers(raw) else { return Ok(None) };
        let h = unsubscribe::list_headers(&msg);
        if !h.any() || self.store.in_sent_or_drafts(id)? || self.store.only_in_trash_or_spam(id)? {
            return Ok(None);
        }
        let Some(account_id) = self.store.message_account(id)? else { return Ok(None) };
        let account = self.account(account_id)?;
        let from = self.store.message_from_addr(id)?.unwrap_or_default();
        let own = self.store.accounts()?.iter().any(|a| a.email.eq_ignore_ascii_case(&from))
            || self.store.identities()?.iter().any(|i| i.email.eq_ignore_ascii_case(&from));
        if own {
            return Ok(None);
        }
        let signed = Self::server_checks_senders(&account, mime::auth_server(&msg).as_deref())
            && unsubscribe::dkim_covers(&msg, &unsubscribe::SIGNED_HEADERS);
        let Some(method) = unsubscribe::choose(&h, signed) else { return Ok(None) };
        let key = unsubscribe::list_key(h.list_id.as_deref(), &from);
        let offer = UnsubscribeOffer {
            method,
            https: h.https.clone(),
            mailto: h.mailto.as_deref().and_then(unsubscribe::parse_mailto).map(|m| m.to.join(", ")),
            list_id: h.list_id.clone(),
            unsubscribed: self.store.unsubscribed_at(account_id, &key)?,
        };
        Ok(Some((offer, h)))
    }

    /// Unsubscribe from the list message `id` came from, by `method`, which the message must
    /// offer (`unsubscribe_offer`, read again here from its stored headers; nothing the window
    /// says is used): one-click POSTs to its https: address; mailto: sends the message its
    /// mailto: describes, without a signature, from the address it came to (as a reply would
    /// go), through the outbox like any other, so it shows in Sent; a link is only handed back,
    /// for the window to open. Done (for a POST: answered with success), the list is
    /// remembered as unsubscribed from in this account.
    pub async fn unsubscribe(&self, id: i64, method: UnsubscribeMethod) -> Result<UnsubscribeOutcome> {
        let raw = self.store.body(id)?.ok_or_else(|| anyhow!("This message isn't downloaded yet."))?;
        let (offer, h) = self.unsubscribe_offer(id, &raw)?.ok_or_else(|| {
            anyhow!("There's no way to unsubscribe from this message: its headers have none, or it's your own, or it's in Trash or Spam.")
        })?;
        let account_id = self.store.message_account(id)?.ok_or_else(|| anyhow!("no such message"))?;
        let from = self.store.message_from_addr(id)?.unwrap_or_default();
        let outcome = match method {
            UnsubscribeMethod::OneClick => {
                if offer.method != UnsubscribeMethod::OneClick {
                    bail!(
                        "One-click unsubscribe isn't offered for this message: it doesn't ask for it, or nothing shows the \
                         list signed its unsubscribe headers (a DKIM signature your mail server checked)."
                    );
                }
                let outcome = unsubscribe::one_click(h.https.as_deref().unwrap_or_default()).await;
                tracing::info!(ok = outcome.ok, status = ?outcome.status, detail = ?outcome.detail, "one-click unsubscribe");
                outcome
            }
            UnsubscribeMethod::Mailto => {
                let m = h
                    .mailto
                    .as_deref()
                    .and_then(unsubscribe::parse_mailto)
                    .ok_or_else(|| anyhow!("This message has no address to write to to unsubscribe."))?;
                let account = self.account(account_id)?;
                let ids: Vec<identities::Identity> = self.store.identities()?.into_iter().filter(|i| i.account_id == account_id).collect();
                // The address it came to (To, Cc, the server's Delivered-To…), as for a reply.
                let came_to: Vec<String> = mail_parser::MessageParser::default()
                    .parse_headers(&raw)
                    .map(|msg| {
                        [msg.to(), msg.cc()].into_iter().flatten().flat_map(|a| a.iter()).filter_map(|a| a.address().map(str::to_string)).collect()
                    })
                    .unwrap_or_default();
                let came_to: Vec<String> = came_to.into_iter().chain(mime::delivered_to(&raw)).collect();
                let req = SendRequest {
                    send_at: None,
                    account_id: account.id,
                    to: m.to.iter().map(|a| Addr { name: None, addr: a.clone() }).collect(),
                    cc: Vec::new(),
                    bcc: Vec::new(),
                    subject: if m.subject.is_empty() { "unsubscribe".into() } else { m.subject },
                    html: compose::text_to_html(&m.body),
                    attachments: Vec::new(),
                    replying_to: None,
                    reaction: None,
                    edit: false,
                    forwarding: None,
                    forward_attachments: Vec::new(),
                    forward_messages: Vec::new(),
                    draft: None,
                    draft_id: None,
                    from_identity: identities::for_reply(&account.email, &ids, &came_to),
                    listed: true,
                    replaces: None,
                    delay_secs: None,
                };
                self.queue_message(req, false, None).await?;
                UnsubscribeOutcome { ok: true, ..Default::default() }
            }
            UnsubscribeMethod::Link => {
                let url = h.https.clone().ok_or_else(|| anyhow!("This message has no unsubscribe page to open."))?;
                UnsubscribeOutcome { ok: true, link: Some(url), ..Default::default() }
            }
        };
        if outcome.ok {
            let how = match method {
                UnsubscribeMethod::OneClick => "oneClick",
                UnsubscribeMethod::Mailto => "mailto",
                UnsubscribeMethod::Link => "link",
            };
            let now = chrono::Utc::now().timestamp();
            self.store.set_unsubscribed(account_id, &unsubscribe::list_key(h.list_id.as_deref(), &from), how, now)?;
        }
        Ok(outcome)
    }

    /// The invitation in message `id`, with what the user answered: their newest reply to it in
    /// Sent (so an answer from another computer counts, and one undone doesn't), else what the
    /// organizer had when sending it. Not to be answered: the user's own, and mail in Spam (it
    /// would tell a spammer the address is read).
    fn invite_in(&self, id: i64, raw: &[u8]) -> Result<Option<invite::Invite>> {
        let Some(mut inv) = invite::of_message(raw) else { return Ok(None) };
        let Some(account_id) = self.store.message_account(id)? else { return Ok(None) };
        let mut mine: Vec<String> = self.store.identities()?.into_iter().filter(|i| i.account_id == account_id).map(|i| i.email).collect();
        mine.push(self.account(account_id)?.email);
        let organizer = inv.organizer.as_ref().map(|o| o.addr.clone()).unwrap_or_default();
        inv.answerable = inv.answerable
            && !mine.iter().any(|a| a.eq_ignore_ascii_case(&organizer))
            && !self.store.in_sent_or_drafts(id)?
            && !self.store.in_junk(id)?;
        if inv.answerable {
            for reply in self.store.own_replies_to(id)? {
                let Some(raw) = self.store.body(reply)? else { continue };
                inv.answered = invite::answer_in(&raw, &inv);
                if inv.answered.is_some() {
                    break;
                }
            }
            inv.answered = inv.answered.or_else(|| inv.answer_of(&mine));
        }
        Ok(Some(inv))
    }

    /// Answer the invitation in message `id`: a reply to its organizer, from the address that
    /// was invited, with the answer for their calendar program. It goes through the outbox (Undo
    /// takes it back) and shows in Sent. Nothing is put in a calendar of the user's.
    pub async fn answer_invite(&self, id: i64, answer: invite::InviteAnswer, delay_secs: Option<u32>) -> Result<SendQueued> {
        let raw = self.store.body(id)?.ok_or_else(|| anyhow!("This message isn't downloaded yet."))?;
        let inv = self.invite_in(id, &raw)?.filter(|i| i.answerable).ok_or_else(|| {
            anyhow!("This message has no invitation to answer: it names no organizer, it's your own, it was canceled, or it's in Spam.")
        })?;
        let organizer = inv.organizer.clone().ok_or_else(|| anyhow!("This invitation names no organizer to answer."))?;
        let account = self.account(self.store.message_account(id)?.ok_or_else(|| anyhow!("no such message"))?)?;
        let ids: Vec<identities::Identity> = self.store.identities()?.into_iter().filter(|i| i.account_id == account.id).collect();
        // The guest it's for, else the address it came to (a forwarded one, or a group's).
        let came_to: Vec<String> = mail_parser::MessageParser::default()
            .parse_headers(&raw)
            .map(|m| [m.to(), m.cc()].into_iter().flatten().flat_map(|a| a.iter()).filter_map(|a| a.address().map(str::to_string)).collect())
            .unwrap_or_default();
        let to: Vec<String> = came_to.into_iter().chain(mime::delivered_to(&raw)).collect();
        let is_guest = |a: &str| inv.guests.iter().any(|g| g.addr.eq_ignore_ascii_case(a));
        let from_identity = match ids.iter().find(|i| is_guest(&i.email)) {
            _ if is_guest(&account.email) => None,
            Some(i) => Some(i.id),
            None => identities::for_reply(&account.email, &ids, &to),
        };
        let me = identities::sender(&account.email, &account.display_name, &ids, from_identity)
            .ok_or_else(|| anyhow!("The address to send from is no longer one of {}'s.", account.email))?;
        let ics = inv.reply(&me, answer, chrono::Utc::now().timestamp());
        let (word, says) = match answer {
            invite::InviteAnswer::Accepted => ("Accepted", "has accepted this invitation"),
            invite::InviteAnswer::Tentative => ("Tentative", "might attend"),
            invite::InviteAnswer::Declined => ("Declined", "has declined this invitation"),
        };
        let what = if inv.summary.is_empty() { "invitation".to_string() } else { inv.summary.clone() };
        let name = me.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| me.addr.clone());
        let req = SendRequest {
            send_at: None,
            account_id: account.id,
            to: vec![organizer],
            cc: Vec::new(),
            bcc: Vec::new(),
            subject: format!("{word}: {}", what.split_whitespace().collect::<Vec<_>>().join(" ")),
            html: format!("<p>{} {says}: {}</p>", compose::escape_html(&name), compose::escape_html(&what)),
            attachments: Vec::new(),
            replying_to: Some(id),
            reaction: None,
            edit: false,
            forwarding: None,
            forward_attachments: Vec::new(),
            forward_messages: Vec::new(),
            draft: None,
            draft_id: None,
            from_identity,
            listed: true,
            replaces: None,
            delay_secs,
        };
        self.queue_message(req, false, Some(ics)).await
    }

    /// How much of the list message `id` came from is in its account, and how much of it was
    /// read (`Store::list_counts`): by its List-Id, else its sender's address. Nothing is
    /// contacted.
    pub fn unsubscribe_counts(&self, id: i64) -> Result<ListCounts> {
        let account_id = self.store.message_account(id)?.ok_or_else(|| anyhow!("no such message"))?;
        let from = self.store.message_from_addr(id)?.unwrap_or_default();
        let list_id = match self.store.body(id)? {
            Some(raw) => unsubscribe::list_headers_of(&raw).list_id,
            None => None,
        };
        let (messages, read) = self.store.list_counts(account_id, list_id.as_deref(), &from)?;
        Ok(ListCounts { messages, read, by_list: list_id.is_some() })
    }

    // ---- settings in a message the user sends themselves (`settings_file`, #94) ------------

    /// Write the settings, with the window's own options `ui`, to a file to attach: its path,
    /// and what it holds (for the message to say). In a folder of its own per export, in the
    /// data folder, so a draft keeps it.
    pub fn settings_file(&self, ui: serde_json::Map<String, serde_json::Value>) -> Result<SettingsSaved> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
        let file = settings_file::export(&self.store, ui, self.own_google_client().is_some(), now)?;
        settings_file::remove_old(&self.store.dir().join("settings"), now);
        let dir = self.store.dir().join("settings").join(now.to_string());
        std::fs::create_dir_all(&dir).with_context(|| format!("making {}", dir.display()))?;
        let path = dir.join(settings_file::FILE_NAME);
        std::fs::write(&path, serde_json::to_vec_pretty(&file)?).with_context(|| format!("writing {}", path.display()))?;
        Ok(SettingsSaved { path: path.to_string_lossy().into_owned(), summary: settings_file::summary(&file) })
    }

    /// Message `id`'s settings, if it carries them, and what importing them here would do; or
    /// why they can't be imported.
    pub async fn settings_offer(&self, id: i64) -> Result<Option<SettingsOffer>> {
        Ok(match self.settings_in(id).await {
            Ok(None) => None,
            Ok(Some(file)) => Some(SettingsOffer { preview: Some(settings_file::preview(&self.store, &file)?), refused: None }),
            Err(e) => Some(SettingsOffer { preview: None, refused: Some(format!("{e:#}")) }),
        })
    }

    /// Import message `id`'s settings (`settings_file::apply`), read and checked again here.
    /// Accounts added start at once, each waiting for its sign-in.
    pub async fn settings_import(
        &self,
        id: i64,
        accounts: Vec<String>,
        settings: bool,
    ) -> Result<settings_file::Applied> {
        let file = self.settings_in(id).await?.ok_or_else(|| anyhow!("This message has no settings to import."))?;
        self.take_settings(&file, &settings_file::Taking { servers: accounts.clone(), accounts, rest: settings, signature_ids: false })
    }

    /// Take `file` in (`settings_file::take`), starting the accounts it adds or connects otherwise.
    fn take_settings(&self, file: &settings_file::SettingsFile, taking: &settings_file::Taking) -> Result<settings_file::Applied> {
        let (applied, again) = {
            let _turn = self.accounts_change.lock().unwrap();
            // An account pointed at other servers, or signing in otherwise: its sync stops
            // first, so nothing it's doing lands after its folders are reset.
            let again = settings_file::reconnecting(&self.store, file, &taking.servers)?;
            for id in &again {
                if let Some(old) = self.running.lock().unwrap().remove(id) {
                    old.stop();
                }
                self.needs_password.lock().unwrap().remove(id);
            }
            (settings_file::take(&self.store, file, taking)?, again)
        };
        for &account_id in applied.added.iter().chain(&again) {
            let account = self.account(account_id)?;
            if let Err(e) = self.start_account(account.clone()) {
                tracing::info!(account = account.email, "imported; waiting for its sign-in: {e:#}");
                self.needs_password.lock().unwrap().insert(account_id);
            }
        }
        for account in self.store.accounts()? {
            let _ = self.events.send(CoreEvent::FoldersChanged { account_id: account.id });
        }
        Ok(applied)
    }

    /// The settings file message `id` carries (an attachment named `email-settings.json`), if
    /// any; an error if it can't be imported, saying why.
    async fn settings_in(&self, id: i64) -> Result<Option<settings_file::SettingsFile>> {
        let detail = self.get_message(id)?.ok_or_else(|| anyhow!("This message isn't downloaded yet."))?;
        let Some(att) = detail.attachments.iter().find(|a| a.name.eq_ignore_ascii_case(settings_file::FILE_NAME)) else { return Ok(None) };
        if !self.settings_from_user(id)? {
            bail!(
                "Import these from the copy in your Sent folder: nothing shows this message is from you, and anyone \
                 can send a settings file."
            );
        }
        let (_, _, bytes) = self.attachment(id, att.index).await?;
        settings_file::parse(&bytes).map(Some)
    }

    /// Whether message `id` is the user's own: in one of its account's Sent folders (only they
    /// put mail there), or from one of their addresses as their server confirms
    /// (`server_checks_senders` and `mime::sender_vouched`; taken as written, it proves nothing).
    fn settings_from_user(&self, id: i64) -> Result<bool> {
        let Some(account_id) = self.store.message_account(id)? else { return Ok(false) };
        let folders = self.store.folders(account_id)?;
        let in_sent = self.store.message_folder_ids(id)?.iter().any(|f| folders.iter().any(|x| x.id == *f && x.role == Some(FolderRole::Sent)));
        if in_sent {
            return Ok(true);
        }
        let Some(from) = self.store.message_from_addr(id)? else { return Ok(false) };
        let own = self.store.accounts()?.iter().any(|a| a.email.eq_ignore_ascii_case(&from))
            || self.store.identities()?.iter().any(|i| i.email.eq_ignore_ascii_case(&from));
        if !own {
            return Ok(false);
        }
        let Some(raw) = self.store.body(id)? else { return Ok(false) };
        let Some(msg) = mail_parser::MessageParser::default().parse(&raw) else { return Ok(false) };
        let account = self.account(account_id)?;
        Ok(Self::server_checks_senders(&account, mime::auth_server(&msg).as_deref()) && mime::sender_vouched(&msg, &from))
    }

    /// Always load remote images in mail from everyone at this message's sender's domain;
    /// returns it ("@example.com"). Only when the user turned such rules on (Settings ›
    /// General › Privacy), not for gmail.com and the like (anyone can write from there), and
    /// where the account's server checks senders, only when it vouched for this one.
    pub fn allow_remote_from_domain(&self, id: i64) -> Result<String> {
        if !self.store.domain_rules()? {
            bail!("Rules for everyone at a domain are off: allow this sender instead.");
        }
        let raw = self.store.body(id)?.ok_or_else(|| anyhow!("This message isn't downloaded yet."))?;
        let msg = mail_parser::MessageParser::default().parse(&raw).ok_or_else(|| anyhow!("This message can't be read."))?;
        let addr = self.store.message_from_addr(id)?.filter(|a| !a.trim().is_empty()).ok_or_else(|| anyhow!("This message has no sender."))?;
        let domain = icons::icon_domain(&addr).ok_or_else(|| anyhow!("Anyone can have an address there: allow this sender instead."))?;
        if !self.from_believed(id, mime::auth_server(&msg).as_deref(), mime::sender_vouched(&msg, &addr))? {
            bail!("Nothing shows this message is really from {domain}: allow this sender instead.");
        }
        let entry = format!("@{domain}");
        self.store.set_remote_sender(&entry, true)?;
        Ok(entry)
    }

    /// Whether "Always load…" can cover everyone at a domain (off unless the user turns it on).
    pub fn domain_rules(&self) -> Result<bool> {
        self.store.domain_rules()
    }

    /// Whether search reads the text in attachments (off unless turned on).
    pub fn attachment_search(&self) -> Result<bool> {
        self.store.attachment_search()
    }

    pub fn set_attachment_search(&self, on: bool) -> Result<()> {
        self.store.set_attachment_search(on)
    }

    pub fn set_domain_rules(&self, on: bool) -> Result<()> {
        self.store.set_domain_rules(on)
    }

    /// Whether a picture in a message that only loads over plain http may be fetched that way
    /// (`icons::mail_image`), its address visible on the network. On unless turned off.
    pub fn http_pictures(&self) -> Result<bool> {
        self.store.choice("http_pictures", true)
    }

    pub fn set_http_pictures(&self, on: bool) -> Result<()> {
        self.store.set_choice("http_pictures", on)
    }

    /// Those whose images always load, for Settings: when each was added and their company's logo
    /// if one is kept (none is looked up here); with `mail`, also how much mail here is from each,
    /// and the newest one's date and name (reads every message's sender).
    pub fn remote_senders(&self, mail: bool) -> Result<Vec<RemoteSender>> {
        let rules = self.store.remote_senders_added()?;
        let mut from = if mail { self.store.mail_from(&rules.iter().map(|(a, _)| a.clone()).collect::<Vec<_>>())? } else { HashMap::new() };
        rules
            .into_iter()
            .map(|(addr, added)| {
                let icon = match icons::icon_domain(&addr) {
                    Some(domain) => self.store.sender_icon(&domain)?.and_then(|(icon, _)| icon).map(|i| i.data_url()),
                    None => None,
                };
                let m = from.remove(&addr);
                let name = m.as_ref().map(|m| m.name.trim().to_string()).filter(|n| !addr.starts_with('@') && !n.is_empty() && !n.eq_ignore_ascii_case(&addr));
                Ok(RemoteSender { addr, added, name, messages: m.as_ref().map_or(0, |m| m.messages), latest: m.map(|m| m.latest), icon })
            })
            .collect()
    }

    /// Undo of taking one off: back, as added when it first was.
    pub fn restore_remote_sender(&self, addr: &str, added: i64) -> Result<()> {
        self.store.restore_remote_sender(addr, added)
    }

    pub fn set_remote_sender(&self, addr: &str, on: bool) -> Result<()> {
        self.store.set_remote_sender(addr, on)
    }

    /// Remember the user's "Load images" choice for a message.
    pub fn set_allow_remote(&self, id: i64, allow: bool) -> Result<()> {
        if self.files.set_allow_remote(id, allow) {
            return Ok(());
        }
        self.store.set_allow_remote(id, allow)
    }

    /// Mark a message read or unread: instantly in the local store, then on the server.
    /// Read or unread, as an action (opening a message marks it read): through the same queue
    /// as "Mark unread" and the rest, so the server gets the changes in the order they were made.
    /// (A separate fast path for "read" could reach the server after a later "unread", and the
    /// next sync then put "read" back.) Already in that state: nothing to send.
    pub fn set_read(&self, id: i64, read: bool) -> Result<()> {
        let seen = self.store.message_flags(id)? & flags::SEEN != 0;
        if seen == read {
            return Ok(());
        }
        let Some(&folder) = self.store.message_folder_ids(id)?.first() else { return Ok(()) };
        let action = if read { actions::Action::Read } else { actions::Action::Unread };
        self.apply_action(action, &[id], folder).map(|_| ())
    }

    pub fn sync_status(&self) -> Vec<SyncStatus> {
        let mut out: Vec<SyncStatus> = self.running.lock().unwrap().values().map(|s| s.status()).collect();
        for &account_id in self.needs_password.lock().unwrap().iter() {
            out.push(SyncStatus {
                account_id,
                phase: SyncPhase::Auth,
                folder_id: None,
                done: 0,
                total: 0,
                message: Some(match self.store.accounts().ok().and_then(|l| l.into_iter().find(|a| a.id == account_id)).map(|a| a.auth) {
                    Some(AuthKind::Password) | None => "No saved password for this account.".into(),
                    Some(_) => "No saved sign-in for this account.".into(),
                }),
            });
        }
        out
    }
}

/// A file name for a message forwarded as an attachment, or saved: its subject, made safe.
fn eml_name(subject: &str) -> String {
    let clean: String = subject
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let short: String = clean.chars().take(80).collect();
    format!("{}.eml", if short.is_empty() { "message".to_string() } else { short })
}

/// Apply an action locally and queue its server commands (the caller wakes the outbox). Shared
/// by `Core::apply_action` and the sync's snooze waker.
pub(crate) fn queue_action(
    store: &Store,
    events: &broadcast::Sender<CoreEvent>,
    action: actions::Action,
    message_ids: &[i64],
    folder_id: i64,
) -> Result<ActionResult> {
    let (account_id, _) = store.folder(folder_id)?.ok_or_else(|| anyhow!("unknown folder"))?;
    let account = store.accounts()?.into_iter().find(|a| a.id == account_id).ok_or_else(|| anyhow!("no such account"))?;
    // Exchange keeps no keywords; with Graph allowed, tags and snooze go there instead.
    if action.needs_keywords() && account.keywords == Some(false) && !account.graph {
        bail!("This account's mail server doesn't keep tags or snooze times.");
    }
    let gmail = account.provider == Provider::Gmail;
    let snooze = matches!(action, actions::Action::Snooze { .. } | actions::Action::Unsnooze | actions::Action::Wake);
    let planned = actions::plan(store, account_id, gmail, action, message_ids, folder_id)?;
    let snapshot = store.snapshot(message_ids)?;
    let mut changed = store.apply_local(&planned.change)?;
    if snooze {
        // Gone off: at the top of the Inbox by that time; snoozed again: back to its own date.
        store.settle_inbox_dates(message_ids)?;
    }
    // Rows show flags and tags, so every folder holding these messages refreshes, not only
    // those whose counts changed (a tag or a non-Gmail star changes no count).
    for id in message_ids {
        changed.extend(store.message_folder_ids(*id)?);
    }
    changed.sort_unstable();
    changed.dedup();
    let _ = events.send(CoreEvent::MessagesChanged { folder_ids: changed });
    let _ = events.send(CoreEvent::FoldersChanged { account_id });
    if planned.ops.is_empty() {
        return Ok(ActionResult { op_id: None, undoable: false, changed: false });
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as i64;
    // Ops run in queue order among those due, so an op that looks its message up (a copy an
    // earlier queued move put there) waits until everything queued before it is due too:
    // a star right after a move otherwise reaches the server before the move does.
    let mut not_before = now + planned.delay_ms;
    if planned.ops.iter().any(|op| op.is_lookup()) {
        not_before = not_before.max(store.last_op_due(account_id)?.unwrap_or(0));
    }
    let op_id = store.enqueue_ops(
        account_id,
        &serde_json::to_string(&planned.ops)?,
        &serde_json::to_string(&snapshot)?,
        &serde_json::to_string(&planned.folders)?,
        not_before,
    )?;
    Ok(ActionResult { op_id: Some(op_id), undoable: planned.delay_ms > 0, changed: true })
}

/// Addresses never suggested: the user's own, and those they removed from the suggestions.
fn not_suggested(store: &Store) -> Result<Vec<String>> {
    let mut out: Vec<String> = store.accounts()?.into_iter().map(|a| a.email.to_ascii_lowercase()).collect();
    out.extend(store.forgotten_addresses()?);
    Ok(out)
}

/// A folder change's answer. Not waited for with a time limit: the queued actions on its
/// folders go first (a batch of label changes can take minutes on Gmail), and each step has its
/// own (the NOOP before it 10 s, every command a stalled-connection limit).
async fn folder_reply(rx: tokio::sync::oneshot::Receiver<Result<sync::FolderDone>>) -> Result<sync::FolderDone> {
    rx.await.map_err(|_| anyhow!("the account stopped syncing"))?
}

/// An account's changes waiting to be sent (`Core::pending_actions`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingActions {
    pub account_id: i64,
    pub commands: u32,
}

/// Settings written to attach (`Core::settings_file`): where, and what they hold.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSaved {
    pub path: String,
    pub summary: settings_file::Summary,
}

/// A message's settings (`Core::settings_offer`): what importing them would do, or why they
/// can't be imported.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsOffer {
    pub preview: Option<settings_file::Preview>,
    pub refused: Option<String>,
}

/// What `Core::delete_folder` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct FolderDeleted {
    /// false: not deleted, because it has more messages than the user was warned about.
    pub deleted: bool,
    /// The messages in it (and its subfolders), as the server counts them (deleted for good).
    pub messages: u32,
    /// It went into Trash, nothing lost (outside Gmail).
    pub trashed: bool,
    /// The folder itself is in Trash, its subfolders and mail in it: `move_folder` puts it back.
    /// (Not where Trash takes no folders: then only its mail went there.)
    pub kept: bool,
}

/// Which folders can be made and deleted where.
pub mod folder_rules {
    use crate::model::{Folder, FolderRole};

    /// Gmail's own folders ("[Gmail]/Sent Mail" and such), whatever their role.
    fn gmail_system(f: &Folder) -> bool {
        matches!(f.path.first().map(String::as_str), Some("[Gmail]" | "[Google Mail]"))
    }

    fn inbox(f: &Folder) -> bool {
        f.role == Some(FolderRole::Inbox) || f.raw_name.eq_ignore_ascii_case("INBOX")
    }

    /// Not Inbox, Sent, Trash and the like, nor Gmail's own.
    pub fn deletable(f: &Folder) -> bool {
        f.role.is_none() && !inbox(f) && !gmail_system(f)
    }

    /// Gmail takes a label under a label of the user's, not under Inbox or its own folders.
    pub fn takes_gmail_label(f: &Folder) -> bool {
        deletable(f)
    }

    /// Why a label at the top of a Gmail account can't be called `name`: Gmail keeps the name
    /// for its own folders. A label made over IMAP with one ("Chats") becomes "[Imap]/Chats",
    /// and labeling mail with it by name does nothing.
    pub fn gmail_reserved(name: &str) -> Option<String> {
        const RESERVED: &[&str] = &[
            "Inbox", "Sent", "Sent Mail", "Drafts", "Draft", "Spam", "Trash", "Bin", "Starred", "Important", "Chats",
            "Chat", "All Mail", "Snoozed", "Scheduled", "Outbox",
        ];
        let name = name.trim();
        RESERVED.iter().any(|r| r.eq_ignore_ascii_case(name)).then(|| {
            format!("Gmail keeps the name “{name}” for its own use, so a label can't have it (Gmail would show it as “[Imap]/{name}”). Choose another name, such as “My {name}”.")
        })
    }

    /// Where a folder "at the top" goes: under INBOX on servers that keep every folder there
    /// (Courier and some Dovecot setups: INBOX.Work), else at the top (None).
    pub fn top_parent(folders: &[Folder]) -> Option<&Folder> {
        let inbox = folders.iter().find(|f| inbox(f) && f.path.len() == 1)?;
        let others: Vec<_> = folders.iter().filter(|f| f.id != inbox.id).collect();
        let all_under = !others.is_empty() && others.iter().all(|f| f.path.len() > 1 && f.path[0].eq_ignore_ascii_case(&inbox.path[0]));
        all_under.then_some(inbox)
    }

    /// A folder beside where `name` would go that's already called that (ignoring case).
    pub fn sibling_named<'a>(folders: &'a [Folder], parent: Option<&Folder>, name: &str) -> Option<&'a Folder> {
        let base: &[String] = parent.map_or(&[], |p| &p.path);
        let name = name.trim();
        folders
            .iter()
            .find(|f| f.path.len() == base.len() + 1 && f.path.starts_with(base) && f.path.last().is_some_and(|l| l.eq_ignore_ascii_case(name)))
    }

    /// Where deleting `f` puts it: the account's Trash, outside Gmail (deleting a label keeps
    /// its mail in All Mail, and Gmail takes no labels under Trash), unless `f` is in Trash
    /// already (deleted for good from there). None: deleted for good.
    pub fn trash_for<'a>(provider: crate::model::Provider, folders: &'a [Folder], f: &Folder) -> Option<&'a Folder> {
        if provider == crate::model::Provider::Gmail {
            return None;
        }
        let trash = folders.iter().find(|t| t.role == Some(FolderRole::Trash) && t.selectable)?;
        let inside = f.path.len() > trash.path.len() && f.path.starts_with(&trash.path);
        (!inside).then_some(trash)
    }

    /// `name`, or "name 2", "name 3"… : the first that isn't taken under `parent`.
    pub fn free_name(folders: &[Folder], parent: Option<&Folder>, name: &str) -> String {
        let name = name.trim();
        (1..)
            .map(|n| if n == 1 { name.to_string() } else { format!("{name} {n}") })
            .find(|c| sibling_named(folders, parent, c).is_none())
            .unwrap_or_else(|| name.to_string())
    }

    /// `f` and the folders under it, deepest first (IMAP's DELETE doesn't take subfolders along).
    pub fn with_subfolders<'a>(folders: &'a [Folder], f: &Folder) -> Vec<&'a Folder> {
        let mut out: Vec<&Folder> = folders.iter().filter(|g| g.account_id == f.account_id && g.path.len() >= f.path.len() && g.path.starts_with(&f.path)).collect();
        out.sort_by(|a, b| b.path.len().cmp(&a.path.len()).then_with(|| a.raw_name.cmp(&b.raw_name)));
        out
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn folder(id: i64, raw: &str, sep: char, role: Option<FolderRole>) -> Folder {
            let path: Vec<String> = raw.split(sep).map(str::to_string).collect();
            Folder {
                id,
                account_id: 1,
                display_name: path.last().cloned().unwrap_or_default(),
                path,
                role,
                selectable: true,
                total: 0,
                unread: 0,
                synced_count: 0,
                unsent: 0,
                scheduled: 0,
                raw_name: raw.to_string(),
            }
        }

        #[test]
        fn what_can_be_deleted() {
            assert!(!deletable(&folder(1, "INBOX", '/', Some(FolderRole::Inbox))));
            assert!(!deletable(&folder(2, "Sent", '/', Some(FolderRole::Sent))));
            assert!(!deletable(&folder(3, "[Gmail]/Starred", '/', None)), "Gmail's own");
            assert!(!deletable(&folder(4, "[Gmail]", '/', None)));
            assert!(deletable(&folder(5, "Receipts", '/', None)));
            assert!(deletable(&folder(6, "INBOX.Receipts", '.', None)), "under INBOX on Courier");
        }

        #[test]
        fn subfolders_go_first() {
            let fs = vec![
                folder(1, "INBOX", '/', Some(FolderRole::Inbox)),
                folder(2, "Work", '/', None),
                folder(3, "Work/2025", '/', None),
                folder(4, "Work/2025/Q1", '/', None),
                folder(5, "Workshop", '/', None),
            ];
            let ids: Vec<i64> = with_subfolders(&fs, &fs[1]).iter().map(|f| f.id).collect();
            assert_eq!(ids, vec![4, 3, 2], "deepest first, not Workshop");
        }

        #[test]
        fn where_a_top_folder_goes() {
            let gmail = vec![folder(1, "INBOX", '/', Some(FolderRole::Inbox)), folder(2, "[Gmail]/Sent Mail", '/', Some(FolderRole::Sent)), folder(3, "Work", '/', None)];
            assert!(top_parent(&gmail).is_none());
            let courier = vec![
                folder(1, "INBOX", '.', Some(FolderRole::Inbox)),
                folder(2, "INBOX.Sent", '.', Some(FolderRole::Sent)),
                folder(3, "INBOX.Trash", '.', Some(FolderRole::Trash)),
            ];
            assert_eq!(top_parent(&courier).map(|f| f.id), Some(1));
            assert!(top_parent(&courier[..1]).is_none(), "only INBOX: nothing says so");
        }

        #[test]
        fn deleting_goes_to_trash_outside_gmail() {
            use crate::model::Provider;
            let fs = vec![
                folder(1, "INBOX", '/', Some(FolderRole::Inbox)),
                folder(2, "Trash", '/', Some(FolderRole::Trash)),
                folder(3, "Work", '/', None),
                folder(4, "Trash/Work", '/', None),
                folder(5, "Trash/Work 2", '/', None),
            ];
            assert_eq!(trash_for(Provider::Imap, &fs, &fs[2]).map(|t| t.id), Some(2));
            assert!(trash_for(Provider::Imap, &fs, &fs[3]).is_none(), "already in Trash: for good");
            assert!(trash_for(Provider::Gmail, &fs, &fs[2]).is_none(), "Gmail: the label goes");
            assert!(trash_for(Provider::Imap, &fs[..1], &fs[0]).is_none(), "no Trash: for good");
            assert_eq!(free_name(&fs, Some(&fs[1]), "Work"), "Work 3");
            assert_eq!(free_name(&fs, Some(&fs[1]), "Play"), "Play");
        }

        #[test]
        fn a_name_already_there() {
            let fs = vec![folder(1, "INBOX", '/', Some(FolderRole::Inbox)), folder(2, "Work", '/', None), folder(3, "Work/Clients", '/', None)];
            assert_eq!(sibling_named(&fs, None, " work ").map(|f| f.id), Some(2));
            assert_eq!(sibling_named(&fs, Some(&fs[1]), "CLIENTS").map(|f| f.id), Some(3));
            assert!(sibling_named(&fs, None, "Clients").is_none(), "only beside it");
        }

        #[test]
        fn gmail_keeps_some_names_for_itself() {
            let why = gmail_reserved(" chats ").expect("Chats is Gmail's");
            assert!(why.contains("“chats”") && why.contains("[Imap]/chats"), "{why}");
            assert!(gmail_reserved("All Mail").is_some() && gmail_reserved("INBOX").is_some());
            assert!(gmail_reserved("My Chats").is_none() && gmail_reserved("Chats 2026").is_none());
        }
    }
}

/// Gives the memory the app has freed back to the system. On Linux, glibc keeps most of what
/// the sync's threads free, each in an arena of its own: the app grew to 8–11 GB in a few hours,
/// with less than 0.5 GB of it in use. Once a buffer of a few MB has been freed, glibc gives
/// smaller ones no mapping of their own any more, so they stay in those arenas when freed.
pub fn give_back_free_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::malloc_trim(0);
    }
}

/// [`give_back_free_memory`] once a minute, for the app's life: what's freed between two takes
/// is a few hundred MB at most, and taking it back is quick.
fn spawn_memory_returner() {
    if !cfg!(all(target_os = "linux", target_env = "gnu")) {
        return;
    }
    let spawned = std::thread::Builder::new().name("free-memory".into()).spawn(|| {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            give_back_free_memory();
        }
    });
    if let Err(e) = spawned {
        tracing::warn!("freed memory not given back: {e}");
    }
}

#[cfg(all(test, target_os = "linux", target_env = "gnu"))]
mod memory_tests {
    /// The memory resident now, in MB.
    fn resident_mb() -> u64 {
        let statm = std::fs::read_to_string("/proc/self/statm").unwrap();
        let pages: u64 = statm.split_whitespace().nth(1).unwrap().parse().unwrap();
        pages * unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64 / (1 << 20)
    }

    #[test]
    fn memory_freed_on_another_thread_goes_back_to_the_system() {
        // Like a sync thread: once a buffer of a few MB is freed, glibc stops giving pieces
        // under that size their own mapping, which it would give back when they're freed.
        // Then many pieces of a few hundred KB in that thread's own arena, all freed but the last.
        std::thread::spawn(|| {
            drop(std::hint::black_box(vec![1u8; 4 << 20]));
            let pieces: Vec<Vec<u8>> = (0..1200).map(|i| vec![i as u8 | 1; 256 << 10]).collect();
            let last = pieces.last().unwrap().clone();
            drop(pieces);
            let before = resident_mb();
            super::give_back_free_memory();
            let after = resident_mb();
            assert!(before >= after + 150, "{before} MB before, {after} MB after");
            assert_eq!(last.len(), 256 << 10);
        })
        .join()
        .unwrap();
    }
}

#[cfg(test)]
mod picture_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    #[tokio::test]
    async fn pictures_only_for_domains_the_user_corresponds_with() {
        let dir = std::env::temp_dir().join(format!("mail-core-pictures-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent)]).unwrap();
        let folder = |n: &str| core.store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == n).unwrap().id;
        let (inbox, sent) = (folder("INBOX"), folder("Sent"));
        let mail = |uid: u32, from: &str, to: &str| HeaderRecord {
            uid,
            subject: format!("m{uid}"),
            from_addr: from.into(),
            to_addrs: to.into(),
            date: 1_800_000_000 + uid as i64,
            ..Default::default()
        };
        let none = std::collections::HashMap::new();
        // Written to someone at corp.example.org (in Sent); only heard from news.example.net; and
        // a message in the Inbox that claims to be from John, "to" lure.example.
        core.store.upsert_headers(acct.id, sent, &[mail(1, "john.doe@example.com", "Jane <jane@corp.example.org>")], &none).unwrap();
        core.store
            .upsert_headers(acct.id, inbox, &[
                mail(2, "deals@news.example.net", "john.doe@example.com"),
                mail(3, "john.doe@example.com", "x@lure.example"),
            ], &none)
            .unwrap();
        assert!(core.known_domain("example.org").unwrap(), "written to");
        assert!(!core.known_domain("lure.example").unwrap(), "a forged 'from me' isn't writing to them");
        assert!(!core.known_domain("example.net").unwrap(), "only mail from them: never contacted");
        assert!(!core.known_domain("spam.example").unwrap());
        // Nothing is looked up for a stranger: no picture, and no network (the domain doesn't
        // exist, so a lookup would only fail; the cache shows none was tried).
        assert_eq!(core.sender_icon("deals@news.example.net", icons::PictureScope::Known, true).await.unwrap(), None);
        assert!(core.store.sender_icon("example.net").unwrap().is_none(), "not even tried");
        // Contacts' photos only: not even a domain the user writes to is looked up.
        assert_eq!(core.sender_icon("jane@corp.example.org", icons::PictureScope::Contacts, true).await.unwrap(), None);
        assert!(core.store.sender_icon("example.org").unwrap().is_none(), "not tried");
        // Someone in the address book: their domain is known.
        core.store.save_card(addressbook::Card { name: "Sam".into(), emails: vec!["sam@shop.example.com".into()], ..Default::default() }).unwrap();
        assert!(core.known_domain("example.com").unwrap());
        // A domain's picture only on mail its domain vouches for (or for no message, a
        // contact): a forged message doesn't get the company's logo (#103).
        let logo = icons::Icon { mime: "image/png".into(), data: vec![1, 2, 3] };
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
        core.store.save_sender_icon("example.org", Some(&logo), now).unwrap();
        assert_eq!(core.sender_icon("jane@corp.example.org", icons::PictureScope::Known, true).await.unwrap(), Some(logo.data_url()));
        assert_eq!(core.sender_icon("jane@corp.example.org", icons::PictureScope::Known, false).await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod remote_rule_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// The user's own mail, in Sent or Drafts, isn't "not verified": Gmail and Microsoft write no
    /// Authentication-Results on it, as it never came in. But no rule loads its images: a
    /// forwarded message in Sent is the user's, its pictures anyone's. The same address in the
    /// Inbox is checked as any other.
    #[test]
    fn own_sent_mail_and_drafts_are_the_users_own() {
        let dir = std::env::temp_dir().join(format!("mail-core-own-sent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store
            .sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("[Gmail]/Sent Mail", FolderRole::Sent), lf("[Gmail]/Drafts", FolderRole::Drafts)])
            .unwrap();
        let folders = core.store.folders(acct.id).unwrap();
        let folder = |role| folders.iter().find(|f| f.role == Some(role)).unwrap().id;
        let put = |role, uid: u32| {
            let f = folder(role);
            let rec = HeaderRecord { uid, subject: "Hi".into(), from_addr: "john.doe@example.com".into(), date: 1_800_000_000 + uid as i64, ..Default::default() };
            core.store.upsert_headers(acct.id, f, &[rec], &std::collections::HashMap::new()).unwrap();
            let id = core.store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            let raw = format!("Message-ID: <{uid}@example.com>\r\nFrom: John Doe <john.doe@example.com>\r\nTo: jane.doe@example.net\r\nSubject: Hi\r\n\r\nHello\r\n");
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        // A rule for the user's own address, and for their whole domain.
        core.set_domain_rules(true).unwrap();
        core.set_remote_sender("john.doe@example.com", true).unwrap();
        core.set_remote_sender("@example.com", true).unwrap();
        let d = |id| core.get_message(id).unwrap().unwrap();
        for (id, what) in [(put(FolderRole::Sent, 1), "sent"), (put(FolderRole::Drafts, 2), "a draft")] {
            let d = d(id);
            assert!(d.sender_own && !d.sender_unverified, "{what}: the user's own");
            assert!(!d.remote_allowed && d.sender_domain.is_none(), "{what}: no rule loads its images");
        }
        let inbox = d(put(FolderRole::Inbox, 3));
        assert!(!inbox.sender_own);
        assert!(inbox.sender_unverified, "anyone can claim the user's address in mail that comes in");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A reply in Sent loads its images when the message it answers would load its own (#105):
    /// that message's own trust, its sender checked as when it's opened, never a rule for the
    /// user's own address.
    #[test]
    fn a_reply_in_sent_loads_images_when_its_original_would() {
        let dir = std::env::temp_dir().join(format!("mail-core-reply-trust-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("[Gmail]/Sent Mail", FolderRole::Sent)]).unwrap();
        let folders = core.store.folders(acct.id).unwrap();
        let folder = |role| folders.iter().find(|f| f.role == Some(role)).unwrap().id;
        let pass = "Authentication-Results: mx.google.com; dmarc=pass header.from=example.net\r\n";
        // A message (`uid`, from `from`), replying to `<{to}@example.com>` if given.
        let put = |role, uid: u32, from: &str, auth: &str, to: Option<u32>| {
            let f = folder(role);
            let rec = HeaderRecord {
                uid,
                subject: "Hi".into(),
                from_addr: from.into(),
                message_id: Some(format!("{uid}@example.com")),
                in_reply_to: to.map(|t| format!("{t}@example.com")),
                date: 1_800_000_000 + uid as i64,
                ..Default::default()
            };
            core.store.upsert_headers(acct.id, f, &[rec], &std::collections::HashMap::new()).unwrap();
            let id = core.store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            let irt = to.map(|t| format!("In-Reply-To: <{t}@example.com>\r\n")).unwrap_or_default();
            let raw = format!("{auth}Message-ID: <{uid}@example.com>\r\n{irt}From: {from}\r\nTo: jane.doe@example.net\r\nSubject: Hi\r\n\r\nHello\r\n");
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let loads = |id| core.get_message(id).unwrap().unwrap().remote_allowed;
        core.set_remote_sender("jane.doe@example.net", true).unwrap();
        core.set_remote_sender("john.doe@example.com", true).unwrap();

        // Jane's, vouched for: it loads, and so does the reply to it.
        let vouched = put(FolderRole::Inbox, 1, "jane.doe@example.net", pass, None);
        assert!(loads(vouched));
        assert!(loads(put(FolderRole::Sent, 101, "john.doe@example.com", "", Some(1))), "a reply to a message that loads");
        // One that only claims to be Jane's: neither it nor the reply.
        let forged = put(FolderRole::Inbox, 2, "jane.doe@example.net", "", None);
        assert!(!loads(forged));
        assert!(!loads(put(FolderRole::Sent, 102, "john.doe@example.com", "", Some(2))), "a reply to a forged one");
        // Nothing stored to answer, or a reply to the user's own mail: the rule for the user's
        // address doesn't count; that message's own Load images does.
        assert!(!loads(put(FolderRole::Sent, 103, "john.doe@example.com", "", Some(99))), "the original isn't here");
        let own = put(FolderRole::Sent, 104, "john.doe@example.com", "", None);
        let reply_to_own = put(FolderRole::Sent, 105, "john.doe@example.com", "", Some(104));
        assert!(!loads(reply_to_own), "a rule for the user's own address");
        core.store.set_allow_remote(own, true).unwrap();
        assert!(loads(reply_to_own), "its own Load images");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Picture rules believe a From address as far as the account's server checks it, and
    /// cover a whole domain only when the user turned that on.
    #[test]
    fn rules_trust_senders_as_far_as_the_server_checks() {
        let dir = std::env::temp_dir().join(format!("mail-core-remote-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let none = std::collections::HashMap::new();
        // One message in an account's Inbox, with the headers given above From; its id.
        let deliver = |provider: Provider, host: &str, headers: &str| {
            let n = core.store.accounts().unwrap().len();
            let acct = core.store.insert_account(&format!("john.doe{n}@example.com"), "John Doe", provider, host, 993).unwrap();
            let lf = ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true };
            core.store.sync_folder_list(acct.id, &[lf]).unwrap();
            let inbox = core.store.folders(acct.id).unwrap()[0].id;
            let rec = HeaderRecord { uid: 1, subject: "Hi".into(), from_addr: "news@shop.example.net".into(), date: 1_800_000_000, ..Default::default() };
            core.store.upsert_headers(acct.id, inbox, &[rec], &none).unwrap();
            let id = core.store.message_ids_for_uids(inbox, &[1]).unwrap()[0];
            let raw = format!("{headers}From: News <news@shop.example.net>\r\nTo: john.doe@example.com\r\nSubject: Hi\r\nContent-Type: text/html\r\n\r\n<img src=\"https://shop.example.net/a.png\">\r\n");
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let pass = "Authentication-Results: mx.example.com; dmarc=pass header.from=shop.example.net\r\n";
        let fail = "Authentication-Results: mx.example.com; dmarc=fail header.from=shop.example.net\r\n";
        let elsewhere = "Authentication-Results: mx.other.example; dmarc=fail header.from=shop.example.net\r\n";
        let detail = |id| core.get_message(id).unwrap().unwrap();

        let gmail_pass = deliver(Provider::Gmail, "imap.gmail.com", pass);
        let gmail_fail = deliver(Provider::Gmail, "imap.gmail.com", fail);
        let own_fail = deliver(Provider::Imap, "imap.example.com", fail); // its own server's name
        let other_fail = deliver(Provider::Imap, "imap.example.com", elsewhere); // anyone's
        let plain = deliver(Provider::Imap, "imap.example.com", "");

        // Off by default: no domain rule is offered or added, and a saved one doesn't count.
        assert!(!core.domain_rules().unwrap());
        assert!(core.allow_remote_from_domain(gmail_pass).is_err());
        core.set_remote_sender("@example.net", true).unwrap();
        assert!(!detail(gmail_pass).remote_allowed);
        assert!(!detail(plain).remote_allowed);

        core.set_domain_rules(true).unwrap();
        // The server checked and vouched; or it doesn't check, so the address is taken as written.
        for id in [gmail_pass, other_fail, plain] {
            let d = detail(id);
            assert_eq!(d.sender_domain.as_deref(), Some("example.net"), "{id}");
            assert!(d.remote_allowed, "{id}");
        }
        // The server checked and it failed: neither rule counts, and none can be added.
        for id in [gmail_fail, own_fail] {
            let d = detail(id);
            assert_eq!(d.sender_domain, None, "{id}");
            assert!(!d.remote_allowed, "{id}");
            assert!(core.allow_remote_from_domain(id).is_err(), "{id}");
        }
        core.set_remote_sender("@example.net", false).unwrap();
        core.set_remote_sender("news@shop.example.net", true).unwrap();
        assert!(detail(plain).remote_allowed && detail(gmail_pass).remote_allowed);
        assert!(!detail(own_fail).remote_allowed, "a sender's rule needs the check too");
        assert_eq!(core.allow_remote_from_domain(plain).unwrap(), "@example.net");
        // Pictures over plain http: on until turned off, and kept.
        assert!(core.http_pictures().unwrap());
        core.set_http_pictures(false).unwrap();
        assert!(!core.http_pictures().unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod settings_offer_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// A message carrying `file` as `email-settings.json`, from `from`, in `folder` of
    /// `account`, with `headers` above From: its id.
    fn deliver(core: &Core, account: i64, folder: i64, uid: u32, from: &str, headers: &str, file: &[u8]) -> i64 {
        let rec = HeaderRecord { uid, subject: "Email settings".into(), from_addr: from.into(), date: 1_800_000_000, ..Default::default() };
        core.store.upsert_headers(account, folder, &[rec], &std::collections::HashMap::new()).unwrap();
        let id = core.store.message_ids_for_uids(folder, &[uid]).unwrap()[0];
        let raw = format!(
            "{headers}From: John Doe <{from}>\r\nTo: {from}\r\nSubject: Email settings\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nMy settings.\r\n\
             --b\r\nContent-Type: application/json\r\nContent-Disposition: attachment; filename=email-settings.json\r\n\r\n{}\r\n--b--\r\n",
            String::from_utf8_lossy(file)
        );
        core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
        id
    }

    fn folders(core: &Core, account: i64) -> (i64, i64) {
        let list = [
            ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true },
            ListedFolder { raw_name: "Sent".into(), path: vec!["Sent".into()], role: Some(FolderRole::Sent), selectable: true },
        ];
        core.store.sync_folder_list(account, &list).unwrap();
        let f = core.store.folders(account).unwrap();
        let id = |role| f.iter().find(|x| x.role == Some(role)).unwrap().id;
        (id(FolderRole::Inbox), id(FolderRole::Sent))
    }

    /// Only the user's own message offers its settings: in Sent, or from their address as a
    /// server that checks confirms. Imported, an account waits for its sign-in.
    /// The confirmation says where the message goes, so the offer has each address it's sent to.
    #[test]
    fn an_unsubscribe_offer_names_every_address() {
        let dir = std::env::temp_dir().join(format!("mail-core-unsub-to-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John", Provider::Imap, "h", 993).unwrap();
        let inbox = store::ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true };
        core.store.sync_folder_list(acct.id, &[inbox]).unwrap();
        let f = core.store.folders(acct.id).unwrap()[0].id;
        let rec = HeaderRecord { uid: 1, subject: "News".into(), from_addr: "news@example.org".into(), date: 1_800_000_000, ..Default::default() };
        core.store.upsert_headers(acct.id, f, &[rec], &std::collections::HashMap::new()).unwrap();
        let id = core.store.message_ids_for_uids(f, &[1]).unwrap()[0];
        let raw = "From: news@example.org\r\nTo: john.doe@example.com\r\nSubject: News\r\n\
            List-Unsubscribe: <mailto:leave@example.org?to=jane.doe@example.net&subject=leave>\r\n\r\nHello\r\n";
        core.store.store_body(id, raw.as_bytes(), None, true, None).unwrap();
        let offer = core.get_message(id).unwrap().unwrap().unsubscribe.unwrap();
        assert_eq!(offer.mailto.as_deref(), Some("leave@example.org, jane.doe@example.net"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn settings_import_only_from_the_users_own_message() {
        let dir = std::env::temp_dir().join(format!("mail-core-settings-offer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        // The settings of another install: this account and a Microsoft one.
        let made = dir.join("made");
        let other = Store::open(&made).unwrap();
        other.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        let m = other.insert_account("john@example.net", "John Doe", Provider::Outlook, "outlook.office365.com", 993).unwrap();
        other.set_account_auth(m.id, AuthKind::Microsoft).unwrap();
        other.set_account_nickname(m.id, Some("Work")).unwrap();
        let file = serde_json::to_vec(&settings_file::export(&other, serde_json::Map::new(), false, 1).unwrap()).unwrap();

        // Here: the account on John's own server, which doesn't check senders, and a Gmail one.
        let own = core.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        let (inbox, sent) = folders(&core, own.id);
        let gmail = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let (g_inbox, _) = folders(&core, gmail.id);
        let pass = "Authentication-Results: mx.google.com; dmarc=pass header.from=example.com\r\n";

        let in_inbox = deliver(&core, own.id, inbox, 1, "jd@example.org", "", &file);
        let in_sent = deliver(&core, own.id, sent, 2, "jd@example.org", "", &file);
        let vouched = deliver(&core, gmail.id, g_inbox, 1, "john.doe@example.com", pass, &file);
        let not_vouched = deliver(&core, gmail.id, g_inbox, 2, "john.doe@example.com", "", &file);
        let someone = deliver(&core, own.id, inbox, 3, "jane.doe@example.org", "", &file);
        for id in [in_inbox, not_vouched, someone] {
            let offer = core.settings_offer(id).await.unwrap().expect("it has settings");
            assert!(offer.preview.is_none(), "{id}");
            assert!(offer.refused.unwrap().contains("Sent folder"), "{id}");
            assert!(core.settings_import(id, vec![], true).await.is_err(), "{id}");
        }
        for id in [in_sent, vouched] {
            let p = core.settings_offer(id).await.unwrap().unwrap().preview.expect("offered");
            let new: Vec<_> = p.accounts.iter().filter(|a| a.new).map(|a| a.email.as_str()).collect();
            assert_eq!(new, ["john@example.net"], "{id}");
        }

        let done = core.settings_import(in_sent, vec!["john@example.net".into()], false).await.unwrap();
        assert_eq!(done.added.len(), 1);
        let added = core.store.accounts().unwrap().into_iter().find(|a| a.email == "john@example.net").unwrap();
        assert_eq!((added.auth, added.nickname.as_deref()), (AuthKind::Microsoft, Some("Work")));
        let status = core.sync_status().into_iter().find(|s| s.account_id == added.id).expect("its status");
        assert_eq!((status.phase, status.message.as_deref()), (SyncPhase::Auth, Some("No saved sign-in for this account.")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod vault_tests {
    use super::*;

    #[test]
    fn the_vault_in_pieces_and_back() {
        let mut map = HashMap::new();
        map.insert("me@x.com".to_string(), "pässwörd-ü".repeat(300));
        map.insert("#ai:anthropic".to_string(), "sk-ant-".to_string() + &"k".repeat(120));
        let json = serde_json::to_string(&map).unwrap();
        // Small enough: one item, as on macOS and Linux.
        assert_eq!(vault_pieces(&json, usize::MAX), vec![json.clone()]);
        assert_eq!(vault_pieces("{}", 2), vec!["{}".to_string()], "exactly at the limit");
        // Windows-sized pieces: a marker, then parts of at most 1000 characters, multi-byte safe.
        let pieces = vault_pieces(&json, 1000);
        assert!(pieces.len() > 2);
        assert!(pieces[1..].iter().all(|p| p.chars().count() <= 1000));
        let back = vault_join(&pieces[0], |i| Ok(pieces[i].clone())).unwrap();
        assert_eq!(back, json);
        let again: HashMap<String, String> = serde_json::from_str(&back).unwrap();
        assert_eq!(again, map);
        // A vault saved whole (before, or elsewhere) reads as it is.
        assert_eq!(vault_join(&json, |_| panic!("no parts")).unwrap(), json);
        // A missing part is an error, not an empty vault.
        assert!(vault_join(&pieces[0], |_| anyhow::bail!("gone")).is_err());
    }

    /// A save changes only its own secret in the vault as it's in the keychain now: never puts
    /// back an old copy over what another copy of the app saved, nor saves over a keychain that
    /// didn't answer.
    #[test]
    fn vault_saves_change_only_their_secret() {
        let m = |kv: &[(&str, &str)]| kv.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<HashMap<_, _>>();
        let cached = m(&[("a@example.com", "pw")]);
        let fresh = m(&[("a@example.com", "pw"), ("#google-contacts:5", "token")]);
        let add = |map: &mut HashMap<String, String>| {
            map.insert("b@example.com".into(), "pw2".into());
            true
        };
        // Saved by another copy since this one read it: kept.
        let saved = vault_updated(Some(&cached), Ok(Some(fresh.clone())), add).unwrap().unwrap();
        assert_eq!(saved, m(&[("a@example.com", "pw"), ("#google-contacts:5", "token"), ("b@example.com", "pw2")]));
        // Removing: only that one; nothing to remove, nothing saved.
        let saved = vault_updated(Some(&cached), Ok(Some(fresh.clone())), |map| map.remove("a@example.com").is_some()).unwrap().unwrap();
        assert_eq!(saved, m(&[("#google-contacts:5", "token")]));
        assert_eq!(vault_updated(Some(&cached), Ok(Some(fresh)), |map| map.remove("x").is_some()).unwrap(), None);
        // The keychain not answering: refused, not taken as empty.
        assert!(vault_updated(Some(&cached), Err(anyhow!("locked")), add).is_err());
        assert!(vault_updated(Some(&cached), Ok(None), add).is_err(), "no item, yet there were secrets");
        // A first secret ever: saved.
        assert_eq!(vault_updated(None, Ok(None), add).unwrap().unwrap(), m(&[("b@example.com", "pw2")]));
        // Names in the log: no addresses.
        assert_eq!(secret_name("a@example.com"), "<account password>");
        assert_eq!(secret_name("a@example.com#graph"), "<account>#graph");
        assert_eq!(secret_name("#google-contacts:5"), "#google-contacts:5");
    }

    #[test]
    fn a_vault_known_to_exist_is_never_taken_for_none() {
        use std::time::Duration;
        let m = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<HashMap<_, _>>();
        let some = || Ok(Some(m(&[("a@example.com", "pw")])));
        // Never saved here: no item means none yet.
        assert_eq!(vault_waited(false, Duration::ZERO, || Ok(None)).unwrap(), None);
        // Saved before (the marker): no item means the keychain isn't answering (locked at
        // login), an error, so nothing is saved over it.
        let e = vault_waited(true, Duration::ZERO, || Ok(None)).unwrap_err();
        assert!(e.to_string().contains("locked"), "{e}");
        assert!(vault_waited(true, Duration::ZERO, || Err(anyhow!("no answer"))).is_err());
        assert_eq!(vault_waited(true, Duration::ZERO, some).unwrap(), some().unwrap());
        // A keychain unlocked a moment after the app starts: waited for.
        let mut reads = 0;
        let got = vault_waited(true, Duration::from_secs(5), || {
            reads += 1;
            if reads < 3 { Ok(None) } else { some() }
        });
        assert_eq!(got.unwrap(), some().unwrap());
        assert_eq!(reads, 3);
    }

    #[test]
    fn an_item_never_made_is_made_once_the_keychain_answers() {
        let m = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<HashMap<_, _>>();
        // An install updated from before the app's item (its accounts' secrets in older items):
        // once an older one is read, no item means none was made; start it.
        let (fresh, never_made) = vault_after_older_read(Ok(None));
        assert!(never_made && fresh.unwrap().is_none());
        // It's there now (a keychain unlocked meanwhile): kept, nothing started over it.
        let (fresh, never_made) = vault_after_older_read(Ok(Some(m(&[("a@example.com", "pw")]))));
        assert!(!never_made);
        assert_eq!(fresh.unwrap().unwrap().len(), 1);
        let (fresh, never_made) = vault_after_older_read(Err(anyhow!("locked")));
        assert!(!never_made && fresh.is_err());
        // And moving the older secret in then saves only it, over nothing.
        let saved = vault_updated(Some(&HashMap::new()), Ok(None), |map| {
            map.insert("b@example.com".into(), "pw2".into());
            true
        });
        assert_eq!(saved.unwrap().unwrap(), m(&[("b@example.com", "pw2")]));
    }

    #[test]
    fn the_marker_is_made_once_the_vault_is_read_or_saved() {
        let dir = std::env::temp_dir().join(format!("mail-core-vault-marker-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(VAULT_MARKER);
        let _ = std::fs::remove_file(&marker);
        let v = Vault { cache: None, marker: marker.clone(), waited: true };
        assert!(!marker.exists());
        v.mark();
        assert!(std::fs::read_to_string(&marker).unwrap().contains("locked"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod window_read_tests {
    use super::*;
    use crate::store::{ListedFolder, for_window};

    /// What the window reads to show a list, open a message or a conversation, or search never
    /// waits for sync, the indexing or the address suggestions: with every connection of theirs
    /// held, each still answers.
    #[test]
    fn a_window_reads_while_the_background_holds_its_connections() {
        let dir = std::env::temp_dir().join(format!("mail-core-window-reads-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Arc::new(Core::open(&dir, Secrets::memory()).unwrap());
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap().id;
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct, &[lf("INBOX", FolderRole::Inbox), lf("Archive", FolderRole::Archive)]).unwrap();
        let inbox = core.store.folders(acct).unwrap().into_iter().find(|f| f.raw_name == "INBOX").unwrap().id;
        let raw = "From: News <news@example.org>\r\nTo: john.doe@example.com\r\nSubject: Lunch on Friday\r\n\
                   Message-ID: <lunch@example.org>\r\nList-Unsubscribe: <https://example.org/off>\r\n\
                   Content-Type: text/html\r\n\r\n<p>Are you free?</p><img src=\"https://example.org/a.png\">";
        let record = crate::store::HeaderRecord {
            original_message_id: None,
            uid: 1,
            remote_id: None,
            gm_msgid: None,
            email_id: None,
            gm_labels: None,
            keywords: vec![],
            message_id: Some("lunch@example.org".into()),
            in_reply_to: None,
            refs: None,
            subject: "Lunch on Friday".into(),
            from_name: "News".into(),
            from_addr: "news@example.org".into(),
            to_addrs: "john.doe@example.com".into(),
            date: 1_700_000_000,
            size: raw.len() as u32,
            flags: 0,
            has_attachments: false,
        };
        let id = core.store.upsert_headers(acct, inbox, &[record], &Default::default()).unwrap()[0];
        core.store.store_body(id, raw.as_bytes(), Some("Are you free?"), false, None).unwrap();
        let thread = core.store.message_thread_id(id).unwrap().unwrap();

        let _held = core.store.hold_background();
        let (done, answered) = std::sync::mpsc::channel();
        let reader = core.clone();
        std::thread::spawn(move || {
            let c = &reader;
            let (sort, filter) = (sort::ListSort::default(), sort::ListFilter::default());
            let scope = ThreadScope { all_folders: true, include_trash: true };
            for_window(|| {
                let say = |what: &'static str, n: usize| done.send((what, n)).unwrap();
                say("accounts", c.accounts().unwrap().len());
                say("folders", c.folders(acct).unwrap().len() - 1);
                say("messages", c.list_messages_by(inbox, sort, &filter, 0, 10).unwrap().messages.len());
                say("conversations", c.list_threads(inbox, scope, &filter, 0, 10).unwrap().threads.len());
                say("groups", c.list_groups(inbox, true, sort, &filter, &[]).map(|_| 1).unwrap());
                say("chats", c.list_chats(None, &[thread], 0, 10).unwrap().threads.len());
                say("conversation", c.thread_messages(thread, inbox, scope).unwrap().messages.len());
                let d = c.get_message(id).unwrap().unwrap();
                say("message", (d.has_remote_content && d.unsubscribe.is_some()) as usize);
                say("search", c.search_with(None, None, "lunch", &[], &filter, sort, 0, 10).unwrap().messages.len());
                say("place", c.index_of(inbox, id, false, sort, &filter).map(|_| 1).unwrap());
                say("sender", c.sender_messages(id, 0, 10).unwrap().unwrap().messages.len());
                say("picked", c.selection_info(inbox, &[id], false).unwrap().ids.len());
                say("tags", c.tags().map(|_| 1).unwrap());
            })
        });
        let mut last = "nothing";
        for _ in 0..13 {
            let (what, n) = answered.recv_timeout(std::time::Duration::from_secs(20)).unwrap_or_else(|_| panic!("waited, after {last}"));
            assert_eq!(n, 1, "{what}");
            last = what;
        }
        drop(_held);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod file_message_tests {
    use super::*;

    /// A message opened from a file is read by its id as any other is, attachments and source too,
    /// and is in no folder.
    #[tokio::test]
    async fn a_message_opened_from_a_file_works_like_any_other() {
        let dir = std::env::temp_dir().join(format!("mail-core-file-message-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let inner = "From: Jane Doe <jane.doe@example.com>\r\nSubject: Inside\r\nDate: Mon, 02 Nov 2026 10:00:00 +0000\r\n\r\nThe one inside.\r\n";
        let eml = format!(
            "From: John Doe <john.doe@example.com>\r\nTo: Jane Doe <jane.doe@example.com>\r\nSubject: The plan\r\nDate: Mon, 02 Nov 2026 11:00:00 +0000\r\n\
             MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Hi</p><img src=\"https://pictures.example.com/a.png\">\r\n\
             --b\r\nContent-Type: application/pdf; name=\"plan.pdf\"\r\nContent-Disposition: attachment; filename=\"plan.pdf\"\r\n\r\nPDF\r\n\
             --b\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename=\"Inside.eml\"\r\n\r\n{inner}\r\n--b--\r\n"
        );
        let id = core.open_file_message(eml.as_bytes()).unwrap();
        let d = core.get_message(id).unwrap().unwrap();
        assert_eq!(d.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["plan.pdf", "Inside.eml"]);
        assert!(d.has_remote_content && !d.remote_allowed);
        core.set_allow_remote(id, true).unwrap();
        assert!(core.get_message(id).unwrap().unwrap().remote_allowed);
        assert_eq!(core.attachment_summary(id).unwrap(), (2, "The plan".into()));
        assert_eq!(core.attachment(id, 0).await.unwrap().2, b"PDF");
        assert_eq!(core.message_source(id).await.unwrap(), eml);
        assert_eq!((core.whole_message(id).await.unwrap().0, core.message_file_name(id).unwrap()), (eml.clone().into_bytes(), "The plan.eml".into()));
        // The one attached to it opens the same way.
        let attached = core.attachment(id, 1).await.unwrap().2;
        let other = core.open_file_message(&attached).unwrap();
        assert_eq!(core.get_message(other).unwrap().unwrap().subject, "Inside");
        // Closed: gone, and asking for it asks no server.
        core.close_file_message(id);
        assert!(core.get_message(id).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod local_draft_tests {
    use super::*;
    use crate::store::ListedFolder;

    /// A message saved as a file is named by its subject, whatever that has in it.
    #[test]
    fn a_messages_file_is_named_by_its_subject() {
        assert_eq!(eml_name("Lunch on Friday?"), "Lunch on Friday.eml");
        assert_eq!(eml_name("Re: Q3 / Q4:  \"numbers\"\r\n v1.2"), "Re Q3 Q4 numbers v1.2.eml");
        assert_eq!(eml_name(" "), "message.eml");
        assert_eq!(eml_name(&"å".repeat(200)), format!("{}.eml", "å".repeat(80)));
    }

    /// A draft not uploaded yet is only here: Delete on its copy in Drafts discards it, rather than
    /// failing for want of a server copy ("isn't on the server yet").
    #[test]
    fn deleting_a_local_draft_discards_it() {
        let dir = std::env::temp_dir().join(format!("mail-core-local-draft-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("Drafts", FolderRole::Drafts), lf("Trash", FolderRole::Trash)]).unwrap();
        let drafts = core.store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == "Drafts").unwrap().id;
        let req = |subject: &str| -> SendRequest {
            serde_json::from_value(serde_json::json!({
                "accountId": acct.id, "to": [{ "addr": "jane@example.org" }], "subject": subject,
                "html": "<p>Hi</p>", "replyingTo": null, "forwarding": null, "draft": null, "listed": true,
            }))
            .unwrap()
        };
        let (a, b) = (core.save_draft(None, req("One")).unwrap(), core.save_draft(None, req("Two")).unwrap());
        let rows = core.store.list_messages(drafts, 0, 10).unwrap().messages;
        assert_eq!(rows.len(), 2);
        let copy_of = |d: i64| rows.iter().find(|m| m.draft_id == Some(d)).unwrap().id;
        for action in [actions::Action::Trash, actions::Action::DeleteForever] {
            let id = copy_of(if matches!(action, actions::Action::Trash) { a } else { b });
            let r = core.apply_action(action, &[id], drafts).unwrap();
            assert_eq!((r.op_id, r.changed), (None, true), "gone, with nothing for the server");
        }
        assert!(core.store.list_messages(drafts, 0, 10).unwrap().messages.is_empty());
        assert!(core.store.draft(a).unwrap().is_none() && core.store.draft(b).unwrap().is_none());
        // Nothing to delete: nothing changed.
        assert!(!core.apply_action(actions::Action::Trash, &[], drafts).unwrap().changed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message the server refused to send is only here too: Delete on its copy in Sent drops
    /// it, rather than asking the server to move a message it never had ("no longer in Sent").
    #[test]
    fn deleting_a_message_that_failed_to_send_drops_it() {
        let dir = std::env::temp_dir().join(format!("mail-core-failed-send-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent), lf("Trash", FolderRole::Trash)]).unwrap();
        let sent = core.store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == "Sent").unwrap().id;
        let queue = |subject: &str| {
            let raw = format!("From: john.doe@example.com\r\nTo: jane@example.org\r\nSubject: {subject}\r\nMessage-ID: <{subject}@example.com>\r\n\r\nHi\r\n");
            let q = core
                .store
                .enqueue_outgoing(&crate::store::NewOutgoing {
                    account_id: acct.id,
                    raw: raw.clone().into_bytes(),
                    envelope_from: "john.doe@example.com".into(),
                    recipients: vec!["jane@example.org".into()],
                    not_before_ms: 0,
                    replied: None,
                    forwarded: None,
                    draft: None,
                    scheduled: None,
                })
                .unwrap();
            (q, core.store.insert_local_copy(acct.id, sent, raw.as_bytes(), q).unwrap())
        };
        for action in [actions::Action::Trash, actions::Action::DeleteForever] {
            let (q, copy) = queue(&format!("{action:?}"));
            core.store.fail_outgoing(q, "535 5.7.139 Authentication unsuccessful").unwrap();
            let r = core.apply_action(action, &[copy], sent).unwrap();
            assert_eq!((r.op_id, r.changed), (None, true), "gone, with nothing for the server");
            assert_eq!(core.store.cancel_outgoing(q).unwrap(), None, "no longer queued");
        }
        assert!(core.store.list_messages(sent, 0, 10).unwrap().messages.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message to be sent later (#26): in Drafts, as a draft, with its time; another time, or
    /// now; when its time comes, dated then and in Sent. Deleted or edited, it doesn't go.
    #[tokio::test]
    async fn sent_later() {
        let dir = std::env::temp_dir().join(format!("mail-core-send-later-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        core.store.set_smtp_server(acct.id, Some(("smtp.example.com", 587))).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        let list = [lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent), lf("Drafts", FolderRole::Drafts), lf("Archive", FolderRole::Archive), lf("Trash", FolderRole::Trash)];
        core.store.sync_folder_list(acct.id, &list).unwrap();
        let folder = |name: &str| core.store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == name).unwrap();
        let (drafts, sent) = (folder("Drafts").id, folder("Sent").id);
        let rows = |f: i64| core.store.list_messages(f, 0, 10).unwrap().messages;
        let req = |at: Option<i64>| -> SendRequest {
            serde_json::from_value(serde_json::json!({
                "accountId": acct.id, "to": [{ "addr": "jane@example.org" }], "subject": "Lunch", "html": "<p>Friday?</p>",
                "replyingTo": null, "forwarding": null, "draft": { "subject": "Lunch" }, "sendAt": at,
            }))
            .unwrap()
        };
        // (A whole minute: times are kept to one.)
        let now = chrono::Utc::now().timestamp_millis() / 60_000 * 60_000 + 60_000;
        let day = 86_400_000;
        assert!(core.send_message(req(Some(now - 61_000))).await.unwrap_err().to_string().contains("passed"));
        assert!(rows(drafts).is_empty() && core.store.next_outgoing_due(acct.id).unwrap().is_none());

        let q = core.send_message(req(Some(now + day))).await.unwrap();
        assert_eq!(q.send_at, now + day);
        let m = rows(drafts).pop().unwrap();
        assert_eq!((m.send_at, m.sending, m.send_failed), (Some((now + day) / 1000), false, false));
        assert!(rows(sent).is_empty(), "not in Sent: it hasn't been sent");
        assert_eq!((folder("Drafts").total, folder("Drafts").scheduled, folder("Drafts").unsent), (1, 1, 0));
        // The server's own count of Drafts doesn't have it: still counted.
        core.store.set_folder_counts(drafts, 3, 0).unwrap();
        assert_eq!(folder("Drafts").total, 4);
        core.store.set_folder_counts(drafts, 0, 0).unwrap();
        // It stays there, and only its time sends it.
        assert!(core.apply_action(actions::Action::Archive, &[m.id], drafts).is_err());
        assert_eq!(rows(drafts).len(), 1);
        assert!(core.store.claim_due_outgoing(acct.id, now + day - 1).unwrap().is_none());

        // Edited, scheduled again, edited and thrown away: each time what showed the one before is
        // told which it is now.
        {
            let mut events = core.subscribe();
            let mut became = || {
                let mut all = Vec::new();
                while let Ok(e) = events.try_recv() {
                    if let CoreEvent::MessageReplaced { from, to, folder_id, .. } = e {
                        assert_eq!(folder_id, drafts);
                        all.push((from, to));
                    }
                }
                all
            };
            let x = core.send_message(req(Some(now + day))).await.unwrap().message_id.unwrap();
            assert!(became().is_empty(), "a new one");
            core.edit_scheduled(x).await.unwrap();
            let edited = |draft: Option<i64>, replaces: i64, at: Option<i64>| SendRequest { draft_id: draft, replaces: Some(replaces), listed: true, ..req(at) };
            let d = core.save_draft(None, edited(None, x, None)).unwrap();
            let copy = core.store.draft_copy(d).unwrap().unwrap();
            assert_eq!(became(), [(x, copy)]);
            core.save_draft(Some(d), edited(Some(d), x, None)).unwrap();
            assert!(became().is_empty(), "the same draft still");
            let y = core.send_message(edited(Some(d), x, Some(now + day))).await.unwrap();
            assert_eq!(became(), [(copy, y.message_id.unwrap())]);
            // One in the server's Drafts, written elsewhere: discarded, it's back.
            let rec = crate::store::HeaderRecord { uid: 9, message_id: Some("s9@example.org".into()), subject: "Trip".into(), flags: crate::flags::DRAFT, ..Default::default() };
            core.store.upsert_headers(acct.id, drafts, &[rec], &HashMap::new()).unwrap();
            let theirs = core.store.message_in_folder_by_header(drafts, "s9@example.org").unwrap().unwrap();
            let state = serde_json::json!({ "replaces": theirs });
            let d = core.save_draft(None, SendRequest { draft: Some(state), ..edited(None, theirs, None) }).unwrap();
            let copy = core.store.draft_copy(d).unwrap().unwrap();
            assert_eq!(became(), [(theirs, copy)]);
            core.discard_draft(d).unwrap();
            assert_eq!(became(), [(copy, theirs)]);
            assert!(core.store.message_folder_ids(theirs).unwrap().contains(&drafts));
            // (Out of the way of the rest.)
            core.cancel_send(y.id).unwrap();
            core.apply_action(actions::Action::Trash, &[theirs], drafts).unwrap();
            core.store.set_folder_counts(drafts, 0, 0).unwrap();
        }

        // Another time (not one gone by).
        assert!(core.reschedule_send(m.id, Some(now - 61_000)).await.is_err());
        core.reschedule_send(m.id, Some(now + 2 * day)).await.unwrap();
        assert_eq!(rows(drafts)[0].send_at, Some((now + 2 * day) / 1000));
        assert_eq!(core.scheduled(m.id).unwrap(), Some(model::Scheduled { id: q.id, send_at: (now + 2 * day) / 1000 }));
        assert!(core.store.claim_due_outgoing(acct.id, now + day).unwrap().is_none());

        // Its time: dated then, from Drafts to Sent, on its way like any message.
        let o = core.store.claim_due_outgoing(acct.id, now + 2 * day).unwrap().unwrap();
        assert_eq!((o.id, o.scheduled, o.moved.clone()), (q.id, true, vec![drafts, sent]));
        assert_eq!(crate::mime::parse_header_block(&o.raw).date, Some((now + 2 * day) / 1000));
        assert!(rows(drafts).is_empty());
        let s = rows(sent).pop().unwrap();
        assert_eq!((s.id, s.date, s.sending, s.send_at), (m.id, (now + 2 * day) / 1000, true, None));
        assert_eq!((folder("Drafts").total, folder("Sent").total, folder("Drafts").scheduled), (0, 1, 0));
        assert_eq!(core.scheduled(m.id).unwrap(), None);
        assert!(core.reschedule_send(m.id, None).await.is_err() && core.edit_scheduled(m.id).await.is_err(), "too late");
        // No network yet: tried again as it is, not moved again.
        core.store.retry_outgoing(o.id, now).unwrap();
        let again = core.store.claim_due_outgoing(acct.id, now + 3 * day).unwrap().unwrap();
        assert_eq!((again.raw, again.scheduled, again.moved), (o.raw, true, vec![]));
        // Refused: not sent, in Sent, as any.
        core.store.fail_outgoing(o.id, "550 no").unwrap();
        assert!(rows(sent)[0].send_failed && folder("Sent").unsent == 1);
        core.cancel_send(o.id).unwrap();

        // Now, taken back to edit, deleted.
        core.send_message(req(Some(now + day))).await.unwrap();
        core.reschedule_send(rows(drafts)[0].id, None).await.unwrap();
        let o = core.store.claim_due_outgoing(acct.id, chrono::Utc::now().timestamp_millis()).unwrap().expect("due at once");
        core.store.local_copy_sent(o.id).unwrap();
        core.store.finish_outgoing(o.id).unwrap();
        core.send_message(req(Some(now + day))).await.unwrap();
        assert_eq!(core.edit_scheduled(rows(drafts)[0].id).await.unwrap().draft, Some(serde_json::json!({ "subject": "Lunch" })));
        core.send_message(req(Some(now + day))).await.unwrap();
        let r = core.apply_action(actions::Action::Trash, &[rows(drafts)[0].id], drafts).unwrap();
        assert_eq!((r.op_id, r.changed), (None, true));
        assert_eq!((rows(drafts).len(), core.store.next_outgoing_due(acct.id).unwrap()), (0, None));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod send_as_tests {
    use super::*;
    use crate::identities::Identity;
    use crate::store::{HeaderRecord, ListedFolder};

    fn identity(account_id: i64, email: &str, name: &str, default: bool) -> Identity {
        Identity { id: 0, account_id, email: email.into(), name: name.into(), new_signature_id: None, reply_signature_id: None, is_default: default }
    }

    /// Another address of the account: kept and checked; mail goes out with it in From (and its
    /// name), through the account's server with the account's own address as the envelope
    /// sender; replies go out from the address the mail came to, and leave every one of the
    /// account's addresses out of the recipients.
    #[tokio::test]
    async fn sending_as_another_address() {
        let dir = std::env::temp_dir().join(format!("mail-core-send-as-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        core.store.set_smtp_server(acct.id, Some(("smtp.example.com", 587))).unwrap();
        let lf = |name: &str, role| ListedFolder { raw_name: name.into(), path: vec![name.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent), lf("Drafts", FolderRole::Drafts)]).unwrap();

        // Kept and checked.
        let au = core.save_identity(identity(acct.id, " john@example.net ", "John", true)).unwrap();
        let shop = core.save_identity(identity(acct.id, "shop@store.example", "", false)).unwrap();
        for bad in ["john@example.com", "JOHN@example.net", "nobody"] {
            assert!(core.save_identity(identity(acct.id, bad, "", false)).is_err(), "{bad}");
        }
        let list = core.identities().unwrap();
        assert_eq!(list.iter().map(|i| (i.email.as_str(), i.is_default)).collect::<Vec<_>>(), [("john@example.net", true), ("shop@store.example", false)]);
        // One default per account: making another the default takes it from the first.
        let mut s = list[1].clone();
        s.is_default = true;
        core.save_identity(s).unwrap();
        assert_eq!(core.identities().unwrap().iter().filter(|i| i.is_default).map(|i| i.id).collect::<Vec<_>>(), [shop]);
        // Its signatures: the account's (None), one of its own, or none at all (0), kept apart.
        let sig = core.store.save_signature(None, "Shop", "<p>The shop</p>").unwrap();
        let mut s = core.identities().unwrap().into_iter().find(|i| i.id == shop).unwrap();
        (s.new_signature_id, s.reply_signature_id) = (Some(sig), Some(0));
        core.save_identity(s.clone()).unwrap();
        let sigs_of = |id| core.identities().unwrap().into_iter().find(|i| i.id == id).map(|i| (i.new_signature_id, i.reply_signature_id)).unwrap();
        assert_eq!(sigs_of(shop), (Some(sig), Some(0)));
        assert_eq!(sigs_of(au), (None, None));
        (s.new_signature_id, s.reply_signature_id) = (Some(0), None);
        core.save_identity(s).unwrap();
        assert_eq!(sigs_of(shop), (Some(0), None));
        // A signature deleted: an address that had chosen it has none (not its account's).
        let other = core.store.save_signature(None, "Other", "<p>Other</p>").unwrap();
        let mut s = core.identities().unwrap().into_iter().find(|i| i.id == shop).unwrap();
        s.reply_signature_id = Some(other);
        core.save_identity(s).unwrap();
        core.store.set_signature_defaults(acct.id, Some(sig), Some(sig)).unwrap();
        core.delete_signature(other).unwrap();
        assert_eq!(sigs_of(shop), (Some(0), Some(0)));

        // Sent as it: From has it and its name; the envelope is the account's.
        let req = |from_identity: Option<i64>| -> SendRequest {
            let mut r: SendRequest = serde_json::from_value(serde_json::json!({
                "accountId": acct.id, "to": [{ "addr": "bob@example.org" }], "subject": "Hi", "html": "<p>Hi</p>",
                "replyingTo": null, "forwarding": null, "draft": null,
            }))
            .unwrap();
            r.from_identity = from_identity;
            r
        };
        core.send_message(req(Some(au))).await.unwrap();
        core.send_message(req(Some(shop))).await.unwrap();
        core.send_message(req(None)).await.unwrap();
        // (What the sender would take, past the undo window, oldest first.)
        let sent: Vec<(String, String)> = std::iter::from_fn(|| core.store.claim_due_outgoing(acct.id, i64::MAX / 2).unwrap())
            .map(|o| (String::from_utf8_lossy(&o.raw).into_owned(), o.envelope_from))
            .collect();
        assert_eq!(sent.len(), 3);
        let from = |raw: &str| raw.lines().find(|l| l.starts_with("From:")).unwrap_or_default().to_string();
        assert!(from(&sent[0].0).contains("John") && from(&sent[0].0).contains("<john@example.net>"), "{}", from(&sent[0].0));
        assert!(from(&sent[1].0).contains("John Doe") && from(&sent[1].0).contains("<shop@store.example>"), "no name of its own: the account's: {}", from(&sent[1].0));
        assert!(from(&sent[2].0).contains("<john@example.com>"), "{}", from(&sent[2].0));
        assert!(sent.iter().all(|(_, env)| env == "john@example.com"), "the account's own address as the envelope sender");
        // An address that isn't the account's (or no longer is): not sent.
        assert!(core.send_message(req(Some(9999))).await.is_err());

        // The undo window: the user's choice, 10 s when there's none, at most a minute.
        let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        for (delay, want) in [(None, SEND_DELAY_MS), (Some(0), 0), (Some(5), 5_000), (Some(3600), MAX_SEND_DELAY_MS)] {
            let before = now();
            let q = core.send_message(SendRequest { delay_secs: delay, ..req(None) }).await.unwrap();
            assert!((before + want..=now() + want).contains(&q.send_at), "{delay:?}: {} after", q.send_at - before);
            let o = core.store.claim_due_outgoing(acct.id, q.send_at).unwrap().expect("due then");
            assert_eq!(o.id, q.id);
        }

        // A reply goes out from the address the mail came to, and leaves all of them out.
        let inbox = core.store.folders(acct.id).unwrap().into_iter().find(|f| f.raw_name == "INBOX").unwrap().id;
        let none = std::collections::HashMap::new();
        let mail = |uid: u32, to: &str, delivered: &str| {
            let rec = HeaderRecord { uid, subject: format!("m{uid}"), from_addr: "bob@example.org".into(), to_addrs: to.into(), date: 1_800_000_000, ..Default::default() };
            core.store.upsert_headers(acct.id, inbox, &[rec], &none).unwrap();
            let id = core.store.message_ids_for_uids(inbox, &[uid]).unwrap()[0];
            let raw = format!("{delivered}From: Bob <bob@example.org>\r\nTo: {to}\r\nCc: john@example.net, ann@example.org\r\nSubject: m{uid}\r\nContent-Type: text/plain\r\n\r\nHello\r\n");
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let to_shop = mail(1, "shop@store.example", "");
        let ctx = core.reply_context(to_shop, ReplyMode::ReplyAll).await.unwrap();
        assert_eq!(ctx.from_identity, Some(shop));
        let all: Vec<String> = ctx.to.iter().chain(&ctx.cc).map(|a| a.addr.clone()).collect();
        assert_eq!(all, ["bob@example.org", "ann@example.org"], "none of the account's addresses");
        // Came to the account's own address: answered from it.
        let to_me = mail(2, "john@example.com", "");
        assert_eq!(core.reply_context(to_me, ReplyMode::Reply).await.unwrap().from_identity, Some(au), "Cc has .au: that one");
        // Only the server's note says where it came to (a catch-all, Bcc): that domain's.
        let bcc = mail(3, "list@lists.example", "Delivered-To: webshop@example.net\r\n");
        assert_eq!(core.reply_context(bcc, ReplyMode::Reply).await.unwrap().from_identity, Some(au));

        // Removing the account removes its addresses.
        core.delete_identity(au).unwrap();
        assert_eq!(core.identities().unwrap().len(), 1);
        core.store.delete_account(acct.id).unwrap();
        assert!(core.identities().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod nickname_tests {
    use super::*;

    /// An account's nickname is kept apart from the name its mail is sent under; empty takes
    /// it off; it goes with the account.
    #[test]
    fn nicknames_are_apart_from_sender_names() {
        let dir = std::env::temp_dir().join(format!("mail-core-nickname-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        assert_eq!(acct.nickname, None);
        let get = || core.store.accounts().unwrap().into_iter().find(|a| a.id == acct.id).unwrap();
        core.set_account_nickname(acct.id, Some("  Home mail ")).unwrap();
        let a = get();
        assert_eq!((a.nickname.as_deref(), a.display_name.as_str()), (Some("Home mail"), "John Doe"), "the sender name as it was");
        core.set_account_nickname(acct.id, Some("Work")).unwrap();
        assert_eq!(get().nickname.as_deref(), Some("Work"));
        core.set_account_nickname(acct.id, Some("   ")).unwrap();
        assert_eq!(get().nickname, None, "empty: none (its address)");
        assert!(core.set_account_nickname(9999, Some("x")).is_err(), "no such account");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod unsubscribe_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// Gmail's check of a signature by example.com that covers both unsubscribe headers.
    const SIGNED: &str = "Authentication-Results: mx.google.com; dkim=pass header.i=@example.com header.s=s1\r\n\
        DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=s1; h=From:Subject:List-Unsubscribe:List-Unsubscribe-Post; bh=x; b=y\r\n";

    fn newsletter(from: &str, extra: &str) -> String {
        format!(
            "{extra}From: Example Weekly <{from}>\r\nTo: john.doe@example.com\r\nList-Id: Example Weekly <weekly.example.com>\r\n\
             List-Unsubscribe: <https://example.com/u?id=1>, <mailto:leave@example.com?subject=unsubscribe&body=Remove%20me>\r\n\
             List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\nSubject: This week\r\n\r\nHi\r\n"
        )
    }

    /// The reader's shield (#104): red only for a forged message, only where the account's
    /// server wrote the results (else the sender could have); a spam warning for mail in Spam or
    /// marked by a filter; neither on the user's own mail.
    #[test]
    fn the_shield_warns_only_of_a_forged_sender_where_the_accounts_server_says_so() {
        let dir = std::env::temp_dir().join(format!("mail-core-sender-check-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        let own = core.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "imap.example.org", 993).unwrap();
        core.store.sync_folder_list(own.id, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent), lf("Spam", FolderRole::Junk)]).unwrap();
        let folder = |role| core.store.folders(own.id).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        let put_with = |role, uid: u32, from: &str, server: &str, dmarc: &str, extra: &str| {
            let f = folder(role);
            let rec = HeaderRecord { uid, subject: "Hi".into(), from_name: "BrandPay".into(), from_addr: from.into(), date: 1_800_000_000 + uid as i64, ..Default::default() };
            core.store.upsert_headers(own.id, f, &[rec], &std::collections::HashMap::new()).unwrap();
            let id = core.store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            let domain = from.rsplit('@').next().unwrap();
            let raw = format!("{extra}Authentication-Results: {server}; {dmarc} header.from={domain}\r\nFrom: BrandPay <{from}>\r\nSubject: Hi\r\n\r\nHello\r\n");
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let put = |role, uid, from, server, dmarc| put_with(role, uid, from, server, dmarc, "");
        let check = |id| core.get_message(id).unwrap().unwrap().sender_check.map(|c| c.state);
        const FORGED: &str = "dmarc=fail (p=REJECT sp=REJECT dis=NONE)";
        // Forged, by the account's own server's word: the warning.
        assert_eq!(check(put(FolderRole::Inbox, 1, "pay@brandpay.example", "mx.example.org", FORGED)), Some(crate::model::SenderState::Failed));
        // Passed: nothing, as a phisher's own domain passes too.
        assert_eq!(check(put(FolderRole::Inbox, 2, "pay@brandpay-dk.example", "mx.example.org", "dmarc=pass")), None);
        // Written by anyone else: the sender could have written it itself.
        assert_eq!(check(put(FolderRole::Inbox, 3, "pay@brandpay.example", "mx.other.example", FORGED)), None);
        // The user's own: none.
        assert_eq!(check(put(FolderRole::Sent, 4, "jd@example.org", "mx.example.org", FORGED)), None);
        // Spam: a warning wherever it's seen, from its folder or a filter's mark (anyone's).
        let spam = |id| core.get_message(id).unwrap().unwrap().spam;
        let junk = put(FolderRole::Junk, 5, "pay@brandpay-dk.example", "mx.example.org", "dmarc=pass");
        assert_eq!((check(junk), spam(junk)), (None, Some(crate::model::SpamMark::Folder)));
        let flagged = put_with(FolderRole::Inbox, 6, "pay@brandpay-dk.example", "mx.other.example", "dmarc=pass", "X-Spam-Flag: YES\r\n");
        assert_eq!(spam(flagged), Some(crate::model::SpamMark::Filter));
        assert_eq!(spam(put(FolderRole::Inbox, 7, "pay@brandpay-dk.example", "mx.example.org", "dmarc=pass")), None);
        assert_eq!(spam(put_with(FolderRole::Sent, 8, "jd@example.org", "mx.example.org", "dmarc=pass", "X-Spam-Flag: YES\r\n")), None, "the user's own");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The reader's Unsubscribe button (#117): one-click only where the account's server checked
    /// a DKIM signature covering both headers, else the mailto:; never for the user's own mail
    /// or mail in Trash or Spam. A mailto: goes out through the outbox, shows in Sent, and the
    /// list (by its List-Id) reads as unsubscribed from then on, for its other messages too.
    #[tokio::test]
    async fn the_button_offers_the_best_method_the_message_allows() {
        let dir = std::env::temp_dir().join(format!("mail-core-unsubscribe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        let gmail = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let own = core.store.insert_account("jd@example.org", "J. Doe", Provider::Imap, "mail.example.org", 993).unwrap();
        for a in [gmail.id, own.id] {
            core.store
                .sync_folder_list(a, &[
                    lf("INBOX", FolderRole::Inbox),
                    lf("Sent", FolderRole::Sent),
                    lf("Spam", FolderRole::Junk),
                    lf("Trash", FolderRole::Trash),
                ])
                .unwrap();
        }
        let folder = |a: i64, role| core.store.folders(a).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        let put = |a: i64, role, uid: u32, from: &str, raw: String| {
            let f = folder(a, role);
            let rec = HeaderRecord { uid, subject: "This week".into(), from_addr: from.into(), date: 1_800_000_000 + uid as i64, ..Default::default() };
            core.store.upsert_headers(a, f, &[rec], &std::collections::HashMap::new()).unwrap();
            let id = core.store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let offer = |id| core.get_message(id).unwrap().unwrap().unsubscribe;
        let method = |id| offer(id).map(|o| o.method);

        let signed = put(gmail.id, FolderRole::Inbox, 1, "news@example.com", newsletter("news@example.com", SIGNED));
        let o = offer(signed).expect("a newsletter");
        assert_eq!(o.method, UnsubscribeMethod::OneClick);
        assert_eq!(
            (o.https.as_deref(), o.mailto.as_deref(), o.list_id.as_deref()),
            (Some("https://example.com/u?id=1"), Some("leave@example.com"), Some("weekly.example.com"))
        );
        assert_eq!(o.unsubscribed, None);
        let unsigned = put(gmail.id, FolderRole::Inbox, 2, "news@example.com", newsletter("news@example.com", ""));
        assert_eq!(method(unsigned), Some(UnsubscribeMethod::Mailto), "no signature checked: the mailto:");
        // Not in Spam or Trash, not the user's own (sent, or from their address), not without the headers.
        assert_eq!(method(put(gmail.id, FolderRole::Junk, 3, "news@example.com", newsletter("news@example.com", SIGNED))), None);
        assert_eq!(method(put(gmail.id, FolderRole::Trash, 4, "news@example.com", newsletter("news@example.com", SIGNED))), None);
        assert_eq!(method(put(gmail.id, FolderRole::Sent, 5, "john.doe@example.com", newsletter("john.doe@example.com", ""))), None);
        assert_eq!(method(put(gmail.id, FolderRole::Inbox, 6, "john.doe@example.com", newsletter("john.doe@example.com", ""))), None);
        let personal = "From: Jane Doe <jane.doe@example.net>\r\nTo: john.doe@example.com\r\nSubject: Lunch\r\n\r\nHi\r\n".to_string();
        assert_eq!(method(put(gmail.id, FolderRole::Inbox, 7, "jane.doe@example.net", personal)), None);
        // A server that writes no checks of its own: the same header proves nothing (the
        // sender could have written it); one by the account's own server does.
        let elsewhere = put(own.id, FolderRole::Inbox, 1, "news@example.com", newsletter("news@example.com", SIGNED));
        assert_eq!(method(elsewhere), Some(UnsubscribeMethod::Mailto));
        let own_check = SIGNED.replace("mx.google.com", "mx.example.org");
        assert_eq!(method(put(own.id, FolderRole::Inbox, 2, "news@example.com", newsletter("news@example.com", &own_check))), Some(UnsubscribeMethod::OneClick));

        // Only a method the message offers: never one-click where it isn't.
        assert!(core.unsubscribe(unsigned, UnsubscribeMethod::OneClick).await.is_err());
        // The counts: the list's four messages with its List-Id (the two from John's own address
        // too), not the ones in Spam or Trash.
        assert_eq!(core.unsubscribe_counts(signed).unwrap(), ListCounts { messages: 4, read: 0, by_list: true });

        // mailto: the message it describes, from the account it came to, shown in Sent.
        let done = core.unsubscribe(unsigned, UnsubscribeMethod::Mailto).await.unwrap();
        assert!(done.ok && done.failure.is_none());
        let sent = core.store.list_messages(folder(gmail.id, FolderRole::Sent), 0, 10).unwrap();
        let copy = sent.messages.iter().find(|m| m.subject == "unsubscribe").expect("in Sent");
        assert_eq!(copy.from_addr, "john.doe@example.com");
        let raw = String::from_utf8(core.store.body(copy.id).unwrap().unwrap()).unwrap();
        assert!(raw.contains("leave@example.com") && raw.contains("Remove me"), "{raw}");
        // The list reads as unsubscribed from, for its other messages too; in this account only.
        assert!(offer(unsigned).unwrap().unsubscribed.is_some());
        assert!(offer(signed).unwrap().unsubscribed.is_some(), "the same List-Id");
        assert!(offer(elsewhere).unwrap().unsubscribed.is_none(), "another account");
        // A page: handed back for the window to open.
        let page = core.unsubscribe(signed, UnsubscribeMethod::Link).await.unwrap();
        assert_eq!(page.link.as_deref(), Some("https://example.com/u?id=1"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod invite_tests {
    use super::*;
    use crate::invite::{InviteAnswer, InviteKind};
    use crate::store::{HeaderRecord, ListedFolder};

    fn invitation(message_id: &str, guest: &str, method: &str) -> String {
        format!(
            "From: Jane Doe <jane.doe@example.net>\r\nTo: {guest}\r\nSubject: Roadmap\r\nMessage-ID: <{message_id}>\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nPlease come\r\n\
             --b\r\nContent-Type: text/calendar; charset=utf-8; method={method}\r\n\r\nBEGIN:VCALENDAR\r\nMETHOD:{method}\r\nBEGIN:VEVENT\r\nUID:{message_id}\r\n\
             SUMMARY:Roadmap & plans\r\nDTSTART:20261224T150000Z\r\nDTEND:20261224T160000Z\r\nORGANIZER;CN=Office:mailto:office@example.net\r\n\
             ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:{guest}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n--b--\r\n"
        )
    }

    /// Answering an invitation: a reply to its organizer (not whoever sent it on), from the
    /// address that was invited, with the answer for their calendar; read back from Sent, so
    /// Undo takes it back and the newest counts. The user's own and Spam aren't answered.
    #[tokio::test]
    async fn an_answer_goes_to_the_organizer_and_is_read_back_from_sent() {
        let dir = std::env::temp_dir().join(format!("mail-core-invite-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acc = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let lf = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acc.id, &[lf("INBOX", FolderRole::Inbox), lf("Sent", FolderRole::Sent), lf("Spam", FolderRole::Junk)]).unwrap();
        core.save_identity(identities::Identity { id: 0, account_id: acc.id, email: "jd@example.org".into(), name: "J. Doe".into(), new_signature_id: None, reply_signature_id: None, is_default: false }).unwrap();
        let folder = |role| core.store.folders(acc.id).unwrap().into_iter().find(|f| f.role == Some(role)).unwrap().id;
        let put = |role, uid: u32, mid: &str, raw: String| {
            let f = folder(role);
            let rec = HeaderRecord { uid, subject: "Roadmap".into(), message_id: Some(mid.into()), date: 1_800_000_000 + uid as i64, ..Default::default() };
            core.store.upsert_headers(acc.id, f, &[rec], &std::collections::HashMap::new()).unwrap();
            let id = core.store.message_ids_for_uids(f, &[uid]).unwrap()[0];
            core.store.store_body(id, raw.as_bytes(), None, false, None).unwrap();
            id
        };
        let invite = |id| core.get_message(id).unwrap().unwrap().invite.unwrap();

        let id = put(FolderRole::Inbox, 1, "one@example.net", invitation("one@example.net", "john.doe@example.com", "REQUEST"));
        let i = invite(id);
        assert_eq!((i.kind, i.answerable, i.answered), (InviteKind::Request, true, None));

        let first = core.answer_invite(id, InviteAnswer::Accepted, Some(60)).await.unwrap();
        assert_eq!(invite(id).answered, Some(InviteAnswer::Accepted));
        let raw = core.store.outgoing_raw(first.id).unwrap().unwrap();
        let msg = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert_eq!(msg.to().unwrap().first().unwrap().address(), Some("office@example.net"));
        assert_eq!(msg.from().unwrap().first().unwrap().address(), Some("john.doe@example.com"));
        assert_eq!(msg.subject(), Some("Accepted: Roadmap & plans"));
        assert_eq!(msg.in_reply_to().as_text(), Some("one@example.net"));
        assert!(msg.body_text(0).unwrap().contains("John Doe has accepted this invitation: Roadmap & plans"));
        assert!(String::from_utf8_lossy(&raw).contains("text/calendar; method=\"REPLY\""), "{}", String::from_utf8_lossy(&raw));
        let reply = invite::of_message(&raw).unwrap();
        assert_eq!((reply.kind, reply.guests[0].addr.as_str(), reply.guests[0].answer), (InviteKind::Reply, "john.doe@example.com", Some(InviteAnswer::Accepted)));

        // Undone, it wasn't answered; answered again, that one counts.
        core.cancel_send(first.id).unwrap();
        assert_eq!(invite(id).answered, None);
        core.answer_invite(id, InviteAnswer::Declined, Some(60)).await.unwrap();
        assert_eq!(invite(id).answered, Some(InviteAnswer::Declined));

        // From the address that was invited.
        let other = put(FolderRole::Inbox, 2, "two@example.net", invitation("two@example.net", "jd@example.org", "REQUEST"));
        assert_eq!(invite(other).answered, None, "another event");
        let q = core.answer_invite(other, InviteAnswer::Tentative, Some(60)).await.unwrap();
        let raw = String::from_utf8(core.store.outgoing_raw(q.id).unwrap().unwrap()).unwrap();
        assert!(raw.lines().any(|l| l.starts_with("From:") && l.contains("jd@example.org")), "{raw}");

        // Not one that's off, in Spam, or the user's own.
        for (uid, role, raw) in [
            (3, FolderRole::Inbox, invitation("three@example.net", "john.doe@example.com", "CANCEL")),
            (4, FolderRole::Junk, invitation("four@example.net", "john.doe@example.com", "REQUEST")),
            (5, FolderRole::Inbox, invitation("five@example.net", "ann@example.net", "REQUEST").replace("office@example.net", "jd@example.org")),
        ] {
            let id = put(role, uid, &format!("m{uid}@example.net"), raw);
            assert!(!invite(id).answerable, "{uid}");
            assert!(core.answer_invite(id, InviteAnswer::Accepted, None).await.is_err(), "{uid}");
        }
        // Its part opens in the calendar app by its name.
        assert!(core.get_message(id).unwrap().unwrap().attachments.iter().all(|a| a.name == "invite.ics" && a.openable));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod reaction_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// A reaction's body, as other mail programs show it: the quote the app sends as its body,
    /// then the emoji and "Reacted to your message." under it, as an answer to what's quoted.
    #[test]
    fn a_reactions_emoji_goes_under_the_quote() {
        let dir = std::env::temp_dir().join(format!("mail-core-reaction-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Gmail, "imap.gmail.com", 993).unwrap();
        let lf = ListedFolder { raw_name: "INBOX".into(), path: vec!["INBOX".into()], role: Some(FolderRole::Inbox), selectable: true };
        core.store.sync_folder_list(acct.id, &[lf]).unwrap();
        let inbox = core.store.folders(acct.id).unwrap()[0].id;
        let rec = HeaderRecord { uid: 1, subject: "Lunch".into(), from_addr: "jane.doe@example.net".into(), message_id: Some("<lunch@example.net>".into()), date: 1_800_000_000, ..Default::default() };
        core.store.upsert_headers(acct.id, inbox, &[rec], &std::collections::HashMap::new()).unwrap();
        let id = core.store.message_ids_for_uids(inbox, &[1]).unwrap()[0];
        let req: SendRequest = serde_json::from_value(serde_json::json!({
            "accountId": acct.id, "to": [{ "name": "Jane Doe", "addr": "jane.doe@example.net" }], "subject": "Re: Lunch",
            "html": "<blockquote><p>Lunch?</p></blockquote>", "replyingTo": id, "reaction": "👍", "forwarding": null, "draft": null,
        }))
        .unwrap();
        let msg = core.outgoing_of(&acct, &req).unwrap();
        assert_eq!(msg.reaction.as_deref(), Some("👍"));
        assert_eq!(msg.html, format!("<blockquote><p>Lunch?</p></blockquote>{}", compose::reaction_html("👍")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// Moved to another account (#107): one action on its own account, the message added there
    /// first (whole, kept apart, with its flags, tags where that server is known to keep them,
    /// and its date), then taken out here; gone from here at once, and Undo puts it back. Not
    /// into a Graph account, and not more than a move takes at a time.
    #[tokio::test]
    async fn a_message_moved_to_another_account_is_added_there_before_it_leaves_here() {
        let dir = std::env::temp_dir().join(format!("mail-core-transfer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let main = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let archive = core.store.insert_account("john.archive@example.net", "John Doe", Provider::Imap, "imap.example.net", 993).unwrap();
        let folder = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role, selectable: true };
        core.store.sync_folder_list(main.id, &[folder("INBOX", Some(FolderRole::Inbox)), folder("Trash", Some(FolderRole::Trash))]).unwrap();
        core.store.sync_folder_list(archive.id, &[folder("INBOX", Some(FolderRole::Inbox)), folder("Old mail", None)]).unwrap();
        let id_of = |account: i64, raw: &str| core.store.folders(account).unwrap().into_iter().find(|f| f.raw_name == raw).unwrap().id;
        let (inbox, trash, old) = (id_of(main.id, "INBOX"), id_of(main.id, "Trash"), id_of(archive.id, "Old mail"));
        let rec = HeaderRecord {
            uid: 7,
            subject: "Receipt".into(),
            from_addr: "shop@example.org".into(),
            message_id: Some("r1@example.org".into()),
            date: 1_700_000_000,
            flags: model::flags::SEEN | model::flags::FLAGGED,
            keywords: vec!["$label1".into(), format!("{}1800000000", crate::tags::SNOOZE_PREFIX)],
            ..Default::default()
        };
        core.store.upsert_headers(main.id, inbox, &[rec], &HashMap::new()).unwrap();
        let id = core.store.message_ids_for_uids(inbox, &[7]).unwrap()[0];
        let raw = b"From: <shop@example.org>\r\nMessage-ID: <r1@example.org>\r\nSubject: Receipt\r\n\r\nThanks!\r\n";
        core.store.store_body(id, raw, None, false, None).unwrap();
        // Saved as a file (Save message as…): as it came, byte for byte.
        assert_eq!(core.whole_message(id).await.unwrap().0, raw);
        assert_eq!(core.message_file_name(id).unwrap(), "Receipt.eml");
        assert!(core.message_file_name(id + 100).is_err(), "not here anymore");

        let done = core.move_to_account(&[id], inbox, old).await.unwrap();
        assert!(done.undoable, "within the usual time");
        assert_eq!(core.store.message_folder_ids(id).unwrap(), [trash], "out of the Inbox at once");
        assert!(core.store.ops_touching(archive.id, &[old]).unwrap().is_empty(), "nothing queued on the other account");
        // Undo: back, nothing sent.
        core.undo_action(done.op_id.unwrap()).unwrap();
        assert_eq!(core.store.message_folder_ids(id).unwrap(), [inbox]);
        assert!(core.store.ops_touching(main.id, &[inbox, trash]).unwrap().is_empty());

        let done = core.move_to_account(&[id], inbox, old).await.unwrap();
        let op = core.store.claim_op_among(main.id, &[done.op_id.unwrap()]).unwrap().unwrap();
        let ops: Vec<actions::ServerOp> = serde_json::from_str(&op.ops).unwrap();
        match &ops[0] {
            actions::ServerOp::Transfer { account_id, folder, body, flags, date, message_id } => {
                assert_eq!((*account_id, folder.as_str()), (archive.id, "Old mail"));
                assert_eq!(core.store.transfer_body(*body).unwrap(), Some((raw.to_vec(), false)), "the whole message, kept apart, not tried yet");
                assert!(!op.ops.contains("Thanks!"), "not in the action itself");
                // Whether the other server keeps tags isn't known yet: none go (one refusing them
                // would undo the whole move).
                assert_eq!(flags, "(\\Seen \\Flagged)", "its flags");
                assert_eq!((*date, message_id.as_deref()), (1_700_000_000, Some("r1@example.org")));
            }
            other => panic!("added there first, not {}", other.describe()),
        }
        assert!(matches!(&ops[1..], [actions::ServerOp::Move { folder, target, .. }] if folder == "INBOX" && target == "Trash"), "then out of here: {ops:?}");

        // Where the server is known to keep tags, they go, but not a reminder.
        core.store.set_keywords_supported(archive.id, true).unwrap();
        core.store.upsert_headers(main.id, inbox, &[HeaderRecord { uid: 8, subject: "Note".into(), message_id: Some("n1@example.org".into()), keywords: vec!["$label1".into(), format!("{}1800000000", crate::tags::SNOOZE_PREFIX)], ..Default::default() }], &HashMap::new()).unwrap();
        let note = core.store.message_ids_for_uids(inbox, &[8]).unwrap()[0];
        core.store.store_body(note, b"Subject: Note\r\n\r\nHi\r\n", None, false, None).unwrap();
        let done = core.move_to_account(&[note], inbox, old).await.unwrap();
        let op = core.store.claim_op_among(main.id, &[done.op_id.unwrap()]).unwrap().unwrap();
        assert!(op.ops.contains(r#""flags":"($label1)""#), "{}", op.ops);

        // More than a move takes at a time (by the sizes the server gave): refused before
        // anything is downloaded, queued or changed.
        core.store.upsert_headers(main.id, inbox, &[HeaderRecord { uid: 9, subject: "Big".into(), size: 600 * 1024 * 1024, ..Default::default() }], &HashMap::new()).unwrap();
        let big = core.store.message_ids_for_uids(inbox, &[9]).unwrap()[0];
        let queued = core.store.ops_touching(main.id, &[inbox, trash]).unwrap();
        let err = core.move_to_account(&[big], inbox, old).await.unwrap_err();
        assert!(format!("{err:#}").contains("up to 1000 messages or 500 MB at a time"), "{err:#}");
        assert_eq!(core.store.message_folder_ids(big).unwrap(), [inbox], "still here");
        assert_eq!(core.store.ops_touching(main.id, &[inbox, trash]).unwrap(), queued, "nothing more queued");

        // Not into an account whose mail goes through Graph (out of one: `tests/server.rs`).
        core.store.set_mail_graph(archive.id, true).unwrap();
        let err = core.move_to_account(&[id], trash, old).await.unwrap_err();
        assert!(format!("{err:#}").contains("Microsoft Graph, which only takes drafts"), "{err:#}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Copied to another account (#107): only the transfers, nothing taken out here, nothing
    /// changed here meanwhile; Undo takes it back. Not to the account's own folders.
    #[tokio::test]
    async fn a_message_copied_to_another_account_only_goes_there() {
        let dir = std::env::temp_dir().join(format!("mail-core-copy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let main = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let archive = core.store.insert_account("john.archive@example.net", "John Doe", Provider::Imap, "imap.example.net", 993).unwrap();
        let folder = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role, selectable: true };
        core.store.sync_folder_list(main.id, &[folder("INBOX", Some(FolderRole::Inbox)), folder("Trash", Some(FolderRole::Trash))]).unwrap();
        core.store.sync_folder_list(archive.id, &[folder("INBOX", Some(FolderRole::Inbox)), folder("Old mail", None)]).unwrap();
        let id_of = |account: i64, raw: &str| core.store.folders(account).unwrap().into_iter().find(|f| f.raw_name == raw).unwrap().id;
        let (inbox, trash, old) = (id_of(main.id, "INBOX"), id_of(main.id, "Trash"), id_of(archive.id, "Old mail"));
        let rec = HeaderRecord { uid: 7, subject: "Receipt".into(), message_id: Some("r1@example.org".into()), date: 1_700_000_000, flags: model::flags::SEEN, ..Default::default() };
        core.store.upsert_headers(main.id, inbox, &[rec], &HashMap::new()).unwrap();
        let id = core.store.message_ids_for_uids(inbox, &[7]).unwrap()[0];
        core.store.store_body(id, b"Message-ID: <r1@example.org>\r\nSubject: Receipt\r\n\r\nThanks!\r\n", None, false, None).unwrap();

        let done = core.copy_to_account(&[id], inbox, old).await.unwrap();
        assert!(done.undoable, "within the usual time");
        assert_eq!(core.store.message_folder_ids(id).unwrap(), [inbox], "still here, nothing changed");
        assert!(!core.store.has_pending_ops(main.id).unwrap(), "this account's sync doesn't wait for it");
        core.undo_action(done.op_id.unwrap()).unwrap();
        assert_eq!(core.store.message_folder_ids(id).unwrap(), [inbox]);
        assert!(core.store.claim_op_among(main.id, &[done.op_id.unwrap()]).unwrap().is_none(), "nothing left to send");

        let done = core.copy_to_account(&[id], inbox, old).await.unwrap();
        let op = core.store.claim_op_among(main.id, &[done.op_id.unwrap()]).unwrap().unwrap();
        let ops: Vec<actions::ServerOp> = serde_json::from_str(&op.ops).unwrap();
        assert!(
            matches!(&ops[..], [actions::ServerOp::Transfer { account_id, folder, .. }] if *account_id == archive.id && folder == "Old mail"),
            "only the transfer, nothing taken out here: {ops:?}"
        );
        assert_eq!((op.folders.as_str(), op.snapshot.contains(&format!("{id}"))), ("[]", false), "nothing here to put back");
        // A move does hold it back (syncing before it's sent would put the message back).
        let moved = core.move_to_account(&[id], inbox, old).await.unwrap();
        assert!(core.store.has_pending_ops(main.id).unwrap());
        core.undo_action(moved.op_id.unwrap()).unwrap();
        let err = core.copy_to_account(&[id], inbox, trash).await.unwrap_err();
        assert!(format!("{err:#}").contains("another account"), "{err:#}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_messages_date_goes_as_appends_internal_date() {
        assert_eq!(crate::imap::internal_date(1_700_000_000).as_deref(), Some("\"14-Nov-2023 22:13:20 +0000\""));
        assert_eq!(crate::imap::internal_date(0), None, "no date: the server's own time");
    }
}

#[cfg(test)]
mod chat_tests {
    use super::*;
    use crate::store::{HeaderRecord, ListedFolder};

    /// A conversation shown as a chat: the mark on its newest message, so the chats list and the
    /// conversation say so; deleting that message moves the mark; off takes it away.
    #[test]
    fn a_chat_is_a_conversations_mark_on_one_message() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let folder = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[folder("INBOX", FolderRole::Inbox), folder("Trash", FolderRole::Trash)]).unwrap();
        let folders = core.store.folders(acct.id).unwrap();
        let inbox = folders.iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap().id;
        let msg = |uid: u32, id: &str, re: Option<&str>, date: i64| HeaderRecord {
            uid,
            subject: "Lunch".into(),
            from_addr: "jane.doe@example.net".into(),
            message_id: Some(format!("{id}@example.net")),
            in_reply_to: re.map(|r| format!("<{r}@example.net>")),
            date,
            ..Default::default()
        };
        let recs = [msg(1, "a", None, 1_800_000_000), msg(2, "b", Some("a"), 1_800_000_100), msg(3, "c", Some("b"), 1_800_000_200)];
        core.store.upsert_headers(acct.id, inbox, &recs, &std::collections::HashMap::new()).unwrap();
        let ids = core.store.message_ids_for_uids(inbox, &[1, 2, 3]).unwrap();
        let thread = core.store.message_thread_id(ids[0]).unwrap().unwrap();
        assert_eq!(core.store.message_thread_id(ids[2]).unwrap(), Some(thread), "one conversation");
        let scope = ThreadScope { all_folders: true, include_trash: false };
        assert!(core.list_chats(None, &[], 0, 50).unwrap().threads.is_empty());
        assert!(!core.thread_messages(thread, inbox, scope).unwrap().chat);
        assert_eq!(core.chat_note(ids[1]).unwrap(), None, "mail, as far as a notification goes");

        core.set_chat(thread, true).unwrap();
        assert_eq!(core.store.chat_marks(thread).unwrap(), [(ids[2], inbox)], "on its newest message only");
        assert!(core.thread_messages(thread, inbox, scope).unwrap().chat);
        let chats = core.list_chats(None, &[], 0, 50).unwrap();
        assert_eq!(chats.threads.iter().map(|t| (t.id, t.folder_id, t.message_count)).collect::<Vec<_>>(), [(thread, inbox, 3)]);
        assert!(chats.threads[0].tags.is_empty(), "not a tag");
        assert!(core.list_chats(Some(acct.id + 1), &[], 0, 50).unwrap().threads.is_empty(), "another account's");
        // A message in it is notified as a chat's, with the chat's subject.
        assert_eq!(core.chat_note(ids[1]).unwrap().map(|n| n.subject), Some("Lunch".to_string()));
        core.set_chat(thread, true).unwrap();
        assert_eq!(core.store.chat_marks(thread).unwrap().len(), 1, "once");

        // The marked message deleted: the newest of the rest has the mark.
        core.apply_action(actions::Action::Trash, &[ids[2]], inbox).unwrap();
        assert_eq!(core.store.chat_marks(thread).unwrap(), [(ids[1], inbox)]);
        assert_eq!(core.list_chats(None, &[], 0, 50).unwrap().threads.len(), 1);

        core.set_chat(thread, false).unwrap();
        assert!(core.store.chat_marks(thread).unwrap().is_empty());
        assert!(core.store.binned_chat_marks(thread).unwrap().is_empty(), "nor on the one in Trash: put back, it would be a chat again");
        assert!(core.list_chats(None, &[], 0, 50).unwrap().threads.is_empty());
        // Marked on this computer (a server that keeps no keywords): listed all the same.
        assert_eq!(core.list_chats(None, &[thread], 0, 50).unwrap().threads.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A reply being written in a chat (its box is kept as a draft, #164) isn't something said
    /// yet: it doesn't move the chat to the top of Chats, isn't shown as its newest message,
    /// and doesn't take its mark. The conversation still has it, for the chat to find.
    #[test]
    fn a_chats_draft_doesnt_move_it_or_show_as_said() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-draft-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let folder = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[folder("INBOX", FolderRole::Inbox), folder("Drafts", FolderRole::Drafts)]).unwrap();
        let inbox = core.store.folders(acct.id).unwrap().into_iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap().id;
        let msg = |uid: u32, id: &str, re: Option<&str>, date: i64| HeaderRecord {
            uid,
            subject: "Lunch".into(),
            from_addr: "jane.doe@example.net".into(),
            message_id: Some(format!("{id}@example.net")),
            in_reply_to: re.map(|r| format!("<{r}@example.net>")),
            date,
            ..Default::default()
        };
        core.store.upsert_headers(acct.id, inbox, &[msg(1, "a", None, 1_700_000_000), msg(2, "b", Some("a"), 1_700_000_100)], &std::collections::HashMap::new()).unwrap();
        let ids = core.store.message_ids_for_uids(inbox, &[1, 2]).unwrap();
        let thread = core.store.message_thread_id(ids[0]).unwrap().unwrap();
        // A reply to the newest, kept as a draft (written now: newer than both).
        let req: SendRequest = serde_json::from_value(serde_json::json!({
            "accountId": acct.id, "to": [{ "addr": "jane.doe@example.net" }], "subject": "Re: Lunch",
            "html": "<p>Half a thought</p>", "replyingTo": ids[1], "forwarding": null, "draft": { "chat": { "text": "Half a thought" } }, "listed": true,
        }))
        .unwrap();
        let draft = core.save_draft(None, req).unwrap();
        let scope = ThreadScope { all_folders: true, include_trash: false };
        let view = core.thread_messages(thread, inbox, scope).unwrap();
        let kept = view.messages.iter().find(|m| m.draft_id == Some(draft)).expect("in the conversation");
        assert_eq!(kept.replies_to, Some(ids[1]), "with what it answers, for the chat to show");

        core.set_chat(thread, true).unwrap();
        assert_eq!(core.store.chat_marks(thread).unwrap(), [(ids[1], inbox)], "the mark on the newest message, not the draft");
        let chats = core.list_chats(None, &[], 0, 50).unwrap();
        assert_eq!(chats.threads.len(), 1);
        let t = &chats.threads[0];
        assert_eq!((t.id, t.folder_id, t.message_count, t.date, t.latest_message_id), (thread, inbox, 2, 1_700_000_100, ids[1]));
        assert_ne!(t.snippet.as_deref(), Some("Half a thought"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An edit of one's own message in a chat (#149): sent with `Chat-Edit` naming it, text only;
    /// shown on it, and not something new said: the Chats list keeps its order and newest
    /// message.
    #[test]
    fn a_chat_edit_goes_with_chat_edit_and_isnt_something_new_said() {
        let dir = std::env::temp_dir().join(format!("mail-core-chat-edit-send-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = Core::open(&dir, Secrets::memory()).unwrap();
        let acct = core.store.insert_account("john.doe@example.com", "John Doe", Provider::Imap, "imap.example.com", 993).unwrap();
        let folder = |raw: &str, role| ListedFolder { raw_name: raw.into(), path: vec![raw.into()], role: Some(role), selectable: true };
        core.store.sync_folder_list(acct.id, &[folder("INBOX", FolderRole::Inbox), folder("Sent", FolderRole::Sent)]).unwrap();
        let folders = core.store.folders(acct.id).unwrap();
        let inbox = folders.iter().find(|f| f.role == Some(FolderRole::Inbox)).unwrap().id;
        let sent = folders.iter().find(|f| f.role == Some(FolderRole::Sent)).unwrap().id;
        let msg = |uid: u32, id: &str, from: &str, re: Option<&str>, date: i64| HeaderRecord {
            uid,
            subject: "Lunch".into(),
            from_addr: from.into(),
            message_id: Some(format!("{id}@example.net")),
            in_reply_to: re.map(|r| format!("<{r}@example.net>")),
            date,
            ..Default::default()
        };
        core.store.upsert_headers(acct.id, inbox, &[msg(1, "a", "jane.doe@example.net", None, 1_700_000_000)], &std::collections::HashMap::new()).unwrap();
        core.store.upsert_headers(acct.id, sent, &[msg(1, "b", "john.doe@example.com", Some("a"), 1_700_000_100)], &std::collections::HashMap::new()).unwrap();
        let (a, b) = (core.store.message_ids_for_uids(inbox, &[1]).unwrap()[0], core.store.message_ids_for_uids(sent, &[1]).unwrap()[0]);
        let thread = core.store.message_thread_id(a).unwrap().unwrap();
        let req = |extra: serde_json::Value| -> SendRequest {
            let mut v = serde_json::json!({
                "accountId": acct.id, "to": [{ "addr": "jane.doe@example.net" }], "subject": "Re: Lunch",
                "html": "<blockquote><p>See you at 12</p></blockquote><p>\u{270f}\u{fe0f} See you at 1</p>", "replyingTo": b, "edit": true, "forwarding": null, "draft": null,
            });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value(v).unwrap()
        };
        let edit = core.outgoing_of(&acct, &req(serde_json::json!({}))).unwrap();
        assert_eq!(edit.edit_of.as_deref(), Some("b@example.net"));
        let raw = compose::build(&edit, "c@example.com", 1_700_000_200).unwrap();
        assert!(String::from_utf8_lossy(&raw).contains("\r\nChat-Edit: b@example.net\r\n"), "{}", String::from_utf8_lossy(&raw));
        // Text only, and only of the message it replies to.
        assert_eq!(core.outgoing_of(&acct, &req(serde_json::json!({ "attachments": ["/tmp/x.png"] }))).map(|m| m.edit_of).ok().flatten(), None);
        assert_eq!(core.outgoing_of(&acct, &req(serde_json::json!({ "replyingTo": null }))).unwrap().edit_of, None);
        assert_eq!(core.outgoing_of(&acct, &req(serde_json::json!({ "edit": false }))).unwrap().edit_of, None);

        // Its copy in Sent (the user's own: vouched for) is shown on what it edits.
        let c = core.store.insert_local_copy(acct.id, sent, &raw, 0).unwrap();
        let view = core.thread_messages(thread, inbox, ThreadScope { all_folders: true, include_trash: false }).unwrap();
        assert_eq!(view.messages.iter().map(|m| (m.id, m.edits)).collect::<Vec<_>>(), [(a, None), (b, None), (c, Some(b))]);
        core.set_chat(thread, true).unwrap();
        assert_eq!(core.store.chat_marks(thread).unwrap(), [(b, sent)], "the mark on the message, not its edit");
        let chats = core.list_chats(None, &[], 0, 50).unwrap();
        let t = &chats.threads[0];
        assert_eq!((t.message_count, t.date, t.latest_message_id), (2, 1_700_000_100, b));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// The browser sign-in failed because Graph was asked for too: the organization doesn't allow it
/// for the app (an administrator's consent needed: AADSTS65001, AADSTS90094), or it was declined
/// (AADSTS65004, `access_denied`). Signing in for the mail alone may still work.
fn graph_refused(e: &anyhow::Error) -> bool {
    let text = format!("{e:#}");
    e.is::<oauth::SignInNeeded>() && ["AADSTS65001", "AADSTS90094", "AADSTS65004", "access_denied", "consent"].iter().any(|k| text.contains(k))
}

#[cfg(test)]
mod graph_first_tests {
    use super::*;

    #[test]
    fn a_sign_in_refused_for_graph_falls_back_to_imap_but_not_other_failures() {
        let refused = |why: &str| anyhow::Error::new(oauth::SignInNeeded(why.into()));
        assert!(graph_refused(&refused("AADSTS65001: The user or administrator has not consented to use the application")));
        assert!(graph_refused(&refused("AADSTS90094: The grant requires admin permission.")));
        assert!(graph_refused(&refused("access_denied")));
        assert!(!graph_refused(&refused("AADSTS50126: Error validating credentials due to invalid username or password.")));
        assert!(!graph_refused(&anyhow!("Sign-in canceled.")), "canceled here isn't a refusal");
        assert!(!graph_refused(&anyhow!("Gave up waiting for the sign-in in the browser.")));
    }
}
