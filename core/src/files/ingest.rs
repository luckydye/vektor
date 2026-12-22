use bytes::Bytes;

use super::extract_text::extract_file_text_from_buffer;
use super::file_types::extension_of;
use super::image_dimensions::{read_image_dimensions, read_stored_image_dimensions};
use super::store::{delete_file_index_entry, upsert_file_index_entry, FileIndexWrite};
use super::uploads::is_safe_upload_id_part;
use crate::blob::ByteStream;
use crate::db::{SpaceChange, SpaceStore};
use crate::{Error, Result};

const MAX_TEXT_EXTRACTION_SIZE: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct NewUpload {
    pub original_name: String,
    pub document_id: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct IndexedUpload {
    pub key: String,
    pub url: String,
    pub size: u64,
}

fn safe_extension(original_name: &str) -> String {
    let extension = extension_of(original_name);
    let safe = (1..=16).contains(&extension.len())
        && extension.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if safe { extension } else { "bin".to_owned() }
}

async fn extract_text(data: Bytes, upload: &NewUpload) -> Result<Option<String>> {
    let (name, mime_type) = (upload.original_name.clone(), upload.mime_type.clone());
    #[cfg(target_arch = "wasm32")]
    return Ok(extract_file_text_from_buffer(&data, &name, mime_type.as_deref()));
    #[cfg(not(target_arch = "wasm32"))]
    tokio::task::spawn_blocking(move || {
        extract_file_text_from_buffer(&data, &name, mime_type.as_deref())
    })
    .await
    .map_err(|error| Error::other(format!("text extraction task failed: {error}")))
}

/// Stores a file under its content hash and indexes it; text the core cannot read is left to the consumer.
pub(crate) async fn store_upload(
    s: &SpaceStore,
    upload: NewUpload,
    body: ByteStream,
) -> Result<IndexedUpload> {
    if upload.document_id.as_deref().is_some_and(|id| !is_safe_upload_id_part(id)) {
        return Err(Error::invalid("Invalid documentId"));
    }

    let stored =
        s.blobs.put_hashed(&s.space_id, &safe_extension(&upload.original_name), body).await?;

    let (dimensions, extracted_text) = if stored.size > MAX_TEXT_EXTRACTION_SIZE {
        (read_stored_image_dimensions(s.blobs.as_ref(), &s.space_id, &stored.key).await?, None)
    } else {
        let data = s
            .blobs
            .read(&s.space_id, &stored.key)
            .await?
            .ok_or_else(|| Error::NotFound(format!("stored upload {}", stored.key)))?;
        (read_image_dimensions(&data), extract_text(data, &upload).await?)
    };

    let url = s.deps().upload_urls.url(&s.space_id, &stored.key);
    let document_id = upload.document_id.clone();
    let needs_text = extracted_text.is_none() && stored.size <= MAX_TEXT_EXTRACTION_SIZE;
    let text_pending = upsert_file_index_entry(
        s,
        FileIndexWrite {
            path: stored.key.clone(),
            document_id: upload.document_id,
            original_name: upload.original_name,
            mime_type: upload.mime_type,
            size: stored.size as i64,
            width: dimensions.map(|d| i64::from(d.width)),
            height: dimensions.map(|d| i64::from(d.height)),
            url: url.clone(),
            extracted_text,
            needs_text,
        },
    )
    .await?;
    if text_pending {
        s.wake_after_commit();
    } else if let Some(document_id) = document_id {
        s.schedule_search_refresh(&document_id);
    }
    Ok(IndexedUpload { key: stored.key, url, size: stored.size })
}

/// Removes a file with its index entry.
pub(crate) async fn delete_upload(s: &SpaceStore, path: &str) -> Result<bool> {
    s.blobs.delete(&s.space_id, path).await?;
    let indexed = delete_file_index_entry(s, path).await?;
    s.emit([SpaceChange::FileDeleted { path: path.to_owned() }]);
    Ok(indexed)
}
