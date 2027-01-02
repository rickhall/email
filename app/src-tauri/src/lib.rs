//! Tauri shell: exposes the mail core to the UI as commands and forwards core events.
//! Commands are `async` so they run on the async runtime, not the main (UI) thread.
//! See `app/src/api-contract.md` for the contract.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use mail_core::model::*;
use mail_core::sort::{ListFilter, ListGroup, ListSort};
use mail_core::{Core, NewAccount, Secrets};
use serde::Serialize;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

mod clock;
mod default_mail;
#[cfg(target_os = "macos")]
mod dock;
#[cfg(desktop)]
mod drag_out;
mod log_files;
#[cfg(target_os = "macos")]
mod login_item;
#[cfg(target_os = "linux")]
mod login_portal;
mod mcp;
mod notify;
mod scroll_lift;
mod updater;
mod window_state;

type Res<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tauri::command]
async fn list_accounts(core: State<'_, Arc<Core>>) -> Res<Vec<Account>> {
    timed("list_accounts", || core.accounts()).map_err(err)
}

/// Args arrive as top-level camelCase keys (`displayName`, `imapHost`, ...).
#[tauri::command]
async fn add_account(
    core: State<'_, Arc<Core>>,
    email: String,
    password: String,
    display_name: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
) -> Res<Account> {
    core.add_account(NewAccount { email, password, display_name, imap_host, imap_port, smtp_host, smtp_port })
        .await
        .map_err(err)
}

#[tauri::command]
async fn list_folders(core: State<'_, Arc<Core>>, account_id: i64) -> Res<Vec<Folder>> {
    timed("list_folders", || core.folders(account_id)).map_err(err)
}

#[tauri::command]
async fn open_folder(core: State<'_, Arc<Core>>, folder_id: i64) -> Res<()> {
    core.open_folder(folder_id).map_err(err)
}

#[tauri::command]
async fn list_messages(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    offset: u32,
    limit: u32,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
) -> Res<MessagePage> {
    let filter = filter.unwrap_or_default();
    timed(format_args!("list_messages folder={folder_id} offset={offset} limit={limit}"), || core.list_messages_by(folder_id, sort.unwrap_or_default(), &filter, offset, limit)).map_err(err)
}

/// The groups the folder's list is shown in (see `Store::list_groups`).
#[tauri::command]
async fn list_groups(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    threaded: bool,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
    bounds: Vec<i64>,
) -> Res<Vec<ListGroup>> {
    let filter = filter.unwrap_or_default();
    timed(format_args!("list_groups folder={folder_id} threaded={threaded} bounds={}", bounds.len()), || core.list_groups(folder_id, threaded, sort.unwrap_or_default(), &filter, &bounds)).map_err(err)
}

/// `allow_remote` is enforced by the reader's iframe CSP; the core always returns the same
/// sanitized HTML. `ahead`: not opened yet, so nothing is downloaded for it and no window waits
/// (it isn't `timed`: what one does wait on goes first).
#[tauri::command]
async fn get_message(core: State<'_, Arc<Core>>, id: i64, allow_remote: Option<bool>, ahead: Option<bool>) -> Res<Option<MessageDetail>> {
    let _ = allow_remote;
    if ahead.unwrap_or(false) {
        return core.stored_message(id).map_err(err);
    }
    timed("get_message", || core.get_message(id)).map_err(err)
}

#[tauri::command]
async fn set_read(core: State<'_, Arc<Core>>, id: i64, read: bool) -> Res<()> {
    core.set_read(id, read).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountLogo {
    account_id: i64,
    data_url: String,
}

/// The accounts' own marker pictures.
#[tauri::command]
async fn account_logos(core: State<'_, Arc<Core>>) -> Res<Vec<AccountLogo>> {
    core.account_logos()
        .map(|v| v.into_iter().map(|(account_id, data_url)| AccountLogo { account_id, data_url }).collect())
        .map_err(err)
}

/// Set (data: URL) or take away (null) an account's marker picture.
#[tauri::command]
async fn set_account_logo(core: State<'_, Arc<Core>>, account_id: i64, data_url: Option<String>) -> Res<()> {
    core.set_account_logo(account_id, data_url.as_deref()).map_err(err)
}

/// Always load images from this message's sender; returns the address.
#[tauri::command]
async fn allow_remote_sender(core: State<'_, Arc<Core>>, id: i64) -> Res<String> {
    core.allow_remote_from_sender(id).map_err(err)
}

#[tauri::command]
async fn allow_remote_domain(core: State<'_, Arc<Core>>, id: i64) -> Res<String> {
    core.allow_remote_from_domain(id).map_err(err)
}

/// Unsubscribe from the list message `id` came from (#117), by a method it offers: the core
/// reads the address from the message itself. A page (`link`) opens in the browser.
#[tauri::command]
async fn unsubscribe(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    core: State<'_, Arc<Core>>,
    id: i64,
    method: UnsubscribeMethod,
) -> Res<UnsubscribeOutcome> {
    let outcome = core.unsubscribe(id, method).await.map_err(err)?;
    if let Some(url) = &outcome.link {
        open_link(&app, window.label(), url);
    }
    Ok(outcome)
}

/// Answer the invitation in message `id`: an email to its organizer, which Undo takes back for
/// `delay_secs`.
#[tauri::command]
async fn answer_invite(core: State<'_, Arc<Core>>, id: i64, answer: mail_core::invite::InviteAnswer, delay_secs: Option<u32>) -> Res<SendQueued> {
    core.answer_invite(id, answer, delay_secs).await.map_err(err)
}

/// How much of a list's mail is here, and read (the Unsubscribe button's tooltip).
#[tauri::command]
async fn unsubscribe_counts(core: State<'_, Arc<Core>>, id: i64) -> Res<ListCounts> {
    core.unsubscribe_counts(id).map_err(err)
}

/// Whether "Always load…" can cover everyone at a domain.
#[tauri::command]
async fn domain_rules(core: State<'_, Arc<Core>>) -> Res<bool> {
    core.domain_rules().map_err(err)
}

#[tauri::command]
async fn attachment_search(core: State<'_, Arc<Core>>) -> Res<bool> {
    core.attachment_search().map_err(err)
}

#[tauri::command]
async fn set_attachment_search(core: State<'_, Arc<Core>>, on: bool) -> Res<()> {
    core.set_attachment_search(on).map_err(err)
}

#[tauri::command]
async fn identities(core: State<'_, Arc<Core>>) -> Res<Vec<mail_core::identities::Identity>> {
    core.identities().map_err(err)
}

#[tauri::command]
async fn save_identity(core: State<'_, Arc<Core>>, identity: mail_core::identities::Identity) -> Res<i64> {
    core.save_identity(identity).map_err(err)
}

#[tauri::command]
async fn delete_identity(core: State<'_, Arc<Core>>, id: i64) -> Res<()> {
    core.delete_identity(id).map_err(err)
}

#[tauri::command]
async fn set_domain_rules(core: State<'_, Arc<Core>>, on: bool) -> Res<()> {
    core.set_domain_rules(on).map_err(err)
}

/// Whether a picture that only loads over plain http may be fetched that way.
#[tauri::command]
async fn http_pictures(core: State<'_, Arc<Core>>) -> Res<bool> {
    core.http_pictures().map_err(err)
}

#[tauri::command]
async fn set_http_pictures(core: State<'_, Arc<Core>>, on: bool) -> Res<()> {
    core.set_http_pictures(on).map_err(err)
}

/// The settings, with the window's options `ui`, in a file to attach: its path and what it holds (#94).
#[tauri::command]
async fn settings_file(core: State<'_, Arc<Core>>, ui: serde_json::Map<String, serde_json::Value>) -> Res<mail_core::SettingsSaved> {
    core.settings_file(ui).map_err(err)
}

/// Message `id`'s settings: what importing them would do, or why they can't be.
#[tauri::command]
async fn settings_offer(
    core: State<'_, Arc<Core>>,
    id: i64,
) -> Res<Option<mail_core::SettingsOffer>> {
    core.settings_offer(id).await.map_err(err)
}

#[tauri::command]
async fn settings_import(
    core: State<'_, Arc<Core>>,
    id: i64,
    accounts: Vec<String>,
    settings: bool,
) -> Res<mail_core::settings_file::Applied> {
    core.settings_import(id, accounts, settings).await.map_err(err)
}

/// How the settings kept in step with the user's other computers stand (#146).
#[tauri::command]
async fn settings_sync_state(core: State<'_, Arc<Core>>) -> Res<mail_core::settings_turn::SettingsSynced> {
    core.settings_sync_state().map_err(err)
}

#[tauri::command]
async fn set_settings_sync(core: State<'_, Arc<Core>>, account: Option<String>, mode: mail_core::settings_sync::Mode) -> Res<()> {
    core.set_settings_sync(account, mode).map_err(err)
}

/// A turn of it: `ui`, the window's options; `took`, those it took of the last turn's.
#[tauri::command]
async fn settings_sync(
    core: State<'_, Arc<Core>>,
    ui: serde_json::Map<String, serde_json::Value>,
    took: Vec<String>,
) -> Res<mail_core::settings_turn::SettingsSynced> {
    core.settings_sync(ui, took).await.map_err(err)
}

#[tauri::command]
async fn settings_sync_answer(
    core: State<'_, Arc<Core>>,
    ui: serde_json::Map<String, serde_json::Value>,
    answer: mail_core::settings_turn::Answer,
) -> Res<mail_core::settings_turn::SettingsSynced> {
    core.settings_sync_answer(ui, answer).await.map_err(err)
}

#[tauri::command]
async fn remote_senders(core: State<'_, Arc<Core>>, mail: bool) -> Res<Vec<mail_core::RemoteSender>> {
    core.remote_senders(mail).map_err(err)
}

#[tauri::command]
async fn set_remote_sender(core: State<'_, Arc<Core>>, addr: String, on: bool, added: Option<i64>) -> Res<()> {
    match added {
        // (Undo: as it was before it was taken off.)
        Some(added) if on => core.restore_remote_sender(&addr, added),
        _ => core.set_remote_sender(&addr, on),
    }
    .map_err(err)
}

#[tauri::command]
async fn set_allow_remote(core: State<'_, Arc<Core>>, id: i64, allow: bool) -> Res<()> {
    core.set_allow_remote(id, allow).map_err(err)
}

fn thread_scope(scope: Option<ConversationScope>, include_trash: Option<bool>) -> ThreadScope {
    ThreadScope {
        all_folders: scope == Some(ConversationScope::All),
        include_trash: include_trash.unwrap_or(false),
    }
}

#[tauri::command]
async fn list_threads(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    offset: u32,
    limit: u32,
    scope: Option<ConversationScope>,
    include_trash: Option<bool>,
    filter: Option<ListFilter>,
) -> Res<ThreadPage> {
    let filter = filter.unwrap_or_default();
    timed(format_args!("list_threads folder={folder_id} offset={offset} limit={limit}"), || core.list_threads(folder_id, thread_scope(scope, include_trash), &filter, offset, limit)).map_err(err)
}

#[tauri::command]
async fn get_thread(
    core: State<'_, Arc<Core>>,
    thread_id: i64,
    folder_id: i64,
    scope: Option<ConversationScope>,
    include_trash: Option<bool>,
) -> Res<ThreadView> {
    timed(format_args!("get_thread thread={thread_id} folder={folder_id}"), || core.thread_messages(thread_id, folder_id, thread_scope(scope, include_trash))).map_err(err)
}

/// The conversations shown as chats (#131), of one account or all; `extra`: those marked on
/// this computer (their server keeps no keywords).
#[tauri::command]
async fn list_chats(core: State<'_, Arc<Core>>, account_id: Option<i64>, extra: Vec<i64>, offset: u32, limit: u32) -> Res<ThreadPage> {
    timed(format_args!("list_chats account={account_id:?} extra={} offset={offset} limit={limit}", extra.len()), || core.list_chats(account_id, &extra, offset, limit)).map_err(err)
}

/// Show a conversation as a chat on every device, or not (`Core::set_chat`).
#[tauri::command]
async fn set_chat(core: State<'_, Arc<Core>>, thread_id: i64, on: bool) -> Res<()> {
    core.set_chat(thread_id, on).map_err(err)
}

/// The user's own name for a chat, kept on this computer; empty: its subject again.
#[tauri::command]
async fn set_chat_name(core: State<'_, Arc<Core>>, thread_id: i64, name: String) -> Res<()> {
    core.set_chat_name(thread_id, &name).map_err(err)
}

#[tauri::command]
async fn update_password(core: State<'_, Arc<Core>>, account_id: i64, password: String) -> Res<()> {
    core.update_password(account_id, password).await.map_err(err)
}

/// Settings › Accounts › Connection: the outgoing server, tried first (none: the usual one).
#[tauri::command]
async fn change_smtp_server(core: State<'_, Arc<Core>>, account_id: i64, host: Option<String>, port: Option<u16>) -> Res<()> {
    let server = host.filter(|h| !h.trim().is_empty()).map(|h| (h, port.unwrap_or(465)));
    core.change_smtp_server(account_id, server).await.map_err(err)
}

/// Messages and space per account: seconds on a cold disk, so off the async runtime.
#[tauri::command]
async fn account_storage(core: State<'_, Arc<Core>>) -> Res<Vec<AccountStorage>> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || core.account_storage()).await.map_err(|e| e.to_string())?.map_err(err)
}

/// Run a read the window waits on, over the connections kept for those (`store::for_window`),
/// logging it when slow (to see whether reads slow down over a long session). `wait_ms` is the
/// part spent waiting for a connection while other reads held them, `reads` how many times one
/// was taken; `what` names the command and, for the
/// common ones, its arguments (formatted only when logged).
fn timed<T>(what: impl std::fmt::Display, f: impl FnOnce() -> T) -> T {
    mail_core::store::take_read_wait();
    let started = std::time::Instant::now();
    let out = mail_core::store::for_window(f);
    let ms = started.elapsed().as_millis() as u64;
    let (wait, reads) = mail_core::store::take_read_wait();
    if ms > 200 {
        tracing::info!(ms, wait_ms = wait.as_millis() as u64, reads, "slow read: {what}");
    }
    out
}

/// Every 15 minutes, how much memory the app holds and for how long it has run: shows whether a
/// long session grows (`ps` works on Linux and macOS alike).
/// The web view's page process can end on its own (WebKit stops it when one of its checks fails,
/// or the system kills it for memory), and the window then stays blank for good, the app still
/// syncing behind it: its page is loaded again. At most three times a minute for a window, so a
/// page that ends as it loads doesn't go round for ever.
fn reload_after_page_ended(label: &str) -> bool {
    static ENDED: std::sync::Mutex<Vec<(String, std::time::Instant)>> = std::sync::Mutex::new(Vec::new());
    let now = std::time::Instant::now();
    let mut ended = ENDED.lock().unwrap_or_else(|e| e.into_inner());
    ended.retain(|(_, at)| now.duration_since(*at) < Duration::from_secs(60));
    if ended.iter().filter(|(l, _)| l == label).count() >= 3 {
        tracing::error!(window = label, "the page's process keeps ending; not loading it again");
        return false;
    }
    ended.push((label.to_string(), now));
    true
}

/// Linux: WebKitGTK says when the page's process has ended (see `reload_after_page_ended`).
/// (macOS: Tauri's `on_web_content_process_terminate`, in `run`.)
#[cfg(all(unix, not(target_os = "macos")))]
fn reload_when_page_ends(window: &tauri::WebviewWindow) {
    let label = window.label().to_string();
    let _ = window.with_webview(move |wv| {
        use webkit2gtk::WebViewExt;
        wv.inner().connect_web_process_terminated(move |view, reason| {
            tracing::warn!(window = %label, ?reason, "the page's process ended; loading the page again");
            if reload_after_page_ended(&label) {
                view.reload();
            }
        });
    });
}
#[cfg(not(all(unix, not(target_os = "macos"))))]
fn reload_when_page_ends(_window: &tauri::WebviewWindow) {}

async fn health_log() {
    let started = std::time::Instant::now();
    let mut tick = tokio::time::interval(Duration::from_secs(15 * 60));
    tick.tick().await; // the first tick is immediate
    loop {
        tick.tick().await;
        let rss_mb = std::process::Command::new("ps")
            .args(["-o", "rss=", "-p", &std::process::id().to_string()])
            .output()
            .ok()
            .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u64>().ok())
            .map(|kb| kb / 1024);
        tracing::info!(minutes = started.elapsed().as_secs() / 60, rss_mb, "health");
    }
}

