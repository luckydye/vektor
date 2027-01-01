use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::Rng;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::space::audit_logs::{create_audit_log, AuditDetails, AuditEvent, CreateAuditLogParams};
use crate::space::change_seq::{
    delete_document_row, document_tree_changed, document_tree_version, next_change_seq,
    property_keys_changed, touch_document, touch_documents, DocumentWriteOutcome,
    DocumentWriteResult, DocumentWriteValues,
};
use crate::documents::stored_content::{
    content_columns, delete_document_contents, delete_spilled_content, read_document_content,
    store_document_content,
    StoredDocumentContent,
};
use crate::documents::sql::{ARCHIVED_DOCUMENT_CONDITION, DOCUMENT_TYPE_UNALIASED_SQL, NON_ARCHIVED_DOCUMENT_CONDITION};
use crate::space::email_notification_preferences::delete_document_email_preferences;
use crate::files::store::{
    delete_files_for_references_tx, filter_accessible_files, readable_chat_session_ids, FileRow,
};
use crate::documents::property_store::PropertyRow;
use crate::documents::property_triggers::sync_property_triggers;
use crate::documents::revisions::{delete_revision_snapshots, get_revision_content};
use crate::blob::list_all_files;
use crate::db::cursor::{
    decode_seek_cursor, encode_seek_cursor, seek_before, split_page, CursorId, DEFAULT_PAGE_LIMIT,
};
use crate::db::{and_conditions, create_id, Condition, DocumentAction, IdType, Params, Row, SpaceStore};
use crate::documents::category_sort::collate_numeric;
use crate::documents::properties::{
    assert_writable_document_property_key, canonical_property_key, parse_stored_property_value,
    property_value_to_scalar, serialize_property_value, stored_value_to_text,
    serialize_trigger_value, stored_property_key, to_document_properties,
    to_document_properties_by_document, DocumentProperties, DocumentPropertyValue,
    TRIGGER_PROPERTY_TYPE,
};
use crate::documents::types::{
    allows_child_document_type, fallback_document_slug, is_reserved_document_slug,
    is_serialized_document_type, slugify, REPOSITORY_DOCUMENT_TYPE,
};
use crate::quota;
use crate::{params, Error, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMeta {
    pub id: String,
    pub slug: String,
    #[serde(rename = "type")]
    pub document_type: Option<String>,
    pub current_rev: i64,
    pub published_rev: Option<i64>,
    pub change_seq: i64,
    pub properties: DocumentProperties,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_types: Option<Map<String, Value>>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
    pub parent_id: Option<String>,
    pub readonly: bool,
    pub archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mention_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentWithProperties {
    #[serde(flatten)]
    pub meta: DocumentMeta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

pub const DOCUMENT_META_COLUMNS: &str = "id, slug, type, current_rev, published_rev, change_seq, \
     parent_id, created_at, updated_at, created_by, readonly, archived";

#[derive(Debug, Clone)]
pub struct DocumentMetaRow {
    pub id: String,
    pub slug: String,
    pub document_type: Option<String>,
    pub current_rev: i64,
    pub published_rev: Option<i64>,
    pub change_seq: i64,
    pub parent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
    pub readonly: bool,
    pub archived: bool,
}

impl DocumentMetaRow {
    pub const COLUMNS: &'static str = DOCUMENT_META_COLUMNS;

    pub fn from_row(r: &Row) -> Result<DocumentMetaRow> {
        Ok(DocumentMetaRow {
            id: r.string(0)?,
            slug: r.string(1)?,
            document_type: r.opt_string(2)?,
            current_rev: r.i64(3)?,
            published_rev: r.opt_i64(4)?,
            change_seq: r.i64(5)?,
            parent_id: r.opt_string(6)?,
            created_at: r.ts(7)?,
            updated_at: r.ts(8)?,
            created_by: r.string(9)?,
            readonly: r.bool(10)?,
            archived: r.bool(11)?,
        })
    }
}

fn to_document_meta(row: DocumentMetaRow, properties: DocumentProperties) -> DocumentMeta {
    DocumentMeta {
        id: row.id,
        slug: row.slug,
        document_type: row.document_type,
        current_rev: row.current_rev,
        published_rev: row.published_rev,
        change_seq: row.change_seq,
        properties,
        property_types: None,
        created_at: row.created_at,
        updated_at: row.updated_at,
        created_by: row.created_by,
        parent_id: row.parent_id.filter(|p| !p.is_empty()),
        readonly: row.readonly,
        archived: row.archived,
        mention_count: None,
        locked: None,
        file_url: None,
        file_size: None,
    }
}

fn non_archived() -> Condition {
    (NON_ARCHIVED_DOCUMENT_CONDITION.to_owned(), params![])
}

fn meta_property_select() -> String {
    let columns: Vec<String> =
        DOCUMENT_META_COLUMNS.split(',').map(|column| format!("d.{}", column.trim())).collect();
    format!(
        "SELECT {}, p.key, p.value, p.type FROM document d LEFT JOIN property p ON p.document_id = d.id",
        columns.join(", ")
    )
}

struct MetaPropertyRow {
    document: DocumentMetaRow,
    property: Option<(String, String, Option<String>)>,
}

impl MetaPropertyRow {
    fn from_row(r: &Row) -> Result<MetaPropertyRow> {
        let property = match r.opt_string(12)? {
            Some(key) => Some((key, r.opt_string(13)?.unwrap_or_default(), r.opt_string(14)?)),
            None => None,
        };
        Ok(MetaPropertyRow { document: DocumentMetaRow::from_row(r)?, property })
    }
}

pub(crate) async fn fetch_metas_with_properties(
    s: &SpaceStore,
    ids: &[String],
) -> Result<(Vec<DocumentMetaRow>, HashMap<String, DocumentProperties>)> {
    if ids.is_empty() {
        return Ok((Vec::new(), HashMap::new()));
    }
    let sql = format!("{} WHERE d.id IN ({{ids}})", meta_property_select());
    let rows = s.db.query_all_in(&sql, ids, MetaPropertyRow::from_row).await?;

    let mut seen: HashSet<String> = HashSet::new();
    let mut documents: Vec<DocumentMetaRow> = Vec::new();
    let mut property_rows: Vec<(String, String, String)> = Vec::new();
    for row in rows {
        if let Some((key, value, _)) = row.property {
            property_rows.push((row.document.id.clone(), key, value));
        }
        if seen.insert(row.document.id.clone()) {
            documents.push(row.document);
        }
    }
    let properties = to_document_properties_by_document(
        property_rows.iter().map(|(id, key, value)| (id.as_str(), key.as_str(), value.as_str())),
    );
    Ok((documents, properties))
}

pub(crate) async fn fetch_meta_rows(s: &SpaceStore, ids: &[String]) -> Result<Vec<DocumentMetaRow>> {
    let sql = format!("SELECT {} FROM document WHERE id IN ({{ids}})", DocumentMetaRow::COLUMNS);
    s.db.query_all_in(&sql, ids, DocumentMetaRow::from_row).await
}

async fn fetch_property_rows(s: &SpaceStore, document_ids: &[String]) -> Result<Vec<PropertyRow>> {
    let sql = format!("SELECT {} FROM property WHERE document_id IN ({{ids}})", PropertyRow::COLUMNS);
    s.db.query_all_in(&sql, document_ids, PropertyRow::from_row).await
}

pub(crate) async fn fetch_properties_by_document(
    s: &SpaceStore,
    document_ids: &[String],
    keys: &[String],
) -> Result<HashMap<String, DocumentProperties>> {
    // Compared here because SQLite's lower() leaves letters like Ü alone.
    let rows = s
        .db
        .query_all_in(
            "SELECT document_id, key, value FROM property WHERE document_id IN ({ids})",
            document_ids,
            |r| {
                let key = r.string(1)?;
                Ok(if keys.contains(&canonical_property_key(&key)) {
                    Some((r.string(0)?, key, r.string(2)?))
                } else {
                    None
                })
            },
        )
        .await?;
    Ok(to_document_properties_by_document(
        rows.iter().flatten().map(|(id, key, value)| (id.as_str(), key.as_str(), value.as_str())),
    ))
}

fn properties_by_document(rows: &[PropertyRow]) -> HashMap<String, DocumentProperties> {
    to_document_properties_by_document(
        rows.iter().map(|row| (row.document_id.as_str(), row.key.as_str(), row.value.as_str())),
    )
}

async fn metas_in_id_order(s: &SpaceStore, ids: &[String]) -> Result<Vec<DocumentMeta>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = fetch_meta_rows(s, ids).await?;
    let by_id: HashMap<String, DocumentMetaRow> =
        rows.into_iter().map(|row| (row.id.clone(), row)).collect();
    let ordered: Vec<DocumentMetaRow> = ids.iter().filter_map(|id| by_id.get(id).cloned()).collect();
    attach_properties(s, ordered).await
}

async fn attach_properties(s: &SpaceStore, rows: Vec<DocumentMetaRow>) -> Result<Vec<DocumentMeta>> {
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let property_rows = fetch_property_rows(s, &ids).await?;
    let mut by_document = properties_by_document(&property_rows);
    Ok(rows
        .into_iter()
        .map(|row| {
            let properties = by_document.remove(&row.id).unwrap_or_default();
            to_document_meta(row, properties)
        })
        .collect())
}

pub(crate) async fn generate_unique_slug(
    s: &SpaceStore,
    base_title: &str,
    exclude_document_id: Option<&str>,
) -> Result<String> {
    let mut base_slug = slugify(base_title);
    if base_slug.is_empty() {
        base_slug = fallback_document_slug(&create_id(IdType::Document));
    }

    async fn is_taken(
        s: &SpaceStore,
        candidate: &str,
        exclude_document_id: Option<&str>,
    ) -> Result<bool> {
        if is_reserved_document_slug(candidate) {
            return Ok(true);
        }
        let existing: Option<String> = match exclude_document_id {
            Some(exclude) => {
                s.db.query_opt(
                    "SELECT id FROM document WHERE slug = ? AND id != ?",
                    params![candidate, exclude],
                    |r| r.string(0),
                )
                .await?
            }
            None => {
                s.db.query_opt(
                    "SELECT id FROM document WHERE slug = ?",
                    params![candidate],
                    |r| r.string(0),
                )
                .await?
            }
        };
        Ok(existing.is_some())
    }

    if !is_taken(s, &base_slug, exclude_document_id).await? {
        return Ok(base_slug);
    }

    const RANDOM_SUFFIX_RANGE: u32 = 10_000_000;
    const MAX_ATTEMPTS: usize = 5;
    for _ in 0..MAX_ATTEMPTS {
        let suffix = 1 + rand::thread_rng().gen_range(0..RANDOM_SUFFIX_RANGE);
        let candidate = format!("{base_slug}-{suffix}");
        if !is_taken(s, &candidate, exclude_document_id).await? {
            return Ok(candidate);
        }
    }

    let millis = s.now_ms();
    Ok(format!("{base_slug}-{millis}{}", rand::thread_rng().gen_range(0..1000)))
}

#[derive(Debug, Clone, Default)]
pub struct CreateDocumentOptions {
    pub properties: Option<Map<String, Value>>,
    pub parent_id: Option<String>,
    pub document_type: Option<String>,
    pub readonly: bool,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

pub(crate) async fn assert_document_can_parent(
    s: &SpaceStore,
    parent_id: &str,
    child_type: Option<&str>,
) -> Result<()> {
    let parent: Option<Option<String>> = s
        .db
        .query_opt("SELECT type FROM document WHERE id = ?", params![parent_id], |r| r.opt_string(0))
        .await?;
    let Some(parent_type) = parent else {
        return Err(Error::invalid("Parent document not found"));
    };
    if !allows_child_document_type(parent_type.as_deref(), child_type) {
        return Err(Error::invalid(
            "This document cannot contain documents of this type",
        ));
    }
    Ok(())
}

pub enum CreateDocumentOutcome {
    Created(DocumentWithProperties),
    /// The document that already carries the unique property.
    Taken(DocumentMeta),
}

/// Stores the content and creates the document around it, or neither.
pub(crate) async fn create_document(
    s: &SpaceStore,
    slug: &str,
    content: &str,
    options: CreateDocumentOptions,
) -> Result<DocumentWithProperties> {
    match create_unless_taken(s, slug, content, None, options).await? {
        CreateDocumentOutcome::Created(document) => Ok(document),
        CreateDocumentOutcome::Taken(_) => unreachable!("no unique property was asked for"),
    }
}

/// Creates the document only while no other carries the same value for its property `unique_key`.
pub(crate) async fn create_unique_document(
    s: &SpaceStore,
    slug: &str,
    content: &str,
    unique_key: &str,
    options: CreateDocumentOptions,
) -> Result<CreateDocumentOutcome> {
    let raw = options
        .properties
        .as_ref()
        .and_then(|properties| properties.get(unique_key))
        .ok_or_else(|| Error::invalid(format!("\"{unique_key}\" names no supplied property")))?;
    let key = stored_property_key(unique_key);
    let value = stored_initial_value(&key, raw)?.0;
    create_unless_taken(s, slug, content, Some((key, value)), options).await
}

async fn create_unless_taken(
    s: &SpaceStore,
    slug: &str,
    content: &str,
    unique: Option<(String, String)>,
    options: CreateDocumentOptions,
) -> Result<CreateDocumentOutcome> {
    quota::check_document_create(s).await?;
    let id = create_id(IdType::Document);
    let document_type = options.document_type.as_deref().filter(|t| !t.is_empty());
    let stored = store_document_content(s, &id, document_type, content).await?;
    let content_key = stored.content_key.clone();
    let slug = slug.to_owned();
    let outcome = s
        .tx(move |tx| async move {
            if let Some((key, value)) = &unique {
                if let Some(holder) = find_document_by_property(&tx, key, value).await? {
                    return Ok(CreateDocumentOutcome::Taken(holder));
                }
            }
            let document = create_stored_document(&tx, &slug, stored, options).await?;
            Ok(CreateDocumentOutcome::Created(document))
        })
        .await;
    if let (Err(_) | Ok(CreateDocumentOutcome::Taken(_)), Some(key)) = (&outcome, &content_key) {
        delete_spilled_content(s, key).await?;
    }
    outcome
}

/// An initial property as its column text and type; it is given bare or as `{ value, type }`.
fn stored_initial_value(key: &str, raw: &Value) -> Result<(String, Option<String>)> {
    let (value, property_type) = match raw {
        Value::Object(object) if object.contains_key("value") => {
            (&object["value"], object.get("type").and_then(Value::as_str))
        }
        _ => (raw, None),
    };
    let stored = if property_type == Some(TRIGGER_PROPERTY_TYPE) {
        serialize_trigger_value(key, value)?
    } else {
        serialize_property_value(value)
    };
    Ok((stored, property_type.map(str::to_owned)))
}

async fn create_stored_document(
    s: &SpaceStore,
    slug: &str,
    stored: StoredDocumentContent,
    options: CreateDocumentOptions,
) -> Result<DocumentWithProperties> {
    let created_by = s.actor().creator()?.to_owned();
    let document_type: Option<String> = options.document_type.clone().filter(|t| !t.is_empty());
    let parent_id: Option<String> = options.parent_id.clone().filter(|p| !p.is_empty());
    if let Some(parent_id) = &parent_id {
        assert_document_can_parent(s, parent_id, document_type.as_deref()).await?;
    }
    let initial_properties: Map<String, Value> = options.properties.clone().unwrap_or_default();
    for key in initial_properties.keys() {
        assert_writable_document_property_key(&stored_property_key(key))?;
    }
    let id = stored.document_id.clone();
    let content = stored.content.clone();
    let now = s.now_secs();
    let document_created_at = options.created_at.unwrap_or(now);
    let document_updated_at = options.updated_at.unwrap_or(now);

    let unique_slug = generate_unique_slug(s, slug, None).await?;

    let change_seq = {
        let (id, unique_slug, document_type, parent_id, created_by) = (
            id.clone(),
            unique_slug.clone(),
            document_type.clone(),
            parent_id.clone(),
            created_by.to_owned(),
        );
        let columns = content_columns(&stored);
        let readonly = options.readonly;
        s.tx(move |tx| async move {
            quota::check_document_create(&tx).await?;
            let allocated = next_change_seq(&tx).await?;
            tx.db
                .execute(
                    "INSERT INTO document (id, slug, type, content, content_key, current_rev, \
                     published_rev, change_seq, created_by, parent_id, archived, readonly, \
                     created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, 0, ?, ?, ?)",
                    params![
                        &id,
                        &unique_slug,
                        document_type,
                        columns.content,
                        columns.content_key,
                        allocated,
                        &created_by,
                        parent_id,
                        readonly,
                        document_created_at,
                        document_updated_at
                    ],
                )
                .await?;
            Ok(allocated)
        })
        .await?
    };
    document_tree_changed(s);

    let mut entry_positions: HashMap<String, usize> = HashMap::new();
    let mut initial_entries: Vec<(String, String, Value)> = Vec::new();
    for (key, raw) in initial_properties.iter() {
        let canonical = canonical_property_key(key);
        let entry = (canonical.clone(), stored_property_key(key), raw.clone());
        match entry_positions.get(&canonical) {
            Some(index) => initial_entries[*index] = entry,
            None => {
                entry_positions.insert(canonical, initial_entries.len());
                initial_entries.push(entry);
            }
        }
    }

    let mut stored_properties = DocumentProperties::new();
    for (_, key, raw) in &initial_entries {
        let (stored_value, prop_type) = stored_initial_value(key, raw)?;
        stored_properties.insert(key.clone(), parse_stored_property_value(&stored_value).to_json());
        s.db.execute(
            "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![create_id(IdType::Property), &id, key, &stored_value, prop_type, now, now],
        )
        .await?;
    }

    if !stored_properties.is_empty() {
        property_keys_changed(s);
    }
    let written_keys: HashSet<String> =
        initial_entries.iter().map(|(canonical, _, _)| canonical.clone()).collect();
    sync_property_triggers(s, &id, &written_keys).await?;
    s.document_changed(&id, DocumentAction::Created, true);
    s.schedule_search_refresh(&id);

    let mut log = CreateAuditLogParams::new(id.clone(), AuditEvent::Create);
    log.space_id = Some(s.space_id.clone());
    log.details = Some(AuditDetails::message("Document created"));
    create_audit_log(s, log).await?;

    Ok(DocumentWithProperties {
        meta: DocumentMeta {
            id,
            slug: unique_slug,
            document_type,
            current_rev: 0,
            published_rev: None,
            change_seq,
            properties: stored_properties,
            property_types: None,
            created_at: document_created_at,
            updated_at: document_updated_at,
            created_by: created_by.to_owned(),
            parent_id,
            readonly: options.readonly,
            archived: false,
            mention_count: None,
            locked: None,
            file_url: None,
            file_size: None,
        },
        content: Some(content),
    })
}

pub(crate) async fn get_document(s: &SpaceStore, id: &str) -> Result<Option<DocumentMeta>> {
    let sql = format!("{} WHERE d.id = ?", meta_property_select());
    let rows = s.db.query_all(&sql, params![id], MetaPropertyRow::from_row).await?;
    let mut rows = rows.into_iter();
    let Some(first) = rows.next() else {
        return Ok(None);
    };
    let props: Vec<(String, String, Option<String>)> = first
        .property
        .into_iter()
        .chain(rows.filter_map(|row| row.property))
        .collect();

    let properties =
        to_document_properties(props.iter().map(|(key, value, _)| (key.as_str(), value.as_str())));
    let mut meta = to_document_meta(first.document, properties);
    let mut types = Map::new();
    for (key, _, property_type) in &props {
        types.insert(key.clone(), serde_json::json!(property_type));
    }
    meta.property_types = Some(types);
    Ok(Some(meta))
}

pub(crate) async fn find_document_by_property(
    s: &SpaceStore,
    key: &str,
    value: &str,
) -> Result<Option<DocumentMeta>> {
    let document_id: Option<String> = s
        .db
        .query_opt(
            "SELECT document_id FROM property WHERE key = ? AND value = ?",
            params![key, value],
            |r| r.string(0),
        )
        .await?;
    match document_id {
        Some(document_id) => get_document(s, &document_id).await,
        None => Ok(None),
    }
}

pub(crate) async fn get_documents_by_ids(
    s: &SpaceStore,
    ids: &[String],
) -> Result<HashMap<String, DocumentMeta>> {
    let mut seen: HashSet<&String> = HashSet::new();
    let unique: Vec<String> = ids.iter().filter(|id| seen.insert(*id)).cloned().collect();
    let (rows, mut properties) = fetch_metas_with_properties(s, &unique).await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let props = properties.remove(&row.id).unwrap_or_default();
            (row.id.clone(), to_document_meta(row, props))
        })
        .collect())
}

