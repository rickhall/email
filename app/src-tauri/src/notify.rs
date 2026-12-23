//! Desktop notifications for new mail in an Inbox (also while the window is the one in use,
//! unless turned off in Settings), and for snoozed mail whose time came.
//! Clicking one brings the window up on the message (or, for several, on the Inbox).
//!
//! On macOS through UNUserNotificationCenter (`mac`): what macOS shows, lists under System
//! Settings › Notifications, and asks permission for the first time. (notify-rust's macOS
//! path, the old NSUserNotification, is dropped by macOS without a word.) A build that isn't an
//! app bundle (`tauri dev`) has no bundle identifier for it, and falls back to notify-rust.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mail_core::Core;
use mail_core::model::{AccountNotifications, ChatNote, FolderRole, NewMessage};
use serde::Serialize;
use tauri::{Emitter, Manager};

/// The UI's settings (Settings › Notifications), pushed at startup and on every change: new
/// mail notifies at all; also while the window is the one in use; and says who it's from and
/// its subject (off: only that there's mail, for screens others can see).
static ENABLED: AtomicBool = AtomicBool::new(true);
static WHILE_IN_USE: AtomicBool = AtomicBool::new(true);
static DETAILS: AtomicBool = AtomicBool::new(true);

/// Notifications whose click is still awaited, each on a thread of its own. Unattended ones
/// pile up (GNOME keeps them until dismissed), so past this many new ones aren't clickable.
static WAITING: AtomicUsize = AtomicUsize::new(0);
const MAX_WAITING: usize = 32;

