use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::db::SpaceStore;
use crate::secrets::{decrypt_secret, encrypt_secret, EncryptedSecret};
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

#[derive(Serialize, Deserialize)]
struct SealedResumeState {
    v: u8,
    #[serde(flatten)]
    secret: EncryptedSecret,
}

fn resume_state_key(run_id: &str) -> String {
    format!("artifacts/workflow/{run_id}/resume.json")
}

pub(crate) async fn write_resume_state(
    s: &SpaceStore,
    run_id: &str,
    state: &Map<String, Value>,
) -> Result<()> {
    let secret = encrypt_secret(s.deps().secrets_key()?, &serde_json::to_string(state)?)?;
    let body = serde_json::to_vec(&SealedResumeState { v: 1, secret })?;
    s.blobs.put(&s.space_id, &resume_state_key(run_id), Bytes::from(body)).await
}

pub(crate) async fn read_resume_state(
    s: &SpaceStore,
    run_id: &str,
) -> Result<Option<Map<String, Value>>> {
    let Some(body) = s.blobs.read(&s.space_id, &resume_state_key(run_id)).await? else {
        return Ok(None);
    };
    let sealed: SealedResumeState = serde_json::from_slice(&body)?;
    let state = decrypt_secret(s.deps().secrets_key()?, &sealed.secret)?;
    Ok(Some(serde_json::from_str(&state)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_derived_from_the_run() {
        assert_eq!(workflow_artifact_key("doc_1"), "artifacts/workflow/doc_1/result.json");
    }
}