pub(crate) async fn get_document_content(s: &SpaceStore, id: &str) -> Result<Option<String>> {
    let row: Option<(String, Option<String>)> = s
        .db
        .query_opt(
            "SELECT content, content_key FROM document WHERE id = ?",
            params![id],
            |r| Ok((r.string(0)?, r.opt_string(1)?)),
        )
        .await?;
    match row {
        Some((content, content_key)) => {
            Ok(Some(read_document_content(s, &content, content_key.as_deref()).await?))
        }
        None => Ok(None),
    }
}

pub(crate) async fn get_document_auth_state(s: &SpaceStore, id: &str) -> Result<Option<bool>> {
    let sql = format!(
        "SELECT CASE WHEN {ARCHIVED_DOCUMENT_CONDITION} THEN 1 ELSE 0 END FROM document WHERE id = ?"
    );
    Ok(s.db.query_opt(&sql, params![id], |r| r.i64(0)).await?.map(|archived| archived == 1))
}

pub(crate) async fn document_is_readonly_by_id(s: &SpaceStore, id: &str) -> Result<bool> {
    Ok(s.db
        .query_opt("SELECT readonly FROM document WHERE id = ?", params![id], |r| r.bool(0))
        .await?
        .unwrap_or(true))
}

pub(crate) async fn get_document_by_slug(s: &SpaceStore, slug: &str) -> Result<Option<DocumentMeta>> {
    let id: Option<String> = s
        .db
        .query_opt("SELECT id FROM document WHERE slug = ?", params![slug], |r| r.string(0))
        .await?;
    match id {
        Some(id) => get_document(s, &id).await,
        None => Ok(None),
    }
}

