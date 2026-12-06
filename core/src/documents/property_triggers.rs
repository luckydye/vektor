//! Property triggers: one-shot workflow schedules owned by `trigger` properties.
//! Port of `server/src/db/space/propertyTriggers.ts`.
//!
//! No authorization: `assertTriggersEnabled` (a space
//! preference decision) and the `verifyAccess(EDITOR)` call of
//! `authorizeTriggerWrites` are left to the consumer. [`validate_trigger_writes`]
//! keeps the data checks (a writer exists, the spec parses, the target is a
//! workflow document) and returns the [`TriggerWrite`]s the consumer must
//! authorize (workflows enabled; EDITOR on `workflow`) before the write.

use std::collections::{HashMap, HashSet};

use crate::jobs::workflow_schedules::{sync_property_workflow_schedules, PropertyWorkflowSchedule};
use crate::db::SpaceStore;
use crate::time;
use crate::documents::properties::{
    canonical_property_key, parse_stored_property_value, parse_trigger_spec,
    DocumentPropertyPatchOperation, DocumentPropertyValue, TriggerSpec, TriggerWhen,
    TRIGGER_PROPERTY_TYPE,
};
use crate::{params, Error, Result};

/// An armed trigger a patch writes: the key, the workflow it starts and the user it runs as.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriggerWrite {
    pub key: String,
    pub workflow: String,
    pub writer: String,
}

fn writer_of(key: &str, user_id: Option<&str>) -> Result<String> {
    match user_id {
        Some(user) if !user.is_empty() => Ok(user.to_owned()),
        _ => Err(Error::invalid(format!(
            "Trigger \"{key}\" needs a user to run its workflow as"
        ))),
    }
}

/// The data side of `authorizeTriggerWrites`. Returns every non-empty trigger the
/// patch writes (and whether any trigger write exists is `!result.is_empty()` or
/// an empty-valued trigger, which needs only the workflows-enabled check:
/// see `writes_trigger`). `document_id` is `None` for a document being created.
pub async fn validate_trigger_writes(
    s: &SpaceStore,
    document_id: Option<&str>,
    operations: &[DocumentPropertyPatchOperation],
    user_id: Option<&str>,
) -> Result<Vec<TriggerWrite>> {
    let existing_trigger_keys: HashSet<String> = match document_id {
        Some(id) => s
            .db
            .query_all(
                "SELECT key FROM property WHERE document_id = ? AND type = ?",
                params![id, TRIGGER_PROPERTY_TYPE],
                |r| r.string(0),
            )
            .await?
            .iter()
            .map(|key| canonical_property_key(key))
            .collect(),
        None => HashSet::new(),
    };

    let mut writes: Vec<TriggerWrite> = Vec::new();
    for operation in operations {
        let DocumentPropertyPatchOperation::Update { key, value, property_type } = operation else {
            continue;
        };
        // An update naming no type keeps the stored one, so it rewrites a trigger too.
        let writes_trigger = match property_type {
            Some(Some(kind)) => kind == TRIGGER_PROPERTY_TYPE,
            None => existing_trigger_keys.contains(&canonical_property_key(key)),
            Some(None) => false,
        };
        if !writes_trigger {
            continue;
        }
        if matches!(value, DocumentPropertyValue::Text(text) if text.is_empty()) {
            continue;
        }

        let writer = writer_of(key, user_id)?;
        let spec = parse_trigger_spec(key, value)?;
        let target_type: Option<Option<String>> = s
            .db
            .query_opt(
                "SELECT type FROM document WHERE id = ?",
                params![&spec.workflow],
                |r| r.opt_string(0),
            )
            .await?;
        if target_type.flatten().as_deref() != Some("workflow") {
            return Err(Error::invalid(format!(
                "Trigger \"{key}\" must name a workflow document"
            )));
        }
        writes.push(TriggerWrite { key: key.clone(), workflow: spec.workflow, writer });
    }
    Ok(writes)
}

