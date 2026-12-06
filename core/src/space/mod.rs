//! Space-wide tables of a space's own database: its metadata and settings,
//! members' preferences and profiles, secrets, extensions, integrations, the
//! audit log, the email outbox and the change sequence.

pub mod audit_logs;
pub mod change_seq;
pub mod email_notification_preferences;
pub mod email_outbox;
pub mod extensions;
pub mod handle;
pub mod oauth_integrations;
pub mod preferences;
pub mod space_secrets;
pub mod spaces;
pub mod user_preferences;
pub mod user_profiles;

pub use handle::SpaceHandle;