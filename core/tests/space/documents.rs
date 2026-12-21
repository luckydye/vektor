use std::collections::HashSet;

use serde_json::json;
use vektor_core::documents::store::{
    CreateDocumentOptions, CreateDocumentOutcome, DocumentChildrenOptions, DocumentSort,
    ListDocumentsOptions,
};
use vektor_core::space::change_seq::{DocumentWriteOutcome, DocumentWriteResult, DocumentWriteValues};
use vektor_core::Error;

use crate::{object, strings, TestSpace, MINUTE};

fn child_of(parent_id: &str) -> CreateDocumentOptions {
    CreateDocumentOptions { parent_id: Some(parent_id.to_owned()), ..Default::default() }
}

fn titled(title: &str) -> CreateDocumentOptions {
    CreateDocumentOptions { properties: Some(object(json!({ "title": title }))), ..Default::default() }
}

fn of_type(document_type: &str) -> CreateDocumentOptions {
    CreateDocumentOptions { document_type: Some(document_type.to_owned()), ..Default::default() }
}

#[tokio::test]
async fn created_documents_are_sanitized_and_found_again() {
    let space = TestSpace::new().await;
    let created = space
        .documents()
        .create("guide", "<p onclick=\"x()\">Hi<script>alert(1)</script></p>", titled("Guide"))
        .await
        .unwrap();
    assert_eq!(created.content.as_deref(), Some("<p>Hi</p>"));
    assert_eq!(created.meta.created_by, "user_1");

    let id = created.meta.id;
    assert_eq!(space.documents().content(&id).await.unwrap().as_deref(), Some("<p>Hi</p>"));
    assert_eq!(space.documents().get_by_slug("guide").await.unwrap().unwrap().id, id);
    let found = space.documents().find_by_property("title", "Guide").await.unwrap().unwrap();
    assert_eq!(found.properties["title"], "Guide");
    let by_ids = space.documents().by_ids(&[id.clone(), "doc_missing".into()]).await.unwrap();
    assert_eq!(by_ids.into_keys().collect::<Vec<_>>(), [id]);

    let second = space.documents().create("guide", "", Default::default()).await.unwrap();
    assert!(second.meta.slug.starts_with("guide-"), "{} is not unique", second.meta.slug);
    assert!(space.documents().get("doc_missing").await.unwrap().is_none());
    assert!(space.documents().content("doc_missing").await.unwrap().is_none());
}

#[tokio::test]
async fn raw_types_keep_their_content_as_written() {
    let space = TestSpace::new().await;
    let source = "<script>start()</script>";
    let app = space.documents().create("app", source, of_type("app")).await.unwrap();
    assert_eq!(space.documents().content(&app.meta.id).await.unwrap().as_deref(), Some(source));
}

#[tokio::test]
async fn large_content_lives_in_blobs_until_the_document_is_deleted() {
    let space = TestSpace::new().await;
    let content = format!("<p>{}</p>", "a".repeat(2 * 1024 * 1024));
    let id = space.documents().create("large", &content, Default::default()).await.unwrap().meta.id;
    let prefix = format!("documents/{id}/");
    assert_eq!(space.blob_keys(&prefix).await.len(), 1);
    assert!(space.documents().content(&id).await.unwrap().unwrap() == content);

    let unused = space.documents().store_content(&id, None, &content).await.unwrap();
    assert_eq!(space.blob_keys(&prefix).await.len(), 2);
    space.documents().discard_content(&unused.content_key.unwrap()).await.unwrap();
    assert_eq!(space.blob_keys(&prefix).await.len(), 1);

    assert!(space.documents().delete(&id, None).await.unwrap());
    assert!(space.blob_keys(&prefix).await.is_empty());
    assert!(space.documents().get(&id).await.unwrap().is_none());
}

