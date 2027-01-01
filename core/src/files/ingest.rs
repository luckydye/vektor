use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use futures::StreamExt;

use super::extract_text::{extract_file_text_from_buffer, text_source, TextSource};
use super::file_types::extension_of;
use super::image_dimensions::{read_stored_image_dimensions, ImageDimensions};
use super::store::{
    delete_file_index_entry, get_file_index_entry, is_chat_reference, upsert_file_index_entry,
    FileIndexWrite,
};
use super::uploads::is_safe_upload_id_part;
use crate::blob::{collect_stream, ByteRange, ByteStream};
use crate::db::{SpaceChange, SpaceStore};
use crate::{Error, Result};

const MAX_TEXT_EXTRACTION_SIZE: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct NewUpload {
    pub original_name: String,
    pub reference_id: Option<String>,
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

/// What the core can tell about a stored file. Text is `None` when it cannot read the file.
pub(crate) async fn inspect_stored_file(
    s: &SpaceStore,
    key: &str,
    size: u64,
    original_name: &str,
    mime_type: Option<&str>,
) -> Result<(Option<ImageDimensions>, Option<String>)> {
    let dimensions = read_stored_image_dimensions(s.blobs.as_ref(), &s.space_id, key).await?;
    let source = text_source(original_name, mime_type);
    let missing = || Error::NotFound(format!("stored upload {key}"));
    let data = match source {
        _ if size > MAX_TEXT_EXTRACTION_SIZE => return Ok((dimensions, None)),
        TextSource::Nothing => return Ok((dimensions, None)),
        TextSource::Head(bytes) if bytes < size => {
            let range = Some(ByteRange { start: 0, end: bytes - 1 });
            let head = s.blobs.read_stream(&s.space_id, key, range).await?.ok_or_else(missing)?;
            Bytes::from(collect_stream(head).await?)
        }
        _ => s.blobs.read(&s.space_id, key).await?.ok_or_else(missing)?,
    };
    let (name, mime_type) = (original_name.to_owned(), mime_type.map(str::to_owned));
    let extract = move || extract_file_text_from_buffer(&data, &name, mime_type.as_deref());
    #[cfg(target_arch = "wasm32")]
    return Ok((dimensions, extract()));
    #[cfg(not(target_arch = "wasm32"))]
    tokio::task::spawn_blocking(extract)
        .await
        .map(|text| (dimensions, text))
        .map_err(|error| Error::other(format!("text extraction task failed: {error}")))
}

fn cap_upload_stream(body: ByteStream, remaining: u64, exceeded: Arc<AtomicBool>) -> ByteStream {
    let mut read = 0u64;
    Box::pin(body.map(move |item| {
        let chunk = item?;
        read = read.saturating_add(chunk.len() as u64);
        if read > remaining {
            exceeded.store(true, Ordering::Relaxed);
            return Err(std::io::Error::other("space storage quota exceeded"));
        }
        Ok(chunk)
    }))
}

async fn delete_unreferenced_blob(s: &SpaceStore, key: &str) {
    if matches!(get_file_index_entry(s, key).await, Ok(None)) {
        let _ = s.blobs.delete(&s.space_id, key).await;
    }
}

/// Stores a file under its content hash and indexes it; text the core cannot read is left to the consumer.
pub(crate) async fn store_upload(
    s: &SpaceStore,
    upload: NewUpload,
    body: ByteStream,
) -> Result<IndexedUpload> {
    if upload.reference_id.as_deref().is_some_and(|id| !is_safe_upload_id_part(id)) {
        return Err(Error::invalid("Invalid referenceId"));
    }

    let budget = crate::quota::check_storage_upload_budget(s).await?;
    let exceeded = Arc::new(AtomicBool::new(false));
    let body = match budget {
        Some((limit, used)) => {
            cap_upload_stream(body, (limit - used) as u64, Arc::clone(&exceeded))
        }
        None => body,
    };

    let stored = match s
        .blobs
        .put_hashed(&s.space_id, &safe_extension(&upload.original_name), body)
        .await
    {
        Ok(stored) => stored,
        Err(error) => {
            if let Some((limit, used)) = budget {
                if exceeded.load(Ordering::Relaxed) {
                    return Err(crate::quota::storage_exceeded(limit, used));
                }
            }
            return Err(error);
        }
    };

    let inspected = inspect_stored_file(
        s,
        &stored.key,
        stored.size,
        &upload.original_name,
        upload.mime_type.as_deref(),
    )
    .await;
    let (dimensions, extracted_text) = match inspected {
        Ok(inspected) => inspected,
        Err(error) => {
            delete_unreferenced_blob(s, &stored.key).await;
            return Err(error);
        }
    };

    let url = s.deps().upload_urls.url(&s.space_id, &stored.key);
    let reference_id = upload.reference_id.clone();
    let needs_text = extracted_text.is_none() && stored.size <= MAX_TEXT_EXTRACTION_SIZE;
    let entry = FileIndexWrite {
        path: stored.key.clone(),
        reference_id: upload.reference_id,
        original_name: upload.original_name,
        mime_type: upload.mime_type,
        size: stored.size as i64,
        width: dimensions.map(|d| i64::from(d.width)),
        height: dimensions.map(|d| i64::from(d.height)),
        url: url.clone(),
        extracted_text,
        needs_text,
    };
    let indexed = s
        .tx(|tx| async move {
            crate::quota::check_storage_upload(&tx, &entry.path, entry.size).await?;
            upsert_file_index_entry(&tx, entry).await
        })
        .await;
    let text_pending = match indexed {
        Ok(text_pending) => text_pending,
        Err(error) => {
            delete_unreferenced_blob(s, &stored.key).await;
            return Err(error);
        }
    };
    if text_pending {
        s.wake_after_commit();
    } else if let Some(reference_id) = reference_id {
        if !is_chat_reference(&reference_id) {
            s.schedule_search_refresh(&reference_id);
        }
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
