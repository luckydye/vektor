//! Disk store behind the job cache. Port of `platform/bun/jobCacheStore.ts`.
//!
//! Entries live under `<data>/job-cache/<scope>/<key>`, one directory per scope,
//! shared with the TS server. Each file is one JSON header line
//! (`{"expiresAt":..,"kind":..,"gzip":..}`) then the payload; this store only
//! reads the header's `expiresAt` to prune. The whole cache is held under a byte
//! budget by evicting expired entries first, then least recently read ones (read
//! time is the file's mtime, which a read touches).
//!
//! Deviation: `scope` and `key` containing `..` or absolute components are
//! refused, where TS would join them blindly.

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::Bytes;
use tokio::io::AsyncReadExt;

use crate::platform::config::Config;
use crate::{Error, Result};
use crate::time;

/// How much may be written before the budget is checked again. Pruning stats
/// every entry, so it runs once per batch of writes rather than per entry.
const PRUNE_AFTER_BYTES: u64 = 32 * 1024 * 1024;

/// The header is one short JSON line; this bounds what a prune has to read.
const MAX_HEADER_BYTES: usize = 256;

/// `JobCacheStore` of the platform: raw entries by `(scope, key)`.
#[async_trait]
pub trait JobCacheStore: Send + Sync {
    /// The entry's file bytes, touching it so eviction sees the read.
    async fn read(&self, scope: &str, key: &str) -> Result<Option<Bytes>>;
    async fn write(&self, scope: &str, key: &str, entry: &[u8]) -> Result<()>;
    async fn delete(&self, scope: &str, key: &str) -> Result<()>;
}

/// When the entry whose file starts with `head` expires (ms since the epoch),
/// `None` for never or an unreadable header. Port of `entryExpiry`.
pub fn entry_expiry(head: &[u8]) -> Option<i64> {
    let split = head.iter().position(|b| *b == b'\n')?;
    let header: serde_json::Value = serde_json::from_slice(&head[..split]).ok()?;
    let expires = header.get("expiresAt")?;
    expires.as_i64().or_else(|| expires.as_f64().map(|f| f as i64))
}

struct Inner {
    root: PathBuf,
    max_bytes: u64,
    /// Written bytes since the last prune: the budget covers the whole directory.
    unaccounted: AtomicU64,
    pruning: AtomicBool,
}

#[derive(Clone)]
pub struct DiskJobCacheStore {
    inner: Arc<Inner>,
}

fn safe_component(part: &str) -> Result<()> {
    let path = Path::new(part);
    let ok = !part.is_empty()
        && path.components().all(|c| matches!(c, Component::Normal(_)));
    if ok {
        Ok(())
    } else {
        Err(Error::invalid(format!("invalid job cache path part: {part}")))
    }
}

impl DiskJobCacheStore {
    pub fn new(config: &Config) -> Self {
        Self::with_root(config.job_cache_directory(), config.job_cache_budget())
    }

    pub fn with_root(root: PathBuf, max_bytes: u64) -> Self {
        Self {
            inner: Arc::new(Inner {
                root,
                max_bytes,
                unaccounted: AtomicU64::new(0),
                pruning: AtomicBool::new(false),
            }),
        }
    }

    fn path_of(&self, scope: &str, key: &str) -> Result<PathBuf> {
        safe_component(scope)?;
        safe_component(key)?;
        Ok(self.inner.root.join(scope).join(key))
    }

    /// Run a prune in the background once enough has been written since the last.
    fn schedule_prune(&self, written: u64) {
        let total = self.inner.unaccounted.fetch_add(written, Ordering::SeqCst) + written;
        if total < PRUNE_AFTER_BYTES {
            return;
        }
        if self.inner.pruning.swap(true, Ordering::SeqCst) {
            return;
        }
        self.inner.unaccounted.store(0, Ordering::SeqCst);
        let inner = self.inner.clone();
        tokio::spawn(async move {
            if let Err(error) = prune(&inner).await {
                eprintln!("[jobCache] prune failed: {error}");
            }
            inner.pruning.store(false, Ordering::SeqCst);
        });
    }

