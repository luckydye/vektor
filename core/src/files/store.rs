use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::db::{json_list, IdType, Row, SpaceStore, LISTED};
use crate::files::image_dimensions::ImageDimensions;
use crate::{params, Result};

pub fn is_chat_reference(reference_id: &str) -> bool {
    reference_id
        .strip_prefix(IdType::ChatSession.prefix())
        .is_some_and(|rest| rest.starts_with('_'))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    pub path: String,
    pub reference_id: Option<String>,
    pub original_name: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub url: Option<String>,
    pub updated_at: Option<i64>,
    pub extracted_text: Option<String>,
}

impl FileRow {
    pub const COLUMNS: &'static str = "path, reference_id, original_name, mime_type, size, width, \
         height, url, updated_at, extracted_text";

    pub fn from_row(r: &Row) -> Result<FileRow> {
        Ok(FileRow {
            path: r.string(0)?,
            reference_id: r.opt_string(1)?,
            original_name: r.opt_string(2)?,
            mime_type: r.opt_string(3)?,
            size: r.opt_i64(4)?,
            width: r.opt_i64(5)?,
            height: r.opt_i64(6)?,
            url: r.opt_string(7)?,
            updated_at: r.opt_ts(8)?,
            extracted_text: r.opt_string(9)?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIndexEntry {
    pub reference_id: Option<String>,
    pub original_name: Option<String>,
    pub mime_type: Option<String>,
}

pub(crate) async fn get_file_index_entry(s: &SpaceStore, path: &str) -> Result<Option<FileIndexEntry>> {
    s.db
        .query_opt(
            "SELECT reference_id, original_name, mime_type FROM file WHERE path = ?",
            params![path],
            |r| {
                Ok(FileIndexEntry {
                    reference_id: r.opt_string(0)?,
                    original_name: r.opt_string(1)?,
                    mime_type: r.opt_string(2)?,
                })
            },
        )
        .await
}

pub(crate) async fn get_file_index_entries(
    s: &SpaceStore,
    paths: &[String],
) -> Result<HashMap<String, FileIndexEntry>> {
    let rows = s
        .db
        .query_all_in(
            "SELECT path, reference_id, original_name, mime_type FROM file WHERE path IN ({ids})",
            paths,
            |r| {
                Ok((
                    r.string(0)?,
                    FileIndexEntry {
                        reference_id: r.opt_string(1)?,
                        original_name: r.opt_string(2)?,
                        mime_type: r.opt_string(3)?,
                    },
                ))
            },
        )
        .await?;
    Ok(rows.into_iter().collect())
}

pub(crate) async fn list_files_by_reference(
    s: &SpaceStore,
    reference_id: &str,
) -> Result<Vec<FileRow>> {
    s.db
        .query_all(
            &format!(
                "SELECT {} FROM file WHERE reference_id = ? ORDER BY updated_at DESC",
                FileRow::COLUMNS
            ),
            params![reference_id],
            FileRow::from_row,
        )
        .await
}

#[derive(Debug, Clone)]
pub struct FileIndexWrite {
    pub path: String,
    pub reference_id: Option<String>,
    pub original_name: String,
    pub mime_type: Option<String>,
    pub size: i64,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub url: String,
    pub extracted_text: Option<String>,
    /// Asks the consumer for the text, unless the same content already has one.
    pub needs_text: bool,
}

/// Writes the entry and returns whether its text is still to come.
pub(crate) async fn upsert_file_index_entry(s: &SpaceStore, entry: FileIndexWrite) -> Result<bool> {
    let now = s.now_secs();
    let text_due: Vec<Option<i64>> = s
        .db
        .query_all(
            "INSERT INTO file (path, reference_id, original_name, mime_type, size, width, height, \
             url, updated_at, extracted_text, text_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(path) DO UPDATE SET \
             reference_id = COALESCE(file.reference_id, excluded.reference_id), \
             original_name = excluded.original_name, mime_type = excluded.mime_type, \
             size = excluded.size, width = excluded.width, height = excluded.height, \
             url = excluded.url, updated_at = excluded.updated_at, \
             extracted_text = COALESCE(excluded.extracted_text, file.extracted_text), \
             text_due = CASE WHEN file.extracted_text IS NULL THEN excluded.text_due END \
             RETURNING text_due",
            params![
                entry.path,
                entry.reference_id,
                entry.original_name,
                entry.mime_type,
                entry.size,
                entry.width,
                entry.height,
                entry.url,
                now,
                entry.extracted_text,
                entry.needs_text.then_some(now)
            ],
            |r| r.opt_i64(0),
        )
        .await?;
    Ok(text_due.into_iter().flatten().next().is_some())
}

/// How long a claimed file stays with its claimer before it is handed out again.
const TEXT_CLAIM_SECS: i64 = 10 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingFileText {
    pub path: String,
    pub original_name: String,
    pub mime_type: Option<String>,
}

pub(crate) async fn claim_file_text(s: &SpaceStore) -> Result<Option<PendingFileText>> {
    let now = s.now_secs();
    let claimed = s
        .db
        .query_all(
            "UPDATE file SET text_due = ? WHERE path = \
             (SELECT path FROM file WHERE text_due <= ? ORDER BY text_due LIMIT 1) \
             RETURNING path, original_name, mime_type",
            params![now + TEXT_CLAIM_SECS, now],
            |r| {
                Ok(PendingFileText {
                    path: r.string(0)?,
                    original_name: r.string(1)?,
                    mime_type: r.opt_string(2)?,
                })
            },
        )
        .await?;
    Ok(claimed.into_iter().next())
}

/// Stores the text of a claimed file, `None` when it has none, and indexes its document.
pub(crate) async fn finish_file_text(s: &SpaceStore, path: &str, text: Option<&str>) -> Result<()> {
    let references = s
        .db
        .query_all(
            "UPDATE file SET extracted_text = ?, text_due = NULL \
             WHERE path = ? AND text_due IS NOT NULL RETURNING reference_id",
            params![text, path],
            |r| r.opt_string(0),
        )
        .await?;
    for reference_id in references.into_iter().flatten() {
        if !is_chat_reference(&reference_id) {
            s.schedule_search_refresh(&reference_id);
        }
    }
    Ok(())
}

pub(crate) async fn next_file_text_at(s: &SpaceStore) -> Result<Option<i64>> {
    s.db
        .query_scalar_i64("SELECT min(text_due) FROM file WHERE text_due IS NOT NULL", params![])
        .await
}

pub(crate) async fn delete_file_index_entry(s: &SpaceStore, path: &str) -> Result<bool> {
    Ok(s.db.execute("DELETE FROM file WHERE path = ?", params![path]).await? > 0)
}

pub(crate) async fn delete_files_for_references_tx(
    tx: &SpaceStore,
    reference_ids: &[String],
) -> Result<Vec<String>> {
    if reference_ids.is_empty() {
        return Ok(Vec::new());
    }
    let p = params![json_list(reference_ids)];
    let paths = tx
        .db
        .query_all(
            &format!("SELECT path FROM file WHERE reference_id IN ({LISTED})"),
            p.clone(),
            |r| r.string(0),
        )
        .await?;
    if !paths.is_empty() {
        tx.db
            .execute(&format!("DELETE FROM file WHERE reference_id IN ({LISTED})"), p)
            .await?;
    }
    Ok(paths)
}

/// Chat session IDs the current actor can read.
pub(crate) async fn readable_chat_session_ids(
    s: &SpaceStore,
    allow_space: bool,
) -> Result<HashSet<String>> {
    if !allow_space {
        return Ok(HashSet::new());
    }
    let rows = match s.actor().user_id() {
        Some(user_id) => {
            s.db.query_all(
                "SELECT id FROM chat_session WHERE visibility = 'space' OR (visibility = 'private' AND created_by = ?)",
                params![user_id],
                |r| r.string(0),
            )
            .await?
        }
        None => {
            s.db.query_all(
                "SELECT id FROM chat_session WHERE visibility = 'space'",
                params![],
                |r| r.string(0),
            )
            .await?
        }
    };
    Ok(rows.into_iter().collect())
}

pub fn is_file_accessible(
    file: &FileRow,
    readable_docs: Option<&HashSet<String>>,
    readable_chats: Option<&HashSet<String>>,
    allow_unscoped: bool,
) -> bool {
    match &file.reference_id {
        None => readable_docs.is_none() || allow_unscoped,
        Some(reference_id) if is_chat_reference(reference_id) => {
            readable_chats.is_some_and(|chats| chats.contains(reference_id))
        }
        Some(document_id) => readable_docs.map_or(true, |docs| docs.contains(document_id)),
    }
}

pub fn filter_accessible_files(
    files: Vec<FileRow>,
    readable_docs: Option<&HashSet<String>>,
    readable_chats: Option<&HashSet<String>>,
    allow_unscoped: bool,
) -> Vec<FileRow> {
    files
        .into_iter()
        .filter(|file| is_file_accessible(file, readable_docs, readable_chats, allow_unscoped))
        .collect()
}

pub(crate) async fn get_upload_image_dimensions(
    s: &SpaceStore,
    url: Option<&str>,
) -> Result<Option<ImageDimensions>> {
    let Some(key) = s.deps().upload_urls.key(&s.space_id, url) else {
        return Ok(None);
    };
    let row: Option<(Option<i64>, Option<i64>)> = s
        .db
        .query_opt(
            "SELECT width, height FROM file WHERE path = ?",
            params![&key],
            |r| Ok((r.opt_i64(0)?, r.opt_i64(1)?)),
        )
        .await?;
    Ok(match row {
        Some((Some(width), Some(height))) => {
            let width = u32::try_from(width).ok().filter(|w| *w != 0);
            let height = u32::try_from(height).ok().filter(|h| *h != 0);
            width.zip(height).map(|(width, height)| ImageDimensions { width, height })
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, reference_id: Option<&str>) -> FileRow {
        FileRow {
            path: path.to_owned(),
            reference_id: reference_id.map(str::to_owned),
            original_name: None,
            mime_type: None,
            size: None,
            width: None,
            height: None,
            url: None,
            updated_at: None,
            extracted_text: None,
        }
    }

    #[test]
    fn filters_by_readable_reference() {
        let files = vec![
            file("a", Some("doc_1")),
            file("b", Some("doc_2")),
            file("c", None),
            file("d", Some("chat_1")),
            file("e", Some("chat_2")),
        ];
        let readable_docs: HashSet<String> = ["doc_1".to_owned()].into_iter().collect();
        let readable_chats: HashSet<String> = ["chat_1".to_owned()].into_iter().collect();
        let kept =
            filter_accessible_files(files.clone(), Some(&readable_docs), Some(&readable_chats), true);
        assert_eq!(kept.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["a", "c", "d"]);
        let scoped = filter_accessible_files(files.clone(), Some(&readable_docs), None, false);
        assert_eq!(scoped.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["a"]);
        let space_wide = filter_accessible_files(files, None, Some(&readable_chats), true);
        assert_eq!(
            space_wide.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            vec!["a", "b", "c", "d"]
        );
    }
}