#[tauri::command]
pub fn set_notifications(enabled: bool, while_in_use: Option<bool>, details: Option<bool>) {
    ENABLED.store(enabled, Ordering::Relaxed);
    WHILE_IN_USE.store(while_in_use.unwrap_or(true), Ordering::Relaxed);
    DETAILS.store(details.unwrap_or(true), Ordering::Relaxed);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenPayload {
    folder_id: i64,
    id: Option<i64>,
    /// The message isn't in this app's copy anywhere now (moved or deleted elsewhere, and not
    /// yet synced where it went): the folder opens, with a note.
    gone: bool,
}

/// The Message-ID headers of messages notified about, newest last: a click finds the message
/// by it if another app moved it in the meantime (its row here is then made anew where it
/// went). In memory only: a notification from before a restart opens the old place or nothing.
static HEADERS: Mutex<VecDeque<(i64, String)>> = Mutex::new(VecDeque::new());
const MAX_HEADERS: usize = 256;

fn remember_header(core: &Core, id: i64) {
    let Ok(Some(header)) = core.message_id_header(id) else { return };
    let mut h = HEADERS.lock().unwrap_or_else(|e| e.into_inner());
    if h.len() >= MAX_HEADERS {
        h.pop_front();
    }
    h.push_back((id, header));
}

fn header_of(id: i64) -> Option<String> {
    HEADERS.lock().unwrap_or_else(|e| e.into_inner()).iter().rev().find(|(i, _)| *i == id).map(|(_, h)| h.clone())
}

pub fn init(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    if !mac::init(app) {
        // Without this, macOS attributes the notifications (and their clicks) to another app.
        let _ = notify_rust::set_application("dev.mailclient.desktop");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn new_mail(app: &tauri::AppHandle, core: &Core, account_id: i64, folder_id: i64, messages: Vec<NewMessage>) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let is_inbox = core
        .folders(account_id)
        .ok()
        .and_then(|fs| fs.into_iter().find(|f| f.id == folder_id))
        .is_some_and(|f| f.role == Some(FolderRole::Inbox));
    if !is_inbox {
        return;
    }
    let own = core.account_notifications(account_id).unwrap_or_default();
    let Some((details, sound)) = shown(DETAILS.load(Ordering::Relaxed), own, false) else {
        tracing::info!(account_id, count = messages.len(), "new mail in an account that doesn't notify of it");
        return;
    };
    if !WHILE_IN_USE.load(Ordering::Relaxed) && in_use(app) {
        tracing::info!(folder_id, count = messages.len(), "new mail while the window is in use: no notification");
        return;
    }
    let accounts = core.accounts().unwrap_or_default();
    let Some(account) = accounts.iter().find(|a| a.id == account_id) else { return };
    // Mail you sent yourself (to yourself, or Cc'd) isn't news.
    let messages: Vec<NewMessage> =
        messages.into_iter().filter(|m| !m.from_addr.eq_ignore_ascii_case(&account.email)).collect();
    // A chat's (#131): one each, told apart from mail (who, in which chat, what they wrote, and
    // the instant-message sound), as there's often an answer waiting for it. A few at most.
    let (chats, messages): (Vec<_>, Vec<_>) =
        messages.into_iter().map(|m| (core.chat_note(m.id).ok().flatten(), m)).partition(|(c, _)| c.is_some());
    for (c, m) in chats.into_iter().take(3) {
        let (summary, mut body) = chat_text(sender(&m), &c.unwrap(), details);
        if accounts.len() > 1 && details {
            body = format!("{body}\n{}", account.email);
        }
        tracing::info!(account = account.email, "new chat message notification");
        remember_header(core, m.id);
        show(app, summary, body, folder_id, Some(m.id), CHAT_CATEGORY, sound);
    }
    let messages: Vec<NewMessage> = messages.into_iter().map(|(_, m)| m).collect();
    let Some(first) = messages.first() else { return };

    let (summary, mut body, target) = match (messages.len(), details) {
        (1, true) => (sender(first).to_string(), subject(first).to_string(), Some(first.id)),
        (1, false) => ("New mail".to_string(), String::new(), Some(first.id)),
        (n, true) => (format!("{n} new messages"), senders(&messages), None),
        (n, false) => (format!("{n} new messages"), String::new(), None),
    };
    if accounts.len() > 1 && details {
        body = format!("{body}\n{}", account.email);
    }
    tracing::info!(account = account.email, count = messages.len(), "new mail notification");
    if let Some(t) = target {
        remember_header(core, t);
    }
    show(app, summary, body, folder_id, target, "email.arrived", sound);
}

/// How an account's notification shows, Settings › Notifications' `details` and the account's
/// own (its Notifications tab) together: (with who it's from and the subject, with a sound).
/// None: not at all, for new mail in an account that doesn't notify of it. A snoozed message
/// coming back shows either way (a reminder the user asked for), unless the account is muted
/// (#110): then nothing does.
fn shown(details: bool, own: AccountNotifications, snoozed: bool) -> Option<(bool, bool)> {
    (!own.muted && (own.new_mail || snoozed)).then_some((details && own.details, own.sound))
}

/// Settings › Notifications › Send a test notification: one now, whatever the window. A click
/// only brings the window up.
#[tauri::command]
pub fn test_notification(app: tauri::AppHandle) {
    tracing::info!("test notification");
    show(&app, "Email".into(), "Notifications work: new mail shows like this while you're in another app.".into(), 0, None, "email", true);
}

/// Snoozed mail whose time came: a reminder you asked for, so shown even while the window is in
/// use, and in an account that doesn't notify of new mail (its details and sound as it says).
pub fn snooze_due(app: &tauri::AppHandle, core: &Core, account_id: i64, folder_id: i64, messages: Vec<NewMessage>) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let Some(first) = messages.first() else { return };
    let accounts = core.accounts().unwrap_or_default();
    let Some(account) = accounts.iter().find(|a| a.id == account_id) else { return };
    let own = core.account_notifications(account_id).unwrap_or_default();
    let Some((details, sound)) = shown(DETAILS.load(Ordering::Relaxed), own, true) else { return };
    let (summary, mut body, target) = match (messages.len(), details) {
        (1, true) => ("Snoozed message is back".to_string(), format!("{}\n{}", subject(first), sender(first)), Some(first.id)),
        (1, false) => ("Snoozed message is back".to_string(), String::new(), Some(first.id)),
        (n, true) => (format!("{n} snoozed messages are back"), senders(&messages), None),
        (n, false) => (format!("{n} snoozed messages are back"), String::new(), None),
    };
    if accounts.len() > 1 && details {
        body = format!("{body}\n{}", account.email);
    }
    tracing::info!(account = account.email, count = messages.len(), "snooze notification");
    if let Some(t) = target {
        remember_header(core, t);
    }
    show(app, summary, body, folder_id, target, "email", sound);
}

/// A chat message's notification (the freedesktop category for instant messages, which some
/// servers show apart; its sounds are the instant-message ones too).
const CHAT_CATEGORY: &str = "im.received";

/// The sound a notification asks for: Linux's sound theme's name, Windows' (a chat's are the
/// instant-message ones, mail's the new-mail ones; macOS has one).
fn sound_names(category: &str) -> (&'static str, &'static str) {
    if category == CHAT_CATEGORY { ("message-new-instant", "IM") } else { ("message-new-email", "Mail") }
}

/// A chat message's notification, title and text: who wrote it and in which chat (by the user's
/// own name for it, if it has one), and the start of what they wrote; with the details hidden (Settings › Notifications), only that it's one.
fn chat_text(sender: &str, note: &ChatNote, details: bool) -> (String, String) {
    if !details {
        return ("New chat message".to_string(), String::new());
    }
    let mut subject = note.subject.trim();
    // Without the "Re:"s every reply adds (and other languages').
    while let Some(p) = ["re:", "fwd:", "fw:", "aw:", "sv:", "vs:", "antw:", "wg:", "tr:"]
        .iter()
        .find(|p| subject.get(..p.len()).is_some_and(|h| h.eq_ignore_ascii_case(p)))
    {
        subject = subject[p.len()..].trim_start();
    }
    let subject = note.name.as_deref().unwrap_or(subject);
    let summary = if subject.is_empty() { sender.to_string() } else { format!("{sender} · {subject}") };
    let text: String = match &note.reaction {
        Some(emoji) => format!("Reacted {emoji}"),
        None => note.text.as_deref().unwrap_or("").trim().chars().take(200).collect(),
    };
    (summary, text)
}

/// Show a notification on a thread of its own; a click opens `target` (or the folder). `sound`:
/// it asks for one (the system's settings decide); false, silent (an account's Notifications tab).
fn show(app: &tauri::AppHandle, summary: String, body: String, folder_id: i64, target: Option<i64>, category: &'static str, sound: bool) {
    #[cfg(target_os = "macos")]
    if mac::show(&summary, &body, folder_id, target, sound) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let clickable = WAITING.fetch_add(1, Ordering::SeqCst) < MAX_WAITING;
        // Linux: sent and waited on here, to have the click's activation token (`activation`).
        #[cfg(all(unix, not(target_os = "macos")))]
        match activation::notify(&summary, &body, category, clickable, sound) {
            Ok(click) => {
                if let Some(token) = click {
                    activation::present(&app, token);
                    open(&app, folder_id, target);
                }
                WAITING.fetch_sub(1, Ordering::SeqCst);
                return;
            }
            Err(e) => tracing::info!("notifying over D-Bus: {e}; through notify-rust instead"),
        }
        let mut n = notify_rust::Notification::new();
        n.appname("Email").summary(&summary).body(&body);
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            // A sound only when asked for (GNOME plays none otherwise), from the sound theme:
            // the system's per-app Sound setting then decides, as macOS's does there.
            n.icon("mail-app")
                .hint(notify_rust::Hint::DesktopEntry("Email".into()))
                .hint(notify_rust::Hint::Category(category.into()));
            if sound {
                n.sound_name(sound_names(category).0);
            } else {
                n.hint(notify_rust::Hint::SuppressSound(true));
            }
        }
        #[cfg(not(all(unix, not(target_os = "macos"))))]
        let _ = category;
        // Windows names a toast by its app's AppUserModelID: the installer gives the Start menu
        // shortcut the bundle identifier, so this says "Email" (otherwise PowerShell's). A toast
        // without a sound named is silent, so it names Windows' new-mail sound; Windows' own
        // settings for the app then decide, as macOS's and GNOME's do.
        #[cfg(target_os = "windows")]
        {
            n.app_id("dev.mailclient.desktop");
            if sound {
                n.sound_name(sound_names(category).1);
            }
        }
        #[cfg(not(any(target_os = "windows", all(unix, not(target_os = "macos")))))]
        let _ = sound;
        if clickable {
            n.action("default", "Open");
        }
        match n.show() {
            Ok(handle) if clickable => handle.wait_for_action(|action| {
                if action == "default" {
                    open(&app, folder_id, target);
                }
            }),
            Ok(_) => {}
            Err(e) => tracing::warn!("showing a notification: {e}"),
        }
        WAITING.fetch_sub(1, Ordering::SeqCst);
    });
}

