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

pub async fn trigger_keys(s: &SpaceStore, document_id: &str) -> Result<Vec<String>> {
    s.db
        .query_all(
            "SELECT key FROM property WHERE document_id = ? AND type = ?",
            params![document_id, TRIGGER_PROPERTY_TYPE],
            |r| r.string(0),
        )
        .await
}

pub async fn validate_trigger_writes(
    s: &SpaceStore,
    document_id: Option<&str>,
    operations: &[DocumentPropertyPatchOperation],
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

        let writer = writer_of(key, s.actor().user_id())?;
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

pub async fn sync_property_triggers(
    s: &SpaceStore,
    document_id: &str,
    written_keys: &HashSet<String>,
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

    sync_property_workflow_schedules(s, document_id, &triggers).await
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
