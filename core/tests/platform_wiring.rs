//! End-to-end checks of the cross-module wiring over an in-memory platform:
//! the space lifecycle, the after-commit hooks (`Wake`, `SearchRefresh`),
//! run logs through the series catalog, and the space work pass.

use std::sync::{Arc, Mutex};

use vektor_core::blob::LocalBlobStore;
use vektor_core::db::{ChangeSink, SpaceChange};
use vektor_core::jobs::run_store::{workflow_run_series_name, RunLogFields, RunLogPoint};
use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::platform::space_work::{SeriesMaintenanceWork, SpaceWork};
use vektor_core::platform::locator::{MemorySpaces, SpaceLocation};
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::Platform;
use vektor_core::documents::stored_content::store_document_content;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::series::catalog::SeriesDeclaration;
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
        SpaceDeps::default(),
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
        platform.create_space(&SpaceLocation::Memory, new("api")).await,
        Err(Error::Invalid(_))
    ));
    let space = platform.create_space(&SpaceLocation::Memory, new("my-team")).await.unwrap();
    assert_eq!(space.slug, "my-team");
    assert_eq!(space.preferences["brandColor"], "#1e293b");
    let read = platform.get_space(&space.id).await.unwrap().expect("space exists");
    assert_eq!(read.name, "Team");
    assert!(platform.get_space("space_unknown").await.unwrap().is_none());

    // Rename and re-slug.
    let team = platform.space(&space.id).await.unwrap();
    let store = team.store();
    let updated = team
        .update("Renamed", "renamed", Some(&[("brandColor".to_owned(), "#fff".to_owned())]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated.slug, "renamed");
    assert_eq!(updated.preferences["brandColor"], "#fff");
    sink.take();

    // A document write schedules its search refresh once committed.
    let stored = store_document_content(store, "doc_1", "<p>hello</p>").await.unwrap();
    let document = team.documents().create("user_1", "hello", stored, CreateDocumentOptions::default()).await.unwrap();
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
    let name = workflow_run_series_name(&run_id);
    team.series()
        .declare(&SeriesDeclaration {
            name: name.clone(),
            kind: "log".into(),
            document_id: Some(run_id.clone()),
            window_seconds: None,
            retention_days: Some(30),
            compact_after_segments: None,
            created_by: "user_1".into(),
        })
        .await
        .unwrap();
    let point = RunLogPoint {
        ts: now_ms(),
        kind: "log",
        fields: RunLogFields { level: "info".into(), message: "hi".into(), run_id: run_id.clone() },
    };
    team.series().ingest(&name, &[serde_json::to_value(point).unwrap()]).await.unwrap();
    let changes = sink.take();
    assert!(changes.iter().any(|change| matches!(
        change,
        SpaceChange::Series { name: n, count: 1, .. } if *n == name
    )));
    assert!(changes.iter().any(|change| matches!(change, SpaceChange::Wake)));

    // The background pass runs and reports when it is next due.
    let work: [&dyn SpaceWork; 1] = [&SeriesMaintenanceWork];
    let next = team.run_work(&work).await.unwrap();
    assert!(next.is_some(), "a dirty window is pending maintenance");

    // One in-memory state per space: the handle, its transactions and a store
    // opened again share it (the counters themselves are unit-tested in
    // `space::change_seq`).
    let handle = platform.space(&space.id).await.unwrap();
    let doc_id = document.meta.id.clone();
    handle
        .tx(|tx| async move { tx.documents().archive(&doc_id, Some("user_1"), None).await.map(|_| ()) })
        .await
        .unwrap();
    assert!(handle.documents().get(&document.meta.id).await.unwrap().unwrap().archived);
    let reopened = platform.open_space_store(&space.id).await.unwrap();
    assert!(Arc::ptr_eq(reopened.state(), handle.store().state()));

    // A foreign write is announced with `invalidate`: the consumer hears about it.
    sink.take();
    platform.invalidate(&space.id);
    assert_eq!(sink.take(), vec![SpaceChange::Reloaded]);

    drop((team, handle, reopened));

    // Purge: closed and gone from the blob store.
    platform.purge_space(&space.id).await.unwrap();
    assert_eq!(platform.open_space_count(), 0);
    assert!(!blobs_dir.path().join(&space.id).exists());
}
