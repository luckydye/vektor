//! The page's location provider on iOS, where the webview has none of its own. The page asks
//! `window.vektorLocation` for fixes, the app carries those requests over IPC, and CoreLocation
//! answers. Watches keep running while the app is in the background when the page asked for it.
//!
//! Android implements the same messages in `android.rs`; there the system's `LocationManager`
//! and a location foreground service answer them.

#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "ios")]
pub use ios::{clear, get, init, set_background, watch};

#[cfg(target_os = "android")]
pub use crate::android::{
    location_clear as clear, location_get as get, location_init as init,
    location_set_background as set_background, location_watch as watch,
};

/// The development window has no location provider.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn init(_: futures::channel::mpsc::UnboundedSender<crate::PageEvent>, _: &mut gpui::App) {}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn get(_: u64, _: bool, _: bool, _: &gpui::App) {}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn watch(_: u64, _: bool, _: bool, _: &gpui::App) {}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn clear(_: u64, _: &gpui::App) {}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn set_background(_: bool, _: &gpui::App) {}
