use std::path::Path;
use std::sync::Arc;

use vektor_core::blob::LocalBlobStore;
use vektor_core::db::migrate::{applied_version, ensure_space_schema, LATEST_SPACE_MIGRATION};
use vektor_core::db::{NoopSink, Source, SpaceStore};
use vektor_core::params;

async fn open(path: &Path) -> SpaceStore {
    SpaceStore::open(
        "space_test",
        Source::open_local(path).await.unwrap(),
        Arc::new(LocalBlobStore::new(path.parent().unwrap().join("blobs"))),
        Arc::new(NoopSink),
        Default::default(),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn upgrades_a_v29_space_to_the_current_schema() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("space.db");

    {
        let store = open(&path).await;
        ensure_space_schema(&store.db).await.unwrap();
        store.db.execute("DELETE FROM schema_migration WHERE id >= 30", params![]).await.unwrap();
        store.db.execute("DROP INDEX property_key_canonical_value_idx", params![]).await.unwrap();
        store.db.execute("DROP INDEX document_id_archived_updated_idx", params![]).await.unwrap();
        store.db.execute("DROP TABLE extension_version", params![]).await.unwrap();
        store.db.execute("DROP TABLE extension_draft", params![]).await.unwrap();
        store.db.execute("ALTER TABLE chat_session DROP COLUMN runner", params![]).await.unwrap();
        store.db.execute("ALTER TABLE chat_session ADD COLUMN node TEXT", params![]).await.unwrap();
        store.db.execute("ALTER TABLE chat_session ADD COLUMN node_agent TEXT", params![]).await.unwrap();
        store
            .db
            .execute(
                "INSERT INTO chat_session (id, title, created_by, created_at, updated_at, node, node_agent) VALUES ('chat_1', 'Old', 'user_1', 1, 1, 'laptop', 'claude')",
                params![],
            )
            .await
            .unwrap();
        assert_eq!(applied_version(&store.db).await.unwrap(), Some(29));
    }

    let store = open(&path).await;
    ensure_space_schema(&store.db).await.unwrap();
    assert_eq!(applied_version(&store.db).await.unwrap(), Some(LATEST_SPACE_MIGRATION));

    let indexes = store
        .db
        .query_all(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('property_key_canonical_value_idx', 'document_id_archived_updated_idx') ORDER BY name",
            params![],
            |r| r.string(0),
        )
        .await
        .unwrap();
    assert_eq!(indexes, ["document_id_archived_updated_idx", "property_key_canonical_value_idx"]);

    let tables = store
        .db
        .query_all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('extension_draft', 'extension_version') ORDER BY name",
            params![],
            |r| r.string(0),
        )
        .await
        .unwrap();
    assert_eq!(tables, ["extension_draft", "extension_version"]);

    let columns = store
        .db
        .query_all(
            "SELECT name FROM pragma_table_info('chat_session') WHERE name IN ('node', 'node_agent', 'runner')",
            params![],
            |r| r.string(0),
        )
        .await
        .unwrap();
    assert_eq!(columns, ["runner"]);
    let chats = store
        .db
        .query_all("SELECT title FROM chat_session", params![], |r| r.string(0))
        .await
        .unwrap();
    assert_eq!(chats, ["Old"]);
}
