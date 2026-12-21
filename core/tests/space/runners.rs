use serde_json::json;
use vektor_core::jobs::runners::NewSpaceRunner;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::params;

use crate::TestSpace;

fn runner(name: &str) -> NewSpaceRunner {
    NewSpaceRunner { name: name.into(), url: format!("https://{name}.example") }
}

#[tokio::test]
async fn a_runner_keeps_its_secret_encrypted() {
    let space = TestSpace::new().await;
    let b = space.runners().create(runner("b")).await.unwrap();
    let a = space.runners().create(runner("a")).await.unwrap();
    assert_ne!(a.secret, b.secret);

    let listed = space.runners().list().await.unwrap();
    assert_eq!(listed, [a.runner.clone(), b.runner.clone()]);
    let with_secrets = space.runners().list_with_secrets().await.unwrap();
    assert!(with_secrets.contains(&a) && with_secrets.contains(&b));
    let stored = space
        .store()
        .db
        .query_all("SELECT ciphertext FROM runner", params![], |row| row.string(0))
        .await
        .unwrap();
    assert!(!stored.contains(&a.secret) && !stored.contains(&b.secret));
}

#[tokio::test]
async fn runners_describe_their_agents_and_can_be_removed() {
    let space = TestSpace::new().await;
    let id = space.runners().create(runner("mac")).await.unwrap().runner.id;
    assert!(space.runners().create(runner("mac")).await.is_err(), "names are unique");
    assert_eq!(space.runners().list().await.unwrap()[0].description, json!({ "agents": [] }));

    let description = json!({ "agents": [{ "name": "codex" }] });
    space.runners().set_description(&id, &description).await.unwrap();
    assert_eq!(space.runners().list().await.unwrap()[0].description, description);
    assert!(space.runners().delete(&id).await.unwrap());
    assert!(!space.runners().delete(&id).await.unwrap());
}

#[tokio::test]
async fn no_runner_is_created_without_an_encryption_key() {
    let space = TestSpace::with_deps(SpaceDeps::default()).await;
    assert!(space.runners().create(runner("mac")).await.is_err());
    assert!(space.runners().list().await.unwrap().is_empty());
}
