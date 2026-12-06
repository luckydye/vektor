//! A member's own preferences for a space: port of `server/src/db/space/userPreferences.ts`.
//!
//! The `user:` namespace of the `preference` table, kept in rows carrying their
//! `user_id` instead of the NULL the space's own preferences use.

use serde_json::{Map, Value};

use crate::db::SpaceStore;
use crate::space::preferences::set_preference;
use crate::time;
use crate::{params, Result};

/// Key to value, in first-seen key order (the TS builds an object from a `Map`).
pub type Preferences = Map<String, Value>;

/// `user:` — every key these functions read and write starts with it.
pub const USER_NAMESPACE_PREFIX: &str = "user:";

/// Everything this member has stored for the space, keyed as it was written
/// (`user:...`).
pub async fn get_user_preferences(s: &SpaceStore, user_id: &str) -> Result<Preferences> {
    let rows = s
        .db
        .query_all(
            "SELECT key, value FROM preference WHERE user_id = ? AND key LIKE ?",
            params![user_id, format!("{USER_NAMESPACE_PREFIX}%")],
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await?;
    let mut out = Preferences::new();
    for (key, value) in rows {
        out.insert(key, Value::String(value));
    }
    Ok(out)
}

/// Store this member's preferences, leaving the ones the write does not mention.
/// Only `user:` keys are written; others are skipped.
pub async fn set_user_preferences(
    s: &SpaceStore,
    user_id: &str,
    preferences: &[(String, String)],
) -> Result<()> {
    let now = time::now_secs();
    for (key, value) in preferences {
        if !key.starts_with(USER_NAMESPACE_PREFIX) {
            continue;
        }
        set_preference(s, key, Some(user_id), value, now).await?;
    }
    Ok(())
}
