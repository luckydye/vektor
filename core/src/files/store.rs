//! The upload index: which document each stored file belongs to. Port of
//! `server/src/db/space/files.ts`.
//!
//! The TS functions take a platform and a space id and open the space's store
//! themselves (after an `isActiveSpace` check); here the caller passes the
//! opened [`SpaceStore`]. `filterAccessibleFiles` mixes a query with an ACL
//! decision: only the data side is ported ([`file_parent_ids`] and
//! [`filter_accessible_files`], which takes the already-computed readable set).

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::db::{Row, SpaceStore};
use crate::files::image_dimensions::ImageDimensions;
use crate::{params, Result};

/// A row of the `file` table, the ephemeral index of uploaded files.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    /// Content-addressable storage key, e.g. `"{hash[0:2]}/{hash}.{ext}"`.
    pub path: String,
    /// Document this file belongs to, if scoped to one. Null = standalone upload.
    pub document_id: Option<String>,
    /// Original filename as uploaded (not the randomised on-disk name)
    pub original_name: Option<String>,
    pub mime_type: Option<String>,
    /// Size of the stored bytes
    pub size: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// Relative URL to access the file
    pub url: Option<String>,
    pub updated_at: Option<i64>,
    /// Text extracted from the file for search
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

/// What the index knows about a stored file, beyond the bytes on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIndexEntry {
    pub document_id: Option<String>,
    pub original_name: Option<String>,
    pub mime_type: Option<String>,
}

/// What the index holds for one upload; `None` for a key with no index row.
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

/// Index entries for many keys at once. Keys the index does not know are absent
/// from the map rather than present and empty.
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

/// What an upload records about the bytes it stored under `path` (`FileIndexWrite`).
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
}

/// Record an upload in the index (`upsertFileIndexEntry`). Keys are content
/// hashes, so the same bytes uploaded again land on an existing row: everything
/// is refreshed except the document, which the first claim keeps. That
/// document's ACL serves the file, so a later upload must not move it.
pub(crate) async fn upsert_file_index_entry(s: &SpaceStore, entry: FileIndexWrite) -> Result<()> {
    s.db
        .execute(
            "INSERT INTO file (path, document_id, original_name, mime_type, size, width, height, \
             url, updated_at, extracted_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(path) DO UPDATE SET \
             document_id = COALESCE(file.document_id, excluded.document_id), \
             original_name = excluded.original_name, mime_type = excluded.mime_type, \
             size = excluded.size, width = excluded.width, height = excluded.height, \
             url = excluded.url, updated_at = excluded.updated_at, \
             extracted_text = excluded.extracted_text",
            params![
                entry.path,
                entry.document_id,
                entry.original_name,
                entry.mime_type,
                entry.size,
                entry.width,
                entry.height,
                entry.url,
                s.now_secs(),
                entry.extracted_text
            ],
        )
        .await?;
    Ok(())
}

/// Drop the index row for `path` (`deleteFileIndexEntry`). The bytes and
/// transform variants are the caller's. `false` when there was no row.
pub(crate) async fn delete_file_index_entry(s: &SpaceStore, path: &str) -> Result<bool> {
    Ok(s.db.execute("DELETE FROM file WHERE path = ?", params![path]).await? > 0)
}

/// The distinct documents the files are attached to, for the caller's readable-set lookup.
pub fn file_parent_ids(files: &[FileRow]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut ids: Vec<String> = Vec::new();
    for file in files {
        if let Some(document_id) = &file.document_id {
            if seen.insert(document_id.as_str()) {
                ids.push(document_id.clone());
            }
        }
    }
    ids
}

/// Keep only the files a viewer may read, each decided by the document it is
/// attached to. `readable_parents` is `None` for a trusted system caller (all
/// files are kept); otherwise it is the set of readable documents among
/// [`file_parent_ids`]. A file attached to no document is a space-wide upload:
/// kept when `allow_unscoped` (the TS's `!viewer.documentScope`).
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

/// An uploaded image's stored pixel dimensions, or `None` when they are unknown.
///
/// Read from the `file` row, written at upload, rather than from the image.
/// `url` is the upload URL (a single URL, or the first of several).
pub async fn get_upload_image_dimensions(
    s: &SpaceStore,
    url: Option<&str>,
) -> Result<Option<ImageDimensions>> {
    let Some(key) = crate::files::uploads::upload_key_from_url(&s.space_id, url) else {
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

/// Width/height ratio of an uploaded image, or `None` when it is not known.
pub async fn get_upload_image_aspect_ratio(
    s: &SpaceStore,
    url: Option<&str>,
) -> Result<Option<f64>> {
    Ok(match get_upload_image_dimensions(s, url).await? {
        Some(dimensions) if dimensions.height > 0 => {
            Some(dimensions.width as f64 / dimensions.height as f64)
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
        assert_eq!(file_parent_ids(&files), vec!["d1".to_owned(), "d2".to_owned()]);
        let readable: HashSet<String> = ["d1".to_owned()].into_iter().collect();
        let kept = filter_accessible_files(files.clone(), Some(&readable), true);
        assert_eq!(kept.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["a", "c"]);
        let scoped = filter_accessible_files(files.clone(), Some(&readable), false);
        assert_eq!(scoped.len(), 1);
        assert_eq!(filter_accessible_files(files, None, false).len(), 3);
    }
}
