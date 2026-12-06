//! Keyed byte storage scoped per space. Port of `server/src/files/storage.ts`;
//! the key layout and semantics are the compatibility contract with the TS
//! server, so a directory written by one is readable by the other.

mod local;

use std::pin::Pin;
use std::time::SystemTime;

use async_trait::async_trait;
use bytes::Bytes;
use futures::Stream;

pub use local::LocalBlobStore;

use crate::Result;

pub type ByteStream = Pin<Box<dyn Stream<Item = std::io::Result<Bytes>> + Send>>;

/// Write `body` to a new file at `path`.
pub(crate) async fn write_stream(path: &std::path::Path, body: ByteStream) -> std::io::Result<()> {
    write_hashed_stream(path, body, None).await.map(|_| ())
}

/// Write `body` to a new file at `path`, hashing it on the way: the
/// content-addressed key `<2 hex>/<sha256>.<extension>` and the size.
pub(crate) async fn stage_upload(
    path: &std::path::Path,
    body: ByteStream,
    extension: &str,
) -> std::io::Result<(String, u64)> {
    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    let size = write_hashed_stream(path, body, Some(&mut hasher)).await?;
    let digest = hex::encode(sha2::Digest::finalize(hasher));
    Ok((format!("{}/{digest}.{extension}", &digest[..2]), size))
}

async fn write_hashed_stream(
    path: &std::path::Path,
    mut body: ByteStream,
    mut hasher: Option<&mut sha2::Sha256>,
) -> std::io::Result<u64> {
    use futures::StreamExt;
    use sha2::Digest;
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::File::create(path).await?;
    let mut size = 0u64;
    while let Some(chunk) = body.next().await {
        let chunk = chunk?;
        if let Some(hasher) = hasher.as_deref_mut() {
            hasher.update(&chunk);
        }
        size += chunk.len() as u64;
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    Ok(size)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredFileInfo {
    pub key: String,
    pub size: u64,
    pub updated_at: SystemTime,
}

#[derive(Debug, Clone, Default)]
pub struct ListOptions {
    /// Key prefix. `None` lists only the content-addressed uploads layout
    /// (`<2 hex>/<name>`), nothing a space stores under its own prefixes.
    pub prefix: Option<String>,
    /// The `cursor` of a previous page; opaque to callers.
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct StoredFileListing {
    pub files: Vec<StoredFileInfo>,
    /// Set while more entries remain.
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredFileStat {
    pub size: u64,
    pub updated_at: SystemTime,
    /// HTTP entity tag, quotes included. Only has to change when the bytes do.
    pub etag: String,
}

/// Inclusive on both ends, like HTTP `Range` and S3's `Range` header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PutCondition {
    /// Apply only while the stored object still carries this entity tag.
    IfMatch(String),
    /// Apply only while nothing is stored under the key.
    IfNoneMatch,
}

/// A lost race is an outcome, not a failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConditionalPut {
    Stored { etag: String },
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpload {
    pub key: String,
    pub url: String,
    pub size: u64,
}

/// Storage-relative key for `key` within `space_id`, or `None` when it would
/// escape the space. Mirrors `containedKey` (`posix.resolve` semantics: `..`
/// clamps at the root, an absolute key ignores the space root).
pub fn contained_key(space_id: &str, key: &str) -> Option<String> {
    if !is_safe_space_id(space_id) {
        return None;
    }
    let mut stack: Vec<&str> = if key.starts_with('/') { vec![] } else { vec![space_id] };
    for segment in key.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            other => stack.push(other),
        }
    }
    if stack.len() >= 2 && stack[0] == space_id {
        Some(stack.join("/"))
    } else {
        None
    }
}

pub fn is_safe_space_id(space_id: &str) -> bool {
    !space_id.is_empty() && !space_id.contains('/') && space_id != "." && space_id != ".."
}

#[async_trait]
pub trait BlobStore: Send + Sync {
    /// Store `data` at `key`; returns the serving URL.
    async fn put(&self, space_id: &str, key: &str, data: Bytes) -> Result<String>;

    async fn put_conditional(
        &self,
        space_id: &str,
        key: &str,
        data: Bytes,
        condition: PutCondition,
    ) -> Result<ConditionalPut>;

    /// Store a stream under the SHA-256 of its bytes, without holding it in memory.
    async fn put_hashed(
        &self,
        space_id: &str,
        extension: &str,
        body: ByteStream,
    ) -> Result<StoredUpload>;

    /// Nothing lands under `key` unless the stream ends cleanly.
    async fn put_stream(&self, space_id: &str, key: &str, body: ByteStream) -> Result<()>;

    /// Whole object in memory; `None` if missing. Not for serving.
    async fn read(&self, space_id: &str, key: &str) -> Result<Option<Bytes>>;

    async fn stat(&self, space_id: &str, key: &str) -> Result<Option<StoredFileStat>>;

    async fn read_stream(
        &self,
        space_id: &str,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<ByteStream>>;

    async fn delete(&self, space_id: &str, key: &str) -> Result<()>;

    /// Errors if anything is left behind.
    async fn delete_all(&self, space_id: &str) -> Result<()>;

    async fn list(&self, space_id: &str, options: ListOptions) -> Result<StoredFileListing>;

    /// Serving URL for a key; no I/O.
    fn url(&self, space_id: &str, key: &str) -> String {
        crate::files::uploads::upload_url(space_id, key)
    }

    /// A direct URL to redirect to instead of proxying, when the backend has one.
    async fn redirect_url(&self, _space_id: &str, _key: &str) -> Result<Option<String>> {
        Ok(None)
    }
}

/// Every page of a listing.
pub async fn list_all_files(
    store: &dyn BlobStore,
    space_id: &str,
    prefix: Option<String>,
) -> Result<Vec<StoredFileInfo>> {
    let mut files = Vec::new();
    let mut cursor = None;
    loop {
        let page = store
            .list(
                space_id,
                ListOptions { prefix: prefix.clone(), cursor, limit: None },
            )
            .await?;
        files.extend(page.files);
        cursor = page.cursor;
        if cursor.is_none() {
            return Ok(files);
        }
    }
}

/// Delete every object under `prefix`; returns how many there were.
pub async fn delete_prefix(store: &dyn BlobStore, space_id: &str, prefix: &str) -> Result<usize> {
    let mut removed = 0;
    let mut cursor = None;
    loop {
        let page = store
            .list(
                space_id,
                ListOptions { prefix: Some(prefix.to_owned()), cursor, limit: None },
            )
            .await?;
        for file in &page.files {
            store.delete(space_id, &file.key).await?;
        }
        removed += page.files.len();
        cursor = page.cursor;
        if cursor.is_none() {
            return Ok(removed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::contained_key;

    #[test]
    fn contains_keys_like_posix_resolve() {
        assert_eq!(contained_key("s1", "ab/file.png").as_deref(), Some("s1/ab/file.png"));
        assert_eq!(contained_key("s1", "a/../b").as_deref(), Some("s1/b"));
        assert_eq!(contained_key("s1", "../s1/x").as_deref(), Some("s1/x"));
        assert_eq!(contained_key("s1", "../s2/x"), None);
        assert_eq!(contained_key("s1", "."), None);
        assert_eq!(contained_key("s1", "/s1/x").as_deref(), Some("s1/x"));
        assert_eq!(contained_key("s1", "/s2/x"), None);
        assert_eq!(contained_key("a/b", "x"), None);
        assert_eq!(contained_key("..", "x"), None);
    }
}
