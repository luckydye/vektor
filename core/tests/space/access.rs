use std::collections::HashSet;

use serde_json::json;
use vektor_core::acl::access_tokens::CreateAccessTokenOptions;
use vektor_core::acl::permissions::resource_type::{CATEGORY, DOCUMENT, DOCUMENT_TREE, FEATURE, SPACE};
use vektor_core::acl::share_links::CreateShareLinkOptions;
use vektor_core::acl::store::AclGrantee;
use vektor_core::documents::categories::CategoryInput;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::space::email_outbox::{EmailNotificationInit, EmailNotificationKind};
use vektor_core::Error;

use crate::{object, strings, TestSpace, HOUR, START};

fn group(name: &str) -> AclGrantee {
    AclGrantee { group_id: Some(name.into()), ..Default::default() }
}

fn token(resource_type: &str, resource_id: &str, expires_at: Option<i64>) -> CreateAccessTokenOptions {
    CreateAccessTokenOptions {
        name: "CI".into(),
        resource_type: resource_type.into(),
        resource_id: resource_id.into(),
        permission: "editor".into(),
        expires_at,
    }
}

fn link(document_id: &str, password: Option<&str>) -> CreateShareLinkOptions {
    CreateShareLinkOptions {
        name: "Preview".into(),
        resource_type: DOCUMENT.into(),
        resource_id: document_id.into(),
        permission: "viewer".into(),
        expires_at: START + HOUR,
        password: password.map(str::to_owned),
    }
}

#[tokio::test]
async fn a_grantee_holds_one_permission_per_resource() {
    let space = TestSpace::new().await;
    let access = space.access();
    let user = AclGrantee::user("user_2");
    access.grant(DOCUMENT, "doc_1", &user, "viewer").await.unwrap();
    access.grant(DOCUMENT, "doc_1", &user, "editor").await.unwrap();
    access.grant(DOCUMENT, "doc_1", &group("staff"), "viewer").await.unwrap();
    assert_eq!(access.list(DOCUMENT, "doc_1").await.unwrap().len(), 2);

    let live = |user: &'static str, groups: Vec<String>| {
        let access = space.access();
        async move {
            let grants = access.live_grants_on(DOCUMENT, "doc_1", user, &groups).await.unwrap();
            grants.into_iter().map(|grant| grant.permission).collect::<Vec<_>>()
        }
    };
    assert_eq!(live("user_2", vec![]).await, ["editor"]);
    assert_eq!(live("user_3", strings(&["staff"])).await, ["viewer"]);
    assert!(live("user_3", vec![]).await.is_empty());

    access.revoke(DOCUMENT, "doc_1", &user).await.unwrap();
    assert!(live("user_2", vec![]).await.is_empty());
    assert_eq!(access.list(DOCUMENT, "doc_1").await.unwrap().len(), 1);
}

