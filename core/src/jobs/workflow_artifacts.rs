//! Workflow data stored outside SQLite as JSON files. Port of
//! `server/src/jobs/workflowArtifacts.ts`.
//!
//! Workflow artifacts use their own storage namespace. They are not user
//! uploads, so they never appear in the uploads list or file search index.

use bytes::Bytes;
use serde::de::DeserializeOwned;

use crate::db::SpaceStore;
use crate::Result;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkflowArtifactKind {
    Result,
    Resume,
}

impl WorkflowArtifactKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WorkflowArtifactKind::Result => "result",
            WorkflowArtifactKind::Resume => "resume",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct WorkflowArtifact {
    pub key: String,
    pub url: String,
}

/// Artifact paths are derived from (run id, kind), so an artifact can be read
/// back without the run recording where it went.
pub fn workflow_artifact_key(run_id: &str, kind: WorkflowArtifactKind) -> String {
    format!("artifacts/workflow/{}/{}.json", run_id, kind.as_str())
}

/// Store workflow data as a JSON file under the space's blob store.
pub async fn write_workflow_artifact(
    s: &SpaceStore,
    run_id: &str,
    kind: WorkflowArtifactKind,
    value: &serde_json::Value,
) -> Result<WorkflowArtifact> {
    let key = workflow_artifact_key(run_id, kind);
    let body = Bytes::from(serde_json::to_vec(value)?);
    // The TS passes `application/json` as the content type; `BlobStore::put` has none.
    let url = s.blobs.put(&s.space_id, &key, body).await?;
    Ok(WorkflowArtifact { key, url })
}

/// The artifact at `key`, or `None` when it is missing or not valid JSON of type `T`.
pub async fn read_workflow_artifact<T: DeserializeOwned>(
    s: &SpaceStore,
    key: &str,
) -> Result<Option<T>> {
    let body = match s.blobs.read(&s.space_id, key).await? {
        Some(body) => body,
        None => return Ok(None),
    };
    Ok(serde_json::from_slice::<T>(&body).ok())
}

pub fn workflow_artifact_url(s: &SpaceStore, key: &str) -> String {
    s.blobs.url(&s.space_id, key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_derived_from_run_and_kind() {
        assert_eq!(
            workflow_artifact_key("doc_1", WorkflowArtifactKind::Result),
            "artifacts/workflow/doc_1/result.json"
        );
        assert_eq!(
            workflow_artifact_key("doc_1", WorkflowArtifactKind::Resume),
            "artifacts/workflow/doc_1/resume.json"
        );
    }
}
