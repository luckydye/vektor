use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;

use crate::blob::BlobStore;
#[cfg(not(target_arch = "wasm32"))]
use crate::blob::LocalBlobStore;
use crate::db::migrate::ensure_space_schema;
#[cfg(not(target_arch = "wasm32"))]
use crate::git::GitRepos;
use crate::space::spaces::Space;
#[cfg(not(target_arch = "wasm32"))]
use crate::db::NoopSink;
use crate::db::{ChangeSink, Db, SharedState, SpaceState, SpaceStore};
use crate::params;
use crate::platform::config::Config;
use crate::platform::deps::SpaceDeps;
use crate::search::embedding::embed_search_query;
#[cfg(not(target_arch = "wasm32"))]
use crate::platform::job_cache_store::{DiskJobCacheStore, JobCacheStore};
use crate::platform::locator::{ConnectionKind, SpaceLocation, SpaceLocator};
#[cfg(not(target_arch = "wasm32"))]
use crate::platform::locator::{LocalSpaces, MemorySpaces};
#[cfg(not(target_arch = "wasm32"))]
use crate::platform::s3_blob_store::{create_s3_blob_store, S3StorageOptions};
use crate::space::SpaceHandle;
use crate::{Error, Result};

const IDLE_BEFORE_CLOSE: Duration = Duration::from_secs(60);

const MAX_OPEN_REMOTE_SPACE_DBS: usize = 4096;

struct CachedSpace {
    store: SpaceStore,
    kind: ConnectionKind,
    last_used: Instant,
}

#[derive(Default)]
struct StateInner {
    spaces: HashMap<String, CachedSpace>,
    migrated: HashSet<String>,
    states: HashMap<String, Weak<SpaceState>>,
}

#[derive(Default)]
struct PlatformState {
    inner: Mutex<StateInner>,
    open_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn migrated_key(space_id: &str, identity: &str) -> String {
    format!("{space_id}\u{0}{identity}")
}

impl PlatformState {
    fn lock(&self) -> std::sync::MutexGuard<'_, StateInner> {
        self.inner.lock().expect("state poisoned")
    }

    fn cached(&self, space_id: &str) -> Option<SpaceStore> {
        let mut inner = self.lock();
        let entry = inner.spaces.get_mut(space_id)?;
        entry.last_used = Instant::now();
        Some(entry.store.clone())
    }

    fn open_lock(&self, space_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.open_locks.lock().expect("state poisoned");
        locks.entry(space_id.to_owned()).or_default().clone()
    }

