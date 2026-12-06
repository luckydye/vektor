//! Headless data layer for vektor.
//!
//! This crate is the part between the database / object storage and the API
//! routes: repository-style functions (`get_document`, `put_file`, ...) with no
//! HTTP, no sessions and no authorization.
//!
//! **Authorization is the consumer's job.** The crate stores and returns ACL
//! entries and the data needed to decide (grants, resource ancestry), but never
//! takes a principal and never refuses a call because of who is making it.
//!
//! **The global database is the consumer's.** Users, sessions, groups and the
//! index of spaces live there; the core gets a space's database location from a
//! [`platform::locator::SpaceLocator`] and only ever opens space databases.

/// A `&'static regex::Regex` for a literal pattern, compiled on first use.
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
pub mod jobs;
pub mod platform;
pub mod search;
pub mod secrets;
pub mod series;
pub mod space;
pub mod time;
pub mod wire;

pub use error::{Error, Result};