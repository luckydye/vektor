mod browse;
mod cache;
mod commit;
mod http_backend;
mod lfs;
mod publish;
mod run;
mod state;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::blob::{delete_prefix, BlobStore};
use crate::db::ChangeSink;
use crate::Result;

pub use browse::{Commit, LfsFile, RawFile, RepositoryBlob, RepositoryOverview, TreeEntry};
pub use commit::{CommitAuthor, CommitFile, CommitRequest, CommitResult};
pub use http_backend::{ServiceRequest, ServiceResponse};
pub use lfs::LfsObject;
pub use publish::Received;
pub use state::{RefUpdate, RepoState};

pub const DEFAULT_BRANCH: &str = "main";

/// Git repositories whose durable state is blobs; the bare repositories on disk are a cache.
pub struct GitRepos {
    pub(crate) blobs: Arc<dyn BlobStore>,
    pub(crate) sink: Arc<dyn ChangeSink>,
    pub(crate) cache_root: PathBuf,
    pub(crate) locks: Mutex<HashMap<(String, String), Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) backend: tokio::sync::OnceCell<PathBuf>,
}

impl GitRepos {
    pub fn new(blobs: Arc<dyn BlobStore>, sink: Arc<dyn ChangeSink>, cache_root: PathBuf) -> Self {
        Self {
            blobs,
            sink,
            cache_root,
            locks: Mutex::default(),
            backend: tokio::sync::OnceCell::new(),
        }
    }

    pub(crate) fn lock_for(&self, space_id: &str, document_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock().expect("git locks poisoned");
        locks.entry((space_id.to_owned(), document_id.to_owned())).or_default().clone()
    }

    pub async fn delete(&self, space_id: &str, document_id: &str) -> Result<()> {
        let lock = self.lock_for(space_id, document_id);
        let _guard = lock.lock().await;
        delete_prefix(
            self.blobs.as_ref(),
            space_id,
            &format!("{}/", state::repo_prefix(document_id)),
        )
        .await?;
        self.invalidate(space_id, document_id).await
    }
}
