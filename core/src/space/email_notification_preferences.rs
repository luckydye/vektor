use std::collections::{HashMap, HashSet};

use crate::db::{placeholders, SpaceStore, Value};
use crate::space::preferences::{get_preference, set_preference};
use crate::{params, Result};

const DOCUMENT_MUTED_KEY_PREFIX: &str = "user:document_muted:";
const SPACE_MUTED_KEY: &str = "user:space_muted";

fn email_muted_key(document_id: Option<&str>) -> String {
    match document_id {
        Some(id) if !id.is_empty() => format!("{DOCUMENT_MUTED_KEY_PREFIX}{id}"),
        _ => SPACE_MUTED_KEY.to_owned(),
    }
}

pub(crate) async fn is_email_muted(
    s: &SpaceStore,
    user_id: &str,
    document_id: Option<&str>,
) -> Result<bool> {
    if let Some(doc) = document_id.filter(|d| !d.is_empty()) {
        if let Some(value) = get_preference(s, &email_muted_key(Some(doc)), Some(user_id)).await? {
            return Ok(value == "true");
        }
    }
    let space = get_preference(s, &email_muted_key(None), Some(user_id)).await?;
    Ok(space.as_deref() == Some("true"))
}

pub(crate) async fn get_email_muted_user_ids(
    s: &SpaceStore,
    user_ids: &[String],
    document_id: Option<&str>,
) -> Result<HashSet<String>> {
    if user_ids.is_empty() {
        return Ok(HashSet::new());
    }

    async fn rows_for(
        s: &SpaceStore,
        key: String,
        user_ids: &[String],
    ) -> Result<Vec<(Option<String>, String)>> {
        let mut p: Vec<Value> = vec![Value::Text(key)];
        p.extend(user_ids.iter().map(|u| Value::Text(u.clone())));
        s.db.query_all(
            &format!(
                "SELECT user_id, value FROM preference WHERE key = ? AND user_id IN ({})",
                placeholders(user_ids.len())
            ),
            p,
            |r| Ok((r.opt_string(0)?, r.string(1)?)),
        )
        .await
    }

    let mut resolved: HashMap<String, bool> = HashMap::new();
    for (user, value) in rows_for(s, email_muted_key(None), user_ids).await? {
        if let Some(user) = user {
            resolved.insert(user, value == "true");
        }
    }
    if let Some(doc) = document_id.filter(|d| !d.is_empty()) {
        for (user, value) in rows_for(s, email_muted_key(Some(doc)), user_ids).await? {
            if let Some(user) = user {
                resolved.insert(user, value == "true");
            }
        }
    }

    Ok(resolved.into_iter().filter(|(_, muted)| *muted).map(|(u, _)| u).collect())
}

pub(crate) async fn set_email_muted(
    s: &SpaceStore,
    user_id: &str,
    muted: bool,
    document_id: Option<&str>,
) -> Result<()> {
    let value = if muted { "true" } else { "false" };
    set_preference(s, &email_muted_key(document_id), Some(user_id), value).await
}

pub(crate) async fn delete_document_email_preferences(s: &SpaceStore, document_id: &str) -> Result<()> {
    s.db.execute(
        "DELETE FROM preference WHERE key = ?",
        params![email_muted_key(Some(document_id))],
    )
    .await?;
    Ok(())
}