/// A line from the window for the app log (e.g. slow screen updates).
#[tauri::command]
fn ui_log(message: String) {
    tracing::info!(target: "ui", "{message}");
}

#[tauri::command]
async fn attachment_counts(core: State<'_, Arc<Core>>) -> Res<Vec<AttachmentCounts>> {
    core.attachment_counts().map_err(err)
}

/// Remove an account's stored attachments (every one rewritten: a while on a large store), so
/// off the async runtime: the messages changed.
#[tauri::command]
async fn remove_attachments(core: State<'_, Arc<Core>>, account_id: i64) -> Res<u64> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || core.remove_attachments(account_id)).await.map_err(|e| e.to_string())?.map_err(err)
}

/// The databases' size and what compacting would give back.
#[tauri::command]
async fn disk_usage(core: State<'_, Arc<Core>>) -> Res<DiskUsage> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || core.disk_usage()).await.map_err(|e| e.to_string())?.map_err(err)
}

/// Compact the databases (minutes for a large mailbox; the window waits with it): bytes freed.
#[tauri::command]
async fn compact_storage(core: State<'_, Arc<Core>>) -> Res<u64> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || core.compact_storage()).await.map_err(|e| e.to_string())?.map_err(err)
}

#[tauri::command]
async fn set_display_name(core: State<'_, Arc<Core>>, account_id: i64, name: String) -> Res<()> {
    core.set_display_name(account_id, &name).map_err(err)
}

#[tauri::command]
async fn set_account_order(core: State<'_, Arc<Core>>, ids: Vec<i64>) -> Res<()> {
    core.set_account_order(&ids).map_err(err)
}

#[tauri::command]
async fn set_account_nickname(core: State<'_, Arc<Core>>, account_id: i64, nickname: Option<String>) -> Res<()> {
    core.set_account_nickname(account_id, nickname.as_deref()).map_err(err)
}

#[tauri::command]
async fn set_account_mark(core: State<'_, Arc<Core>>, account_id: i64, letter: Option<String>, color: Option<String>) -> Res<()> {
    core.set_account_mark(account_id, letter.as_deref(), color.as_deref()).map_err(err)
}

#[tauri::command]
async fn set_keep_attachments(core: State<'_, Arc<Core>>, account_id: i64, keep: bool) -> Res<()> {
    core.set_keep_attachments(account_id, keep).map_err(err)
}

#[tauri::command]
async fn set_account_notifications(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64, notifications: AccountNotifications) -> Res<()> {
    core.set_account_notifications(account_id, notifications).map_err(err)?;
    // Muted or left out, or not anymore: its unread mail counts or doesn't.
    recount(&app, &core);
    Ok(())
}

/// The number on the Dock icon again (macOS), after a change to what it counts.
fn recount(app: &tauri::AppHandle, core: &Arc<Core>) {
    #[cfg(target_os = "macos")]
    dock::refresh(app, core);
    #[cfg(not(target_os = "macos"))]
    let _ = (app, core);
}

/// Whose mail service an address is on (`gmail`, `outlook`, `imap`), or null if unknown.
#[tauri::command]
async fn detect_provider(core: State<'_, Arc<Core>>, email: String) -> Res<Option<Provider>> {
    Ok(core.detect_provider(&email).await)
}

/// Add a Microsoft account: sign in in the system browser (waits up to 5 minutes).
#[tauri::command]
async fn add_microsoft_account(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    login_hint: Option<String>,
    display_name: Option<String>,
) -> Res<Account> {
    let core = core.inner().clone();
    core.add_microsoft_account(login_hint, display_name, |url| open_sign_in(&app, &url)).await.map_err(err)
}

/// Sign a Microsoft account in again (its sign-in expired or was revoked).
#[tauri::command]
async fn microsoft_sign_in_again(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    let core = core.inner().clone();
    core.microsoft_sign_in_again(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)
}

/// Add a Gmail or Google Workspace account: sign in in the system browser, with the Google
/// client in Settings.
#[tauri::command]
async fn add_google_account(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    login_hint: Option<String>,
    display_name: Option<String>,
) -> Res<Account> {
    let core = core.inner().clone();
    core.add_google_account(login_hint, display_name, |url| open_sign_in(&app, &url)).await.map_err(err)
}

/// Sign a Gmail account in with Google: again (expired or revoked), or instead of its app password.
#[tauri::command]
async fn google_sign_in(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    let core = core.inner().clone();
    core.google_sign_in(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)
}

/// Tags and snooze for a Microsoft account through Microsoft Graph: a browser sign-in asking
/// for it (`Core::enable_graph`).
#[tauri::command]
async fn enable_graph(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    let core = core.inner().clone();
    core.enable_graph(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)
}

/// Add a shared mailbox, by its address, as an account of its own (`Core::add_shared_mailbox`).
#[tauri::command]
async fn add_shared_mailbox(core: State<'_, Arc<Core>>, account_id: i64, address: String) -> Res<Account> {
    core.add_shared_mailbox(account_id, &address).await.map_err(err)
}

/// A Microsoft account's mail through Microsoft Graph or IMAP, its shared mailboxes' with it
/// (`Core::set_mail_graph`).
#[tauri::command]
async fn set_mail_graph(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64, on: bool) -> Res<()> {
    let core = core.inner().clone();
    core.set_mail_graph(account_id, on, |url| open_sign_in(&app, &url)).await.map_err(err)
}

#[tauri::command]
async fn disable_graph(core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    core.disable_graph(account_id).map_err(err)
}

/// A message's whole source as text.
#[tauri::command]
async fn message_source(core: State<'_, Arc<Core>>, id: i64) -> Res<String> {
    core.message_source(id).await.map_err(err)
}

/// AI apps: what's allowed, and how an MCP client starts the bridge.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpStatus {
    settings: mail_core::mcp::Settings,
    /// The program an MCP client runs (with `--mcp`).
    command: String,
}

#[tauri::command]
fn mcp_status(state: State<'_, Arc<mcp::McpState>>) -> McpStatus {
    McpStatus {
        settings: state.settings(),
        command: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
    }
}

#[tauri::command]
fn set_mcp_settings(state: State<'_, Arc<mcp::McpState>>, settings: mail_core::mcp::Settings) -> Res<()> {
    state.set_settings(settings)
}

#[tauri::command]
fn mcp_log(state: State<'_, Arc<mcp::McpState>>) -> Vec<mcp::LogEntry> {
    state.log()
}

/// The user's answer to an AI app's question (delete, send).
#[tauri::command]
fn mcp_answer(state: State<'_, Arc<mcp::McpState>>, id: u64, allow: bool) {
    state.answer(id, allow);
}

/// Google Contacts: the OAuth client and the linked accounts.
#[tauri::command]
async fn google_status(core: State<'_, Arc<Core>>) -> Res<mail_core::GoogleStatus> {
    core.google_status().map_err(err)
}

/// The user's own Google OAuth client (null: forget it).
#[tauri::command]
async fn set_google_client(core: State<'_, Arc<Core>>, id: Option<String>, secret: Option<String>) -> Res<()> {
    let client = id.map(|id| mail_core::oauth::GoogleClient { id, secret: secret.unwrap_or_default() });
    core.set_google_client(client).map_err(err)
}

