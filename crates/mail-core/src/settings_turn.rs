//! `Core`'s part of keeping the settings in step between the user's computers (#146; what's kept,
//! and what changed where, is `settings_sync`'s): each turn looks at what's on the mail server,
//! saves what was changed here, and takes on, or offers, what was changed on another computer.
//! The main window asks for the turns: a minute apart, and soon after a setting is changed
//! (`lib/settingsSync.ts`), as some of the settings are its own.

use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Map, Value};

use crate::Core;
use crate::model::Account;
use crate::settings_sync::{self, Change, Changes, Entries, Handed, Mode, Saved, State};
use crate::sync::service::Address;
use crate::sync::settings::{SettingsFolder, SettingsOp, SettingsRequest};

/// How often a save that isn't there yet is looked for, a turn apart, before it's made again.
const UNSEEN: u32 = 10;

/// What a turn leaves for the next.
#[derive(Default)]
pub(crate) struct Turn {
    account_id: Option<i64>,
    /// The folder as it was read (`SettingsFolder::version`), what its messages come to
    /// (`settings_sync::one_of`), and where each of them is. Only the app's own: what else is in
    /// there stays.
    version: Option<String>,
    kept: Option<Saved>,
    at: Vec<Address>,
    /// The computer that saved last before this one did, and when, to show.
    from: (Option<String>, i64),
    /// This computer's save that wasn't among what's there after it was added, and how often that
    /// was looked at. Until it is there, nothing more is saved: it would be one more message each
    /// time. Not for good (`UNSEEN`): the folder may have been deleted right after.
    unseen: Option<(String, u32)>,
    /// The options given to the window that it hasn't said it took.
    handed: Handed,
}

/// How the settings kept in step stand, and what a turn did.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSynced {
    /// The account whose mailbox keeps them. None: off.
    pub account: Option<String>,
    pub mode: Mode,
    /// When a turn last got through (ms since the epoch).
    pub checked: Option<i64>,
    /// Why the last one didn't.
    pub error: Option<String>,
    pub offer: Option<Offer>,
    /// Taken on in this turn, on another computer's `by`; the window's options among them are
    /// for it to take, and to say so in the next (null: not set).
    pub taken: Vec<Change>,
    pub by: Option<String>,
    pub options: Map<String, Value>,
    /// The user's answer was to what's there, and is done. (Else it changed meanwhile: `offer`.)
    pub answered: bool,
}

/// Settings changed on another computer, waiting for the user.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    /// Which question it is, for the answer (`settings_sync::question`).
    pub save: String,
    pub by: Option<String>,
    pub made: i64,
    /// This computer hasn't taken a side yet: these are all the settings that differ.
    pub joining: bool,
    pub changes: Vec<Change>,
}

