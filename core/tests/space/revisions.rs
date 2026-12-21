use vektor_core::documents::revisions::CreateRevisionOptions;
use vektor_core::space::change_seq::DocumentWriteValues;
use vektor_core::Error;

use crate::{TestSpace, HOUR, MINUTE, START};

#[tokio::test]
async fn saves_coalesce_within_the_window_and_split_after_it() {
    let space = TestSpace::new().await;
    let id = space.document("draft").await;
    let revisions = space.revisions();
    let save = |content: &'static str| revisions.create(&id, content, Default::default());

    assert!(space.revisions().latest_created_at(&id).await.unwrap().is_none());
    assert_eq!(save("<p>one<script>x()</script></p>").await.unwrap().rev, 1);
    space.advance(MINUTE);
    assert_eq!(save("<p>two</p>").await.unwrap().rev, 1);
    assert_eq!(space.revisions().content(&id, 1).await.unwrap().as_deref(), Some("<p>two</p>"));
    assert_eq!(space.revisions().latest_created_at(&id).await.unwrap(), Some(START));

    space.advance(3 * HOUR);
    let third = save("<p>three</p>").await.unwrap();
    assert_eq!((third.rev, third.parent_rev), (2, Some(1)));
    let listed: Vec<i64> =
        space.revisions().list(&id).await.unwrap().into_iter().map(|revision| revision.rev).collect();
    assert_eq!(listed, [2, 1]);
    assert_eq!(space.revisions().get(&id, 2).await.unwrap().unwrap().checksum, third.checksum);
    assert_eq!(space.documents().get(&id).await.unwrap().unwrap().current_rev, 2);
}

#[tokio::test]
async fn a_published_revision_is_never_overwritten() {
    let space = TestSpace::new().await;
    let id = space.document("post").await;
    space.revisions().create(&id, "<p>published</p>", Default::default()).await.unwrap();
    let publish = DocumentWriteValues { published_rev: Some(Some(1)), ..Default::default() };
    space.documents().touch(&id, publish, None, None).await.unwrap();

    let next = space.revisions().create(&id, "<p>draft</p>", Default::default()).await.unwrap();
    assert_eq!(next.rev, 2);
    assert_eq!(space.revisions().content(&id, 1).await.unwrap().as_deref(), Some("<p>published</p>"));
}

#[tokio::test]
async fn restoring_adds_a_revision_and_respects_the_lock() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let named = CreateRevisionOptions { message: Some("First".into()), ..Default::default() };
    space.revisions().create(&id, "<p>first</p>", named).await.unwrap();
    space.advance(4 * HOUR);
    space.revisions().create(&id, "<p>second</p>", Default::default()).await.unwrap();
    assert_eq!(
        space.revisions().metadata(&id, 1).await.unwrap().unwrap().message.as_deref(),
        Some("First")
    );

    let restored = space.revisions().restore(&id, 1, None).await.unwrap().unwrap();
    assert_eq!(restored.content, "<p>first</p>");
    assert_eq!(restored.revision.rev, 3);
    assert_eq!(restored.revision.message.as_deref(), Some("Restored from revision 1"));
    assert_eq!(space.revisions().content(&id, 2).await.unwrap().as_deref(), Some("<p>second</p>"));
    assert!(space.revisions().restore(&id, 9, None).await.unwrap().is_none());

    space.documents().set_readonly(&id, true, None).await.unwrap();
    assert!(matches!(space.revisions().restore(&id, 1, None).await, Err(Error::Readonly(_))));
    assert_eq!(space.revisions().list(&id).await.unwrap().len(), 3);
}

#[tokio::test]
async fn revisions_belong_to_an_existing_document() {
    let space = TestSpace::new().await;
    assert!(matches!(
        space.revisions().create("doc_missing", "", Default::default()).await,
        Err(Error::NotFound(_))
    ));
    let id = space.document("gone").await;
    space.revisions().create(&id, "<p>x</p>", Default::default()).await.unwrap();
    space.documents().delete(&id, None).await.unwrap();
    assert!(space.revisions().get(&id, 1).await.unwrap().is_none());
    assert!(space.revisions().content(&id, 1).await.unwrap().is_none());
}
