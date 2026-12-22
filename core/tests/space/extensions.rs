use std::io::{Cursor, Write};

use serde_json::{json, Value};
use vektor_core::params;
use vektor_core::space::extensions::{CreateExtensionOptions, ExtensionSource};
use vektor_core::Error;

use crate::{TestSpace, MINUTE, START};

fn package(id: &str, routes: Value, jobs: Value) -> Vec<u8> {
    let manifest = json!({
        "id": id,
        "name": id,
        "version": "1.0.0",
        "entries": {},
        "routes": routes,
        "jobs": jobs,
    });
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    archive.start_file("manifest.json", zip::write::SimpleFileOptions::default()).unwrap();
    archive.write_all(manifest.to_string().as_bytes()).unwrap();
    archive.finish().unwrap().into_inner()
}

fn home() -> Vec<u8> {
    package("home", json!([{ "path": "home", "title": "Home" }]), json!([]))
}

fn job_provider(id: &str) -> Vec<u8> {
    package(id, json!([]), json!([{ "id": "sync" }]))
}

#[tokio::test]
async fn an_installed_extension_serves_its_package_and_routes() {
    let space = TestSpace::new().await;
    let options = CreateExtensionOptions {
        source: Some(ExtensionSource::Marketplace),
        source_ref: Some("home@1".into()),
        source_publisher: Some("vektor".into()),
    };
    let package = home();
    let installed = space.extensions().create("home", &package, &options).await.unwrap();
    assert_eq!((installed.source.as_str(), &installed.manifest["id"]), ("marketplace", &json!("home")));
    assert_eq!(space.extensions().get("home", false).await.unwrap(), Some(installed.clone()));
    assert!(space.extensions().package("home").await.unwrap().unwrap() == package);
    let (extension, route) = space.extensions().find_for_route("home").await.unwrap().unwrap();
    assert_eq!((extension, &route["title"]), (installed, &json!("Home")));
    assert!(space.extensions().find_for_route("unknown").await.unwrap().is_none());

    space.advance(MINUTE);
    let updated = space.extensions().update("home", &home(), &Default::default()).await.unwrap().unwrap();
    assert_eq!((updated.source_ref.as_deref(), updated.updated_at), (Some("home@1"), START + MINUTE));
    assert!(space.extensions().delete("home").await.unwrap());
    assert!(!space.extensions().delete("home").await.unwrap());
    assert!(space.extensions().update("home", &home(), &Default::default()).await.unwrap().is_none());
}

#[tokio::test]
async fn a_disabled_extension_is_hidden_unless_asked_for() {
    let space = TestSpace::new().await;
    space.extensions().create("home", &home(), &Default::default()).await.unwrap();
    assert!(!space.extensions().set_enabled("home", false).await.unwrap().unwrap().enabled);
    assert!(space.extensions().get("home", false).await.unwrap().is_none());
    assert!(space.extensions().get("home", true).await.unwrap().is_some());
    assert!(space.extensions().find_for_route("home").await.unwrap().is_none());
    assert!(space.extensions().list_with_errors(false).await.unwrap().0.is_empty());
    assert!(space.extensions().set_enabled("home", true).await.unwrap().unwrap().enabled);
    assert_eq!(space.extensions().list_with_errors(false).await.unwrap().0.len(), 1);
    assert!(space.extensions().set_enabled("missing", true).await.unwrap().is_none());
}

#[tokio::test]
async fn packages_that_do_not_fit_are_refused() {
    let space = TestSpace::new().await;
    for (id, package) in [("other", home()), ("home", b"not a zip".to_vec())] {
        let refused = space.extensions().create(id, &package, &Default::default()).await;
        assert!(matches!(refused, Err(Error::Invalid(_))));
    }
    space.extensions().create("first", &job_provider("first"), &Default::default()).await.unwrap();
    let taken = space.extensions().create("second", &job_provider("second"), &Default::default()).await;
    assert!(matches!(taken, Err(Error::Invalid(_))), "a job id belongs to one extension");
    assert!(space.extensions().update("first", &job_provider("first"), &Default::default()).await.is_ok());
}

#[tokio::test]
async fn an_unreadable_package_is_reported_next_to_the_others() {
    let space = TestSpace::new().await;
    for id in ["broken", "fine"] {
        space.extensions().create(id, &package(id, json!([]), json!([])), &Default::default()).await.unwrap();
    }
    let break_it = "UPDATE extension SET snapshot = ? WHERE id = 'broken'";
    space.store().db.execute(break_it, params![b"{".as_slice()]).await.unwrap();
    let (extensions, errors) = space.extensions().list_with_errors(true).await.unwrap();
    assert_eq!(extensions.into_iter().map(|extension| extension.id).collect::<Vec<_>>(), ["fine"]);
    assert_eq!(errors.into_iter().map(|error| error.id).collect::<Vec<_>>(), ["broken"]);
}

#[tokio::test]
async fn enabled_flags_stored_as_text_are_understood() {
    let space = TestSpace::new().await;
    let db = &space.store().db;
    db.execute("DROP TABLE extension", params![]).await.unwrap();
    db.execute(
        r#"CREATE TABLE extension (
          "id" TEXT PRIMARY KEY NOT NULL,
          "snapshot" BLOB NOT NULL,
          "enabled" TEXT NOT NULL DEFAULT 1,
          "source" TEXT NOT NULL DEFAULT 'upload',
          "source_ref" TEXT,
          "source_publisher" TEXT,
          "created_at" TEXT NOT NULL,
          "updated_at" TEXT NOT NULL,
          "created_by" TEXT NOT NULL
        )"#,
        params![],
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO extension (id, snapshot, enabled, source, created_at, updated_at, created_by) VALUES ('home', ?, '1.0', 'upload', '1792053612.0', '1795120875.0', 'user_1')",
        params![home()],
    )
    .await
    .unwrap();
    assert!(space.extensions().get("home", false).await.unwrap().is_some());
    db.execute("UPDATE extension SET enabled = '0.0'", params![]).await.unwrap();
    assert!(space.extensions().get("home", false).await.unwrap().is_none());
}
