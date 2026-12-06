//! Document property writes and space-wide property listings. Port of
//! `server/src/db/space/properties.ts`.
//!
//! * `authorizeTriggerWrites` is not called here (authorization): consumers call
//!   `property_triggers::validate_trigger_writes` before [`patch_document_properties`].
//! * `scheduleDocumentSearchRefresh` is `SpaceStore::schedule_search_refresh`
//!   (`SpaceChange::SearchRefresh`); the consumer re-indexes with its embedder.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};

use crate::space::audit_logs::{create_audit_log, AuditDetails, AuditEvent, CreateAuditLogParams};
use crate::space::change_seq::{
    document_tree_version, property_key_version, property_keys_changed, touch_document,
    DocumentWriteValues,
};
use crate::documents::sql::{NON_ARCHIVED_DOCUMENT_CONDITION, STORED_ARRAY_SQL};
use crate::documents::store::generate_unique_slug;
use crate::documents::property_triggers::sync_property_triggers;
use crate::jobs::workflow_schedules::rename_property_workflow_schedule;
use crate::db::{create_id, placeholders, IdType, IntoValue, Params, Row, SpaceChange, SpaceStore};
use crate::documents::properties::{
    aggregate_stored_properties, canonical_property_key, normalize_document_property_patch,
    parse_stored_property_value, parse_trigger_spec, property_value_to_text,
    stored_property_key, DocumentPropertyPatch, DocumentPropertyPatchOperation,
    DocumentPropertyValue, SpaceProperty, StoredPropertyKeyRow, TriggerWhen,
    DOCUMENT_TYPE_FILTER_KEY, TRIGGER_PROPERTY_TYPE,
};
use crate::documents::types::{is_placeholder_document_slug, slugify};
use crate::{params, Error, Result};
use crate::time;
use crate::wire::locale_compare;

