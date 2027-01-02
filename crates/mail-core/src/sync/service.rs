//! How an account's mail is reached: the sync tasks in `sync/mod.rs` do their work through
//! [`MailService`] and [`MailSession`], never a protocol directly: IMAP ([`ImapService`]), or
//! Microsoft Graph for a Microsoft mailbox that IMAP won't open (`graph_mail::GraphService`).
//!
//! What's shared stays in the tasks: retries, stall timeouts, the outbox's refusals and undo,
//! storing what was fetched, counts and events. What's the protocol's goes in here: for IMAP,
//! SELECT, BODYSTRUCTURE and partial downloads, IDLE, separators and the header strategy.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use futures::future::BoxFuture;

use super::later::Held;
use super::settings::SettingsListed;
use super::{FolderCtx, HeaderSync, PartRequest, Step};
use crate::imap::{self, Activity, Connection, ServerConfig};
use crate::partial;
use crate::store::{AddressKind, BodyLocation, ListedFolder};

/// Where a message is on the server, as the store keeps it for its service.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Address {
    /// An IMAP UID, in the folder it was found through.
    Uid(u32),
    /// A service's own id for the message (Microsoft Graph's).
    Remote(String),
}

impl Address {
    /// `loc`'s address of the kind its service uses (`None`: it has none of that kind).
    pub fn of(loc: &BodyLocation, kind: AddressKind) -> Option<Address> {
        match kind {
            AddressKind::Uid => (loc.uid != 0).then_some(Address::Uid(loc.uid)),
            AddressKind::RemoteId => loc.remote_id.clone().map(Address::Remote),
        }
    }

    /// A number that differs between messages, for the boundaries of a rebuilt message.
    pub fn seed(&self) -> u32 {
        match self {
            Address::Uid(u) => *u,
            Address::Remote(id) => id.bytes().fold(2_166_136_261u32, |h, b| (h ^ b as u32).wrapping_mul(16_777_619)),
        }
    }

    fn uid(&self) -> Result<u32> {
        match self {
            Address::Uid(u) => Ok(*u),
            Address::Remote(id) => Err(anyhow!("an IMAP server can't find a message by the id {id}")),
        }
    }
}

/// A message fetched to be stored: whole, or (`omitted`, as JSON) with its attachments left out.
pub struct Fetched {
    pub at: Address,
    pub raw: Vec<u8>,
    pub omitted: Option<String>,
}

/// A folder opened on a session: what the server has in it now.
pub struct OpenFolder {
    pub exists: u32,
    /// A counter the server moves with every change (IMAP's CONDSTORE), if it has one.
    pub change_counter: Option<u64>,
    /// The folder keeps custom keywords (tags and snooze depend on them).
    pub keywords: bool,
}

/// A folder moved under another, or why it couldn't go there.
pub enum FolderMoved {
    /// Its new raw name, and the hierarchy separator there.
    Moved { raw: String, sep: String },
    /// The place takes no folders, or the server refused this one there.
    CantGoThere(anyhow::Error),
}

/// An account's mail service: where its sessions come from.
pub trait MailService: Send + Sync {
    /// A new session, signed in. Errors tell a refused sign-in (`imap::is_auth_error`, or
    /// `oauth::SignInNeeded`) from a network or server problem.
    fn connect(&self) -> BoxFuture<'_, Result<Box<dyn MailSession>>>;

    /// How the store addresses this service's messages.
    fn addressing(&self) -> AddressKind;

    /// Its folder listing is always complete: folders missing from it are gone (see
    /// `Store::sync_folder_list_from`). IMAP's isn't trusted unless it has INBOX.
    fn lists_every_folder(&self) -> bool {
        false
    }
}

/// One connection's worth of work. Every call can fail with a broken connection: the caller then
/// drops the session and connects again. Calls don't time out by themselves: the caller wraps
/// them in `imap::stall_timeout` with [`MailSession::activity`].
pub trait MailSession: Send {
    /// When data last moved, for stall timeouts and "quiet for a while".
    fn activity(&self) -> Activity;