#[tokio::test]
async fn a_unique_property_admits_one_document() {
    let space = TestSpace::new().await;
    let day = || CreateDocumentOptions {
        properties: Some(object(json!({ "journalDay": "2026-01-05" }))),
        ..Default::default()
    };
    let CreateDocumentOutcome::Created(first) =
        space.documents().create_unique("day", "", "journalDay", day()).await.unwrap()
    else {
        panic!("the first document was not created");
    };
    let CreateDocumentOutcome::Taken(holder) =
        space.documents().create_unique("day", "", "journalDay", day()).await.unwrap()
    else {
        panic!("a second document was created");
    };
    assert_eq!(holder.id, first.meta.id);
    assert!(matches!(
        space.documents().create_unique("day", "", "other", day()).await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
async fn updates_refuse_stale_and_readonly_writes() {
    let space = TestSpace::new().await;
    let created = space.documents().create("plan", "<p>1</p>", Default::default()).await.unwrap().meta;
    let id = created.id;

    let DocumentWriteOutcome::Ok(updated) =
        space.documents().update(&id, "<p>2</p>", None, Some(&[created.change_seq])).await.unwrap()
    else {
        panic!("a current write was refused");
    };
    assert!(updated.meta.change_seq > created.change_seq);
    assert!(matches!(
        space.documents().update(&id, "<p>stale</p>", None, Some(&[created.change_seq])).await.unwrap(),
        DocumentWriteOutcome::Conflict
    ));
    assert!(matches!(
        space.documents().update("doc_missing", "", None, None).await.unwrap(),
        DocumentWriteOutcome::Missing
    ));
    assert!(matches!(
        space.documents().update(&id, "", Some(Some("canvas".into())), None).await,
        Err(Error::Invalid(_))
    ));

    assert!(space.documents().set_readonly(&id, true, None).await.unwrap().is_ok());
    assert!(space.documents().is_readonly(&id).await.unwrap());
    assert!(matches!(
        space.documents().update(&id, "<p>locked</p>", None, None).await,
        Err(Error::Readonly(_))
    ));
    assert_eq!(space.documents().content(&id).await.unwrap().as_deref(), Some("<p>2</p>"));
    space.documents().set_readonly(&id, false, None).await.unwrap();
    assert!(!space.documents().is_readonly(&id).await.unwrap());
    assert!(space.documents().is_readonly("doc_missing").await.unwrap());
}

#[tokio::test]
async fn touch_writes_past_the_readonly_check_unless_guarded() {
    let space = TestSpace::new().await;
    let id = space.document_with("locked", CreateDocumentOptions { readonly: true, ..Default::default() }).await;
    let stored = space.documents().store_content(&id, None, "<p>synced</p>").await.unwrap();
    let values = DocumentWriteValues { content: Some(stored), ..Default::default() };

    let guard = Some(("document.readonly = 0".to_owned(), vec![]));
    let refused = space.documents().touch(&id, values.clone(), None, guard).await.unwrap();
    assert_eq!(refused, DocumentWriteResult::NotWritten);
    assert!(space.documents().touch(&id, values, None, None).await.unwrap().is_ok());
    assert_eq!(space.documents().content(&id).await.unwrap().as_deref(), Some("<p>synced</p>"));
}

#[tokio::test]
async fn the_tree_is_navigable_and_stays_acyclic() {
    let space = TestSpace::new().await;
    let root = space.document_with("root", titled("Root")).await;
    let middle = space.document_with("middle", child_of(&root)).await;
    let leaf = space.document_with("leaf", child_of(&middle)).await;

    let crumbs = space.documents().breadcrumbs(&leaf).await.unwrap();
    assert_eq!(crumbs.iter().map(|crumb| &crumb.id).collect::<Vec<_>>(), [&root, &middle, &leaf]);
    assert_eq!((crumbs[0].title.as_str(), crumbs[1].title.as_str()), ("Root", "Untitled"));
    let ancestors: HashSet<String> =
        space.documents().ancestor_ids(&leaf).await.unwrap().into_iter().collect();
    assert_eq!(ancestors, HashSet::from([root.clone(), middle.clone()]));
    assert_eq!(
        space.documents().descendant_ids(&[root.clone()]).await.unwrap(),
        HashSet::from([root.clone(), middle.clone(), leaf.clone()])
    );
    assert_eq!(space.documents().parents().await.unwrap()[&leaf], Some(middle.clone()));

    for parent in [&root, &leaf] {
        assert!(matches!(
            space.documents().set_parent(&root, Some(parent), None).await,
            Err(Error::Invalid(_))
        ));
    }
    let moved = space.documents().set_parent(&leaf, Some(&root), None).await.unwrap().unwrap();
    assert_eq!(moved.previous_parent_id, Some(middle.clone()));
    assert_eq!(space.documents().ancestor_ids(&leaf).await.unwrap(), [root.clone()]);

    assert!(space.documents().delete(&root, None).await.unwrap());
    assert_eq!(space.documents().get(&leaf).await.unwrap().unwrap().parent_id, None);
}

#[tokio::test]
async fn a_database_holds_only_records() {
    let space = TestSpace::new().await;
    let database = space.document_with("tasks", of_type("database")).await;
    assert!(matches!(
        space.documents().create("note", "", child_of(&database)).await,
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        space.documents().create("note", "", child_of("doc_missing")).await,
        Err(Error::Invalid(_))
    ));

    for order in ["10", "9", "2"] {
        let record = CreateDocumentOptions {
            document_type: Some("record".into()),
            properties: Some(object(json!({ "Order": order }))),
            ..child_of(&database)
        };
        space.document_with("row", record).await;
    }
    let options = |cursor| DocumentChildrenOptions {
        limit: Some(2),
        cursor,
        sort: Some(DocumentSort { key: "order".into(), descending: false }),
    };
    let first = space.documents().children(&database, None, options(None)).await.unwrap();
    assert_eq!(first.total, 3);
    let last = space.documents().children(&database, None, options(first.next_cursor)).await.unwrap();
    assert!(last.next_cursor.is_none());
    let order: Vec<_> =
        first.documents.iter().chain(&last.documents).map(|row| row.properties["Order"].clone()).collect();
    assert_eq!(order, ["2", "9", "10"]);
}

#[tokio::test]
async fn listings_page_newest_first_through_what_is_readable() {
    let space = TestSpace::new().await;
    let mut ids = Vec::new();
    for index in 0..5 {
        ids.push(space.document(&format!("doc-{index}")).await);
        space.advance(MINUTE);
    }
    let canvas = space.documents().create("board", "{}", of_type("canvas")).await.unwrap().meta.id;
    ids.reverse();

    for readable in [None, Some(ids.iter().cloned().collect::<HashSet<_>>())] {
        let mut listed = Vec::new();
        let mut cursor = None;
        for _ in 0..3 {
            let page = space
                .documents()
                .list(ListDocumentsOptions {
                    limit: Some(2),
                    cursor,
                    count_total: true,
                    exclude_type: Some("canvas".into()),
                    readable: readable.clone(),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(page.total, 5);
            listed.extend(page.documents.into_iter().map(|document| document.id));
            cursor = page.next_cursor;
        }
        assert_eq!(listed, ids);
        assert!(cursor.is_none());
    }

    let canvases = space
        .documents()
        .list(ListDocumentsOptions { document_type: Some("canvas".into()), ..Default::default() })
        .await
        .unwrap();
    assert_eq!(canvases.documents.into_iter().map(|d| d.id).collect::<Vec<_>>(), [canvas]);
    let hidden = space
        .documents()
        .list(ListDocumentsOptions { readable: Some(HashSet::new()), ..Default::default() })
        .await
        .unwrap();
    assert!(hidden.documents.is_empty());
}

#[tokio::test]
async fn archived_documents_leave_the_listings_until_restored() {
    let space = TestSpace::new().await;
    let id = space.document_with("old", CreateDocumentOptions {
        properties: Some(object(json!({ "pinned": "true" }))),
        ..Default::default()
    })
    .await;
    assert_eq!(space.documents().archived_state(&id).await.unwrap(), Some(false));
    assert_eq!(space.documents().pinned(None).await.unwrap().len(), 1);

    assert!(space.documents().archive(&id, None).await.unwrap().is_ok());
    assert_eq!(space.documents().archived_state(&id).await.unwrap(), Some(true));
    assert!(space.documents().list(Default::default()).await.unwrap().documents.is_empty());
    assert!(space.documents().pinned(None).await.unwrap().is_empty());
    let (archived, _) = space.documents().archived(None, None, None, None).await.unwrap();
    assert_eq!(archived[0].id, id);
    let (unreadable, _) =
        space.documents().archived(None, Some(&HashSet::new()), None, None).await.unwrap();
    assert!(unreadable.is_empty());

    assert!(space.documents().restore(&id, None).await.unwrap().is_ok());
    assert_eq!(space.documents().list(Default::default()).await.unwrap().documents.len(), 1);
    assert_eq!(space.documents().archived_state("doc_missing").await.unwrap(), None);
}

#[tokio::test]
async fn category_listings_lock_the_parents_a_reader_may_not_see() {
    let space = TestSpace::new().await;
    let parent = space.document_with("handbook", CreateDocumentOptions {
        properties: Some(object(json!({ "title": "Handbook", "category": "team", "salary": "secret" }))),
        ..Default::default()
    })
    .await;
    let child = space.document_with("onboarding", child_of(&parent)).await;
    space.document_with("unrelated", titled("Unrelated")).await;

    let slugs = strings(&["team", "empty"]);
    let listed =
        space.documents().by_categories(&slugs, Some(&HashSet::from([child.clone()])), None).await.unwrap();
    let [(team, documents), (empty, none)] = &listed[..] else { panic!("{listed:?}") };
    assert_eq!((team.as_str(), empty.as_str(), none.len()), ("team", "empty", 0));
    assert_eq!(documents.len(), 2);
    let find = |id: &str| documents.iter().find(|document| document.id == id).unwrap();
    assert_eq!(find(&child).locked, Some(false));
    assert_eq!(find(&parent).locked, Some(true));
    assert_eq!(find(&parent).properties, object(json!({ "title": "Handbook" })));
}

#[tokio::test]
async fn a_stale_delete_removes_nothing() {
    let space = TestSpace::new().await;
    let created = space.documents().create("kept", "", Default::default()).await.unwrap().meta;
    space.documents().update(&created.id, "<p>newer</p>", None, None).await.unwrap();
    assert!(!space.documents().delete(&created.id, Some(&[created.change_seq])).await.unwrap());
    assert!(space.documents().get(&created.id).await.unwrap().is_some());
}
