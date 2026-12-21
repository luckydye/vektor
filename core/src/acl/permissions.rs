use serde::{Deserialize, Serialize};

pub const PUBLIC_GROUP: &str = "public";
pub const DENIED: &str = "denied";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceType {
    Space,
    Document,
    DocumentTree,
    Category,
    Extension,
    Feature,
}

impl ResourceType {
    pub const ALL: [ResourceType; 6] = [
        ResourceType::Space,
        ResourceType::Document,
        ResourceType::DocumentTree,
        ResourceType::Category,
        ResourceType::Extension,
        ResourceType::Feature,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ResourceType::Space => "space",
            ResourceType::Document => "document",
            ResourceType::DocumentTree => "document_tree",
            ResourceType::Category => "category",
            ResourceType::Extension => "extension",
            ResourceType::Feature => "feature",
        }
    }

    pub fn parse(value: &str) -> Option<ResourceType> {
        ResourceType::ALL.iter().copied().find(|t| t.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    Viewer,
    Editor,
    Owner,
}

impl Permission {
    pub const ALL: [Permission; 3] = [Permission::Viewer, Permission::Editor, Permission::Owner];

    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Viewer => "viewer",
            Permission::Editor => "editor",
            Permission::Owner => "owner",
        }
    }

    pub fn parse(value: &str) -> Option<Permission> {
        Permission::ALL.iter().copied().find(|p| p.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AclKind {
    Token,
    Link,
    Bot,
}

impl AclKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AclKind::Token => "token",
            AclKind::Link => "link",
            AclKind::Bot => "bot",
        }
    }
}

pub fn bot_principal(channel_id: &str) -> String {
    format!("bot:{channel_id}")
}

pub fn channel_of_bot_principal(principal: &str) -> Option<&str> {
    principal.strip_prefix("bot:")
}

pub fn is_valid_group_name(name: &str) -> bool {
    let len = name.chars().count();
    (1..=64).contains(&len)
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_names() {
        assert!(is_valid_group_name("team.a:b_c-1"));
        assert!(!is_valid_group_name(""));
        assert!(!is_valid_group_name("a b"));
        assert!(!is_valid_group_name("a\"b"));
        assert!(!is_valid_group_name("a%"));
        assert!(!is_valid_group_name(&"a".repeat(65)));
        assert!(is_valid_group_name(&"a".repeat(64)));
    }

    #[test]
    fn bot_names() {
        assert_eq!(AclKind::Bot.as_str(), "bot");
        assert_eq!(serde_json::to_string(&AclKind::Bot).unwrap(), r#""bot""#);
        assert_eq!(bot_principal("ch_1"), "bot:ch_1");
        assert_eq!(channel_of_bot_principal("bot:ch_1"), Some("ch_1"));
        assert_eq!(channel_of_bot_principal("bot:"), Some(""));
        assert_eq!(channel_of_bot_principal("user_1"), None);
    }

    #[test]
    fn parse_round_trips() {
        for t in ResourceType::ALL {
            assert_eq!(ResourceType::parse(t.as_str()), Some(t));
        }
    }
}
