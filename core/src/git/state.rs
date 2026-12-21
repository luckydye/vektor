use std::collections::BTreeMap;

use bytes::Bytes;
use serde::{Deserialize, Serialize};

use super::{GitRepos, DEFAULT_BRANCH};
use crate::blob::{ConditionalPut, PutCondition};
use crate::time::{iso_from_ms, now_ms};
use crate::{Error, Result};

const LOG_ENTRIES: usize = 50;

pub type Refs = BTreeMap<String, String>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefUpdate {
    pub name: String,
    pub from: Option<String>,
    pub to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub seq: u64,
    pub at: String,
    pub packs: Vec<String>,
    pub ref_updates: Vec<RefUpdate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoState {
    pub version: u32,
    pub document_id: String,
    pub default_branch: String,
    pub created_at: String,
    pub refs: Refs,
    pub packs: Vec<String>,
    pub seq: u64,
    pub log: Vec<LogEntry>,
}

#[derive(Debug, Clone)]
pub struct LoadedState {
    pub state: RepoState,
    pub etag: String,
}

pub(crate) fn repo_prefix(document_id: &str) -> String {
    format!("git/{document_id}")
}

fn state_path(document_id: &str) -> String {
    format!("{}/state.json", repo_prefix(document_id))
}

pub(crate) fn pack_path(document_id: &str, name: &str, extension: &str) -> String {
    format!("{}/pack/{name}.{extension}", repo_prefix(document_id))
}

impl RepoState {
    pub(crate) fn apply(&self, packs: &[String], ref_updates: &[RefUpdate]) -> RepoState {
        let mut next = self.clone();
        for update in ref_updates {
            match &update.to {
                Some(to) => next.refs.insert(update.name.clone(), to.clone()),
                None => next.refs.remove(&update.name),
            };
        }
        next.packs.extend_from_slice(packs);
        next.seq += 1;
        next.log.push(LogEntry {
            seq: next.seq,
            at: iso_from_ms(now_ms()),
            packs: packs.to_vec(),
            ref_updates: ref_updates.to_vec(),
        });
        let excess = next.log.len().saturating_sub(LOG_ENTRIES);
        next.log.drain(..excess);
        next
    }

    pub(crate) fn conflicts_with(&self, updates: &[RefUpdate]) -> bool {
        updates.iter().any(|update| self.refs.get(&update.name) != update.from.as_ref())
    }
}

impl GitRepos {
    pub(crate) async fn read_state(
        &self,
        space_id: &str,
        document_id: &str,
    ) -> Result<Option<LoadedState>> {
        let key = state_path(document_id);
        // The etag is taken before the body: a write in between makes the next swap fail, not succeed on stale refs.
        let Some(info) = self.blobs.stat(space_id, &key).await? else { return Ok(None) };
        let Some(body) = self.blobs.read(space_id, &key).await? else { return Ok(None) };
        Ok(Some(LoadedState { state: serde_json::from_slice(&body)?, etag: info.etag }))
    }

    /// Creates the state of a new repository. The caller holds the repository lock.
    pub(crate) async fn ensure_state(
        &self,
        space_id: &str,
        document_id: &str,
    ) -> Result<LoadedState> {
        if let Some(existing) = self.read_state(space_id, document_id).await? {
            return Ok(existing);
        }
        let state = RepoState {
            version: 1,
            document_id: document_id.to_owned(),
            default_branch: DEFAULT_BRANCH.to_owned(),
            created_at: iso_from_ms(now_ms()),
            refs: Refs::new(),
            packs: Vec::new(),
            seq: 0,
            log: Vec::new(),
        };
        if let Some(etag) =
            self.swap_state(space_id, document_id, &state, PutCondition::IfNoneMatch).await?
        {
            return Ok(LoadedState { state, etag });
        }
        self.read_state(space_id, document_id).await?.ok_or_else(|| {
            Error::Conflict(format!("repository state of {document_id} vanished while it was read"))
        })
    }

    /// Returns the new etag, or `None` when another writer got there first.
    pub(crate) async fn swap_state(
        &self,
        space_id: &str,
        document_id: &str,
        state: &RepoState,
        condition: PutCondition,
    ) -> Result<Option<String>> {
        let body = Bytes::from(serde_json::to_vec_pretty(state)?);
        let written = self
            .blobs
            .put_conditional(space_id, &state_path(document_id), body, condition)
            .await?;
        Ok(match written {
            ConditionalPut::Stored { etag } => Some(etag),
            ConditionalPut::Conflict => None,
        })
    }
}
