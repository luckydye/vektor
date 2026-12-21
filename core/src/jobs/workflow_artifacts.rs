use bytes::Bytes;

use crate::db::SpaceStore;
use crate::Result;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct WorkflowArtifact {
    pub key: String,
    pub url: String,
}

pub fn workflow_artifact_key(run_id: &str) -> String {
    format!("artifacts/workflow/{run_id}/result.json")
}

pub(crate) async fn write_workflow_artifact(
    s: &SpaceStore,
    run_id: &str,
    value: &serde_json::Value,
) -> Result<WorkflowArtifact> {
    let key = workflow_artifact_key(run_id);
    let body = Bytes::from(serde_json::to_vec(value)?);
    s.blobs.put(&s.space_id, &key, body).await?;
    let url = s.deps().upload_urls.url(&s.space_id, &key);
    Ok(WorkflowArtifact { key, url })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_derived_from_the_run() {
        assert_eq!(workflow_artifact_key("doc_1"), "artifacts/workflow/doc_1/result.json");
    }
}
