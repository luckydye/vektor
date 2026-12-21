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
pub mod git;
pub mod jobs;
pub mod platform;
pub mod search;
pub mod secrets;
pub mod series;
pub mod space;
pub mod time;
pub mod wire;

pub use error::{Error, Result};