/// Whether any operation writes a trigger (what `assertTriggersEnabled` guards), so a
/// consumer can decide whether to check that workflows are enabled.
pub async fn patch_writes_trigger(
    s: &SpaceStore,
    document_id: Option<&str>,
    operations: &[DocumentPropertyPatchOperation],
) -> Result<bool> {
    let existing: HashSet<String> = match document_id {
        Some(id) => s
            .db
            .query_all(
                "SELECT key FROM property WHERE document_id = ? AND type = ?",
                params![id, TRIGGER_PROPERTY_TYPE],
                |r| r.string(0),
            )
            .await?
            .iter()
            .map(|key| canonical_property_key(key))
            .collect(),
        None => HashSet::new(),
    };
    Ok(operations.iter().any(|operation| match operation {
        DocumentPropertyPatchOperation::Update { key, property_type, .. } => match property_type {
            Some(Some(kind)) => kind == TRIGGER_PROPERTY_TYPE,
            None => existing.contains(&canonical_property_key(key)),
            Some(None) => false,
        },
        DocumentPropertyPatchOperation::Delete { .. } => false,
    }))
}

/// When a trigger is due (Unix seconds), including any offset from the date it follows.
fn resolve_schedule(spec: &TriggerSpec, values: &HashMap<String, String>) -> Option<i64> {
    let millis = match &spec.when {
        TriggerWhen::At(at) => time::parse_iso_ms(at)?,
        TriggerWhen::From { from, offset_minutes } => {
            let date = values.get(&canonical_property_key(from)).filter(|d| !d.is_empty())?;
            let time = time::parse_iso_ms(date)?;
            time + (offset_minutes * 60_000.0) as i64
        }
    };
    Some(millis.div_euclid(1000))
}

/// Bring a document's one-shot workflow schedules in line with its trigger
/// properties, inside the transaction that wrote `written_keys` (canonical keys).
/// Writing a trigger sets its execution identity to `user_id`. Moving only the
/// date it follows preserves that identity. Past due times are already consumed.
pub async fn sync_property_triggers(
    s: &SpaceStore,
    document_id: &str,
    written_keys: &HashSet<String>,
    user_id: Option<&str>,
) -> Result<()> {
    let rows: Vec<(String, String, Option<String>)> = s
        .db
        .query_all(
            "SELECT key, value, type FROM property WHERE document_id = ?",
            params![document_id],
            |r| Ok((r.string(0)?, r.string(1)?, r.opt_string(2)?)),
        )
        .await?;

    let mut values: HashMap<String, String> = HashMap::new();
    for (key, value, _) in &rows {
        if let DocumentPropertyValue::Text(text) = parse_stored_property_value(value) {
            values.insert(canonical_property_key(key), text);
        }
    }

    let mut triggers: Vec<PropertyWorkflowSchedule> = Vec::new();
    for (key, value, property_type) in &rows {
        if property_type.as_deref() != Some(TRIGGER_PROPERTY_TYPE) || value.is_empty() {
            continue;
        }
        let spec = parse_trigger_spec(key, &parse_stored_property_value(value))?;
        let schedule = resolve_schedule(&spec, &values);
        let trigger_written = written_keys.contains(&canonical_property_key(key));
        let follows_written = match &spec.when {
            TriggerWhen::From { from, .. } => written_keys.contains(&canonical_property_key(from)),
            TriggerWhen::At(_) => false,
        };
        triggers.push(PropertyWorkflowSchedule {
            property_key: key.clone(),
            workflow_id: spec.workflow,
            run_at: schedule,
            trigger_written,
            changed: trigger_written || follows_written,
        });
    }

    sync_property_workflow_schedules(s, document_id, &triggers, user_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedules_resolve_in_seconds() {
        let at = TriggerSpec {
            workflow: "w".into(),
            when: TriggerWhen::At("1970-01-01T00:01:00Z".into()),
        };
        assert_eq!(resolve_schedule(&at, &HashMap::new()), Some(60));

        let from = TriggerSpec {
            workflow: "w".into(),
            when: TriggerWhen::From { from: "Due".into(), offset_minutes: -1.0 },
        };
        let mut values = HashMap::new();
        values.insert("due".to_owned(), "1970-01-01T00:02:00Z".to_owned());
        assert_eq!(resolve_schedule(&from, &values), Some(60));
        assert_eq!(resolve_schedule(&from, &HashMap::new()), None);
        values.insert("due".to_owned(), "nonsense".to_owned());
        assert_eq!(resolve_schedule(&from, &values), None);
    }
}
