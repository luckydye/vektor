//! Android's default-assistant bridge. The page asks through `PageMessage` and the activity
//! answers with `AssistantEvent`; other platforms have no assistant role.

#[cfg(target_os = "android")]
pub use crate::android::{
    assistant_refresh_status as refresh_status, assistant_request_role as request_role,
    assistant_set_audio as set_audio, assistant_speak as speak,
    assistant_stop_speaking as stop_speaking, assistant_listen as listen,
    assistant_stop_listening as stop_listening,
};

#[cfg(not(target_os = "android"))]
pub fn listen(_: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn stop_listening(_: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn refresh_status(_: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn request_role(_: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn set_audio(_: bool, _: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn speak(_: &str, _: &gpui::App) {}

#[cfg(not(target_os = "android"))]
pub fn stop_speaking(_: &gpui::App) {}
