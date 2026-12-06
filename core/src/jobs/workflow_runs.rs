//! Starting a workflow run. Port of the data half of `server/src/jobs/workflowRuns.ts`.
//!
//! The TS also executes the script in the background (`executeWorkflowScript`, the
//! VM). That is not part of this crate: [`start_workflow_run`] validates the
//! document, creates the run and returns the code, and the caller launches the
//! executor with it (fire and forget, errors recorded on the run).

use serde_json::{Map, Value};

use super::run_store::{create_run, RunLogSeries, RunStoreConfig};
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
    /// Prior run's step cache to resume from; matching steps replay instead of re-running.
    /// Not used here: it is for the executor (see [`StartedWorkflowRun`]).
    pub seed_cache: Option<WorkflowStepCache>,
    /// The runner to run on; see `JobRunContext.runner`. For the executor.
    pub runner: Option<String>,
}

/// A created run and what the executor needs to run it.
#[derive(Debug, Clone)]
pub struct StartedWorkflowRun {
    pub run_id: String,
    pub code: String,
    pub options: StartWorkflowRunOptions,
}

/// Creates a workflow run and returns its id with the script to execute.
///
/// `live_content` is the draft held by the collaborative room, if one is open
/// (`getLiveDocumentContent`); workflows always run the current draft, not a
/// published version. Errors: document missing, not a workflow, or an empty script.
pub(crate) async fn start_workflow_run(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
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
        series,
        config,
        document_id,
        &created_by,
        options.initiated_by_user_id.as_deref(),
        options.source_extension_id.as_deref(),
        options.runtime_inputs.as_ref().unwrap_or(&empty),
    )
    .await?;

    Ok(StartedWorkflowRun { run_id, code, options })
}