/// A row of the `property` table.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertyRow {
    pub id: String,
    pub document_id: String,
    pub key: String,
    pub value: String,
    #[serde(rename = "type")]
    pub property_type: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl PropertyRow {
    pub const COLUMNS: &'static str = "id, document_id, key, value, type, created_at, updated_at";

    pub fn from_row(r: &Row) -> Result<PropertyRow> {
        Ok(PropertyRow {
            id: r.string(0)?,
            document_id: r.string(1)?,
            key: r.string(2)?,
            value: r.string(3)?,
            property_type: r.opt_string(4)?,
            created_at: r.ts(5)?,
            updated_at: r.ts(6)?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PatchDocumentPropertiesResult {
    pub slug: Option<String>,
    /// The condition named a sequence the document had already moved past.
    pub conflict: bool,
    pub change_seq: Option<i64>,
}

fn stored_text(value: &DocumentPropertyValue) -> String {
    match value {
        DocumentPropertyValue::Text(text) => text.clone(),
        DocumentPropertyValue::List(items) => {
            serde_json::to_string(items).unwrap_or_else(|_| "[]".to_owned())
        }
    }
}

async fn resolve_renamed_slug(
    s: &SpaceStore,
    document_id: &str,
    operations: &[DocumentPropertyPatchOperation],
) -> Result<Option<String>> {
    let title = operations.iter().find_map(|operation| match operation {
        DocumentPropertyPatchOperation::Update { key, value: DocumentPropertyValue::Text(text), .. }
            if key == "title" && !text.is_empty() =>
        {
            Some(text.clone())
        }
        _ => None,
    });
    let Some(title) = title else {
        return Ok(None);
    };

    let current: Option<String> = s
        .db
        .query_opt("SELECT slug FROM document WHERE id = ?", params![document_id], |r| r.string(0))
        .await?;
    let Some(current) = current else {
        return Ok(None);
    };
    if !is_placeholder_document_slug(&current) {
        return Ok(None);
    }
    // The rename still happens; only the derived slug cannot follow.
    if slugify(&title).is_empty() {
        return Ok(None);
    }
    Ok(Some(generate_unique_slug(s, &title, Some(document_id)).await?))
}

/// Insert a property only while no document in the space carries that key and
/// value. Returns whether it landed. One statement, so the check and the write
/// share SQLite's write lock; call inside the transaction that creates the document.
pub async fn insert_unique_property(
    s: &SpaceStore,
    document_id: &str,
    key: &str,
    value: &str,
) -> Result<bool> {
    let now = time::now_secs();
    let rows: Vec<String> = s
        .db
        .query_all(
            "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) \
             SELECT ?, ?, ?, ?, NULL, ?, ? \
             WHERE NOT EXISTS (SELECT 1 FROM property WHERE key = ? AND value = ?) \
             RETURNING id",
            params![create_id(IdType::Property), document_id, key, value, now, now, key, value],
            |r| r.string(0),
        )
        .await?;
    Ok(!rows.is_empty())
}

/// Apply one document property patch as a single persistence operation: property
/// rows, audit entries and the document timestamp commit together, one change is
/// emitted describing the whole batch.
pub async fn patch_document_properties(
    s: &SpaceStore,
    document_id: &str,
    patch: &DocumentPropertyPatch,
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<PatchDocumentPropertiesResult> {
    let operations = normalize_document_property_patch(patch)?;
    if operations.is_empty() {
        return Ok(PatchDocumentPropertiesResult::default());
    }

    let refreshed_id = document_id.to_owned();
    let document_id = document_id.to_owned();
    let user_id: Option<String> = user_id.map(str::to_owned);
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    let result = s
        .tx(move |tx| async move {
            let applied = apply_document_property_operations(
                &tx,
                &document_id,
                &operations,
                user_id.as_deref(),
                expected.as_deref(),
            )
            .await?;
            if applied.conflict {
                return Ok(applied);
            }
            let written: HashSet<String> = operations
                .iter()
                .map(|operation| canonical_property_key(operation.key()))
                .collect();
            sync_property_triggers(&tx, &document_id, &written, user_id.as_deref()).await?;
            Ok(applied)
        })
        .await?;

    if result.conflict {
        return Ok(result);
    }
    property_keys_changed(&s.space_id);
    s.schedule_search_refresh(&refreshed_id);
    Ok(result)
}

fn change_json(
    kind: &str,
    key: &str,
    property_type: Option<&str>,
    previous: Option<&DocumentPropertyValue>,
    value: Option<&DocumentPropertyValue>,
) -> Value {
    let mut change = Map::new();
    change.insert("kind".into(), json!(kind));
    change.insert("propertyKey".into(), json!(key));
    change.insert("propertyType".into(), json!(property_type));
    change.insert(
        "previousValue".into(),
        previous.map(DocumentPropertyValue::to_json).unwrap_or(Value::Null),
    );
    if let Some(value) = value {
        change.insert("value".into(), value.to_json());
    }
    Value::Object(change)
}

/// The writes of a property patch, for a caller that owns the transaction (and
/// the search refresh).
pub async fn apply_document_property_operations(
    tx: &SpaceStore,
    document_id: &str,
    operations: &[DocumentPropertyPatchOperation],
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<PatchDocumentPropertiesResult> {
    let now = time::now_secs();
    let sql = format!("SELECT {} FROM property WHERE document_id = ?", PropertyRow::COLUMNS);
    let existing_rows = tx.db.query_all(&sql, params![document_id], PropertyRow::from_row).await?;

    let mut order: Vec<String> = Vec::new();
    let mut existing_by_key: HashMap<String, Vec<PropertyRow>> = HashMap::new();
    for row in existing_rows {
        let canonical = canonical_property_key(&row.key);
        if !existing_by_key.contains_key(&canonical) {
            order.push(canonical.clone());
        }
        existing_by_key.entry(canonical).or_default().push(row);
    }
    for group in existing_by_key.values_mut() {
        group.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    }
    let mut changes: Vec<Value> = Vec::new();

    // First write in the transaction, so a refusal rolls back cleanly.
    let renamed_slug = resolve_renamed_slug(tx, document_id, operations).await?;
    let written = touch_document(
        tx,
        document_id,
        DocumentWriteValues {
            slug: renamed_slug.clone(),
            updated_at: Some(now),
            ..Default::default()
        },
        expected,
        None,
    )
    .await?;
    let Some(change_seq) = written.change_seq() else {
        return Ok(PatchDocumentPropertiesResult { conflict: true, ..Default::default() });
    };

    for operation in operations {
        let group: Vec<PropertyRow> =
            existing_by_key.get(&canonical_property_key(operation.key())).cloned().unwrap_or_default();
        // The row the patch already names, else the one written most recently.
        let current: Option<PropertyRow> = group
            .iter()
            .find(|row| row.key == operation.key())
            .or_else(|| group.first())
            .cloned();
        let previous_value: Option<DocumentPropertyValue> =
            current.as_ref().map(|row| parse_stored_property_value(&row.value));

        // Folding two spellings together destroys a stored value, so it is
        // logged and broadcast like any other delete.
        for row in &group {
            if Some(&row.id) != current.as_ref().map(|c| &c.id) {
                remove_row(tx, document_id, row, user_id, &mut changes).await?;
            }
        }

        match operation {
            DocumentPropertyPatchOperation::Delete { key } => {
                match &current {
                    Some(row) => remove_row(tx, document_id, row, user_id, &mut changes).await?,
                    None => changes.push(change_json("document_property_deleted", key, None, None, None)),
                }
            }
            DocumentPropertyPatchOperation::Update { key, value, property_type } => {
                let stored_value = stored_text(value);
                let next_type: Option<String> = match property_type {
                    None => current.as_ref().and_then(|row| row.property_type.clone()),
                    Some(kind) => kind.clone(),
                };
                match &current {
                    Some(row) => {
                        if let Some(kind) = property_type {
                            tx.db
                                .execute(
                                    "UPDATE property SET key = ?, value = ?, updated_at = ?, type = ? WHERE id = ?",
                                    params![key, &stored_value, now, kind.clone(), &row.id],
                                )
                                .await?;
                        } else {
                            tx.db
                                .execute(
                                    "UPDATE property SET key = ?, value = ?, updated_at = ? WHERE id = ?",
                                    params![key, &stored_value, now, &row.id],
                                )
                                .await?;
                        }
                    }
                    None => {
                        tx.db
                            .execute(
                                "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) \
                                 VALUES (?, ?, ?, ?, ?, ?, ?)",
                                params![
                                    create_id(IdType::Property),
                                    document_id,
                                    key,
                                    &stored_value,
                                    next_type.clone().filter(|t| !t.is_empty()),
                                    now,
                                    now
                                ],
                            )
                            .await?;
                    }
                }

                let mut params_for_log = CreateAuditLogParams::new(document_id, AuditEvent::PropertyUpdate);
                params_for_log.user_id = user_id.map(str::to_owned);
                params_for_log.details = Some(AuditDetails {
                    property_key: Some(key.clone()),
                    property_type: next_type.clone().filter(|t| !t.is_empty()),
                    previous_value: previous_value
                        .as_ref()
                        .map(property_value_to_text)
                        .filter(|text| !text.is_empty()),
                    new_value: Some(property_value_to_text(value)),
                    ..Default::default()
                });
                create_audit_log(tx, params_for_log).await?;

                changes.push(change_json(
                    "document_property_changed",
                    key,
                    next_type.as_deref(),
                    previous_value.as_ref(),
                    Some(value),
                ));
            }
        }
    }
    let _ = order;

    let affects_tree = operations
        .iter()
        .any(|operation| ["title", "category", "collection"].contains(&operation.key()));
    let mut data = Map::new();
    data.insert("kind".into(), json!("document_properties_changed"));
    data.insert("documentId".into(), json!(document_id));
    data.insert("changes".into(), Value::Array(changes));
    tx.emit([SpaceChange::DocumentProperties {
        document_id: document_id.to_owned(),
        affects_tree,
        data,
    }]);

    Ok(PatchDocumentPropertiesResult {
        slug: renamed_slug,
        conflict: false,
        change_seq: Some(change_seq),
    })
}

async fn remove_row(
    tx: &SpaceStore,
    document_id: &str,
    row: &PropertyRow,
    user_id: Option<&str>,
    changes: &mut Vec<Value>,
) -> Result<()> {
    let value = parse_stored_property_value(&row.value);
    tx.db.execute("DELETE FROM property WHERE id = ?", params![&row.id]).await?;

    let mut log = CreateAuditLogParams::new(document_id, AuditEvent::PropertyDelete);
    log.user_id = user_id.map(str::to_owned);
    log.details = Some(AuditDetails {
        property_key: Some(row.key.clone()),
        property_type: row.property_type.clone().filter(|t| !t.is_empty()),
        previous_value: Some(property_value_to_text(&value)),
        ..Default::default()
    });
    create_audit_log(tx, log).await?;

    changes.push(change_json(
        "document_property_deleted",
        &row.key,
        row.property_type.as_deref(),
        Some(&value),
        None,
    ));
    Ok(())
}

/// What [`rename_database_column`] changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenamedColumn {
    /// The database and every row document that was rewritten.
    pub touched_ids: Vec<String>,
    /// The rewritten `_schema`, or `None` when the database declares none.
    pub schema_json: Option<String>,
}

/// Rename a database column: the key on every row and the column in `_schema`,
/// in one transaction. Archived rows are included. A name already in use is
/// `Error::Conflict` (`PropertyRenameConflictError`).
pub async fn rename_database_column(
    s: &SpaceStore,
    database_id: &str,
    from: &str,
    to: &str,
    user_id: Option<&str>,
) -> Result<RenamedColumn> {
    let from_key = canonical_property_key(from);
    let to_key = canonical_property_key(to);
    let stored = stored_property_key(to);
    let database_id = database_id.to_owned();
    let to = to.to_owned();
    let user_id: Option<String> = user_id.map(str::to_owned);

    let renamed = s
        .tx(move |tx| async move {
            let rows: Vec<(String, String, String, Option<String>)> = tx
                .db
                .query_all(
                    "SELECT property.document_id, property.key, property.value, property.type \
                     FROM property INNER JOIN document ON document.id = property.document_id \
                     WHERE document.parent_id = ? ORDER BY property.updated_at DESC",
                    params![&database_id],
                    |r| Ok((r.string(0)?, r.string(1)?, r.string(2)?, r.opt_string(3)?)),
                )
                .await?;

            // Newest first, so a row holding two spellings carries the last-written value.
            let mut sources: Vec<&(String, String, String, Option<String>)> = Vec::new();
            for row in &rows {
                let key = canonical_property_key(&row.1);
                if key == to_key && to_key != from_key {
                    return Err(Error::Conflict(format!(
                        "Rows already have a property named \"{to}\""
                    )));
                }
                if key == from_key && !sources.iter().any(|source| source.0 == row.0) {
                    sources.push(row);
                }
            }

            let schema_row: Option<String> = tx
                .db
                .query_opt(
                    "SELECT value FROM property WHERE document_id = ? AND key = '_schema'",
                    params![&database_id],
                    |r| r.string(0),
                )
                .await?;
            let mut schema_json: Option<String> = None;
            if let Some(stored_schema) = schema_row {
                let raw = match parse_stored_property_value(&stored_schema) {
                    DocumentPropertyValue::Text(text) => text,
                    DocumentPropertyValue::List(_) => {
                        return Err(Error::Other("Database _schema is not a JSON string".into()))
                    }
                };
                let mut schema: Value = serde_json::from_str(&raw)?;
                let columns: Vec<Value> = schema
                    .get("columns")
                    .and_then(Value::as_array)
                    .cloned()
                    .ok_or_else(|| Error::invalid("Database _schema has no columns"))?;
                let column_name = |column: &Value| -> String {
                    column.get("name").and_then(Value::as_str).unwrap_or("").to_owned()
                };
                if to_key != from_key
                    && columns
                        .iter()
                        .any(|column| canonical_property_key(&column_name(column)) == to_key)
                {
                    return Err(Error::Conflict(format!("A column named \"{to}\" already exists")));
                }
                let renamed_columns: Vec<Value> = columns
                    .into_iter()
                    .map(|mut column| {
                        if canonical_property_key(&column_name(&column)) == from_key {
                            if let Value::Object(map) = &mut column {
                                map.insert("name".into(), json!(stored));
                                map.insert("label".into(), json!(stored));
                            }
                        }
                        column
                    })
                    .collect();
                if let Value::Object(map) = &mut schema {
                    map.insert("columns".into(), Value::Array(renamed_columns));
                }
                let text = serde_json::to_string(&schema)?;
                let mut patch = DocumentPropertyPatch::new();
                patch.insert("_schema".into(), json!(text));
                apply_document_property_operations(
                    &tx,
                    &database_id,
                    &normalize_document_property_patch(&patch)?,
                    user_id.as_deref(),
                    None,
                )
                .await?;
                schema_json = Some(text);
            }

            // A rename moves triggers rather than re-arming them, so they keep
            // their writer and schedule.
            let mut patches: Vec<(String, DocumentPropertyPatch)> = Vec::new();
            for row in &sources {
                let mut renamed = Map::new();
                renamed.insert("value".into(), parse_stored_property_value(&row.2).to_json());
                renamed.insert("type".into(), json!(row.3));
                let mut patch = DocumentPropertyPatch::new();
                // A case-only rename is an update: the write's spelling replaces the stored one.
                if to_key != from_key {
                    patch.insert(row.1.clone(), Value::Null);
                }
                patch.insert(to.clone(), Value::Object(renamed));
                patches.push((row.0.clone(), patch));
                if row.3.as_deref() == Some(TRIGGER_PROPERTY_TYPE) {
                    rename_property_workflow_schedule(&tx, &row.0, &row.1, &stored).await?;
                }
            }
            for row in &rows {
                if row.3.as_deref() != Some(TRIGGER_PROPERTY_TYPE) || row.2.is_empty() {
                    continue;
                }
                let spec = parse_trigger_spec(&row.1, &parse_stored_property_value(&row.2))?;
                let TriggerWhen::From { from: spec_from, offset_minutes } = &spec.when else {
                    continue;
                };
                if canonical_property_key(spec_from) != from_key {
                    continue;
                }
                let mut rewritten = spec.clone();
                rewritten.when =
                    TriggerWhen::From { from: stored.clone(), offset_minutes: *offset_minutes };
                let mut wrapped = Map::new();
                wrapped.insert("value".into(), rewritten.to_json());
                wrapped.insert("type".into(), json!(TRIGGER_PROPERTY_TYPE));
                match patches.iter_mut().find(|(document_id, _)| *document_id == row.0) {
                    Some((_, patch)) => {
                        patch.insert(row.1.clone(), Value::Object(wrapped));
                    }
                    None => {
                        let mut patch = DocumentPropertyPatch::new();
                        patch.insert(row.1.clone(), Value::Object(wrapped));
                        patches.push((row.0.clone(), patch));
                    }
                }
            }

            for (document_id, patch) in &patches {
                apply_document_property_operations(
                    &tx,
                    document_id,
                    &normalize_document_property_patch(patch)?,
                    user_id.as_deref(),
                    None,
                )
                .await?;
            }
            let mut touched_ids = vec![database_id.clone()];
            touched_ids.extend(patches.iter().map(|(document_id, _)| document_id.clone()));
            Ok(RenamedColumn { touched_ids, schema_json })
        })
        .await?;

    property_keys_changed(&s.space_id);
    for id in &renamed.touched_ids {
        s.schedule_search_refresh(id);
    }
    Ok(renamed)
}

/// How long the space-wide property list, and the archived-only answer behind
/// it, are reused. Listing a large space's keys scans every stored property.
const SPACE_PROPERTIES_TTL_MS: i64 = 60_000;

struct ArchivedOnlyEntry {
    at: i64,
    checked: HashSet<String>,
    archived_only: HashSet<String>,
}

fn archived_only_cache() -> &'static Mutex<HashMap<String, ArchivedOnlyEntry>> {
    static CELL: OnceLock<Mutex<HashMap<String, ArchivedOnlyEntry>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(HashMap::new()))
}

struct KeysEntry {
    at: i64,
    version: String,
    properties: Vec<SpaceProperty>,
}

fn keys_cache() -> &'static Mutex<HashMap<String, KeysEntry>> {
    static CELL: OnceLock<Mutex<HashMap<String, KeysEntry>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Keys that only archived documents hold. Keys not seen at the last check are
/// checked now, so a new key is never hidden by a stale answer.
async fn archived_only_keys(
    s: &SpaceStore,
    rows: &[StoredPropertyKeyRow],
) -> Result<HashSet<String>> {
    let (fresh, checked, archived_only) = {
        let cache = archived_only_cache().lock().expect("cache poisoned");
        match cache.get(&s.space_id) {
            Some(entry) => (
                crate::time::now_ms() - entry.at < SPACE_PROPERTIES_TTL_MS,
                Some(entry.checked.clone()),
                Some(entry.archived_only.clone()),
            ),
            None => (false, None, None),
        }
    };
    let unchecked: Vec<String> = rows
        .iter()
        .map(|row| row.key.clone())
        .filter(|key| !fresh || !checked.as_ref().map(|c| c.contains(key)).unwrap_or(false))
        .collect();
    if unchecked.is_empty() {
        if let Some(archived_only) = archived_only {
            return Ok(archived_only);
        }
    }

    let mut values: Params = Vec::new();
    for key in &unchecked {
        values.push(key.into_value());
    }
    let sql = format!(
        "SELECT k.key AS key FROM (SELECT DISTINCT key FROM property WHERE key IN ({})) k \
         WHERE EXISTS (SELECT 1 FROM property p JOIN document ON document.id = p.document_id \
         WHERE p.key = k.key AND {NON_ARCHIVED_DOCUMENT_CONDITION})",
        placeholders(unchecked.len())
    );
    let live: HashSet<String> =
        s.db.query_all(&sql, values, |r| r.string(0)).await?.into_iter().collect();

    let mut entry = if fresh {
        ArchivedOnlyEntry {
            at: crate::time::now_ms(),
            checked: checked.unwrap_or_default(),
            archived_only: archived_only.unwrap_or_default(),
        }
    } else {
        ArchivedOnlyEntry { at: crate::time::now_ms(), checked: HashSet::new(), archived_only: HashSet::new() }
    };
    if fresh {
        // Keep the original timestamp of a still-fresh entry.
        let cache = archived_only_cache().lock().expect("cache poisoned");
        if let Some(existing) = cache.get(&s.space_id) {
            entry.at = existing.at;
        }
    }
    for key in unchecked {
        entry.checked.insert(key.clone());
        if live.contains(&key) {
            entry.archived_only.remove(&key);
        } else {
            entry.archived_only.insert(key);
        }
    }
    let result = entry.archived_only.clone();
    archived_only_cache().lock().expect("cache poisoned").insert(s.space_id.clone(), entry);
    Ok(result)
}

fn key_row(r: &Row) -> Result<StoredPropertyKeyRow> {
    Ok(StoredPropertyKeyRow {
        key: r.string(0)?,
        count: r.i64(1)?,
        property_type: r.opt_string(2)?,
    })
}

/// The property keys used in a space, with their types. A key only archived
/// documents hold is left out; spellings are weighed over every stored row.
/// `parent_id` narrows it to the keys one document's children use.
pub async fn list_space_properties(
    s: &SpaceStore,
    parent_id: Option<&str>,
) -> Result<Vec<SpaceProperty>> {
    let cache_key = format!("{}\u{0}{}", s.space_id, parent_id.unwrap_or(""));
    let version = format!(
        "{}:{}",
        document_tree_version(&s.space_id),
        property_key_version(&s.space_id)
    );
    {
        let cache = keys_cache().lock().expect("cache poisoned");
        if let Some(entry) = cache.get(&cache_key) {
            if entry.version == version && crate::time::now_ms() - entry.at < SPACE_PROPERTIES_TTL_MS {
                return Ok(entry.properties.clone());
            }
        }
    }

    let properties: Vec<SpaceProperty> = match parent_id {
        Some(parent_id) => {
            let sql = format!(
                "SELECT p.key AS key, count(*) AS count, min(p.type) AS type \
                 FROM property p JOIN document ON document.id = p.document_id \
                 WHERE document.parent_id = ? AND {NON_ARCHIVED_DOCUMENT_CONDITION} GROUP BY p.key"
            );
            let rows = s.db.query_all(&sql, params![parent_id], key_row).await?;
            let mut properties = aggregate_stored_properties(&rows);
            properties.sort_by(|a, b| locale_compare(&a.name, &b.name));
            properties
        }
        None => {
            let rows = s
                .db
                .query_all(
                    "SELECT key, count(*) AS count, min(type) AS type FROM property GROUP BY key",
                    params![],
                    key_row,
                )
                .await?;
            let archived_only = archived_only_keys(s, &rows).await?;
            let live_rows: Vec<StoredPropertyKeyRow> =
                rows.into_iter().filter(|row| !archived_only.contains(&row.key)).collect();
            let mut properties = vec![SpaceProperty {
                name: DOCUMENT_TYPE_FILTER_KEY.to_owned(),
                property_type: Some("select".to_owned()),
            }];
            properties.extend(aggregate_stored_properties(&live_rows));
            properties.sort_by(|a, b| locale_compare(&a.name, &b.name));
            properties
        }
    };

    // Drop expired entries rather than grow with the spaces and parents visited.
    let now = crate::time::now_ms();
    let mut cache = keys_cache().lock().expect("cache poisoned");
    cache.retain(|_, entry| now - entry.at < SPACE_PROPERTIES_TTL_MS);
    cache.insert(cache_key, KeysEntry { at: now, version, properties: properties.clone() });
    Ok(properties)
}

#[derive(Debug, Clone)]
pub struct ListPropertyValuesOptions {
    /// Matches case-insensitively.
    pub prefix: String,
    pub limit: usize,
    /// Drops values too rare to be worth suggesting.
    pub min_documents: i64,
}

/// The distinct values non-archived documents hold for one property key, in every
/// spelling of it, with multi-value rows unpacked, most-used first. Returns
/// `(values, has_more)`.
pub async fn list_property_values(
    s: &SpaceStore,
    key: &str,
    options: &ListPropertyValuesOptions,
) -> Result<(Vec<String>, bool)> {
    let canonical = canonical_property_key(key);
    let prefix = options.prefix.to_lowercase();
    let page = |values: Vec<String>| -> (Vec<String>, bool) {
        let has_more = values.len() > options.limit;
        (values.into_iter().take(options.limit).collect(), has_more)
    };

    if canonical == DOCUMENT_TYPE_FILTER_KEY {
        let sql = format!(
            "SELECT DISTINCT type FROM document WHERE {NON_ARCHIVED_DOCUMENT_CONDITION}"
        );
        let rows: Vec<Option<String>> = s.db.query_all(&sql, params![], |r| r.opt_string(0)).await?;
        let mut types: BTreeSet<String> = BTreeSet::new();
        types.insert("file".to_owned());
        for row in rows {
            types.insert(row.filter(|t| !t.is_empty()).unwrap_or_else(|| "document".to_owned()));
        }
        return Ok(page(
            types.into_iter().filter(|t| t.to_lowercase().starts_with(&prefix)).collect(),
        ));
    }

    let spellings: Vec<String> = s
        .db
        .query_all("SELECT DISTINCT key FROM property", params![], |r| r.string(0))
        .await?
        .into_iter()
        .filter(|spelling| canonical_property_key(spelling) == canonical)
        .collect();
    if spellings.is_empty() {
        return Ok((Vec::new(), false));
    }

    let keys = placeholders(spellings.len());
    let sql = format!(
        "SELECT value FROM (\
           SELECT p.value AS value, p.document_id AS document_id FROM property p \
           JOIN document ON document.id = p.document_id \
           WHERE p.key IN ({keys}) AND {NON_ARCHIVED_DOCUMENT_CONDITION} AND NOT {STORED_ARRAY_SQL} \
           UNION ALL \
           SELECT CAST(j.value AS TEXT), p.document_id FROM property p \
           JOIN document ON document.id = p.document_id, json_each(p.value) j \
           WHERE p.key IN ({keys}) AND {NON_ARCHIVED_DOCUMENT_CONDITION} AND {STORED_ARRAY_SQL}\
         ) \
         WHERE trim(value) <> '' AND substr(lower(value), 1, ?) = ? \
         GROUP BY value \
         HAVING count(DISTINCT document_id) >= ? \
         ORDER BY count(DISTINCT document_id) DESC, value \
         LIMIT ?"
    );
    let mut values: Params = Vec::new();
    for _ in 0..2 {
        for spelling in &spellings {
            values.push(spelling.into_value());
        }
    }
    values.push((prefix.chars().count() as i64).into_value());
    values.push(prefix.clone().into_value());
    values.push(options.min_documents.into_value());
    values.push((options.limit as i64 + 1).into_value());
    let rows: Vec<String> = s.db.query_all(&sql, values, |r| r.string(0)).await?;
    Ok(page(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_text_serializes_lists_as_json() {
        assert_eq!(stored_text(&DocumentPropertyValue::Text("a".into())), "a");
        assert_eq!(
            stored_text(&DocumentPropertyValue::List(vec!["a".into(), "b".into()])),
            "[\"a\",\"b\"]"
        );
    }

    #[test]
    fn change_json_shapes() {
        let value = DocumentPropertyValue::Text("x".into());
        let changed = change_json("document_property_changed", "k", Some("text"), None, Some(&value));
        assert_eq!(changed["previousValue"], Value::Null);
        assert_eq!(changed["value"], "x");
        let deleted = change_json("document_property_deleted", "k", None, None, None);
        assert!(deleted.get("value").is_none());
        assert_eq!(deleted["propertyType"], Value::Null);
    }
}
