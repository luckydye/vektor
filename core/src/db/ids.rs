//! Prefixed ids, `<prefix>_<uuid v4>`. Port of `server/src/db/ids.ts`.

use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdType {
    AccessToken,
    Category,
    ChatSession,
    Comment,
    Document,
    EmailNotification,
    OauthIntegration,
    OauthIntegrationState,
    Preference,
    Property,
    Revision,
    Run,
    Runner,
    Secret,
    ShareLink,
    Space,
    WorkflowSchedule,
}

impl IdType {
    pub fn prefix(self) -> &'static str {
        match self {
            IdType::AccessToken => "token",
            IdType::Category => "category",
            IdType::ChatSession => "chat",
            IdType::Comment => "comment",
            IdType::Document => "doc",
            IdType::EmailNotification => "email_notification",
            IdType::OauthIntegration => "oauth",
            IdType::OauthIntegrationState => "oauth_state",
            IdType::Preference => "pref",
            IdType::Property => "prop",
            IdType::Revision => "rev",
            IdType::Run => "run",
            IdType::Runner => "runner",
            IdType::Secret => "secret",
            IdType::ShareLink => "share",
            IdType::Space => "space",
            IdType::WorkflowSchedule => "sched",
        }
    }
}

pub fn create_id(kind: IdType) -> String {
    format!("{}_{}", kind.prefix(), Uuid::new_v4())
}
