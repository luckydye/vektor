pub(crate) fn is_write(sql: &str) -> bool {
    let sql = sql.trim_start();
    let first = sql.split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
    match first.to_ascii_uppercase().as_str() {
        "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "CREATE" | "DROP" | "ALTER" | "BEGIN" | "COMMIT"
        | "ROLLBACK" | "SAVEPOINT" | "RELEASE" | "ANALYZE" | "VACUUM" | "REINDEX" => true,
        "WITH" => sql
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| matches!(word.to_ascii_uppercase().as_str(), "INSERT" | "UPDATE" | "DELETE" | "REPLACE")),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    use crate::blob::LocalBlobStore;
    use crate::db::migrate::ensure_space_schema;
    use crate::db::{ChangeSink, Source, SpaceChange, SpaceStore};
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

        let insert = "INSERT INTO preference (id, key, value, created_at, updated_at) VALUES (?, ?, 'v', 0, 0)";
        s.db.execute(insert, params!["p1", "k1"]).await.unwrap();
        s.tx(|tx| async move { tx.db.execute(insert, params!["p2", "k2"]).await.map(|_| ()) }).await.unwrap();
        assert!(!s.check_foreign_writes().await.unwrap());
        assert_eq!(sink.reloads(), 0);

        let generation = s.state().generation();
        let foreign = Source::open_local(&path).await.unwrap().connect().await.unwrap();
        foreign.execute(insert, params!["p3", "k3"]).await.unwrap();
        assert!(s.check_foreign_writes().await.unwrap());
        assert_eq!(sink.reloads(), 1);
        assert_eq!(s.state().generation(), generation + 1);
        assert!(!s.check_foreign_writes().await.unwrap());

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
        assert!(is_write("BEGIN IMMEDIATE"));
        assert!(!is_write("WITH RECURSIVE t(id) AS (SELECT 1) SELECT * FROM t"));
        assert!(!is_write("SELECT updated_at FROM document"));
        assert!(!is_write("PRAGMA data_version"));
    }
}
