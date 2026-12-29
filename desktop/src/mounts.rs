//! Vektor spaces mounted as volumes through lfs, whose NFS server runs inside this process.
//!
//! App-wide rather than per window: a live mount must outlive any window, and be unmounted
//! before the process exits, or every access to it hangs.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures::{StreamExt, channel::mpsc};
use gpui::{App, Global};
use lfs::client::local::LocalMount;
use lfs::fs::vektor::VektorSpace;
use serde::{Deserialize, Serialize};

use crate::hosts::{Hosts, is_local};
use crate::{keychain, local};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountConfig {
    pub origin: String,
    pub space_id: String,
    pub space_slug: String,
    pub writable: bool,
    /// The access token minted for this mount, revoked when the mount is removed.
    pub token_id: Option<String>,
}

/// A token of a removed mount, kept until the web UI confirms it deleted it on the server.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Revocation {
    pub origin: String,
    pub token_id: String,
}

#[derive(Clone, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum MountStatus {
    Mounting,
    Mounted {
        path: String,
        /// Why the last unmount did not go through, e.g. a file is still open.
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Unmounting,
    /// No access token is stored for this space yet; the web UI mints one.
    NeedsCredentials,
    Failed {
        error: String,
    },
}

/// The `vektor-app:mounts` event's payload.
#[derive(Serialize)]
pub struct MountsPayload {
    pub mounts: Vec<MountState>,
    /// Token ids the web UI should delete, then confirm with `tokenRevoked`.
    pub revoke: Vec<String>,
    /// A failure that belongs to no mount anymore, e.g. cleaning up a removed one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What the web UI sees of a mount.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MountState {
    pub space_id: String,
    pub space_slug: String,
    pub writable: bool,
    #[serde(flatten)]
    pub status: MountStatus,
}

pub struct Entry {
    pub config: MountConfig,
    pub status: MountStatus,
}

/// Outcomes of work done on the tokio runtime, applied back on the main thread.
pub enum MountResult {
    Mounted(String, String),
    NeedsCredentials(String),
    Failed(String, String),
    Unmounted(String),
    UnmountFailed(String, String, String),
    /// The mount is gone, but its keychain item could not be deleted.
    CleanupFailed(String, String),
}

pub struct Mounts {
    pub runtime: tokio::runtime::Runtime,
    /// Saved mounts whose host has not been there yet: the server on this Mac before it runs, or
    /// one this build does not know.
    pub dormant: Vec<MountConfig>,
    /// By space id.
    pub entries: BTreeMap<String, Entry>,
    /// Live mounts by space id. Tasks register a mount here before reporting it, so quitting
    /// finds every mount even when its result has not been applied yet.
    pub live: Arc<Mutex<HashMap<String, LocalMount>>>,
    /// Across all hosts; a page is only offered its own.
    pub revocations: Vec<Revocation>,
    /// See [`MountsPayload::error`]; cleared by the next mount.
    pub error: Option<String>,
    /// Mount and unmount work in flight, which quitting waits for.
    pub tasks: Vec<tokio::task::JoinHandle<()>>,
    pub results: mpsc::UnboundedSender<MountResult>,
}

impl Global for Mounts {}

pub fn support_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").expect("HOME is not set"))
        .join("Library/Application Support/Vektor")
}

fn config_path() -> PathBuf {
    support_dir().join("mounts.json")
}

fn revocations_path() -> PathBuf {
    support_dir().join("revocations.json")
}

pub fn mountpoint(config: &MountConfig) -> PathBuf {
    PathBuf::from(std::env::var("HOME").expect("HOME is not set"))
        .join("Vektor")
        .join(&config.space_slug)
}

