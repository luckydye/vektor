//! Noticing commits from outside this process (a CLI or migration run, a
//! restored backup, a manual edit), so a space's caches are never served stale
//! after one.
//!
//! `PRAGMA data_version` on a connection changes whenever *another* connection
//! commits to the file. The crate itself commits on several connections (each
//! transaction takes its own), so the watch accounts for its own commits: every
//! write of a watched [`Db`](super::Db) and every transaction commit runs as an
//! *own write*, and the version it leaves behind becomes the known one. A
//! version that moved while no own write was in flight is a foreign commit.
//!
//! The trade-off: a foreign commit that lands while an own write is in flight
//! is taken for part of it and goes unnoticed until the next one. Foreign writes
//! are rare; the check never mistakes an own commit for a foreign one.
//!
//! Local files only. A remote database has no stable connection to ask, so its
//! stores are not watched.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use super::conn::{Db, Source};
use crate::Result;

type OnForeign = Box<dyn Fn() + Send + Sync>;

/// One space's watch (live state of its [`SpaceState`](super::SpaceState)).
#[derive(Default)]
pub(crate) struct CommitWatch {
    source: OnceLock<Arc<Source>>,
    on_foreign: OnceLock<OnForeign>,
    inner: tokio::sync::Mutex<Inner>,
    /// Own writes running now.
    in_flight: AtomicUsize,
}

#[derive(Default)]
struct Inner {
    /// A connection that never writes, opened on first use, and the version
    /// last accounted for on it.
    watched: Option<(Db, i64)>,
}

/// Counts an own write as in flight until dropped, also when its future is
/// cancelled (its commit, if any, then reads as foreign once: a spurious
/// reload, never a missed one).
struct InFlight<'a>(&'a AtomicUsize);

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn data_version(db: &Db) -> Result<i64> {
    db.data_version().await
}

impl CommitWatch {
    /// Where to open the watch connection, and what to do on a foreign commit.
    /// The first store of the space sets both; later calls change nothing.
    pub(crate) fn init(&self, source: Arc<Source>, on_foreign: OnForeign) {
        let _ = self.source.set(source);
        let _ = self.on_foreign.set(on_foreign);
    }

    /// Under the lock: whether a foreign commit landed since the last
    /// accounting. Moves the known version along and fires `on_foreign`.
    async fn detect(&self, inner: &mut Inner) -> Result<bool> {
        if self.in_flight.load(Ordering::SeqCst) > 0 {
            return Ok(false);
        }
        let Some((db, known)) = &mut inner.watched else {
            self.open(inner).await?;
            return Ok(false);
        };
        let version = data_version(db).await?;
        if version == *known {
            return Ok(false);
        }
        *known = version;
        if let Some(on_foreign) = self.on_foreign.get() {
            on_foreign();
        }
        Ok(true)
    }

    async fn open(&self, inner: &mut Inner) -> Result<()> {
        if let Some(source) = self.source.get() {
            let db = source.connect().await?;
            let version = data_version(&db).await?;
            inner.watched = Some((db, version));
        }
        Ok(())
    }

    /// Whether something outside this process committed since the last check
    /// or own write. A foreign commit fires `on_foreign` once.
    pub(crate) async fn check(&self) -> Result<bool> {
        let mut inner = self.inner.lock().await;
        self.detect(&mut inner).await
    }

    /// Run `write`, which may commit, as this process's own. The lock is not
    /// held while it runs, so a write waiting on SQLite's lock never blocks
    /// a transaction's commit.
    pub(crate) async fn own_write<T>(&self, write: impl Future<Output = Result<T>>) -> Result<T> {
        let in_flight = {
            let mut inner = self.inner.lock().await;
            // A foreign commit before this write must not be absorbed by it.
            self.detect(&mut inner).await?;
            self.in_flight.fetch_add(1, Ordering::SeqCst);
            InFlight(&self.in_flight)
        };
        let outcome = write.await;
        let mut inner = self.inner.lock().await;
        let accounted = match &mut inner.watched {
            Some((db, known)) => data_version(db).await.map(|version| *known = version),
            None => self.open(&mut inner).await,
        };
        // Still under the lock, so no check sees the commit unaccounted.
        drop(in_flight);
        drop(inner);
        let value = outcome?;
        accounted?;
        Ok(value)
    }
}

