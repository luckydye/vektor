//! Every operation of `SpaceHandle`, one module per domain, against a real database and blob store.

use std::ops::Deref;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use serde_json::{Map, Value};
use tempfile::TempDir;
use vektor_core::acl::actor::Actor;
use vektor_core::blob::{list_all_files, LocalBlobStore};
use vektor_core::db::{create_id, IdType, NoopSink};
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::platform::locator::LocalSpaces;
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::Platform;
use vektor_core::space::SpaceHandle;
use vektor_core::time::Clock;

mod access;
mod ai;
mod audit;
mod canvases;
mod categories;
mod chat;
mod comments;
mod documents;
mod emails;
mod extensions;
mod files;
mod integrations;
mod preferences;
mod properties;
mod revisions;
mod runners;
mod runs;
mod schedules;
mod search;
mod secrets;
mod series;

/// Monday 2026-01-05, 12:00 UTC, in seconds.
pub const START: i64 = 1_767_614_400;
pub const MINUTE: i64 = 60;
pub const HOUR: i64 = 60 * MINUTE;
pub const DAY: i64 = 24 * HOUR;

pub struct TestClock(pub AtomicI64);

impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// One space on disk, used as `user_1`, whose time only moves with `advance`.
pub struct TestSpace {
    pub handle: SpaceHandle,
    pub platform: Platform,
    pub clock: Arc<TestClock>,
    pub dir: TempDir,
}

impl Deref for TestSpace {
    type Target = SpaceHandle;

    fn deref(&self) -> &SpaceHandle {
        &self.handle
    }
}

impl TestSpace {
    pub async fn new() -> Self {
        Self::with_deps(deps()).await
    }

    pub async fn with_deps(deps: SpaceDeps) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let clock = Arc::new(TestClock(AtomicI64::new(START * 1000)));
        let platform = open_platform(&dir, &clock, deps);
        let id = create_id(IdType::Space);
        let location = LocalSpaces::new(dir.path().join("spaces")).location(&id).unwrap();
        let new = NewSpace { id: &id, name: "Team", slug: "team", ..Default::default() };
        platform.create_space(Actor::user("user_1"), &location, new).await.unwrap();
        let handle = platform.space(&id).await.unwrap().with_actor(Actor::user("user_1"));
        Self { handle, platform, clock, dir }
    }

    /// The same space as a new process sees it.
    pub async fn restart(self, deps: SpaceDeps) -> Self {
        let Self { handle, platform, clock, dir } = self;
        let id = handle.id().to_owned();
        drop((handle, platform));
        let platform = open_platform(&dir, &clock, deps);
        let handle = platform.space(&id).await.unwrap().with_actor(Actor::user("user_1"));
        Self { handle, platform, clock, dir }
    }

    pub fn as_user(&self, user_id: &str) -> SpaceHandle {
        self.handle.with_actor(Actor::user(user_id))
    }

    pub fn advance(&self, seconds: i64) {
        self.clock.0.fetch_add(seconds * 1000, Ordering::SeqCst);
    }

    /// Creates a document and returns its id.
    pub async fn document(&self, slug: &str) -> String {
        self.document_with(slug, CreateDocumentOptions::default()).await
    }

    pub async fn document_with(&self, slug: &str, options: CreateDocumentOptions) -> String {
        self.documents().create(slug, "", options).await.unwrap().meta.id
    }

    pub async fn blob_keys(&self, prefix: &str) -> Vec<String> {
        let files = list_all_files(self.platform.blobs.as_ref(), self.id(), Some(prefix.to_owned()));
        files.await.unwrap().into_iter().map(|file| file.key).collect()
    }

    pub fn blob_path(&self, key: &str) -> PathBuf {
        self.dir.path().join("blobs").join(self.id()).join(key)
    }
}

pub fn deps() -> SpaceDeps {
    let config = Config { auth_secret: Some("integration-test-secret".into()), ..Config::in_memory() };
    SpaceDeps::from_config(&config).unwrap()
}

pub fn open_platform(dir: &TempDir, clock: &Arc<TestClock>, deps: SpaceDeps) -> Platform {
    let platform = Platform::open_with(
        deps,
        Config { data_dir: Some(dir.path().to_string_lossy().into_owned()), ..Config::default() },
        Arc::new(LocalSpaces::new(dir.path().join("spaces"))),
        Arc::new(NoopSink),
        Arc::new(LocalBlobStore::new(dir.path().join("blobs"))),
        Arc::new(LocalBlobStore::new(dir.path().join("transforms"))),
    );
    platform.set_clock(clock.clone());
    platform
}

pub fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("not an object: {other}"),
    }
}

pub fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}
