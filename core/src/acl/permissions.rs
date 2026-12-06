use std::collections::HashMap;

use serde::{Deserialize, Serialize};

pub const PUBLIC_GROUP: &str = "public";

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

    pub fn level(self) -> i32 {
        match self {
            Permission::Viewer => 1,
            Permission::Editor => 3,
            Permission::Owner => 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Comment,
    ViewHistory,
    ViewAudit,
    ManageExtensions,
}

impl Feature {
    pub const ALL: [Feature; 4] = [
        Feature::Comment,
        Feature::ViewHistory,
        Feature::ViewAudit,
        Feature::ManageExtensions,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Feature::Comment => "comment",
            Feature::ViewHistory => "view_history",
            Feature::ViewAudit => "view_audit",
            Feature::ManageExtensions => "manage_extensions",
        }
    }

    pub fn parse(value: &str) -> Option<Feature> {
        Feature::ALL.iter().copied().find(|f| f.as_str() == value)
    }
}

pub type FeatureOverrides = HashMap<Feature, bool>;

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

pub fn event_author(source: &str) -> String {
    format!("event:{source}")
}

pub fn source_of_event_author(author: &str) -> Option<&str> {
    author.strip_prefix("event:")
}

pub fn is_valid_event_source(source: &str) -> bool {
    let mut chars = source.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    source.len() <= 64
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

pub const DENIED: &str = "denied";

pub fn is_valid_group_name(name: &str) -> bool {
    let len = name.chars().count();
    (1..=64).contains(&len)
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

pub fn permission_level(permission: &str) -> i32 {
    Permission::parse(permission).map(Permission::level).unwrap_or(0)
}

pub fn all_permissions() -> Vec<Permission> {
    Permission::ALL.to_vec()
}

pub fn all_features() -> Vec<Feature> {
    Feature::ALL.to_vec()
}

pub fn strongest_grant<T>(
    items: impl IntoIterator<Item = T>,
    permission_of: impl Fn(&T) -> &str,
) -> Option<T> {
    let mut best: Option<T> = None;
    for item in items {
        let better = match &best {
            None => true,
            Some(current) => {
                permission_level(permission_of(&item)) > permission_level(permission_of(current))
            }
        };
        if better {
            best = Some(item);
        }
    }
    best
}

pub fn weaker_permission<'a>(a: &'a str, b: &'a str) -> &'a str {
    if permission_level(a) <= permission_level(b) {
        a
    } else {
        b
    }
}

pub fn highest_permission<'a>(
    permissions: impl IntoIterator<Item = &'a str>,
) -> Option<Permission> {
    let roles: Vec<Permission> = permissions.into_iter().filter_map(Permission::parse).collect();
    strongest_grant(roles, |role| role.as_str())
}

pub fn permissions_at_least(min_permission: &str) -> Vec<&'static str> {
    let min = permission_level(min_permission);
    Permission::ALL
        .iter()
        .filter(|p| p.level() >= min)
        .map(|p| p.as_str())
        .collect()
}

pub fn meets_permission_level(user_permission: Option<&str>, required: Permission) -> bool {
    permission_level(user_permission.unwrap_or("")) >= required.level()
}

pub fn default_features(role: Permission) -> &'static [Feature] {
    match role {
        Permission::Owner => &[
            Feature::Comment,
            Feature::ViewHistory,
            Feature::ViewAudit,
            Feature::ManageExtensions,
        ],
        Permission::Editor => &[Feature::Comment, Feature::ViewHistory, Feature::ViewAudit],
        Permission::Viewer => &[],
    }
}

pub fn resolve_feature(
    role: Option<&str>,
    feature: Feature,
    overrides: Option<&FeatureOverrides>,
) -> bool {
    let role = match role {
        Some(r) if !r.is_empty() => r,
        _ => return false,
    };
    if let Some(value) = overrides.and_then(|o| o.get(&feature)) {
        return *value;
    }
    match Permission::parse(role) {
        Some(p) => default_features(p).contains(&feature),
        None => false,
    }
}

pub fn is_owner(role: Option<&str>) -> bool {
    role == Some("owner")
}

pub fn can_view(role: Option<&str>) -> bool {
    meets_permission_level(role, Permission::Viewer)
}

pub fn can_edit(role: Option<&str>) -> bool {
    meets_permission_level(role, Permission::Editor)
}

pub fn can_access_settings(role: Option<&str>) -> bool {
    is_owner(role)
}

