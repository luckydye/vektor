//! The process-wide entry point of the crate: [`Platform`] owns the blob stores,
//! the job cache and the cache of open per-space stores. Where a space's
//! database is comes from the consumer's [`SpaceLocator`].
//!
//! ```ignore
//! let config = Config::from_env();
//! let platform = Platform::open(SpaceDeps::from_config(&config)?, config).await?;
//! let space = platform.space("space_...").await?;
//! let doc = space.documents().get("doc_...").await?;
//! ```
//!
//! A handle returned by [`Platform::open_space_store`] stays valid after the
//! cache evicts or closes it (it holds its own reference to the connection
//! source), so eviction never pulls a connection from under a caller and "idle"
//! is only a heuristic for when to drop the cache's reference. Concurrent first
//! opens of one space are de-duplicated with a per-space async lock.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use crate::blob::{BlobStore, LocalBlobStore};
use crate::db::migrate::ensure_space_schema;
use crate::db::{ChangeSink, NoopSink, SharedState, SpaceState, SpaceStore};
use crate::platform::config::Config;
use crate::platform::deps::SpaceDeps;
use crate::platform::job_cache_store::{DiskJobCacheStore, JobCacheStore};
use crate::platform::locator::{ConnectionKind, LocalSpaces, MemorySpaces, SpaceLocation, SpaceLocator};
use crate::platform::s3_blob_store::{create_s3_blob_store, S3StorageOptions};
use crate::space::SpaceHandle;
use crate::{Error, Result};

/// A connection is dropped from the cache only after this long untouched.
const IDLE_BEFORE_CLOSE: Duration = Duration::from_secs(60);

/// A hosted connection holds no descriptor between requests, so its ceiling
/// bounds memory alone and sits far above the local-file descriptor budget.
const MAX_OPEN_REMOTE_SPACE_DBS: usize = 4096;

struct CachedSpace {
    store: SpaceStore,
    kind: ConnectionKind,
    last_used: Instant,
}

#[derive(Default)]
struct StateInner {
    spaces: HashMap<String, CachedSpace>,
    /// Databases this process has migrated, keyed by space *and* location (a
    /// recycled hosted database keeps its URL; a new location is a new database).
    migrated: HashSet<String>,
    /// The in-memory state of every space some store still holds, cached or
    /// not, so a re-open after eviction finds the same caches and live state.
    states: HashMap<String, Weak<SpaceState>>,
}

/// The connections a process keeps open.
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

    /// Drop the longest-idle connections of every kind that is over its ceiling.
    /// Nothing is forced: a kind whose connections are all recently used stays
    /// over the ceiling. Memory connections are never evicted: they *are* the data.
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
            // Least recently used first.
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

/// S3-compatible object storage when a bucket is set, `<data>/uploads` otherwise.
pub fn configured_blob_store(config: &Config) -> Result<Arc<dyn BlobStore>> {
    match S3StorageOptions::from_config(config) {
        Some(options) => create_s3_blob_store(options),
        None => Ok(Arc::new(LocalBlobStore::new(config.uploads_directory()))),
    }
}

/// The locator a config implies on its own: memory spaces, or `<data>/spaces/*.db`.
pub fn configured_locator(config: &Config) -> Arc<dyn SpaceLocator> {
    if config.in_memory_db {
        Arc::new(MemorySpaces)
    } else {
        Arc::new(LocalSpaces::new(config.local_spaces_directory()))
    }
}

pub struct Platform {
    pub config: Arc<Config>,
    /// Uploads and everything else a space stores by key.
    pub blobs: Arc<dyn BlobStore>,
    /// Image transform cache; always local, whatever `blobs` is.
    pub transform_cache: Arc<dyn BlobStore>,
    pub job_cache: Arc<dyn JobCacheStore>,
    pub sink: Arc<dyn ChangeSink>,
    pub locator: Arc<dyn SpaceLocator>,
    state: PlatformState,
    /// What the platform's spaces share in memory.
    shared: Arc<SharedState>,
}

impl Platform {
    /// Open the platform for `config` with the default locator and blob stores,
    /// and a sink that drops every change. `deps` are bound for every space.
    pub async fn open(deps: SpaceDeps, config: Config) -> Result<Self> {
        let locator = configured_locator(&config);
        let blobs = configured_blob_store(&config)?;
        let transform_cache: Arc<dyn BlobStore> =
            Arc::new(LocalBlobStore::new(config.transform_cache_directory()));
        Ok(Self::open_with(deps, config, locator, Arc::new(NoopSink), blobs, transform_cache))
    }