fn subject(m: &NewMessage) -> &str {
    let s = m.subject.trim();
    if s.is_empty() { "(no subject)" } else { s }
}

/// The window is up and in use: the new mail shows in the list, no need to interrupt.
fn in_use(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) && w.is_focused().unwrap_or(false)
    })
}

fn sender(m: &NewMessage) -> &str {
    let name = m.from_name.trim();
    if name.is_empty() { m.from_addr.trim() } else { name }
}

/// "From Ann, Bob and 3 others": distinct senders in arrival order.
fn senders(messages: &[NewMessage]) -> String {
    let mut names: Vec<&str> = Vec::new();
    for m in messages {
        let s = sender(m);
        if !names.contains(&s) {
            names.push(s);
        }
    }
    match names.as_slice() {
        [] => String::new(),
        [a] => format!("From {a}"),
        [a, b] => format!("From {a} and {b}"),
        [a, b, c] => format!("From {a}, {b} and {c}"),
        [a, b, rest @ ..] => format!("From {a}, {b} and {} others", rest.len()),
    }
}

fn open(app: &tauri::AppHandle, folder_id: i64, id: Option<i64>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    // 0: a test notification, nothing to open.
    if folder_id == 0 {
        return;
    }
    // The message may have moved since (archived or deleted in another app): open it where it
    // is now.
    let core = app.try_state::<Arc<Core>>();
    let payload = match (id, core) {
        (Some(id), Some(core)) => match core.whereabouts(folder_id, id, header_of(id).as_deref()) {
            Ok(Some((now_in, now_id))) => {
                if (now_in, now_id) != (folder_id, id) {
                    tracing::info!(folder_id, now_in, "notification click: the message moved since");
                }
                OpenPayload { folder_id: now_in, id: Some(now_id), gone: false }
            }
            Ok(None) => {
                tracing::info!(folder_id, "notification click: the message isn't here anymore");
                OpenPayload { folder_id, id: None, gone: true }
            }
            Err(e) => {
                tracing::warn!("notification click: finding the message: {e:#}");
                OpenPayload { folder_id, id: Some(id), gone: false }
            }
        },
        _ => OpenPayload { folder_id, id, gone: false },
    };
    let _ = app.emit("open-message", payload);
}

