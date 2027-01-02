//! The folder on the mail server that keeps the settings in step (`settings_sync`): looking at
//! what's in it and replacing it, on the account's open connection.

use anyhow::{Result, bail};

use super::Shared;
use super::service::{Address, MailSession};
use crate::model::FolderRole;

pub enum SettingsOp {
    /// What's in the folder, unless it's as it was when it was `known` (`SettingsFolder::version`).
    Look { known: Option<String> },
    /// Add this message, then take those at `replaces` away; not when the folder isn't as it was
    /// `known` anymore: then it's a look (`SettingsFolder::added`), for the message to be made anew.
    Put { message: Vec<u8>, replaces: Vec<Address>, known: String },
}

pub struct SettingsRequest {
    pub op: SettingsOp,
    pub reply: tokio::sync::oneshot::Sender<Result<SettingsFolder>>,
}

/// What's in the folder.
#[derive(Debug, Default)]
pub struct SettingsFolder {
    /// Differs whenever what's in it does.
    pub version: String,
    /// Its messages, oldest first. None: as they were known.
    pub messages: Option<Vec<(Address, Vec<u8>)>>,
    /// There are more than these (`AT_MOST`).
    pub more: bool,
    /// The message was added.
    pub added: bool,
}

/// Its messages' addresses, oldest first, and what tells this state of the folder from another.
#[derive(Debug, Default)]
pub struct SettingsListed {
    pub version: String,
    pub at: Vec<Address>,
}

/// More than these are never there: each computer replaces what it read. Were there more (other
/// mail, put there by hand), the newest are read.
const AT_MOST: usize = 5;

pub(super) async fn run(shared: &Shared, c: &mut dyn MailSession, op: &SettingsOp) -> Result<SettingsFolder> {
    // Where it was found before: gone or renamed since, it's looked for again.
    let known = shared.settings_folder.lock().unwrap().clone();
    if let Some(folder) = known {
        let done = run_in(shared, c, &folder, op).await;
        let Err(e) = &done else { return done };
        *shared.settings_folder.lock().unwrap() = None;
        tracing::debug!("the settings' folder: {}; looking for it again", crate::imap::readable(e));
        if !super::answers(c).await {
            return done;
        }
    }
    let Some(folder) = c.settings_folder(matches!(op, SettingsOp::Put { .. })).await? else {
        return Ok(SettingsFolder { version: String::new(), messages: Some(Vec::new()), ..Default::default() });
    };
    let done = run_in(shared, c, &folder, op).await?;
    *shared.settings_folder.lock().unwrap() = Some(folder);
    Ok(done)
}

async fn run_in(shared: &Shared, c: &mut dyn MailSession, folder: &str, op: &SettingsOp) -> Result<SettingsFolder> {
    let mut listed = c.settings_listed(folder).await?;
    let mut added = false;
    let known = match op {
        SettingsOp::Look { known } => known.as_deref(),
        // (There was no folder: made now, it has a version.)
        SettingsOp::Put { known, .. } if listed.version != *known && !(known.is_empty() && listed.at.is_empty()) => None,
        SettingsOp::Put { message, replaces, .. } => {
            // The new one first: a connection lost between the two leaves both, never neither.
            c.add_settings(folder, message).await?;
            if !replaces.is_empty() {
                let trash = shared.store.folders(shared.account.id)?.into_iter().find(|f| f.role == Some(FolderRole::Trash)).map(|f| f.raw_name);
                // (Left there, it's an older one beside the new: taken away with the next.)
                if let Err(e) = c.remove_settings(folder, trash.as_deref(), replaces).await {
                    tracing::warn!("taking the settings saved before away: {}", crate::imap::readable(&e));
                }
            }
            added = true;
            listed = c.settings_listed(folder).await?;
            None
        }
    };
    if known == Some(listed.version.as_str()) {
        return Ok(SettingsFolder { version: listed.version, messages: None, ..Default::default() });
    }
    let at = listed.at.split_off(listed.at.len().saturating_sub(AT_MOST));
    let mut found = if at.is_empty() { Vec::new() } else { c.fetch_whole(folder, &at).await? };
    let mut messages = Vec::with_capacity(at.len());
    for a in at {
        // (Replaced by another computer just now. Never taken for none there: that's what makes a
        // computer put its own settings there as the first.)
        let Some(i) = found.iter().position(|(x, _)| *x == a) else { bail!("The settings kept for your computers changed while they were read.") };
        messages.push(found.swap_remove(i));
    }
    Ok(SettingsFolder { version: listed.version, messages: Some(messages), more: !listed.at.is_empty(), added })
}
