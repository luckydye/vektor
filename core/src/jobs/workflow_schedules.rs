//! Workflow schedules (cron and one-shot): port of `server/src/db/space/workflowSchedules.ts`.
//!
//! Cron evaluation: the TS uses `cron-schedule`, which has no time zone option
//! and evaluates in the process's local zone. This port evaluates in UTC wall
//! time ("a server running in UTC", which the TS comments recommend) and bridges
//! an IANA `timezone` with the same wall-clock round trip the TS performs, using
//! `chrono-tz` where the TS uses `Intl.DateTimeFormat`.
//!
//! Supported cron syntax (matches `cron-schedule`): 5 fields, or 6 with a
//! leading seconds field; `*`, `n`, `a-b`, `*/s`, `a-b/s`, `n/s`, comma lists,
//! month and weekday names, weekday 7 as Sunday, and the `@yearly`, `@monthly`,
//! `@weekly`, `@daily`, `@hourly` aliases. Day-of-month and day-of-week are ANDed.
//!
//! Writes wake the space after commit (`SpaceChange::Wake`) so the host reschedules.
//! All timestamps are Unix seconds.

use std::collections::HashMap;

use chrono::{DateTime, Datelike, NaiveDate, TimeZone, Timelike};
use chrono_tz::Tz;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::db::{create_id, IdType, SpaceStore};
use crate::{params, Error, Result};
use crate::documents::properties::canonical_property_key;

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    seconds: u64,
    minutes: u64,
    hours: u64,
    days_of_month: u64,
    months: u64,
    days_of_week: u64,
}

const MONTH_NAMES: [&str; 12] =
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_NAMES: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

fn invalid_cron() -> Error {
    Error::invalid("Invalid cron expression")
}

fn field_value(token: &str, min: u32, max: u32, names: &[&str], names_offset: u32) -> Result<u32> {
    let lower = token.to_ascii_lowercase();
    let value = if let Some(i) = names.iter().position(|n| *n == lower) {
        i as u32 + names_offset
    } else if !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit()) {
        token.parse::<u32>().map_err(|_| invalid_cron())?
    } else {
        return Err(invalid_cron());
    };
    if value < min || value > max {
        return Err(invalid_cron());
    }
    Ok(value)
}

fn parse_field(
    field: &str,
    min: u32,
    max: u32,
    names: &[&str],
    names_offset: u32,
) -> Result<u64> {
    let mut mask: u64 = 0;
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => {
                let step: u32 = s.parse().map_err(|_| invalid_cron())?;
                if step == 0 {
                    return Err(invalid_cron());
                }
                (r, Some(step))
            }
            None => (part, None),
        };
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let a = field_value(a, min, max, names, names_offset)?;
            let b = field_value(b, min, max, names, names_offset)?;
            if a > b {
                return Err(invalid_cron());
            }
            (a, b)
        } else {
            let a = field_value(range, min, max, names, names_offset)?;
            if step.is_some() {
                (a, max)
            } else {
                (a, a)
            }
        };
        let step = step.unwrap_or(1);
        let mut v = lo;
        while v <= hi {
            mask |= 1u64 << v;
            v += step;
        }
    }
    Ok(mask)
}

/// Parse a cron expression; errors with `Error::Invalid`.
pub fn parse_cron_expression(expression: &str) -> Result<CronSchedule> {
    let trimmed = expression.trim();
    let expanded = match trimmed.to_ascii_lowercase().as_str() {
        "@yearly" | "@annually" => "0 0 1 1 *".to_owned(),
        "@monthly" => "0 0 1 * *".to_owned(),
        "@weekly" => "0 0 * * 0".to_owned(),
        "@daily" | "@midnight" => "0 0 * * *".to_owned(),
        "@hourly" => "0 * * * *".to_owned(),
        _ => trimmed.to_owned(),
    };
    let fields: Vec<&str> = expanded.split_whitespace().collect();
    let (sec, rest) = match fields.len() {
        5 => ("0", &fields[..]),
        6 => (fields[0], &fields[1..]),
        _ => return Err(invalid_cron()),
    };

    let mut days_of_week = parse_field(rest[4], 0, 7, &WEEKDAY_NAMES, 0)?;
    if days_of_week & (1 << 7) != 0 {
        days_of_week = (days_of_week & !(1 << 7)) | 1;
    }
    Ok(CronSchedule {
        seconds: parse_field(sec, 0, 59, &[], 0)?,
        minutes: parse_field(rest[0], 0, 59, &[], 0)?,
        hours: parse_field(rest[1], 0, 23, &[], 0)?,
        days_of_month: parse_field(rest[2], 1, 31, &[], 0)?,
        months: parse_field(rest[3], 1, 12, &MONTH_NAMES, 1)?,
        days_of_week,
    })
}

