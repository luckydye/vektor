use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::{params, Error};

use crate::{TestSpace, MINUTE, START};

#[tokio::test]
async fn a_secret_is_stored_encrypted_and_read_back() {
    let space = TestSpace::new().await;
    space.secrets().set("API_KEY", "hunter2 ✓", Some("Billing")).await.unwrap();
    let stored = space
        .store()
        .db
        .query_one("SELECT ciphertext FROM space_secret", params![], |row| row.string(0))
        .await
        .unwrap();
    assert!(!stored.contains("hunter2"));
    assert_eq!(space.secrets().get("API_KEY").await.unwrap().unwrap().last_used_at, None);
    assert_eq!(space.secrets().value("API_KEY").await.unwrap().as_deref(), Some("hunter2 ✓"));
    assert_eq!(space.secrets().get("API_KEY").await.unwrap().unwrap().last_used_at, Some(START));

    let other = Config { auth_secret: Some("another-deployment".into()), ..Config::in_memory() };
    let space = space.restart(SpaceDeps::from_config(&other).unwrap()).await;
    assert!(space.secrets().value("API_KEY").await.is_err(), "another key cannot read it");
    let space = space.restart(SpaceDeps::default()).await;
    assert!(space.secrets().value("API_KEY").await.is_err());
}

#[tokio::test]
async fn setting_again_replaces_the_value_but_not_its_creator() {
    let space = TestSpace::new().await;
    space.secrets().set("b", "1", None).await.unwrap();
    space.secrets().set("a", "1", None).await.unwrap();
    space.advance(MINUTE);
    let updated = space.as_user("user_2").secrets().set("b", "2", Some("New")).await.unwrap();
    assert_eq!((updated.created_by.as_str(), updated.created_at), ("user_1", START));
    assert_eq!(updated.updated_at, START + MINUTE);
    assert_eq!(space.secrets().value("b").await.unwrap().as_deref(), Some("2"));
    let names: Vec<_> =
        space.secrets().list().await.unwrap().into_iter().map(|secret| secret.name).collect();
    assert_eq!(names, ["a", "b"]);

    assert!(space.secrets().delete("b").await.unwrap());
    assert!(!space.secrets().delete("b").await.unwrap());
    assert!(!space.secrets().has("b").await.unwrap());
    assert_eq!(space.secrets().value("b").await.unwrap(), None);
}

#[tokio::test]
async fn internal_names_are_reserved() {
    let space = TestSpace::new().await;
    for name in ["ext:token", "__internal"] {
        assert!(matches!(space.secrets().set(name, "x", None).await, Err(Error::Invalid(_))));
        assert!(!space.secrets().has(name).await.unwrap());
    }
}
