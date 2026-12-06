//! Documents: create/read/update/archive/delete, listings, the tree, slugs.
//! Port of `server/src/db/space/documents.ts`.
//!
//! Authorization is not here. Where the TS took a `viewer` and
//! filtered by `filterReadableResources`, the Rust takes the already-computed set
//! of readable document ids as `readable: Option<&HashSet<String>>` (`None` is the
//! TS's unrestricted / null-viewer view, `Some` is a filtered one, i.e. what
//! `needsDocumentFilter(viewer)` selected). `revokeDocumentGrants` deletes the
//! `acl` rows directly, without the audit entries `revokePermission` writes.
//!
//! Timestamps are Unix seconds (`i64`); cursors keep the TS wire format (ms).
//!
//! `scheduleDocumentSearchRefresh` is `SpaceStore::schedule_search_refresh`: the
//! consumer re-indexes on the committed `SpaceChange::SearchRefresh`.
//! Cross calls by snake_case convention: `canvas_store::write_canvas_snapshot`,
//! `series::catalog::{series_ids_for_document, delete_document_series_objects}`,
//! `files::transforms::queue_transform_purge`, `documents::mentions::
//! extract_mentions_from_html`.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::Rng;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::space::audit_logs::{create_audit_log, AuditDetails, AuditEvent, CreateAuditLogParams};
use crate::canvas::snapshot::parse_canvas_snapshot;
use crate::space::change_seq::{
    delete_document_row, document_tree_changed, document_tree_version, next_change_seq,
    property_keys_changed, touch_document, touch_documents, DocumentWriteOutcome,
    DocumentWriteResult, DocumentWriteValues,
};
use crate::documents::stored_content::{
    content_columns, delete_document_contents, read_document_content, store_document_content,
    StoredDocumentContent,
};
use crate::documents::sql::{ARCHIVED_DOCUMENT_CONDITION, NON_ARCHIVED_DOCUMENT_CONDITION};
use crate::space::email_notification_preferences::delete_document_email_preferences;
use crate::files::store::{filter_accessible_files, FileRow};
use crate::documents::property_store::PropertyRow;
use crate::documents::property_triggers::sync_property_triggers;
use crate::documents::revisions::{delete_revision_snapshots, get_revision_content};
use crate::blob::{delete_prefix, list_all_files};
use crate::db::cursor::{
    decode_seek_cursor, encode_seek_cursor, seek_before, split_page, CursorId, DEFAULT_PAGE_LIMIT,
};
use crate::db::{and_conditions, create_id, Condition, IdType, Params, Row, SpaceStore};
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
use crate::{params, Error, Result};
use crate::time;

/// A document's metadata and properties: everything but the content.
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
    /// Individual property types, populated by document reads.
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
    /// Set for file-table entries: use this URL instead of the doc route
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_url: Option<String>,
    /// Set for file-table entries: the stored size in bytes, where it is known
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size: Option<i64>,
}

/// A document with its content (`DocumentMeta` plus `content`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentWithProperties {
    #[serde(flatten)]
    pub meta: DocumentMeta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// The columns every metadata read selects: everything but the content and the search index.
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

/// The metadata columns of a document aliased `d`, then its joined property's
/// `key, value, type` (`p`): one row per property, or one with a NULL key for
/// a document without any. The left join is what makes a document read one
/// round trip rather than two.
fn meta_property_select() -> String {
    let columns: Vec<String> =
        DOCUMENT_META_COLUMNS.split(',').map(|column| format!("d.{}", column.trim())).collect();
    format!(
        "SELECT {}, p.key, p.value, p.type FROM document d LEFT JOIN property p ON p.document_id = d.id",
        columns.join(", ")
    )
}

