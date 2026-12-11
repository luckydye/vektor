use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerApp {
    pub id: &'static str,
    pub label: &'static str,
}

pub const SERVER_APPS: &[ServerApp] = &[
    ServerApp { id: "discord", label: "Discord bot" },
    ServerApp { id: "slack", label: "Slack bot" },
];

const DELEGATE_APP_LABELS: &[(&str, &str)] =
    &[("agent", "Agent"), ("mcp", "MCP client"), ("workflow", "Workflow")];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnBehalfOf {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attribution {
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_behalf_of: Option<OnBehalfOf>,
}

pub fn app_principal(app_id: &str) -> String {
    format!("app:{app_id}")
}

pub fn app_of_principal(principal: &str) -> Option<ServerApp> {
    SERVER_APPS.iter().copied().find(|app| app_principal(app.id) == principal)
}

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
        assert_eq!(app_label("slack"), "Slack bot");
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