/// The user's answer to an offer.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    /// The offer's.
    pub save: String,
    /// Use them; else this computer stays as it is.
    pub take: bool,
    /// Of the accounts new here, those to add.
    pub accounts: Vec<String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl Core {
    /// How they stand, without asking the server.
    pub fn settings_sync_state(&self) -> Result<SettingsSynced> {
        let state = self.store.settings_sync()?;
        let standing = self.settings_standing.lock().unwrap().clone();
        if standing.account != state.account {
            return Ok(SettingsSynced { account: state.account, mode: state.mode, ..Default::default() });
        }
        Ok(SettingsSynced { mode: state.mode, ..standing })
    }

    /// Keep the settings in step through the mailbox of `account` (its address; None: don't), and
    /// what to do with those changed on another computer.
    pub fn set_settings_sync(&self, account: Option<String>, mode: Mode) -> Result<()> {
        let mut state = self.store.settings_sync()?;
        if state.account != account {
            if let Some(email) = &account
                && !self.store.accounts()?.iter().any(|a| a.email == *email && a.shared_of.is_none())
            {
                bail!("There's no account {email} here to keep the settings in.");
            }
            state = State { account, ..Default::default() };
        }
        state.mode = mode;
        self.store.set_settings_sync(&state)
    }

    /// One turn. `ui` has every option the window knows (null where one isn't set); `took`, those
    /// it took of the ones the turn before gave it. A server that can't be reached is told in
    /// `SettingsSynced::error`: the next turn tries again.
    pub async fn settings_sync(&self, ui: Map<String, Value>, took: Vec<String>) -> Result<SettingsSynced> {
        self.settings_turn_with(ui, took, None).await
    }

    /// A turn with the user's answer to what the last one offered. Is it something else by now (it
    /// changed again meanwhile, there or here), that isn't answered by it: it's offered anew.
    pub async fn settings_sync_answer(&self, ui: Map<String, Value>, answer: Answer) -> Result<SettingsSynced> {
        let out = self.settings_turn_with(ui, Vec::new(), Some(&answer)).await?;
        match &out.error {
            Some(e) => bail!("{e}"),
            None => Ok(out),
        }
    }

    async fn settings_turn_with(&self, ui: Map<String, Value>, took: Vec<String>, answer: Option<&Answer>) -> Result<SettingsSynced> {
        let mut turn = self.settings_turn.lock().await;
        let mut state = self.store.settings_sync()?;
        let account = match &state.account {
            Some(email) => self.store.accounts()?.into_iter().find(|a| a.email == *email),
            None => None,
        };
        let Some(account) = account else {
            // Off, or its account was removed: off with it.
            if state.account.is_some() {
                self.store.set_settings_sync(&State { mode: state.mode, ..Default::default() })?;
            }
            *turn = Turn::default();
            let off = SettingsSynced { mode: state.mode, ..Default::default() };
            *self.settings_standing.lock().unwrap() = off.clone();
            return Ok(off);
        };
        if turn.account_id != Some(account.id) {
            *turn = Turn { account_id: Some(account.id), ..Default::default() };
        }
        let before = state.clone();
        state.options_taken(&std::mem::take(&mut turn.handed), &took);
        let mut out = SettingsSynced { account: state.account.clone(), mode: state.mode, ..Default::default() };
        let done = self.settings_turn_on(&account, &mut turn, &mut state, &ui, answer, &mut out).await;
        // What it got to is so, whatever went wrong after it. (Set otherwise meanwhile, it's
        // that which counts.)
        let now = self.store.settings_sync()?;
        if now.account == state.account && state != before {
            self.store.set_settings_sync(&State { mode: now.mode, ..state })?;
        }
        match done {
            Ok(()) => out.checked = Some(now_ms()),
            Err(e) => {
                let told = crate::imap::readable(&e);
                tracing::info!(account = account.email, "settings kept in step: {told}");
                turn.version = None;
                let last = self.settings_standing.lock().unwrap().clone();
                if last.account == out.account {
                    (out.checked, out.offer) = (last.checked, out.offer.or(last.offer));
                }
                out.error = Some(told);
            }
        }
        *self.settings_standing.lock().unwrap() = SettingsSynced { taken: Vec::new(), by: None, options: Map::new(), answered: false, ..out.clone() };
        Ok(out)
    }

    async fn settings_turn_on(
        &self,
        account: &Account,
        turn: &mut Turn,
        state: &mut State,
        ui: &Map<String, Value>,
        answer: Option<&Answer>,
        out: &mut SettingsSynced,
    ) -> Result<()> {
        state.note(&settings_sync::entries(&self.store, ui)?);
        self.settings_look(account, turn).await?;
        // (Again, when another computer saves between this one's look and its save.)
        let mut tries = 0;
        let (now, saved, kept) = loop {
            tries += 1;
            if tries > 5 {
                bail!("The settings kept for your computers keep changing: another computer is saving its own.");
            }
            if let Some(saved) = &turn.kept {
                state.found(saved);
                state.match_signatures(&self.store, &saved.entries)?;
            }
            let now = settings_sync::entries(&self.store, ui)?;
            let Some(saved) = turn.kept.clone() else {
                // None there: this computer's are the first.
                if !self.settings_put(account, turn, now.clone()).await? {
                    continue;
                }
                let Some(saved) = &turn.kept else { return Ok(()) };
                state.first(&now, saved);
                if state.mine.is_none() {
                    continue;
                }
                return Ok(());
            };
            let Some(next) = state.to_save(&now, &saved.entries) else {
                let kept = saved.entries.clone();
                break (now, saved, kept);
            };
            tracing::info!("settings changed here: saving them for the other computers");
            if !self.settings_put(account, turn, next.clone()).await? {
                continue;
            }
            state.saved(&now, &saved.entries, &next);
            // Changed again while that went out: the next turn saves it, before anything of the
            // others' is taken on over it.
            if settings_sync::entries(&self.store, ui)? != now {
                out.offer = self.settings_standing.lock().unwrap().offer.clone();
                return Ok(());
            }
            let kept = turn.kept.as_ref().map_or(next, |s| s.entries.clone());
            break (now, saved, kept);
        };
        let offered = state.offered(&now, &kept);
        let before = state.theirs.clone();
        let (mut taking, asked) = state.by_mode(offered, &now);
        let question = settings_sync::question(&asked, &now);
        let yes = answer.filter(|a| a.save == question && !asked.is_empty());
        // (Nothing left to ask by now: whichever the answer was, it's done.)
        out.answered = yes.is_some() || (answer.is_some() && asked.is_empty());
        if !taking.is_empty() {
            tracing::info!(by = saved.by, n = taking.len(), "settings changed on another computer: taking them on");
        }
        let mut dealt = taking.clone();
        if let Some(a) = yes {
            dealt.extend(asked.clone());
            if a.take {
                taking.extend(settings_sync::chosen(&asked, &a.accounts, &now));
            } else if before.is_none() {
                settings_sync::part_signatures(&self.store, &kept, |_, _| true)?;
            }
        } else if !asked.is_empty() {
            out.offer = Some(Offer {
                save: question,
                by: turn.from.0.clone(),
                made: turn.from.1,
                joining: before.is_none(),
                changes: settings_sync::shown(&asked, &now),
            });
        }
        if !dealt.is_empty() {
            self.settings_take(&taking, &now)?;
            let after = settings_sync::entries(&self.store, ui)?;
            if yes.is_some() {
                state.answered(&dealt, &after, &kept);
            } else {
                state.dealt_with(&dealt, &after, &kept);
                out.by = turn.from.0.clone();
            }
            turn.handed = state.options_handed(&taking, before.as_ref(), &kept);
            out.options = settings_sync::options(&taking);
            out.taken = settings_sync::shown(&taking, &now);
        }
        Ok(())
    }

    /// Take `changes` on in the core (the window takes its own options).
    fn settings_take(&self, changes: &Changes, now: &Entries) -> Result<()> {
        let (file, taking) = settings_sync::to_take(now, changes)?;
        if taking.rest || !taking.accounts.is_empty() {
            self.take_settings(&file, &taking)?;
        }
        Ok(())
    }

    /// Read what's in the folder, if it changed.
    async fn settings_look(&self, account: &Account, turn: &mut Turn) -> Result<()> {
        let folder = self.settings_op(account, SettingsOp::Look { known: turn.version.clone() }).await?;
        self.settings_read(account, turn, folder)
    }

    fn settings_read(&self, account: &Account, turn: &mut Turn, folder: SettingsFolder) -> Result<()> {
        let Some(messages) = folder.messages else { return Ok(()) };
        turn.version = None;
        let mut read = Vec::new();
        for (i, (at, raw)) in messages.iter().enumerate() {
            match Saved::read(raw) {
                Ok(Some(s)) => read.push((at.clone(), s)),
                Ok(None) => {}
                // (One that's there no more once the newest is taken: only that one matters.)
                Err(e) if i + 1 == messages.len() => return Err(e),
                Err(e) => tracing::debug!("older settings kept for the computers: {e:#}"),
            }
        }
        // (Not "none there", which would have this computer's put there as the first.)
        if read.is_empty() && folder.more {
            bail!("The folder \"{}\" of {} has other mail in it. Move that mail elsewhere, or delete it, so the settings can be kept there.", settings_sync::FOLDER, account.email);
        }
        // (Its own, from before it was started again: which one it was isn't known anymore.)
        let own = settings_sync::computer_name();
        if let Some((_, s)) = read.iter().rev().find(|(_, s)| own.is_none() || s.by != own) {
            turn.from = (s.by.clone(), s.made);
        } else if let Some((_, s)) = read.last().filter(|_| turn.from.1 == 0) {
            turn.from.1 = s.made;
        }
        turn.at = read.iter().map(|(at, _)| at.clone()).collect();
        turn.kept = settings_sync::one_of(read.into_iter().map(|(_, s)| s).collect());
        if let Some((save, looks)) = &mut turn.unseen
            && *looks < UNSEEN
            && !turn.kept.as_ref().is_some_and(|s| s.comes_from(save))
        {
            *looks += 1;
            bail!("The mail server of {} doesn't show the settings just saved there.", account.email);
        }
        turn.unseen = None;
        turn.version = Some(folder.version);
        Ok(())
    }

    /// Put `entries` in the folder instead of what was read from it, and read what's there then:
    /// another computer may have saved at the same moment, and what it changed counts too. False:
    /// it saved before, and only what's there now was read.
    async fn settings_put(&self, account: &Account, turn: &mut Turn, entries: Entries) -> Result<bool> {
        let next = Saved::new(entries, turn.kept.as_ref(), now_ms());
        let message = next.message(&account.email)?;
        let (replaces, known) = (turn.at.clone(), turn.version.clone().unwrap_or_default());
        let folder = self.settings_op(account, SettingsOp::Put { message, replaces, known }).await?;
        let added = folder.added;
        if added {
            turn.unseen = Some((next.save, 0));
        }
        self.settings_read(account, turn, folder)?;
        Ok(added)
    }

    async fn settings_op(&self, account: &Account, op: SettingsOp) -> Result<SettingsFolder> {
        let (reply, answer) = tokio::sync::oneshot::channel();
        match self.running.lock().unwrap().get(&account.id) {
            Some(s) => s.settings_op(SettingsRequest { op, reply }),
            None => bail!("{} isn't connected: sign in to it on its page in Settings.", account.email),
        }
        tokio::time::timeout(Duration::from_secs(90), answer)
            .await
            .map_err(|_| anyhow!("{}'s mail server didn't answer: no connection, or its sign-in is needed again.", account.email))?
            .context("the account stopped syncing")?
    }
}
