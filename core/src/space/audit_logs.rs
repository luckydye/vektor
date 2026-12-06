use serde::Serialize;
use serde_json::Value;

use crate::db::cursor::{
    decode_seek_cursor, encode_seek_cursor, seek_before, split_page, CursorId, DEFAULT_PAGE_LIMIT,
};
use crate::db::{and_conditions, placeholders, Condition, IntoValue, Params, Row, SpaceChange, SpaceStore};
use crate::{params, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditEvent {
    View,
    Comment,
    Save,
    Publish,
    Unpublish,
    Restore,
    Archive,
    Delete,
    AclGrant,
    AclRevoke,
    Create,
    Lock,
    Unlock,
    PropertyUpdate,
    PropertyDelete,
}

impl AuditEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            AuditEvent::View => "view",
            AuditEvent::Comment => "comment",
            AuditEvent::Save => "save",
            AuditEvent::Publish => "publish",
            AuditEvent::Unpublish => "unpublish",
            AuditEvent::Restore => "restore",
            AuditEvent::Archive => "archive",
            AuditEvent::Delete => "delete",
            AuditEvent::AclGrant => "acl_grant",
            AuditEvent::AclRevoke => "acl_revoke",
            AuditEvent::Create => "create",
            AuditEvent::Lock => "lock",
            AuditEvent::Unlock => "unlock",
            AuditEvent::PropertyUpdate => "property_update",
            AuditEvent::PropertyDelete => "property_delete",
        }
    }
}

pub const DOCUMENT_CONTRIBUTION_AUDIT_EVENTS: [AuditEvent; 4] = [
    AuditEvent::Create,
    AuditEvent::Save,
    AuditEvent::Restore,
    AuditEvent::Publish,
];

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referrer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_rev: Option<Option<i64>>,
}

impl AuditDetails {
    pub fn message(message: impl Into<String>) -> AuditDetails {
        AuditDetails { message: Some(message.into()), ..Default::default() }
    }
}

#[derive(Debug, Clone)]
pub struct CreateAuditLogParams {
    pub space_id: Option<String>,
    pub doc_id: String,
    pub revision_id: Option<i64>,
    pub user_id: Option<String>,
    pub event: AuditEvent,
    pub details: Option<AuditDetails>,
}

