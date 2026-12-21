use vektor_core::acl::actor::Actor;
use vektor_core::Error;

use crate::{TestSpace, MINUTE};

#[tokio::test]
async fn comments_are_listed_oldest_first_until_archived() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let mut ids = Vec::new();
    for (user, text) in [("user_1", "first"), ("user_2", "second"), ("user_3", "third")] {
        let comments = space.as_user(user);
        let parent = ids.first().map(String::as_str);
        let comment =
            comments.comments().create("document", &id, text, parent, "comment", None).await.unwrap();
        assert_eq!((comment.created_by.as_str(), comment.parent_id.as_deref()), (user, parent));
        ids.push(comment.id);
        space.advance(MINUTE);
    }
    let listed = || async {
        let comments = space.comments().list("document", &id).await.unwrap();
        comments.into_iter().map(|comment| comment.content.unwrap()).collect::<Vec<_>>()
    };
    assert_eq!(listed().await, ["first", "second", "third"]);

    assert!(space.comments().archive(&ids[1]).await.unwrap());
    assert_eq!(listed().await, ["first", "third"]);
    assert!(space.comments().get(&ids[1], None).await.unwrap().unwrap().archived);
    space.comments().archive_many(&ids).await.unwrap();
    assert!(listed().await.is_empty());
    assert!(!space.comments().archive("comment_missing").await.unwrap());
}

#[tokio::test]
async fn a_comment_is_only_found_on_its_own_resource() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let comment = space.comments().create("document", &id, "hi", None, "comment", None).await.unwrap();
    assert!(space.comments().get(&comment.id, Some(("document", &id))).await.unwrap().is_some());
    assert!(space.comments().get(&comment.id, Some(("document", "doc_other"))).await.unwrap().is_none());

    space.documents().delete(&id, None).await.unwrap();
    assert!(space.comments().get(&comment.id, None).await.unwrap().is_none());
}

#[tokio::test]
async fn a_thread_is_everyone_commenting_on_the_same_selection() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let (here, there) = (r#"{"selector":"p:1","text":"a"}"#, r#"{"selector":"p:2"}"#);
    let mut comments = Vec::new();
    for (user, reference) in [("user_1", here), ("user_2", here), ("user_3", there)] {
        let commenter = space.as_user(user);
        let created =
            commenter.comments().create("document", &id, "x", None, "comment", Some(reference)).await.unwrap();
        comments.push(created.id);
    }
    let participants = |reference: Option<&'static str>, parent: Option<String>| {
        let (space, id) = (&space, &id);
        async move {
            let mut users =
                space.comments().thread_participants(id, reference, parent.as_deref()).await.unwrap();
            users.sort();
            users.dedup();
            users
        }
    };
    assert_eq!(participants(Some(r#"{"selector":"p:1"}"#), None).await, ["user_1", "user_2"]);
    assert_eq!(participants(None, Some(comments[2].clone())).await, ["user_3"]);
    assert!(participants(None, None).await.is_empty());

    space.comments().update_references(&comments[1..], there).await.unwrap();
    assert_eq!(participants(Some(there), None).await, ["user_2", "user_3"]);
}

#[tokio::test]
async fn a_comment_needs_an_author() {
    let space = TestSpace::new().await;
    let system = space.with_actor(Actor::system());
    assert!(matches!(
        system.comments().create("document", "doc_1", "x", None, "comment", None).await,
        Err(Error::Invalid(_))
    ));
}