#[tokio::test]
async fn incomplete_grants_are_refused() {
    let space = TestSpace::new().await;
    for (resource, grantee, permission) in [
        ("doc_1", AclGrantee::default(), "viewer"),
        ("doc_1", group("not a group!"), "viewer"),
        ("", AclGrantee::user("user_2"), "viewer"),
        ("doc_1", AclGrantee::user("user_2"), ""),
    ] {
        let refused = space.access().grant(DOCUMENT, resource, &grantee, permission).await;
        assert!(matches!(refused, Err(Error::Invalid(_))));
    }
    assert!(space.access().all().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_user_can_lose_everything_at_once() {
    let space = TestSpace::new().await;
    let user = AclGrantee::user("user_2");
    space.access().grant(SPACE, space.id(), &user, "editor").await.unwrap();
    space.access().grant(DOCUMENT, "doc_1", &user, "viewer").await.unwrap();
    space.access().grant(DOCUMENT, "doc_1", &AclGrantee::user("user_3"), "viewer").await.unwrap();
    assert_eq!(space.access().of_user("user_2", &[], None).await.unwrap().len(), 2);
    assert_eq!(space.access().of_user("user_2", &[], Some(SPACE)).await.unwrap().len(), 1);

    assert_eq!(space.access().revoke_all_from_user("user_2", None).await.unwrap().len(), 2);
    assert!(space.access().of_user("user_2", &[], None).await.unwrap().is_empty());
    assert_eq!(space.access().list(DOCUMENT, "doc_1").await.unwrap().len(), 1);
}

#[tokio::test]
async fn document_access_includes_what_is_inherited() {
    let space = TestSpace::new().await;
    let category = CategoryInput { name: "Team".into(), slug: "team".into(), ..Default::default() };
    let category = space.categories().create(category).await.unwrap().id;
    let parent = space.document_with("handbook", CreateDocumentOptions {
        properties: Some(object(json!({ "title": "Handbook", "category": "team" }))),
        ..Default::default()
    })
    .await;
    let below = CreateDocumentOptions { parent_id: Some(parent.clone()), ..Default::default() };
    let child = space.document_with("child", below).await;
    let access = space.access();
    access.grant(DOCUMENT, &child, &AclGrantee::user("direct"), "editor").await.unwrap();
    access.grant(DOCUMENT_TREE, &parent, &AclGrantee::user("tree"), "viewer").await.unwrap();
    access.grant(CATEGORY, &category, &group("category"), "viewer").await.unwrap();
    access.grant(DOCUMENT, &parent, &AclGrantee::user("parent-only"), "viewer").await.unwrap();

    let mut found: Vec<_> = access
        .document(&child)
        .await
        .unwrap()
        .into_iter()
        .map(|entry| {
            let grant = entry.grants[0].clone();
            (entry.user_id.or(entry.group_id).unwrap(), grant.inherited, grant.resource_label)
        })
        .collect();
    found.sort();
    let label = |text: &str| Some(text.to_owned());
    assert_eq!(found, [
        ("category".to_owned(), true, label("Team")),
        ("direct".to_owned(), false, label("child")),
        ("tree".to_owned(), true, label("Handbook")),
    ]);

    assert_eq!(
        access.resource_scoped_grant("tree", &[]).await.unwrap(),
        Some((DOCUMENT_TREE.to_owned(), parent))
    );
    assert_eq!(access.resource_scoped_grant("nobody", &[]).await.unwrap(), None);
    let (users, groups) = access.resource_scoped_grantees().await.unwrap();
    assert_eq!(users, HashSet::from(["direct", "tree", "parent-only"].map(str::to_owned)));
    assert_eq!(groups, HashSet::from(["category".to_owned()]));
}

#[tokio::test]
async fn features_are_granted_apart_from_roles() {
    let space = TestSpace::new().await;
    space.access().grant(FEATURE, "ai", &AclGrantee::user("user_2"), "granted").await.unwrap();
    space.access().grant(FEATURE, "ai", &group("staff"), "denied").await.unwrap();
    assert_eq!(space.access().features().await.unwrap().len(), 2);
    assert!(space.access().all().await.unwrap().is_empty());
    let grants = space.access().feature_grants("ai", "user_2", &strings(&["staff"])).await.unwrap();
    assert_eq!(grants.user.unwrap().permission, "granted");
    assert_eq!(grants.group.unwrap().permission, "denied");
    assert!(space.access().feature_grants("ai", "user_3", &[]).await.unwrap().user.is_none());
}

#[tokio::test]
async fn a_token_works_until_it_expires() {
    let space = TestSpace::new().await;
    let access = space.access();
    let created = access.create_token(&token(DOCUMENT, "doc_1", Some(START + HOUR))).await.unwrap();
    let valid = access.validate_token(&created.token).await.unwrap().unwrap();
    assert_eq!((valid.token_id.as_str(), valid.token.permission.as_str()), (created.id.as_str(), "editor"));
    assert_ne!(valid.token.secret.as_ref(), Some(&created.token), "only a hash is stored");
    assert!(access.validate_token("at_guess").await.unwrap().is_none());
    assert_eq!(access.levels(DOCUMENT, &created.id, &[]).await.unwrap(), [("doc_1".into(), "editor".into())]);
    assert_eq!(access.token_issuer(&created.id).await.unwrap().as_deref(), Some("user_1"));
    assert_eq!(access.token_issuer("user_1").await.unwrap(), None);
    assert!(access.has_credential_grant(&created.id).await.unwrap());

    access.touch_token(&created.id).await.unwrap();
    assert_eq!(access.token(&created.id).await.unwrap().unwrap().last_used_at, Some(START));

    space.advance(HOUR + 1);
    assert!(access.validate_token(&created.token).await.unwrap().is_none());
    assert!(access.live_grants_on(DOCUMENT, "doc_1", &created.id, &[]).await.unwrap().is_empty());
}

#[tokio::test]
async fn roles_on_the_space_are_logged_and_old_ones_dropped() {
    let space = TestSpace::new().await;
    let access = space.access();
    let user = AclGrantee { target_name: Some("Ann".into()), ..AclGrantee::user("user_2") };
    access.log_space_role(&user, Some("editor"), Some("viewer")).await.unwrap();
    access.log_space_role(&user, None, Some("editor")).await.unwrap();
    let logged = space.audit().list(None, None).await.unwrap();
    let logged = serde_json::to_string(&logged).unwrap();
    assert!(logged.contains("Granted editor permission on the space to user Ann"));
    assert!(logged.contains("Revoked permission on the space from user Ann"));

    let created = access.create_token(&token(SPACE, space.id(), None)).await.unwrap();
    access.grant(SPACE, space.id(), &user, "owner").await.unwrap();
    access.drop_space_roles().await.unwrap();
    let left = access.list(SPACE, space.id()).await.unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].user_id.as_ref(), Some(&created.id), "tokens stay in the space");
}