/// Linux: a click on a notification brings the window up where it is, on another virtual
/// desktop too. A window can't take the focus on its own under Wayland; GNOME (and KDE) send a
/// token with the click, the `ActivationToken` signal just before `ActionInvoked`, and a window
/// presented with it is switched to. Both go only to the connection that sent the notification,
/// and notify-rust doesn't pass the token on, so the notification is sent and waited on here
/// (the same `Notify` call), and the token handed to GTK
/// (`gdk_wayland_display_set_startup_notification_id`: the next present activates through
/// xdg-activation). Without one (an older notification server, X11), the window comes up as
/// before; without D-Bus, notify-rust shows it.
#[cfg(all(unix, not(target_os = "macos")))]
mod activation {
    use std::collections::HashMap;

    use futures_lite::StreamExt;
    use tauri::Manager;
    use zbus::Variant;

    const IFACE: &str = "org.freedesktop.Notifications";

    /// Show it and wait until it's clicked (`Some`, with the token if one came) or closed.
    /// Not clickable: shown, not waited on.
    pub fn notify(summary: &str, body: &str, category: &str, clickable: bool, sound: bool) -> zbus::Result<Option<Option<String>>> {
        zbus::block_on(async {
            let c = zbus::Connection::session().await?;
            // (Most servers send these to the notification's sender alone; some broadcast.)
            let proxy = zbus::fdo::DBusProxy::new(&c).await?;
            for member in ["ActivationToken", "ActionInvoked", "NotificationClosed"] {
                let rule = zbus::MatchRule::builder()
                    .msg_type(zbus::message::Type::Signal)
                    .interface(IFACE)
                    .member(member)
                    .build()?;
                proxy.add_match_rule(rule).await?;
            }
            // Listening before it's shown: a quick click isn't missed.
            let mut stream = zbus::MessageStream::from(&c);
            let actions: &[&str] = if clickable { &["default", "Open"] } else { &[] };
            // A sound only when asked for (GNOME plays none otherwise), from the sound theme:
            // the system's per-app Sound setting then decides, as macOS's does there. Silent:
            // none named, and servers that play one anyway are asked not to.
            let mut hints: HashMap<&str, Variant<'_>> = HashMap::from([
                ("desktop-entry", Variant::from("Email")),
                ("category", Variant::from(category)),
            ]);
            if sound {
                hints.insert("sound-name", Variant::from(super::sound_names(category).0));
            } else {
                hints.insert("suppress-sound", Variant::from(true));
            }
            let reply = c
                .call_method(
                    Some(IFACE),
                    "/org/freedesktop/Notifications",
                    Some(IFACE),
                    "Notify",
                    &("Email", 0u32, "mail-app", summary, body, actions, hints, -1i32),
                )
                .await?;
            let id: u32 = reply.body().deserialize()?;
            if !clickable {
                return Ok(None);
            }
            let mut token = None;
            while let Some(msg) = stream.next().await {
                let Ok(msg) = msg else { continue };
                let header = msg.header();
                if header.message_type() != zbus::message::Type::Signal || header.interface().is_none_or(|i| i != IFACE) {
                    continue;
                }
                let signal = match header.member().map(|m| m.as_str()) {
                    Some("ActivationToken") => msg.body().deserialize::<(u32, String)>().ok().map(|(n, t)| Signal::Token(n, t)),
                    Some("ActionInvoked") => msg.body().deserialize::<(u32, String)>().ok().map(|(n, a)| Signal::Action(n, a)),
                    Some("NotificationClosed") => msg.body().deserialize::<(u32, u32)>().ok().map(|(n, _)| Signal::Closed(n)),
                    _ => None,
                };
                if let Some(end) = signal.and_then(|s| heard(id, &mut token, s)) {
                    return Ok(end);
                }
            }
            Ok(None)
        })
    }

    /// A notification server's signal, about notification `.0`.
    #[derive(Debug)]
    enum Signal {
        Token(u32, String),
        Action(u32, String),
        Closed(u32),
    }

    /// What `signal` means for notification `id`: clicked (`Some(Some(token))`, the token
    /// noted before it if one came), closed (`Some(None)`), or nothing yet.
    fn heard(id: u32, token: &mut Option<String>, signal: Signal) -> Option<Option<Option<String>>> {
        match signal {
            Signal::Token(n, t) if n == id => *token = Some(t),
            Signal::Action(n, a) if n == id && a == "default" => return Some(Some(token.take())),
            Signal::Closed(n) if n == id => return Some(None),
            _ => {}
        }
        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_click_comes_with_the_token_sent_before_it_for_that_notification() {
            let mut token = None;
            // Another notification's: not ours.
            assert_eq!(heard(5, &mut token, Signal::Token(4, "other".into())), None);
            assert_eq!(heard(5, &mut token, Signal::Action(4, "default".into())), None);
            assert_eq!(heard(5, &mut token, Signal::Closed(4)), None);
            assert_eq!(heard(5, &mut token, Signal::Token(5, "gnome-shell//1_TIME2".into())), None);
            assert_eq!(heard(5, &mut token, Signal::Action(5, "default".into())), Some(Some(Some("gnome-shell//1_TIME2".into()))));
            // No token (an older server): clicked all the same.
            let mut none = None;
            assert_eq!(heard(6, &mut none, Signal::Action(6, "default".into())), Some(Some(None)));
            // Dismissed: done, nothing to open.
            assert_eq!(heard(6, &mut none, Signal::Closed(6)), Some(None));
        }
    }

    /// Bring the window up with `token` (on the main thread, as GTK wants).
    pub fn present(app: &tauri::AppHandle, token: Option<String>) {
        let Some(token) = token else { return };
        let Some(w) = app.get_webview_window("main") else { return };
        let _ = w.unminimize();
        let _ = w.show();
        let _ = app.run_on_main_thread(move || {
            use gtk::glib::translate::ToGlibPtr;
            use gtk::prelude::*;
            let Ok(gw) = w.gtk_window() else { return };
            let display = gw.display();
            // (Under X11 there's nothing to hand it to.)
            if display.type_().name() != "GdkWaylandDisplay" {
                return;
            }
            let Ok(token) = std::ffi::CString::new(token) else { return };
            let raw: *mut gtk::gdk::ffi::GdkDisplay = display.to_glib_none().0;
            // SAFETY: a GdkWaylandDisplay (checked above), alive while `display` is; GTK copies
            // the string.
            unsafe { gdk_wayland_sys::gdk_wayland_display_set_startup_notification_id(raw.cast(), token.as_ptr()) };
            gw.present();
        });
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{AnyThread, define_class, msg_send};
    use objc2_foundation::{NSBundle, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNNotificationSound, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
    };

    /// Set when the notification center is in use (an app bundle); clicks go to this app.
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

    define_class!(
        // SAFETY: NSObject has no subclassing requirements; no Drop.
        #[unsafe(super(NSObject))]
        #[name = "EmailNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // Shown even while Email is the active app (a snooze coming back).
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                handler: &block2::DynBlock<dyn Fn()>,
            ) {
                let id = response.notification().request().identifier().to_string();
                if let (Some(app), Some((folder_id, target))) = (APP.get(), parse_id(&id)) {
                    super::open(app, folder_id, target);
                }
                handler.call(());
            }
        }
    );

    /// Use the notification center, and ask for permission (macOS asks the user once). False:
    /// not an app bundle, use notify-rust.
    pub fn init(app: &tauri::AppHandle) -> bool {
        if NSBundle::mainBundle().bundleIdentifier().is_none() {
            return false;
        }
        let _ = APP.set(app.clone());
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let delegate: Retained<Delegate> = unsafe { msg_send![super(Delegate::alloc().set_ivars(())), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds its delegate weakly: keep it for the app's life.
        std::mem::forget(delegate);
        let answered = RcBlock::new(|granted: Bool, error: *mut NSError| {
            if let Some(e) = unsafe { error.as_ref() } {
                tracing::warn!("notification permission: {}", e.localizedDescription());
            } else if !granted.as_bool() {
                tracing::info!("notifications are turned off for Email in System Settings");
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &answered,
        );
        true
    }

    /// Post one; false when the center isn't in use (then notify-rust shows it).
    pub fn show(summary: &str, body: &str, folder_id: i64, target: Option<i64>, sound: bool) -> bool {
        if APP.get().is_none() {
            return false;
        }
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(summary));
        content.setBody(&NSString::from_str(body));
        if sound {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let id = make_id(folder_id, target, SEQ.fetch_add(1, Ordering::Relaxed));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&id), &content, None);
        let done = RcBlock::new(|error: *mut NSError| {
            if let Some(e) = unsafe { error.as_ref() } {
                tracing::warn!("showing a notification: {}", e.localizedDescription());
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, Some(&done));
        true
    }

    /// A notification's identifier says what a click opens: "mail.<folder>.<message or ->.<n>".
    pub(super) fn make_id(folder_id: i64, target: Option<i64>, n: u64) -> String {
        format!("mail.{folder_id}.{}.{n}", target.map_or("-".to_string(), |t| t.to_string()))
    }

    pub(super) fn parse_id(id: &str) -> Option<(i64, Option<i64>)> {
        let mut parts = id.strip_prefix("mail.")?.split('.');
        let folder_id = parts.next()?.parse().ok()?;
        let target = match parts.next()? {
            "-" => None,
            t => Some(t.parse().ok()?),
        };
        Some((folder_id, target))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(name: &str) -> NewMessage {
        NewMessage { id: 1, from_name: name.into(), from_addr: format!("{name}@example.com"), subject: String::new() }
    }

    #[test]
    fn a_chat_message_says_who_in_which_chat_and_what() {
        let note = ChatNote { subject: "Re: RE: Saturday".into(), name: None, text: Some("  Running late, ten minutes\n".into()), reaction: None };
        assert_eq!(chat_text("Jane Doe", &note, true), ("Jane Doe · Saturday".to_string(), "Running late, ten minutes".to_string()));
        assert_eq!(chat_text("Jane Doe", &note, false), ("New chat message".to_string(), String::new()));
        assert_eq!(chat_text("Jane Doe", &ChatNote { subject: "Re:".into(), name: None, text: None, reaction: None }, true).0, "Jane Doe");
        let named = ChatNote { name: Some("Farmers market".into()), ..note.clone() };
        assert_eq!(chat_text("Jane Doe", &named, true).0, "Jane Doe · Farmers market");
        assert_eq!(chat_text("Jane Doe", &named, false).0, "New chat message");
        let reacted = ChatNote { reaction: Some("👍".into()), ..note.clone() };
        assert_eq!(chat_text("Jane Doe", &reacted, true).1, "Reacted 👍");
        assert_eq!(sound_names(CHAT_CATEGORY), ("message-new-instant", "IM"));
        assert_eq!(sound_names("email.arrived"), ("message-new-email", "Mail"));
    }

    #[test]
    fn sender_lists() {
        assert_eq!(senders(&[msg("Ann"), msg("Ann")]), "From Ann");
        assert_eq!(senders(&[msg("Ann"), msg("Bob")]), "From Ann and Bob");
        assert_eq!(senders(&[msg("Ann"), msg("Bob"), msg("Cy")]), "From Ann, Bob and Cy");
        assert_eq!(senders(&[msg("Ann"), msg("Bob"), msg("Cy"), msg("Di")]), "From Ann, Bob and 2 others");
        assert_eq!(sender(&msg("")), "@example.com");
    }

    #[test]
    fn an_account_shows_less_than_settings_never_more() {
        let usual = AccountNotifications::default();
        assert_eq!(shown(true, usual, false), Some((true, true)));
        // Settings › Notifications hides the details: for every account.
        assert_eq!(shown(false, usual, false), Some((false, true)));
        let hidden = AccountNotifications { details: false, ..usual };
        assert_eq!(shown(true, hidden, false), Some((false, true)));
        let silent = AccountNotifications { sound: false, ..usual };
        assert_eq!(shown(true, silent, true), Some((true, false)), "snoozed mail too");
        // No new mail: none of it, but snoozed mail still comes back, as the account says.
        let watched = AccountNotifications { new_mail: false, details: true, sound: false, muted: false };
        assert_eq!(shown(true, watched, false), None);
        assert_eq!(shown(true, watched, true), Some((true, false)));
        // Muted: nothing, snoozed mail neither (it comes back quietly), whatever else it says.
        let muted = AccountNotifications { muted: true, ..usual };
        assert_eq!(shown(true, muted, false), None);
        assert_eq!(shown(true, muted, true), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_click_finds_its_message() {
        use super::mac::{make_id, parse_id};
        assert_eq!(parse_id(&make_id(7, Some(1234), 3)), Some((7, Some(1234))));
        assert_eq!(parse_id(&make_id(7, None, 4)), Some((7, None)));
        assert_eq!(parse_id("something else"), None);
    }
}
