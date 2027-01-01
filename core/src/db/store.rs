use std::future::Future;
use std::sync::{Arc, Mutex};

use super::changes::{DocumentAction, SpaceChange};
use super::conn::{Db, Source};
use super::state::SpaceState;
use crate::acl::actor::Actor;
use crate::blob::BlobStore;
use crate::platform::deps::SpaceDeps;
use crate::quota::{QuotaKey, QuotaLimits};
use crate::Result;

pub trait ChangeSink: Send + Sync {
    fn publish(&self, space_id: &str, changes: &[SpaceChange]);
}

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
    pub db: Db,
    pub blobs: Arc<dyn BlobStore>,
    source: Arc<Source>,
    sink: Arc<dyn ChangeSink>,
    state: Arc<SpaceState>,
    actor: Arc<Actor>,
    limits: Option<Arc<QuotaLimits>>,
    pending: Option<Arc<Mutex<Pending>>>,
}

impl SpaceStore {
    pub async fn open(
        space_id: impl Into<String>,
        source: Arc<Source>,
        blobs: Arc<dyn BlobStore>,
        sink: Arc<dyn ChangeSink>,
        state: Arc<SpaceState>,
    ) -> Result<Self> {
        let space_id: String = space_id.into();
        if source.is_local() {
            let weak_state = Arc::downgrade(&state);
            let (sink, id) = (sink.clone(), space_id.clone());
            source.on_foreign(Box::new(move || {
                if let Some(state) = weak_state.upgrade() {
                    state.invalidate_caches();
                }
                sink.publish(&id, &[SpaceChange::Reloaded]);
            }));
        }
        let db = Db::pool(source.clone());
        Ok(Self {
            space_id,
            db,
            blobs,
            source,
            sink,
            state,
            actor: Arc::default(),
            limits: None,
            pending: None,
        })
    }

    pub fn state(&self) -> &Arc<SpaceState> {
        &self.state
    }

    pub fn actor(&self) -> &Actor {
        &self.actor
    }

    pub fn with_actor(&self, actor: Actor) -> SpaceStore {
        SpaceStore { actor: Arc::new(actor), ..self.clone() }
    }

    pub fn with_limits(&self, limits: Arc<QuotaLimits>) -> SpaceStore {
        SpaceStore { limits: Some(limits), ..self.clone() }
    }

    pub fn quota_limit(&self, key: QuotaKey) -> Option<i64> {
        self.limits.as_ref().and_then(|limits| limits.limit(key))
    }

    pub fn deps(&self) -> &SpaceDeps {
        self.state.shared().deps()
    }

    pub fn now_ms(&self) -> i64 {
        self.state.shared().clock().now_ms()
    }

    pub fn now_secs(&self) -> i64 {
        self.now_ms().div_euclid(1000)
    }

    pub async fn check_foreign_writes(&self) -> Result<bool> {
        self.source.check_foreign().await
    }

    pub fn wake_after_commit(&self) {
        self.emit([SpaceChange::Wake]);
    }

    pub fn schedule_search_refresh(&self, document_id: &str) {
        self.emit([SpaceChange::SearchRefresh { document_id: document_id.to_owned() }]);
    }

    pub fn document_changed(&self, document_id: &str, action: DocumentAction, content: bool) {
        self.emit([SpaceChange::Document { document_id: document_id.to_owned(), action, content }]);
    }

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

    pub fn after_commit(&self, task: impl FnOnce(&SpaceStore) + Send + 'static) {
        match &self.pending {
            Some(pending) => pending.lock().expect("pending poisoned").tasks.push(Box::new(task)),
            None => task(self),
        }
    }

    pub async fn tx<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: FnOnce(SpaceStore) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        if self.pending.is_some() {
            return f(self.clone()).await;
        }

        let writer = self.source.writer().await?;
        let conn = writer.db();
        #[cfg(not(target_arch = "wasm32"))]
        conn.execute("BEGIN IMMEDIATE", crate::params![]).await?;
        #[cfg(target_arch = "wasm32")]
        conn.begin().await?;

        let pending = Arc::new(Mutex::new(Pending::default()));
        let scoped = SpaceStore {
            db: conn.clone(),
            pending: Some(pending.clone()),
            ..self.clone()
        };

        let result = match f(scoped).await {
            #[cfg(not(target_arch = "wasm32"))]
            Ok(value) => conn.execute("COMMIT", crate::params![]).await.map(|_| value),
            #[cfg(target_arch = "wasm32")]
            Ok(value) => conn.finish(true).await.map(|_| value),
            Err(error) => Err(error),
        };
        if result.is_err() {
            #[cfg(not(target_arch = "wasm32"))]
            let _ = conn.execute("ROLLBACK", crate::params![]).await;
            #[cfg(target_arch = "wasm32")]
            conn.finish(false).await?;
        }
        drop(writer);

        match result {
            Ok(value) => {
                let Pending { changes, tasks } =
                    std::mem::take(&mut *pending.lock().expect("pending poisoned"));
                self.emit(changes);
                for task in tasks {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| task(self)));
                }
                Ok(value)
            }
            Err(error) => Err(error),
        }
    }
}