/// A canvas's content is written through its live room by the server process;
/// for canvases this only records the update on the document.
pub(crate) async fn update_document(
    s: &SpaceStore,
    id: &str,
    content: &str,
    document_type: Option<Option<String>>,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteOutcome<DocumentWithProperties>> {
    let Some(existing) = get_document(s, id).await? else {
        return Ok(DocumentWriteOutcome::Missing);
    };

    let now = s.now_secs();
    let next_type: Option<String> = match &document_type {
        None => existing.document_type.clone(),
        Some(next) => next.clone(),
    };
    if (existing.document_type.as_deref() == Some("canvas")) != (next_type.as_deref() == Some("canvas")) {
        return Err(Error::invalid("A document cannot change to or from a canvas"));
    }
    let canvas = next_type.as_deref() == Some("canvas");
    let not_readonly = Some(("document.readonly = 0".to_owned(), params![]));

    let stored = if canvas { None } else { Some(store_document_content(s, id, next_type.as_deref(), content).await?) };
    let content = stored.as_ref().map_or_else(|| content.to_owned(), |stored| stored.content.clone());
    let written = touch_document(
        s,
        id,
        DocumentWriteValues {
            content: stored,
            updated_at: Some(now),
            document_type: if next_type == existing.document_type {
                None
            } else {
                Some(next_type.clone())
            },
            ..Default::default()
        },
        expected,
        not_readonly,
    )
    .await?;
    let DocumentWriteResult::Written { change_seq } = written else {
        return match get_document(s, id).await? {
            None => Ok(DocumentWriteOutcome::Missing),
            Some(current) if current.readonly => Err(readonly_error(id)),
            Some(_) => Ok(DocumentWriteOutcome::Conflict),
        };
    };
    s.schedule_search_refresh(id);

    Ok(DocumentWriteOutcome::Ok(DocumentWithProperties {
        meta: DocumentMeta {
            id: id.to_owned(),
            slug: existing.slug,
            document_type: next_type,
            current_rev: existing.current_rev,
            published_rev: existing.published_rev,
            change_seq,
            properties: existing.properties,
            property_types: None,
            created_at: existing.created_at,
            updated_at: now,
            created_by: existing.created_by,
            parent_id: existing.parent_id,
            readonly: existing.readonly,
            archived: existing.archived,
            mention_count: None,
            locked: None,
            file_url: None,
            file_size: None,
        },
        content: Some(content),
    }))
}

pub(crate) fn readonly_error(id: &str) -> Error {
    Error::Readonly(format!("Document {id} is readonly"))
}

/// Locks or unlocks a document's content; everything else about it stays writable.
pub(crate) async fn set_document_readonly(
    s: &SpaceStore,
    id: &str,
    readonly: bool,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    let id = id.to_owned();
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    s.tx(move |tx| async move {
        let values = DocumentWriteValues { readonly: Some(readonly), ..Default::default() };
        let written = touch_document(&tx, &id, values, expected.as_deref(), None).await?;
        if written.is_ok() && tx.actor().user_id().is_some() {
            let (event, message) = if readonly {
                (AuditEvent::Lock, "Document set to readonly")
            } else {
                (AuditEvent::Unlock, "Document readonly removed")
            };
            let mut log = CreateAuditLogParams::new(id.clone(), event);
            log.space_id = Some(tx.space_id.clone());
            log.details = Some(AuditDetails::message(message));
            create_audit_log(&tx, log).await?;
        }
        Ok(written)
    })
    .await
}

async fn revoke_document_grants(s: &SpaceStore, id: &str) -> Result<()> {
    s.db.execute(
        "DELETE FROM acl WHERE resource_type IN ('document', 'document_tree') AND resource_id = ?",
        params![id],
    )
    .await?;
    Ok(())
}

async fn set_archived(
    s: &SpaceStore,
    id: &str,
    archived: bool,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    let id = id.to_owned();
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    s.tx(move |tx| async move {
        let written = touch_document(
            &tx,
            &id,
            DocumentWriteValues {
                archived: Some(archived),
                updated_at: Some(s.now_secs()),
                ..Default::default()
            },
            expected.as_deref(),
            None,
        )
        .await?;
        if written.is_ok() && tx.actor().user_id().is_some() {
            let (event, message) = if archived {
                (AuditEvent::Archive, "Document archived")
            } else {
                (AuditEvent::Restore, "Document restored")
            };
            let mut log = CreateAuditLogParams::new(id.clone(), event);
            log.space_id = Some(tx.space_id.clone());
            log.details = Some(AuditDetails::message(message));
            create_audit_log(&tx, log).await?;
        }
        Ok(written)
    })
    .await
}

pub(crate) async fn archive_document(
    s: &SpaceStore,
    id: &str,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    set_archived(s, id, true, expected).await
}

pub(crate) async fn restore_document(
    s: &SpaceStore,
    id: &str,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    set_archived(s, id, false, expected).await
}

pub(crate) async fn delete_document(
    s: &SpaceStore,
    id: &str,
    expected: Option<&[i64]>,
) -> Result<bool> {
    let existing_type: Option<Option<String>> = s
        .db
        .query_opt("SELECT type FROM document WHERE id = ?", params![id], |r| r.opt_string(0))
        .await?;
    let was_repository = existing_type.flatten().as_deref() == Some(REPOSITORY_DOCUMENT_TYPE);
    let series_ids = crate::series::catalog::series_ids_for_document(s, id).await?;

    let stored_files: Option<Vec<String>> = {
        let id = id.to_owned();
        let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
        s.tx(move |tx| async move {
            let children: Vec<String> = tx
                .db
                .query_all("SELECT id FROM document WHERE parent_id = ?", params![&id], |r| r.string(0))
                .await?;

            if !delete_document_row(&tx, &id, expected.as_deref()).await? {
                return Ok(None);
            }

            let files = delete_files_for_references_tx(&tx, std::slice::from_ref(&id)).await?;

            touch_documents(
                &tx,
                &children,
                DocumentWriteValues { updated_at: Some(s.now_secs()), ..Default::default() },
            )
            .await?;

            if tx.actor().user_id().is_some() {
                let mut log = CreateAuditLogParams::new(id.clone(), AuditEvent::Delete);
                log.space_id = Some(tx.space_id.clone());
                log.details = Some(AuditDetails::message("Document deleted"));
                create_audit_log(&tx, log).await?;
            }

            delete_document_email_preferences(&tx, &id).await?;
            revoke_document_grants(&tx, &id).await?;
            tx.db
                .execute(
                    "DELETE FROM comment WHERE resource_type = 'document' AND resource_id = ?",
                    params![&id],
                )
                .await?;

            Ok(Some(files))
        })
        .await?
    };
    let Some(stored_files) = stored_files else {
        return Ok(false);
    };

    if let Err(error) = crate::series::catalog::delete_series_objects(s, &series_ids).await {
        eprintln!("warn: failed to delete series objects of {id}: {error}");
    }
    if let Err(error) = delete_revision_snapshots(s, id).await {
        eprintln!("warn: failed to delete revision snapshots of {id}: {error}");
    }
    if let Err(error) = delete_document_contents(s, id).await {
        eprintln!("warn: failed to delete document content of {id}: {error}");
    }
    if was_repository {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(git) = &s.deps().git {
            if let Err(error) = git.delete(&s.space_id, id).await {
                eprintln!("warn: failed to delete repository objects of {id}: {error}");
            }
        }
    }
    for path in stored_files {
        if let Err(error) = crate::files::ingest::delete_upload(s, &path).await {
            eprintln!("warn: failed to delete document file {path} of {id}: {error}");
        }
    }

    Ok(true)
}

async fn sync_file_index(s: &SpaceStore) -> Result<()> {
    let disk_files = list_all_files(s.blobs.as_ref(), &s.space_id, None).await?;
    if disk_files.is_empty() {
        return Ok(());
    }

    let indexed: HashSet<String> = s
        .db
        .query_all("SELECT path FROM file", params![], |r| r.string(0))
        .await?
        .into_iter()
        .collect();
    let to_index: Vec<_> = disk_files.iter().filter(|f| !indexed.contains(&f.key)).take(200).collect();
    for file in to_index {
        let name = file.key.rsplit('/').next().unwrap_or(&file.key).to_owned();
        let (dimensions, extracted) =
            crate::files::ingest::inspect_stored_file(s, &file.key, file.size, &name, None).await?;
        let url = s.deps().upload_urls.url(&s.space_id, &file.key);
        let updated_at = file
            .updated_at
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        s.db.execute(
            "INSERT INTO file (path, reference_id, original_name, mime_type, size, width, height, \
             url, updated_at, extracted_text) VALUES (?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT DO NOTHING",
            params![
                &file.key,
                name,
                file.size as i64,
                dimensions.as_ref().map(|d| d.width as i64),
                dimensions.as_ref().map(|d| d.height as i64),
                url,
                updated_at,
                extracted
            ],
        )
        .await?;
    }
    Ok(())
}

pub fn file_row_to_document(f: &FileRow) -> DocumentMeta {
    let mut properties = DocumentProperties::new();
    if let Some(name) = f.original_name.as_ref().filter(|n| !n.is_empty()) {
        properties.insert("title".to_owned(), Value::String(name.clone()));
    }
    if let Some(mime) = f.mime_type.as_ref().filter(|m| !m.is_empty()) {
        properties.insert("mimeType".to_owned(), Value::String(mime.clone()));
    }
    let updated = f.updated_at.unwrap_or(0);
    DocumentMeta {
        id: f.path.clone(),
        slug: f.path.clone(),
        document_type: Some("file".to_owned()),
        current_rev: 0,
        published_rev: None,
        change_seq: 0,
        properties,
        property_types: None,
        created_at: updated,
        updated_at: updated,
        created_by: String::new(),
        parent_id: None,
        readonly: true,
        archived: false,
        mention_count: None,
        locked: None,
        file_url: f.url.clone(),
        file_size: f.size,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListCursor {
    pub updated_at_ms: i64,
    pub id: String,
}

pub fn encode_list_cursor(updated_at: i64, id: &str) -> String {
    encode_seek_cursor(updated_at * 1000, &CursorId::Text(id.to_owned()))
}

pub fn decode_list_cursor(cursor: &str) -> Option<ListCursor> {
    let pos = decode_seek_cursor(cursor, false)?;
    match pos.id {
        CursorId::Text(id) => Some(ListCursor { updated_at_ms: pos.t, id }),
        CursorId::Number(_) => None,
    }
}

impl ListCursor {
    fn is_before(&self, updated_at: i64, id: &str) -> bool {
        let row_ms = updated_at * 1000;
        row_ms < self.updated_at_ms || (row_ms == self.updated_at_ms && id < self.id.as_str())
    }

    fn seek_condition(&self) -> Condition {
        seek_before("document.updated_at", "document.id", self.updated_at_ms.div_euclid(1000), &self.id)
    }
}

async fn count_documents(s: &SpaceStore, condition: &Condition) -> Result<i64> {
    let sql = format!("SELECT count(*) FROM document WHERE {}", condition.0);
    Ok(s.db.query_scalar_i64(&sql, condition.1.clone()).await?.unwrap_or(0))
}

struct DocumentPage {
    ids: Vec<String>,
    total: usize,
    next_cursor: Option<String>,
}

async fn readable_document_page(
    s: &SpaceStore,
    condition: &Condition,
    readable: &HashSet<String>,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<DocumentPage> {
    let sql = format!(
        "SELECT id, updated_at FROM document WHERE {} ORDER BY updated_at DESC, id DESC",
        condition.0
    );
    let all: Vec<(String, i64)> = s
        .db
        .query_all(&sql, condition.1.clone(), |r| Ok((r.string(0)?, r.ts(1)?)))
        .await?;
    let visible: Vec<(String, i64)> = all.into_iter().filter(|(id, _)| readable.contains(id)).collect();

    let mut start = 0;
    if let Some(pos) = cursor.and_then(decode_list_cursor) {
        start = visible
            .iter()
            .position(|(id, updated_at)| pos.is_before(*updated_at, id))
            .unwrap_or(visible.len());
    }
    let page_limit = limit.unwrap_or(visible.len());
    let end = (start + page_limit).min(visible.len());
    let page = &visible[start.min(visible.len())..end];
    let next_cursor = match page.last() {
        Some((id, updated_at)) if start + page_limit < visible.len() => {
            Some(encode_list_cursor(*updated_at, id))
        }
        _ => None,
    };
    Ok(DocumentPage {
        ids: page.iter().map(|(id, _)| id.clone()).collect(),
        total: visible.len(),
        next_cursor,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSort {
    pub key: String,
    pub descending: bool,
}

fn compare_sort_rows(
    descending: bool,
    a: &(String, String),
    b: &(String, String),
) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    if a.1.is_empty() != b.1.is_empty() {
        return if a.1.is_empty() { Ordering::Greater } else { Ordering::Less };
    }
    let by_value = collate_numeric(&a.1, &b.1);
    let by_value = if descending { by_value.reverse() } else { by_value };
    by_value.then_with(|| a.0.cmp(&b.0))
}

async fn sorted_document_page(
    s: &SpaceStore,
    condition: &Condition,
    readable: Option<&HashSet<String>>,
    limit: Option<usize>,
    cursor: Option<&str>,
    sort: &DocumentSort,
) -> Result<DocumentPage> {
    let key = canonical_property_key(&sort.key);
    let key_condition =
        if key.starts_with('_') { "property.key = ?" } else { "lower(property.key) = ?" };
    let sql = format!(
        "SELECT document.id, property.value FROM document LEFT JOIN property \
         ON property.document_id = document.id AND {key_condition} WHERE {}",
        condition.0
    );
    let mut values: Params = params![&key];
    values.extend(condition.1.iter().cloned());
    let rows: Vec<(String, Option<String>)> = s
        .db
        .query_all(&sql, values, |r| Ok((r.string(0)?, r.opt_string(1)?)))
        .await?;

    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, String> = HashMap::new();
    for (id, value) in rows {
        match by_id.get_mut(&id) {
            Some(existing) => {
                if existing.is_empty() {
                    *existing = value.unwrap_or_default();
                }
            }
            None => {
                order.push(id.clone());
                by_id.insert(id, value.unwrap_or_default());
            }
        }
    }

    let mut visible: Vec<(String, String)> = order
        .into_iter()
        .filter(|id| readable.map(|set| set.contains(id)).unwrap_or(true))
        .map(|id| {
            let value = by_id.remove(&id).unwrap_or_default();
            (id, value)
        })
        .collect();
    visible.sort_by(|a, b| compare_sort_rows(sort.descending, a, b));

    let mut start = 0;
    if let Some(cursor) = cursor {
        let decoded = URL_SAFE_NO_PAD
            .decode(cursor)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let pos = match decoded.as_ref().and_then(|v| Some((v.get("v")?.as_str()?, v.get("id")?.as_str()?))) {
            Some((value, id)) => (id.to_owned(), value.to_owned()),
            None => return Err(Error::invalid("Invalid sort cursor")),
        };
        start = visible
            .iter()
            .position(|row| compare_sort_rows(sort.descending, row, &pos) == std::cmp::Ordering::Greater)
            .unwrap_or(visible.len());
    }
    let page_limit = limit.unwrap_or(visible.len());
    let end = (start + page_limit).min(visible.len());
    let page = &visible[start.min(visible.len())..end];
    let next_cursor = match page.last() {
        Some((id, value)) if start + page_limit < visible.len() => Some(
            URL_SAFE_NO_PAD.encode(serde_json::json!({ "v": value, "id": id }).to_string()),
        ),
        _ => None,
    };
    Ok(DocumentPage {
        ids: page.iter().map(|(id, _)| id.clone()).collect(),
        total: visible.len(),
        next_cursor,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentListing {
    pub documents: Vec<DocumentMeta>,
    pub total: i64,
    pub next_cursor: Option<String>,
}

async fn keyset_page(
    s: &SpaceStore,
    base: Condition,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<(Vec<DocumentMetaRow>, Option<String>)> {
    let mut parts = vec![base];
    if let Some(pos) = cursor.and_then(decode_list_cursor) {
        parts.push(pos.seek_condition());
    }
    let (condition, values) = and_conditions(parts);
    let limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    let sql = format!(
        "SELECT {} FROM document WHERE {condition} ORDER BY updated_at DESC, id DESC LIMIT {}",
        DocumentMetaRow::COLUMNS,
        limit + 1
    );
    let rows = s.db.query_all(&sql, values, DocumentMetaRow::from_row).await?;
    Ok(split_page(rows, limit, |last| encode_list_cursor(last.updated_at, &last.id)))
}

#[derive(Debug, Clone, Default)]
pub struct ListDocumentsOptions {
    pub limit: Option<usize>,
    pub document_type: Option<String>,
    pub exclude_type: Option<String>,
    pub readable: Option<HashSet<String>>,
    pub count_total: bool,
    pub cursor: Option<String>,
    pub include_files: bool,
}

pub(crate) async fn list_documents(s: &SpaceStore, options: ListDocumentsOptions) -> Result<DocumentListing> {
    let mut parts = vec![non_archived()];
    if let Some(kind) = &options.document_type {
        parts.push((
            format!("{DOCUMENT_TYPE_UNALIASED_SQL} = ?"),
            params![kind.to_lowercase()],
        ));
    }
    if let Some(kind) = &options.exclude_type {
        parts.push((
            format!("{DOCUMENT_TYPE_UNALIASED_SQL} IS NOT ?"),
            params![kind.to_lowercase()],
        ));
    }
    let base = and_conditions(parts);
    let cursor = options.cursor.as_deref();

    let (rows, total, next_cursor): (Vec<DocumentMetaRow>, i64, Option<String>) =
        if let Some(readable) = &options.readable {
            let page = readable_document_page(s, &base, readable, options.limit, cursor).await?;
            let rows = if page.ids.is_empty() {
                Vec::new()
            } else {
                let by_id: HashMap<String, DocumentMetaRow> = fetch_meta_rows(s, &page.ids)
                    .await?
                    .into_iter()
                    .map(|row| (row.id.clone(), row))
                    .collect();
                page.ids.iter().filter_map(|id| by_id.get(id).cloned()).collect()
            };
            (rows, page.total as i64, page.next_cursor)
        } else {
            let (rows, next_cursor) = keyset_page(s, base.clone(), options.limit, cursor).await?;
            let total = if options.count_total { count_documents(s, &base).await? } else { 0 };
            (rows, total, next_cursor)
        };
    let mut total = total;

    let mut results: Vec<DocumentMeta> = attach_properties(s, rows).await?;
    for doc in results.iter_mut() {
        if doc.document_type.as_deref().map(str::is_empty).unwrap_or(true) {
            doc.document_type = Some("document".to_owned());
        }
    }

    let wants_files = options.document_type.as_deref() == Some("file")
        || (options.include_files && options.document_type.is_none());
    if wants_files {
        let _ = sync_file_index(s).await;
        let sql = "SELECT path, reference_id, original_name, mime_type, size, width, height, url, updated_at, NULL \
                   FROM file ORDER BY updated_at DESC";
        let files = s.db.query_all(sql, params![], FileRow::from_row).await?;
        let readable_chats = readable_chat_session_ids(s, true).await?;
        let visible =
            filter_accessible_files(files, options.readable.as_ref(), Some(&readable_chats), true);
        let file_results: Vec<DocumentMeta> = visible.iter().map(file_row_to_document).collect();

        if options.document_type.as_deref() == Some("file") {
            let count = file_results.len() as i64;
            return Ok(DocumentListing { documents: file_results, total: count, next_cursor: None });
        }
        if cursor.is_none() {
            total += file_results.len() as i64;
            results.extend(file_results);
        }
    }

    Ok(DocumentListing { documents: results, total, next_cursor })
}

/// One page of the archive, newest first. Paged in SQL: the archive only grows,
/// so materialising it whole per page made reading it quadratic.
pub(crate) async fn list_archived_documents(
    s: &SpaceStore,
    parent_id: Option<&str>,
    readable: Option<&HashSet<String>>,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<(Vec<DocumentMeta>, Option<String>)> {
    let mut parts = vec![(ARCHIVED_DOCUMENT_CONDITION.to_owned(), params![])];
    if let Some(parent_id) = parent_id {
        parts.push(("document.parent_id = ?".to_owned(), params![parent_id]));
    }
    let base = and_conditions(parts);
    let limit = Some(limit.unwrap_or(DEFAULT_PAGE_LIMIT));
    match readable {
        Some(readable) => {
            let page = readable_document_page(s, &base, readable, limit, cursor).await?;
            Ok((metas_in_id_order(s, &page.ids).await?, page.next_cursor))
        }
        None => {
            let (rows, next_cursor) = keyset_page(s, base, limit, cursor).await?;
            Ok((attach_properties(s, rows).await?, next_cursor))
        }
    }
}

pub(crate) async fn list_pinned_documents(
    s: &SpaceStore,
    readable: Option<&HashSet<String>>,
) -> Result<Vec<DocumentMeta>> {
    let ids: Vec<String> = s
        .db
        .query_all(
            "SELECT document_id FROM property WHERE key = 'pinned' AND value = 'true'",
            params![],
            |r| r.string(0),
        )
        .await?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let by_id = get_documents_by_ids(s, &ids).await?;
    let mut docs: Vec<DocumentMeta> = by_id.into_values().filter(|doc| !doc.archived).collect();
    if let Some(readable) = readable {
        docs.retain(|doc| readable.contains(&doc.id));
    }
    Ok(docs)
}

#[derive(Default)]
struct MentionCounts(Mutex<HashMap<String, i64>>);

fn mention_count_cache(s: &SpaceStore) -> std::sync::Arc<MentionCounts> {
    s.state().cache::<MentionCounts>()
}

async fn count_mentions_for_user(s: &SpaceStore, document_id: &str, user_email: &str) -> Result<i64> {
    let doc: Option<(Option<i64>, Option<String>)> = s
        .db
        .query_opt(
            "SELECT published_rev, type FROM document WHERE id = ?",
            params![document_id],
            |r| Ok((r.opt_i64(0)?, r.opt_string(1)?)),
        )
        .await?;
    let Some((Some(published_rev), document_type)) = doc else {
        return Ok(0);
    };
    if published_rev == 0 || is_serialized_document_type(document_type.as_deref()) {
        return Ok(0);
    }

    let cache_key = format!("{document_id}:{published_rev}:{user_email}");
    let cache = mention_count_cache(s);
    if let Some(cached) = cache.0.lock().expect("cache poisoned").get(&cache_key) {
        return Ok(*cached);
    }

    let Some(html) = get_revision_content(s, document_id, published_rev).await? else {
        return Ok(0);
    };
    let mentions = crate::documents::mentions::extract_mentions_from_html(&html);
    let count = mentions.iter().filter(|mention| mention.email == user_email).count() as i64;
    cache.0.lock().expect("cache poisoned").insert(cache_key, count);
    Ok(count)
}

#[derive(Debug, Clone)]
struct LiveDocumentNode {
    id: String,
    parent_id: Option<String>,
    document_type: Option<String>,
}

#[derive(Default)]
struct TreeCache(Mutex<Option<(u64, std::sync::Arc<Vec<LiveDocumentNode>>)>>);

async fn live_document_nodes(s: &SpaceStore) -> Result<std::sync::Arc<Vec<LiveDocumentNode>>> {
    s.check_foreign_writes().await?;
    let cache = s.state().cache::<TreeCache>();
    let version = document_tree_version(s);
    if let Some((cached_version, nodes)) = &*cache.0.lock().expect("cache poisoned") {
        if *cached_version == version {
            return Ok(nodes.clone());
        }
    }

    let sql = format!(
        "SELECT id, parent_id, type FROM document WHERE {NON_ARCHIVED_DOCUMENT_CONDITION}"
    );
    let nodes = std::sync::Arc::new(
        s.db
            .query_all(&sql, params![], |r| {
                Ok(LiveDocumentNode {
                    id: r.string(0)?,
                    parent_id: r.opt_string(1)?,
                    document_type: r.opt_string(2)?,
                })
            })
            .await?,
    );
    *cache.0.lock().expect("cache poisoned") = Some((version, nodes.clone()));
    Ok(nodes)
}

pub(crate) async fn list_all_documents_by_categories(
    s: &SpaceStore,
    category_slugs: &[String],
    readable: Option<&HashSet<String>>,
    user_email: Option<&str>,
) -> Result<Vec<(String, Vec<DocumentMeta>)>> {
    let mut seen: HashSet<&String> = HashSet::new();
    let unique_slugs: Vec<String> = category_slugs
        .iter()
        .filter(|slug| !slug.is_empty() && seen.insert(*slug))
        .cloned()
        .collect();
    if unique_slugs.is_empty() {
        return Ok(Vec::new());
    }

    let nodes = live_document_nodes(s).await?;
    let parent_by_id_all: HashMap<&str, Option<&str>> = nodes
        .iter()
        .map(|node| (node.id.as_str(), node.parent_id.as_deref().filter(|p| !p.is_empty())))
        .collect();

    let readable_ids: HashSet<String> = match readable {
        Some(set) => nodes.iter().filter(|node| set.contains(&node.id)).map(|n| n.id.clone()).collect(),
        None => nodes.iter().map(|node| node.id.clone()).collect(),
    };

    let mut included_ids: HashSet<String> = readable_ids.clone();
    for id in &readable_ids {
        let mut parent_id: Option<&str> = parent_by_id_all.get(id.as_str()).copied().flatten();
        while let Some(parent) = parent_id {
            if included_ids.contains(parent) {
                break;
            }
            included_ids.insert(parent.to_owned());
            parent_id = parent_by_id_all.get(parent).copied().flatten();
        }
    }

    let mut slugs_by_doc_id: HashMap<String, Vec<String>> = HashMap::new();
    let tag_rows: Vec<(String, String)> = s
        .db
        .query_all(
            "SELECT document_id, value FROM property WHERE key IN ('category', 'collection')",
            params![],
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await?;
    for (document_id, value) in tag_rows {
        if !included_ids.contains(&document_id) {
            continue;
        }
        let tagged: Vec<String> = match parse_stored_property_value(&value) {
            DocumentPropertyValue::Text(text) => vec![text],
            DocumentPropertyValue::List(items) => items,
        };
        let slugs: Vec<String> = tagged.into_iter().filter(|slug| unique_slugs.contains(slug)).collect();
        if slugs.is_empty() {
            continue;
        }
        slugs_by_doc_id.entry(document_id).or_default().extend(slugs);
    }

    let mut doc_ids_by_slug: HashMap<String, HashSet<String>> =
        unique_slugs.iter().map(|slug| (slug.clone(), HashSet::new())).collect();

    for node in nodes.iter() {
        if !included_ids.contains(&node.id) {
            continue;
        }
        let mut chain: Vec<&str> = Vec::new();
        let mut current: Option<&str> = Some(node.id.as_str());
        while let Some(id) = current {
            chain.push(id);
            current = parent_by_id_all.get(id).copied().flatten();
            if chain.len() > nodes.len() {
                break;
            }
        }
        let mut slugs: HashSet<&String> = HashSet::new();
        for id in &chain {
            if let Some(found) = slugs_by_doc_id.get(*id) {
                slugs.extend(found.iter());
            }
        }
        for slug in slugs {
            if let Some(bucket) = doc_ids_by_slug.get_mut(slug) {
                for id in &chain {
                    bucket.insert((*id).to_owned());
                }
            }
        }
    }

    let record_ids: HashSet<&str> = nodes
        .iter()
        .filter(|node| node.document_type.as_deref() == Some("record"))
        .map(|node| node.id.as_str())
        .collect();
    let mut result_ids: HashSet<String> = HashSet::new();
    for ids in doc_ids_by_slug.values() {
        for id in ids {
            if parent_by_id_all.contains_key(id.as_str())
                && included_ids.contains(id)
                && !record_ids.contains(id.as_str())
            {
                result_ids.insert(id.clone());
            }
        }
    }
    let result_id_list: Vec<String> = result_ids.into_iter().collect();

    let mut rows = fetch_meta_rows(s, &result_id_list).await?;
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
    let mut results: Vec<DocumentMeta> = attach_properties(s, rows).await?;
    for doc in results.iter_mut() {
        if doc.document_type.as_deref().map(str::is_empty).unwrap_or(true) {
            doc.document_type = Some("document".to_owned());
        }
        doc.locked = Some(!readable_ids.contains(&doc.id));
    }

    let mut mention_count_by_doc_id: HashMap<String, i64> = HashMap::new();
    if let Some(email) = user_email.filter(|e| !e.is_empty()) {
        for doc in results.iter().filter(|doc| doc.locked != Some(true)) {
            let count = count_mentions_for_user(s, &doc.id, email).await?;
            mention_count_by_doc_id.insert(doc.id.clone(), count);
        }
    }

    let mut result: Vec<(String, Vec<DocumentMeta>)> = Vec::new();
    for slug in &unique_slugs {
        let empty = HashSet::new();
        let ids = doc_ids_by_slug.get(slug).unwrap_or(&empty);
        let bucket: Vec<DocumentMeta> = results
            .iter()
            .filter(|doc| ids.contains(&doc.id))
            .map(|doc| {
                let mut doc = doc.clone();
                if doc.locked == Some(true) {
                    let mut kept = DocumentProperties::new();
                    if let Some(title) = doc.properties.get("title") {
                        if crate::wire::truthy(title) {
                            kept.insert("title".to_owned(), title.clone());
                        }
                    }
                    doc.properties = kept;
                } else if user_email.filter(|e| !e.is_empty()).is_some() {
                    doc.mention_count = Some(mention_count_by_doc_id.get(&doc.id).copied().unwrap_or(0));
                }
                doc
            })
            .collect();
        result.push((slug.clone(), bucket));
    }
    Ok(result)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentParentChange {
    pub document_id: String,
    pub previous_parent_id: Option<String>,
    pub parent_id: Option<String>,
    pub change_seq: i64,
}

pub(crate) async fn set_document_parent(
    s: &SpaceStore,
    document_id: &str,
    parent_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<Option<DocumentParentChange>> {
    let document_id = document_id.to_owned();
    let parent_id: Option<String> = parent_id.map(str::to_owned).filter(|p| !p.is_empty());
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    s.tx(move |tx| async move {
        let existing: Option<(Option<String>, Option<String>)> = tx
            .db
            .query_opt(
                "SELECT parent_id, type FROM document WHERE id = ?",
                params![&document_id],
                |r| Ok((r.opt_string(0)?, r.opt_string(1)?)),
            )
            .await?;
        let Some((previous_parent, existing_type)) = existing else {
            return Err(Error::invalid("Child document not found"));
        };
        if parent_id.as_deref() == Some(document_id.as_str()) {
            return Err(Error::invalid(
                "Cannot set parent: document cannot be its own parent",
            ));
        }

        if let Some(parent) = &parent_id {
            assert_document_can_parent(&tx, parent, existing_type.as_deref()).await?;

            let mut ancestor_id: Option<String> = Some(parent.clone());
            let mut visited: HashSet<String> = HashSet::new();
            while let Some(current) = ancestor_id {
                if current == document_id || visited.contains(&current) {
                    return Err(Error::invalid(
                        "Cannot set parent: this would create a document cycle",
                    ));
                }
                visited.insert(current.clone());
                let ancestor: Option<Option<String>> = tx
                    .db
                    .query_opt(
                        "SELECT parent_id FROM document WHERE id = ?",
                        params![&current],
                        |r| r.opt_string(0),
                    )
                    .await?;
                match ancestor {
                    Some(next) => ancestor_id = next.filter(|p| !p.is_empty()),
                    None => break,
                }
            }
        }

        let written = touch_document(
            &tx,
            &document_id,
            DocumentWriteValues {
                parent_id: Some(parent_id.clone()),
                updated_at: Some(s.now_secs()),
                ..Default::default()
            },
            expected.as_deref(),
            None,
        )
        .await?;
        let DocumentWriteResult::Written { change_seq } = written else {
            return Ok(None);
        };

        Ok(Some(DocumentParentChange {
            document_id,
            previous_parent_id: previous_parent,
            parent_id,
            change_seq,
        }))
    })
    .await
}

#[derive(Debug, Clone, Default)]
pub struct DocumentChildrenOptions {
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub sort: Option<DocumentSort>,
}

pub(crate) async fn get_document_children(
    s: &SpaceStore,
    parent_id: &str,
    readable: Option<&HashSet<String>>,
    options: DocumentChildrenOptions,
) -> Result<DocumentListing> {
    let base = and_conditions(vec![("document.parent_id = ?".to_owned(), params![parent_id]), non_archived()]);
    let cursor = options.cursor.as_deref();

    let page: Option<DocumentPage> = match (&options.sort, readable) {
        (Some(sort), readable) => {
            Some(sorted_document_page(s, &base, readable, options.limit, cursor, sort).await?)
        }
        (None, Some(readable)) => {
            Some(readable_document_page(s, &base, readable, options.limit, cursor).await?)
        }
        (None, None) => None,
    };

    let (docs, total, next_cursor): (Vec<DocumentMeta>, i64, Option<String>) = match page {
        Some(page) => {
            let docs = metas_in_id_order(s, &page.ids).await?;
            (docs, page.total as i64, page.next_cursor)
        }
        None => {
            let (rows, next_cursor) = keyset_page(s, base, options.limit, cursor).await?;
            let total = rows.len() as i64 + if next_cursor.is_some() { 1 } else { 0 };
            (attach_properties(s, rows).await?, total, next_cursor)
        }
    };

    Ok(DocumentListing { documents: docs, total, next_cursor })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BreadcrumbItem {
    pub id: String,
    pub slug: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category_slug: Option<String>,
}

pub(crate) async fn get_document_breadcrumbs(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<BreadcrumbItem>> {
    let rows: Vec<(String, String, Option<String>, Option<String>, Option<String>)> = s
        .db
        .query_all(
            "WITH RECURSIVE ancestors(id, slug, parent_id) AS ( \
               SELECT id, slug, parent_id FROM document WHERE id = ? \
               UNION \
               SELECT d.id, d.slug, d.parent_id FROM document d JOIN ancestors a ON d.id = a.parent_id \
             ) \
             SELECT a.id, a.slug, a.parent_id, p.key, p.value \
             FROM ancestors a \
             LEFT JOIN property p ON p.document_id = a.id AND p.key IN ('title', 'category')",
            params![document_id],
            |r| {
                Ok((r.string(0)?, r.string(1)?, r.opt_string(2)?, r.opt_string(3)?, r.opt_string(4)?))
            },
        )
        .await?;

    struct Node {
        slug: String,
        parent_id: Option<String>,
        title: Option<String>,
        category: Option<String>,
    }
    let mut nodes: HashMap<String, Node> = HashMap::new();
    for (id, slug, parent_id, key, value) in rows {
        let node = nodes
            .entry(id)
            .or_insert_with(|| Node { slug, parent_id, title: None, category: None });
        match (key.as_deref(), value) {
            (Some("title"), Some(value)) => node.title = Some(value),
            (Some("category"), Some(value)) => node.category = Some(value),
            _ => {}
        }
    }

    let mut breadcrumbs: Vec<BreadcrumbItem> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    let mut current_id: Option<String> = Some(document_id.to_owned());
    while let Some(id) = current_id.filter(|id| !id.is_empty() && !visited.contains(id)) {
        visited.insert(id.clone());
        let Some(node) = nodes.remove(&id) else {
            break;
        };

        let title = match node.title.filter(|v| !v.is_empty()) {
            Some(value) => stored_value_to_text(&value),
            None => "Untitled".to_owned(),
        };
        let category_slug = node
            .category
            .filter(|v| !v.is_empty())
            .and_then(|value| property_value_to_scalar(Some(&parse_stored_property_value(&value))))
            .filter(|slug| !slug.is_empty());

        breadcrumbs.insert(0, BreadcrumbItem { id, slug: node.slug, title, category_slug });
        current_id = node.parent_id;
    }

    Ok(breadcrumbs)
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::sync::Arc;

    use crate::blob::LocalBlobStore;
    use crate::db::migrate::ensure_space_schema;
    use crate::db::{NoopSink, Source, SpaceStore};
    use crate::params;

    pub(crate) async fn temp_space_store() -> (tempfile::TempDir, SpaceStore) {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::open_local(dir.path().join("space.db")).await.unwrap();
        let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")));
        let s = SpaceStore::open("space_test", source, blobs, Arc::new(NoopSink), Default::default())
            .await
            .unwrap();
        ensure_space_schema(&s.db).await.unwrap();
        (dir, s)
    }

    pub(crate) async fn insert_document(
        s: &SpaceStore,
        id: &str,
        parent_id: Option<&str>,
        updated_at: i64,
    ) {
        s.db.execute(
            "INSERT INTO document (id, slug, parent_id, created_at, updated_at, created_by, content) \
             VALUES (?, ?, ?, ?, ?, 'user_1', '')",
            params![id, format!("slug-{id}"), parent_id, updated_at, updated_at],
        )
        .await
        .unwrap();
    }

    pub(crate) async fn insert_property(
        s: &SpaceStore,
        document_id: &str,
        key: &str,
        value: &str,
        property_type: Option<&str>,
    ) {
        s.db.execute(
            "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 0, 0)",
            params![format!("{document_id}-{key}"), document_id, key, value, property_type],
        )
        .await
        .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{insert_document, insert_property, temp_space_store};
    use super::*;

    #[tokio::test]
    async fn get_document_reads_properties_and_types_in_one_join() {
        let (_dir, s) = temp_space_store().await;
        insert_document(&s, "a", None, 10).await;
        insert_document(&s, "b", None, 10).await;
        insert_property(&s, "a", "title", "Alpha", None).await;
        insert_property(&s, "a", "due", "2024-01-05", Some("date")).await;

        let a = get_document(&s, "a").await.unwrap().unwrap();
        assert_eq!(a.slug, "slug-a");
        assert_eq!(a.properties.get("title").and_then(Value::as_str), Some("Alpha"));
        assert_eq!(a.properties.len(), 2);
        let types = a.property_types.unwrap();
        assert_eq!(types.get("due"), Some(&serde_json::json!("date")));
        assert_eq!(types.get("title"), Some(&Value::Null));

        let b = get_document(&s, "b").await.unwrap().unwrap();
        assert!(b.properties.is_empty());
        assert_eq!(b.property_types, Some(Map::new()));

        assert!(get_document(&s, "missing").await.unwrap().is_none());

        let ids = ["a", "b", "a", "missing"].map(String::from);
        let by_id = get_documents_by_ids(&s, &ids).await.unwrap();
        assert_eq!(by_id.len(), 2);
        assert_eq!(by_id["a"].properties.len(), 2);
        assert!(by_id["b"].properties.is_empty());
        assert!(get_documents_by_ids(&s, &[]).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn breadcrumbs_walk_the_chain_in_one_query_and_stop_on_cycles() {
        let (_dir, s) = temp_space_store().await;
        insert_document(&s, "root", None, 1).await;
        insert_document(&s, "mid", Some("root"), 1).await;
        insert_document(&s, "leaf", Some("mid"), 1).await;
        insert_property(&s, "root", "title", "Root", None).await;
        insert_property(&s, "root", "category", "notes", None).await;
        insert_property(&s, "leaf", "title", "Leaf", None).await;
        insert_property(&s, "leaf", "status", "ignored", None).await;

        let crumbs = get_document_breadcrumbs(&s, "leaf").await.unwrap();
        let summary: Vec<(&str, &str, Option<&str>)> = crumbs
            .iter()
            .map(|c| (c.id.as_str(), c.title.as_str(), c.category_slug.as_deref()))
            .collect();
        assert_eq!(
            summary,
            vec![("root", "Root", Some("notes")), ("mid", "Untitled", None), ("leaf", "Leaf", None)]
        );
        assert_eq!(crumbs[1].slug, "slug-mid");

        s.db.execute("UPDATE document SET parent_id = 'leaf' WHERE id = 'root'", params![])
            .await
            .unwrap();
        let cyclic = get_document_breadcrumbs(&s, "leaf").await.unwrap();
        let ids: Vec<&str> = cyclic.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["root", "mid", "leaf"]);

        assert!(get_document_breadcrumbs(&s, "missing").await.unwrap().is_empty());
    }

    #[test]
    fn list_cursor_round_trip_and_ordering() {
        let cursor = encode_list_cursor(1_700_000_000, "doc_b");
        let pos = decode_list_cursor(&cursor).unwrap();
        assert_eq!(pos, ListCursor { updated_at_ms: 1_700_000_000_000, id: "doc_b".into() });
        assert!(pos.is_before(1_699_999_999, "doc_z"));
        assert!(pos.is_before(1_700_000_000, "doc_a"));
        assert!(!pos.is_before(1_700_000_000, "doc_b"));
        assert!(!pos.is_before(1_700_000_001, "doc_a"));
        assert_eq!(decode_list_cursor("garbage"), None);
    }

    #[test]
    fn sort_rows_put_empty_values_last_either_way() {
        let a = ("a".to_owned(), "apple".to_owned());
        let b = ("b".to_owned(), "".to_owned());
        assert_eq!(compare_sort_rows(false, &a, &b), std::cmp::Ordering::Less);
        assert_eq!(compare_sort_rows(true, &a, &b), std::cmp::Ordering::Less);
        let c = ("c".to_owned(), "banana".to_owned());
        assert_eq!(compare_sort_rows(false, &a, &c), std::cmp::Ordering::Less);
        assert_eq!(compare_sort_rows(true, &a, &c), std::cmp::Ordering::Greater);
        let d = ("d".to_owned(), "apple".to_owned());
        assert_eq!(compare_sort_rows(false, &a, &d), std::cmp::Ordering::Less);
    }

    #[test]
    fn and_joins_conditions_and_parameters() {
        let (sql, values) = and_conditions(vec![
            ("a = ?".to_owned(), params![1]),
            ("b = ? OR c = ?".to_owned(), params![2, 3]),
        ]);
        assert_eq!(sql, "(a = ?) AND (b = ? OR c = ?)");
        assert_eq!(values.len(), 3);
        assert_eq!(and_conditions(vec![]).0, "1 = 1");
    }

    #[test]
    fn file_rows_become_pseudo_documents() {
        let row = FileRow {
            path: "ab/x.png".into(),
            reference_id: None,
            original_name: Some("x.png".into()),
            mime_type: None,
            size: Some(10),
            width: None,
            height: None,
            url: Some("/u/x.png".into()),
            updated_at: Some(5),
            extracted_text: None,
        };
        let doc = file_row_to_document(&row);
        assert_eq!(doc.document_type.as_deref(), Some("file"));
        assert_eq!(doc.properties.get("title").and_then(Value::as_str), Some("x.png"));
        assert!(doc.readonly);
        assert_eq!(doc.file_size, Some(10));
    }
}
