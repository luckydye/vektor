use crate::acl::permissions::{AclKind, ResourceType};
use crate::acl::store::{log_acl_change, AclChangeLog, AclEvent, AclRow};
use crate::db::SpaceStore;
use crate::{params, Result};

pub(crate) fn credential_row(kind: AclKind) -> String {
    format!("user_id = ? AND kind = '{}'", kind.as_str())
}

pub(crate) struct NewCredential<'a> {
    pub kind: AclKind,
    pub id: &'a str,
    pub resource_type: ResourceType,
    pub resource_id: &'a str,
    pub permission: &'a str,
    pub name: &'a str,
    pub secret: Option<&'a str>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

pub(crate) async fn insert_credential(s: &SpaceStore, c: NewCredential<'_>) -> Result<()> {
    s.db.execute(
        "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, \
         updated_at, name, secret, kind, expires_at, last_used_at, created_by, revoked_at) \
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)",
        params![
            c.resource_type.as_str(),
            c.resource_id,
            c.id,
            c.permission,
            c.created_at,
            c.created_at,
            c.name,
            c.secret,
            c.kind.as_str(),
            c.expires_at,
            s.actor().creator()?
        ],
    )
    .await?;
    log_acl_change(
        s,
        &AclChangeLog {
            event: AclEvent::Grant,
            resource_type: c.resource_type.as_str().to_owned(),
            resource_id: c.resource_id.to_owned(),
            user_id: Some(c.id.to_owned()),
            permission: Some(c.permission.to_owned()),
            kind: Some(c.kind.as_str().to_owned()),
            ..Default::default()
        },
    )
    .await
}

pub(crate) async fn find_credential(s: &SpaceStore, kind: AclKind, id: &str) -> Result<Option<AclRow>> {
    s.db.query_opt(
        &format!("SELECT {} FROM acl WHERE {} LIMIT 1", AclRow::COLUMNS, credential_row(kind)),
        params![id],
        AclRow::from_row,
    )
    .await
}

pub(crate) async fn touch_credential(s: &SpaceStore, kind: AclKind, id: &str) -> Result<()> {
    let now = s.now_secs();
    s.db.execute(
        &format!("UPDATE acl SET last_used_at = ? WHERE {}", credential_row(kind)),
        params![now, id],
    )
    .await?;
    Ok(())
}

pub(crate) async fn revoke_credential(s: &SpaceStore, kind: AclKind, row: &AclRow) -> Result<()> {
    let now = s.now_secs();
    let id = row.user_id.clone().unwrap_or_default();
    s.db.execute(
        &format!("UPDATE acl SET revoked_at = ?, updated_at = ? WHERE {}", credential_row(kind)),
        params![now, now, id.as_str()],
    )
    .await?;
    if row.revoked_at.is_none() {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Revoke,
                resource_type: row.resource_type.clone(),
                resource_id: row.resource_id.clone(),
                user_id: Some(id),
                previous_permission: Some(row.permission.clone()),
                kind: Some(kind.as_str().to_owned()),
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(())
}
