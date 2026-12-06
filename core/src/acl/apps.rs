//! Apps the server runs itself, each named after the extension that enables it,
//! and the attribution recorded on audit entries. Port of `server/src/acl/apps.ts`.
//!
//! An app acts as its own ACL principal, granted access like a user. Pure data.

use serde::{Deserialize, Serialize};

/// A server-run app: its id and display label.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerApp {
    pub id: &'static str,
    pub label: &'static str,
}

pub const SERVER_APPS: &[ServerApp] = &[ServerApp { id: "discord", label: "Discord bot" }];

/// Apps that act with the access of the user who started them, by id.
const DELEGATE_APP_LABELS: &[(&str, &str)] =
    &[("agent", "Agent"), ("mcp", "MCP client"), ("workflow", "Workflow")];

/// Who an action was performed for when that is not the principal whose access
/// it used.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnBehalfOf {
    /// A Vektor user when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    /// The name the person goes by in the app.
    pub name: String,
}

/// Which app performed an action, and for whom. Recorded on audit entries and
/// carried in job tokens (JSON `{"app", "onBehalfOf"?}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attribution {
    /// A server app, or the id of the extension whose job acted.
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_behalf_of: Option<OnBehalfOf>,
}

/// The principal id of an app, `app:<id>`.
pub fn app_principal(app_id: &str) -> String {
    format!("app:{app_id}")
}

/// The app a principal id names, or `None` for a user, group or token.
pub fn app_of_principal(principal: &str) -> Option<ServerApp> {
    SERVER_APPS.iter().copied().find(|app| app_principal(app.id) == principal)
}

/// A display name for an attribution's app; an extension shows as its id.
pub fn app_label(app_id: &str) -> String {
    if let Some(app) = SERVER_APPS.iter().find(|app| app.id == app_id) {
        return app.label.to_owned();
    }
    if let Some((_, label)) = DELEGATE_APP_LABELS.iter().find(|(id, _)| *id == app_id) {
        return (*label).to_owned();
    }
    app_id.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn principals_and_labels() {
        assert_eq!(app_principal("discord"), "app:discord");
        assert_eq!(app_of_principal("app:discord").map(|a| a.id), Some("discord"));
        assert!(app_of_principal("app:other").is_none());
        assert!(app_of_principal("user_1").is_none());
        assert_eq!(app_label("discord"), "Discord bot");
        assert_eq!(app_label("mcp"), "MCP client");
        assert_eq!(app_label("my-ext"), "my-ext");
    }

    #[test]
    fn attribution_json_shape() {
        let a = Attribution {
            app: "agent".into(),
            on_behalf_of: Some(OnBehalfOf { user_id: None, name: "Ann".into() }),
        };
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            r#"{"app":"agent","onBehalfOf":{"name":"Ann"}}"#
        );
    }
}
