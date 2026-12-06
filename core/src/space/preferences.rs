//! Single rows of the `preference` table. A row with no `user_id` is the
//! space's own setting; a row with one belongs to that member.

use crate::db::{create_id, IdType, SpaceStore};
use crate::{params, Result};

/// The value stored under `key`, for the member `user_id` or, with `None`,
/// for the space.
pub(crate) async fn get_preference(s: &SpaceStore, key: &str, user_id: Option<&str>) -> Result<Option<String>> {
    match user_id {
        Some(user_id) => {
            s.db.query_opt(
                "SELECT value FROM preference WHERE key = ? AND user_id = ?",
                params![key, user_id],
                |r| r.string(0),
            )
            .await
        }
        None => {
            s.db.query_opt(
                "SELECT value FROM preference WHERE key = ? AND user_id IS NULL",
                params![key],
                |r| r.string(0),
            )
            .await
        }
    }
}

/// Store `value` under `key` for the member `user_id` or, with `None`, for
/// the space: updates the existing row, else inserts one.
pub(crate) async fn set_preference(
    s: &SpaceStore,
    key: &str,
    user_id: Option<&str>,
    value: &str,
) -> Result<()> {
    let now = s.now_secs();
    let existing = match user_id {
        Some(user_id) => {
            s.db.query_opt(
                "SELECT id FROM preference WHERE key = ? AND user_id = ?",
                params![key, user_id],
                |r| r.string(0),
            )
            .await?
        }
        None => {
            s.db.query_opt(
                "SELECT id FROM preference WHERE key = ? AND user_id IS NULL",
                params![key],
                |r| r.string(0),
            )
            .await?
        }
    };
    match existing {
        Some(id) => {
            s.db.execute(
                "UPDATE preference SET value = ?, updated_at = ? WHERE id = ?",
                params![value, now, id],
            )
            .await?;
        }
        None => {
            s.db.execute(
                "INSERT INTO preference (id, key, value, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)",
                params![create_id(IdType::Preference), key, value, now, now, user_id],
            )
            .await?;
        }
    }
    Ok(())
}
