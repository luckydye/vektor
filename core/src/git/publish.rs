use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use tokio::fs::File;

use super::cache::{local_pack_names, pack_dir, write_marker, Checkout};
use super::http_backend::{ServiceRequest, ServiceResponse};
use super::run::git;
use super::state::{pack_path, repo_prefix, LoadedState, RefUpdate, Refs};
use super::GitRepos;
use crate::blob::{
    bytes_stream, collect_stream, file_stream, list_all_files, ByteStream, PutCondition,
};
use crate::db::SpaceChange;
use crate::Result;

const REPACK_THRESHOLD: usize = 12;

const ORPHAN_GRACE: Duration = Duration::from_secs(60);

const COMMIT_ATTEMPTS: usize = 5;

pub struct Received {
    pub response: ServiceResponse,
    /// False when another push moved the same refs first; nothing was stored.
    pub published: bool,
}

pub(crate) async fn read_refs(dir: &Path) -> Result<Refs> {
    let output = git(dir, &["for-each-ref", "--format=%(objectname) %(refname)"], None).await?;
    Ok(output
        .lines()
        .filter_map(|line| line.split_once(' '))
        .map(|(oid, name)| (name.to_owned(), oid.to_owned()))
        .collect())
}

fn diff_refs(before: &Refs, after: &Refs) -> Vec<RefUpdate> {
    let names: BTreeSet<&String> = before.keys().chain(after.keys()).collect();
    names
        .into_iter()
        .filter(|name| before.get(*name) != after.get(*name))
        .map(|name| RefUpdate {
            name: name.clone(),
            from: before.get(name).cloned(),
            to: after.get(name).cloned(),
        })
        .collect()
}

impl GitRepos {
    /// Runs a push and publishes what it changed.
    pub async fn receive(
        &self,
        space_id: &str,
        document_id: &str,
        request: ServiceRequest,
        body: Option<ByteStream>,
    ) -> Result<Received> {
        let lock = self.lock_for(space_id, document_id);
        let _guard = lock.lock().await;
        let checkout = self.refresh(space_id, document_id).await?;
        let before = read_refs(&checkout.dir).await?;

        let received = async {
            let response = self.run_backend(&checkout.dir, request, body).await?;
            let report = collect_stream(response.body).await?;
            let published = self.publish(space_id, document_id, &checkout, &before).await?;
            Ok(Received {
                response: ServiceResponse { body: bytes_stream(report), ..response },
                published,
            })
        }
        .await;
        self.settle(space_id, document_id, received, |received| received.published).await
    }

    /// Drops the local repository when its refs were not published, so they are never served.
    pub(crate) async fn settle<T>(
        &self,
        space_id: &str,
        document_id: &str,
        outcome: Result<T>,
        published: impl Fn(&T) -> bool,
    ) -> Result<T> {
        if outcome.as_ref().is_ok_and(published) {
            return outcome;
        }
        let dropped = self.invalidate(space_id, document_id).await;
        let value = outcome?;
        dropped?;
        Ok(value)
    }

    /// Stores the new packs and swaps the refs in; false when another writer moved them first.
    pub(crate) async fn publish(
        &self,
        space_id: &str,
        document_id: &str,
        checkout: &Checkout,
        before: &Refs,
    ) -> Result<bool> {
        let dir = &checkout.dir;
        let updates = diff_refs(before, &read_refs(dir).await?);
        if updates.is_empty() {
            return Ok(true);
        }

        let mut packs = local_pack_names(dir).await?;
        packs.retain(|name| !checkout.loaded.state.packs.contains(name));
        self.upload_packs(space_id, document_id, dir, &packs).await?;

        let Some(committed) =
            self.commit_refs(space_id, document_id, &checkout.loaded, &packs, &updates).await?
        else {
            return Ok(false);
        };
        // Refs merged in from another writer are not in this repository yet, so it stays marked stale.
        let is_current = committed.state.seq == checkout.loaded.state.seq + 1;
        if is_current {
            write_marker(dir, &committed.etag).await?;
        }

        self.sink.publish(
            space_id,
            &[SpaceChange::GitRefs { document_id: document_id.to_owned(), refs: updates }],
        );

        if is_current && committed.state.packs.len() > REPACK_THRESHOLD {
            // The push is durable by now; a failed repack only costs the local copy.
            if let Err(error) = self.repack(space_id, document_id, dir, &committed).await {
                eprintln!("warn: failed to repack repository {document_id}: {error}");
                self.invalidate(space_id, document_id).await?;
            }
        }
        Ok(true)
    }

    async fn upload_packs(
        &self,
        space_id: &str,
        document_id: &str,
        dir: &Path,
        names: &[String],
    ) -> Result<()> {
        for name in names {
            for extension in ["pack", "idx"] {
                let file = File::open(pack_dir(dir).join(format!("{name}.{extension}"))).await?;
                self.blobs
                    .put_stream(
                        space_id,
                        &pack_path(document_id, name, extension),
                        file_stream(file, u64::MAX),
                    )
                    .await?;
            }
        }
        Ok(())
    }

    async fn commit_refs(
        &self,
        space_id: &str,
        document_id: &str,
        loaded: &LoadedState,
        packs: &[String],
        updates: &[RefUpdate],
    ) -> Result<Option<LoadedState>> {
        let mut current = loaded.clone();
        for _ in 0..COMMIT_ATTEMPTS {
            if current.state.conflicts_with(updates) {
                return Ok(None);
            }
            let state = current.state.apply(packs, updates);
            let condition = PutCondition::IfMatch(current.etag);
            if let Some(etag) = self.swap_state(space_id, document_id, &state, condition).await? {
                return Ok(Some(LoadedState { state, etag }));
            }
            match self.read_state(space_id, document_id).await? {
                Some(reread) => current = reread,
                None => return Ok(None),
            }
        }
        Ok(None)
    }

    async fn repack(
        &self,
        space_id: &str,
        document_id: &str,
        dir: &Path,
        loaded: &LoadedState,
    ) -> Result<()> {
        // Packs replaced below stay until the next repack, for clones still downloading them.
        self.sweep_packs(space_id, document_id, &loaded.state.packs).await?;
        git(dir, &["repack", "-a", "-d", "-q"], None).await?;
        let names = local_pack_names(dir).await?;
        let added: Vec<String> =
            names.iter().filter(|name| !loaded.state.packs.contains(name)).cloned().collect();
        self.upload_packs(space_id, document_id, dir, &added).await?;

        let mut next = loaded.state.clone();
        next.packs = names;
        let condition = PutCondition::IfMatch(loaded.etag.clone());
        let Some(etag) = self.swap_state(space_id, document_id, &next, condition).await? else {
            // Another writer published first; the next refresh merges its packs with the local one.
            return Ok(());
        };
        write_marker(dir, &etag).await
    }

    /// Deletes packs an earlier repack replaced. The age limit spares packs another writer has yet to commit.
    async fn sweep_packs(&self, space_id: &str, document_id: &str, live: &[String]) -> Result<()> {
        let prefix = format!("{}/pack/", repo_prefix(document_id));
        for file in list_all_files(self.blobs.as_ref(), space_id, Some(prefix)).await? {
            let is_live = file
                .key
                .rsplit('/')
                .next()
                .and_then(|name| name.split('.').next())
                .is_some_and(|name| live.iter().any(|pack| pack == name));
            let is_old = file.updated_at.elapsed().is_ok_and(|age| age > ORPHAN_GRACE);
            if !is_live && is_old {
                self.blobs.delete(space_id, &file.key).await?;
            }
        }
        Ok(())
    }
}
