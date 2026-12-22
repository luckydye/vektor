use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;

use crate::db::Source;
use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpaceLocation {
    File(PathBuf),
    Memory,
    #[cfg(target_arch = "wasm32")]
    Durable(crate::db::conn::DurableSql),
    Remote { url: String, auth_token: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConnectionKind {
    File,
    Memory,
    Durable,
    Remote,
}

impl SpaceLocation {
    pub fn kind(&self) -> ConnectionKind {
        match self {
            SpaceLocation::File(_) => ConnectionKind::File,
            SpaceLocation::Memory => ConnectionKind::Memory,
            #[cfg(target_arch = "wasm32")]
            SpaceLocation::Durable(_) => ConnectionKind::Durable,
            SpaceLocation::Remote { .. } => ConnectionKind::Remote,
        }
    }

    pub fn identity(&self) -> Option<String> {
        match self {
            SpaceLocation::File(path) => Some(path.to_string_lossy().into_owned()),
            SpaceLocation::Memory => None,
            #[cfg(target_arch = "wasm32")]
            SpaceLocation::Durable(_) => Some("durable".to_owned()),
            SpaceLocation::Remote { url, .. } => Some(url.clone()),
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub async fn open(&self) -> Result<Arc<Source>> {
        match self {
            SpaceLocation::Durable(sql) => Ok(Source::open_durable(sql.clone())),
            _ => Err(Error::other("a Durable Object only opens its own storage")),
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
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

#[async_trait]
pub trait SpaceLocator: Send + Sync {
    async fn locate(&self, space_id: &str) -> Result<Option<SpaceLocation>>;
}

pub struct LocalSpaces {
    dir: PathBuf,
}

impl LocalSpaces {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn location(&self, space_id: &str) -> Option<SpaceLocation> {
        is_plain_id(space_id).then(|| SpaceLocation::File(self.dir.join(format!("{space_id}.db"))))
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

#[cfg(not(target_arch = "wasm32"))]
async fn open_memory_source() -> Result<Arc<Source>> {
    let path = std::env::temp_dir()
        .join("vektor-core-memory")
        .join(format!("{}.db", uuid::Uuid::new_v4()));
    Source::open_local(path).await
}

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
