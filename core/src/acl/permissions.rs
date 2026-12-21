use serde::{Deserialize, Serialize};

/// The resource types the core itself reads; a grant accepts any other name too.
pub mod resource_type {
    pub const SPACE: &str = "space";
    pub const DOCUMENT: &str = "document";
    pub const DOCUMENT_TREE: &str = "document_tree";
    pub const CATEGORY: &str = "category";
    pub const FEATURE: &str = "feature";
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
    }
}