/// Connect an account to its Google contacts (browser sign-in), then sync them in.
#[tauri::command]
async fn google_connect(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<String> {
    let core = core.inner().clone();
    let email = core.google_connect(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)?;
    let _ = core.google_sync(account_id).await;
    Ok(email)
}

/// Connect a Microsoft account's Outlook contacts (browser sign-in), then a first sync.
#[tauri::command]
async fn outlook_contacts_connect(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    let core = core.inner().clone();
    core.outlook_connect(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)?;
    let _ = core.google_sync(account_id).await;
    Ok(())
}

/// Turn on searching a work account's company directory (browser sign-in).
#[tauri::command]
async fn directory_connect(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    core.directory_connect(account_id, |url| open_sign_in(&app, &url)).await.map_err(err)
}

#[tauri::command]
async fn directory_disconnect(core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    core.directory_disconnect(account_id);
    Ok(())
}

#[tauri::command]
async fn directory_search(core: State<'_, Arc<Core>>, account_id: i64, query: String, limit: usize) -> Res<Vec<mail_core::directory::Person>> {
    core.directory_search(account_id, &query, limit).await.map_err(|e| match e.downcast_ref::<mail_core::oauth::SignInNeeded>() {
        // (The page says this, in the user's language, with a button.)
        Some(why) if why.second_step() => "sign-in-needed:second-step".into(),
        Some(_) => "sign-in-needed".into(),
        None => err(e),
    })
}

#[tauri::command]
async fn google_disconnect(core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    core.google_disconnect(account_id).map_err(err)
}

/// A Google contact's details beyond what the address book edits (photo, title, addresses,
/// birthday…); null for one kept only here.
#[tauri::command]
async fn contact_details(core: State<'_, Arc<Core>>, card_id: i64) -> Res<Option<mail_core::gcontacts::Details>> {
    core.inner().clone().contact_details(card_id).await.map_err(err)
}

/// Choose a contact's picture (a JPEG as a data: URL; null: none).
#[tauri::command]
async fn set_card_photo(core: State<'_, Arc<Core>>, card_id: i64, data_url: Option<String>) -> Res<()> {
    core.set_card_photo(card_id, data_url.as_deref()).map_err(err)
}

/// Sync one account's Google contacts (null: all); whether anything changed here.
#[tauri::command]
async fn google_sync(core: State<'_, Arc<Core>>, account_id: Option<i64>) -> Res<bool> {
    let core = core.inner().clone();
    match account_id {
        Some(id) => core.google_sync(id).await.map(|r| r.any()).map_err(err),
        None => Ok(core.google_sync_all().await),
    }
}

/// Stop waiting for a browser sign-in.
#[tauri::command]
fn cancel_sign_in(core: State<'_, Arc<Core>>) {
    core.cancel_sign_in();
}

/// A link clicked in window `from`, opened in the browser. On Linux through GTK, which asks the
/// desktop for an activation token for the click and gives it to the browser: under Wayland
/// that lets a browser already open on another virtual desktop come forward with the page (the
/// opener plugin starts xdg-open without one). Elsewhere, and if GTK can't, the opener plugin.
fn open_link(app: &tauri::AppHandle, from: &str, url: &str) {
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(w) = app.get_webview_window(from) {
        let (app, url) = (app.clone(), url.to_string());
        let queued = w.clone().run_on_main_thread(move || {
            let shown = w.gtk_window().map_err(|e| e.to_string()).and_then(|gw| {
                gtk::show_uri_on_window(Some(&gw), &url, gtk::current_event_time()).map_err(|e| e.to_string())
            });
            if let Err(e) = shown {
                tracing::info!("opening a link through GTK: {e}; through the opener instead");
                if let Err(e) = app.opener().open_url(&url, None::<&str>) {
                    tracing::warn!("opening a link: {e}");
                }
            }
        });
        if queued.is_ok() {
            return;
        }
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    let _ = from;
    if let Err(e) = app.opener().open_url(url, None::<&str>) {
        tracing::warn!("opening a link: {e}");
    }
}

/// A sign-in page, opened as a link is, from the window in use: it was just asked for there.
fn open_sign_in(app: &tauri::AppHandle, url: &str) {
    let from = app.webview_windows().into_iter().find(|(_, w)| w.is_focused().unwrap_or(false)).map(|(label, _)| label);
    open_link(app, from.as_deref().unwrap_or("main"), url);
}

#[tauri::command]
async fn search_messages(
    core: State<'_, Arc<Core>>,
    account_id: Option<i64>,
    folder_id: Option<i64>,
    query: String,
    offset: u32,
    limit: u32,
    fields: Option<Vec<String>>,
    filter: Option<ListFilter>,
    sort: Option<ListSort>,
) -> Res<MessagePage> {
    let fields: Vec<&str> = fields.iter().flatten().map(String::as_str).collect();
    let filter = filter.unwrap_or_default();
    let sort = sort.unwrap_or_default();
    timed("search", || core.search_with(account_id, folder_id, &query, &fields, &filter, sort, offset, limit)).map_err(err)
}

/// Where a message is among a search's results (None: not one of them).
#[tauri::command]
async fn search_index_of(
    core: State<'_, Arc<Core>>,
    account_id: Option<i64>,
    folder_id: Option<i64>,
    query: String,
    fields: Option<Vec<String>>,
    filter: Option<ListFilter>,
    sort: Option<ListSort>,
    id: i64,
) -> Res<Option<u32>> {
    let fields: Vec<&str> = fields.iter().flatten().map(String::as_str).collect();
    let filter = filter.unwrap_or_default();
    let sort = sort.unwrap_or_default();
    timed("search_index_of", || core.search_index_of_with(account_id, folder_id, &query, &fields, &filter, sort, id)).map_err(err)
}

/// The ids of a search's results from `offset` (at most `limit`), as its pages order them.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn search_ids(
    core: State<'_, Arc<Core>>,
    account_id: Option<i64>,
    folder_id: Option<i64>,
    query: String,
    fields: Option<Vec<String>>,
    filter: Option<ListFilter>,
    sort: Option<ListSort>,
    offset: u32,
    limit: u32,
) -> Res<Vec<i64>> {
    let fields: Vec<&str> = fields.iter().flatten().map(String::as_str).collect();
    let filter = filter.unwrap_or_default();
    let sort = sort.unwrap_or_default();
    timed("search_ids", || core.search_ids(account_id, folder_id, &query, &fields, &filter, sort, offset, limit)).map_err(err)
}

/// A search's groups, as list_groups gives a folder's: in the results' order (`sort`), the count
/// in each date period `bounds` marks, or per sender, recipient or size range.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn search_groups(
    core: State<'_, Arc<Core>>,
    account_id: Option<i64>,
    folder_id: Option<i64>,
    query: String,
    fields: Option<Vec<String>>,
    filter: Option<ListFilter>,
    sort: Option<ListSort>,
    bounds: Vec<i64>,
) -> Res<Vec<ListGroup>> {
    let fields: Vec<&str> = fields.iter().flatten().map(String::as_str).collect();
    let filter = filter.unwrap_or_default();
    let sort = sort.unwrap_or_default();
    timed("search_groups", || core.search_groups(account_id, folder_id, &query, &fields, &filter, sort, &bounds)).map_err(err)
}

/// The folder each search result shows in: [message, folder] pairs.
#[tauri::command]
async fn result_folders(core: State<'_, Arc<Core>>, ids: Vec<i64>, folder_id: Option<i64>) -> Res<Vec<(i64, i64)>> {
    core.result_folders(&ids, folder_id).map_err(err)
}

#[tauri::command]
async fn message_in_folder(core: State<'_, Arc<Core>>, id: i64, folder_id: Option<i64>) -> Res<bool> {
    timed("message_in_folder", || core.message_in_folder(id, folder_id)).map_err(err)
}

/// Where opened attachments are written before handing them to the default app. Cleared at
/// startup; files there are never marked executable.
fn opened_attachments_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_cache_dir().map(|d| d.join("attachments")).map_err(|e| e.to_string())
}

/// Create the folder for opened attachments, private to the user (no one else on a shared
/// computer can read them, whatever the folders above allow).
fn make_opened_attachments_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = opened_attachments_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