fn bit(mask: u64, n: u32) -> bool {
    mask & (1u64 << n) != 0
}

fn midnight(date: NaiveDate) -> i64 {
    date.and_hms_opt(0, 0, 0).expect("midnight").and_utc().timestamp()
}

impl CronSchedule {
    /// The first matching wall-clock second strictly after `after` (Unix seconds read as UTC).
    pub fn next_after(&self, after: i64) -> Result<i64> {
        let no_next = || Error::invalid("Cron expression has no next occurrence");
        let mut t = after + 1;
        for _ in 0..400_000 {
            let dt = DateTime::from_timestamp(t, 0).ok_or_else(no_next)?.naive_utc();
            let (y, m, d) = (dt.year(), dt.month(), dt.day());

            if !bit(self.months, m) {
                let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
                t = midnight(NaiveDate::from_ymd_opt(ny, nm, 1).ok_or_else(no_next)?);
                continue;
            }
            let weekday = dt.weekday().num_days_from_sunday();
            if !(bit(self.days_of_month, d) && bit(self.days_of_week, weekday)) {
                t = midnight(dt.date().succ_opt().ok_or_else(no_next)?);
                continue;
            }
            if !bit(self.hours, dt.hour()) {
                t += i64::from(3600 - dt.minute() * 60 - dt.second());
                continue;
            }
            if !bit(self.minutes, dt.minute()) {
                t += i64::from(60 - dt.second());
                continue;
            }
            if !bit(self.seconds, dt.second()) {
                t += 1;
                continue;
            }
            return Ok(t);
        }
        Err(no_next())
    }
}

fn parse_timezone(timezone: &str) -> Result<Tz> {
    timezone
        .parse::<Tz>()
        .map_err(|_| Error::invalid(format!("Invalid time zone specified: {timezone}")))
}

/// Wall clock of `instant` in `tz`, as seconds read as UTC.
fn wall_clock_in(instant: i64, tz: Tz) -> Result<i64> {
    let utc = DateTime::from_timestamp(instant, 0)
        .ok_or_else(|| Error::invalid("timestamp out of range"))?
        .naive_utc();
    Ok(tz.from_utc_datetime(&utc).naive_local().and_utc().timestamp())
}

/// Offset of `tz` from UTC at `instant`, in seconds.
fn zone_offset(instant: i64, tz: Tz) -> Result<i64> {
    Ok(wall_clock_in(instant, tz)? - instant)
}

