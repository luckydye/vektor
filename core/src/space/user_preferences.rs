use serde_json::{Map, Value};

use crate::db::SpaceStore;
use crate::space::preferences::set_preference;
use crate::{params, Result};

pub type UserPreferences = Map<String, Value>;

pub const USER_NAMESPACE_PREFIX: &str = "user:";

pub(crate) async fn get_user_preferences(s: &SpaceStore, user_id: &str) -> Result<UserPreferences> {
    let rows = s
        .db
        .query_all(
            "SELECT key, value FROM preference WHERE user_id = ? AND key LIKE ?",
            params![user_id, format!("{USER_NAMESPACE_PREFIX}%")],
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await?;
    let mut out = UserPreferences::new();
    for (key, value) in rows {
        out.insert(key, Value::String(value));
    }
    Ok(out)
}

pub(crate) async fn set_user_preferences(
    s: &SpaceStore,
    user_id: &str,
    preferences: &[(String, String)],
) -> Result<()> {
    for (key, value) in preferences {
        if !key.starts_with(USER_NAMESPACE_PREFIX) {
            continue;
        }
        set_preference(s, key, Some(user_id), value).await?;
    }
    Ok(())
}
