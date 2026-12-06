//! Where a space's database lives.
//!
//! The core owns no global database. Which database holds which space, slug
//! uniqueness, allocation and retention belong to the consumer, which keeps the
//! global (auth) database. It answers through a [`SpaceLocator`]; the core then
//! opens, migrates, caches and evicts the connection.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;

use crate::db::Source;
use crate::{Error, Result};

/// Where one space's database is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpaceLocation {
    /// A local SQLite file; created when missing.
    File(PathBuf),
    /// A database that lives as long as the platform caches it (tests, dev).
    Memory,
    /// A hosted libSQL database (`libsql:`, `https:`, `wss:`, ...) and its own token.
    Remote { url: String, auth_token: String },
}

/// What a cached connection costs to keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConnectionKind {
    File,
    Memory,
    Remote,
}

impl SpaceLocation {
    pub fn kind(&self) -> ConnectionKind {
        match self {
            SpaceLocation::File(_) => ConnectionKind::File,
            SpaceLocation::Memory => ConnectionKind::Memory,
            SpaceLocation::Remote { .. } => ConnectionKind::Remote,
        }
    }

    /// The database's identity, so a process remembers which ones it migrated.
    /// `None` for memory: every open of one is a new, empty database.
    pub fn identity(&self) -> Option<String> {
        match self {
            SpaceLocation::File(path) => Some(path.to_string_lossy().into_owned()),
            SpaceLocation::Memory => None,
            SpaceLocation::Remote { url, .. } => Some(url.clone()),
        }
    }

    /// The connection source for this location.
    pub async fn open(&self) -> Result<Arc<Source>> {
        match self {
            SpaceLocation::File(path) => Source::open_local(path).await,
            SpaceLocation::Memory => open_memory_source().await,
            SpaceLocation::Remote { url, auth_token } => {
                Source::open_remote(&remote_driver_url(url)?, auth_token).await
            }
        }
    }
}

/// Answers where an existing space's database is.
#[async_trait]
pub trait SpaceLocator: Send + Sync {
    /// `None` when the space has no database (unknown, deleted, not yet allocated).
    async fn locate(&self, space_id: &str) -> Result<Option<SpaceLocation>>;
}

/// Spaces as `<dir>/<space_id>.db` files, the layout of local mode.
pub struct LocalSpaces {
    dir: PathBuf,
}

impl LocalSpaces {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// The file a space has, or would get, in this directory. `None` for an id
    /// that is not a plain file name.
    pub fn location(&self, space_id: &str) -> Option<SpaceLocation> {
        is_plain_id(space_id).then(|| SpaceLocation::File(self.dir.join(format!("{space_id}.db"))))
    }

    /// Every space with a database file here, sorted.
    pub fn list_space_ids(&self) -> Result<Vec<String>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut ids = Vec::new();
        for entry in entries {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if let Some(id) = name.strip_suffix(".db").filter(|id| is_plain_id(id)) {
                ids.push(id.to_owned());
            }
        }
        ids.sort();
        Ok(ids)
    }
}

#[async_trait]
impl SpaceLocator for LocalSpaces {
    async fn locate(&self, space_id: &str) -> Result<Option<SpaceLocation>> {
        Ok(self.location(space_id).filter(|location| match location {
            SpaceLocation::File(path) => path.exists(),
            _ => true,
        }))
    }
}

/// Memory spaces exist only in the platform's cache, so there is nothing to locate.
pub struct MemorySpaces;

#[async_trait]
impl SpaceLocator for MemorySpaces {
    async fn locate(&self, _space_id: &str) -> Result<Option<SpaceLocation>> {
        Ok(None)
    }
}

fn is_plain_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// libsql gives every `:memory:` connection a private database, and the crate
/// opens one connection per transaction, so a memory space is a throwaway temp
/// file instead.
async fn open_memory_source() -> Result<Arc<Source>> {
    let path = std::env::temp_dir()
        .join("vektor-core-memory")
        .join(format!("{}.db", uuid::Uuid::new_v4()));
    Source::open_local(path).await
}

/// The HTTP(S) URL the driver connects to: `libsql:`/`wss:` are the same
/// endpoint as `https:`; `tls=0` and `ws:` mean plain http.
pub fn remote_driver_url(database_url: &str) -> Result<String> {
    let parsed = url::Url::parse(database_url)
        .map_err(|e| Error::invalid(format!("invalid URL {database_url}: {e}")))?;
    let secure = match parsed.scheme() {
        "libsql" => !parsed.query_pairs().any(|(k, v)| k == "tls" && v == "0"),
        "https" | "wss" => true,
        _ => false,
    };
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_owned(),
        _ => String::new(),
    };
    let scheme = if secure { "https" } else { "http" };
    Ok(format!("{scheme}://{host}{}", parsed.path().trim_end_matches('/')))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_spaces_reject_path_like_ids() {
        let local = LocalSpaces::new("/data/spaces");
        assert!(local.location("space_abc-1").is_some());
        assert!(local.location("../auth").is_none());
        assert!(local.location("").is_none());
    }

    #[test]
    fn remote_urls_map_to_http() {
        assert_eq!(remote_driver_url("libsql://db.example.com").unwrap(), "https://db.example.com");
        assert_eq!(remote_driver_url("libsql://h:8080/?tls=0").unwrap(), "http://h:8080");
        assert_eq!(remote_driver_url("wss://h/x/").unwrap(), "https://h/x");
    }
}
