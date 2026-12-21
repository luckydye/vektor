use std::borrow::Cow;

use bytes::Bytes;
use serde::Serialize;

use crate::canvas::base::is_canvas_base_key;
use crate::canvas::snapshot::{read_canvas_snapshot, store_canvas_content};
use crate::db::SpaceStore;
use crate::documents::content::sanitize_document_html;
use crate::{Error, Result};

pub const INLINE_CONTENT_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDocumentContent {
    pub document_id: String,
    pub content: String,
    pub content_key: Option<String>,
}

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

/// The content as it may be stored: sanitized, unless the type holds something other than HTML.
pub(crate) fn prepare_document_content<'a>(
    s: &SpaceStore,
    document_type: Option<&str>,
    content: &'a str,
) -> Cow<'a, str> {
    if s.deps().holds_html(document_type) {
        Cow::Owned(sanitize_document_html(content))
    } else {
        Cow::Borrowed(content)
    }
}

/// Stores content ahead of the transaction that writes it to its document.
pub(crate) async fn store_document_content(
    s: &SpaceStore,
    document_id: &str,
    document_type: Option<&str>,
    content: &str,
) -> Result<StoredDocumentContent> {
    if document_type == Some("canvas") {
        return store_canvas_content(s, document_id, content).await;
    }
    let content = prepare_document_content(s, document_type, content);
    if content.len() <= INLINE_CONTENT_BYTES {
        return Ok(StoredDocumentContent {
            document_id: document_id.to_owned(),
            content: content.into_owned(),
            content_key: None,
        });
    }
    let content_key = format!("{}{}", document_content_prefix(document_id), uuid::Uuid::new_v4());
    s.blobs
        .put(&s.space_id, &content_key, Bytes::from(content.as_bytes().to_vec()))
        .await?;
    Ok(StoredDocumentContent {
        document_id: document_id.to_owned(),
        content: content.into_owned(),
        content_key: Some(content_key),
    })
}

pub(crate) async fn read_document_content(
    s: &SpaceStore,
    content: &str,
    content_key: Option<&str>,
) -> Result<String> {
    let Some(key) = content_key else {
        return Ok(content.to_owned());
    };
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

pub(crate) async fn delete_spilled_content(s: &SpaceStore, content_key: &str) -> Result<()> {
    if is_canvas_base_key(content_key) {
        return Ok(());
    }
    s.blobs.delete(&s.space_id, content_key).await?;
    Ok(())
}

pub(crate) async fn delete_document_contents(s: &SpaceStore, document_id: &str) -> Result<()> {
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
