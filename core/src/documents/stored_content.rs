//! Document content that is too large to live in the row. Port of
//! `server/src/db/space/documentContent.ts`.

use bytes::Bytes;

use crate::canvas::base::is_canvas_base_key;
use crate::canvas::snapshot::read_canvas_snapshot;
use crate::db::SpaceStore;
use crate::{Error, Result};

/// Content over this many UTF-8 bytes lives in the blob store, and the row's `content` is empty.
pub const INLINE_CONTENT_BYTES: usize = 1024 * 1024;

/// A document's content, with the blob key `store_document_content` spilled it under, if any.
#[derive(Debug, Clone)]
pub struct StoredDocumentContent {
    pub document_id: String,
    pub content: String,
    pub content_key: Option<String>,
}

/// The row's `content` and `content_key` columns for a [`StoredDocumentContent`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentColumns {
    pub content: String,
    pub content_key: Option<String>,
}

pub fn content_columns(stored: &StoredDocumentContent) -> ContentColumns {
    ContentColumns {
        content: if stored.content_key.is_none() { stored.content.clone() } else { String::new() },
        content_key: stored.content_key.clone(),
    }
}

fn document_content_prefix(document_id: &str) -> String {
    format!("documents/{document_id}/")
}

/// Spill `content` to the blob store when it is too large to inline. Each spill
/// takes a fresh key, so the row write that points at it is the commit point.
pub async fn store_document_content(
    s: &SpaceStore,
    document_id: &str,
    content: &str,
) -> Result<StoredDocumentContent> {
    if content.len() <= INLINE_CONTENT_BYTES {
        return Ok(StoredDocumentContent {
            document_id: document_id.to_owned(),
            content: content.to_owned(),
            content_key: None,
        });
    }
    let content_key = format!("{}{}", document_content_prefix(document_id), uuid::Uuid::new_v4());
    s.blobs
        .put(&s.space_id, &content_key, Bytes::from(content.as_bytes().to_vec()))
        .await?;
    Ok(StoredDocumentContent {
        document_id: document_id.to_owned(),
        content: content.to_owned(),
        content_key: Some(content_key),
    })
}

/// The content a row's `content` / `content_key` columns stand for.
pub async fn read_document_content(
    s: &SpaceStore,
    content: &str,
    content_key: Option<&str>,
) -> Result<String> {
    let Some(key) = content_key else {
        return Ok(content.to_owned());
    };
    // A canvas lives in the object store; whole-document readers get its snapshot JSON.
    if is_canvas_base_key(key) {
        let document_id = key.split('/').nth(1).unwrap_or_default();
        let snapshot = read_canvas_snapshot(s, document_id).await?;
        return Ok(serde_json::to_string(&snapshot)?);
    }
    match s.blobs.read(&s.space_id, key).await? {
        Some(stored) => Ok(String::from_utf8_lossy(&stored).into_owned()),
        None => Err(Error::Other(format!("Document content {key} is missing from storage"))),
    }
}

/// Remove a spilled content blob no row points at any more. A canvas base is
/// left to the canvas GC, which keeps it while a revision names it. A failure is
/// logged to stderr and otherwise ignored, as in the TS.
pub async fn delete_spilled_content(s: &SpaceStore, content_key: &str) {
    if is_canvas_base_key(content_key) {
        return;
    }
    if let Err(error) = s.blobs.delete(&s.space_id, content_key).await {
        eprintln!(
            "warn: failed to delete spilled document content {content_key} in space {}: {error}",
            s.space_id
        );
    }
}

/// Remove every spilled content blob of a document whose row is gone, including
/// ones a failed write left behind.
pub async fn delete_document_contents(s: &SpaceStore, document_id: &str) -> Result<()> {
    crate::blob::delete_prefix(s.blobs.as_ref(), &s.space_id, &document_content_prefix(document_id))
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_blank_the_inline_content_when_spilled() {
        let inline = StoredDocumentContent {
            document_id: "d".into(),
            content: "hello".into(),
            content_key: None,
        };
        assert_eq!(content_columns(&inline).content, "hello");
        let spilled = StoredDocumentContent {
            document_id: "d".into(),
            content: "hello".into(),
            content_key: Some("documents/d/x".into()),
        };
        let columns = content_columns(&spilled);
        assert_eq!(columns.content, "");
        assert_eq!(columns.content_key.as_deref(), Some("documents/d/x"));
    }
}
