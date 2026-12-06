//! `SpaceStore`: a handle to one space's database, threaded through repository
//! calls. Port of `server/src/db/client/store.ts`.
//!
//! Repositories take `&SpaceStore` (never a bare space id), so the connection is
//! resolved once, writes group into a transaction, and the target space travels
//! with the handle. Authorization is not here and never will be.

use std::future::Future;
use std::sync::{Arc, Mutex};

use super::changes::SpaceChange;
use super::conn::{Db, Source};
use super::state::SpaceState;
use super::watch::CommitWatch;
use crate::blob::BlobStore;
use crate::Result;

/// Who hears about committed changes. The consumer maps `SpaceChange` to its own
/// transport (websocket topics in the TS server); the crate only reports.
pub trait ChangeSink: Send + Sync {
    fn publish(&self, space_id: &str, changes: &[SpaceChange]);
}

/// Drops every change; the default for a standalone harness.
pub struct NoopSink;
impl ChangeSink for NoopSink {
    fn publish(&self, _space_id: &str, _changes: &[SpaceChange]) {}
}

type AfterCommit = Box<dyn FnOnce(&SpaceStore) + Send>;

#[derive(Default)]
struct Pending {
    changes: Vec<SpaceChange>,
    tasks: Vec<AfterCommit>,
}

#[derive(Clone)]
pub struct SpaceStore {
    pub space_id: String,
    /// The connection repositories query; a transaction's own connection inside `tx`.
    pub db: Db,
    /// Uploads and everything else a space stores by key.
    pub blobs: Arc<dyn BlobStore>,
    source: Arc<Source>,
    sink: Arc<dyn ChangeSink>,
    /// What the space keeps in memory; shared by every store of the space.
    state: Arc<SpaceState>,
    pending: Option<Arc<Mutex<Pending>>>,
}

impl SpaceStore {
    /// Opens a store on `source`. Every store of one space must share one
    /// `state`, or their caches drift apart; the platform takes care of that.
    pub async fn open(
        space_id: impl Into<String>,
        source: Arc<Source>,
        blobs: Arc<dyn BlobStore>,
        sink: Arc<dyn ChangeSink>,
        state: Arc<SpaceState>,
    ) -> Result<Self> {
        let space_id: String = space_id.into();
        let mut db = source.connect().await?;
        if source.is_local() {
            let watch = state.live::<CommitWatch>();
            let weak_state = Arc::downgrade(&state);
            let (sink, id) = (sink.clone(), space_id.clone());
            watch.init(
                source.clone(),
                Box::new(move || {
                    if let Some(state) = weak_state.upgrade() {
                        state.invalidate_caches();
                    }
                    sink.publish(&id, &[SpaceChange::Reloaded]);
                }),
            );
            db = db.watched(watch);
        }
        Ok(Self { space_id, db, blobs, source, sink, state, pending: None })
    }

    /// What the space keeps in memory.
    pub fn state(&self) -> &Arc<SpaceState> {
        &self.state
    }

    /// Unix milliseconds now, from the platform's clock.
    pub fn now_ms(&self) -> i64 {
        self.state.shared().clock().now_ms()
    }

    /// Unix seconds now, from the platform's clock.
    pub fn now_secs(&self) -> i64 {
        self.now_ms().div_euclid(1000)
    }

    /// Drop the space's caches after something else wrote to its database,
    /// and send [`SpaceChange::Reloaded`] so realtime clients refetch and the
    /// consumer re-indexes. Detected foreign commits do the same on their own.
    pub fn invalidate(&self) {
        self.state.invalidate_caches();
        self.sink.publish(&self.space_id, &[SpaceChange::Reloaded]);
    }

    /// The space's commit watch; `None` for a remote database.
    fn watch(&self) -> Option<Arc<CommitWatch>> {
        self.source.is_local().then(|| self.state.live::<CommitWatch>())
    }

    /// Whether something outside this process committed to the space's
    /// database since the last look. When it did, the space's caches are
    /// dropped and [`SpaceChange::Reloaded`] goes to the sink, once.
    ///
    /// Transactions and the cached reads check on their own; a consumer calls
    /// this (or `Platform::check_foreign_writes`) on an idle timer. Always
    /// `false` for a remote database.
    pub async fn check_foreign_writes(&self) -> Result<bool> {
        match self.watch() {
            Some(watch) => watch.check().await,
            None => Ok(false),
        }
    }

    pub fn in_transaction(&self) -> bool {
        self.pending.is_some()
    }

    /// `wakeSpaceAfterCommit`: once this write commits, tell the consumer the
    /// space has due work ([`SpaceChange::Wake`]).
    pub fn wake_after_commit(&self) {
        self.emit([SpaceChange::Wake]);
    }

    /// `scheduleDocumentSearchRefresh`: once this write commits, tell the
    /// consumer the document's search entry is stale ([`SpaceChange::SearchRefresh`]).
    pub fn schedule_search_refresh(&self, document_id: &str) {
        self.emit([SpaceChange::SearchRefresh { document_id: document_id.to_owned() }]);
    }

    /// Record what this write changed. Outside a transaction it is published at
    /// once; inside one it is held until the outermost commit and dropped on rollback.
    pub fn emit(&self, changes: impl IntoIterator<Item = SpaceChange>) {
        let changes: Vec<SpaceChange> = changes.into_iter().collect();
        if changes.is_empty() {
            return;
        }
        match &self.pending {
            Some(pending) => pending.lock().expect("pending poisoned").changes.extend(changes),
            None => self.sink.publish(&self.space_id, &changes),
        }
    }

    /// Run `task` once this write is committed: at once outside a transaction,
    /// after the outermost commit inside one. The task gets a store outside any
    /// transaction.
    pub fn after_commit(&self, task: impl FnOnce(&SpaceStore) + Send + 'static) {
        match &self.pending {
            Some(pending) => pending.lock().expect("pending poisoned").tasks.push(Box::new(task)),
            None => task(self),
        }
    }

    /// Run `f` in one transaction on its own connection. Nesting reuses the open
    /// transaction, so the outermost call is the commit boundary. Changes emitted
    /// inside are published only if `f` returns `Ok` and the commit succeeds.
    ///
    /// `f` receives a transaction-scoped clone of the store.
    pub async fn tx<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: FnOnce(SpaceStore) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        if self.pending.is_some() {
            return f(self.clone()).await;
        }

        // A write batch starts from what is in the database, not a stale cache.
        let watch = self.watch();
        if let Some(watch) = &watch {
            watch.check().await?;
        }

        let conn = self.source.connect().await?;
        conn.execute("BEGIN IMMEDIATE", crate::params![]).await?;

        let pending = Arc::new(Mutex::new(Pending::default()));
        let scoped = SpaceStore {
            db: conn.clone(),
            pending: Some(pending.clone()),
            ..self.clone()
        };

        let result = match f(scoped).await {
            Ok(value) => {
                let commit = conn.execute("COMMIT", crate::params![]);
                match &watch {
                    Some(watch) => watch.own_write(commit).await,
                    None => commit.await,
                }
                .map(|_| value)
            }
            Err(error) => Err(error),
        };

        match result {
            Ok(value) => {
                let Pending { changes, tasks } =
                    std::mem::take(&mut *pending.lock().expect("pending poisoned"));
                self.sink.publish(&self.space_id, &changes);
                // The write has committed; a task cannot undo it, and a panic in
                // one must not stop the rest.
                for task in tasks {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| task(self)));
                }
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute("ROLLBACK", crate::params![]).await;
                Err(error)
            }
        }
    }
}