/// Whether `sql` may write: the statements whose commit must be accounted for.
pub(crate) fn is_write(sql: &str) -> bool {
    let sql = sql.trim_start();
    let first = sql.split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
    match first.to_ascii_uppercase().as_str() {
        "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "CREATE" | "DROP" | "ALTER" => true,
        // A common table expression in front of a write.
        "WITH" => sql
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| matches!(word.to_ascii_uppercase().as_str(), "INSERT" | "UPDATE" | "DELETE" | "REPLACE")),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    use crate::blob::LocalBlobStore;
    use crate::db::migrate::ensure_space_schema;
    use crate::db::{ChangeSink, SpaceChange, SpaceStore};
    use crate::params;

    #[derive(Default)]
    struct Recording(Mutex<Vec<SpaceChange>>);

    impl ChangeSink for Recording {
        fn publish(&self, _space_id: &str, changes: &[SpaceChange]) {
            self.0.lock().unwrap().extend_from_slice(changes);
        }
    }

    impl Recording {
        fn reloads(&self) -> usize {
            self.0.lock().unwrap().iter().filter(|c| **c == SpaceChange::Reloaded).count()
        }
    }

    #[tokio::test]
    async fn own_commits_are_not_foreign_and_a_second_writer_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("space.db");
        let sink = Arc::new(Recording::default());
        let s = SpaceStore::open(
            "space_test",
            Source::open_local(&path).await.unwrap(),
            Arc::new(LocalBlobStore::new(dir.path().join("blobs"))),
            sink.clone(),
            Default::default(),
        )
        .await
        .unwrap();
        ensure_space_schema(&s.db).await.unwrap();
        assert!(!s.check_foreign_writes().await.unwrap());

        // Own writes: autocommit on the store's connection, and a transaction
        // on a connection of its own.
        let insert = "INSERT INTO preference (id, key, value, created_at, updated_at) VALUES (?, ?, 'v', 0, 0)";
        s.db.execute(insert, params!["p1", "k1"]).await.unwrap();
        s.tx(|tx| async move { tx.db.execute(insert, params!["p2", "k2"]).await.map(|_| ()) }).await.unwrap();
        assert!(!s.check_foreign_writes().await.unwrap());
        assert_eq!(sink.reloads(), 0);

        // Another writer on the same file.
        let generation = s.state().generation();
        let foreign = Source::open_local(&path).await.unwrap().connect().await.unwrap();
        foreign.execute(insert, params!["p3", "k3"]).await.unwrap();
        assert!(s.check_foreign_writes().await.unwrap());
        assert_eq!(sink.reloads(), 1);
        assert_eq!(s.state().generation(), generation + 1);
        assert!(!s.check_foreign_writes().await.unwrap());

        // A foreign commit right before an own write is noticed, not absorbed.
        foreign.execute(insert, params!["p4", "k4"]).await.unwrap();
        s.db.execute(insert, params!["p5", "k5"]).await.unwrap();
        assert_eq!(sink.reloads(), 2);
        assert!(!s.check_foreign_writes().await.unwrap());
    }

    #[test]
    fn writes_are_told_from_reads() {
        assert!(is_write("  insert into x values (1)"));
        assert!(is_write("UPDATE document SET a = 1 RETURNING id"));
        assert!(is_write("WITH t AS (SELECT 1) DELETE FROM x WHERE id IN t"));
        assert!(!is_write("WITH RECURSIVE t(id) AS (SELECT 1) SELECT * FROM t"));
        assert!(!is_write("SELECT updated_at FROM document"));
        assert!(!is_write("PRAGMA data_version"));
    }
}