/// Mark a file written from an email as downloaded from the internet, as browsers do: on
/// Windows, the Mark of the Web (a `Zone.Identifier` stream; Office then opens it in Protected
/// View, and Windows warns before running a program); on macOS, the quarantine flag (Gatekeeper
/// checks it before it runs). Linux has no such mark. A failure only means no mark.
fn mark_downloaded(path: &std::path::Path) {
    #[cfg(target_os = "windows")]
    {
        let mut stream = path.as_os_str().to_os_string();
        stream.push(":Zone.Identifier");
        if let Err(e) = std::fs::write(&stream, "[ZoneTransfer]\r\nZoneId=3\r\n") {
            tracing::warn!("marking {} as downloaded: {e}", path.display());
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        // flags;time;agent;event id: 0083 = downloaded, quarantined (as Mail sets it)
        let value = format!("0083;{secs:08x};Email;");
        let (Ok(file), Ok(name)) = (std::ffi::CString::new(path.as_os_str().as_bytes()), std::ffi::CString::new("com.apple.quarantine")) else {
            return;
        };
        // SAFETY: both strings are NUL-terminated and live through the call; the value is
        // passed with its length.
        let r = unsafe { libc::setxattr(file.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0) };
        if r != 0 {
            tracing::warn!("marking {} as downloaded: {}", path.display(), std::io::Error::last_os_error());
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = path;
}

/// Which attachments of a message have one of the search's words in their text.
#[tauri::command]
async fn attachment_matches(core: State<'_, Arc<Core>>, message_id: i64, words: Vec<String>) -> Res<Vec<usize>> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || core.attachment_matches(message_id, &words)).await.map_err(|e| e.to_string())?.map_err(err)
}

#[tauri::command]
async fn open_attachment(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    message_id: i64,
    index: usize,
) -> Res<()> {
    let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
    if !mail_core::mime::is_openable(&name) {
        return Err("This file type can't be opened directly. Save it, and open it yourself only if you trust it.".into());
    }
    // A message (one forwarded as an attachment): here, in a window of its own. One that can't be
    // read goes to the system's own program for it, like any other file.
    #[cfg(desktop)]
    if is_message_file(&name)
        && let Ok(id) = core.open_file_message(&data)
    {
        return open_file_window(&app, id, &name);
    }
    let dir = make_opened_attachments_dir(&app)?.join(format!("{message_id}-{index}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(mail_core::mime::safe_file_name(&name));
    std::fs::write(&path, &data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    mark_downloaded(&path);
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| format!("Couldn't open {name}: {e}"))
}

/// An attachment dragged out of its message with the mouse, to a folder or another program (or a
/// message being written): as a file of its own, which what it's dropped on copies. False when the
/// button was let go before there was a file to drag (it had to be downloaded).
#[cfg(desktop)]
#[tauri::command]
async fn drag_attachment(app: tauri::AppHandle, window: tauri::WebviewWindow, core: State<'_, Arc<Core>>, message_id: i64, index: usize) -> Res<bool> {
    let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
    // (Apart from the one opened, which may have been changed there.)
    let dir = make_opened_attachments_dir(&app)?.join(format!("{message_id}-{index}-dragged"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(mail_core::mime::safe_file_name(&name));
    std::fs::write(&path, &data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    mark_downloaded(&path);
    drag_out::start(&window, path).await.map_err(|e| format!("Couldn't drag {name}: {e}"))
}
#[cfg(mobile)]
#[tauri::command]
async fn drag_attachment() -> Res<bool> {
    Ok(false)
}

/// A server draft's attachments as files of their own (in the app's data folder, which isn't
/// cleaned up like the cache), for the draft opened from it here: they're still there to send
/// once the server's copy has gone to Trash. Returns their paths, in order.
#[tauri::command]
async fn draft_attachment_files(app: tauri::AppHandle, core: State<'_, Arc<Core>>, message_id: i64) -> Res<Vec<String>> {
    let (count, _subject) = core.attachment_summary(message_id).map_err(err)?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("draft-files")
        .join(format!("{message_id}-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut paths = Vec::with_capacity(count);
    for index in 0..count {
        let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
        paths.push(write_unique(&dir, &name, &data)?.to_string_lossy().into_owned());
    }
    Ok(paths)
}

/// Save to the Downloads folder without overwriting: `name (1).ext`, `name (2).ext`, ...
#[tauri::command]
async fn save_attachment(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    message_id: i64,
    index: usize,
) -> Res<String> {
    let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
    let path = write_unique(&downloads_dir(&app)?, &name, &data)?;
    mark_downloaded(&path);
    Ok(path.to_string_lossy().into_owned())
}

/// Save As…: the system's save dialog (starting in Downloads, with the attachment's name), then
/// write it there. None when the dialog is cancelled. The dialog asks before replacing a file.
#[tauri::command]
async fn save_attachment_as(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    message_id: i64,
    index: usize,
) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
    let mut dialog = app.dialog().file().set_file_name(mail_core::mime::safe_file_name(&name));
    if let Ok(dir) = downloads_dir(&app) {
        dialog = dialog.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(chosen) = rx.await.map_err(|e| e.to_string())? else { return Ok(None) };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, &data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    mark_downloaded(&path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// A message saved whole where the user chooses (Save message as…), as an `.eml` with all its
/// headers and attachments: what other mail programs open. `kind` says what that is, in the
/// dialog. None when it's canceled.
#[tauri::command]
async fn save_message_as(app: tauri::AppHandle, core: State<'_, Arc<Core>>, id: i64, kind: String) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let name = core.message_file_name(id).map_err(err)?;
    // Got while the dialog is up: one kept here without its attachments is downloaded first.
    let core = core.inner().clone();
    let whole = tauri::async_runtime::spawn(async move { core.whole_message(id).await });
    // (With the type, a name typed without `.eml` gets it.)
    let mut dialog = app.dialog().file().set_file_name(&name).add_filter(kind, &["eml"]);
    if let Ok(dir) = downloads_dir(&app) {
        dialog = dialog.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(chosen) = rx.await.map_err(|e| e.to_string())? else {
        whole.abort();
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    let (data, _) = whole.await.map_err(|e| e.to_string())?.map_err(|e| format!("Couldn't download the message to save it: {e:#}"))?;
    std::fs::write(&path, &data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    mark_downloaded(&path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// A picture in a message, saved where the user chooses (right-click › Save image as…): `src`
/// is the address it's shown from (`icons::picture_to_save`), `name` a name to start from.
/// Returns the path written, or None if the dialog was cancelled.
#[tauri::command]
async fn save_image_as(app: tauri::AppHandle, src: String, name: String) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let picture = mail_core::icons::picture_to_save(&src).await.map_err(|e| format!("Couldn't get the picture: {e:#}"))?;
    let ext = match picture.mime.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "image/bmp" => "bmp",
        _ => "img",
    };
    // The name it had, with the extension its content calls for.
    let base = mail_core::mime::safe_file_name(&name);
    let stem = base.rsplit_once('.').map_or(base.as_str(), |(s, _)| s).trim();
    let file = format!("{}.{ext}", if stem.is_empty() { "image" } else { stem });
    let mut dialog = app.dialog().file().set_file_name(file);
    if let Ok(dir) = downloads_dir(&app) {
        dialog = dialog.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(chosen) = rx.await.map_err(|e| e.to_string())? else { return Ok(None) };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, &picture.data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    mark_downloaded(&path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// A picture in a message as a `data:` URL, by the address it's shown from (as
/// `save_image_as` gets it): for Copy image, which puts it on the clipboard as PNG.
#[tauri::command]
async fn image_data(src: String) -> Res<String> {
    let picture = mail_core::icons::picture_to_save(&src).await.map_err(|e| format!("Couldn't get the picture: {e:#}"))?;
    Ok(picture.data_url())
}

/// Write `data` as `name` in `dir` without overwriting: `name (1).ext`, `name (2).ext`, ...
fn write_unique(dir: &std::path::Path, name: &str, data: &[u8]) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    let safe = mail_core::mime::safe_file_name(name);
    let (stem, ext) = match safe.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (safe.clone(), String::new()),
    };
    for n in 0..1000 {
        let candidate = if n == 0 { safe.clone() } else { format!("{stem} ({n}){ext}") };
        let path = dir.join(&candidate);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                f.write_all(data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Couldn't save {}: {e}", path.display())),
        }
    }
    Err(format!("Couldn't find a free file name for {name}."))
}

fn downloads_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|e| format!("No Downloads folder: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Save every attachment directly in Downloads (`name (1).ext` if taken); returns the paths.
#[tauri::command]
async fn save_all_attachments(app: tauri::AppHandle, core: State<'_, Arc<Core>>, message_id: i64) -> Res<Vec<String>> {
    let (count, _subject) = core.attachment_summary(message_id).map_err(err)?;
    if count == 0 {
        return Err("This message has no attachments.".into());
    }
    let downloads = downloads_dir(&app)?;
    let mut paths = Vec::with_capacity(count);
    for index in 0..count {
        let (name, _mime, data) = core.attachment(message_id, index).await.map_err(err)?;
        let path = write_unique(&downloads, &name, &data)?;
        mark_downloaded(&path);
        paths.push(path.to_string_lossy().into_owned());
    }
    Ok(paths)
}

/// Show a saved or opened attachment in the file manager (only files this app wrote).
#[tauri::command]
async fn reveal_path(app: tauri::AppHandle, path: String) -> Res<()> {
    let p = std::path::PathBuf::from(&path);
    let allowed = [app.path().download_dir().ok(), app.path().home_dir().ok(), opened_attachments_dir(&app).ok()];
    if !(p.is_file() || p.is_dir()) || !allowed.iter().flatten().any(|d| p.starts_with(d)) {
        return Err("That file isn't available.".into());
    }
    app.opener().reveal_item_in_dir(&p).map_err(|e| e.to_string())
}

#[tauri::command]
async fn apply_action(
    core: State<'_, Arc<Core>>,
    action: mail_core::actions::Action,
    message_ids: Vec<i64>,
    folder_id: i64,
) -> Res<ActionResult> {
    core.apply_action(action, &message_ids, folder_id).map_err(err)
}

/// Move to a folder of another account (#107): added there first, then taken out here.
#[tauri::command]
async fn move_to_account(core: State<'_, Arc<Core>>, message_ids: Vec<i64>, folder_id: i64, target_folder_id: i64) -> Res<ActionResult> {
    core.move_to_account(&message_ids, folder_id, target_folder_id).await.map_err(err)
}

/// Copy to a folder of another account (#107): added there, nothing taken out here.
#[tauri::command]
async fn copy_to_account(core: State<'_, Arc<Core>>, message_ids: Vec<i64>, folder_id: i64, target_folder_id: i64) -> Res<ActionResult> {
    core.copy_to_account(&message_ids, folder_id, target_folder_id).await.map_err(err)
}

/// The list's row ids from `offset` (⇧-click ranges, Select All).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn list_item_ids(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    threaded: bool,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
    offset: u32,
    limit: u32,
) -> Res<Vec<i64>> {
    let filter = filter.unwrap_or_default();
    timed("list_item_ids", || core.list_item_ids(folder_id, threaded, sort.unwrap_or_default(), &filter, offset, limit)).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderCount {
    folder_id: i64,
    count: u32,
}

/// A sender's picture (data: URL) from their domain, kept or looked up now; null: none.
/// `vouched`: the message's From domain is vouched for, or it's no message (a contact): a
/// domain's picture only then (see `Core::sender_icon`). Not given: not vouched.
#[tauri::command]
async fn sender_icon(
    core: State<'_, Arc<Core>>,
    addr: String,
    scope: Option<mail_core::icons::PictureScope>,
    vouched: Option<bool>,
) -> Res<Option<String>> {
    core.sender_icon(&addr, scope.unwrap_or(mail_core::icons::PictureScope::Known), vouched.unwrap_or(false)).await.map_err(err)
}

/// Where these messages' senders' mail is kept, most first (the Move list's order).
#[tauri::command]
async fn sender_folders(core: State<'_, Arc<Core>>, message_ids: Vec<i64>) -> Res<Vec<FolderCount>> {
    timed("sender_folders", || core.sender_folders(&message_ids))
        .map(|v| v.into_iter().map(|(folder_id, count)| FolderCount { folder_id, count }).collect())
        .map_err(err)
}

/// The messages behind several picked rows, with their state.
#[tauri::command]
async fn selection_info(core: State<'_, Arc<Core>>, folder_id: i64, items: Vec<i64>, threaded: bool) -> Res<SelectionInfo> {
    timed("selection_info", || core.selection_info(folder_id, &items, threaded)).map_err(err)
}

/// Mark every message in the folder read; returns how many were unread.
#[tauri::command]
async fn mark_folder_read(core: State<'_, Arc<Core>>, folder_id: i64) -> Res<usize> {
    core.mark_folder_read(folder_id).map_err(err)
}

/// Delete everything in Trash or Spam for good (after the undo window).
#[tauri::command]
async fn empty_folder(core: State<'_, Arc<Core>>, folder_id: i64) -> Res<FolderEmptied> {
    core.empty_folder(folder_id).map_err(err)
}

/// Make a folder: under `parent_id`, or at the top of the account. Its id.
#[tauri::command]
async fn create_folder(core: State<'_, Arc<Core>>, account_id: i64, parent_id: Option<i64>, name: String) -> Res<i64> {
    core.create_folder(account_id, parent_id, &name).await.map_err(err)
}

/// Delete a folder and its subfolders, unless the server has more than `seen` messages in them
/// (then `deleted: false` and their count, to warn about).
#[tauri::command]
async fn delete_folder(core: State<'_, Arc<Core>>, folder_id: i64, seen: u32) -> Res<mail_core::FolderDeleted> {
    core.delete_folder(folder_id, seen).await.map_err(err)
}

/// Move a folder (its subfolders along) under `parent_id` (null: at the top) as `name`: one
/// deleted into Trash, back where it was (Undo). It keeps its id.
#[tauri::command]
async fn move_folder(core: State<'_, Arc<Core>>, folder_id: i64, parent_id: Option<i64>, name: String) -> Res<()> {
    core.move_folder(folder_id, parent_id, &name).await.map_err(err)
}

/// Rename a folder (its subfolders move along); it keeps its id.
#[tauri::command]
async fn rename_folder(core: State<'_, Arc<Core>>, folder_id: i64, name: String) -> Res<()> {
    core.rename_folder(folder_id, &name).await.map_err(err)
}

/// Per account, the changes waiting to be sent (the sidebar's status shows them).
#[tauri::command]
async fn pending_actions(core: State<'_, Arc<Core>>) -> Res<Vec<mail_core::PendingActions>> {
    core.pending_actions().map_err(err)
}

#[tauri::command]
async fn undo_action(core: State<'_, Arc<Core>>, op_id: i64) -> Res<()> {
    core.undo_action(op_id).map_err(err)
}

#[tauri::command]
async fn index_of(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    id: i64,
    threaded: bool,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
) -> Res<Option<u32>> {
    let filter = filter.unwrap_or_default();
    timed("index_of", || core.index_of(folder_id, id, threaded, sort.unwrap_or_default(), &filter)).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Located {
    id: i64,
    index: u32,
}

#[tauri::command]
async fn locate_message(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    message_id: i64,
    threaded: bool,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
) -> Res<Option<Located>> {
    let filter = filter.unwrap_or_default();
    timed("locate_message", || core.locate_message(folder_id, message_id, threaded, sort.unwrap_or_default(), &filter))
        .map(|l| l.map(|(id, index)| Located { id, index }))
        .map_err(err)
}

#[tauri::command]
async fn next_unread(
    core: State<'_, Arc<Core>>,
    folder_id: i64,
    after: Option<i64>,
    threaded: bool,
    back: bool,
    sort: Option<ListSort>,
    filter: Option<ListFilter>,
) -> Res<Option<NextUnread>> {
    core.next_unread(folder_id, after, threaded, back, sort.unwrap_or_default(), &filter.unwrap_or_default()).map_err(err)
}

#[tauri::command]
async fn list_tags(core: State<'_, Arc<Core>>) -> Res<Vec<mail_core::tags::TagDef>> {
    timed("list_tags", || core.tags()).map_err(err)
}

/// Create (keyword omitted) or update a tag definition; returns its keyword.
#[tauri::command]
async fn set_tag(core: State<'_, Arc<Core>>, keyword: Option<String>, name: String, color: String) -> Res<String> {
    core.set_tag(keyword.as_deref(), &name, &color).map_err(err)
}

#[tauri::command]
async fn delete_tag(core: State<'_, Arc<Core>>, keyword: String) -> Res<()> {
    core.delete_tag(&keyword).map_err(err)
}

/// Everything from a sender, newest first (the sender pane): the sender of `message_id`, or
/// `addr` in `account_id`.
#[tauri::command]
async fn sender_messages(
    core: State<'_, Arc<Core>>,
    message_id: Option<i64>,
    account_id: Option<i64>,
    addr: Option<String>,
    offset: u32,
    limit: u32,
) -> Res<Option<SenderPage>> {
    timed("sender_messages", || match (message_id, account_id, addr) {
        (Some(id), _, _) => core.sender_messages(id, offset, limit),
        (None, Some(a), Some(addr)) => core.messages_from(a, &addr, offset, limit).map(Some),
        _ => Ok(None),
    })
    .map_err(err)
}

// ---- writing help (Claude, with the user's own API key; see mail_core::ai)

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AiStatus {
    configured: bool,
    models: Vec<&'static str>,
    default_model: &'static str,
}

#[tauri::command]
async fn ai_status(core: State<'_, Arc<Core>>) -> Res<AiStatus> {
    Ok(AiStatus { configured: core.ai_configured(), models: mail_core::ai::MODELS.to_vec(), default_model: mail_core::ai::DEFAULT_MODEL })
}

/// Keep the API key in the keychain (empty or null: forget it).
#[tauri::command]
async fn ai_set_key(core: State<'_, Arc<Core>>, key: Option<String>) -> Res<()> {
    core.set_ai_key(key.as_deref()).map_err(err)
}

/// Writing tasks under way, by the id their window gave them: how to stop each.
#[derive(Default)]
struct AiRuns(std::sync::Mutex<std::collections::HashMap<u64, tokio::sync::watch::Sender<bool>>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AiText<'a> {
    request_id: u64,
    text: &'a str,
}

/// Run a writing task: its text comes as `ai-text` events ({requestId, text}) as it's written;
/// the answer is how it ended.
#[tauri::command]
async fn ai_run(
    app: tauri::AppHandle,
    core: State<'_, Arc<Core>>,
    runs: State<'_, AiRuns>,
    request_id: u64,
    model: String,
    task: mail_core::ai::Task,
    request: mail_core::ai::Request,
) -> Res<mail_core::ai::Outcome> {
    let (tx, rx) = tokio::sync::watch::channel(false);
    runs.0.lock().unwrap().insert(request_id, tx);
    let result = core
        .ai_run(&model, &task, &request, rx, |text| {
            let _ = app.emit("ai-text", AiText { request_id, text });
        })
        .await;
    runs.0.lock().unwrap().remove(&request_id);
    result.map_err(err)
}

#[tauri::command]
async fn ai_cancel(runs: State<'_, AiRuns>, request_id: u64) -> Res<()> {
    if let Some(tx) = runs.0.lock().unwrap().remove(&request_id) {
        let _ = tx.send(true);
    }
    Ok(())
}

#[tauri::command]
async fn list_cards(core: State<'_, Arc<Core>>) -> Res<Vec<mail_core::addressbook::Card>> {
    core.cards().map_err(err)
}

/// Save a contact (new when its id is 0); returns its id.
#[tauri::command]
async fn save_card(core: State<'_, Arc<Core>>, card: mail_core::addressbook::Card) -> Res<i64> {
    core.save_card(card).map_err(err)
}

/// Make or rename a group of contacts kept only here.
#[tauri::command]
async fn save_local_group(core: State<'_, Arc<Core>>, resource: Option<String>, name: String) -> Res<String> {
    core.save_local_group(resource.as_deref(), &name).map_err(err)
}

#[tauri::command]
async fn delete_local_group(core: State<'_, Arc<Core>>, resource: String) -> Res<()> {
    core.delete_local_group(&resource).map_err(err)
}

#[tauri::command]
async fn set_card_group(core: State<'_, Arc<Core>>, card_id: i64, resource: String, on: bool) -> Res<()> {
    core.set_card_group(card_id, &resource, on).map_err(err)
}

#[tauri::command]
async fn delete_card(core: State<'_, Arc<Core>>, id: i64) -> Res<()> {
    core.delete_card(id).map_err(err)
}

#[tauri::command]
async fn list_signatures(core: State<'_, Arc<Core>>) -> Res<mail_core::signatures::Signatures> {
    core.signatures().map_err(err)
}

/// Create (id omitted) or change a signature; returns its id.
#[tauri::command]
async fn save_signature(core: State<'_, Arc<Core>>, id: Option<i64>, name: String, html: String) -> Res<i64> {
    core.save_signature(id, &name, &html).map_err(err)
}

#[tauri::command]
async fn delete_signature(core: State<'_, Arc<Core>>, id: i64) -> Res<()> {
    core.delete_signature(id).map_err(err)
}

#[tauri::command]
async fn set_signature_defaults(
    core: State<'_, Arc<Core>>,
    account_id: i64,
    new_id: Option<i64>,
    reply_id: Option<i64>,
) -> Res<()> {
    core.set_signature_defaults(account_id, new_id, reply_id).map_err(err)
}

/// "0.1.44 (8ff8ea1)": the same for a commit on every machine (see build.rs).
fn version_label() -> String {
    match env!("APP_COMMIT") {
        "" => env!("APP_VERSION").to_string(),
        c => format!("{} ({c})", env!("APP_VERSION")),
    }
}

#[tauri::command]
fn app_version() -> String {
    version_label()
}

#[tauri::command]
async fn check_now(core: State<'_, Arc<Core>>) -> Res<()> {
    core.check_now().await;
    Ok(())
}

#[tauri::command]
async fn get_sync_status(core: State<'_, Arc<Core>>) -> Res<Vec<SyncStatus>> {
    Ok(core.sync_status())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountPayload {
    account_id: i64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderIdsPayload {
    folder_ids: Vec<i64>,
}

#[derive(Clone, Serialize)]
struct ActionFailedPayload {
    message: String,
    /// A known cause, said in the user's language (`lib/coreMessages.ts`).
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
}

#[derive(Clone, Serialize)]
struct IdPayload {
    id: i64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SendPayload {
    account_id: i64,
    id: i64,
    message: Option<String>,
}

/// Forward core events to the webview. `messages-changed` and `folders-changed` can fire
/// thousands of times a second during sync, so they are coalesced into ~4 updates a second.
async fn forward_events(app: tauri::AppHandle, core: Arc<Core>) {
    let mut rx = core.subscribe();
    let mut folders_dirty: BTreeSet<i64> = BTreeSet::new();
    let mut accounts_dirty: BTreeSet<i64> = BTreeSet::new();
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut tally = ChangeTally::default();
    let mut minute = tokio::time::interval(Duration::from_secs(60));
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(CoreEvent::MessagesChanged { folder_ids }) => folders_dirty.extend(folder_ids),
                Ok(CoreEvent::FoldersChanged { account_id }) => { accounts_dirty.insert(account_id); }
                Ok(CoreEvent::MessageReady { id }) => { let _ = app.emit("message-ready", IdPayload { id }); }
                Ok(CoreEvent::MessageReplaced { from, to, folder_id, thread_id }) => {
                    let _ = app.emit("message-replaced", serde_json::json!({ "from": from, "to": to, "folderId": folder_id, "threadId": thread_id }));
                }
                Ok(CoreEvent::ActionFailed { message, code }) => { let _ = app.emit("action-failed", ActionFailedPayload { message, code }); }
                Ok(CoreEvent::Sync(status)) => { let _ = app.emit("sync-status", status); }
                Ok(CoreEvent::Sent { account_id, id }) => {
                    let _ = app.emit("message-sent", SendPayload { account_id, id, message: None });
                }
                Ok(CoreEvent::SendFailed { account_id, id, message }) => {
                    let _ = app.emit("send-failed", SendPayload { account_id, id, message: Some(message) });
                }
                Ok(CoreEvent::NewMail { account_id, folder_id, messages }) => {
                    notify::new_mail(&app, &core, account_id, folder_id, messages);
                }
                Ok(CoreEvent::ExportProgress { account_id, done, total }) => {
                    let _ = app.emit("export-progress", ExportStatus { account_id, done, total });
                }
                Ok(CoreEvent::ExportFinished(result)) => {
                    let _ = app.emit("export-finished", result);
                }
                Ok(CoreEvent::SnoozeDue { account_id, folder_id, messages }) => {
                    notify::snooze_due(&app, &core, account_id, folder_id, messages);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    // Changes were dropped: say everything changed, so nothing on screen stays stale.
                    tracing::warn!("event forwarder lagged by {n}; refreshing everything");
                    for account in core.store.accounts().unwrap_or_default() {
                        accounts_dirty.insert(account.id);
                        folders_dirty.extend(core.store.folders(account.id).unwrap_or_default().iter().map(|f| f.id));
                    }
                }
                Err(_) => return,
            },
            _ = tick.tick() => {
                if !folders_dirty.is_empty() || !accounts_dirty.is_empty() {
                    recount(&app, &core);
                }
                if !folders_dirty.is_empty() {
                    let folder_ids: Vec<i64> = std::mem::take(&mut folders_dirty).into_iter().collect();
                    tally.messages_changed(&folder_ids);
                    let _ = app.emit("messages-changed", FolderIdsPayload { folder_ids });
                }
                for account_id in std::mem::take(&mut accounts_dirty) {
                    tally.folders_changed();
                    let _ = app.emit("folders-changed", AccountPayload { account_id });
                }
            }
            _ = minute.tick() => {
                if let Some(line) = tally.take_line() {
                    tracing::info!("{line}");
                }
            }
        }
    }
}

/// How often the window was told to read its lists again in the last minute, and for which
/// folders: each notice makes it reload what it shows, so a log line when that happens often
/// (more than [`ChangeTally::LOG_FROM`] times) shows what keeps it busy.
#[derive(Default)]
struct ChangeTally {
    messages: u32,
    /// Folder id → notices naming it.
    folders: std::collections::BTreeMap<i64, u32>,
    folder_lists: u32,
}

impl ChangeTally {
    const LOG_FROM: u32 = 20;
    /// Folders named in the line, the most often first.
    const FOLDERS_SHOWN: usize = 8;

    fn messages_changed(&mut self, folder_ids: &[i64]) {
        self.messages += 1;
        for id in folder_ids {
            *self.folders.entry(*id).or_default() += 1;
        }
    }

    fn folders_changed(&mut self) {
        self.folder_lists += 1;
    }

    /// The line to log for the minute just past, if it had enough notices; starts a new minute.
    fn take_line(&mut self) -> Option<String> {
        let t = std::mem::take(self);
        if t.messages + t.folder_lists <= Self::LOG_FROM {
            return None;
        }
        let mut folders: Vec<(i64, u32)> = t.folders.into_iter().collect();
        folders.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let mut shown: Vec<String> = folders.iter().take(Self::FOLDERS_SHOWN).map(|(id, n)| format!("{id}: {n}")).collect();
        if folders.len() > Self::FOLDERS_SHOWN {
            shown.push(format!("{} more", folders.len() - Self::FOLDERS_SHOWN));
        }
        Some(format!(
            "window told to reload in the last minute: messages-changed {} times (folder id: times, {}), folders-changed {} times",
            t.messages,
            shown.join(", "),
            t.folder_lists
        ))
    }
}

#[cfg(test)]
mod change_tally_tests {
    use super::ChangeTally;

    #[test]
    fn a_busy_minute_is_logged_with_its_folders_the_most_often_first() {
        let mut t = ChangeTally::default();
        for _ in 0..ChangeTally::LOG_FROM {
            t.messages_changed(&[7]);
        }
        assert_eq!(t.take_line(), None, "a quiet minute isn't logged");
        assert_eq!(t.take_line(), None);
        for i in 0..30 {
            t.messages_changed(&[3, 12]);
            if i % 2 == 0 {
                t.messages_changed(&[5]);
            }
        }
        for id in 20..30 {
            t.messages_changed(&[id]);
        }
        t.folders_changed();
        let line = t.take_line().unwrap();
        assert_eq!(
            line,
            "window told to reload in the last minute: messages-changed 55 times (folder id: times, 3: 30, 12: 30, 5: 15, 20: 1, 21: 1, 22: 1, 23: 1, 24: 1, 5 more), folders-changed 1 times"
        );
        assert_eq!(t.take_line(), None, "each minute starts over");
    }
}

/// Set while `cannot_open`'s message is up: the main window is gone, and with no window left
/// the app would quit at once (on Linux before the message ever shows), so it waits for it.
static SAYING_CANNOT_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The mail data can't be opened: say so in a window of its own (a panic would only show in a
/// terminal, and launched from the desktop nothing at all), then quit when it's closed.
fn cannot_open(app: &tauri::AppHandle, e: &anyhow::Error) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tracing::error!("opening the mail data: {e:#}");
    SAYING_CANNOT_OPEN.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.destroy();
    }
    // (GTK shows the title twice, as the window's and over the text: it says what happened,
    // the text why and what to do.)
    let (title, text) = match e.downcast_ref::<mail_core::store::NewerDatabase>() {
        Some(_) => (
            "Email can't open your mail",
            format!(
                "The mail database on this computer has changes this version of Email ({}) does not understand.\n\n\
                 Try installing the newest version of Email.",
                version_label()
            ),
        ),
        None => {
            let log = app.path().app_log_dir().map(|d| d.join(LOG_FILE).display().to_string()).unwrap_or_default();
            ("Email couldn't start", format!("It couldn't open the mail on this computer: {e:#}\n\nDetails are in the log: {log}"))
        }
    };
    app.dialog().message(text).title(title).kind(MessageDialogKind::Error).show(|_| std::process::exit(1));
}

/// The app's own pages: the `tauri:` asset scheme (`tauri.localhost` on Windows), or, in
/// development, the dev server. A link in mail to anything else on this computer
/// (`http://localhost:8080`) is a link like any other.
fn is_app_url(app: &tauri::AppHandle, url: &tauri::Url) -> bool {
    let dev = app.config().build.dev_url.as_ref().filter(|_| tauri::is_dev());
    is_own_page(url, dev)
}

fn is_own_page(url: &tauri::Url, dev: Option<&tauri::Url>) -> bool {
    matches!(url.scheme(), "tauri" | "about" | "data")
        || url.host_str() == Some("tauri.localhost")
        || dev.is_some_and(|d| d.origin() == url.origin())
}

#[cfg(test)]
#[test]
fn a_link_to_this_computer_isnt_the_apps_own_page() {
    let url = |s: &str| tauri::Url::parse(s).unwrap();
    let dev = url("http://localhost:1420");
    for own in ["tauri://localhost/", "http://tauri.localhost/index.html", "about:srcdoc"] {
        assert!(is_own_page(&url(own), None), "{own}");
    }
    for link in ["http://localhost/", "http://localhost:1420/", "http://127.0.0.1:8080/", "https://example.com/"] {
        assert!(!is_own_page(&url(link), None), "{link}");
    }
    assert!(is_own_page(&url("http://localhost:1420/index.html"), Some(&dev)));
    assert!(!is_own_page(&url("http://localhost:8080/"), Some(&dev)));
}

/// Servers of pictures in mail can set cookies (a tracker's, to know you again), and the web
/// view keeps them on disk. Email itself uses none (its settings are in local storage; sign-ins
/// happen in the browser), so they're removed at every start and every hour after: none follows
/// you for long. On a thread of its own: reading them on the main thread deadlocks on Windows.
/// All windows share one store, so the main one's is enough.
fn forget_cookies<R: tauri::Runtime>(window: tauri::WebviewWindow<R>) {
    std::thread::spawn(move || loop {
        match window.cookies() {
            Ok(cookies) => {
                let count = cookies.len();
                for cookie in cookies {
                    if let Err(e) = window.delete_cookie(cookie) {
                        tracing::warn!("removing a web view cookie: {e}");
                    }
                }
                if count > 0 {
                    tracing::info!(count, "web view cookies removed");
                }
            }
            Err(e) => tracing::warn!("reading the web view's cookies: {e}"),
        }
        std::thread::sleep(Duration::from_secs(60 * 60));
    });
}

/// Links in email open in the system browser, never inside the app.
fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let opener = app.handle().clone();
    let nav_opener = app.handle().clone();
    let saved = window_state::load(app, window_state::MAIN);
    let requested = saved.as_ref().map(|s| (s.width, s.height)).unwrap_or((1360.0, 860.0));
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Email")
        .inner_size(1360.0, 860.0)
        .min_inner_size(900.0, 560.0);
    if let Some(state) = &saved {
        builder = window_state::apply(app, builder, state, window_state::MAIN);
    }
    // Started at login (Settings › General): on macOS out of sight, in the Dock to open. (As a
    // login item, told by the launch event; started by an older version's launch agent, by
    // its argument.)
    #[cfg(target_os = "macos")]
    if login_item::launched_at_login() || std::env::args().any(|a| a == STARTED_AT_LOGIN) {
        builder = builder.visible(false);
    }
    // macOS: transparent title bar with the traffic lights over the sidebar's top row
    // (like Mail/Notes). The UI reserves room for them and makes the pane tops draggable.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(18.0, 20.0));
    }
    let window = builder
        .on_new_window(move |url, _features| {
            open_link(&opener, "main", url.as_str());
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_app_url(&nav_opener, url) {
                return true;
            }
            open_link(&nav_opener, "main", url.as_str());
            false
        })
        .build()?;

    window_state::track(&window, saved, requested, window_state::MAIN);
    reload_when_page_ends(&window);
    forget_cookies(window.clone());

    // macOS: closing the main window (⌘W, its close button) hides it, as Mac apps do: mail
    // keeps coming in and notifications keep showing; the Dock icon brings it back
    // (`RunEvent::Reopen`), ⌘Q quits. Elsewhere closing it quits (a compose window still open
    // keeps the app until it's closed); with an export running it asks first ("confirm-close");
    // stopping it and closing comes back as `close_anyway`.
    {
        let app = app.handle().clone();
        let main = window.clone();
        window.on_window_event(move |event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if cfg!(target_os = "macos") {
                        api.prevent_close();
                        let _ = main.hide();
                    } else if ask_before_closing(&app, false) {
                        api.prevent_close();
                    }
                }
                // Gone (closed, or `close_anyway`): Settings goes with it. A compose window keeps
                // the app; Settings alone wouldn't make sense, and hidden (see `open_settings`)
                // it would keep the app running with no window.
                tauri::WindowEvent::Destroyed => {
                    if let Some(s) = app.get_webview_window("settings") {
                        let _ = s.destroy();
                    }
                }
                _ => {}
            }
        });
    }
    Ok(())
}

/// The argument the app is started with at login (`tauri_plugin_autostart`).
const STARTED_AT_LOGIN: &str = "--at-login";

/// Whether the app starts when the user logs in (Settings › General).
#[tauri::command]
fn start_at_login(app: tauri::AppHandle) -> Res<bool> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        Ok(login_item::is_enabled())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // A Flatpak: through the Background portal (login_portal.rs).
        #[cfg(target_os = "linux")]
        if updater::in_flatpak() {
            return Ok(login_portal::is_enabled(&app.path().app_data_dir().map_err(|e| e.to_string())?));
        }
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn set_start_at_login(app: tauri::AppHandle, on: bool) -> Res<()> {
    let _ = app;
    login_item::set(on)
}

/// Async here: a Flatpak waits for the system's answer, which may be the user's, and the window
/// doesn't stop meanwhile.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn set_start_at_login(app: tauri::AppHandle, on: bool) -> Res<()> {
    #[cfg(target_os = "linux")]
    if updater::in_flatpak() {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        return tauri::async_runtime::spawn_blocking(move || login_portal::set(&dir, on, STARTED_AT_LOGIN))
            .await
            .map_err(|e| e.to_string())?;
    }
    use tauri_plugin_autostart::ManagerExt;
    let l = app.autolaunch();
    if on { l.enable() } else { l.disable() }.map_err(|e| format!("Couldn't change starting at login: {e}"))
}

/// An export is running: the window asks whether to stop it and close (or, `quit`, quit).
/// True: don't close now.
fn ask_before_closing(app: &tauri::AppHandle, quit: bool) -> bool {
    let Some(status) = app.try_state::<Arc<Core>>().and_then(|c| c.export_status()) else { return false };
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit("confirm-close", ConfirmClose { status, quit });
    true
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfirmClose {
    status: ExportStatus,
    quit: bool,
}

/// Stop the export, then close the main window (`quit`: quit) after all: the user said so.
#[tauri::command]
async fn close_anyway(app: tauri::AppHandle, core: State<'_, Arc<Core>>, quit: bool) -> Res<()> {
    core.cancel_export();
    if quit {
        quit_now(&app).await;
    } else if let Some(w) = app.get_webview_window("main") {
        // destroy: no second close request (the export may take a moment to stop)
        let _ = w.destroy();
    }
    Ok(())
}

/// Quit (Linux and Windows: Ctrl+Q, or View options › Quit; macOS has its app menu's). With an
/// export running it asks first, as closing does ("confirm-close"). Compose windows don't keep
/// the app then, as closing the main window lets them: their drafts are saved first.
/// Ctrl+M on Linux and Windows (`lib/windows.ts`): the window it's pressed in goes to the
/// taskbar, as Window › Minimize (⌘M) does on macOS.
#[tauri::command]
fn minimize_window(window: tauri::WebviewWindow) {
    if let Err(e) = window.minimize() {
        tracing::warn!("minimizing {}: {e}", window.label());
    }
}

#[tauri::command]
async fn quit_app(app: tauri::AppHandle) -> Res<()> {
    tracing::info!("quit asked");
    if !ask_before_closing(&app, true) {
        quit_now(&app).await;
    }
    Ok(())
}

/// The compose windows still to save their drafts before quitting (`quit_now`), by label.
#[derive(Default)]
struct DraftsToSave(std::sync::Mutex<BTreeSet<String>>);

/// A compose window has saved its draft, as `quit_now` asked ("save-drafts").
#[tauri::command]
fn draft_saved(window: tauri::WebviewWindow, waiting: State<'_, DraftsToSave>) {
    waiting.0.lock().unwrap_or_else(|e| e.into_inner()).remove(window.label());
}

/// Each compose window saves its draft (each answers `draft_saved`; at most two seconds, so a
/// window that doesn't answer can't keep the app), then the app ends.
async fn quit_now(app: &tauri::AppHandle) {
    let compose: BTreeSet<String> = app.webview_windows().into_keys().filter(|l| l.starts_with("compose-")).collect();
    if !compose.is_empty() {
        let n = compose.len();
        *app.state::<DraftsToSave>().0.lock().unwrap_or_else(|e| e.into_inner()) = compose;
        let _ = app.emit("save-drafts", ());
        let until = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < until && !app.state::<DraftsToSave>().0.lock().unwrap_or_else(|e| e.into_inner()).is_empty() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let left = app.state::<DraftsToSave>().0.lock().unwrap_or_else(|e| e.into_inner()).len();
        tracing::info!(windows = n, unanswered = left, "quitting: drafts saved");
    }
    app.exit(0);
}

#[tauri::command]
async fn export_plan(core: State<'_, Arc<Core>>, account_id: i64) -> Res<ExportPlan> {
    core.export_plan(account_id).map_err(err)
}

/// Start exporting an account into a new folder in `dir`; it runs on (progress and the end as
/// events), this returns at once.
#[tauri::command]
async fn export_account(core: State<'_, Arc<Core>>, account_id: i64, dir: String) -> Res<()> {
    if core.export_status().is_some() {
        return Err("An export is already under way.".into());
    }
    let core = core.inner().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = core.export_account(account_id, std::path::Path::new(&dir)).await {
            tracing::warn!("export: {e:#}");
        }
    });
    Ok(())
}

#[tauri::command]
fn cancel_export(core: State<'_, Arc<Core>>) {
    core.cancel_export();
}

#[tauri::command]
fn export_status(core: State<'_, Arc<Core>>) -> Option<ExportStatus> {
    core.export_status()
}

/// Remove an account from this computer (nothing changes on the server).
#[tauri::command]
async fn remove_account(app: tauri::AppHandle, core: State<'_, Arc<Core>>, account_id: i64) -> Res<()> {
    core.remove_account(account_id).map_err(err)?;
    recount(&app, &core);
    Ok(())
}

/// macOS menu bar: the standard app/Edit/Window menus (Edit is what makes ⌘C/⌘V work in the
/// webview) plus a View menu whose items are forwarded to the UI as `menu-action` events.
#[cfg(target_os = "macos")]
fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let app_menu = Submenu::with_items(
        app,
        "Email",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Email"), Some(AboutMetadata::default()))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
            &MenuItem::with_id(app, "add-account", "Add Account…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "new-message", "New Message", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "address-book", "Address Book", true, Some("CmdOrCtrl+Shift+B"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "save-message", "Save Message As…", true, None::<&str>)?,
            &MenuItem::with_id(app, "print", "Print…", true, Some("CmdOrCtrl+P"))?,
            &PredefinedMenuItem::separator(app)?,
            // ⌘W: closes a compose window (asking about its draft), hides the main one.
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "search", "Search", true, None::<&str>)?,
            &MenuItem::with_id(app, "toggle-threaded", "Group by Conversation", true, Some("CmdOrCtrl+T"))?,
            &MenuItem::with_id(app, "toggle-scope", "Show All Mail in Conversations", true, Some("CmdOrCtrl+Shift+A"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "sort-received", "Sort by Received", true, None::<&str>)?,
            &MenuItem::with_id(app, "sort-from", "Sort by From", true, None::<&str>)?,
            &MenuItem::with_id(app, "sort-to", "Sort by To", true, None::<&str>)?,
            &MenuItem::with_id(app, "sort-size", "Sort by Size", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "sender-panel", "Sender Panel", true, Some("CmdOrCtrl+2"))?,
            &MenuItem::with_id(app, "show-source", "Show Source", true, Some("CmdOrCtrl+Alt+U"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "shortcuts", "Keyboard Shortcuts", true, Some("CmdOrCtrl+/"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "show-log", "Show Log File", true, None::<&str>)?,
            &MenuItem::with_id(app, "devtools", "Developer Tools", true, Some("Alt+CmdOrCtrl+I"))?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window, &help])
}

#[cfg(target_os = "macos")]
#[derive(Clone, Serialize)]
struct MenuAction {
    id: String,
}

const LOG_FILE: &str = "email.log";
/// Past this, the log is moved to email.1.log (and .1 to .2…) and a new one started.
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Log files kept, the current one included: at most 25 MB in all.
const LOG_FILES: usize = 5;
/// Older logs are deleted at startup and once a day, the current one excepted.
const LOG_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(14 * 24 * 60 * 60);

/// Log to stderr and to `email.log` in the app's log folder (~/Library/Logs/<id> on macOS,
/// ~/.local/share/<id>/logs on Linux), so a release build launched from Finder still leaves
/// a record to look at; kept within a size and an age while the app runs (`log_files`). Falls
/// back to stderr alone if the file can't be opened.
fn init_logging(dir: Option<std::path::PathBuf>) {
    use tracing_subscriber::prelude::*;
    // html5ever (HTML sanitising) warns about every malformed table in an email: not news.
    let filter =
        tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,html5ever=error".into());
    let file = dir.and_then(|dir| log_files::RotatingFile::open(&dir, LOG_FILE, LOG_MAX_BYTES, LOG_FILES, LOG_MAX_AGE));
    let file_layer =
        file.map(|f| tracing_subscriber::fmt::layer().with_ansi(false).with_writer(std::sync::Mutex::new(f)));
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .with(file_layer)
        .init();
}

#[tauri::command]
async fn send_message(core: State<'_, Arc<Core>>, request: SendRequest) -> Res<SendQueued> {
    core.send_message(request).await.map_err(err)
}

#[tauri::command]
async fn save_draft(core: State<'_, Arc<Core>>, id: Option<i64>, request: SendRequest) -> Res<i64> {
    core.save_draft(id, request).map_err(err)
}

#[tauri::command]
async fn open_draft(core: State<'_, Arc<Core>>, id: i64) -> Res<serde_json::Value> {
    core.open_draft(id).map_err(err)
}

#[tauri::command]
async fn delete_draft(core: State<'_, Arc<Core>>, id: i64) -> Res<()> {
    core.discard_draft(id).map_err(err)
}

// ------------------------------------------------------------- mailto: links

/// `mailto:` links from other programs (the app is registered for the scheme), waiting for the
/// main window to take them: it may still be starting when the first one comes.
#[derive(Default)]
struct MailtoLinks(std::sync::Mutex<Vec<String>>);

/// Links come with the launch (Linux: on the command line), from a second launch (forwarded by
/// the single-instance plugin) or, on macOS, as an Apple Event; each brings the window forward
/// and tells it to take them.
fn mailto_links(app: &tauri::App) {
    use tauri_plugin_deep_link::DeepLinkExt;
    app.manage(MailtoLinks::default());
    #[cfg(desktop)]
    app.manage(FilesToOpen::default());
    app.manage(AiRuns::default());
    app.manage(DraftsToSave::default());
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        let urls: Vec<String> = event.urls().iter().map(|u| u.to_string()).collect();
        // (macOS hands over the files opened with Email the same way.)
        open_message_files(&handle, message_files(urls.iter().cloned(), std::path::Path::new("")));
        deliver_mailto(&handle, urls);
    });
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        open_message_files(app.handle(), message_files(urls.iter().map(|u| u.to_string()), std::path::Path::new("")));
        deliver_mailto(app.handle(), urls.iter().map(|u| u.to_string()).collect());
    }
}

fn deliver_mailto(app: &tauri::AppHandle, urls: Vec<String>) {
    let urls: Vec<String> = urls.into_iter().filter(|u| u.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("mailto:"))).collect();
    if urls.is_empty() {
        return;
    }
    tracing::info!(n = urls.len(), "mailto link received");
    app.state::<MailtoLinks>().0.lock().unwrap().extend(urls);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit("mailto", ());
}

// ------------------------------------------------------------- messages in files (.eml)

/// `.eml` files to open, until there's a core to read them (the app may be starting with one).
#[cfg(desktop)]
#[derive(Default)]
struct FilesToOpen(std::sync::Mutex<Vec<std::path::PathBuf>>);

/// The `.eml` files among what the app was asked to open: paths (from `cwd`), or `file:` addresses.
fn message_files(given: impl Iterator<Item = String>, cwd: &std::path::Path) -> Vec<std::path::PathBuf> {
    given
        .filter_map(|a| match a.get(..5) {
            Some(s) if s.eq_ignore_ascii_case("file:") => tauri::Url::parse(&a).ok()?.to_file_path().ok(),
            _ => Some(cwd.join(a)),
        })
        .filter(|p| is_message_file(&p.to_string_lossy()))
        .collect()
}

fn is_message_file(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("eml"))
}

/// A phone has one window: none for a file.
#[cfg(mobile)]
fn open_message_files(_app: &tauri::AppHandle, _files: Vec<std::path::PathBuf>) {}

/// Open these files, each in a window of its own (`file_message`): now, or once the core is there.
#[cfg(desktop)]
fn open_message_files(app: &tauri::AppHandle, files: Vec<std::path::PathBuf>) {
    app.state::<FilesToOpen>().0.lock().unwrap().extend(files);
    let Some(core) = app.try_state::<Arc<Core>>().map(|c| c.inner().clone()) else { return };
    let files = std::mem::take(&mut *app.state::<FilesToOpen>().0.lock().unwrap());
    if files.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for file in files {
            let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            tracing::info!("opening a message file");
            let opened = match read_message_file(&file).and_then(|data| core.open_file_message(&data).map_err(err)) {
                Ok(id) => open_file_window(&app, id, &name),
                Err(e) => Err(e),
            };
            if let Err(e) = opened {
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                tracing::warn!("opening a message file: {e}");
                app.dialog().message(e).title(format!("Couldn't open {name}")).kind(MessageDialogKind::Error).show(|_| {});
            }
        }
    });
}

#[cfg(desktop)]
fn read_message_file(file: &std::path::Path) -> Res<Vec<u8>> {
    let size = std::fs::metadata(file).map_err(|e| e.to_string())?.len();
    if size > mail_core::file_message::MAX_BYTES {
        return Err(format!("It's too large for an email message ({} MB).", size / (1024 * 1024)));
    }
    std::fs::read(file).map_err(|e| e.to_string())
}

/// The window of a message opened from a file (`components/FileWindow.tsx`), or that window
/// forward when it's open already. The message is let go with it.
#[cfg(desktop)]
fn open_file_window(app: &tauri::AppHandle, id: i64, name: &str) -> Res<()> {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let label = format!("file-{}", id.unsigned_abs());
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        return w.set_focus().map_err(|e| e.to_string());
    }
    let opener = app.clone();
    let nav_opener = app.clone();
    let (new_label, nav_label) = (label.clone(), label.clone());
    let size = (860.0, 760.0);
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title(name)
        .background_color(compose_background(app))
        .initialization_script(format!("window.__EMAIL_WINDOW = 'file'; window.__FILE = {id};"))
        .inner_size(size.0, size.1)
        .min_inner_size(480.0, 360.0);
    if let Some((x, y)) = window_state::over_main(app, size) {
        // Several at once: each a little further, not all on one spot.
        let step = f64::from(NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 8) * 26.0;
        builder = builder.position(x + step, y + step);
    }
    let window = builder
        // Links in the message open in the browser, as in the main window.
        .on_new_window(move |url, _features| {
            open_link(&opener, &new_label, url.as_str());
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_app_url(&nav_opener, url) {
                return true;
            }
            open_link(&nav_opener, &nav_label, url.as_str());
            false
        })
        .build()
        .map_err(|e| e.to_string())?;
    reload_when_page_ends(&window);
    let app = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Destroyed = event
            && let Some(core) = app.try_state::<Arc<Core>>()
        {
            core.close_file_message(id);
        }
    });
    Ok(())
}

