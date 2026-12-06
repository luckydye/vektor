//! Filesystem adapter. Port of `server/src/platform/bun/localBlobStore.ts`: one
//! directory per space under `root`, keys are relative paths, in-flight uploads
//! live in `<space>/.staging` and are never listed.

use std::collections::HashMap;
use std::fs::Metadata;
use std::io::{self, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::Bytes;
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use uuid::Uuid;

use super::{
    stage_upload, write_stream, contained_key, is_safe_space_id, BlobStore, ByteRange, ByteStream, ConditionalPut,
    ListOptions, PutCondition, StoredFileInfo, StoredFileListing, StoredFileStat, StoredUpload,
};
use crate::{Error, Result};

const STAGING: &str = ".staging";
const CHUNK: usize = 64 * 1024;

pub struct LocalBlobStore {
    root: PathBuf,
    /// Serializes conditional writes per file; per process, which is the scope
    /// a local filesystem serves.
    locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

impl LocalBlobStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), locks: Mutex::new(HashMap::new()) }
    }

    /// Where a key lives, or `None` when it would land outside the space.
    fn resolve(&self, space_id: &str, key: &str) -> Option<PathBuf> {
        let contained = contained_key(space_id, key)?;
        Some(contained.split('/').fold(self.root.clone(), |path, part| path.join(part)))
    }

    fn resolve_for_write(&self, space_id: &str, key: &str) -> Result<PathBuf> {
        self.resolve(space_id, key).ok_or_else(|| Error::OutsideSpace(key.to_owned()))
    }

    fn lock_for(&self, path: &Path) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock().expect("lock map poisoned");
        locks.entry(path.to_owned()).or_default().clone()
    }

    fn staging_path(&self, space_id: &str) -> PathBuf {
        self.root.join(space_id).join(STAGING).join(Uuid::new_v4().to_string())
    }
}

/// Entity tag from size, mtime (ms) and inode, each in base 36 — the same shape
/// the TS adapter produces. Only change-detection matters, not byte equality
/// across implementations.
fn file_etag(meta: &Metadata) -> String {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format!("\"{}-{}-{}\"", base36(meta.len()), base36(mtime_ms), base36(inode(meta)))
}

#[cfg(unix)]
fn inode(meta: &Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(meta)
}

/// No stable inode on this platform; the staged rename still changes mtime.
#[cfg(not(unix))]
fn inode(_meta: &Metadata) -> u64 {
    0
}

