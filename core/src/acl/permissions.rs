//! The permission vocabulary and the helpers that work from a role alone.
//! Port of `server/src/acl/permissions.ts`.
//!
//! Constants, role ordering and role definitions (default features). Nothing
//! here takes a principal: `can_view(role)` and friends answer from a role string
//! the *consumer* resolved, they never look anyone up. `needsDocumentFilter`
//! (which reads a viewer) is a decision and is not ported.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// The synthetic group every caller belongs to, including unauthenticated ones.
/// A grant to it is what makes a space or document publicly readable.
pub const PUBLIC_GROUP: &str = "public";

/// `acl.resource_type` values.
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

    /// `isResourceType`: `None` for anything that is not a known value.
    pub fn parse(value: &str) -> Option<ResourceType> {
        ResourceType::ALL.iter().copied().find(|t| t.as_str() == value)
    }
}

/// The grantable roles, as stored in `acl.permission`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    Viewer,
    Editor,
    Owner,
}

impl Permission {
    /// Weakest first (the order of `allPermissions`).
    pub const ALL: [Permission; 3] = [Permission::Viewer, Permission::Editor, Permission::Owner];

    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Viewer => "viewer",
            Permission::Editor => "editor",
            Permission::Owner => "owner",
        }
    }

    /// `isPermission`: the gate on role input from a request or a row.
    pub fn parse(value: &str) -> Option<Permission> {
        Permission::ALL.iter().copied().find(|p| p.as_str() == value)
    }

    /// Rank in the hierarchy (`viewer` 1, `editor` 3, `owner` 5).
    pub fn level(self) -> i32 {
        match self {
            Permission::Viewer => 1,
            Permission::Editor => 3,
            Permission::Owner => 5,
        }
    }
}

/// Feature permissions that can be granted or denied independently of role.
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

    /// `isFeature`.
    pub fn parse(value: &str) -> Option<Feature> {
        Feature::ALL.iter().copied().find(|f| f.as_str() == value)
    }
}

/// Explicit per-feature grants/denies read from the ACL.
pub type FeatureOverrides = HashMap<Feature, bool>;

/// What credential an `acl` row carries; `NULL` on an ordinary grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AclKind {
    Token,
    Link,
    /// A bot's own grant on the space; it carries no secret, its job tokens are signed.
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

/// The ACL principal a bot channel's turns run as, `bot:<channelId>`.
pub fn bot_principal(channel_id: &str) -> String {
    format!("bot:{channel_id}")
}

/// The channel a bot principal runs, or `None` for any other principal.
pub fn channel_of_bot_principal(principal: &str) -> Option<&str> {
    principal.strip_prefix("bot:")
}

/// The author of an event posted to a chat session, e.g. `event:github`. Not an
/// ACL principal: nothing is granted to it, it only names where a message came from.
pub fn event_author(source: &str) -> String {
    format!("event:{source}")
}

/// The source an event author names, or `None` for any other author.
pub fn source_of_event_author(author: &str) -> Option<&str> {
    author.strip_prefix("event:")
}

/// What an event source may be called: short, and safe in a name or a prompt
/// (`EVENT_SOURCE_PATTERN`, `^[a-z0-9][a-z0-9_.-]{0,63}$`, case-insensitive).
pub fn is_valid_event_source(source: &str) -> bool {
    let mut chars = source.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    source.len() <= 64
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The `permission` value that records an explicit feature deny.
pub const DENIED: &str = "denied";

/// Canonical shape of a group name: `^[A-Za-z0-9_.:-]{1,64}$` (`GROUP_NAME_PATTERN`).
/// Every write and read path enforces this to keep LIKE wildcards and
/// JSON-breaking characters out of group ids.
pub fn is_valid_group_name(name: &str) -> bool {
    let len = name.chars().count();
    (1..=64).contains(&len)
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

/// Rank of a permission. Unknown or absent ranks 0 so it never outranks a real grant.
pub fn permission_level(permission: &str) -> i32 {
    Permission::parse(permission).map(Permission::level).unwrap_or(0)
}

/// The grantable roles, weakest first.
pub fn all_permissions() -> Vec<Permission> {
    Permission::ALL.to_vec()
}

/// The grantable features.
pub fn all_features() -> Vec<Feature> {
    Feature::ALL.to_vec()
}

/// The item whose role ranks highest; the first of equals. `None` when empty.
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

/// The weaker of two roles (`a` when they tie).
pub fn weaker_permission<'a>(a: &'a str, b: &'a str) -> &'a str {
    if permission_level(a) <= permission_level(b) {
        a
    } else {
        b
    }
}

/// The highest of these role names; anything that is not a role is ignored.
pub fn highest_permission<'a>(
    permissions: impl IntoIterator<Item = &'a str>,
) -> Option<Permission> {
    let roles: Vec<Permission> = permissions.into_iter().filter_map(Permission::parse).collect();
    strongest_grant(roles, |role| role.as_str())
}

/// Permission names ranking at or above `min_permission`, for ACL queries
/// filtering by level (weakest first).
pub fn permissions_at_least(min_permission: &str) -> Vec<&'static str> {
    let min = permission_level(min_permission);
    Permission::ALL
        .iter()
        .filter(|p| p.level() >= min)
        .map(|p| p.as_str())
        .collect()
}

/// Whether `user_permission` (a role name, possibly absent or not a role)
/// ranks at least `required`.
pub fn meets_permission_level(user_permission: Option<&str>, required: Permission) -> bool {
    permission_level(user_permission.unwrap_or("")) >= required.level()
}

/// Features a role implies when no explicit feature ACL entry exists.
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

/// Whether a role has a feature. An entry in `overrides` wins over the role
/// default, in both directions. No role (or an empty one) never has a feature.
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
        // An override applies even to a role that is not a known one.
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
