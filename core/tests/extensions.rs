use std::sync::Arc;

use vektor_core::blob::LocalBlobStore;
use vektor_core::db::migrate::ensure_space_schema;
use vektor_core::db::{NoopSink, Source, SpaceStore};
use vektor_core::params;
use vektor_core::space::SpaceHandle;

const PACKAGE: &[u8] = include_bytes!("../../extensions/extensions/home/home.zip");

async fn space(path: &std::path::Path) -> SpaceStore {
    let store = SpaceStore::open(
        "space_test",
        Source::open_local(path).await.unwrap(),
        Arc::new(LocalBlobStore::new(path.parent().unwrap().join("blobs"))),
        Arc::new(NoopSink),
        Default::default(),
    )
    .await
    .unwrap();
    ensure_space_schema(&store.db).await.unwrap();
    store
}

async fn store_legacy_row(store: &SpaceStore, id: &str, enabled: &str) {
    store.db.execute("DROP TABLE extension", params![]).await.unwrap();
    store
        .db
        .execute(
            r#"CREATE TABLE extension (
              "id" TEXT PRIMARY KEY NOT NULL,
              "snapshot" BLOB NOT NULL,
              "enabled" TEXT NOT NULL DEFAULT 1,
              "source" TEXT NOT NULL DEFAULT 'upload',
              "source_ref" TEXT,
              "source_publisher" TEXT,
              "created_at" TEXT NOT NULL,
              "updated_at" TEXT NOT NULL,
              "created_by" TEXT NOT NULL
            )"#,
            params![],
        )
        .await
        .unwrap();
    store
        .db
        .execute(
            "INSERT INTO extension (id, snapshot, enabled, source, created_at, updated_at, created_by) VALUES (?, ?, ?, 'upload', '1792053612.0', '1795120875.0', 'user_1')",
            params![id, PACKAGE, enabled],
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn get_extension_accepts_text_stored_enabled_flags() {
    let dir = tempfile::tempdir().unwrap();
    let store = space(&dir.path().join("space.db")).await;
    store_legacy_row(&store, "home", "1.0").await;

    let found = SpaceHandle::from(store.clone()).extensions().get("home", false).await.unwrap();
    assert_eq!(found.map(|extension| extension.id), Some("home".to_owned()));
}

#[tokio::test]
async fn get_extension_still_hides_text_stored_disabled_flags() {
    let dir = tempfile::tempdir().unwrap();
    let store = space(&dir.path().join("space.db")).await;
    store_legacy_row(&store, "home", "0.0").await;

    assert!(SpaceHandle::from(store).extensions().get("home", false).await.unwrap().is_none());
}