/// A [`meta_property_select`] row: the document, and its property if the row has one.
struct MetaPropertyRow {
    document: DocumentMetaRow,
    /// `(key, value, type)`.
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

/// Metadata rows (in the order the query met them, one per document) and the
/// properties of each, for `ids`, in one query rather than two.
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

/// The properties of each of `document_ids` that has any, keyed by document.
pub(crate) async fn fetch_properties_by_document(
    s: &SpaceStore,
    document_ids: &[String],
) -> Result<HashMap<String, DocumentProperties>> {
    Ok(properties_by_document(&fetch_property_rows(s, document_ids).await?))
}

fn properties_by_document(rows: &[PropertyRow]) -> HashMap<String, DocumentProperties> {
    to_document_properties_by_document(
        rows.iter().map(|row| (row.document_id.as_str(), row.key.as_str(), row.value.as_str())),
    )
}

/// Metadata rows for `ids` with their properties, in the order of `ids`.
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

// ---------------------------------------------------------------------------
// Slugs
// ---------------------------------------------------------------------------

/// A slug for `base_title` that no other document holds (`exclude_document_id`'s
/// own slug does not count as taken).
pub async fn generate_unique_slug(
    s: &SpaceStore,
    base_title: &str,
    exclude_document_id: Option<&str>,
) -> Result<String> {
    // A title in a script with no ASCII fold gets a generated slug, replaceable by
    // the first title the URL can carry (see `is_placeholder_document_slug`).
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

    // Collisions are common for placeholder titles; a random suffix needs one
    // indexed lookup per attempt instead of scanning every counter taken.
    // Digits only, so `is_placeholder_document_slug` still recognizes it.
    const RANDOM_SUFFIX_RANGE: u32 = 10_000_000;
    const MAX_ATTEMPTS: usize = 5;
    for _ in 0..MAX_ATTEMPTS {
        let suffix = 1 + rand::thread_rng().gen_range(0..RANDOM_SUFFIX_RANGE);
        let candidate = format!("{base_slug}-{suffix}");
        if !is_taken(s, &candidate, exclude_document_id).await? {
            return Ok(candidate);
        }
    }

    // Astronomically unlikely; time is unique per millisecond.
    let millis = time::now_ms();
    Ok(format!("{base_slug}-{millis}{}", rand::thread_rng().gen_range(0..1000)))
}

// ---------------------------------------------------------------------------
// Create / read
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct CreateDocumentOptions {
    /// Key -> bare value (string, array, number, boolean) or `{ "value", "type" }`.
    pub properties: Option<Map<String, Value>>,
    pub parent_id: Option<String>,
    pub document_type: Option<String>,
    pub readonly: bool,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

/// Enforce the generic parent document's child-type policy before creating or
/// reparenting a document. `InvalidDocumentParentError` is `Error::Invalid`.
pub async fn assert_document_can_parent(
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

pub async fn create_document(
    s: &SpaceStore,
    created_by: &str,
    slug: &str,
    stored: StoredDocumentContent,
    options: CreateDocumentOptions,
) -> Result<DocumentWithProperties> {
    let document_type: Option<String> = options.document_type.clone().filter(|t| !t.is_empty());
    let parent_id: Option<String> = options.parent_id.clone().filter(|p| !p.is_empty());
    if let Some(parent_id) = &parent_id {
        assert_document_can_parent(s, parent_id, document_type.as_deref()).await?;
    }
    let initial_properties: Map<String, Value> = options.properties.clone().unwrap_or_default();
    // Every key up front, before the document row exists: the property inserts
    // below are not in one transaction with it.
    for key in initial_properties.keys() {
        assert_writable_document_property_key(&stored_property_key(key))?;
    }
    let id = stored.document_id.clone();
    let content = stored.content.clone();
    let now = time::now_secs();
    let document_created_at = options.created_at.unwrap_or(now);
    let document_updated_at = options.updated_at.unwrap_or(now);

    // Generate a unique slug if the provided slug already exists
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
    document_tree_changed(&s.space_id);

    // Later spellings of one canonical key win; the first keeps its position.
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
        let wrapped = match raw {
            Value::Object(object) if object.contains_key("value") => Some(object),
            _ => None,
        };
        let prop_value: Value = match wrapped {
            Some(object) => object.get("value").cloned().unwrap_or(Value::Null),
            None => raw.clone(),
        };
        let prop_type: Option<String> = match wrapped {
            Some(object) => object.get("type").and_then(Value::as_str).map(str::to_owned),
            None => None,
        };
        let stored_value = if prop_type.as_deref() == Some(TRIGGER_PROPERTY_TYPE) {
            serialize_trigger_value(key, &prop_value)?
        } else {
            serialize_property_value(&prop_value)
        };
        stored_properties.insert(key.clone(), parse_stored_property_value(&stored_value).to_json());
        s.db.execute(
            "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![create_id(IdType::Property), &id, key, &stored_value, prop_type, now, now],
        )
        .await?;
    }

    if !stored_properties.is_empty() {
        property_keys_changed(&s.space_id);
    }
    let written_keys: HashSet<String> =
        initial_entries.iter().map(|(canonical, _, _)| canonical.clone()).collect();
    sync_property_triggers(s, &id, &written_keys, Some(created_by)).await?;
    s.schedule_search_refresh(&id);

    let mut log = CreateAuditLogParams::new(id.clone(), AuditEvent::Create);
    log.space_id = Some(s.space_id.clone());
    log.user_id = Some(created_by.to_owned());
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

/// Loads a document's metadata; callers that need the body call [`get_document_content`].
///
/// Metadata, properties and property types in one read (`readDocumentById`).
pub async fn get_document(s: &SpaceStore, id: &str) -> Result<Option<DocumentMeta>> {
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

/// The document carrying this property key and value, if one does.
pub async fn find_document_by_property(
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

/// [`get_document`] for many ids: one query instead of two per document.
pub async fn get_documents_by_ids(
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

/// Loads only a document's content. Pair with [`get_document`] when both are needed.
pub async fn get_document_content(s: &SpaceStore, id: &str) -> Result<Option<String>> {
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

/// What an auth check needs about a document: that it exists, and whether it is
/// archived. Selects no content. `None` when there is no such document.
pub async fn get_document_auth_state(s: &SpaceStore, id: &str) -> Result<Option<bool>> {
    let sql = format!(
        "SELECT CASE WHEN {ARCHIVED_DOCUMENT_CONDITION} THEN 1 ELSE 0 END FROM document WHERE id = ?"
    );
    Ok(s.db.query_opt(&sql, params![id], |r| r.i64(0)).await?.map(|archived| archived == 1))
}

/// The readonly verdict without loading content or properties (a missing document is readonly).
pub async fn document_is_readonly_by_id(s: &SpaceStore, id: &str) -> Result<bool> {
    Ok(s.db
        .query_opt("SELECT readonly FROM document WHERE id = ?", params![id], |r| r.bool(0))
        .await?
        .unwrap_or(true))
}

/// [`get_document`] by slug: metadata only, like it.
pub async fn get_document_by_slug(s: &SpaceStore, slug: &str) -> Result<Option<DocumentMeta>> {
    let id: Option<String> = s
        .db
        .query_opt("SELECT id FROM document WHERE slug = ?", params![slug], |r| r.string(0))
        .await?;
    match id {
        Some(id) => get_document(s, &id).await,
        None => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// Update / archive / delete
// ---------------------------------------------------------------------------

/// Write a document's content (and, when `document_type` is `Some`, its type).
/// A document cannot change to or from a canvas (`Error::Invalid`).
pub async fn update_document(
    s: &SpaceStore,
    id: &str,
    content: &str,
    document_type: Option<Option<String>>,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteOutcome<DocumentWithProperties>> {
    // Metadata only: the old content is never read, it supplies the fields echoed back.
    let Some(existing) = get_document(s, id).await? else {
        return Ok(DocumentWriteOutcome::Missing);
    };

    let now = time::now_secs();
    let next_type: Option<String> = match &document_type {
        None => existing.document_type.clone(),
        Some(next) => next.clone(),
    };
    if (existing.document_type.as_deref() == Some("canvas")) != (next_type.as_deref() == Some("canvas")) {
        return Err(Error::invalid("A document cannot change to or from a canvas"));
    }
    let canvas = next_type.as_deref() == Some("canvas");

    // A canvas's content is its object store; the snapshot is written as records below.
    let stored = if canvas { None } else { Some(store_document_content(s, id, content).await?) };
    let written = touch_document(
        s,
        id,
        DocumentWriteValues {
            content: stored,
            updated_at: Some(now),
            // Only when it differs: the tree cache keys on writes that change it.
            document_type: if next_type == existing.document_type {
                None
            } else {
                Some(next_type.clone())
            },
            ..Default::default()
        },
        expected,
        None,
    )
    .await?;
    let DocumentWriteResult::Written { change_seq } = written else {
        return Ok(DocumentWriteOutcome::Conflict);
    };
    if canvas {
        let snapshot = parse_canvas_snapshot(content)?;
        let _ = crate::canvas::store::write_canvas_snapshot(s, id, &snapshot).await?;
    }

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
        content: Some(content.to_owned()),
    }))
}

/// Drop every ACL grant that names this document. Archiving does NOT do this: it
/// raises the role required instead, so a restore brings the shares back. Only a
/// permanent delete purges the rows.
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
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    let id = id.to_owned();
    let user_id: Option<String> = user_id.map(str::to_owned);
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    s.tx(move |tx| async move {
        let written = touch_document(
            &tx,
            &id,
            DocumentWriteValues {
                archived: Some(archived),
                updated_at: Some(time::now_secs()),
                ..Default::default()
            },
            expected.as_deref(),
            None,
        )
        .await?;
        if let (true, Some(user)) = (written.is_ok(), &user_id) {
            let (event, message) = if archived {
                (AuditEvent::Archive, "Document archived")
            } else {
                (AuditEvent::Restore, "Document restored")
            };
            let mut log = CreateAuditLogParams::new(id.clone(), event);
            log.space_id = Some(tx.space_id.clone());
            log.user_id = Some(user.clone());
            log.details = Some(AuditDetails::message(message));
            create_audit_log(&tx, log).await?;
        }
        Ok(written)
    })
    .await
}

pub async fn archive_document(
    s: &SpaceStore,
    id: &str,
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    set_archived(s, id, true, user_id, expected).await
}

/// Clearing `archived` is all a restore has to do: the grants were never revoked,
/// only outranked while the document sat in the trash.
pub async fn restore_document(
    s: &SpaceStore,
    id: &str,
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<DocumentWriteResult> {
    set_archived(s, id, false, user_id, expected).await
}

/// Permanently delete a document and everything encoded against it. `false` when
/// it was not there (or no longer at one of `expected`).
pub async fn delete_document(
    s: &SpaceStore,
    id: &str,
    user_id: Option<&str>,
    expected: Option<&[i64]>,
) -> Result<bool> {
    // Read before the row goes: afterwards nothing says this document was a
    // repository, and its objects would stay in storage forever.
    let existing_type: Option<Option<String>> = s
        .db
        .query_opt("SELECT type FROM document WHERE id = ?", params![id], |r| r.opt_string(0))
        .await?;
    let was_repository = existing_type.flatten().as_deref() == Some(REPOSITORY_DOCUMENT_TYPE);
    // Their rows cascade with the document; the objects have to be named first.
    let series_ids = crate::series::catalog::series_ids_for_document(s, id).await?;

    let stored_files: Option<Vec<String>> = {
        let id = id.to_owned();
        let user_id: Option<String> = user_id.map(str::to_owned);
        let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
        s.tx(move |tx| async move {
            // Read before the delete: `file.document_id` cascades and
            // `document.parent_id` nulls out, so afterwards neither is recoverable.
            let files: Vec<String> = tx
                .db
                .query_all("SELECT path FROM file WHERE document_id = ?", params![&id], |r| r.string(0))
                .await?;
            let children: Vec<String> = tx
                .db
                .query_all("SELECT id FROM document WHERE parent_id = ?", params![&id], |r| r.string(0))
                .await?;

            if !delete_document_row(&tx, &id, expected.as_deref()).await? {
                return Ok(None);
            }

            // `parent_id` was just nulled by the cascade.
            touch_documents(
                &tx,
                &children,
                DocumentWriteValues { updated_at: Some(time::now_secs()), ..Default::default() },
            )
            .await?;

            if let Some(user) = &user_id {
                let mut log = CreateAuditLogParams::new(id.clone(), AuditEvent::Delete);
                log.space_id = Some(tx.space_id.clone());
                log.user_id = Some(user.clone());
                log.details = Some(AuditDetails::message("Document deleted"));
                create_audit_log(&tx, log).await?;
            }

            // These relationships are encoded rather than relational, so an FK cannot
            // clean them up. Relational child rows cascade from the document delete.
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

    crate::series::catalog::delete_document_series_objects(s, &series_ids).await;
    if let Err(error) = delete_revision_snapshots(s, id).await {
        eprintln!("warn: failed to delete revision snapshots of {id}: {error}");
    }
    if let Err(error) = delete_document_contents(s, id).await {
        eprintln!("warn: failed to delete document content of {id}: {error}");
    }
    if was_repository {
        if let Err(error) = delete_prefix(s.blobs.as_ref(), &s.space_id, &format!("git/{id}/")).await {
            eprintln!("warn: failed to delete repository objects of {id}: {error}");
        }
    }
    for path in stored_files {
        if let Err(error) = s.blobs.delete(&s.space_id, &path).await {
            eprintln!("warn: failed to delete document file {path} of {id}: {error}");
        }
        crate::files::transforms::queue_transform_purge(s.blobs.clone(), &s.space_id, &path);
    }

    Ok(true)
}

// ---------------------------------------------------------------------------
// File index
// ---------------------------------------------------------------------------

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
        let Some(buffer) = s.blobs.read(&s.space_id, &file.key).await? else {
            continue;
        };
        let name = file.key.rsplit('/').next().unwrap_or(&file.key).to_owned();
        let extracted = crate::files::extract_text::extract_file_text_from_buffer(&buffer, &name, None);
        let dimensions = crate::files::image_dimensions::read_image_dimensions(&buffer);
        let url = s.blobs.url(&s.space_id, &file.key);
        let updated_at = file
            .updated_at
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        s.db.execute(
            "INSERT INTO file (path, document_id, original_name, mime_type, size, width, height, \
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

/// A file-table entry as a pseudo-document.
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

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/// The `(updated_at, id)` position a list cursor names; `updated_at_ms` is in
/// milliseconds (the wire format), a multiple of 1000 for cursors made here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListCursor {
    pub updated_at_ms: i64,
    pub id: String,
}

/// Cursor encoding the `(updated_at, id)` position of the last returned document
/// (`updated_at` in Unix seconds).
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
    /// Whether a row at `(updated_at secs, id)` sorts after this position in `updated_at DESC, id DESC` order.
    fn is_before(&self, updated_at: i64, id: &str) -> bool {
        let row_ms = updated_at * 1000;
        row_ms < self.updated_at_ms || (row_ms == self.updated_at_ms && id < self.id.as_str())
    }

    /// `updated_at < pos OR (updated_at = pos AND id < pos.id)` over `document`.
    fn seek_condition(&self) -> Condition {
        seek_before("document.updated_at", "document.id", self.updated_at_ms.div_euclid(1000), &self.id)
    }
}

/// How many documents match `condition`, for a listing's `total`.
async fn count_documents(s: &SpaceStore, condition: &Condition) -> Result<i64> {
    let sql = format!("SELECT count(*) FROM document WHERE {}", condition.0);
    Ok(s.db.query_scalar_i64(&sql, condition.1.clone()).await?.unwrap_or(0))
}

struct DocumentPage {
    ids: Vec<String>,
    total: usize,
    next_cursor: Option<String>,
}

/// One page of the documents matching `condition` that are in `readable`, newest
/// first. Only ids and timestamps are read for the whole set; `total` counts it.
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

/// Which property a listing is ordered by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSort {
    /// Property key, matched case-insensitively like columns merge their keys.
    pub key: String,
    pub descending: bool,
}

fn compare_sort_rows(
    descending: bool,
    a: &(String, String),
    b: &(String, String),
) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    // Empty values sort last either way.
    if a.1.is_empty() != b.1.is_empty() {
        return if a.1.is_empty() { Ordering::Greater } else { Ordering::Less };
    }
    let by_value = collate_numeric(&a.1, &b.1);
    let by_value = if descending { by_value.reverse() } else { by_value };
    by_value.then_with(|| a.0.cmp(&b.0))
}

/// Like [`readable_document_page`], ordered by a property value instead. The
/// cursor holds the last row's `(value, id)`.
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

/// A page of documents.
#[derive(Debug, Clone)]
pub struct DocumentListing {
    pub documents: Vec<DocumentMeta>,
    pub total: i64,
    pub next_cursor: Option<String>,
}

/// Keyset page of `base`, newest first: rows, and the cursor when more remain.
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
    /// Leave out documents of this type, e.g. "record" (database rows).
    pub exclude_type: Option<String>,
    /// The readable document ids when the caller needs a per-document filter.
    pub readable: Option<HashSet<String>>,
    /// Whether to count the matches for `total` on the unfiltered path (the TS counts when it has a viewer).
    pub count_total: bool,
    pub cursor: Option<String>,
    /// Append the space's uploaded files, as pseudo-documents, to the first page.
    /// Opt-in: the file index is unpaginated and producing it scans the upload directory.
    pub include_files: bool,
}

pub async fn list_documents(s: &SpaceStore, options: ListDocumentsOptions) -> Result<DocumentListing> {
    let mut parts = vec![non_archived()];
    if let Some(kind) = &options.document_type {
        parts.push(("document.type = ?".to_owned(), params![kind]));
    }
    if let Some(kind) = &options.exclude_type {
        parts.push(("document.type IS NOT ?".to_owned(), params![kind]));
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
        let sql = format!("SELECT {} FROM file ORDER BY updated_at DESC", FileRow::COLUMNS);
        let files = s.db.query_all(&sql, params![], FileRow::from_row).await?;
        let visible = filter_accessible_files(files, options.readable.as_ref(), true);
        let file_results: Vec<DocumentMeta> = visible.iter().map(file_row_to_document).collect();

        if options.document_type.as_deref() == Some("file") {
            let count = file_results.len() as i64;
            return Ok(DocumentListing { documents: file_results, total: count, next_cursor: None });
        }
        // Only the first page: later cursor pages hold documents only, so files
        // are not duplicated across pages.
        if cursor.is_none() {
            total += file_results.len() as i64;
            results.extend(file_results);
        }
    }

    Ok(DocumentListing { documents: results, total, next_cursor })
}

/// Archived documents, newest first. `readable` filters per document (the TS
/// checks `editor` access here, which is what reading an archived one takes).
pub async fn list_archived_documents(
    s: &SpaceStore,
    readable: Option<&HashSet<String>>,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<(Vec<DocumentMeta>, Option<String>)> {
    let sql = format!(
        "SELECT {} FROM document WHERE {ARCHIVED_DOCUMENT_CONDITION} ORDER BY updated_at DESC, id DESC",
        DocumentMetaRow::COLUMNS
    );
    let mut docs = s.db.query_all(&sql, params![], DocumentMetaRow::from_row).await?;
    if let Some(readable) = readable {
        docs.retain(|doc| readable.contains(&doc.id));
    }
    let results = attach_properties(s, docs).await?;

    let limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    let mut start = 0;
    if let Some(pos) = cursor.and_then(decode_list_cursor) {
        start = results
            .iter()
            .position(|d| pos.is_before(d.updated_at, &d.id))
            .unwrap_or(results.len());
    }
    let end = (start + limit).min(results.len());
    let page: Vec<DocumentMeta> = results[start.min(results.len())..end].to_vec();
    let next_cursor = match page.last() {
        Some(last) if start + limit < results.len() => Some(encode_list_cursor(last.updated_at, &last.id)),
        _ => None,
    };
    Ok((page, next_cursor))
}

/// The pinned documents in a space, those carrying `pinned = "true"`. Small and
/// manually curated, so no pagination.
pub async fn list_pinned_documents(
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

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

/// Cache for mention counts. Key format: `{documentId}:{publishedRev}:{userEmail}`.
fn mention_count_cache() -> &'static Mutex<HashMap<String, i64>> {
    static CELL: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Invalidate the mention count cache for a specific document.
pub fn invalidate_mention_cache(document_id: &str) {
    let prefix = format!("{document_id}:");
    mention_count_cache().lock().expect("cache poisoned").retain(|key, _| !key.starts_with(&prefix));
}

/// Count mentions of a user's email in a document's published revision. Results
/// are cached in memory to avoid recomputing on every request.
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
    if let Some(cached) = mention_count_cache().lock().expect("cache poisoned").get(&cache_key) {
        return Ok(*cached);
    }

    let Some(html) = get_revision_content(s, document_id, published_rev).await? else {
        return Ok(0);
    };
    let mentions = crate::documents::mentions::extract_mentions_from_html(&html);
    let count = mentions.iter().filter(|mention| mention.email == user_email).count() as i64;
    mention_count_cache().lock().expect("cache poisoned").insert(cache_key, count);
    Ok(count)
}

// ---------------------------------------------------------------------------
// Category tree
// ---------------------------------------------------------------------------

/// A live document as the tree walk needs it: id, parent and type, nothing else.
#[derive(Debug, Clone)]
struct LiveDocumentNode {
    id: String,
    parent_id: Option<String>,
    document_type: Option<String>,
}

/// How many spaces keep their document tree in memory.
const MAX_CACHED_TREES: usize = 16;

#[derive(Default)]
struct TreeCache {
    entries: HashMap<String, (u64, std::sync::Arc<Vec<LiveDocumentNode>>)>,
    order: Vec<String>,
}

fn live_tree_cache() -> &'static Mutex<TreeCache> {
    static CELL: OnceLock<Mutex<TreeCache>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(TreeCache::default()))
}

/// Every live document's id, parent and type, cached until a write changes what
/// the tree walk reads (see `document_tree_version`).
async fn live_document_nodes(s: &SpaceStore) -> Result<std::sync::Arc<Vec<LiveDocumentNode>>> {
    let version = document_tree_version(&s.space_id);
    if let Some((cached_version, nodes)) =
        live_tree_cache().lock().expect("cache poisoned").entries.get(&s.space_id)
    {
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
    let mut cache = live_tree_cache().lock().expect("cache poisoned");
    cache.entries.remove(&s.space_id);
    cache.order.retain(|key| *key != s.space_id);
    cache.entries.insert(s.space_id.clone(), (document_tree_version(&s.space_id), nodes.clone()));
    cache.order.push(s.space_id.clone());
    while cache.order.len() > MAX_CACHED_TREES {
        let oldest = cache.order.remove(0);
        cache.entries.remove(&oldest);
    }
    Ok(nodes)
}

/// List documents for multiple categories in one pass. For each category slug,
/// includes documents directly in that category plus all descendants, except
/// records. `readable` is the readable id set (`None`: everything). Documents
/// that are only there as ancestors of readable ones come back `locked`, with
/// only their title. Returns one `(slug, documents)` entry per distinct slug, in
/// input order.
pub async fn list_all_documents_by_categories(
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

    // The tree is walked on ids alone; full rows are read only for what is returned.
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

    // A document shows under every category tagged on itself or any ancestor, and
    // brings its whole ancestor chain into that bucket so the tree can nest it.
    for node in nodes.iter() {
        if !included_ids.contains(&node.id) {
            continue;
        }
        let mut chain: Vec<&str> = Vec::new();
        let mut current: Option<&str> = Some(node.id.as_str());
        while let Some(id) = current {
            chain.push(id);
            current = parent_by_id_all.get(id).copied().flatten();
            // A cycle in stored data must not hang the listing.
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

    // Records are listed by their database, never in the category tree.
    let record_ids: HashSet<&str> = nodes
        .iter()
        .filter(|node| node.document_type.as_deref() == Some("record"))
        .map(|node| node.id.as_str())
        .collect();
    let mut result_ids: HashSet<String> = HashSet::new();
    for ids in doc_ids_by_slug.values() {
        for id in ids {
            // An archived parent can sit in a chain; only live documents are listed.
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

// ---------------------------------------------------------------------------
// Parent / children / breadcrumbs
// ---------------------------------------------------------------------------

/// What [`set_document_parent`] changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentParentChange {
    pub document_id: String,
    pub previous_parent_id: Option<String>,
    pub parent_id: Option<String>,
    pub change_seq: i64,
}

/// Move a document under `parent_id` (or to the root). Refusals
/// (`InvalidDocumentParentError`) are `Error::Invalid`; `None` is a conflict on `expected`.
pub async fn set_document_parent(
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
                updated_at: Some(time::now_secs()),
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

/// A document's live children. `readable` (when `Some`) restricts to those ids,
/// like the TS's per-document viewer filter.
pub async fn get_document_children(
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
            // A trusted system caller: the same keyset pagination `list_documents`
            // uses, so a database's own row count never dictates how much a single
            // request has to carry.
            let (rows, next_cursor) = keyset_page(s, base, options.limit, cursor).await?;
            // Exact only on an unfiltered listing: a page is a page, not a count of
            // everything a keyset scan never has to visit.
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

/// The chain from the root down to `document_id`.
pub async fn get_document_breadcrumbs(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<BreadcrumbItem>> {
    // One query for the whole chain, rather than two per ancestor. The CTE carries
    // only the tree columns, so a cyclic `parent_id` collapses (`UNION`) instead of
    // gaining depth forever; the title/category rows are joined in the same statement.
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

/// A migrated space database in a temp dir, and raw row inserts, for tests that
/// check the SQL a repository runs.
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
        let s = SpaceStore::open("space_test", source, blobs, Arc::new(NoopSink)).await.unwrap();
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

        // No properties: the left join still yields the document.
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

        // A cycle collapses in the CTE and the walk stops at the repeat.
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
        // Older rows, and ties with a smaller id, come after the position.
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
            document_id: None,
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
