use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::db::{Row, SpaceStore};
use crate::files::image_dimensions::ImageDimensions;
use crate::{params, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    pub path: String,
    pub document_id: Option<String>,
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
    pub const COLUMNS: &'static str = "path, document_id, original_name, mime_type, size, width, \
         height, url, updated_at, extracted_text";

    pub fn from_row(r: &Row) -> Result<FileRow> {
        Ok(FileRow {
            path: r.string(0)?,
            document_id: r.opt_string(1)?,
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
    pub document_id: Option<String>,
    pub original_name: Option<String>,
    pub mime_type: Option<String>,
}

pub(crate) async fn get_file_index_entry(s: &SpaceStore, path: &str) -> Result<Option<FileIndexEntry>> {
    s.db
        .query_opt(
            "SELECT document_id, original_name, mime_type FROM file WHERE path = ?",
            params![path],
            |r| {
                Ok(FileIndexEntry {
                    document_id: r.opt_string(0)?,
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
            "SELECT path, document_id, original_name, mime_type FROM file WHERE path IN ({ids})",
            paths,
            |r| {
                Ok((
                    r.string(0)?,
                    FileIndexEntry {
                        document_id: r.opt_string(1)?,
                        original_name: r.opt_string(2)?,
                        mime_type: r.opt_string(3)?,
                    },
                ))
            },
        )
        .await?;
    Ok(rows.into_iter().collect())
}

#[derive(Debug, Clone)]
pub struct FileIndexWrite {
    pub path: String,
    pub document_id: Option<String>,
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
            "INSERT INTO file (path, document_id, original_name, mime_type, size, width, height, \
             url, updated_at, extracted_text, text_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(path) DO UPDATE SET \
             document_id = COALESCE(file.document_id, excluded.document_id), \
             original_name = excluded.original_name, mime_type = excluded.mime_type, \
             size = excluded.size, width = excluded.width, height = excluded.height, \
             url = excluded.url, updated_at = excluded.updated_at, \
             extracted_text = COALESCE(excluded.extracted_text, file.extracted_text), \
             text_due = CASE WHEN file.extracted_text IS NULL THEN excluded.text_due END \
             RETURNING text_due",
            params![
                entry.path,
                entry.document_id,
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
    let documents = s
        .db
        .query_all(
            "UPDATE file SET extracted_text = ?, text_due = NULL \
             WHERE path = ? AND text_due IS NOT NULL RETURNING document_id",
            params![text, path],
            |r| r.opt_string(0),
        )
        .await?;
    for document_id in documents.into_iter().flatten() {
        s.schedule_search_refresh(&document_id);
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

pub fn filter_accessible_files(
    files: Vec<FileRow>,
    readable_parents: Option<&HashSet<String>>,
    allow_unscoped: bool,
) -> Vec<FileRow> {
    let Some(readable) = readable_parents else {
        return files;
    };
    files
        .into_iter()
        .filter(|file| match &file.document_id {
            None => allow_unscoped,
            Some(document_id) => readable.contains(document_id),
        })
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

    fn file(path: &str, document_id: Option<&str>) -> FileRow {
        FileRow {
            path: path.to_owned(),
            document_id: document_id.map(str::to_owned),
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
    fn filters_by_readable_parent() {
        let files = vec![file("a", Some("d1")), file("b", Some("d2")), file("c", None)];
        let readable: HashSet<String> = ["d1".to_owned()].into_iter().collect();
        let kept = filter_accessible_files(files.clone(), Some(&readable), true);
        assert_eq!(kept.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["a", "c"]);
        let scoped = filter_accessible_files(files.clone(), Some(&readable), false);
        assert_eq!(scoped.len(), 1);
        assert_eq!(filter_accessible_files(files, None, false).len(), 3);
    }
}
