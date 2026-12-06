//! Space metadata inside a space's own database: `space_metadata` and the
//! space-wide `preference` rows. The lifecycle over the platform is
//! `crate::platform::spaces`.

use serde::Serialize;

use serde_json::{Map, Value};

use crate::db::{create_id, IdType, SpaceStore};
use crate::space::preferences::set_preference;
use crate::{params, Result};

/// Preference rows by key.
type Preferences = Map<String, Value>;

/// The space as stored in its own database. `member_count`, `user_role`,
/// `admin_access` and `user_preferences` are filled in by callers that have them.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub created_by: String,
    pub preferences: Preferences,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admin_access: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_preferences: Option<Preferences>,
}

const DEFAULT_BRAND_COLOR: &str = "#1e293b";

/// The preferences a new space starts with, with `overrides` applied on top
/// (an override of a default keeps the default's position).
pub fn default_space_preferences(overrides: &[(String, String)]) -> Preferences {
    let mut prefs = Preferences::new();
    prefs.insert("brandColor".into(), DEFAULT_BRAND_COLOR.into());
    prefs.insert("workflowCreationEnabled".into(), "false".into());
    prefs.insert("repositoryCreationEnabled".into(), "false".into());
    for (key, value) in overrides {
        prefs.insert(key.clone(), value.clone().into());
    }
    prefs
}

/// Space-wide preferences (rows with no `user_id`), in storage order.
pub async fn list_space_preferences(s: &SpaceStore) -> Result<Preferences> {
    let rows = s
        .db
        .query_all(
            "SELECT key, value FROM preference WHERE user_id IS NULL",
            params![],
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await?;
    let mut prefs = Preferences::new();
    for (key, value) in rows {
        prefs.insert(key, value.into());
    }
    Ok(prefs)
}

/// The database step of `createSpace`: the metadata row and the initial
/// space-wide preferences, in one transaction. Returns the preferences stored.
pub async fn create_space_metadata(
    s: &SpaceStore,
    id: &str,
    name: &str,
    slug: &str,
    created_by: &str,
    preferences: &[(String, String)],
) -> Result<Preferences> {
    let now = s.now_secs();
    let defaults = default_space_preferences(preferences);
    let id = id.to_owned();
    let name = name.to_owned();
    let slug = slug.to_owned();
    let created_by = created_by.to_owned();
    let entries: Vec<(String, String)> = defaults
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_owned()))
        .collect();
    s.tx(move |tx| async move {
        tx.db
            .execute(
                "INSERT INTO space_metadata (id, name, slug, created_by, created_at, updated_at, change_seq) VALUES (?, ?, ?, ?, ?, ?, 0)",
                params![id, name, slug, created_by, now, now],
            )
            .await?;
        for (key, value) in entries {
            tx.db
                .execute(
                    "INSERT INTO preference (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                    params![create_id(IdType::Preference), key, value, now, now],
                )
                .await?;
        }
        Ok(())
    })
    .await?;
    Ok(defaults)
}

/// The space's own metadata and preferences, or `None` when the metadata row is
/// missing. `member_count` and the per-user fields are left for the consumer.
pub(crate) async fn read_space(store: &SpaceStore) -> Result<Option<Space>> {
    let row = store
        .db
        .query_opt(
            "SELECT id, name, slug, created_by, created_at, updated_at FROM space_metadata WHERE id = ?",
            params![store.space_id.clone()],
            |r| Ok((r.string(0)?, r.string(1)?, r.string(2)?, r.string(3)?, r.ts(4)?, r.ts(5)?)),
        )
        .await?;
    let Some((id, name, slug, created_by, created_at, updated_at)) = row else {
        return Ok(None);
    };

    let preferences = list_space_preferences(store).await?;
    Ok(Some(Space {
        id,
        name,
        slug,
        created_by,
        preferences,
        created_at,
        updated_at,
        user_role: None,
        member_count: None,
        admin_access: None,
        user_preferences: None,
    }))
}

/// Rename, re-slug and upsert the given space-wide preferences, stamping
/// `updated_at` from the store clock. The caller has validated the slug.
pub async fn update_space_metadata(
    s: &SpaceStore,
    name: &str,
    slug: &str,
    preferences: Option<&[(String, String)]>,
) -> Result<()> {
    let updated_at = s.now_secs();
    let name = name.to_owned();
    let slug = slug.to_owned();
    let preferences: Option<Vec<(String, String)>> = preferences.map(|p| p.to_vec());
    s.tx(move |tx| async move {
        tx.db
            .execute(
                "UPDATE space_metadata SET name = ?, slug = ?, updated_at = ? WHERE id = ?",
                params![name, slug, updated_at, tx.space_id.clone()],
            )
            .await?;

        for (key, value) in preferences.unwrap_or_default() {
            set_preference(&tx, &key, None, &value).await?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_overrides() {
        let prefs = default_space_preferences(&[
            ("brandColor".into(), "#fff".into()),
            ("description".into(), "d".into()),
        ]);
        let keys: Vec<&String> = prefs.keys().collect();
        assert_eq!(
            keys,
            vec!["brandColor", "workflowCreationEnabled", "repositoryCreationEnabled", "description"]
        );
        assert_eq!(prefs["brandColor"], "#fff");
    }
}