/// The instant at which `tz`'s wall clock reads `wall` (seconds read as UTC):
/// two passes settle every zone whose DST shift is under a day.
fn instant_in(wall: i64, tz: Tz) -> Result<i64> {
    let candidate = wall - zone_offset(wall, tz)?;
    Ok(wall - zone_offset(candidate, tz)?)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CronValidation {
    Valid,
    Invalid { message: String },
}

pub fn validate_cron_expression(expression: &str, timezone: Option<&str>) -> CronValidation {
    let check = || -> Result<()> {
        parse_cron_expression(expression)?;
        if let Some(tz) = timezone.filter(|t| !t.is_empty()) {
            parse_timezone(tz)?;
        }
        Ok(())
    };
    match check() {
        Ok(()) => CronValidation::Valid,
        Err(Error::Invalid(message)) => CronValidation::Invalid { message },
        Err(other) => CronValidation::Invalid { message: other.to_string() },
    }
}

/// Next occurrence of the cron expression strictly after `from` (Unix seconds).
pub fn compute_next_run_at(expression: &str, timezone: Option<&str>, from: i64) -> Result<i64> {
    let cron = parse_cron_expression(expression)?;
    match timezone.filter(|t| !t.is_empty()) {
        None => cron.next_after(from),
        Some(name) => {
            let tz = parse_timezone(name)?;
            let next = cron.next_after(wall_clock_in(from, tz)?)?;
            instant_in(next, tz)
        }
    }
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/// A `workflow_schedule` row. Also the shape of an agent schedule (`prompt` set,
/// `document_id` NULL) and of a property-owned one-shot (`cron_expression` NULL).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSchedule {
    pub id: String,
    pub document_id: Option<String>,
    pub prompt: Option<String>,
    /// The chat session an agent schedule posts into; `None` opens a new one each time.
    pub session_id: Option<String>,
    pub cron_expression: Option<String>,
    pub source_document_id: Option<String>,
    pub property_key: Option<String>,
    /// A realtime topic an event trigger watches; `None` for time-based triggers.
    pub topic: Option<String>,
    /// JSON pattern over the watched event's data; `None` matches every event on the topic.
    pub event_match: Option<String>,
    /// Note the event for the next round instead of starting one.
    pub quiet: bool,
    pub timezone: Option<String>,
    pub inputs: Option<String>,
    pub enabled: bool,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

impl WorkflowSchedule {
    pub const COLUMNS: &'static str = "id, document_id, prompt, session_id, cron_expression, source_document_id, property_key, topic, event_match, quiet, timezone, inputs, enabled, next_run_at, last_run_at, created_at, updated_at, created_by";

    pub fn from_row(r: &crate::db::Row) -> Result<Self> {
        Ok(Self {
            id: r.string(0)?,
            document_id: r.opt_string(1)?,
            prompt: r.opt_string(2)?,
            session_id: r.opt_string(3)?,
            cron_expression: r.opt_string(4)?,
            source_document_id: r.opt_string(5)?,
            property_key: r.opt_string(6)?,
            topic: r.opt_string(7)?,
            event_match: r.opt_string(8)?,
            quiet: r.bool(9)?,
            timezone: r.opt_string(10)?,
            inputs: r.opt_string(11)?,
            enabled: r.bool(12)?,
            next_run_at: r.opt_ts(13)?,
            last_run_at: r.opt_ts(14)?,
            created_at: r.ts(15)?,
            updated_at: r.ts(16)?,
            created_by: r.string(17)?,
        })
    }
}

/// A schedule that runs a workflow document (`document_id` and `cron_expression` set).
pub type WorkflowDocumentSchedule = WorkflowSchedule;

/// Read one row by id.
pub(crate) async fn read_schedule(s: &SpaceStore, id: &str) -> Result<Option<WorkflowSchedule>> {
    s.db.query_opt(
        &format!("SELECT {} FROM workflow_schedule WHERE id = ?", WorkflowSchedule::COLUMNS),
        params![id],
        WorkflowSchedule::from_row,
    )
    .await
}

// ---------------------------------------------------------------------------
// Property-owned schedules
// ---------------------------------------------------------------------------

/// A resolved property trigger; the scheduler never reads its definition.
#[derive(Debug, Clone)]
pub struct PropertyWorkflowSchedule {
    pub property_key: String,
    pub workflow_id: String,
    pub run_at: Option<i64>,
    /// Only an explicit trigger write changes its execution identity.
    pub trigger_written: bool,
    pub changed: bool,
}

/// Reconcile a document's complete set of property-owned schedules. The caller
/// supplies the transaction that writes the properties, so both commit together.
pub async fn sync_property_workflow_schedules(
    s: &SpaceStore,
    source_document_id: &str,
    desired: &[PropertyWorkflowSchedule],
    user_id: Option<&str>,
) -> Result<()> {
    let now = s.now_secs();
    let existing = s
        .db
        .query_all(
            &format!(
                "SELECT {} FROM workflow_schedule WHERE source_document_id = ?",
                WorkflowSchedule::COLUMNS
            ),
            params![source_document_id],
            WorkflowSchedule::from_row,
        )
        .await?;
    let mut by_key: HashMap<String, &WorkflowSchedule> = HashMap::new();
    for entry in &existing {
        by_key.insert(canonical_property_key(entry.property_key.as_deref().unwrap_or("")), entry);
    }
    let desired_keys: std::collections::HashSet<String> =
        desired.iter().map(|e| canonical_property_key(&e.property_key)).collect();
    for stale in &existing {
        if !desired_keys.contains(&canonical_property_key(stale.property_key.as_deref().unwrap_or("")))
        {
            s.db.execute("DELETE FROM workflow_schedule WHERE id = ?", params![stale.id.clone()])
                .await?;
        }
    }

    for entry in desired {
        if !entry.changed {
            continue;
        }
        let current: Option<&WorkflowSchedule> =
            by_key.get(&canonical_property_key(&entry.property_key)).copied();
        // `run_at` is already whole seconds (SQLite's precision).
        let next_run_at = entry.run_at;
        let target_type = s
            .db
            .query_opt(
                "SELECT type FROM document WHERE id = ?",
                params![entry.workflow_id.clone()],
                |r| r.opt_string(0),
            )
            .await?
            .flatten();
        // A deleted target must not prevent edits to the source document.
        if target_type.as_deref() != Some("workflow") {
            if let Some(current) = current {
                s.db.execute(
                    "DELETE FROM workflow_schedule WHERE id = ?",
                    params![current.id.clone()],
                )
                .await?;
            }
            continue;
        }
        let created_by: Option<String> = match current {
            Some(c) if !entry.trigger_written => Some(c.created_by.clone()),
            _ => user_id.map(str::to_owned),
        };
        let created_by = created_by.ok_or_else(|| {
            Error::invalid(format!(
                "Trigger \"{}\" needs a user to run its workflow as",
                entry.property_key
            ))
        })?;

        if let Some(current) = current {
            if current.document_id.as_deref() == Some(entry.workflow_id.as_str())
                && current.next_run_at == next_run_at
            {
                if let Some(current_key) = current.property_key.as_deref() {
                    if current_key != entry.property_key {
                        rename_property_workflow_schedule(
                            s,
                            source_document_id,
                            current_key,
                            &entry.property_key,
                        )
                        .await?;
                    }
                }
                // A writer change must not re-arm an occurrence that already fired.
                if current.created_by != created_by {
                    s.db.execute(
                        "UPDATE workflow_schedule SET created_by = ?, updated_at = ? WHERE id = ?",
                        params![created_by.clone(), now, current.id.clone()],
                    )
                    .await?;
                }
                continue;
            }
        }

        let expired = matches!(entry.run_at, Some(run_at) if run_at <= now);
        let inputs = serde_json::to_string(&serde_json::json!({
            "documentId": source_document_id,
            "propertyKey": entry.property_key,
        }))?;
        let enabled = next_run_at.is_some() && !expired;
        let last_run_at: Option<i64> = if expired { Some(now) } else { None };

        match current {
            Some(current) => {
                s.db.execute(
                    "UPDATE workflow_schedule SET property_key = ?, document_id = ?, source_document_id = ?, inputs = ?, cron_expression = NULL, created_by = ?, next_run_at = ?, enabled = ?, last_run_at = ?, updated_at = ? WHERE id = ?",
                    params![
                        entry.property_key.clone(),
                        entry.workflow_id.clone(),
                        source_document_id,
                        inputs,
                        created_by,
                        next_run_at,
                        enabled,
                        last_run_at,
                        now,
                        current.id.clone()
                    ],
                )
                .await?;
            }
            None => {
                s.db.execute(
                    "INSERT INTO workflow_schedule (id, document_id, source_document_id, property_key, inputs, cron_expression, enabled, next_run_at, last_run_at, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)",
                    params![
                        create_id(IdType::WorkflowSchedule),
                        entry.workflow_id.clone(),
                        source_document_id,
                        entry.property_key.clone(),
                        inputs,
                        enabled,
                        next_run_at,
                        last_run_at,
                        now,
                        now,
                        created_by
                    ],
                )
                .await?;
            }
        }
        s.wake_after_commit();
    }
    Ok(())
}

/// Move a schedule's source without changing its due time or consumed state.
pub async fn rename_property_workflow_schedule(
    s: &SpaceStore,
    source_document_id: &str,
    from: &str,
    to: &str,
) -> Result<()> {
    let inputs = serde_json::to_string(&serde_json::json!({
        "documentId": source_document_id,
        "propertyKey": to,
    }))?;
    s.db.execute(
        "UPDATE workflow_schedule SET property_key = ?, inputs = ? WHERE source_document_id = ? AND property_key = ?",
        params![to, inputs, source_document_id, from],
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Cron-driven document schedules
// ---------------------------------------------------------------------------

pub struct CreateWorkflowSchedule {
    pub document_id: String,
    pub cron_expression: String,
    pub timezone: Option<String>,
    pub inputs: Option<Map<String, Value>>,
    /// Defaults to true.
    pub enabled: Option<bool>,
    pub created_by: String,
}

pub(crate) async fn create_workflow_schedule(
    s: &SpaceStore,
    params: CreateWorkflowSchedule,
) -> Result<WorkflowDocumentSchedule> {
    let now = s.now_secs();
    let enabled = params.enabled.unwrap_or(true);
    let next_run_at = if enabled {
        Some(compute_next_run_at(&params.cron_expression, params.timezone.as_deref(), now)?)
    } else {
        None
    };
    let inputs = match &params.inputs {
        Some(map) => Some(serde_json::to_string(map)?),
        None => None,
    };
    let id = create_id(IdType::WorkflowSchedule);

    s.db.execute(
        "INSERT INTO workflow_schedule (id, document_id, cron_expression, timezone, inputs, enabled, next_run_at, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id.clone(),
            params.document_id.clone(),
            params.cron_expression.clone(),
            params.timezone.clone(),
            inputs,
            enabled,
            next_run_at,
            now,
            now,
            params.created_by.clone()
        ],
    )
    .await?;

    s.wake_after_commit();
    read_schedule(s, &id)
        .await?
        .ok_or_else(|| Error::other("Failed to create workflow schedule"))
}

/// A cron schedule of a workflow document; property-owned one-shots are edited
/// through their property and are not returned here.
pub(crate) async fn get_workflow_schedule(
    s: &SpaceStore,
    id: &str,
) -> Result<Option<WorkflowDocumentSchedule>> {
    Ok(read_schedule(s, id)
        .await?
        .filter(|r| r.cron_expression.is_some() && r.document_id.is_some()))
}

pub(crate) async fn list_workflow_schedules(s: &SpaceStore) -> Result<Vec<WorkflowDocumentSchedule>> {
    s.db.query_all(
        &format!(
            "SELECT {} FROM workflow_schedule WHERE cron_expression IS NOT NULL AND document_id IS NOT NULL",
            WorkflowSchedule::COLUMNS
        ),
        params![],
        WorkflowSchedule::from_row,
    )
    .await
}

#[derive(Default)]
pub struct UpdateWorkflowSchedule {
    pub cron_expression: Option<String>,
    /// `Some(None)` clears the time zone.
    pub timezone: Option<Option<String>>,
    /// `Some(None)` clears the inputs.
    pub inputs: Option<Option<Map<String, Value>>>,
    pub enabled: Option<bool>,
}

pub(crate) async fn update_workflow_schedule(
    s: &SpaceStore,
    id: &str,
    update: UpdateWorkflowSchedule,
) -> Result<WorkflowDocumentSchedule> {
    let existing = get_workflow_schedule(s, id)
        .await?
        .ok_or_else(|| Error::NotFound("Workflow schedule not found".into()))?;
    let existing_cron = existing.cron_expression.clone().unwrap_or_default();

    let mut sets: Vec<&str> = vec!["updated_at = ?"];
    let mut values: Vec<crate::db::Value> = vec![crate::db::IntoValue::into_value(s.now_secs())];
    let mut push = |column: &'static str, value: crate::db::Value| {
        sets.push(column);
        values.push(value);
    };

    if let Some(cron) = &update.cron_expression {
        push("cron_expression = ?", crate::db::IntoValue::into_value(cron.clone()));
    }
    if let Some(tz) = &update.timezone {
        push("timezone = ?", crate::db::IntoValue::into_value(tz.clone()));
    }
    if let Some(inputs) = &update.inputs {
        let text = match inputs {
            Some(map) => Some(serde_json::to_string(map)?),
            None => None,
        };
        push("inputs = ?", crate::db::IntoValue::into_value(text));
    }
    if let Some(enabled) = update.enabled {
        push("enabled = ?", crate::db::IntoValue::into_value(enabled));
    }

    // Recompute the next fire time whenever the expression, timezone or
    // enabled state changes; disabled schedules carry no next_run_at.
    let enabled = update.enabled.unwrap_or(existing.enabled);
    if !enabled {
        push("next_run_at = ?", crate::db::Value::Null);
    } else if update.cron_expression.is_some() || update.timezone.is_some() || update.enabled.is_some() {
        let cron = update.cron_expression.clone().unwrap_or(existing_cron);
        let timezone: Option<String> = match &update.timezone {
            Some(tz) => tz.clone(),
            None => existing.timezone.clone(),
        };
        let next = compute_next_run_at(&cron, timezone.as_deref(), s.now_secs())?;
        push("next_run_at = ?", crate::db::IntoValue::into_value(next));
    }

    values.push(crate::db::IntoValue::into_value(id));
    let sql = format!("UPDATE workflow_schedule SET {} WHERE id = ?", sets.join(", "));
    let changed = s.db.execute(&sql, values).await?;
    if changed == 0 {
        return Err(Error::NotFound("Workflow schedule not found".into()));
    }

    s.wake_after_commit();
    read_schedule(s, id)
        .await?
        .ok_or_else(|| Error::NotFound("Workflow schedule not found".into()))
}

/// The earliest time (Unix seconds) an enabled schedule is due, or `None` when none is.
pub async fn next_workflow_schedule_at(s: &SpaceStore) -> Result<Option<i64>> {
    s.db.query_opt(
        "SELECT next_run_at FROM workflow_schedule WHERE enabled = 1 AND next_run_at IS NOT NULL ORDER BY next_run_at ASC LIMIT 1",
        params![],
        |r| r.opt_ts(0),
    )
    .await
    .map(Option::flatten)
}

pub(crate) async fn delete_workflow_schedule(s: &SpaceStore, id: &str) -> Result<()> {
    s.db.execute(
        "DELETE FROM workflow_schedule WHERE id = ? AND cron_expression IS NOT NULL AND document_id IS NOT NULL",
        params![id],
    )
    .await?;
    Ok(())
}

/// Claim due schedules with a guarded update: advance recurring schedules,
/// disable one-shots, and record last_run_at. Missed recurring occurrences
/// (e.g. server was down) collapse into a single fire.
pub async fn claim_due_workflow_schedules(s: &SpaceStore) -> Result<Vec<WorkflowSchedule>> {
    let now = s.now_secs();
    let due = s
        .db
        .query_all(
            &format!(
                "SELECT {} FROM workflow_schedule WHERE enabled = 1 AND next_run_at <= ?",
                WorkflowSchedule::COLUMNS
            ),
            params![now],
            WorkflowSchedule::from_row,
        )
        .await?;

    let mut claimed: Vec<WorkflowSchedule> = Vec::new();
    for schedule in due {
        let Some(due_at) = schedule.next_run_at else { continue };
        let one_shot = schedule.cron_expression.is_none();
        // Retain a consumed one-shot's due time to recognize unchanged property writes.
        let next_run_at: Option<i64> = match schedule.cron_expression.as_deref() {
            // Invalid expression: park the schedule instead of re-firing every pass.
            Some(cron) => compute_next_run_at(cron, schedule.timezone.as_deref(), now).ok(),
            None => Some(due_at),
        };

        let sql = format!(
            "UPDATE workflow_schedule SET next_run_at = ?, last_run_at = ?, enabled = ? WHERE id = ? AND enabled = 1 AND next_run_at = ? AND {} AND {} RETURNING {}",
            if schedule.cron_expression.is_none() { "cron_expression IS NULL" } else { "cron_expression = ?" },
            if schedule.timezone.is_none() { "timezone IS NULL" } else { "timezone = ?" },
            WorkflowSchedule::COLUMNS
        );
        let mut values = params![next_run_at, now, !one_shot, schedule.id.clone(), due_at];
        if let Some(cron) = &schedule.cron_expression {
            values.push(crate::db::IntoValue::into_value(cron.clone()));
        }
        if let Some(tz) = &schedule.timezone {
            values.push(crate::db::IntoValue::into_value(tz.clone()));
        }

        let updated = s.db.query_all(&sql, values, WorkflowSchedule::from_row).await?;

        // Execution metadata comes from the claimed row, so an intervening edit
        // cannot run a stale workflow.
        if let Some(claimed_schedule) = updated.into_iter().next() {
            if let Some(source_id) = claimed_schedule.source_document_id.clone() {
                let source_archived = s
                    .db
                    .query_opt(
                        "SELECT archived FROM document WHERE id = ?",
                        params![source_id],
                        |r| r.bool(0),
                    )
                    .await?;
                // Consume trashed documents' triggers so restoring them cannot fire late.
                match source_archived {
                    None | Some(true) => continue,
                    Some(false) => {}
                }
            }
            claimed.push(claimed_schedule);
        }
    }

    Ok(claimed)
}

pub fn parse_workflow_schedule_inputs(schedule: &WorkflowSchedule) -> Map<String, Value> {
    crate::wire::parse_object(schedule.inputs.as_deref())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowScheduleDto {
    pub id: String,
    pub document_id: Option<String>,
    pub cron_expression: Option<String>,
    pub timezone: Option<String>,
    pub inputs: Map<String, Value>,
    pub enabled: bool,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

pub fn to_workflow_schedule_dto(schedule: &WorkflowDocumentSchedule) -> WorkflowScheduleDto {
    WorkflowScheduleDto {
        id: schedule.id.clone(),
        document_id: schedule.document_id.clone(),
        cron_expression: schedule.cron_expression.clone(),
        timezone: schedule.timezone.clone(),
        inputs: parse_workflow_schedule_inputs(schedule),
        enabled: schedule.enabled,
        next_run_at: schedule.next_run_at,
        last_run_at: schedule.last_run_at,
        created_at: schedule.created_at,
        updated_at: schedule.updated_at,
        created_by: schedule.created_by.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-12-05T10:30:15Z
    const T: i64 = 1_796_428_800 + 10 * 3600 + 30 * 60 + 15;

    #[test]
    fn every_minute_and_hourly() {
        assert_eq!(compute_next_run_at("* * * * *", None, T).unwrap(), T + 45);
        assert_eq!(compute_next_run_at("0 * * * *", None, T).unwrap(), T - 15 - 30 * 60 + 3600);
        assert_eq!(compute_next_run_at("@daily", None, T).unwrap(), 1_796_428_800 + 86_400);
    }

    #[test]
    fn strictly_after() {
        let on_minute = T - 15;
        assert_eq!(compute_next_run_at("* * * * *", None, on_minute).unwrap(), on_minute + 60);
    }

    #[test]
    fn steps_lists_names() {
        let c = parse_cron_expression("*/15 9-17 * jan,dec mon-fri").unwrap();
        assert_eq!(c.minutes, (1 << 0) | (1 << 15) | (1 << 30) | (1 << 45));
        assert!(bit(c.days_of_week, 1) && !bit(c.days_of_week, 0));
        assert!(parse_cron_expression("61 * * * *").is_err());
        assert!(parse_cron_expression("* * * *").is_err());
        assert_eq!(parse_cron_expression("0 0 * * 7").unwrap().days_of_week, 1);
    }

    #[test]
    fn timezone_bridging() {
        // 10:30Z is 05:30 in New York (EST, UTC-5); 09:00 local is 14:00Z the same day.
        let next = compute_next_run_at("0 9 * * *", Some("America/New_York"), T).unwrap();
        assert_eq!(next, 1_796_428_800 + 14 * 3600);
        assert!(matches!(
            validate_cron_expression("* * * * *", Some("Not/AZone")),
            CronValidation::Invalid { .. }
        ));
    }
}
