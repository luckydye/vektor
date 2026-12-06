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

pub fn workflow_artifact_key(run_id: &str, kind: WorkflowArtifactKind) -> String {
    format!("artifacts/workflow/{}/{}.json", run_id, kind.as_str())
}

pub async fn write_workflow_artifact(
    s: &SpaceStore,
    run_id: &str,
    kind: WorkflowArtifactKind,
    value: &serde_json::Value,
) -> Result<WorkflowArtifact> {
    let key = workflow_artifact_key(run_id, kind);
    let body = Bytes::from(serde_json::to_vec(value)?);
    let url = s.blobs.put(&s.space_id, &key, body).await?;
    Ok(WorkflowArtifact { key, url })
}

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
