use serde::Serialize;

use crate::db::{create_id, placeholders, IdType, IntoValue, Params, Row, SpaceStore};
use crate::{params, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub parent_id: Option<String>,
    #[serde(rename = "type")]
    pub comment_type: String,
    pub archived: bool,
    pub content: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub reference: Option<String>,
}

impl Comment {
    pub const COLUMNS: &'static str = "id, parent_id, type, archived, content, created_at, \
         updated_at, created_by, resource_type, resource_id, reference";

    pub fn from_row(r: &Row) -> Result<Comment> {
        Ok(Comment {
            id: r.string(0)?,
            parent_id: r.opt_string(1)?,
            comment_type: r.string(2)?,
            archived: r.bool(3)?,
            content: r.opt_string(4)?,
            created_at: r.ts(5)?,
            updated_at: r.ts(6)?,
            created_by: r.string(7)?,
            resource_type: r.opt_string(8)?,
            resource_id: r.opt_string(9)?,
            reference: r.opt_string(10)?,
        })
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn create_comment(
    s: &SpaceStore,
    resource_type: &str,
    resource_id: &str,
    content: &str,
    parent_id: Option<&str>,
    comment_type: &str,
    reference: Option<&str>,
) -> Result<Comment> {
    let created_by = s.actor().creator()?.to_owned();
    let id = create_id(IdType::Comment);
    let now = s.now_secs();
    s.db.execute(
        "INSERT INTO comment (id, parent_id, type, content, created_at, updated_at, created_by, \
         resource_type, resource_id, archived, reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
        params![&id, parent_id, comment_type, content, now, now, &created_by, resource_type, resource_id, reference],
    )
    .await?;
    Ok(Comment {
        id,
        parent_id: parent_id.map(str::to_owned),
        comment_type: comment_type.to_owned(),
        archived: false,
        content: Some(content.to_owned()),
        created_at: now,
        updated_at: now,
        created_by,
        resource_type: Some(resource_type.to_owned()),
        resource_id: Some(resource_id.to_owned()),
        reference: reference.map(str::to_owned),
    })
}

pub(crate) async fn list_comments(
    s: &SpaceStore,
    resource_type: &str,
    resource_id: &str,
) -> Result<Vec<Comment>> {
    let sql = format!(
        "SELECT {} FROM comment WHERE resource_type = ? AND resource_id = ? \
         AND archived = 0 ORDER BY created_at ASC",
        Comment::COLUMNS
    );
    s.db.query_all(&sql, params![resource_type, resource_id], Comment::from_row).await
}

pub(crate) async fn get_comment(
    s: &SpaceStore,
    comment_id: &str,
    resource: Option<(&str, &str)>,
) -> Result<Option<Comment>> {
    match resource {
        Some((resource_type, resource_id)) => {
            let sql = format!(
                "SELECT {} FROM comment WHERE id = ? AND resource_type = ? AND resource_id = ?",
                Comment::COLUMNS
            );
            s.db
                .query_opt(&sql, params![comment_id, resource_type, resource_id], Comment::from_row)
                .await
        }
        None => {
            let sql = format!("SELECT {} FROM comment WHERE id = ?", Comment::COLUMNS);
            s.db.query_opt(&sql, params![comment_id], Comment::from_row).await
        }
    }
}

pub(crate) async fn update_comment_references(
    s: &SpaceStore,
    comment_ids: &[String],
    reference: &str,
) -> Result<()> {
    if comment_ids.is_empty() {
        return Ok(());
    }
    let mut values: Params = params![reference, s.now_secs()];
    for id in comment_ids {
        values.push(id.into_value());
    }
    let sql = format!(
        "UPDATE comment SET reference = ?, updated_at = ? WHERE id IN ({})",
        placeholders(comment_ids.len())
    );
    s.db.execute(&sql, values).await?;
    Ok(())
}

pub(crate) async fn archive_comment(s: &SpaceStore, comment_id: &str) -> Result<bool> {
    let changed = s
        .db
        .execute(
            "UPDATE comment SET archived = 1, updated_at = ? WHERE id = ?",
            params![s.now_secs(), comment_id],
        )
        .await?;
    Ok(changed > 0)
}

pub(crate) async fn archive_comments(s: &SpaceStore, comment_ids: &[String]) -> Result<()> {
    if comment_ids.is_empty() {
        return Ok(());
    }
    let mut values: Params = params![s.now_secs()];
    for id in comment_ids {
        values.push(id.into_value());
    }
    let sql = format!(
        "UPDATE comment SET archived = 1, updated_at = ? WHERE id IN ({})",
        placeholders(comment_ids.len())
    );
    s.db.execute(&sql, values).await?;
    Ok(())
}

fn normalize_comment_reference(reference: Option<&str>) -> Option<String> {
    let parsed = serde_json::from_str::<serde_json::Value>(reference?).ok()?;
    parsed.get("selector")?.as_str().map(str::to_owned)
}

pub(crate) async fn list_thread_participant_ids(
    s: &SpaceStore,
    document_id: &str,
    reference: Option<&str>,
    parent_id: Option<&str>,
) -> Result<Vec<String>> {
    let parent: Option<(String, Option<String>)> = match parent_id {
        Some(parent_id) => {
            s.db
                .query_opt(
                    "SELECT created_by, reference FROM comment \
                     WHERE id = ? AND resource_type = 'document' AND resource_id = ?",
                    params![parent_id, document_id],
                    |r| Ok((r.string(0)?, r.opt_string(1)?)),
                )
                .await?
        }
        None => None,
    };
    let effective: Option<&str> = match reference {
        Some(reference) => Some(reference),
        None => parent.as_ref().and_then(|(_, parent_reference)| parent_reference.as_deref()),
    };
    let Some(normalized) = normalize_comment_reference(effective) else {
        return Ok(Vec::new());
    };

    let rows: Vec<(String, Option<String>)> = s
        .db
        .query_all(
            "SELECT created_by, reference FROM comment WHERE resource_type = 'document' \
             AND resource_id = ? AND archived = 0",
            params![document_id],
            |r| Ok((r.string(0)?, r.opt_string(1)?)),
        )
        .await?;

    let mut ids: Vec<String> = Vec::new();
    if let Some((author, _)) = &parent {
        ids.push(author.clone());
    }
    for (created_by, row_reference) in rows {
        if normalize_comment_reference(row_reference.as_deref()).as_deref()
            == Some(normalized.as_str())
        {
            ids.push(created_by);
        }
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_normalize_to_their_selector() {
        assert_eq!(
            normalize_comment_reference(Some("{\"selector\":\"p:1\",\"x\":2}")).as_deref(),
            Some("p:1")
        );
        assert_eq!(normalize_comment_reference(Some("line 4")), None);
        assert_eq!(normalize_comment_reference(Some("{\"x\":1}")), None);
        assert_eq!(normalize_comment_reference(Some("")), None);
        assert_eq!(normalize_comment_reference(None), None);
    }
}
