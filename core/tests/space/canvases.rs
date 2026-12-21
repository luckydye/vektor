use std::time::{Duration, SystemTime};

use serde_json::{json, Value};
use vektor_core::documents::revisions::CreateRevisionOptions;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::{params, Error};

use crate::TestSpace;

fn board(text: &str) -> String {
    json!({
        "version": 1,
        "shapes": [{
            "id": "note",
            "type": "geo",
            "frame": { "x": 0, "y": 0, "width": 200, "height": 100, "rotation": 0 },
            "style": { "color": "#fde68a" },
            "data": { "kind": "rect", "radius": 8, "strokeWidth": 0, "text": text },
            "updatedAt": 10
        }],
        "strokes": [{
            "id": "line",
            "kind": "freehand",
            "rotation": 0,
            "style": { "color": "#111", "width": 2 },
            "points": [{ "x": 1, "y": 2, "pressure": 0.5 }, { "x": 3, "y": 4, "pressure": 0.5 }],
            "updatedAt": 12
        }]
    })
    .to_string()
}

fn note_text(snapshot: &Value) -> &str {
    snapshot["shapes"][0]["data"]["text"].as_str().unwrap()
}

async fn canvas(space: &TestSpace, text: &str) -> String {
    let options = CreateDocumentOptions { document_type: Some("canvas".into()), ..Default::default() };
    space.documents().create("board", &board(text), options).await.unwrap().meta.id
}

/// Moves the canvas to a new base holding `text` and returns the base it left.
async fn commit(space: &TestSpace, id: &str, text: &str) -> String {
    let from = space.canvases().base_key(id).await.unwrap();
    let stored = space.documents().store_content(id, Some("canvas"), &board(text)).await.unwrap();
    let to = stored.content_key.unwrap();
    assert!(space.canvases().commit_base_key(id, &from, &to).await.unwrap());
    assert!(!space.canvases().commit_base_key(id, &from, &to).await.unwrap(), "{from} is no longer current");
    from
}

#[tokio::test]
async fn a_canvas_reads_back_what_was_stored() {
    let space = TestSpace::new().await;
    let id = canvas(&space, "Hello **board**").await;
    let snapshot = space.canvases().snapshot(&id).await.unwrap();
    assert_eq!(note_text(&snapshot), "Hello **board**");
    assert_eq!(snapshot["strokes"][0]["id"], "line");
    assert_eq!(snapshot["strokes"][0]["points"].as_array().unwrap().len(), 2);
    let content = space.documents().content(&id).await.unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&content).unwrap(), snapshot);

    let page = space.document("page").await;
    assert!(space.canvases().base_key(&page).await.is_err());
}

#[tokio::test]
async fn canvas_revisions_keep_their_own_base() {
    let space = TestSpace::new().await;
    let id = canvas(&space, "before").await;
    assert!(matches!(space.revisions().create(&id, "", Default::default()).await, Err(Error::Invalid(_))));
    let base = space.canvases().base_key(&id).await.unwrap();
    let options = CreateRevisionOptions { canvas_base_key: Some(base.clone()), ..Default::default() };
    space.revisions().create(&id, "", options).await.unwrap();
    assert_eq!(space.revisions().canvas_base_key(&id, 1).await.unwrap(), Some(base));

    commit(&space, &id, "after").await;
    assert_eq!(note_text(&space.canvases().snapshot(&id).await.unwrap()), "after");
    let old = space.revisions().content(&id, 1).await.unwrap().unwrap();
    assert_eq!(note_text(&serde_json::from_str(&old).unwrap()), "before");
}

#[tokio::test]
async fn garbage_is_what_nothing_names_any_more() {
    let space = TestSpace::new().await;
    let id = canvas(&space, "one").await;
    let revised = space.canvases().base_key(&id).await.unwrap();
    let options = CreateRevisionOptions { canvas_base_key: Some(revised.clone()), ..Default::default() };
    space.revisions().create(&id, "", options).await.unwrap();
    commit(&space, &id, "two").await;
    let superseded = commit(&space, &id, "three").await;
    assert_eq!(space.canvases().collect_garbage(&id).await.unwrap(), 0, "fresh files are kept");

    let prefix = format!("documents/{id}/");
    for key in space.blob_keys(&prefix).await {
        let file = std::fs::File::options().write(true).open(space.blob_path(&key)).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(2 * 60 * 60)).unwrap();
    }
    assert_eq!(space.canvases().collect_garbage(&id).await.unwrap(), 1);
    let kept = space.blob_keys(&prefix).await;
    assert!(kept.contains(&revised) && !kept.contains(&superseded));
    assert_eq!(note_text(&space.canvases().snapshot(&id).await.unwrap()), "three");
}

#[tokio::test]
async fn canvases_stored_as_json_are_migrated_once() {
    let space = TestSpace::new().await;
    let id = canvas(&space, "replaced").await;
    space
        .store()
        .db
        .execute(
            "UPDATE document SET content = ?, content_key = NULL WHERE id = ?",
            params![board("legacy"), id.as_str()],
        )
        .await
        .unwrap();
    assert!(space.canvases().base_key(&id).await.is_err());

    space.canvases().migrate().await.unwrap();
    let base = space.canvases().base_key(&id).await.unwrap();
    assert_eq!(note_text(&space.canvases().snapshot(&id).await.unwrap()), "legacy");
    space.canvases().migrate().await.unwrap();
    assert_eq!(space.canvases().base_key(&id).await.unwrap(), base);
}
