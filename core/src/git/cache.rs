use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use tokio::fs;

use super::run::git;
use super::state::{pack_path, LoadedState};
use super::GitRepos;
use crate::blob::{is_safe_space_id, write_stream};
use crate::{Error, Result};

const MARKER: &str = ".vektor-state";

pub(crate) struct Checkout {
    pub(crate) dir: PathBuf,
    pub(crate) loaded: LoadedState,
}

async fn remove_dir(path: &Path) -> Result<()> {
    match fs::remove_dir_all(path).await {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

async fn read_marker(dir: &Path) -> Result<Option<String>> {
    match fs::read_to_string(dir.join(MARKER)).await {
        Ok(marker) => Ok(Some(marker)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub(crate) async fn write_marker(dir: &Path, etag: &str) -> Result<()> {
    Ok(fs::write(dir.join(MARKER), etag).await?)
}

async fn init_bare(dir: &Path, default_branch: &str) -> Result<()> {
    fs::create_dir_all(dir).await?;
    let branch = format!("--initial-branch={default_branch}");
    git(dir, &["init", "--quiet", "--bare", &branch], None).await?;
    git(dir, &["config", "receive.unpackLimit", "0"], None).await?;
    git(dir, &["config", "pack.writeReverseIndex", "false"], None).await?;
    git(dir, &["config", "gc.auto", "0"], None).await?;
    Ok(())
}

pub(crate) fn pack_dir(dir: &Path) -> PathBuf {
    dir.join("objects").join("pack")
}

pub(crate) async fn local_pack_names(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    let mut entries = fs::read_dir(pack_dir(dir)).await?;
    while let Some(entry) = entries.next_entry().await? {
        if let Some(name) = entry.file_name().to_string_lossy().strip_suffix(".pack") {
            names.push(name.to_owned());
        }
    }
    names.sort();
    Ok(names)
}

async fn write_refs(dir: &Path, loaded: &LoadedState) -> Result<()> {
    let mut packed = String::from("# pack-refs with: peeled\n");
    for (name, oid) in &loaded.state.refs {
        packed.push_str(&format!("{oid} {name}\n"));
    }
    fs::write(dir.join("packed-refs"), packed).await?;
    remove_dir(&dir.join("refs")).await?;
    fs::create_dir_all(dir.join("refs").join("heads")).await?;
    fs::write(dir.join("HEAD"), format!("ref: refs/heads/{}\n", loaded.state.default_branch))
        .await?;
    Ok(())
}

impl GitRepos {
    pub(crate) fn cache_path(&self, space_id: &str, document_id: &str) -> Result<PathBuf> {
        if !is_safe_space_id(space_id) || !is_safe_space_id(document_id) {
            return Err(Error::OutsideSpace(document_id.to_owned()));
        }
        Ok(self.cache_root.join(space_id).join(format!("{document_id}.git")))
    }

    /// Opens the local repository for reading, bringing it up to date when it is stale.
    pub(crate) async fn open(&self, space_id: &str, document_id: &str) -> Result<Checkout> {
        let dir = self.cache_path(space_id, document_id)?;
        if let Some(loaded) = self.read_state(space_id, document_id).await? {
            if read_marker(&dir).await?.as_deref() == Some(loaded.etag.as_str()) {
                return Ok(Checkout { dir, loaded });
            }
        }
        let lock = self.lock_for(space_id, document_id);
        let _guard = lock.lock().await;
        self.refresh(space_id, document_id).await
    }

    /// Brings the local repository up to date. The caller holds the repository lock.
    pub(crate) async fn refresh(&self, space_id: &str, document_id: &str) -> Result<Checkout> {
        let dir = self.cache_path(space_id, document_id)?;
        let loaded = self.ensure_state(space_id, document_id).await?;
        let marker = read_marker(&dir).await?;
        if marker.as_deref() == Some(loaded.etag.as_str()) {
            return Ok(Checkout { dir, loaded });
        }
        if marker.is_none() {
            remove_dir(&dir).await?;
            init_bare(&dir, &loaded.state.default_branch).await?;
        }

        let present = local_pack_names(&dir).await?;
        for name in loaded.state.packs.iter().filter(|name| !present.contains(name)) {
            self.download_pack(space_id, document_id, &dir, name).await?;
        }
        write_refs(&dir, &loaded).await?;
        write_marker(&dir, &loaded.etag).await?;
        Ok(Checkout { dir, loaded })
    }

    /// The `.pack` lands last and by rename, so a pack that is present is complete.
    async fn download_pack(
        &self,
        space_id: &str,
        document_id: &str,
        dir: &Path,
        name: &str,
    ) -> Result<()> {
        for extension in ["idx", "pack"] {
            let key = pack_path(document_id, name, extension);
            let body = self
                .blobs
                .read_stream(space_id, &key, None)
                .await?
                .ok_or_else(|| Error::NotFound(key.clone()))?;
            let target = pack_dir(dir).join(format!("{name}.{extension}"));
            let partial = pack_dir(dir).join(format!("{name}.{extension}.partial"));
            write_stream(&partial, body).await?;
            fs::rename(&partial, &target).await?;
        }
        Ok(())
    }

    pub(crate) async fn invalidate(&self, space_id: &str, document_id: &str) -> Result<()> {
        remove_dir(&self.cache_path(space_id, document_id)?).await
    }
}