pub fn can_comment(role: Option<&str>, overrides: Option<&FeatureOverrides>) -> bool {
    resolve_feature(role, Feature::Comment, overrides)
}

pub fn can_view_history(role: Option<&str>, overrides: Option<&FeatureOverrides>) -> bool {
    resolve_feature(role, Feature::ViewHistory, overrides)
}

pub fn can_view_audit(role: Option<&str>, overrides: Option<&FeatureOverrides>) -> bool {
    resolve_feature(role, Feature::ViewAudit, overrides)
}

pub fn can_manage_extensions(role: Option<&str>, overrides: Option<&FeatureOverrides>) -> bool {
    resolve_feature(role, Feature::ManageExtensions, overrides)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_roles() {
        assert_eq!(permission_level("viewer"), 1);
        assert_eq!(permission_level("editor"), 3);
        assert_eq!(permission_level("owner"), 5);
        assert_eq!(permission_level("admin"), 0);
        assert_eq!(permission_level("denied"), 0);
    }

    #[test]
    fn strongest_keeps_first_of_equals() {
        let items = vec![("a", "viewer"), ("b", "editor"), ("c", "editor")];
        let best = strongest_grant(items, |i| i.1).unwrap();
        assert_eq!(best.0, "b");
        assert!(strongest_grant(Vec::<(&str, &str)>::new(), |i| i.1).is_none());
    }

    #[test]
    fn weaker_and_highest() {
        assert_eq!(weaker_permission("owner", "viewer"), "viewer");
        assert_eq!(weaker_permission("viewer", "editor"), "viewer");
        assert_eq!(highest_permission(vec!["viewer", "typo", "editor"]), Some(Permission::Editor));
        assert_eq!(highest_permission(vec!["typo"]), None);
    }

    #[test]
    fn at_least() {
        assert_eq!(permissions_at_least("editor"), vec!["editor", "owner"]);
        assert_eq!(permissions_at_least("viewer"), vec!["viewer", "editor", "owner"]);
        assert_eq!(permissions_at_least("nonsense"), vec!["viewer", "editor", "owner"]);
    }

    #[test]
    fn features() {
        assert!(resolve_feature(Some("editor"), Feature::Comment, None));
        assert!(!resolve_feature(Some("viewer"), Feature::Comment, None));
        assert!(!resolve_feature(Some("editor"), Feature::ManageExtensions, None));
        assert!(!resolve_feature(None, Feature::Comment, None));
        let mut overrides = FeatureOverrides::new();
        overrides.insert(Feature::Comment, true);
        overrides.insert(Feature::ViewAudit, false);
        assert!(resolve_feature(Some("viewer"), Feature::Comment, Some(&overrides)));
        assert!(!resolve_feature(Some("owner"), Feature::ViewAudit, Some(&overrides)));
        assert!(resolve_feature(Some("custom"), Feature::Comment, Some(&overrides)));
        assert!(!resolve_feature(Some("custom"), Feature::ViewHistory, Some(&overrides)));
    }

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
    fn bot_and_event_names() {
        assert_eq!(AclKind::Bot.as_str(), "bot");
        assert_eq!(serde_json::to_string(&AclKind::Bot).unwrap(), r#""bot""#);
        assert_eq!(bot_principal("ch_1"), "bot:ch_1");
        assert_eq!(channel_of_bot_principal("bot:ch_1"), Some("ch_1"));
        assert_eq!(channel_of_bot_principal("bot:"), Some(""));
        assert_eq!(channel_of_bot_principal("user_1"), None);
        assert_eq!(event_author("github"), "event:github");
        assert_eq!(source_of_event_author("event:github"), Some("github"));
        assert_eq!(source_of_event_author("bot:x"), None);

        assert!(is_valid_event_source("GitHub"));
        assert!(is_valid_event_source("a.b_c-1"));
        assert!(is_valid_event_source(&"a".repeat(64)));
        assert!(!is_valid_event_source(&"a".repeat(65)));
        assert!(!is_valid_event_source(""));
        assert!(!is_valid_event_source("-a"));
        assert!(!is_valid_event_source("a b"));
        assert!(!is_valid_event_source("a:b"));
        assert!(!is_valid_event_source("é"));
    }

    #[test]
    fn parse_round_trips() {
        for t in ResourceType::ALL {
            assert_eq!(ResourceType::parse(t.as_str()), Some(t));
        }
        for f in Feature::ALL {
            assert_eq!(Feature::parse(f.as_str()), Some(f));
        }
        assert_eq!(Permission::parse("OWNER"), None);
    }
}