impl CreateAuditLogParams {
    pub fn new(doc_id: impl Into<String>, event: AuditEvent) -> Self {
        CreateAuditLogParams {
            space_id: None,
            doc_id: doc_id.into(),
            revision_id: None,
            user_id: None,
            event,
            details: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLog {
    pub id: i64,
    pub doc_id: String,
    pub revision_id: Option<i64>,
    pub user_id: Option<String>,
    pub event: String,
    pub details: Option<String>,
    pub attribution: Option<String>,
    pub created_at: i64,
}

impl AuditLog {
    pub const COLUMNS: &'static str =
        "id, doc_id, revision_id, user_id, event, details, attribution, created_at";

    pub fn from_row(r: &Row) -> Result<AuditLog> {
        Ok(AuditLog {
            id: r.i64(0)?,
            doc_id: r.string(1)?,
            revision_id: r.opt_i64(2)?,
            user_id: r.opt_string(3)?,
            event: r.string(4)?,
            details: r.opt_string(5)?,
            attribution: r.opt_string(6)?,
            created_at: r.ts(7)?,
        })
    }
}

pub(crate) async fn create_audit_log(s: &SpaceStore, params: CreateAuditLogParams) -> Result<AuditLog> {
    let details: Option<String> = match &params.details {
        Some(details) => Some(serde_json::to_string(details)?),
        None => None,
    };
    create_audit_log_raw(s, params, details).await
}

pub async fn create_audit_log_raw(
    s: &SpaceStore,
    params: CreateAuditLogParams,
    details: Option<String>,
) -> Result<AuditLog> {
    let attribution: Option<String> = match crate::acl::attribution::current_attribution() {
        Some(attribution) => Some(serde_json::to_string(&attribution)?),
        None => None,
    };
    let sql = format!(
        "INSERT INTO audit_log (doc_id, revision_id, user_id, event, details, attribution, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING {}",
        AuditLog::COLUMNS
    );
    let rows: Vec<AuditLog> = s
        .db
        .query_all(
            &sql,
            params![
                &params.doc_id,
                params.revision_id,
                params.user_id.clone(),
                params.event.as_str(),
                details,
                attribution,
                s.now_secs()
            ],
            AuditLog::from_row,
        )
        .await?;
    let created = rows.into_iter().next().ok_or_else(|| {
        crate::Error::Other("Failed to create audit log entry".to_owned())
    })?;

    if params.space_id.is_some() {
        s.emit([SpaceChange::Audit {
            event: params.event.as_str().to_owned(),
            document_id: params.doc_id.clone(),
        }]);
    }
    Ok(created)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuditCursor {
    pub created_at: i64,
    pub id: i64,
}

pub fn encode_audit_cursor(created_at: i64, id: i64) -> String {
    encode_seek_cursor(created_at * 1000, &CursorId::Number(id))
}

pub fn decode_audit_cursor(cursor: &str) -> Option<AuditCursor> {
    let pos = decode_seek_cursor(cursor, true)?;
    match pos.id {
        CursorId::Number(id) => Some(AuditCursor { created_at: pos.t.div_euclid(1000), id }),
        CursorId::Text(_) => None,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogPage {
    pub logs: Vec<AuditLog>,
    pub next_cursor: Option<String>,
}

async fn audit_page(
    s: &SpaceStore,
    base: Option<(String, Params)>,
    limit: usize,
    cursor: Option<&str>,
) -> Result<AuditLogPage> {
    let pos = cursor.and_then(decode_audit_cursor);
    let mut conditions: Vec<Condition> = base.into_iter().collect();
    if let Some(pos) = pos {
        conditions.push(seek_before("created_at", "id", pos.created_at, pos.id));
    }
    let (where_sql, values) = and_conditions(conditions);
    let where_clause = format!(" WHERE {where_sql}");
    let sql = format!(
        "SELECT {} FROM audit_log{where_clause} ORDER BY created_at DESC, id DESC LIMIT {}",
        AuditLog::COLUMNS,
        limit + 1
    );
    let rows = s.db.query_all(&sql, values, AuditLog::from_row).await?;
    let (logs, next_cursor) = split_page(rows, limit, |last| encode_audit_cursor(last.created_at, last.id));
    Ok(AuditLogPage { logs, next_cursor })
}

pub(crate) async fn get_audit_logs_for_document(
    s: &SpaceStore,
    doc_id: &str,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<AuditLogPage> {
    audit_page(
        s,
        Some(("doc_id = ?".to_owned(), params![doc_id])),
        limit.unwrap_or(DEFAULT_PAGE_LIMIT),
        cursor,
    )
    .await
}

pub(crate) async fn get_recent_audit_logs(
    s: &SpaceStore,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<AuditLogPage> {
    audit_page(s, None, limit.unwrap_or(DEFAULT_PAGE_LIMIT), cursor).await
}

pub fn parse_audit_details(log: &AuditLog) -> Option<Value> {
    let raw = log.details.as_deref().filter(|d| !d.is_empty())?;
    serde_json::from_str(raw).ok()
}

pub fn parse_audit_attribution(log: &AuditLog) -> Result<Option<Value>> {
    match log.attribution.as_deref().filter(|a| !a.is_empty()) {
        Some(raw) => Ok(Some(serde_json::from_str(raw)?)),
        None => Ok(None),
    }
}

pub async fn list_document_contributor_ids(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<String>> {
    let author: Option<String> = s
        .db
        .query_opt(
            "SELECT created_by FROM document WHERE id = ?",
            params![document_id],
            |r| r.string(0),
        )
        .await?;
    let events: Vec<&str> =
        DOCUMENT_CONTRIBUTION_AUDIT_EVENTS.iter().map(|event| event.as_str()).collect();
    let mut values: Params = params![document_id];
    for event in &events {
        values.push((*event).into_value());
    }
    let sql = format!(
        "SELECT DISTINCT user_id, attribution FROM audit_log WHERE doc_id = ? AND event IN ({})",
        placeholders(events.len())
    );
    let rows: Vec<(Option<String>, Option<String>)> = s
        .db
        .query_all(&sql, values, |r| Ok((r.opt_string(0)?, r.opt_string(1)?)))
        .await?;

    let mut ids: Vec<String> = Vec::new();
    if let Some(author) = author {
        ids.push(author);
    }
    for (user_id, attribution) in rows {
        let on_behalf_of: Option<String> = match attribution.as_deref().filter(|a| !a.is_empty()) {
            Some(raw) => serde_json::from_str::<Value>(raw)?
                .get("onBehalfOf")
                .and_then(|on_behalf| on_behalf.get("userId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            None => None,
        };
        for id in [user_id, on_behalf_of].into_iter().flatten() {
            if !id.is_empty() {
                ids.push(id);
            }
        }
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_round_trip_uses_seconds() {
        let cursor = encode_audit_cursor(1_700_000_000, 42);
        assert_eq!(
            decode_audit_cursor(&cursor),
            Some(AuditCursor { created_at: 1_700_000_000, id: 42 })
        );
        assert_eq!(decode_audit_cursor("not a cursor"), None);
    }

    #[test]
    fn details_skip_unset_fields_but_keep_explicit_nulls() {
        let details = AuditDetails {
            message: Some("hi".into()),
            parent_rev: Some(None),
            parent_id: Some(Some("c1".into())),
            ..Default::default()
        };
        let json = serde_json::to_value(&details).unwrap();
        assert_eq!(json["message"], "hi");
        assert!(json["parentRev"].is_null());
        assert!(json.as_object().unwrap().contains_key("parentRev"));
        assert_eq!(json["parentId"], "c1");
        assert!(!json.as_object().unwrap().contains_key("ip"));
    }

    #[test]
    fn contribution_events_are_the_four() {
        let names: Vec<&str> = DOCUMENT_CONTRIBUTION_AUDIT_EVENTS.iter().map(|e| e.as_str()).collect();
        assert_eq!(names, vec!["create", "save", "restore", "publish"]);
    }
}