#[tokio::test]
async fn revoked_tokens_stay_listed_until_deleted() {
    let space = TestSpace::new().await;
    let access = space.access();
    let created = access.create_token(&token(SPACE, space.id(), None)).await.unwrap();
    let on_document = access.create_token(&token(DOCUMENT, "doc_1", None)).await.unwrap();
    assert!(access.resource_scoped_grantees().await.unwrap().0.is_empty(), "a token is no guest");
    assert!(access.delete_token(&on_document.id).await.unwrap());
    assert_eq!(access.token_resources(&created.id, Some(SPACE)).await.unwrap().len(), 1);
    assert!(access.token_resources(&created.id, Some(DOCUMENT)).await.unwrap().is_empty());

    assert!(access.revoke_token(&created.id).await.unwrap());
    assert!(access.validate_token(&created.token).await.unwrap().is_none());
    assert_eq!(access.tokens().await.unwrap()[0].revoked_at, Some(START));
    assert_eq!(access.tokens_created_by("user_1").await.unwrap().len(), 1);
    assert!(access.tokens_created_by("user_2").await.unwrap().is_empty());
    assert!(access.delete_token(&created.id).await.unwrap());
    assert!(!access.delete_token(&created.id).await.unwrap());
    assert!(!access.revoke_token(&created.id).await.unwrap());
}

#[tokio::test]
async fn share_links_end_by_time_or_by_hand() {
    let space = TestSpace::new().await;
    let access = space.access();
    let open = access.create_share_link(&link("doc_1", None)).await.unwrap();
    let protected = access.create_share_link(&link("doc_2", Some("hunter2"))).await.unwrap();
    assert_eq!(access.validate_share_link(&open).await.unwrap().unwrap().resource_id, "doc_1");
    let row = access.validate_share_link(&protected).await.unwrap().unwrap();
    assert!(row.secret.unwrap().starts_with("$argon2id$"));
    assert!(access.share_link(&protected).await.unwrap().unwrap().has_password);
    assert!(!access.share_link(&open).await.unwrap().unwrap().has_password);

    let on_first = Some(("doc_1", &strings(&[DOCUMENT])[..]));
    assert_eq!(access.share_links(on_first).await.unwrap().len(), 1);
    assert_eq!(access.share_links(None).await.unwrap().len(), 2);
    access.touch_share_link(&open).await.unwrap();
    assert_eq!(access.share_link(&open).await.unwrap().unwrap().last_used_at, Some(START));

    assert!(access.revoke_share_link(&open).await.unwrap());
    assert!(access.validate_share_link(&open).await.unwrap().is_none());
    space.advance(HOUR + 1);
    assert!(access.validate_share_link(&protected).await.unwrap().is_none());
    assert!(!access.revoke_share_link("share_missing").await.unwrap());
}

#[tokio::test]
async fn lists_may_be_longer_than_a_statement_has_parameters() {
    let space = TestSpace::new().await;
    let many = |prefix: &str| (0..150).map(|i| format!("{prefix}_{i}")).collect::<Vec<_>>();
    let (groups, users, id) = (many("group"), many("user"), space.document("page").await);
    let access = space.access();
    access.grant(DOCUMENT, &id, &group("group_149"), "viewer").await.unwrap();
    access.grant(FEATURE, "ai", &group("group_149"), "use").await.unwrap();
    let mut ids = many("doc");
    ids.push(id.clone());
    assert_eq!(access.live_grants(DOCUMENT, &ids, "bob", &groups).await.unwrap().len(), 1);
    assert_eq!(access.levels(DOCUMENT, "bob", &groups).await.unwrap(), [(id.clone(), "viewer".to_owned())]);
    assert_eq!(access.of_user("bob", &groups, Some(DOCUMENT)).await.unwrap().len(), 1);
    assert!(access.resource_scoped_grant("bob", &groups).await.unwrap().is_some());
    assert!(access.feature_grants("ai", "bob", &groups).await.unwrap().group.is_some());
    assert!(space.documents().descendant_ids(&ids).await.unwrap().contains(&id));

    let properties: serde_json::Map<_, _> = many("key").into_iter().map(|key| (key, json!("x"))).collect();
    let options = CreateDocumentOptions { properties: Some(object(properties.into())), ..Default::default() };
    space.document_with("wide", options).await;
    assert!(space.properties().list(None).await.unwrap().len() >= 150);

    let revisions: Vec<i64> = (0..150).collect();
    space.documents().set_readonly(&id, true, Some(&revisions)).await.unwrap();
    space.comments().archive_many(&ids).await.unwrap();
    let event = EmailNotificationInit {
        kind: EmailNotificationKind::CommentMention,
        source_id: "comment_1".into(),
        document_id: id.clone(),
        published_revision: None,
        previous_published_revision: None,
        actor_id: "user_1".into(),
    };
    assert_eq!(space.emails().enqueue(&event, &users).await.unwrap(), 150);
    assert!(space.emails().muted_users(&users, Some(&id)).await.unwrap().is_empty());
}