/// Whether Email opens `mailto:` links on this system (Settings › General).
#[tauri::command]
async fn default_mail_status(app: tauri::AppHandle) -> default_mail::DefaultMail {
    default_mail::status(&app)
}

#[tauri::command]
async fn make_default_mail(app: tauri::AppHandle) -> Res<()> {
    default_mail::make_default(&app)
}

/// The `mailto:` links received and not yet taken (see `MailtoLinks`).
#[tauri::command]
fn take_mailto_links(links: State<'_, MailtoLinks>) -> Vec<String> {
    std::mem::take(&mut *links.0.lock().unwrap())
}

/// Open draft `draft_id` in its own compose window (or bring that window forward). The page
/// finds its draft from the window label, `compose-<id>`.
#[tauri::command]
async fn open_compose(app: tauri::AppHandle, draft_id: i64) -> Res<()> {
    let label = format!("compose-{draft_id}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let opener = app.clone();
    let nav_opener = app.clone();
    let (new_label, nav_label) = (label.clone(), label.clone());
    // The size the last compose window was left at (see window_state; same GNOME care).
    let saved = window_state::load(&app, window_state::COMPOSE);
    let requested = saved.as_ref().map(|s| (s.width, s.height)).unwrap_or((760.0, 720.0));
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::default())
        .title("New Message")
        // At once, in the page's colour, and the page draws the composer's outline before its
        // code has loaded (index.html): something to see right away, nothing blank or white.
        .background_color(compose_background(&app))
        .initialization_script("window.__EMAIL_WINDOW = 'compose';")
        .inner_size(requested.0, requested.1)
        .min_inner_size(520.0, 420.0);
    if let Some(state) = &saved {
        builder = window_state::apply(&app, builder, state, window_state::COMPOSE);
    }
    // Over the main window, where the message it answers is (Wayland: where GNOME puts it).
    if let Some((x, y)) = window_state::over_main(&app, requested) {
        builder = builder.position(x, y);
    }
    let window = builder
        // Links in a quoted message open in the browser, as in the main window.
        .on_new_window(move |url, _features| {
            open_link(&opener, &new_label, url.as_str());
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_app_url(&nav_opener, url) {
                return true;
            }
            open_link(&nav_opener, &nav_label, url.as_str());
            false
        })
        .build()
        .map_err(|e| e.to_string())?;
    window_state::track(&window, saved, requested, window_state::COMPOSE);
    reload_when_page_ends(&window);
    Ok(())
}

