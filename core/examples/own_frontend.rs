//! A frontend that brings its own access rules: its own resource type, its own permission words
//! and its own upload URLs. The core stores the grants; this file decides what they mean.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::json;
use vektor_core::acl::actor::Actor;
use vektor_core::acl::store::AclGrantee;
use vektor_core::blob::LocalBlobStore;
use vektor_core::db::{ChangeSink, DocumentAction, SpaceChange};
use vektor_core::documents::revisions::CreateRevisionOptions;
use vektor_core::documents::store::{CreateDocumentOptions, ListDocumentsOptions};
use vektor_core::files::uploads::UploadUrls;
use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::platform::locator::{MemorySpaces, SpaceLocation};
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::Platform;
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

const SPACE: &str = "space_guild";
/// A resource type the core has never heard of.
const SHELF: &str = "shelf";

/// Where a frontend hangs its own live updates.
#[derive(Default)]
struct Feed(Mutex<Vec<SpaceChange>>);

impl ChangeSink for Feed {
    fn publish(&self, _space_id: &str, changes: &[SpaceChange]) {
        self.0.lock().expect("feed poisoned").extend_from_slice(changes);
    }
}

impl Feed {
    fn take(&self) -> Vec<SpaceChange> {
        std::mem::take(&mut *self.0.lock().expect("feed poisoned"))
    }
}

/// The policy: whoever `may-read` a shelf may read the documents filed on it.
struct Policy<'a> {
    space: &'a SpaceHandle,
}

impl Policy<'_> {
    async fn readable(&self, user: &str) -> Result<HashSet<String>> {
        let mut ids = HashSet::new();
        for (shelf, permission) in self.space.access().levels(SHELF, user, &[]).await? {
            if permission != "may-read" {
                continue;
            }
            let filed = ListDocumentsOptions { limit: Some(100), ..Default::default() };
            for document in self.space.documents().list(filed).await?.documents {
                if document.properties.get("shelf").and_then(|v| v.as_str()) == Some(&shelf) {
                    ids.insert(document.id);
                }
            }
        }
        Ok(ids)
    }
}

async fn write(space: &SpaceHandle, title: &str, shelf: &str, html: &str) -> Result<String> {
    let properties = json!({ "title": title, "shelf": shelf }).as_object().cloned();
    let options = CreateDocumentOptions { properties, ..Default::default() };
    Ok(space.documents().create(title, html, options).await?.meta.id)
}

pub async fn run() -> Result<()> {
    let files = tempfile::tempdir()?;
    let feed = Arc::new(Feed::default());
    let deps = SpaceDeps {
        upload_urls: UploadUrls("https://files.guild.example/{space}/".to_owned()),
        ..Default::default()
    };
    let platform = Platform::open_with(
        deps,
        Config::in_memory(),
        Arc::new(MemorySpaces),
        feed.clone(),
        Arc::new(LocalBlobStore::new(files.path().join("uploads"))),
        Arc::new(LocalBlobStore::new(files.path().join("transforms"))),
    );
    let new = NewSpace { id: SPACE, name: "Guild", slug: "guild", ..Default::default() };
    platform.create_space(Actor::user("ann"), &SpaceLocation::Memory, new).await?;
    let space = platform.space(SPACE).await?.with_actor(Actor::user("ann"));
    assert!(space.access().all().await?.is_empty(), "nobody gets a grant the frontend did not ask for");

    // Writes are safe without the frontend doing anything.
    let rocket =
        write(&space, "rocket", "physics", "<p>rocket fuel<script>alert(1)</script></p>").await?;
    let recipe = write(&space, "recipe", "kitchen", "<p>rocket salad</p>").await?;
    assert_eq!(space.documents().content(&rocket).await?.as_deref(), Some("<p>rocket fuel</p>"));

    // The frontend's own resource type and permission word, read back by its own policy.
    space.access().grant(SHELF, "kitchen", &AclGrantee::user("bob"), "may-read").await?;
    let readable = Policy { space: &space }.readable("bob").await?;
    assert_eq!(readable, HashSet::from([recipe.clone()]));
    let listing = space
        .documents()
        .list(ListDocumentsOptions {
            limit: Some(10),
            readable: Some(readable.clone()),
            count_total: true,
            ..Default::default()
        })
        .await?;
    assert_eq!((listing.total, listing.documents[0].id.as_str()), (1, recipe.as_str()));

    for id in [&rocket, &recipe] {
        space.search().index_document(id).await?;
    }
    let readable: Vec<String> = readable.into_iter().collect();
    let everything = space.search().query(None, "rocket", &Default::default()).await?;
    let for_bob = space.search().query(Some(&readable), "rocket", &Default::default()).await?;
    assert_eq!((everything.results.len(), for_bob.results.len()), (2, 1));

    // Every committed write reaches the feed.
    feed.take();
    space.documents().update(&rocket, "<p>ion drive</p>", None, None).await?;
    assert!(feed.take().iter().any(|change| matches!(
        change,
        SpaceChange::Document { document_id, action: DocumentAction::Updated, content: true }
            if *document_id == rocket
    )));

    // A readonly document refuses new content, including a restored revision.
    let revision = space
        .revisions()
        .create(&rocket, "<p>ion drive</p>", CreateRevisionOptions::default())
        .await?;
    space.documents().set_readonly(&rocket, true, None).await?;
    let update = space.documents().update(&rocket, "<p>no</p>", None, None).await;
    assert!(matches!(update, Err(Error::Readonly(_))));
    let restore = space.revisions().restore(&rocket, revision.rev, None).await;
    assert!(matches!(restore, Err(Error::Readonly(_))));
    assert_eq!(space.documents().content(&rocket).await?.as_deref(), Some("<p>ion drive</p>"));
    Ok(())
}

#[tokio::main]
pub async fn main() -> Result<()> {
    run().await?;
    println!("own_frontend: ok");
    Ok(())
}