    /// Full control over where spaces live, where changes go and the stores.
    pub fn open_with(
        deps: SpaceDeps,
        config: Config,
        locator: Arc<dyn SpaceLocator>,
        sink: Arc<dyn ChangeSink>,
        blobs: Arc<dyn BlobStore>,
        transform_cache: Arc<dyn BlobStore>,
    ) -> Self {
        let config = Arc::new(config);
        let job_cache: Arc<dyn JobCacheStore> = Arc::new(DiskJobCacheStore::new(&config));
        Self {
            config,
            blobs,
            transform_cache,
            job_cache,
            sink,
            locator,
            state: PlatformState::default(),
            shared: Arc::new(SharedState::new(deps)),
        }
    }

    /// An existing space, its operations grouped by domain; see [`SpaceHandle`].
    /// `NotFound` when the locator knows no database for it.
    pub async fn space(&self, space_id: &str) -> Result<SpaceHandle> {
        self.open_space_store(space_id).await.map(SpaceHandle::from)
    }

    /// The store of an existing space: the cached one, or a newly opened and
    /// schema-checked one. `NotFound` when the locator knows no database for it.
    pub async fn open_space_store(&self, space_id: &str) -> Result<SpaceStore> {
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

    /// Open (and create, when it is a new file or memory) the database of a
    /// space at a location the consumer just allocated.
    pub async fn create_space_store(&self, space_id: &str, location: &SpaceLocation) -> Result<SpaceStore> {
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

        // The schema check is per database, so reopening one this process
        // already migrated skips it.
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

    /// The space's in-memory state: the one its live stores share, or a new one.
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

    /// The consumer's services every space of this platform uses.
    pub fn deps(&self) -> &SpaceDeps {
        self.shared.deps()
    }

    /// Replace the clock every store of this platform reads (tests). The
    /// default is the system clock.
    pub fn set_clock(&self, clock: Arc<dyn crate::time::Clock>) {
        self.shared.set_clock(clock);
    }

    /// Unix milliseconds now, from the platform's clock.
    pub fn now_ms(&self) -> i64 {
        self.shared.clock().now_ms()
    }

    /// Tell the platform that something other than this process changed a
    /// space's database (a CLI or migration run, a restored backup, a manual
    /// edit): its caches are dropped, its change counters move, and
    /// [`SpaceChange::Reloaded`](crate::db::SpaceChange::Reloaded) goes to the
    /// sink so realtime clients refetch and the consumer re-indexes. Live state
    /// (open canvases, active runs) stays. The change is sent even when nothing
    /// holds the space, since clients may still show it.
    pub fn invalidate(&self, space_id: &str) {
        let state = self.state.lock().states.get(space_id).and_then(Weak::upgrade);
        if let Some(state) = state {
            state.invalidate_caches();
        }
        self.sink.publish(space_id, &[crate::db::SpaceChange::Reloaded]);
    }

    /// Look for foreign commits in every space the cache holds (see
    /// [`SpaceStore::check_foreign_writes`]); returns the spaces that had one.
    /// For the consumer's idle timer: busy spaces notice on their own.
    pub async fn check_foreign_writes(&self) -> Result<Vec<String>> {
        let stores: Vec<SpaceStore> =
            self.state.lock().spaces.values().map(|entry| entry.store.clone()).collect();
        let mut reloaded = Vec::new();
        for store in stores {
            if store.check_foreign_writes().await? {
                reloaded.push(store.space_id.clone());
            }
        }
        Ok(reloaded)
    }

    /// Drop the cache's reference to a space's connection, forget that its
    /// database was migrated, and clear its in-memory state: open canvas
    /// working sets are dropped (callers flush first) and active runs are
    /// forgotten. Handles already given out keep working until dropped.
    /// Returns whether it was cached.
    pub fn close_space(&self, space_id: &str) -> bool {
        let (cached, state) = {
            let mut inner = self.state.lock();
            let prefix = format!("{space_id}\u{0}");
            inner.migrated.retain(|key| !key.starts_with(&prefix));
            // The entry stays: handles still out and a later open share the cleared state.
            let state = inner.states.get(space_id).and_then(Weak::upgrade);
            (inner.spaces.remove(space_id).is_some(), state)
        };
        // Outside the lock: dropping a working set drops the store it holds.
        if let Some(state) = state {
            state.clear();
        }
        cached
    }

    /// Run the idle eviction now; normally it runs after each open.
    pub fn evict_idle_spaces(&self) {
        self.state.evict_idle(self.config.max_open_file_space_dbs());
    }

    /// How many space connections the cache holds.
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