fn base36(mut n: u64) -> String {
    if n == 0 {
        return "0".into();
    }
    let mut digits = Vec::new();
    while n > 0 {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    digits.reverse();
    String::from_utf8(digits).expect("ascii")
}

async fn ensure_parent(path: &Path) -> io::Result<()> {
    match path.parent() {
        Some(parent) => fs::create_dir_all(parent).await,
        None => Ok(()),
    }
}

async fn stat_path(path: &Path) -> Option<Metadata> {
    // A directory is not a stored object.
    fs::metadata(path).await.ok().filter(Metadata::is_file)
}

#[async_trait]
impl BlobStore for LocalBlobStore {
    async fn put(&self, space_id: &str, key: &str, data: Bytes) -> Result<String> {
        let path = self.resolve_for_write(space_id, key)?;
        ensure_parent(&path).await?;
        fs::write(&path, &data).await?;
        Ok(self.url(space_id, key))
    }

    async fn put_conditional(
        &self,
        space_id: &str,
        key: &str,
        data: Bytes,
        condition: PutCondition,
    ) -> Result<ConditionalPut> {
        let path = self.resolve_for_write(space_id, key)?;
        ensure_parent(&path).await?;

        match condition {
            PutCondition::IfNoneMatch => {
                // `create_new` is atomic in the kernel; no lock needed.
                let mut file = match OpenOptions::new().write(true).create_new(true).open(&path).await
                {
                    Ok(file) => file,
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                        return Ok(ConditionalPut::Conflict)
                    }
                    Err(e) => return Err(e.into()),
                };
                file.write_all(&data).await?;
                file.flush().await?;
                drop(file);
                Ok(match stat_path(&path).await {
                    Some(meta) => ConditionalPut::Stored { etag: file_etag(&meta) },
                    None => ConditionalPut::Conflict,
                })
            }
            PutCondition::IfMatch(expected) => {
                let lock = self.lock_for(&path);
                let _guard = lock.lock().await;

                match stat_path(&path).await {
                    Some(meta) if file_etag(&meta) == expected => {}
                    _ => return Ok(ConditionalPut::Conflict),
                }

                // Rename into place so the new version lands on its own inode.
                let dir = path.parent().expect("keys resolve below the space directory");
                let staged = dir.join(format!(".{}.tmp", Uuid::new_v4()));
                let swapped = async {
                    fs::write(&staged, &data).await?;
                    fs::rename(&staged, &path).await
                }
                .await;
                if let Err(e) = swapped {
                    let _ = fs::remove_file(&staged).await;
                    return Err(e.into());
                }
                Ok(match stat_path(&path).await {
                    Some(meta) => ConditionalPut::Stored { etag: file_etag(&meta) },
                    None => ConditionalPut::Conflict,
                })
            }
        }
    }

    async fn put_hashed(
        &self,
        space_id: &str,
        extension: &str,
        body: ByteStream,
    ) -> Result<StoredUpload> {
        if !is_safe_space_id(space_id) {
            return Err(Error::OutsideSpace(space_id.to_owned()));
        }
        let staged = self.staging_path(space_id);
        ensure_parent(&staged).await?;

        let result: Result<StoredUpload> = async {
            let (key, size) = stage_upload(&staged, body, extension).await?;
            // Only a hostile extension can escape; fail rather than report a URL
            // for bytes nobody can serve.
            let path = self.resolve_for_write(space_id, &key)?;
            ensure_parent(&path).await?;
            fs::rename(&staged, &path).await?;
            Ok(StoredUpload { url: self.url(space_id, &key), key, size })
        }
        .await;

        if result.is_err() {
            let _ = fs::remove_file(&staged).await;
        }
        result
    }

    async fn put_stream(&self, space_id: &str, key: &str, body: ByteStream) -> Result<()> {
        let path = self.resolve_for_write(space_id, key)?;
        let staged = self.staging_path(space_id);
        ensure_parent(&staged).await?;

        let result: Result<()> = async {
            write_stream(&staged, body).await?;
            ensure_parent(&path).await?;
            fs::rename(&staged, &path).await?;
            Ok(())
        }
        .await;

        if result.is_err() {
            let _ = fs::remove_file(&staged).await;
        }
        result
    }

    async fn read(&self, space_id: &str, key: &str) -> Result<Option<Bytes>> {
        let Some(path) = self.resolve(space_id, key) else { return Ok(None) };
        Ok(fs::read(path).await.ok().map(Bytes::from))
    }

    async fn stat(&self, space_id: &str, key: &str) -> Result<Option<StoredFileStat>> {
        let Some(path) = self.resolve(space_id, key) else { return Ok(None) };
        Ok(stat_path(&path).await.map(|meta| StoredFileStat {
            size: meta.len(),
            updated_at: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            etag: file_etag(&meta),
        }))
    }

    async fn read_stream(
        &self,
        space_id: &str,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<ByteStream>> {
        let Some(path) = self.resolve(space_id, key) else { return Ok(None) };
        if stat_path(&path).await.is_none() {
            return Ok(None);
        }
        let mut file = match File::open(&path).await {
            Ok(file) => file,
            Err(_) => return Ok(None),
        };
        let remaining = match range {
            Some(range) => {
                file.seek(SeekFrom::Start(range.start)).await?;
                // Inclusive end; an inverted range yields nothing.
                (range.end + 1).saturating_sub(range.start)
            }
            None => u64::MAX,
        };

        // What is left to read travels in the state: each step's future is its own.
        let stream = futures::stream::unfold(Some((file, remaining)), |state| async move {
            let (mut file, remaining) = state?;
            if remaining == 0 {
                return None;
            }
            let want = remaining.min(CHUNK as u64) as usize;
            let mut buf = vec![0u8; want];
            match file.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok(Bytes::from(buf)), Some((file, remaining - n as u64))))
                }
                Err(e) => Some((Err(e), None)),
            }
        });
        Ok(Some(Box::pin(stream)))
    }

    async fn delete(&self, space_id: &str, key: &str) -> Result<()> {
        if let Some(path) = self.resolve(space_id, key) {
            let _ = fs::remove_file(path).await;
        }
        Ok(())
    }

    async fn delete_all(&self, space_id: &str) -> Result<()> {
        if !is_safe_space_id(space_id) {
            return Ok(());
        }
        match fs::remove_dir_all(self.root.join(space_id)).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    async fn list(&self, space_id: &str, options: ListOptions) -> Result<StoredFileListing> {
        // Same as TS: a prefix that would escape the space lists nothing.
        if let Some(prefix) = &options.prefix {
            if contained_key(space_id, prefix).is_none() {
                return Ok(StoredFileListing::default());
            }
        }
        if !is_safe_space_id(space_id) {
            return Ok(StoredFileListing::default());
        }
        let root = self.root.join(space_id);
        let mut keys = collect_keys(&root, options.prefix.as_deref()).await;
        // Lexical order, which a cursor key and S3 both rely on.
        keys.sort();

        let page: Vec<&String> = match &options.cursor {
            Some(after) => keys.iter().filter(|k| k.as_str() > after.as_str()).collect(),
            None => keys.iter().collect(),
        };
        let limited: Vec<&String> = match options.limit {
            Some(limit) if limit > 0 => page.iter().take(limit).copied().collect(),
            _ => page.clone(),
        };

        let mut files = Vec::with_capacity(limited.len());
        for key in &limited {
            let Ok(meta) = fs::metadata(key.split('/').fold(root.clone(), |p, s| p.join(s))).await
            else {
                continue;
            };
            files.push(StoredFileInfo {
                key: (*key).clone(),
                size: meta.len(),
                updated_at: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            });
        }

        let cursor = (limited.len() < page.len()).then(|| limited.last().map(|k| (*k).clone())).flatten();
        Ok(StoredFileListing { files, cursor })
    }
}

