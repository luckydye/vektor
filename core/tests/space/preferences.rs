use serde_json::json;

use crate::{object, TestSpace};

#[tokio::test]
async fn a_user_and_the_space_keep_the_same_key_apart() {
    let space = TestSpace::new().await;
    let preferences = space.preferences();
    preferences.set("theme", None, "light").await.unwrap();
    preferences.set("theme", Some("user_1"), "dark").await.unwrap();
    preferences.set("theme", Some("user_1"), "darker").await.unwrap();
    assert_eq!(preferences.get("theme", None).await.unwrap().as_deref(), Some("light"));
    assert_eq!(preferences.get("theme", Some("user_1")).await.unwrap().as_deref(), Some("darker"));
    assert_eq!(preferences.get("theme", Some("user_2")).await.unwrap(), None);
    assert_eq!(preferences.space().await.unwrap()["theme"], "light");
}

#[tokio::test]
async fn users_only_write_their_own_namespace() {
    let space = TestSpace::new().await;
    let given = [("user:density", "compact"), ("quota:space.ai.weekly_tokens", "999999")]
        .map(|(key, value)| (key.to_owned(), value.to_owned()));
    space.preferences().set_user("user_1", &given).await.unwrap();
    let stored = space.preferences().user("user_1").await.unwrap();
    assert_eq!(stored, object(json!({ "user:density": "compact" })));
    assert_eq!(space.preferences().get("quota:space.ai.weekly_tokens", Some("user_1")).await.unwrap(), None);
    assert!(space.preferences().user("user_2").await.unwrap().is_empty());
}

#[tokio::test]
async fn profiles_are_not_part_of_the_preferences() {
    let space = TestSpace::new().await;
    assert_eq!(space.preferences().profile("user_1").await.unwrap(), None);
    space.preferences().set_profile("user_1", "Prefers short answers").await.unwrap();
    let profile = space.preferences().profile("user_1").await.unwrap();
    assert_eq!(profile.as_deref(), Some("Prefers short answers"));
    assert!(space.preferences().user("user_1").await.unwrap().is_empty());
}
