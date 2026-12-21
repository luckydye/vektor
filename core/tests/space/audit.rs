use std::collections::HashSet;

use vektor_core::acl::actor::Actor;
use vektor_core::acl::apps::{Attribution, OnBehalfOf};
use vektor_core::space::audit_logs::{AuditDetails, AuditEvent, CreateAuditLogParams};

use crate::{TestSpace, MINUTE};

#[tokio::test]
async fn operations_leave_a_trail_with_their_actor() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    space.as_user("user_2").documents().archive(&id, None).await.unwrap();
    space.as_user("user_3").documents().delete(&id, None).await.unwrap();
    let trail: Vec<_> = space
        .audit()
        .document(&id, None, None)
        .await
        .unwrap()
        .logs
        .into_iter()
        .map(|log| (log.event, log.user_id.unwrap()))
        .collect();
    let entry = |event: &str, user: &str| (event.to_owned(), user.to_owned());
    assert_eq!(trail, [entry("delete", "user_3"), entry("archive", "user_2"), entry("create", "user_1")]);
}

#[tokio::test]
async fn entries_page_newest_first() {
    let space = TestSpace::new().await;
    for index in 0..5 {
        let mut params = CreateAuditLogParams::new("doc_1", AuditEvent::View);
        params.details = Some(AuditDetails::message(format!("view {index}")));
        space.audit().create(params).await.unwrap();
        if index % 2 == 0 {
            space.advance(MINUTE);
        }
    }
    let raw = CreateAuditLogParams::new("doc_2", AuditEvent::View);
    let raw = space.audit().create_raw(raw, Some(r#"{"custom":1}"#.into())).await.unwrap();
    assert_eq!(raw.details.as_deref(), Some(r#"{"custom":1}"#));

    let mut messages = Vec::new();
    let mut cursor = None;
    for _ in 0..3 {
        let page = space.audit().document("doc_1", Some(2), cursor.as_deref()).await.unwrap();
        messages.extend(page.logs.into_iter().map(|log| log.details.unwrap()));
        cursor = page.next_cursor;
    }
    assert!(cursor.is_none());
    let expected: Vec<_> = (0..5).rev().map(|index| format!(r#"{{"message":"view {index}"}}"#)).collect();
    assert_eq!(messages, expected);
    assert_eq!(space.audit().list(Some(1), None).await.unwrap().logs[0].id, raw.id);
}

#[tokio::test]
async fn contributors_include_whoever_an_app_acted_for() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let agent = Actor {
        attribution: Some(Attribution {
            app: "agent".into(),
            on_behalf_of: Some(OnBehalfOf { user_id: Some("user_3".into()), name: "Ann".into() }),
        }),
        ..Actor::user("bot")
    };
    space.with_actor(agent).revisions().create(&id, "<p>x</p>", Default::default()).await.unwrap();
    let viewer = space.as_user("reader");
    viewer.audit().create(CreateAuditLogParams::new(&id, AuditEvent::View)).await.unwrap();

    let contributors: HashSet<String> =
        space.audit().document_contributors(&id).await.unwrap().into_iter().collect();
    assert_eq!(contributors, HashSet::from(["user_1", "bot", "user_3"].map(str::to_owned)));
}
