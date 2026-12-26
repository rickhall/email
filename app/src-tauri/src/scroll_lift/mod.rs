//! Telling the page when fingers lift from a trackpad or a Magic Mouse.
//!
//! The wheel events a web page gets say nothing of that (a hand held still sends nothing), but
//! the system's own scroll events do. The message list's swipe (`lib/swipe.ts`) acts on it as
//! Mail does: when the fingers let go. Each platform that can say so has a module here with
//! the same two-part contract, and the page needs nothing else:
//!
//! - `watch(app) -> bool` starts watching, for as long as the app runs, and says whether it
//!   could. Called once, on the main thread, at setup.
//! - While watching, it calls `app.emit("scroll-lift", ())` each time the fingers lift from a
//!   scroll gesture (not when its momentum ends: the touch).
//!
//! A platform without a module answers false, and the page falls back to what it can see (the
//! swipe acts when its bar is full). The command `scroll_lift_available` is how it asks.
//!
//! - macOS (`macos.rs`): `NSEvent` scroll phases, through a local event monitor.
//! - Linux: not done. GTK says so on the web view: its `scroll-event` has `is_stop()` for the
//!   fingers lifting from a touchpad (smooth scrolling), which `webkit2gtk`'s `WebView` lets one
//!   connect to without taking the event from WebKit (return `Propagation::Proceed`).
//! - Windows: not done. WebView2 gives the page the event, not the touch; the touchpad's own
//!   (WM_POINTER, or Precision Touchpad's input) would need a hook on the window.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::AppHandle;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(not(target_os = "macos"))]
mod platform {
    pub fn watch(_app: tauri::AppHandle) -> bool {
        false
    }
}

static AVAILABLE: AtomicBool = AtomicBool::new(false);

/// Start watching, where this system can say so (see the module's notes).
pub fn start(app: AppHandle) {
    AVAILABLE.store(platform::watch(app), Ordering::Relaxed);
}

/// Whether `scroll-lift` events will come: the page acts on a swipe's lift only if they do.
#[tauri::command]
pub fn scroll_lift_available() -> bool {
    AVAILABLE.load(Ordering::Relaxed)
}
