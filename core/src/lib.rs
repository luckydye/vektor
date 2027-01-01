macro_rules! static_regex {
    ($pattern:expr) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($pattern).expect("valid regex"))
    }};
}
pub(crate) use static_regex;

pub mod blob;
pub mod db;
pub mod digest;
pub mod error;
pub mod schema;

pub mod acl;
pub mod ai;
pub mod canvas;
pub mod documents;
pub mod files;
#[cfg(not(target_arch = "wasm32"))]
pub mod git;
#[cfg(target_arch = "wasm32")]
pub mod git {
    #[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    pub struct RefUpdate {
        pub name: String,
        pub from: Option<String>,
        pub to: Option<String>,
    }
}
#[cfg(target_arch = "wasm32")]
pub mod wasm;
pub mod jobs;
pub mod platform;
pub mod quota;
pub mod search;
pub mod secrets;
pub mod series;
pub mod space;
pub mod time;
pub mod wire;

pub use error::{Error, Result};