    /// Gmail: labels are folders, and every message is in All Mail.
    fn gmail(&self) -> bool;

    /// The server tells of changes as they happen ([`MailSession::watch`]); otherwise it's polled.
    fn pushes(&self) -> bool;

    /// A round trip that does nothing: the connection still answers.
    fn noop(&mut self) -> BoxFuture<'_, Result<()>>;

    /// Ends the session politely, best effort.
    fn logout(self: Box<Self>) -> BoxFuture<'static, ()>;

    /// Readies the session for work on `folder` (the one on screen), so the first click there
    /// doesn't wait for it.
    fn prepare<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<()>>;

    fn list_folders(&mut self) -> BoxFuture<'_, Result<Vec<ListedFolder>>>;

    /// (total, unread) of a folder, without opening it.
    fn counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>>;

    /// (total, unread) of a folder just synced on this session, opening it again.
    fn open_counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>>;

    /// A new folder named `name` under `parent` (None: the top): its raw name.
    fn create_folder<'a>(&'a mut self, parent: Option<&'a str>, name: &'a str) -> BoxFuture<'a, Result<String>>;

    /// Renames `raw` (whose subfolders are `subfolders`) to `name`: its new raw name, and the
    /// hierarchy separator.
    fn rename_folder<'a>(
        &'a mut self,
        raw: &'a str,
        subfolders: &'a [String],
        name: &'a str,
    ) -> BoxFuture<'a, Result<(String, String)>>;

    /// Moves `raw` (with `subfolders`) under `to` (None: the top), named `name`.
    fn move_folder<'a>(
        &'a mut self,
        raw: &'a str,
        subfolders: &'a [String],
        to: Option<&'a str>,
        name: &'a str,
    ) -> BoxFuture<'a, Result<FolderMoved>>;

    fn delete_folder<'a>(&'a mut self, raw: &'a str) -> BoxFuture<'a, Result<()>>;

    /// Moves every message in `from` to `to`.
    fn move_all<'a>(&'a mut self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<()>>;

    /// One bounded step of syncing `ctx.folder`'s headers, flags and deletions.
    fn sync_step<'a>(&'a mut self, ctx: &'a FolderCtx<'a>) -> BoxFuture<'a, Result<Step>>;

    /// Messages of one folder to store: without their attachments where they have some
    /// (`whole`: as they are).
    fn fetch_messages<'a>(&'a mut self, folder: &'a str, at: &'a [Address], whole: bool) -> BoxFuture<'a, Result<Vec<Fetched>>>;

    /// Messages of one folder, whole and as they are.
    fn fetch_whole<'a>(&'a mut self, folder: &'a str, at: &'a [Address]) -> BoxFuture<'a, Result<Vec<(Address, Vec<u8>)>>>;

    /// An attachment left out when the message was stored.
    fn fetch_part<'a>(&'a mut self, folder: &'a str, at: &'a Address, req: &'a PartRequest) -> BoxFuture<'a, Result<Vec<u8>>>;

    /// Sends one queued change (see `actions::ServerOp`).
    fn run_op<'a>(&'a mut self, op: &'a crate::actions::ServerOp) -> BoxFuture<'a, Result<()>>;

    /// Adds a whole message of another account to `folder` (#107; see `ImapClient::add_whole`).
    fn add_whole<'a>(&'a mut self, folder: &'a str, raw: &'a [u8], flags: &'a str, date: i64, look_first: Option<&'a str>) -> BoxFuture<'a, Result<()>>;

    /// Puts a draft's new version in `folder` and takes the ones before it away (#24; see
    /// `actions::ServerOp::Draft`). Returns the Message-ID the server gave it, if not its own.
    fn put_draft<'a>(&'a mut self, folder: &'a str, trash: Option<&'a str>, new: Option<(&'a str, &'a [u8])>, stale: &'a [String]) -> BoxFuture<'a, Result<Option<String>>>;

    // Messages to be sent later (#26; see `later`), waiting in Drafts.

    /// Whether `folder` keeps them: with keywords, and one of them can be taken out for good.
    fn holds_waiting<'a>(&'a mut self, _folder: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async { Ok(false) })
    }

    /// The copies of the message with this Message-ID in `folder`, as the server has them now
    /// (not as this session last saw them).
    fn waiting<'a>(&'a mut self, _folder: &'a str, _message_id: &'a str) -> BoxFuture<'a, Result<Vec<Held>>> {
        Box::pin(async { Err(anyhow!("messages to be sent later don't wait here")) })
    }

    /// The message as the server has it, and whom it goes to where the server says so better than
    /// its headers. None: it's gone.
    fn read_waiting<'a>(&'a mut self, folder: &'a str, held: &'a Held) -> BoxFuture<'a, Result<Option<(Vec<u8>, Option<Vec<String>>)>>> {
        Box::pin(async move {
            Ok(self.fetch_whole(folder, std::slice::from_ref(&held.at)).await?.into_iter().next().map(|(_, raw)| (raw, None)))
        })
    }

    /// Adds a message to `folder` as a draft, with the keyword `mark` where that goes with it.
    /// Returns the Message-ID the server gave it, if not its own.
    fn put_waiting<'a>(&'a mut self, _folder: &'a str, _raw: &'a [u8], _mark: &'a str) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async { Err(anyhow!("messages to be sent later don't wait here")) })
    }

    /// Adds and removes keywords. Adding does nothing to a message changed since it was read
    /// (`Held::changed`), where the server can tell.
    fn mark_waiting<'a>(&'a mut self, _folder: &'a str, _held: &'a [Held], _add: &'a [String], _remove: &'a [String]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async { Err(anyhow!("messages to be sent later don't wait here")) })
    }

    /// Takes them out of `folder` for good. False: the server says they were gone already.
    fn remove_waiting<'a>(&'a mut self, _folder: &'a str, _trash: Option<&'a str>, _held: &'a [Held]) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async { Err(anyhow!("messages to be sent later don't wait here")) })
    }

    /// Whether `folder` has a message with this Message-ID.
    fn has_message<'a>(&'a mut self, _folder: &'a str, _message_id: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async { Ok(false) })
    }

    // The settings kept in step (`settings_sync`), in a folder no list shows (`settings::run`).

    /// The folder's raw name. None: it isn't there; with `make`, it's made.
    fn settings_folder(&mut self, _make: bool) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(async { Err(anyhow!("settings aren't kept here")) })
    }

    /// What's in it, as the server has it now.
    fn settings_listed<'a>(&'a mut self, _folder: &'a str) -> BoxFuture<'a, Result<SettingsListed>> {
        Box::pin(async { Err(anyhow!("settings aren't kept here")) })
    }

    /// Adds a message to it, read.
    fn add_settings<'a>(&'a mut self, _folder: &'a str, _raw: &'a [u8]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async { Err(anyhow!("settings aren't kept here")) })
    }

    /// Takes messages out of it for good; those gone already are no error.
    fn remove_settings<'a>(&'a mut self, _folder: &'a str, _trash: Option<&'a str>, _at: &'a [Address]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async { Err(anyhow!("settings aren't kept here")) })
    }

    /// Opens `folder` to watch it.
    fn open_folder<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<OpenFolder>>;

    /// Waits on the folder opened last until the server tells of a change there (true), or until
    /// `stop` resolves or 25 minutes pass (false); `stop`'s error ends the watch with it.
    /// `watching` is called once the server is listening. A session whose watch is dropped
    /// before it ends can't be used again.
    fn watch<'a>(
        &'a mut self,
        stop: BoxFuture<'a, Result<()>>,
        watching: Box<dyn FnOnce() + Send + 'a>,
    ) -> BoxFuture<'a, Result<bool>>;
}

