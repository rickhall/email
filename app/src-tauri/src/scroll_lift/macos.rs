//! macOS: the system's scroll events have a phase, and the one that ends the touch is `Ended`
//! (or `Cancelled`); the momentum that follows has a phase of its own. This watches for it, on
//! trackpads and on the Magic Mouse's surface alike.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2_app_kit::{NSEvent, NSEventMask, NSEventPhase};
use tauri::{AppHandle, Emitter};

/// Starts watching, for as long as the app runs. Called on the main thread (setup).
pub fn watch(app: AppHandle) -> bool {
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event for the duration of the call.
        let phase = unsafe { event.as_ref() }.phase();
        if phase.contains(NSEventPhase::Ended) || phase.contains(NSEventPhase::Cancelled) {
            let _ = app.emit("scroll-lift", ());
        }
        // The event goes on to the window as it was.
        event.as_ptr()
    });
    // SAFETY: the handler returns the event it was given.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &handler) };
    // The monitor and its handler stay for the life of the app.
    std::mem::forget(monitor);
    std::mem::forget(handler);
    true
}