/// When Settings' window was asked for (`open_settings`): how long it takes to show is logged
/// (`settings_shown`).
static SETTINGS_ASKED: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// Open Settings in its own window (`settings`), at section `at` and the account `account_id`'s
/// page; or, already made, show it and bring it forward (false: the app then tells it where to
/// go). Closing it only hides it, so it opens at once from then on (made, it takes a moment:
/// index.html draws its outline meanwhile); it goes when the main window does.
#[tauri::command]
async fn open_settings(app: tauri::AppHandle, at: Option<String>, account_id: Option<i64>) -> Res<bool> {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(false);
    }
    let asked = std::time::Instant::now();
    *SETTINGS_ASKED.lock().unwrap_or_else(|e| e.into_inner()) = Some(asked);
    let opener = app.clone();
    let nav_opener = app.clone();
    let saved = window_state::load(&app, window_state::SETTINGS);
    let requested = saved.as_ref().map(|s| (s.width, s.height)).unwrap_or((980.0, 680.0));
    let start = serde_json::json!({ "at": at, "accountId": account_id });
    let mut builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::default())
        .title("Settings")
        .background_color(settings_background(&app))
        .initialization_script(format!("window.__EMAIL_WINDOW = 'settings'; window.__SETTINGS_AT = {start};"))
        .inner_size(requested.0, requested.1)
        // Narrower and an account's address table no longer fits.
        .min_inner_size(720.0, 420.0);
    if let Some(state) = &saved {
        builder = window_state::apply(&app, builder, state, window_state::SETTINGS);
    }
    let window = builder
        .on_new_window(move |url, _features| {
            open_link(&opener, "settings", url.as_str());
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_app_url(&nav_opener, url) {
                return true;
            }
            open_link(&nav_opener, "settings", url.as_str());
            false
        })
        .on_page_load(move |_w, p| {
            if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) {
                tracing::info!(ms = asked.elapsed().as_millis() as u64, "settings window: page loaded");
            }
        })
        .build()
        .map_err(|e| e.to_string())?;
    tracing::info!(ms = asked.elapsed().as_millis() as u64, "settings window: made");
    window_state::track(&window, saved, requested, window_state::SETTINGS);
    reload_when_page_ends(&window);
    {
        let w = window.clone();
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = w.hide();
            }
        });
    }
    Ok(true)
}