/// The usual way: IMAP, signed in with the password or a Microsoft or Google access token.
pub struct ImapService {
    /// The account's address, for the log.
    pub email: String,
    pub server: ServerConfig,
    pub oauth: Option<Arc<crate::oauth::Session>>,
    pub strategy: Arc<dyn HeaderSync>,
}

impl ImapService {
    async fn connect_imap(&self) -> Result<Connection> {
        let mut renewed = false;
        loop {
            let credentials = match &self.oauth {
                Some(session) => imap::Credentials::OAuth2 { access_token: session.access_token().await? },
                None => self.server.credentials.clone(),
            };
            let cfg = ServerConfig { credentials, ..self.server.clone() };
            match imap::connect(&cfg).await {
                Ok(conn) => return Ok(conn),
                Err(e) => {
                    // A turned-down access token may just have expired (or been revoked by a
                    // password change elsewhere): renew it and try once more before asking
                    // for a new sign-in.
                    if let (Some(session), imap::Credentials::OAuth2 { access_token }) = (&self.oauth, &cfg.credentials) {
                        if imap::is_auth_error(&e) && !renewed {
                            tracing::info!(account = self.email, "access token turned down; renewing: {e:#}");
                            session.forget(access_token).await;
                            renewed = true;
                            continue;
                        }
                    }
                    return Err(e);
                }
            }
        }
    }
}

