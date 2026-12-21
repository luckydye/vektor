use vektor_core::space::oauth_integrations::OAuthIntegrationTokenSet;
use vektor_core::{params, Error};

use crate::{TestSpace, MINUTE, START};

fn tokens(access: &str, refresh: Option<&str>) -> OAuthIntegrationTokenSet {
    OAuthIntegrationTokenSet {
        access_token: access.into(),
        refresh_token: refresh.map(str::to_owned),
        expires_at: Some(START + MINUTE),
        scope: Some("repo".into()),
    }
}

async fn connect(space: &TestSpace, user: &str, provider: &str, account: &str) -> String {
    let set = tokens("access-1", Some("refresh-1"));
    let connection =
        space.integrations().upsert(user, provider, account, Some("ann"), None, None, &set).await.unwrap();
    connection.id
}

async fn credential(space: &TestSpace) -> (String, Option<String>) {
    let credential = space.integrations().credential("user_1", "gitlab").await.unwrap().unwrap();
    (credential.access_token, credential.refresh_token)
}

#[tokio::test]
async fn credentials_are_encrypted_and_survive_a_reconnect() {
    let space = TestSpace::new().await;
    let id = connect(&space, "user_1", "gitlab", "42").await;
    let stored = space
        .store()
        .db
        .query_one("SELECT access_token_ciphertext FROM oauth_integration", params![], |row| row.string(0))
        .await
        .unwrap();
    assert_ne!(stored, "access-1");
    assert_eq!(credential(&space).await, ("access-1".into(), Some("refresh-1".into())));

    let set = tokens("access-2", None);
    let again =
        space.integrations().upsert("user_1", "gitlab", "42", None, None, None, &set).await.unwrap();
    assert_eq!(again.id, id);
    assert_eq!(credential(&space).await, ("access-2".into(), Some("refresh-1".into())));
    space.integrations().update_tokens(&id, &tokens("access-3", None)).await.unwrap();
    assert_eq!(credential(&space).await, ("access-3".into(), None));

    assert!(space.integrations().delete("user_1", "gitlab").await.unwrap());
    assert!(!space.integrations().delete("user_1", "gitlab").await.unwrap());
    assert!(space.integrations().credential("user_1", "gitlab").await.unwrap().is_none());
}

#[tokio::test]
async fn an_external_account_leads_back_to_one_user() {
    let space = TestSpace::new().await;
    connect(&space, "user_1", "gitlab", "42").await;
    let integrations = space.integrations();
    let find = || integrations.by_external_account("gitlab", "42");
    assert_eq!(find().await.unwrap().unwrap().user_id, "user_1");
    assert!(space.integrations().by_external_account("github", "42").await.unwrap().is_none());
    connect(&space, "user_2", "gitlab", "42").await;
    assert!(matches!(find().await, Err(Error::Conflict(_))));
}

#[tokio::test]
async fn one_connection_at_a_time_provides_the_ai_model() {
    let space = TestSpace::new().await;
    connect(&space, "user_1", "openrouter", "1").await;
    connect(&space, "user_1", "gitlab", "2").await;
    space.integrations().set_ai_model("user_1", "openrouter", Some("large")).await.unwrap();
    space.integrations().set_ai_model("user_1", "gitlab", Some("small")).await.unwrap();
    let models: Vec<_> = space
        .integrations()
        .list("user_1")
        .await
        .unwrap()
        .into_iter()
        .filter_map(|connection| Some((connection.provider, connection.ai_model?)))
        .collect();
    assert_eq!(models, [("gitlab".to_owned(), "small".to_owned())]);
    space.integrations().set_ai_model("user_1", "gitlab", None).await.unwrap();
    assert_eq!(space.integrations().get("user_1", "gitlab").await.unwrap().unwrap().ai_model, None);
}

#[tokio::test]
async fn a_login_state_is_used_once_by_the_user_who_started_it() {
    let space = TestSpace::new().await;
    let start = |state: &'static str| {
        let space = &space;
        async move {
            space
                .integrations()
                .create_state("user_1", "gitlab", state, "verifier", Some("/home"), None, 600)
                .await
                .unwrap();
        }
    };
    let consume = |user: &'static str, state: &'static str| {
        let space = &space;
        async move { space.integrations().consume_state(user, "gitlab", state).await.unwrap() }
    };
    start("one").await;
    assert!(consume("user_2", "one").await.is_none());
    let state = consume("user_1", "one").await.unwrap();
    assert_eq!((state.code_verifier.as_str(), state.redirect_to.as_deref()), ("verifier", Some("/home")));
    assert!(consume("user_1", "one").await.is_none());

    start("two").await;
    start("three").await;
    assert!(consume("user_1", "two").await.is_none(), "a new login replaces the last one");
    space.advance(10 * MINUTE);
    assert!(consume("user_1", "three").await.is_none(), "it has expired");
}
