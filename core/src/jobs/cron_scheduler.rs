use serde_json::{Map, Value};

use super::run_store::{get_latest_run_id_for_doc, get_run_for_read, RunStatus};
use crate::acl::actor::Actor;
use crate::db::SpaceStore;
use crate::jobs::workflow_schedules::{parse_workflow_schedule_inputs, WorkflowSchedule};
use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq)]
pub enum ScheduledRun {
    AgentPrompt { prompt: String, actor: Actor, session_id: Option<String> },
    SkippedOverlap { document_id: String, run_id: String },
    StartWorkflow {
        document_id: String,
        actor: Actor,
        runtime_inputs: Map<String, Value>,
        source_document_id: Option<String>,
    },
}

pub async fn plan_scheduled_run(s: &SpaceStore, schedule: &WorkflowSchedule) -> Result<ScheduledRun> {
    if let Some(prompt) = &schedule.prompt {
        return Ok(ScheduledRun::AgentPrompt {
            prompt: prompt.clone(),
            actor: Actor::user(schedule.created_by.clone()),
            session_id: schedule.session_id.clone(),
        });
    }
    let document_id = schedule
        .document_id
        .clone()
        .ok_or_else(|| Error::other("Schedule has neither a workflow nor a prompt"))?;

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
        actor: Actor::user(schedule.created_by.clone()),
        runtime_inputs: parse_workflow_schedule_inputs(schedule),
        source_document_id: schedule.source_document_id.clone(),
    })
}
