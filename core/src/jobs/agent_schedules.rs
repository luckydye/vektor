//! Agent schedules: port of `server/src/db/space/agentSchedules.ts`.
//!
//! Rows of the workflow schedule table that carry a prompt instead of a
//! workflow document; the cron scheduler claims and fires both. Timestamps are
//! Unix seconds. `user_id` / `created_by` here is the schedule owner as data.

use crate::jobs::workflow_schedules::{compute_next_run_at, read_schedule, WorkflowSchedule};
use crate::db::{create_id, IdType, SpaceStore};
use crate::{params, Error, Result};
use crate::time;

/// A [`WorkflowSchedule`] whose `prompt` is set (`document_id` is NULL).
pub type AgentSchedule = WorkflowSchedule;

pub struct CreateAgentSchedule {
    pub prompt: String,
    /// Due time of a one-shot schedule; a recurring one starts at its next occurrence.
    pub run_at: Option<i64>,
    pub cron_expression: Option<String>,
    pub timezone: Option<String>,
    pub created_by: String,
}

pub async fn create_agent_schedule(
    s: &SpaceStore,
    input: CreateAgentSchedule,
) -> Result<AgentSchedule> {
    let now = time::now_secs();
    let next_run_at = match input.run_at {
        Some(at) => Some(at),
        None => match input.cron_expression.as_deref().filter(|c| !c.is_empty()) {
            Some(cron) => Some(compute_next_run_at(cron, input.timezone.as_deref(), now)?),
            None => None,
        },
    };
    let next_run_at = next_run_at
        .ok_or_else(|| Error::invalid("A schedule needs runAt or cronExpression"))?;

    let id = create_id(IdType::WorkflowSchedule);
    s.db.execute(
        "INSERT INTO workflow_schedule (id, document_id, prompt, cron_expression, timezone, enabled, next_run_at, created_at, updated_at, created_by) VALUES (?, NULL, ?, ?, ?, 1, ?, ?, ?, ?)",
        params![
            id.clone(),
            input.prompt.clone(),
            input.cron_expression.clone(),
            input.timezone.clone(),
            next_run_at,
            now,
            now,
            input.created_by.clone()
        ],
    )
    .await?;
    s.wake_after_commit();

    match read_schedule(s, &id).await? {
        Some(created) if created.prompt.is_some() => Ok(created),
        _ => Err(Error::other("Failed to create agent schedule")),
    }
}

pub async fn list_agent_schedules(s: &SpaceStore, created_by: &str) -> Result<Vec<AgentSchedule>> {
    s.db.query_all(
        &format!(
            "SELECT {} FROM workflow_schedule WHERE prompt IS NOT NULL AND created_by = ? ORDER BY created_at DESC",
            WorkflowSchedule::COLUMNS
        ),
        params![created_by],
        WorkflowSchedule::from_row,
    )
    .await
}

/// Deletes `id` if it is an agent schedule `created_by` owns; false when there is none.
pub async fn delete_agent_schedule(s: &SpaceStore, id: &str, created_by: &str) -> Result<bool> {
    let deleted = s
        .db
        .execute(
            "DELETE FROM workflow_schedule WHERE id = ? AND prompt IS NOT NULL AND created_by = ?",
            params![id, created_by],
        )
        .await?;
    Ok(deleted > 0)
}