    /// Drop expired entries, then the least recently read until the cache fits
    /// its budget. Normally scheduled by `write`; exposed for callers that want to
    /// prune on their own cadence.
    pub async fn prune_now(&self) -> Result<()> {
        prune(&self.inner).await
    }
}

async fn list_entries(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let Ok(mut scopes) = tokio::fs::read_dir(root).await else { return files };
    while let Ok(Some(scope)) = scopes.next_entry().await {
        let is_dir = scope.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        let Ok(mut names) = tokio::fs::read_dir(scope.path()).await else { continue };
        while let Ok(Some(name)) = names.next_entry().await {
            files.push(name.path());
        }
    }
    files
}

/// Reads only the header line, so pruning never pulls whole blobs into memory.
async fn read_expiry(path: &Path) -> Option<i64> {
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let mut head = vec![0u8; MAX_HEADER_BYTES];
    let mut filled = 0;
    while filled < MAX_HEADER_BYTES {
        match file.read(&mut head[filled..]).await {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => break,
        }
    }
    entry_expiry(&head[..filled])
}

async fn prune(inner: &Inner) -> Result<()> {
    let budget = inner.max_bytes;
    let now = time::now_ms();
    let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total: u64 = 0;

    for path in list_entries(&inner.root).await {
        let Ok(meta) = tokio::fs::metadata(&path).await else { continue };
        if !meta.is_file() {
            continue;
        }
        if let Some(expires_at) = read_expiry(&path).await {
            if expires_at <= now {
                let _ = tokio::fs::remove_file(&path).await;
                continue;
            }
        }
        let used_at = meta.modified().unwrap_or(UNIX_EPOCH);
        total += meta.len();
        entries.push((path, meta.len(), used_at));
    }

    if total <= budget {
        return Ok(());
    }

    entries.sort_by_key(|(_, _, used_at)| *used_at);
    let mut evicted = 0usize;
    for (path, size, _) in entries {
        if total <= budget {
            break;
        }
        let _ = tokio::fs::remove_file(&path).await;
        total = total.saturating_sub(size);
        evicted += 1;
    }
    eprintln!(
        "[jobCache] evicted least-recently-used entries: evicted={evicted} remainingBytes={total} budget={budget}"
    );
    Ok(())
}

#[async_trait]
impl JobCacheStore for DiskJobCacheStore {
    async fn read(&self, scope: &str, key: &str) -> Result<Option<Bytes>> {
        let path = self.path_of(scope, key)?;
        let Ok(data) = tokio::fs::read(&path).await else { return Ok(None) };
        // Eviction orders by mtime, so a hit has to move the entry to the front.
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
        Ok(Some(Bytes::from(data)))
    }

    async fn write(&self, scope: &str, key: &str, entry: &[u8]) -> Result<()> {
        let path = self.path_of(scope, key)?;
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        // Written beside the entry and renamed, so a crashed run cannot leave a
        // half-written file that reads as a hit.
        let mut staging = path.as_os_str().to_owned();
        staging.push(format!(".{}.tmp", std::process::id()));
        let staging = PathBuf::from(staging);
        tokio::fs::write(&staging, entry).await?;
        if let Err(error) = tokio::fs::rename(&staging, &path).await {
            let _ = tokio::fs::remove_file(&staging).await;
            return Err(error.into());
        }
        self.schedule_prune(entry.len() as u64);
        Ok(())
    }

    async fn delete(&self, scope: &str, key: &str) -> Result<()> {
        let path = self.path_of(scope, key)?;
        let _ = tokio::fs::remove_file(path).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_expiry_from_header_line() {
        assert_eq!(
            entry_expiry(b"{\"expiresAt\":1700000000000,\"kind\":\"b\",\"gzip\":false}\npayload"),
            Some(1_700_000_000_000)
        );
        assert_eq!(entry_expiry(b"{\"expiresAt\":null,\"kind\":\"j\",\"gzip\":true}\nx"), None);
        assert_eq!(entry_expiry(b"not json\nx"), None);
        assert_eq!(entry_expiry(b"{\"expiresAt\":5}"), None);
    }

    #[test]
    fn refuses_traversal() {
        assert!(safe_component("job:abc").is_ok());
        assert!(safe_component("..").is_err());
        assert!(safe_component("a/../b").is_err());
        assert!(safe_component("").is_err());
    }
}