    fn evict_idle(&self, max_open_files: usize) {
        let mut inner = self.lock();
        let idle_since = Instant::now().checked_sub(IDLE_BEFORE_CLOSE);

        for (kind, limit) in
            [(ConnectionKind::File, max_open_files), (ConnectionKind::Remote, MAX_OPEN_REMOTE_SPACE_DBS)]
        {
            if limit == 0 {
                continue;
            }
            let mut of_kind: Vec<(String, Instant)> = inner
                .spaces
                .iter()
                .filter(|(_, entry)| entry.kind == kind)
                .map(|(id, entry)| (id.clone(), entry.last_used))
                .collect();
            let mut open_count = of_kind.len();
            if open_count <= limit {
                continue;
            }
            of_kind.sort_by_key(|(_, used)| *used);
            for (space_id, used) in of_kind {
                if open_count <= limit {
                    break;
                }
                if idle_since.is_some_and(|since| used <= since) {
                    inner.spaces.remove(&space_id);
                    open_count -= 1;
                }
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn configured_blob_store(config: &Config) -> Result<Arc<dyn BlobStore>> {
    match S3StorageOptions::from_config(config) {
        Some(options) => create_s3_blob_store(options),
        None => Ok(Arc::new(LocalBlobStore::new(config.uploads_directory()))),
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn configured_locator(config: &Config) -> Arc<dyn SpaceLocator> {
    if config.in_memory_db {
        Arc::new(MemorySpaces)
    } else {
        Arc::new(LocalSpaces::new(config.local_spaces_directory()))
    }
}

pub enum SpaceInspection {
    Empty,
    Space(Space),
    Foreign,
}

pub struct Platform {
    pub config: Arc<Config>,
    pub blobs: Arc<dyn BlobStore>,
    #[cfg(not(target_arch = "wasm32"))]
    pub job_cache: Arc<dyn JobCacheStore>,
    #[cfg(not(target_arch = "wasm32"))]
    pub git: Arc<GitRepos>,
    pub sink: Arc<dyn ChangeSink>,
    pub locator: Arc<dyn SpaceLocator>,
    state: PlatformState,
    shared: Arc<SharedState>,
}

impl Platform {
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn open(deps: SpaceDeps, config: Config) -> Result<Self> {
        let locator = configured_locator(&config);
        let blobs = configured_blob_store(&config)?;
        Ok(Self::open_with(deps, config, locator, Arc::new(NoopSink), blobs))
    }

    pub fn open_with(
        #[cfg_attr(target_arch = "wasm32", allow(unused_mut))] mut deps: SpaceDeps,
        config: Config,
        locator: Arc<dyn SpaceLocator>,
        sink: Arc<dyn ChangeSink>,
        blobs: Arc<dyn BlobStore>,
    ) -> Self {
        let config = Arc::new(config);
        #[cfg(not(target_arch = "wasm32"))]
        let job_cache: Arc<dyn JobCacheStore> = Arc::new(DiskJobCacheStore::new(&config));
        #[cfg(not(target_arch = "wasm32"))]
        let git =
            Arc::new(GitRepos::new(blobs.clone(), sink.clone(), config.git_cache_directory()));
        #[cfg(not(target_arch = "wasm32"))]
        {
            deps.git = Some(git.clone());
        }
        Self {
            config,
            blobs,
            #[cfg(not(target_arch = "wasm32"))]
            job_cache,
            #[cfg(not(target_arch = "wasm32"))]
            git,
            sink,
            locator,
            state: PlatformState::default(),
            shared: Arc::new(SharedState::new(deps)),
        }
    }

    pub async fn space(&self, space_id: &str) -> Result<SpaceHandle> {
        self.open_space_store(space_id).await.map(SpaceHandle::from)
    }

    pub(crate) async fn open_space_store(&self, space_id: &str) -> Result<SpaceStore> {
        if let Some(store) = self.state.cached(space_id) {
            return Ok(store);
        }
        let lock = self.state.open_lock(space_id);
        let _guard = lock.lock().await;
        if let Some(store) = self.state.cached(space_id) {
            return Ok(store);
        }
        let location = self
            .locator
            .locate(space_id)
            .await?
            .ok_or_else(|| Error::NotFound(format!("Space database not found: {space_id}")))?;
        self.open_at(space_id, &location).await
    }

    /// Drop every object in a space database, releasing its storage.
    pub async fn wipe_space_at(&self, location: &SpaceLocation) -> Result<()> {
        let source = location.open().await?;
        let db = Db::pool(source);
        db.execute("PRAGMA foreign_keys = OFF", params![]).await?;
        let objects: Vec<(String, String)> = db
            .query_all(
                "SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND type IN ('table', 'view')",
                params![],
                |r| Ok((r.string(0)?, r.string(1)?)),
            )
            .await?;
        for (kind, name) in objects {
            let quoted = format!("\"{}\"", name.replace('"', "\"\""));
            let sql = if kind == "view" {
                format!("DROP VIEW IF EXISTS {quoted}")
            } else {
                format!("DROP TABLE IF EXISTS {quoted}")
            };
            db.execute(&sql, params![]).await?;
        }
        let _ = db.execute("VACUUM", params![]).await;
        Ok(())
    }

    /// Read a space's metadata without creating or migrating the database.
    pub async fn inspect_space_at(&self, location: &SpaceLocation) -> Result<SpaceInspection> {
        let source = location.open().await?;
        let db = Db::pool(source);
        let tables: Vec<String> = db
            .query_all(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                params![],
                |r| r.string(0),
            )
            .await?;
        if tables.is_empty() {
            return Ok(SpaceInspection::Empty);
        }
        if !tables.iter().any(|table| table == "space_metadata") {
            return Ok(SpaceInspection::Foreign);
        }
        let row = db
            .query_opt(
                "SELECT id, name, slug, created_by, created_at, updated_at FROM space_metadata LIMIT 1",
                params![],
                |r| {
                    Ok((
                        r.string(0)?,
                        r.string(1)?,
                        r.string(2)?,
                        r.string(3)?,
                        r.i64(4)?,
                        r.i64(5)?,
                    ))
                },
            )
            .await?;
        Ok(match row {
            Some((id, name, slug, created_by, created_at, updated_at)) => {
                SpaceInspection::Space(Space {
                    id,
                    name,
                    slug,
                    created_by,
                    preferences: Default::default(),
                    created_at,
                    updated_at,
                    user_role: None,
                    member_count: None,
                    admin_access: None,
                    user_preferences: None,
                })
            }
            None => SpaceInspection::Foreign,
        })
    }

    pub async fn open_space_at(&self, space_id: &str, location: &SpaceLocation) -> Result<SpaceHandle> {
        if let Some(store) = self.state.cached(space_id) {
            return Ok(store.into());
        }
        let lock = self.state.open_lock(space_id);
        let _guard = lock.lock().await;
        if let Some(store) = self.state.cached(space_id) {
            return Ok(store.into());
        }
        self.open_at(space_id, location).await.map(SpaceHandle::from)
    }

    pub(crate) async fn create_space_store(&self, space_id: &str, location: &SpaceLocation) -> Result<SpaceStore> {
        let lock = self.state.open_lock(space_id);
        let _guard = lock.lock().await;
        if self.state.cached(space_id).is_some() {
            return Err(Error::Conflict(format!("Space {space_id} is already open")));
        }
        self.open_at(space_id, location).await
    }

    async fn open_at(&self, space_id: &str, location: &SpaceLocation) -> Result<SpaceStore> {
        let source = location.open().await?;
        let state = self.space_state(space_id);
        let store = SpaceStore::open(space_id, source, self.blobs.clone(), self.sink.clone(), state).await?;

        let key = location.identity().map(|identity| migrated_key(space_id, &identity));
        let migrated = key.as_ref().is_some_and(|key| self.state.lock().migrated.contains(key));
        if !migrated {
            ensure_space_schema(&store.db).await?;
        }

        {
            let mut inner = self.state.lock();
            if let Some(key) = key {
                inner.migrated.insert(key);
            }
            inner.spaces.insert(
                space_id.to_owned(),
                CachedSpace { store: store.clone(), kind: location.kind(), last_used: Instant::now() },
            );
        }
        self.state.evict_idle(self.config.max_open_file_space_dbs());
        Ok(store)
    }

    fn space_state(&self, space_id: &str) -> Arc<SpaceState> {
        let mut inner = self.state.lock();
        if let Some(state) = inner.states.get(space_id).and_then(Weak::upgrade) {
            return state;
        }
        inner.states.retain(|_, state| state.strong_count() > 0);
        let state = Arc::new(SpaceState::new(self.shared.clone()));
        inner.states.insert(space_id.to_owned(), Arc::downgrade(&state));
        state
    }

    /// Embeds a query once for a search over several spaces; `None` without an embedder.
    pub async fn embed_query(&self, query: &str) -> Result<Option<Vec<f64>>> {
        match self.deps().embedder.as_deref() {
            Some(embedder) => Ok(Some(embed_search_query(embedder, query).await?)),
            None => Ok(None),
        }
    }

    pub fn deps(&self) -> &SpaceDeps {
        self.shared.deps()
    }

    pub fn set_clock(&self, clock: Arc<dyn crate::time::Clock>) {
        self.shared.set_clock(clock);
    }

    pub fn now_ms(&self) -> i64 {
        self.shared.clock().now_ms()
    }

    pub fn close_space(&self, space_id: &str) -> bool {
        let (cached, state) = {
            let mut inner = self.state.lock();
            let prefix = format!("{space_id}\u{0}");
            inner.migrated.retain(|key| !key.starts_with(&prefix));
            let state = inner.states.get(space_id).and_then(Weak::upgrade);
            (inner.spaces.remove(space_id).is_some(), state)
        };
        if let Some(state) = state {
            state.clear();
        }
        cached
    }

    pub fn open_space_count(&self) -> usize {
        self.state.lock().spaces.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrated_key_separates_space_and_location() {
        assert_ne!(migrated_key("a", "bc"), migrated_key("ab", "c"));
    }
}