/// Print a message or a conversation (`target`, as lib/windows.ts's `PrintTarget`): a window of its
/// own with it as it prints, which asks for the system's print dialog once it's all in. Each is
/// a new one, gone when it's closed.
#[tauri::command]
async fn open_print(app: tauri::AppHandle, target: serde_json::Value) -> Res<()> {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let label = format!("print-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let opener = app.clone();
    let nav_opener = app.clone();
    let (new_label, nav_label) = (label.clone(), label.clone());
    let size = (820.0, 860.0);
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::default())
        .title("Print")
        .background_color(tauri::window::Color(255, 255, 255, 255))
        .initialization_script(format!("window.__EMAIL_WINDOW = 'print'; window.__PRINT = {target};"))
        .inner_size(size.0, size.1)
        .min_inner_size(480.0, 360.0);
    if let Some((x, y)) = window_state::over_main(&app, size) {
        builder = builder.position(x, y);
    }
    let window = builder
        // Links in the message open in the browser, as in the main window.
        .on_new_window(move |url, _features| {
            open_link(&opener, &new_label, url.as_str());
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_app_url(&nav_opener, url) {
                return true;
            }
            open_link(&nav_opener, &nav_label, url.as_str());
            false
        })
        .build()
        .map_err(|e| e.to_string())?;
    reload_when_page_ends(&window);
    Ok(())
}

/// Settings' window has drawn itself: how long since it was asked for.
#[tauri::command]
fn settings_shown() {
    if let Some(asked) = SETTINGS_ASKED.lock().unwrap_or_else(|e| e.into_inner()).take() {
        tracing::info!(ms = asked.elapsed().as_millis() as u64, "settings window: shown");
    }
}

/// The composer's background (styles.css --bg-reader) in the main window's theme.
fn compose_background(app: &tauri::AppHandle) -> tauri::window::Color {
    let dark = app.get_webview_window("main").and_then(|w| w.theme().ok()) == Some(tauri::Theme::Dark);
    if dark { tauri::window::Color(0x1f, 0x1f, 0x22, 255) } else { tauri::window::Color(255, 255, 255, 255) }
}

/// Settings' pane (styles.css --bg-elev) in the main window's theme: the window's colour before
/// index.html's outline is drawn.
fn settings_background(app: &tauri::AppHandle) -> tauri::window::Color {
    let dark = app.get_webview_window("main").and_then(|w| w.theme().ok()) == Some(tauri::Theme::Dark);
    if dark { tauri::window::Color(0x26, 0x26, 0x2a, 255) } else { tauri::window::Color(255, 255, 255, 255) }
}

#[tauri::command]
async fn suggest_addresses(core: State<'_, Arc<Core>>, query: String, limit: Option<usize>) -> Res<Vec<Addr>> {
    core.suggest_addresses(&query, limit.unwrap_or(8)).map_err(err)
}

#[tauri::command]
async fn forget_address(core: State<'_, Arc<Core>>, addr: String) -> Res<()> {
    core.forget_address(&addr).map_err(err)
}

#[tauri::command]
async fn account_details(core: State<'_, Arc<Core>>) -> Res<Vec<AccountDetails>> {
    core.account_details().map_err(err)
}

/// Reveal the app's data folder (mail.db, bodies.db) in the file manager.
#[tauri::command]
async fn show_data_dir(app: tauri::AppHandle) -> Res<()> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    app.opener().reveal_item_in_dir(dir.join("mail.db")).map_err(|e| e.to_string())
}

/// The web inspector for the main window (which comes forward with it), or for the calling one.
#[tauri::command]
async fn open_devtools(app: tauri::AppHandle, window: tauri::WebviewWindow, main: bool) -> Res<()> {
    if !main {
        window.open_devtools();
    } else if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        w.open_devtools();
    }
    Ok(())
}

#[derive(Serialize)]
struct FileInfo {
    path: String,
    name: String,
    size: u64,
}

