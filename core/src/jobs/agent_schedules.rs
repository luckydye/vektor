//! Agent triggers: port of `server/src/db/space/agentSchedules.ts`.
//!
//! Rows of the workflow schedule table that carry a prompt instead of a
//! workflow document: a due time (the cron scheduler claims and fires those) or
//! a realtime topic (the event trigger runner posts their event; dispatching is
//! the consumer's). Timestamps are Unix seconds. `created_by` here is the
//! trigger owner as data.

use serde::Serialize;
use serde_json::Value;

use crate::db::{create_id, IdType, SpaceStore};
use crate::jobs::workflow_schedules::{compute_next_run_at, read_schedule, WorkflowSchedule};
use crate::time;
use crate::wire::utf16_len;
use crate::{params, Error, Result};

/// A [`WorkflowSchedule`] whose `prompt` is set (`document_id` is NULL).
pub type AgentSchedule = WorkflowSchedule;

/// An agent trigger that watches a realtime topic, with its stored pattern parsed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventTrigger {
    #[serde(flatten)]
    pub schedule: AgentSchedule,
    /// `schedule.topic`, always set on an event trigger.
    #[serde(skip)]
    pub topic: String,
    /// The parsed `event_match`; `Value::Null` matches every event on its topic.
    #[serde(rename = "match")]
    pub match_: Value,
}

/// Most event triggers one channel or thread may have; each event fans out to all of them.
const MAX_EVENT_TRIGGERS: i64 = 20;
const MAX_TOPIC_CHARS: usize = 200;
const MAX_PROMPT_CHARS: usize = 20_000;
const MAX_MATCH_CHARS: usize = 2_000;

/// `String.prototype.trim` / `\s`: Unicode white space plus the BOM.
fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

/// `InvalidEventTriggerError` of the TS is [`Error::Invalid`].
fn checked_topic(topic: &str) -> Result<String> {
    let value = topic.trim_matches(is_js_space);
    if value.is_empty() {
        return Err(Error::invalid("An event trigger needs a topic"));
    }
    if utf16_len(value) > MAX_TOPIC_CHARS {
        return Err(Error::invalid(format!("The topic must be at most {MAX_TOPIC_CHARS} characters")));
    }
    if value.chars().any(is_js_space) {
        return Err(Error::invalid("The topic cannot contain whitespace"));
    }
    Ok(value.to_owned())
}

fn checked_prompt(prompt: &str) -> Result<String> {
    let value = prompt.trim_matches(is_js_space);
    if value.is_empty() {
        return Err(Error::invalid("An event trigger needs a prompt"));
    }
    if utf16_len(value) > MAX_PROMPT_CHARS {
        return Err(Error::invalid(format!("The prompt must be at most {MAX_PROMPT_CHARS} characters")));
    }
    Ok(value.to_owned())
}

fn checked_match(pattern: Option<&Value>) -> Result<Option<String>> {
    let Some(pattern) = pattern.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let stored = serde_json::to_string(pattern)?;
    if utf16_len(&stored) > MAX_MATCH_CHARS {
        return Err(Error::invalid(format!(
            "The match must be at most {MAX_MATCH_CHARS} characters as JSON"
        )));
    }
    Ok(Some(stored))
}

/// A row's stored match pattern, parsed; `Value::Null` matches every event on its topic.
pub fn event_match_of(trigger: &WorkflowSchedule) -> Result<Value> {
    match &trigger.event_match {
        None => Ok(Value::Null),
        Some(stored) => Ok(serde_json::from_str(stored)?),
    }
}

fn event_trigger(row: WorkflowSchedule) -> Result<EventTrigger> {
    let topic = row.topic.clone().ok_or_else(|| Error::other("An event trigger lost its topic"))?;
    let match_ = event_match_of(&row)?;
    Ok(EventTrigger { schedule: row, topic, match_ })
}