impl MailService for ImapService {
    fn connect(&self) -> BoxFuture<'_, Result<Box<dyn MailSession>>> {
        Box::pin(async move {
            let conn = self.connect_imap().await?;
            Ok(Box::new(ImapSession { conn: Some(conn), strategy: self.strategy.clone() }) as Box<dyn MailSession>)
        })
    }

    fn addressing(&self) -> AddressKind {
        AddressKind::Uid
    }
}

/// An IMAP connection. `conn` is only None while IDLE has the session, or after a watch was
/// dropped partway (the connection is then lost).
pub struct ImapSession {
    conn: Option<Connection>,
    strategy: Arc<dyn HeaderSync>,
}

impl ImapSession {
    fn c(&mut self) -> Result<&mut Connection> {
        self.conn.as_mut().ok_or_else(|| imap::disconnected("the connection was lost while watching a folder".into()))
    }

    fn caps(&self) -> Option<&imap::Caps> {
        self.conn.as_ref().map(|c| &c.caps)
    }
}

fn uids(at: &[Address]) -> Result<Vec<u32>> {
    at.iter().map(Address::uid).collect()
}

impl MailSession for ImapSession {
    fn activity(&self) -> Activity {
        self.conn.as_ref().map(|c| c.activity.clone()).unwrap_or_default()
    }

    fn gmail(&self) -> bool {
        self.caps().is_some_and(|c| c.gmail)
    }

    fn pushes(&self) -> bool {
        self.caps().is_some_and(|c| c.idle)
    }