/// A copy of a dragged attachment among the drafts' files (`draft_attachment_files`): its path.
fn keep_dragged(app: &tauri::AppHandle, path: &str) -> Res<String> {
    let path = std::path::Path::new(path);
    let name = path.file_name().ok_or("no file name")?.to_string_lossy();
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("draft-files").join(format!("dragged-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(write_unique(&dir, &name, &data)?.to_string_lossy().into_owned())
}

/// Name and size of files chosen to attach (picker or drop). Folders and missing files are left
/// out. An attachment dragged here from its message gets a file that stays: the one dragged is
/// cleaned up when the app next starts, maybe before this message is sent.
#[tauri::command]
async fn file_info(app: tauri::AppHandle, paths: Vec<String>) -> Res<Vec<FileInfo>> {
    // (As they're on disk: the system may give an address with its letters written another way.)
    let dragged = opened_attachments_dir(&app).ok().and_then(|d| d.canonicalize().ok());
    Ok(paths
        .into_iter()
        .map(|path| match &dragged {
            Some(dir) if std::path::Path::new(&path).canonicalize().is_ok_and(|p| p.starts_with(dir)) => keep_dragged(&app, &path).unwrap_or_else(|e| {
                tracing::warn!("keeping a dragged attachment: {e}");
                path
            }),
            _ => path,
        })
        .filter_map(|path| {
            let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file())?;
            let name = std::path::Path::new(&path).file_name()?.to_string_lossy().into_owned();
            Some(FileInfo { path, name, size: meta.len() })
        })
        .collect())
}

#[tauri::command]
async fn reply_context(core: State<'_, Arc<Core>>, id: i64, mode: ReplyMode) -> Res<ReplyContext> {
    core.reply_context(id, mode).await.map_err(err)
}

#[tauri::command]
async fn cancel_send(core: State<'_, Arc<Core>>, id: i64) -> Res<Option<serde_json::Value>> {
    core.cancel_send(id).map_err(err)
}

#[tauri::command]
async fn unsent(core: State<'_, Arc<Core>>, id: i64) -> Res<Option<mail_core::model::Unsent>> {
    core.unsent(id).map_err(err)
}

#[tauri::command]
async fn send_again(core: State<'_, Arc<Core>>, id: i64) -> Res<()> {
    core.send_again(id).map_err(err)
}

/// When message `id` goes out, if it's to be sent later (#26) and its time hasn't come.
#[tauri::command]
async fn scheduled(core: State<'_, Arc<Core>>, id: i64) -> Res<Option<mail_core::model::Scheduled>> {
    core.scheduled(id).map_err(err)
}

/// Message `id`, to be sent later (#26), at another time (Unix ms), or now (none): its queue entry.
#[tauri::command]
async fn reschedule_send(core: State<'_, Arc<Core>>, id: i64, send_at: Option<i64>) -> Res<Option<i64>> {
    core.reschedule_send(id, send_at).await.map_err(err)
}

/// Message `id`, to be sent later, for the composer to show while it's taken back.
#[tauri::command]
async fn scheduled_draft(core: State<'_, Arc<Core>>, id: i64) -> Res<mail_core::model::TakenBack> {
    core.scheduled_draft(id).map_err(err)
}

/// Take back message `id`, to be sent later, to edit it.
#[tauri::command]
async fn edit_scheduled(core: State<'_, Arc<Core>>, id: i64) -> Res<mail_core::model::TakenBack> {
    core.edit_scheduled(id).await.map_err(err)
}

#[tauri::command]
async fn show_log(app: tauri::AppHandle) -> Res<()> {
    let path = app.path().app_log_dir().map_err(|e| e.to_string())?.join(LOG_FILE);
    app.opener().reveal_item_in_dir(&path).map_err(|e| e.to_string())
}

/// `mailimg:` — a picture a message shows from a plain `http://` address, fetched here
/// (`mail_core::icons::mail_image`) when the webview's upgrade of it to https failed. The
/// reader asks for it only for a message allowed to load remote pictures (its frame's CSP
/// lets `mailimg:` through only then). `mailimg://localhost/<address, percent-encoded>`, or
/// `http://mailimg.localhost/…` on Windows.
fn mail_image_protocol<R: tauri::Runtime>(ctx: tauri::UriSchemeContext<'_, R>, request: tauri::http::Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    // Turned off in Settings › General › Privacy: refused, whatever the page asks.
    let allowed = ctx.app_handle().try_state::<Arc<Core>>().is_some_and(|core| core.http_pictures().unwrap_or(false));
    let url = mail_core::icons::mail_image_url(request.uri().path()).filter(|_| allowed);
    tauri::async_runtime::spawn(async move {
        let answer = match url {
            Some(url) => mail_core::icons::mail_image(&url).await.map_err(|e| {
                tracing::debug!(url, "message picture: {e:#}");
            }),
            None => Err(()),
        };
        let response = match answer {
            Ok(icon) => tauri::http::Response::builder()
                .status(200)
                .header("Content-Type", icon.mime)
                .header("Cache-Control", "max-age=3600")
                .body(icon.data),
            Err(()) => tauri::http::Response::builder().status(502).body(Vec::new()),
        };
        if let Ok(response) = response {
            responder.respond(response);
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {

    let builder = tauri::Builder::default();
    // A window's page whose process ended: loaded again (see `reload_after_page_ended`).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        tracing::warn!(window = webview.label(), "the page's process ended; loading the page again");
        if reload_after_page_ended(webview.label()) {
            let _ = webview.reload();
        }
    });
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu).on_menu_event(|app, event| {
        let id = event.id().as_ref().to_string();
        // ⌘P in a print window prints that one again.
        let printing = app.webview_windows().into_values().find(|w| w.label().starts_with("print-") && w.is_focused().unwrap_or(false));
        if let (Some(w), "print") = (printing, id.as_str()) {
            let _ = w.print();
            return;
        }
        // And in the window of a message opened from a file, that message (Save too).
        let file = app.webview_windows().into_values().find(|w| w.label().starts_with("file-") && w.is_focused().unwrap_or(false));
        if let (Some(w), "print" | "save-message") = (file, id.as_str()) {
            let _ = app.emit("file-menu", serde_json::json!({ "window": w.label(), "id": id }));
            return;
        }
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.set_focus();
            if id == "devtools" {
                w.open_devtools();
                return;
            }
        }
        let _ = app.emit("menu-action", MenuAction { id });
    });
    let builder = builder
        // One instance per machine: a second launch focuses the existing window instead of
        // starting another sync engine on the same database and accounts.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // Started with a message's file: only that opens.
            let files = message_files(args.into_iter().skip(1), std::path::Path::new(&cwd));
            if !files.is_empty() {
                return open_message_files(app, files);
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        // (On Linux without its click handler for links in the page, a chat's or a plain-text
        // message's: it starts xdg-open, so the browser didn't come forward. They're new windows
        // then, as the links in a message's frame are: `open_link`.)
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(!cfg!(target_os = "linux")).build())
        .plugin(tauri_plugin_dialog::init())
        // Paste as plain text (⇧⌘V / Ctrl+Shift+V) reads the clipboard's text itself.
        .plugin(tauri_plugin_clipboard_manager::init())
        // Starting at login: the registry on Windows, an autostart entry on Linux (macOS: a
        // login item, login_item.rs; the plugin isn't used there)
        // entry on Linux; started with STARTED_AT_LOGIN.
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![STARTED_AT_LOGIN])))
        .register_asynchronous_uri_scheme_protocol("mailimg", mail_image_protocol)
        // Every window learns the system's clock (24-hour or not) before its scripts run.
        .plugin(tauri::plugin::Builder::<tauri::Wry>::new("clock").js_init_script(clock::init_script()).build());
    // Updating itself: only a build made by CI with the signing key has the updater's
    // configuration (see `updater`); without it the plugin isn't there and Settings says so.
    let context = tauri::generate_context!();
    let builder = if updater::enabled(context.config()) {
        builder.plugin(tauri_plugin_updater::Builder::new().build()).manage(Arc::new(updater::UpdateState::default()))
    } else {
        builder
    };
    builder
        .setup(|app| {
            init_logging(app.path().app_log_dir().ok());
            tracing::info!(version = version_label(), "starting");
            create_main_window(app)?;
            #[cfg(target_os = "macos")]
            login_item::replace_old_launch_agent();
            notify::init(app.handle());
            scroll_lift::start(app.handle().clone());
            mailto_links(app);
            if let Ok(dir) = opened_attachments_dir(app.handle()) {
                let _ = std::fs::remove_dir_all(dir);
            }
            // PDFs are read for search by this program started again (`pdf_helper`), never here.
            match std::env::current_exe() {
                Ok(exe) => mail_core::mime::set_pdf_reader(move |data| {
                    mail_core::pdf_helper::read(&exe, &[mail_core::pdf_helper::FLAG], &[], data, mail_core::pdf_helper::TIME_LIMIT)
                }),
                Err(e) => tracing::warn!("no search in PDFs: {e}"),
            }
            let dir = app.path().app_data_dir()?;
            let core = match Core::open(&dir, Secrets::keyring(&dir)) {
                Ok(core) => Arc::new(core),
                Err(e) => {
                    cannot_open(app.handle(), &e);
                    return Ok(());
                }
            };
            tracing::info!("data directory: {}", dir.display());
            // Files copied for drafts opened from server drafts (`draft_attachment_files`) that
            // no draft or queued message uses any more.
            match core.unused_draft_file_dirs(&dir.join("draft-files")) {
                Ok(dirs) => {
                    for d in dirs {
                        let _ = std::fs::remove_dir_all(d);
                    }
                }
                Err(e) => tracing::warn!("draft files: {e:#}"),
            }
            app.manage(core.clone());
            // (On macOS a file isn't an argument: `mailto_links`.)
            let cwd = std::env::current_dir().unwrap_or_default();
            open_message_files(app.handle(), message_files(std::env::args().skip(1), &cwd));
            // AI apps (MCP): listening, though they can do nothing until allowed in Settings.
            let mcp_state = Arc::new(mcp::McpState::load(app.handle()));
            app.manage(mcp_state.clone());
            mcp::start(app.handle().clone(), core.clone(), mcp_state);
            tauri::async_runtime::spawn(health_log());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Sync tasks are spawned onto Tauri's tokio runtime from inside it.
                if let Err(e) = core.start() {
                    tracing::error!("starting sync: {e:#}");
                }
                let drafts = core.clone();
                tauri::async_runtime::spawn(async move { drafts.upload_drafts().await });
                forward_events(handle, core).await;
            });
            Ok(())
        })
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            take_mailto_links,
            scroll_lift::scroll_lift_available,
            scroll_lift::runs_on_x11,
            close_anyway,
            quit_app,
            minimize_window,
            draft_saved,
            start_at_login,
            set_start_at_login,
            export_plan,
            export_account,
            cancel_export,
            export_status,
            remove_account,
            enable_graph,
            disable_graph,
            set_mail_graph,
            add_shared_mailbox,
            default_mail_status,
            make_default_mail,
            forget_address,
            list_accounts,
            add_account,
            list_folders,
            open_folder,
            list_messages,
            list_groups,
            list_signatures,
            sender_messages,
            list_cards,
            save_card,
            save_local_group,
            delete_local_group,
            set_card_group,
            delete_card,
            ai_status,
            ai_set_key,
            ai_run,
            ai_cancel,
            save_signature,
            delete_signature,
            set_signature_defaults,
            get_message,
            get_sync_status,
            check_now,
            set_read,
            set_allow_remote,
            list_threads,
            mark_folder_read,
            empty_folder,
            create_folder,
            delete_folder,
            rename_folder,
            move_folder,
            pending_actions,
            list_item_ids,
            selection_info,
            sender_folders,
            sender_icon,
            allow_remote_sender,
            allow_remote_domain,
            unsubscribe,
            unsubscribe_counts,
            answer_invite,
            account_logos,
            google_status,
            mcp_status,
            set_mcp_settings,
            mcp_log,
            mcp_answer,
            message_source,
            set_google_client,
            google_connect,
            google_disconnect,
            outlook_contacts_connect,
            directory_connect,
            directory_disconnect,
            directory_search,
            google_sync,
            contact_details,
            set_card_photo,
            set_account_logo,
            remote_senders,
            domain_rules,
            set_domain_rules,
            attachment_search,
            set_attachment_search,
            identities,
            save_identity,
            delete_identity,
            http_pictures,
            set_http_pictures,
            settings_file,
            settings_offer,
            settings_import,
            settings_sync_state,
            set_settings_sync,
            settings_sync,
            settings_sync_answer,
            set_remote_sender,
            get_thread,
            list_chats,
            set_chat,
            set_chat_name,
            update_password,
            change_smtp_server,
            set_keep_attachments,
            set_account_notifications,
            set_display_name,
            set_account_order,
            set_account_mark,
            set_account_nickname,
            detect_provider,
            add_microsoft_account,
            microsoft_sign_in_again,
            add_google_account,
            google_sign_in,
            cancel_sign_in,
            account_storage,
            attachment_counts,
            ui_log,
            remove_attachments,
            disk_usage,
            compact_storage,
            search_messages,
            search_index_of,
            search_ids,
            search_groups,
            result_folders,
            message_in_folder,
            open_attachment,
            drag_attachment,
            attachment_matches,
            save_attachment,
            save_all_attachments,
            save_attachment_as,
            save_message_as,
            save_image_as,
            image_data,
            draft_attachment_files,
            reveal_path,
            app_version,
            apply_action,
            move_to_account,
            copy_to_account,
            undo_action,
            index_of,
            locate_message,
            next_unread,
            show_log,
            send_message,
            reply_context,
            save_draft,
            open_draft,
            delete_draft,
            open_compose,
            open_settings,
            open_print,
            settings_shown,
            file_info,
            account_details,
            show_data_dir,
            open_devtools,
            suggest_addresses,
            cancel_send,
            unsent,
            send_again,
            scheduled,
            reschedule_send,
            scheduled_draft,
            edit_scheduled,
            list_tags,
            set_tag,
            delete_tag,
            notify::set_notifications,
            notify::test_notification,
            updater::update_status,
            updater::check_for_update,
            updater::install_update,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // ⌘Q (or the like) with an export running: ask first.
            if let tauri::RunEvent::ExitRequested { api, code: None, .. } = &_event {
                // The mail data couldn't be opened: its message is still to be read (closing it
                // quits).
                if SAYING_CANNOT_OPEN.load(std::sync::atomic::Ordering::SeqCst) || ask_before_closing(_app, true) {
                    api.prevent_exit();
                }
            }
            // macOS: the Dock icon clicked (or the app opened again) brings the main window
            // back after ⌘W hid it.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &_event {
                if let Some(w) = _app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }

        });
}

/// `Email --mcp`: relay an MCP client to the running app (see `mcp`). The exit code.
pub fn mcp_bridge() -> i32 {
    mcp::bridge()
}

#[cfg(test)]
mod message_file_tests {
    use super::*;

    #[test]
    fn message_files_among_what_the_app_is_started_with() {
        let cwd = std::env::temp_dir();
        let url = tauri::Url::from_file_path(cwd.join("Årets plan.EML")).unwrap().to_string();
        let given = ["--at-login", "mailto:jane@example.com", "notes.txt", "a message.eml", &url, "file:///", "eml"].map(String::from);
        assert_eq!(message_files(given.into_iter(), &cwd), [cwd.join("a message.eml"), cwd.join("Årets plan.EML")]);
    }
}