/// Every file key below `dir`, relative to `base`, skipping `.staging`.
async fn walk(dir: PathBuf, base: String) -> Vec<String> {
    let mut found = Vec::new();
    let mut pending = vec![(dir, base)];
    while let Some((dir, base)) = pending.pop() {
        let Ok(mut entries) = fs::read_dir(&dir).await else { continue };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == STAGING {
                continue;
            }
            let key = if base.is_empty() { name.clone() } else { format!("{base}/{name}") };
            let Ok(kind) = entry.file_type().await else { continue };
            if kind.is_dir() {
                pending.push((entry.path(), key));
            } else if kind.is_file() {
                found.push(key);
            }
        }
    }
    found
}

/// Keys under `prefix`, or every content-addressed key (`<2 hex>/...`) when omitted.
async fn collect_keys(root: &Path, prefix: Option<&str>) -> Vec<String> {
    match prefix {
        None => {
            let mut found = Vec::new();
            let Ok(mut entries) = fs::read_dir(root).await else { return found };
            while let Ok(Some(entry)) = entries.next_entry().await {
                let name = entry.file_name().to_string_lossy().into_owned();
                let is_shard = name.len() == 2 && name.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
                let is_dir = entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
                if is_dir && is_shard {
                    found.extend(walk(entry.path(), name).await);
                }
            }
            found
        }
        // A prefix is a key prefix, not necessarily a directory: walk its parent
        // and keep what starts with it, as an object store would.
        Some(prefix) => {
            let parent = prefix.rfind('/').map_or("", |i| &prefix[..i]);
            let dir = parent.split('/').filter(|s| !s.is_empty()).fold(root.to_owned(), |p, s| p.join(s));
            let keys = walk(dir, parent.to_owned()).await;
            keys.into_iter().filter(|k| k.starts_with(prefix)).collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    async fn collect(stream: ByteStream) -> Vec<u8> {
        let mut out = Vec::new();
        let mut stream = stream;
        while let Some(chunk) = stream.next().await {
            out.extend_from_slice(&chunk.unwrap());
        }
        out
    }

    #[tokio::test]
    async fn range_reads_stop_at_the_range_end() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalBlobStore::new(dir.path());
        let body: Vec<u8> = (0..(CHUNK * 3)).map(|i| (i % 251) as u8).collect();
        store.put("space_1", "big.bin", Bytes::from(body.clone())).await.unwrap();

        // Spans more than one chunk, so the count has to carry across reads.
        let range = ByteRange { start: 10, end: (CHUNK + 20) as u64 };
        let read = store.read_stream("space_1", "big.bin", Some(range)).await.unwrap().unwrap();
        assert_eq!(collect(read).await, body[10..=CHUNK + 20].to_vec());

        let whole = store.read_stream("space_1", "big.bin", None).await.unwrap().unwrap();
        assert_eq!(collect(whole).await, body);
    }
}