    fn noop(&mut self) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.c()?.session.noop().await?;
            Ok(())
        })
    }

    fn logout(self: Box<Self>) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            if let Some(c) = self.conn {
                c.logout().await;
            }
        })
    }

    fn prepare<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.ensure_selected(folder).await })
    }

    fn list_folders(&mut self) -> BoxFuture<'_, Result<Vec<ListedFolder>>> {
        Box::pin(async move { self.c()?.list_folders().await })
    }

    fn counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        Box::pin(async move { self.c()?.status(folder).await })
    }

    fn open_counts<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<(u32, u32)>> {
        // STATUS isn't for the folder that's selected: SELECT again for EXISTS, then count UNSEEN.
        Box::pin(async move {
            let c = self.c()?;
            let activity = c.activity.clone();
            let mb = guarded(&activity, "counting messages", c.select(folder)).await?;
            let unread = guarded(&activity, "counting unread messages", c.session.search("UNSEEN")).await?;
            Ok((mb.exists, unread.len() as u32))
        })
    }

    fn create_folder<'a>(&'a mut self, parent: Option<&'a str>, name: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            let c = self.c()?;
            let sep = c.separator(parent).await?;
            let raw = imap::new_folder_raw(parent, name, &sep).map_err(|m| anyhow!(m))?;
            c.create_folder(&raw).await?;
            Ok(raw)
        })
    }

    fn rename_folder<'a>(
        &'a mut self,
        raw: &'a str,
        subfolders: &'a [String],
        name: &'a str,
    ) -> BoxFuture<'a, Result<(String, String)>> {
        Box::pin(async move {
            let c = self.c()?;
            let sep = c.separator(Some(raw)).await?;
            let to = imap::renamed_raw(raw, name, &sep).map_err(|m| anyhow!(m))?;
            c.rename_folder(raw, &to).await?;
            resubscribe(c, raw, &to, subfolders).await;
            Ok((to, sep))
        })
    }

    fn move_folder<'a>(
        &'a mut self,
        raw: &'a str,
        subfolders: &'a [String],
        to: Option<&'a str>,
        name: &'a str,
    ) -> BoxFuture<'a, Result<FolderMoved>> {
        Box::pin(async move {
            let c = self.c()?;
            let (sep, takes) = c.folder_room(to).await?;
            let target = imap::new_folder_raw(to, name, &sep).map_err(|m| anyhow!(m))?;
            if !takes {
                return Ok(FolderMoved::CantGoThere(anyhow!("{} takes no folders", to.unwrap_or("the top"))));
            }
            match c.rename_folder(raw, &target).await {
                Ok(()) => {
                    resubscribe(c, raw, &target, subfolders).await;
                    Ok(FolderMoved::Moved { raw: target, sep })
                }
                Err(e) if super::is_rejection(&e) => Ok(FolderMoved::CantGoThere(e)),
                Err(e) => Err(e),
            }
        })
    }

    fn delete_folder<'a>(&'a mut self, raw: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.delete_folder(raw).await })
    }

    fn holds_waiting<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let c = self.c()?;
            let mb = c.select(folder).await?;
            Ok(c.caps.uidplus && mb.permanent_flags.iter().any(|f| matches!(f, async_imap::types::Flag::MayCreate)))
        })
    }

    fn waiting<'a>(&'a mut self, folder: &'a str, message_id: &'a str) -> BoxFuture<'a, Result<Vec<Held>>> {
        Box::pin(async move {
            let found = self.c()?.waiting(folder, message_id).await?;
            Ok(found.into_iter().map(|(uid, marks, changed)| Held { at: Address::Uid(uid), marks, changed }).collect())
        })
    }

    fn put_waiting<'a>(&'a mut self, folder: &'a str, raw: &'a [u8], mark: &'a str) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async move {
            self.c()?.session.append(folder, Some(&format!("(\\Draft \\Seen {mark})")), None, raw).await?;
            Ok(None)
        })
    }

    fn mark_waiting<'a>(&'a mut self, folder: &'a str, held: &'a [Held], add: &'a [String], remove: &'a [String]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let at: Vec<(u32, Option<u64>)> = held.iter().map(|h| Ok((h.at.uid()?, h.changed))).collect::<Result<_>>()?;
            self.c()?.mark_waiting(folder, &at, add, remove).await
        })
    }

    fn remove_waiting<'a>(&'a mut self, folder: &'a str, trash: Option<&'a str>, held: &'a [Held]) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let at: Vec<u32> = held.iter().map(|h| h.at.uid()).collect::<Result<_>>()?;
            self.c()?.remove_waiting(folder, trash, &at).await?;
            Ok(true)
        })
    }

    fn has_message<'a>(&'a mut self, folder: &'a str, message_id: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move { Ok(!self.c()?.waiting(folder, message_id).await?.is_empty()) })
    }

    fn settings_folder(&mut self, make: bool) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(async move { self.c()?.settings_folder(make).await })
    }

    fn settings_listed<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<SettingsListed>> {
        Box::pin(async move {
            let (uidvalidity, uids) = self.c()?.settings_listed(folder).await?;
            Ok(SettingsListed { version: format!("{uidvalidity}:{uids:?}"), at: uids.into_iter().map(Address::Uid).collect() })
        })
    }

    fn add_settings<'a>(&'a mut self, folder: &'a str, raw: &'a [u8]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.add_settings(folder, raw).await })
    }

    fn remove_settings<'a>(&'a mut self, folder: &'a str, trash: Option<&'a str>, at: &'a [Address]) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.remove_settings(folder, trash, &uids(at)?).await })
    }

    fn move_all<'a>(&'a mut self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.move_all(from, to).await })
    }

    fn sync_step<'a>(&'a mut self, ctx: &'a FolderCtx<'a>) -> BoxFuture<'a, Result<Step>> {
        Box::pin(async move {
            let strategy = self.strategy.clone();
            let c = self.c()?;
            strategy.step(c, ctx).await
        })
    }

    fn fetch_messages<'a>(&'a mut self, folder: &'a str, at: &'a [Address], whole: bool) -> BoxFuture<'a, Result<Vec<Fetched>>> {
        Box::pin(async move {
            let uids = uids(at)?;
            let c = self.c()?;
            c.ensure_selected(folder).await?;
            // Body-only: messages without attachments come down whole in one FETCH; the rest
            // fetch just their text parts (grouped by identical part lists) and are rebuilt.
            // Some malformed BODYSTRUCTUREs make the parser wait forever for data that never
            // comes, so this step gets a short stall timeout; the caller retries such messages
            // with `whole`.
            let plans: HashMap<u32, Option<partial::Plan>> = if whole {
                HashMap::new()
            } else {
                let activity = c.activity.clone();
                imap::stall_timeout(&activity, Duration::from_secs(20), "reading BODYSTRUCTURE", c.fetch_plans(&uids))
                    .await
                    .map_err(|_| anyhow!("BODYSTRUCTURE response unreadable (stalled)"))??
                    .into_iter()
                    .collect()
            };
            let whole: Vec<u32> = uids.iter().copied().filter(|u| !matches!(plans.get(u), Some(Some(_)))).collect();
            let mut groups: HashMap<String, Vec<u32>> = HashMap::new();
            for (uid, plan) in &plans {
                if let Some(plan) = plan {
                    groups.entry(plan.fetch_items()).or_default().push(*uid);
                }
            }
            let mut fetched: Vec<Fetched> = c
                .fetch_bodies(&whole)
                .await?
                .into_iter()
                .map(|(uid, raw)| Fetched { at: Address::Uid(uid), raw, omitted: None })
                .collect();
            for (items, group) in groups {
                for f in c.fetch_items(&group, &items).await? {
                    let Some(uid) = f.uid else { continue };
                    let Some(Some(plan)) = plans.get(&uid) else { continue };
                    match partial::rebuild(plan, &imap::FetchSections(&f), uid) {
                        Some(raw) => {
                            fetched.push(Fetched { at: Address::Uid(uid), raw, omitted: Some(serde_json::to_string(&plan.omitted)?) })
                        }
                        None => tracing::debug!(uid, "could not rebuild partial message"),
                    }
                }
            }
            Ok(fetched)
        })
    }

    fn fetch_whole<'a>(&'a mut self, folder: &'a str, at: &'a [Address]) -> BoxFuture<'a, Result<Vec<(Address, Vec<u8>)>>> {
        Box::pin(async move {
            let uids = uids(at)?;
            let c = self.c()?;
            c.ensure_selected(folder).await?;
            Ok(c.fetch_bodies(&uids).await?.into_iter().map(|(uid, raw)| (Address::Uid(uid), raw)).collect())
        })
    }

    fn fetch_part<'a>(&'a mut self, folder: &'a str, at: &'a Address, req: &'a PartRequest) -> BoxFuture<'a, Result<Vec<u8>>> {
        Box::pin(async move {
            let uid = at.uid()?;
            let c = self.c()?;
            c.ensure_selected(folder).await?;
            c.fetch_omitted_part(uid, req.ordinal, req.section.as_deref(), req.encoding.as_deref()).await
        })
    }

    fn run_op<'a>(&'a mut self, op: &'a crate::actions::ServerOp) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.run_op(op).await })
    }

    fn add_whole<'a>(&'a mut self, folder: &'a str, raw: &'a [u8], flags: &'a str, date: i64, look_first: Option<&'a str>) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { self.c()?.add_whole(folder, raw, flags, date, look_first).await })
    }

    fn put_draft<'a>(&'a mut self, folder: &'a str, trash: Option<&'a str>, new: Option<(&'a str, &'a [u8])>, stale: &'a [String]) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async move { self.c()?.put_draft(folder, trash, new, stale).await.map(|()| None) })
    }

    fn open_folder<'a>(&'a mut self, folder: &'a str) -> BoxFuture<'a, Result<OpenFolder>> {
        Box::pin(async move {
            let c = self.c()?;
            let activity = c.activity.clone();
            let mb = guarded(&activity, "selecting the watched folder", c.select(folder)).await?;
            Ok(OpenFolder {
                exists: mb.exists,
                change_counter: mb.highest_modseq,
                // `\*` among its permanent flags.
                keywords: mb.permanent_flags.iter().any(|f| matches!(f, async_imap::types::Flag::MayCreate)),
            })
        })
    }

    fn watch<'a>(
        &'a mut self,
        stop: BoxFuture<'a, Result<()>>,
        watching: Box<dyn FnOnce() + Send + 'a>,
    ) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let Connection { session, caps, activity, selected } =
                self.conn.take().ok_or_else(|| imap::disconnected("the connection was lost while watching a folder".into()))?;
            let mut handle = session.idle();
            imap::stall_timeout(&activity, super::STALL_TIMEOUT, "starting IDLE", handle.init()).await??;
            watching();
            let (wait, stop_idle) = handle.wait_with_timeout(Duration::from_secs(25 * 60));
            let pushed = tokio::select! {
                r = wait => matches!(r?, async_imap::extensions::idle::IdleResponse::NewData(_)),
                r = stop => {
                    r?;
                    false
                }
            };
            drop(stop_idle);
            let session = imap::stall_timeout(&activity, super::STALL_TIMEOUT, "ending IDLE", handle.done()).await??;
            self.conn = Some(Connection { session, caps, selected, activity });
            Ok(pushed)
        })
    }
}