/// `vektor://` for HTTPS, `vektor+http://` spelled out for plain HTTP.
fn volume_location(config: &MountConfig) -> String {
    let (scheme, authority) = config
        .origin
        .split_once("://")
        .expect("origin has a scheme");
    let scheme = match scheme {
        "https" => "vektor",
        "http" => "vektor+http",
        scheme => panic!("unsupported host scheme {scheme}"),
    };
    format!("{scheme}://{authority}/{}", config.space_slug)
}

/// Slugs and ids name folders, URLs and keychain items, so anything beyond this charset is refused.
pub fn is_plain_name(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn load<T: serde::de::DeserializeOwned + Default>(path: PathBuf) -> T {
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .unwrap_or_else(|e| panic!("{} is corrupt: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => T::default(),
        Err(e) => panic!("could not read {}: {e}", path.display()),
    }
}

pub fn write(path: PathBuf, value: &impl Serialize) {
    std::fs::create_dir_all(support_dir()).expect("could not create the support directory");
    std::fs::write(
        &path,
        serde_json::to_vec_pretty(value).expect("state serializes"),
    )
    .unwrap_or_else(|e| panic!("could not write {}: {e}", path.display()));
}

/// Needs the hosts and the local server, which is started when a space of it is mounted.
pub fn init(cx: &mut App) {
    let (results, mut receiver) = mpsc::unbounded();
    let mut mounts = Mounts {
        runtime: tokio::runtime::Runtime::new().expect("failed to start tokio runtime"),
        dormant: load(config_path()),
        entries: BTreeMap::new(),
        live: Arc::default(),
        revocations: load(revocations_path()),
        error: None,
        tasks: Vec::new(),
        results,
    };
    for origin in cx.global::<Hosts>().all() {
        if !is_local(&origin) {
            mounts.restore(&origin);
        }
    }
    let needs_local = mounts.dormant.iter().any(|config| is_local(&config.origin));
    cx.set_global(mounts);
    if needs_local {
        local::start(cx);
    }

    cx.spawn(async move |cx| {
        while let Some(result) = receiver.next().await {
            cx.update_global::<Mounts, _>(|mounts, _| mounts.apply(result));
        }
    })
    .detach();

    cx.on_app_quit(|cx| {
        // gpui gives quit handlers only a moment, too little to flush writes, so this blocks.
        cx.global_mut::<Mounts>().unmount_all();
        async {}
    })
    .detach();
}

impl Mounts {
    /// Mounts what was mounted from this host when the app last ran.
    pub fn restore(&mut self, origin: &str) {
        let (restored, dormant) = std::mem::take(&mut self.dormant)
            .into_iter()
            .partition::<Vec<_>, _>(|config| config.origin == origin);
        // Mounting saves the list, so it has to be whole while some are still to come.
        self.dormant = dormant;
        for config in &restored {
            self.insert(config.clone());
        }
        for config in restored {
            self.mount(config, None);
        }
    }

    pub fn insert(&mut self, config: MountConfig) {
        self.entries.insert(
            config.space_id.clone(),
            Entry {
                config,
                status: MountStatus::NeedsCredentials,
            },
        );
    }

    /// Whether the space is mounted from this host, so that no other host's page manages it.
    pub fn owns(&self, origin: &str, space_id: &str) -> bool {
        self.entries
            .get(space_id)
            .is_some_and(|entry| entry.config.origin == origin)
    }

    pub fn unmount_host(&mut self, origin: &str) {
        let space_ids: Vec<String> = self
            .entries
            .values()
            .filter(|entry| entry.config.origin == origin)
            .map(|entry| entry.config.space_id.clone())
            .collect();
        for space_id in space_ids {
            self.unmount(&space_id);
        }
    }

    /// `token` is stored in the keychain first when given; otherwise the stored one is used.
    pub fn mount(&mut self, mut config: MountConfig, token: Option<String>) {
        assert!(is_plain_name(&config.space_id) && is_plain_name(&config.space_slug));
        if self.is_busy(&config.space_id) {
            return;
        }
        self.error = None;
        let folder_taken = self.entries.values().any(|entry| {
            entry.config.space_id != config.space_id && entry.config.space_slug == config.space_slug
        });
        if folder_taken {
            self.error = Some(format!(
                "Another host's space is already mounted at {}",
                mountpoint(&config).display()
            ));
            return;
        }
        if let Some(previous) = self.entries.get(&config.space_id) {
            let previous = previous.config.token_id.clone();
            if token.is_none() {
                // Still mounting with the stored token, whose id is only known from before.
                config.token_id = previous;
            } else if previous != config.token_id {
                // A new token replaces the one minted earlier for this space.
                self.revoke(&config.origin, previous);
            }
        }
        let space_id = config.space_id.clone();
        let account = keychain::account(&config.origin, &space_id);
        let location = volume_location(&config);
        let state = lfs::fs::state_dir(&support_dir().join("lfs"), &location);
        let mountpoint = mountpoint(&config);
        let writable = config.writable;
        let results = self.results.clone();
        let live = self.live.clone();

        self.entries.insert(
            space_id.clone(),
            Entry {
                config,
                status: MountStatus::Mounting,
            },
        );
        self.save();

        self.spawn(async move {
            let result = async {
                if let Some(token) = token {
                    keychain::store(&account, &token)?;
                }
                let Some(token) = keychain::read(&account)? else {
                    return Ok(None);
                };
                let volume = VektorSpace::open(&location, &state, writable, Some(token))
                    .await
                    .map_err(|e| e.to_string())?;
                LocalMount::start(volume, &mountpoint, 0)
                    .await
                    .map(Some)
                    .map_err(|e| e.to_string())
            }
            .await;
            let _ = results.unbounded_send(match result {
                Ok(Some(mount)) => {
                    let path = mount.mountpoint.display().to_string();
                    live.lock().unwrap().insert(space_id.clone(), mount);
                    MountResult::Mounted(space_id, path)
                }
                Ok(None) => MountResult::NeedsCredentials(space_id),
                Err(error) => MountResult::Failed(space_id, error),
            });
        });
    }

    /// Stops remembering the space too, so it is not restored on the next launch.
    pub fn unmount(&mut self, space_id: &str) {
        let Some(mount) = self.live.lock().unwrap().remove(space_id) else {
            // Nothing is mounted (failed, or waiting for credentials); work in flight is left
            // to finish and can be unmounted then.
            if !self.is_busy(space_id) {
                self.remove(space_id);
            }
            return;
        };
        self.entries
            .get_mut(space_id)
            .expect("unknown space")
            .status = MountStatus::Unmounting;
        let space_id = space_id.to_string();
        let results = self.results.clone();
        let live = self.live.clone();
        self.spawn(async move {
            let result = match mount.unmount(false).await {
                Ok(()) => {
                    // Only removes the folder if it is empty, i.e. still the bare mountpoint.
                    let _ = std::fs::remove_dir(&mount.mountpoint);
                    match mount.shutdown().await {
                        Ok(()) => MountResult::Unmounted(space_id),
                        Err(e) => MountResult::Failed(space_id, e.to_string()),
                    }
                }
                // Still mounted and served, e.g. because a file is open.
                Err(e) => {
                    let path = mount.mountpoint.display().to_string();
                    live.lock().unwrap().insert(space_id.clone(), mount);
                    MountResult::UnmountFailed(space_id, path, e.to_string())
                }
            };
            let _ = results.unbounded_send(result);
        });
    }

    pub fn is_busy(&self, space_id: &str) -> bool {
        self.live.lock().unwrap().contains_key(space_id)
            || self.entries.get(space_id).is_some_and(|entry| {
                matches!(
                    entry.status,
                    MountStatus::Mounting | MountStatus::Unmounting
                )
            })
    }

    pub fn spawn(&mut self, task: impl Future<Output = ()> + Send + 'static) {
        self.tasks.retain(|task| !task.is_finished());
        self.tasks.push(self.runtime.spawn(task));
    }

    pub fn apply(&mut self, result: MountResult) {
        match result {
            MountResult::Mounted(space_id, path) => {
                self.entries
                    .get_mut(&space_id)
                    .expect("unknown space")
                    .status = MountStatus::Mounted { path, error: None };
            }
            MountResult::NeedsCredentials(space_id) => {
                self.entries
                    .get_mut(&space_id)
                    .expect("unknown space")
                    .status = MountStatus::NeedsCredentials;
            }
            MountResult::Failed(space_id, error) => {
                self.entries
                    .get_mut(&space_id)
                    .expect("unknown space")
                    .status = MountStatus::Failed { error };
            }
            MountResult::Unmounted(space_id) => self.remove(&space_id),
            MountResult::CleanupFailed(space_id, error) => {
                self.error = Some(format!("{space_id}: {error}"));
            }
            MountResult::UnmountFailed(space_id, path, error) => {
                self.entries
                    .get_mut(&space_id)
                    .expect("unknown space")
                    .status = MountStatus::Mounted {
                    path,
                    error: Some(error),
                };
            }
        }
    }

    /// Forced, because the server goes away with this process either way. Entries stay saved,
    /// so they come back on the next launch.
    pub fn unmount_all(&mut self) {
        let tasks = std::mem::take(&mut self.tasks);
        let live = self.live.clone();
        self.runtime.block_on(async {
            for task in tasks {
                let _ = task.await;
            }
            let mounts: Vec<LocalMount> = live.lock().unwrap().drain().map(|(_, m)| m).collect();
            for mount in mounts {
                if let Err(e) = mount.unmount(true).await {
                    eprintln!("unmounting {} failed: {e}", mount.mountpoint.display());
                }
                if let Err(e) = mount.shutdown().await {
                    eprintln!("flushing a mount failed: {e}");
                }
            }
        });
    }

    /// Forgets the space and cleans up its credentials: the keychain item now, the server-side
    /// token once the web UI gets to it.
    pub fn remove(&mut self, space_id: &str) {
        let Some(entry) = self.entries.remove(space_id) else {
            return;
        };
        self.save();
        self.revoke(&entry.config.origin, entry.config.token_id);
        let account = keychain::account(&entry.config.origin, space_id);
        let results = self.results.clone();
        let space_id = space_id.to_string();
        self.spawn(async move {
            if let Err(error) = keychain::delete(&account) {
                let _ = results.unbounded_send(MountResult::CleanupFailed(space_id, error));
            }
        });
    }

    pub fn revoke(&mut self, origin: &str, token_id: Option<String>) {
        if let Some(token_id) = token_id {
            self.revocations.push(Revocation {
                origin: origin.to_string(),
                token_id,
            });
            write(revocations_path(), &self.revocations);
        }
    }

    pub fn revoked(&mut self, origin: &str, token_id: &str) {
        self.revocations
            .retain(|r| !(r.origin == origin && r.token_id == token_id));
        write(revocations_path(), &self.revocations);
    }

    /// What a page of this host may know.
    pub fn payload(&self, origin: &str) -> MountsPayload {
        MountsPayload {
            mounts: self
                .entries
                .values()
                .filter(|entry| entry.config.origin == origin)
                .map(|entry| MountState {
                    space_id: entry.config.space_id.clone(),
                    space_slug: entry.config.space_slug.clone(),
                    writable: entry.config.writable,
                    status: entry.status.clone(),
                })
                .collect(),
            revoke: self
                .revocations
                .iter()
                .filter(|r| r.origin == origin)
                .map(|r| r.token_id.clone())
                .collect(),
            error: self.error.clone(),
        }
    }

    pub fn save(&self) {
        let mut configs = self.dormant.clone();
        configs.extend(self.entries.values().map(|entry| entry.config.clone()));
        write(config_path(), &configs);
    }
}
