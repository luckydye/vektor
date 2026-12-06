//! End-to-end checks of the cross-module wiring over an in-memory platform:
//! the space lifecycle, the after-commit hooks (`Wake`, `SearchRefresh`),
//! run logs through the series catalog, and the space work pass.

use std::sync::{Arc, Mutex};

use vektor_core::blob::LocalBlobStore;
use vektor_core::db::{ChangeSink, SpaceChange};
use vektor_core::jobs::run_store::{
    workflow_run_series_name, CatalogRunLogSeries, RunLogFields, RunLogPoint, RunLogSeries,
};
use vektor_core::platform::config::Config;
use vektor_core::platform::space_work::{run_space_work, SeriesMaintenanceWork, SpaceWork};
use vektor_core::platform::locator::{MemorySpaces, SpaceLocation};
use vektor_core::platform::spaces::{
    create_space, get_space, purge_space, update_space, NewSpace,
};
use vektor_core::platform::state::Platform;
use vektor_core::documents::stored_content::store_document_content;
use vektor_core::documents::store::{create_document, CreateDocumentOptions};
use vektor_core::space::change_seq::document_tree_version;
use vektor_core::Error;

#[derive(Default)]
struct RecordingSink(Mutex<Vec<SpaceChange>>);

impl ChangeSink for RecordingSink {
    fn publish(&self, _space_id: &str, changes: &[SpaceChange]) {
        self.0.lock().unwrap().extend_from_slice(changes);
    }
}

impl RecordingSink {
    fn take(&self) -> Vec<SpaceChange> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[tokio::test]
async fn space_lifecycle_hooks_and_run_logs() {
    let blobs_dir = tempfile::tempdir().unwrap();
    let cache_dir = tempfile::tempdir().unwrap();
    let sink = Arc::new(RecordingSink::default());
    let platform = Platform::open_with(
        Config::in_memory(),
        Arc::new(MemorySpaces),
        sink.clone(),
        Arc::new(LocalBlobStore::new(blobs_dir.path())),
        Arc::new(LocalBlobStore::new(cache_dir.path())),
    );

    // Create, with slug rules enforced.
    let id = vektor_core::db::create_id(vektor_core::db::IdType::Space);
    let new = |slug| NewSpace { id: &id, name: "Team", slug, created_by: "user_1", ..Default::default() };
    assert!(matches!(
        create_space(&platform, &SpaceLocation::Memory, new("api")).await,
        Err(Error::Invalid(_))
    ));
    let space = create_space(&platform, &SpaceLocation::Memory, new("my-team")).await.unwrap();
    assert_eq!(space.slug, "my-team");
    assert_eq!(space.preferences["brandColor"], "#1e293b");
    let read = get_space(&platform, &space.id).await.unwrap().expect("space exists");
    assert_eq!(read.name, "Team");
    assert!(get_space(&platform, "space_unknown").await.unwrap().is_none());

    // Rename and re-slug.
    let store = platform.open_space_store(&space.id).await.unwrap();
    let updated = update_space(
        &store,
        "Renamed",
        "renamed",
        Some(&[("brandColor".to_owned(), "#fff".to_owned())]),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(updated.slug, "renamed");
    assert_eq!(updated.preferences["brandColor"], "#fff");
    sink.take();

    // A document write schedules its search refresh once committed.
    let stored = store_document_content(&store, "doc_1", "<p>hello</p>").await.unwrap();
    let document = create_document(&store, "user_1", "hello", stored, CreateDocumentOptions {
        ..Default::default()
    })
    .await
    .unwrap();
    let changes = sink.take();
    assert!(
        changes.iter().any(|change| matches!(
            change,
            SpaceChange::SearchRefresh { document_id } if *document_id == document.meta.id
        )),
        "no SearchRefresh in {changes:?}"
    );

    // Run logs land in the series catalog, announce themselves, and wake the space.
    let run_id = document.meta.id.clone();
    let series = CatalogRunLogSeries;
    let name = workflow_run_series_name(&run_id);
    series.declare_log_series(&store, &name, &run_id, 30, "user_1").await.unwrap();
    let point = RunLogPoint {
        ts: now_ms(),
        kind: "log",
        fields: RunLogFields { level: "info".into(), message: "hi".into(), run_id: run_id.clone() },
    };
    series.ingest_points(&store, &name, &[point]).await.unwrap();
    let changes = sink.take();
    assert!(changes.iter().any(|change| matches!(
        change,
        SpaceChange::Series { name: n, count: 1, .. } if *n == name
    )));
    assert!(changes.iter().any(|change| matches!(change, SpaceChange::Wake)));

    // The background pass runs and reports when it is next due.
    let work: [&dyn SpaceWork; 1] = [&SeriesMaintenanceWork];
    let next = run_space_work(&platform, &space.id, &work, now_ms()).await.unwrap();
    assert!(next.is_some(), "a dirty window is pending maintenance");

    // One in-memory state per space: the handle, its transactions and a store
    // opened again all see the same counters.
    let handle = platform.space(&space.id).await.unwrap();
    let before = document_tree_version(handle.store());
    let doc_id = document.meta.id.clone();
    handle
        .tx(|tx| async move { tx.documents().archive(&doc_id, Some("user_1"), None).await.map(|_| ()) })
        .await
        .unwrap();
    assert!(handle.documents().get(&document.meta.id).await.unwrap().unwrap().archived);
    let reopened = platform.open_space_store(&space.id).await.unwrap();
    assert_eq!(document_tree_version(&reopened), before + 1);
    assert!(Arc::ptr_eq(reopened.state(), handle.store().state()));

    // A foreign write is announced with `invalidate`: the counters move and
    // the consumer hears about it.
    sink.take();
    platform.invalidate(&space.id);
    assert_eq!(document_tree_version(&reopened), before + 2);
    assert_eq!(sink.take(), vec![SpaceChange::Reloaded]);

    drop((handle, reopened));

    // Purge: closed and gone from the blob store.
    purge_space(&platform, &space.id).await.unwrap();
    assert_eq!(platform.open_space_count(), 0);
    assert!(!blobs_dir.path().join(&space.id).exists());
}