pub struct CreateAgentSchedule {
    pub prompt: String,
    /// The session to post into; `None` opens a new one each time.
    pub session_id: Option<String>,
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
        "INSERT INTO workflow_schedule (id, document_id, prompt, session_id, cron_expression, timezone, enabled, next_run_at, created_at, updated_at, created_by) VALUES (?, NULL, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        params![
            id.clone(),
            input.prompt.clone(),
            input.session_id.clone(),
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

/// Every agent trigger (time-based and event) `created_by` owns, newest first.
pub async fn list_agent_triggers(s: &SpaceStore, created_by: &str) -> Result<Vec<AgentSchedule>> {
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

/// Every event trigger in the space, for the process that dispatches its realtime events.
pub async fn list_event_triggers(s: &SpaceStore) -> Result<Vec<EventTrigger>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM workflow_schedule WHERE topic IS NOT NULL", WorkflowSchedule::COLUMNS),
            params![],
            WorkflowSchedule::from_row,
        )
        .await?;
    rows.into_iter().map(event_trigger).collect()
}

pub struct CreateEventTrigger {
    pub session_id: String,
    pub topic: String,
    pub prompt: String,
    /// JSON pattern over the event's data; `None` (or `Value::Null`) matches every event.
    pub match_: Option<Value>,
    pub quiet: bool,
    pub created_by: String,
}

/// Create an event trigger on `session_id`. [`Error::Invalid`] for a bad topic,
/// prompt or pattern, or when the session already has the most triggers allowed.
pub async fn create_event_trigger(s: &SpaceStore, input: CreateEventTrigger) -> Result<EventTrigger> {
    let existing = s
        .db
        .query_scalar_i64(
            "SELECT count(*) FROM workflow_schedule WHERE session_id = ? AND topic IS NOT NULL",
            params![input.session_id.clone()],
        )
        .await?
        .unwrap_or(0);
    if existing >= MAX_EVENT_TRIGGERS {
        return Err(Error::invalid(format!(
            "This session already has {MAX_EVENT_TRIGGERS} event triggers; delete one first"
        )));
    }

    let prompt = checked_prompt(&input.prompt)?;
    let topic = checked_topic(&input.topic)?;
    let event_match = checked_match(input.match_.as_ref())?;
    let now = time::now_secs();
    let id = create_id(IdType::WorkflowSchedule);
    s.db.execute(
        "INSERT INTO workflow_schedule (id, document_id, prompt, session_id, topic, event_match, quiet, cron_expression, timezone, enabled, next_run_at, created_at, updated_at, created_by) VALUES (?, NULL, ?, ?, ?, ?, ?, NULL, NULL, 1, NULL, ?, ?, ?)",
        params![
            id.clone(),
            prompt,
            input.session_id.clone(),
            topic,
            event_match,
            input.quiet,
            now,
            now,
            input.created_by.clone()
        ],
    )
    .await?;

    match read_schedule(s, &id).await? {
        Some(created) if created.topic.is_some() && created.prompt.is_some() => event_trigger(created),
        _ => Err(Error::other("Failed to create event trigger")),
    }
}

/// Deletes `id` if it is an agent trigger `created_by` owns; false when there is none.
pub async fn delete_agent_trigger(s: &SpaceStore, id: &str, created_by: &str) -> Result<bool> {
    let deleted = s
        .db
        .execute(
            "DELETE FROM workflow_schedule WHERE id = ? AND prompt IS NOT NULL AND created_by = ?",
            params![id, created_by],
        )
        .await?;
    Ok(deleted > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn topic_rules() {
        assert_eq!(checked_topic("  documents:changed \n").unwrap(), "documents:changed");
        assert!(checked_topic("   ").is_err());
        assert!(checked_topic("a b").is_err());
        assert!(checked_topic(&"x".repeat(MAX_TOPIC_CHARS)).is_ok());
        assert!(checked_topic(&"x".repeat(MAX_TOPIC_CHARS + 1)).is_err());
    }

    #[test]
    fn prompt_rules() {
        assert_eq!(checked_prompt("\u{FEFF} hi ").unwrap(), "hi");
        assert!(checked_prompt("").is_err());
        assert!(checked_prompt(&"x".repeat(MAX_PROMPT_CHARS + 1)).is_err());
    }

    #[test]
    fn match_is_stored_as_json() {
        assert_eq!(checked_match(None).unwrap(), None);
        assert_eq!(checked_match(Some(&Value::Null)).unwrap(), None);
        assert_eq!(
            checked_match(Some(&json!({ "kind": "x", "n": 1 }))).unwrap().as_deref(),
            Some(r#"{"kind":"x","n":1}"#)
        );
        assert!(checked_match(Some(&json!("y".repeat(MAX_MATCH_CHARS)))).is_err());
    }
}