/// Subfolders keep their subscriptions under the new name.
async fn resubscribe(c: &mut Connection, from: &str, to: &str, subfolders: &[String]) {
    for sub in subfolders {
        if let Some(rest) = sub.strip_prefix(from) {
            c.resubscribe(sub, &format!("{to}{rest}")).await;
        }
    }
}

/// `cmd` under the stall timeout (see `sync::guarded!`).
async fn guarded<T, E: Into<anyhow::Error>>(
    activity: &Activity,
    what: &str,
    cmd: impl std::future::Future<Output = std::result::Result<T, E>>,
) -> Result<T> {
    imap::stall_timeout(activity, super::STALL_TIMEOUT, what, cmd).await.and_then(|r| r.map_err(Into::into))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loc(uid: u32, remote_id: Option<&str>) -> BodyLocation {
        BodyLocation { message_id: 1, folder_id: 2, raw_name: "INBOX".into(), uid, remote_id: remote_id.map(str::to_string), size: 10 }
    }

    #[test]
    fn a_message_is_addressed_the_way_its_service_finds_it() {
        assert_eq!(Address::of(&loc(7, None), AddressKind::Uid), Some(Address::Uid(7)));
        assert_eq!(Address::of(&loc(7, None), AddressKind::RemoteId), None);
        assert_eq!(Address::of(&loc(0, Some("AAMk1")), AddressKind::RemoteId), Some(Address::Remote("AAMk1".into())));
        assert_eq!(Address::of(&loc(0, Some("AAMk1")), AddressKind::Uid), None, "no UID: 0 isn't one");
        assert!(Address::Remote("AAMk1".into()).uid().is_err(), "IMAP can't fetch by a remote id");
        assert_eq!(Address::Uid(42).seed(), 42);
        assert_ne!(Address::Remote("AAMk1".into()).seed(), Address::Remote("AAMk2".into()).seed());
    }
}
