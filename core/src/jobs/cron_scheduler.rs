//! Firing of due workflow schedules: the decision half of
//! `server/src/jobs/cronScheduler.ts`.
//!
//! Not ported: the `SpaceWork` loop registration, the agent run
//! (`runAgentSchedule`, the VM/agent runtime), and the authorization of
//! property-trigger schedules (`assertTriggersEnabled` + `verifyAccess` for
//! `source_document_id`), which is the caller's decision. [`plan_scheduled_run`]
//! returns what to do; the caller checks, then calls
//! `workflow_runs::start_workflow_run` or the agent. Claiming due schedules and
//! the next due time are `workflow_schedules::claim_due_workflow_schedules` and
//! `workflow_schedules::next_workflow_schedule_at`.

use serde_json::{Map, Value};

use super::run_store::{get_latest_run_id_for_doc, get_run_for_read, RunStatus};
use crate::db::SpaceStore;
use crate::jobs::workflow_schedules::{parse_workflow_schedule_inputs, WorkflowSchedule};
use crate::{Error, Result};

/// What firing a claimed schedule means.
#[derive(Debug, Clone, PartialEq)]
pub enum ScheduledRun {
    /// Post `prompt` as `user_id`: into `session_id`, which they must still be
    /// allowed to post to (the caller's check), or into a new chat session of theirs.
    AgentPrompt { prompt: String, user_id: String, session_id: Option<String> },
    /// A recurring schedule's previous run is still pending or running; skip this fire.
    SkippedOverlap { document_id: String, run_id: String },
    /// Start the workflow. `source_document_id` is set for property-trigger
    /// schedules, whose creator the caller must still verify (editor access, triggers enabled).
    StartWorkflow {
        document_id: String,
        initiated_by_user_id: String,
        runtime_inputs: Map<String, Value>,
        source_document_id: Option<String>,
    },
}

/// Decide what a claimed schedule does. Errors when it has neither a workflow nor a prompt.
pub async fn plan_scheduled_run(s: &SpaceStore, schedule: &WorkflowSchedule) -> Result<ScheduledRun> {
    if let Some(prompt) = &schedule.prompt {
        return Ok(ScheduledRun::AgentPrompt {
            prompt: prompt.clone(),
            user_id: schedule.created_by.clone(),
            session_id: schedule.session_id.clone(),
        });
    }
    let document_id = schedule
        .document_id
        .clone()
        .ok_or_else(|| Error::other("Schedule has neither a workflow nor a prompt"))?;

    // Overlap guard: a slow-running workflow shouldn't stack concurrent runs from
    // later ticks. Recurring schedules only; each one-shot property trigger is
    // independent and must run even if another is in progress.
    let latest_run_id = if schedule.cron_expression.is_none() {
        None
    } else {
        get_latest_run_id_for_doc(s, &document_id).await?
    };
    if let Some(run_id) = latest_run_id {
        if let Some(latest) = get_run_for_read(s, &run_id).await? {
            if matches!(latest.status, RunStatus::Pending | RunStatus::Running) {
                return Ok(ScheduledRun::SkippedOverlap { document_id, run_id });
            }
        }
    }

    Ok(ScheduledRun::StartWorkflow {
        document_id,
        initiated_by_user_id: schedule.created_by.clone(),
        runtime_inputs: parse_workflow_schedule_inputs(schedule),
        source_document_id: schedule.source_document_id.clone(),
    })
}
