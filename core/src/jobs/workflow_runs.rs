use serde_json::{Map, Value};

use super::run_store::create_run;
use super::workflow_step_cache::WorkflowStepCache;
use crate::db::SpaceStore;
use crate::documents::store::get_document_content;
use crate::params;
use crate::{Error, Result};

#[derive(Debug, Clone, Default)]
pub struct StartWorkflowRunOptions {
    pub initiated_by_user_id: Option<String>,
    pub source_extension_id: Option<String>,
    pub runtime_inputs: Option<Map<String, Value>>,
    pub seed_cache: Option<WorkflowStepCache>,
    pub runner: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StartedWorkflowRun {
    pub run_id: String,
    pub code: String,
    pub options: StartWorkflowRunOptions,
}

pub(crate) async fn start_workflow_run(
    s: &SpaceStore,
    document_id: &str,
    live_content: Option<String>,
    options: StartWorkflowRunOptions,
) -> Result<StartedWorkflowRun> {
    let doc = s
        .db
        .query_opt(
            "SELECT type, created_by FROM document WHERE id = ?",
            params![document_id],
            |r| Ok((r.opt_string(0)?, r.string(1)?)),
        )
        .await?;
    let Some((doc_type, created_by)) = doc else {
        return Err(Error::NotFound("Workflow document not found".to_owned()));
    };
    if doc_type.as_deref() != Some("workflow") {
        return Err(Error::invalid("Document type must be 'workflow'"));
    }

    let code = match live_content {
        Some(code) => code,
        None => get_document_content(s, document_id).await?.unwrap_or_default(),
    };
    if code.trim().is_empty() {
        return Err(Error::invalid("Workflow script is empty"));
    }

    let empty = Map::new();
    let run_id = create_run(
        s,
        document_id,
        &created_by,
        options.initiated_by_user_id.as_deref(),
        options.source_extension_id.as_deref(),
        options.runtime_inputs.as_ref().unwrap_or(&empty),
    )
    .await?;

    Ok(StartedWorkflowRun { run_id, code, options })
}
