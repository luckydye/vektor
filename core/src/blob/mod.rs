#[cfg(not(target_arch = "wasm32"))]
mod local;
#[cfg(target_arch = "wasm32")]
pub mod r2;

use std::pin::Pin;
use std::time::SystemTime;

use async_trait::async_trait;
use bytes::Bytes;
use futures::Stream;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use local::file_stream;
#[cfg(not(target_arch = "wasm32"))]
pub use local::LocalBlobStore;

use crate::Result;

pub type ByteStream = Pin<Box<dyn Stream<Item = std::io::Result<Bytes>> + Send>>;

pub fn bytes_stream(data: Vec<u8>) -> ByteStream {
    Box::pin(futures::stream::once(async move { Ok(Bytes::from(data)) }))
}

pub async fn collect_stream(mut stream: ByteStream) -> Result<Vec<u8>> {
    use futures::StreamExt;
    let mut out = Vec::new();
    while let Some(chunk) = stream.next().await {
        out.extend_from_slice(&chunk?);
    }
    Ok(out)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn write_stream(path: &std::path::Path, body: ByteStream) -> std::io::Result<()> {
    write_hashed_stream(path, body, None).await.map(|_| ())
}

#[cfg(not(target_arch = "wasm32"))]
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

pub const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(not(target_arch = "wasm32"))]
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
    let bounded = hasher.is_some();
    while let Some(chunk) = body.next().await {
        let chunk = chunk?;
        size += chunk.len() as u64;
        if bounded && size > MAX_UPLOAD_BYTES {
            drop(file);
            let _ = tokio::fs::remove_file(path).await;
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("Upload exceeds maximum size of {MAX_UPLOAD_BYTES} bytes"),
            ));
        }
        if let Some(hasher) = hasher.as_deref_mut() {
            hasher.update(&chunk);
        }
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
    pub prefix: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct StoredFileListing {
    pub files: Vec<StoredFileInfo>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredFileStat {
    pub size: u64,
    pub updated_at: SystemTime,
    pub etag: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PutCondition {
    IfMatch(String),
    IfNoneMatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConditionalPut {
    Stored { etag: String },
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StoredUpload {
    pub key: String,
    pub size: u64,
}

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
    async fn put(&self, space_id: &str, key: &str, data: Bytes) -> Result<()>;

    async fn put_conditional(
        &self,
        space_id: &str,
        key: &str,
        data: Bytes,
        condition: PutCondition,
    ) -> Result<ConditionalPut>;

    async fn put_hashed(
        &self,
        space_id: &str,
        extension: &str,
        body: ByteStream,
    ) -> Result<StoredUpload>;

    async fn put_stream(&self, space_id: &str, key: &str, body: ByteStream) -> Result<()>;

    async fn read(&self, space_id: &str, key: &str) -> Result<Option<Bytes>>;

    async fn stat(&self, space_id: &str, key: &str) -> Result<Option<StoredFileStat>>;

    async fn read_stream(
        &self,
        space_id: &str,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<ByteStream>>;

    async fn delete(&self, space_id: &str, key: &str) -> Result<()>;

    async fn delete_all(&self, space_id: &str) -> Result<()>;

    async fn list(&self, space_id: &str, options: ListOptions) -> Result<StoredFileListing>;

    async fn redirect_url(&self, _space_id: &str, _key: &str) -> Result<Option<String>> {
        Ok(None)
    }
}

/// The keys of `put_hashed`, which are all a listing without a prefix returns.
pub(crate) fn content_addressed_key() -> &'static regex::Regex {
    crate::static_regex!(r"^[0-9a-f]{2}/[^/]+$")
}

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
