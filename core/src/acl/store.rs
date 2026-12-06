use std::collections::{BTreeSet, HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::space::audit_logs::{create_audit_log_raw, AuditEvent, CreateAuditLogParams};
use super::permissions::{
    is_valid_group_name, strongest_grant, Feature, Permission, ResourceType, DENIED, PUBLIC_GROUP,
};
use crate::db::{placeholders, IntoValue, Params, Row, SpaceStore};
use crate::{Error, Result};

pub const LIVE_SQL: &str = "revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AclRow {
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Option<String>,
    pub group_id: Option<String>,
    pub permission: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub name: Option<String>,
    #[serde(skip_serializing)]
    pub secret: Option<String>,
    pub kind: Option<String>,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_by: Option<String>,
    pub revoked_at: Option<i64>,
}

impl AclRow {
    pub const COLUMNS: &'static str = "resource_type, resource_id, user_id, group_id, permission, created_at, updated_at, name, secret, kind, expires_at, last_used_at, created_by, revoked_at";

    pub fn from_row(r: &Row) -> Result<Self> {
        Ok(AclRow {
            resource_type: r.string(0)?,
            resource_id: r.string(1)?,
            user_id: r.opt_string(2)?,
            group_id: r.opt_string(3)?,
            permission: r.string(4)?,
            created_at: r.ts(5)?,
            updated_at: r.ts(6)?,
            name: r.opt_string(7)?,
            secret: r.opt_string(8)?,
            kind: r.opt_string(9)?,
            expires_at: r.opt_ts(10)?,
            last_used_at: r.opt_ts(11)?,
            created_by: r.opt_string(12)?,
            revoked_at: r.opt_ts(13)?,
        })
    }

    pub fn to_entry(&self) -> AclEntry {
        AclEntry {
            resource_type: self.resource_type.clone(),
            resource_id: self.resource_id.clone(),
            user_id: self.user_id.clone().filter(|s| !s.is_empty()),
            group_id: self.group_id.clone().filter(|s| !s.is_empty()),
            permission: self.permission.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            kind: self.kind.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AclEntry {
    pub resource_type: String,
    pub resource_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub permission: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AclGrantee {
    pub user_id: Option<String>,
    pub group_id: Option<String>,
    pub target_name: Option<String>,
}

impl AclGrantee {
    pub fn user(user_id: impl Into<String>) -> Self {
        AclGrantee { user_id: Some(user_id.into()), ..Default::default() }
    }

    pub fn group(group_id: impl Into<String>) -> Self {
        AclGrantee { group_id: Some(group_id.into()), ..Default::default() }
    }

    fn user_str(&self) -> Option<&str> {
        self.user_id.as_deref().filter(|s| !s.is_empty())
    }

    fn group_str(&self) -> Option<&str> {
        self.group_id.as_deref().filter(|s| !s.is_empty())
    }
}

fn effective_groups(groups: &[String]) -> Vec<String> {
    if groups.is_empty() {
        vec![PUBLIC_GROUP.to_owned()]
    } else {
        groups.to_vec()
    }
}

fn push_all(params: &mut Params, values: &[String]) {
    for v in values {
        params.push(v.clone().into_value());
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AclEvent {
    #[default]
    Grant,
    Revoke,
}

impl AclEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            AclEvent::Grant => "acl_grant",
            AclEvent::Revoke => "acl_revoke",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct AclChangeLog {
    pub event: AclEvent,
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Option<String>,
    pub group_id: Option<String>,
    pub permission: Option<String>,
    pub previous_permission: Option<String>,
    pub actor_user_id: Option<String>,
    pub kind: Option<String>,
    pub target_name: Option<String>,
}

impl AclChangeLog {
    fn is_document_scoped(&self) -> bool {
        self.resource_type == ResourceType::Document.as_str()
            || self.resource_type == ResourceType::DocumentTree.as_str()
    }

    fn effective_target_name(&self) -> Option<&str> {
        if self.kind.is_some() {
            None
        } else {
            self.target_name.as_deref().filter(|s| !s.is_empty())
        }
    }

    pub fn message(&self) -> String {
        let target_name = self.effective_target_name();
        let target = if self.kind.is_some() {
            format!("credential {}", self.user_id.as_deref().unwrap_or("undefined"))
        } else if let Some(user_id) = self.user_id.as_deref().filter(|s| !s.is_empty()) {
            match target_name {
                Some(name) => format!("user {name}"),
                None => user_id.to_owned(),
            }
        } else {
            format!("group {}", self.group_id.as_deref().unwrap_or("undefined"))
        };
        let scope = if self.resource_type == ResourceType::Space.as_str() {
            "the space".to_owned()
        } else {
            format!("{} {}", self.resource_type, self.resource_id)
        };
        match self.event {
            AclEvent::Grant => format!(
                "Granted {} permission on {} to {}",
                self.permission.as_deref().unwrap_or("undefined"),
                scope,
                target
            ),
            AclEvent::Revoke => format!("Revoked permission on {scope} from {target}"),
        }
    }

    fn details(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("message".into(), Value::String(self.message()));
        let mut put = |key: &str, value: Option<&str>| {
            if let Some(v) = value {
                m.insert(key.into(), Value::String(v.to_owned()));
            }
        };
        put("permission", self.permission.as_deref());
        put("previousValue", self.previous_permission.as_deref());
        put("targetUserId", self.user_id.as_deref());
        put("targetGroupId", self.group_id.as_deref());
        put("targetName", self.effective_target_name());
        put("resourceType", Some(self.resource_type.as_str()));
        put("resourceId", Some(self.resource_id.as_str()));
        m
    }
}

pub async fn log_acl_change(s: &SpaceStore, change: &AclChangeLog) -> Result<()> {
    let doc_id =
        if change.is_document_scoped() { change.resource_id.as_str() } else { s.space_id.as_str() };
    let event = match change.event {
        AclEvent::Grant => AuditEvent::AclGrant,
        AclEvent::Revoke => AuditEvent::AclRevoke,
    };
    let params = CreateAuditLogParams {
        space_id: Some(s.space_id.clone()),
        user_id: change.actor_user_id.clone(),
        ..CreateAuditLogParams::new(doc_id, event)
    };
    let details = serde_json::to_string(&Value::Object(change.details()))?;
    create_audit_log_raw(s, params, Some(details)).await?;
    Ok(())
}

pub(crate) async fn grant_permission(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    grantee: &AclGrantee,
    permission: &str,
    actor_user_id: Option<&str>,
) -> Result<AclEntry> {
    let user_id = grantee.user_str();
    let group_id = grantee.group_str();
    if user_id.is_none() && group_id.is_none() {
        return Err(Error::invalid("Either userId or groupId must be provided"));
    }
    if let Some(g) = group_id {
        if !is_valid_group_name(g) {
            return Err(Error::invalid("Invalid group name"));
        }
    }

    let now = s.now_secs();
    let mut cond = String::from("resource_type = ? AND resource_id = ?");
    let mut cond_params: Params = crate::params![resource_type.as_str(), resource_id];
    if let Some(u) = user_id {
        cond.push_str(" AND user_id = ? AND group_id IS NULL");
        cond_params.push(u.into_value());
    } else if let Some(g) = group_id {
        cond.push_str(" AND user_id IS NULL AND group_id = ?");
        cond_params.push(g.into_value());
    }

    let existing: Option<(String, Option<String>)> = s
        .db
        .query_opt(
            &format!("SELECT permission, kind FROM acl WHERE {cond}"),
            cond_params.clone(),
            |r| Ok((r.string(0)?, r.opt_string(1)?)),
        )
        .await?;

    if existing.is_some() {
        let mut p: Params = crate::params![permission, now];
        p.extend(cond_params);
        s.db.execute(&format!("UPDATE acl SET permission = ?, updated_at = ? WHERE {cond}"), p)
            .await?;
    } else {
        s.db
            .execute(
                "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                crate::params![resource_type.as_str(), resource_id, user_id, group_id, permission, now, now],
            )
            .await?;
    }

    let previous = existing.as_ref().map(|(p, _)| p.as_str());
    if previous != Some(permission) {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Grant,
                resource_type: resource_type.as_str().to_owned(),
                resource_id: resource_id.to_owned(),
                user_id: user_id.map(str::to_owned),
                group_id: group_id.map(str::to_owned),
                permission: Some(permission.to_owned()),
                previous_permission: previous.map(str::to_owned),
                actor_user_id: actor_user_id.map(str::to_owned),
                kind: existing.as_ref().and_then(|(_, k)| k.clone()),
                target_name: grantee.target_name.clone(),
            },
        )
        .await?;
    }

    Ok(AclEntry {
        resource_type: resource_type.as_str().to_owned(),
        resource_id: resource_id.to_owned(),
        user_id: user_id.map(str::to_owned),
        group_id: group_id.map(str::to_owned),
        permission: permission.to_owned(),
        created_at: now,
        updated_at: now,
        kind: None,
    })
}

pub async fn revoke_all_user_grants(
    s: &SpaceStore,
    user_id: &str,
    actor_user_id: Option<&str>,
    target_name: Option<&str>,
) -> Result<Vec<AclEntry>> {
    let cond = "user_id = ? AND group_id IS NULL AND kind IS NULL";
    let removed = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE {cond}", AclRow::COLUMNS),
            crate::params![user_id],
            AclRow::from_row,
        )
        .await?;
    if removed.is_empty() {
        return Ok(Vec::new());
    }

    s.db.execute(&format!("DELETE FROM acl WHERE {cond}"), crate::params![user_id]).await?;

    for entry in &removed {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Revoke,
                resource_type: entry.resource_type.clone(),
                resource_id: entry.resource_id.clone(),
                user_id: entry.user_id.clone(),
                previous_permission: Some(entry.permission.clone()),
                actor_user_id: actor_user_id.map(str::to_owned),
                kind: entry.kind.clone(),
                target_name: target_name.map(str::to_owned),
                ..Default::default()
            },
        )
        .await?;
    }

    Ok(removed.iter().map(AclRow::to_entry).collect())
}

pub(crate) async fn revoke_permission(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    grantee: &AclGrantee,
    actor_user_id: Option<&str>,
) -> Result<bool> {
    let mut cond = String::from("resource_type = ? AND resource_id = ?");
    let mut p: Params = crate::params![resource_type.as_str(), resource_id];
    if let Some(u) = grantee.user_str() {
        cond.push_str(" AND user_id = ?");
        p.push(u.into_value());
    }
    if let Some(g) = grantee.group_str() {
        cond.push_str(" AND group_id = ?");
        p.push(g.into_value());
    }

    let removed = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE {cond}", AclRow::COLUMNS),
            p.clone(),
            AclRow::from_row,
        )
        .await?;

    s.db.execute(&format!("DELETE FROM acl WHERE {cond}"), p).await?;

    for entry in &removed {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Revoke,
                resource_type: resource_type.as_str().to_owned(),
                resource_id: resource_id.to_owned(),
                user_id: entry.user_id.clone(),
                group_id: entry.group_id.clone(),
                previous_permission: Some(entry.permission.clone()),
                actor_user_id: actor_user_id.map(str::to_owned),
                kind: entry.kind.clone(),
                target_name: grantee.target_name.clone(),
                ..Default::default()
            },
        )
        .await?;
    }

    Ok(true)
}

pub async fn grant_feature(
    s: &SpaceStore,
    feature: Feature,
    grantee: &AclGrantee,
    actor_user_id: Option<&str>,
) -> Result<AclEntry> {
    grant_permission(
        s,
        ResourceType::Feature,
        feature.as_str(),
        grantee,
        Permission::Viewer.as_str(),
        actor_user_id,
    )
    .await
}

pub async fn deny_feature(
    s: &SpaceStore,
    feature: Feature,
    grantee: &AclGrantee,
    actor_user_id: Option<&str>,
) -> Result<AclEntry> {
    grant_permission(s, ResourceType::Feature, feature.as_str(), grantee, DENIED, actor_user_id)
        .await
}

pub async fn revoke_feature(
    s: &SpaceStore,
    feature: Feature,
    grantee: &AclGrantee,
    actor_user_id: Option<&str>,
) -> Result<bool> {
    revoke_permission(s, ResourceType::Feature, feature.as_str(), grantee, actor_user_id).await
}

pub async fn list_live_grants(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_ids: &[String],
    user_id: &str,
    groups: &[String],
) -> Result<Vec<AclRow>> {
    if resource_ids.is_empty() {
        return Ok(Vec::new());
    }
    let groups = effective_groups(groups);

    let mut params: Params = crate::params![resource_type.as_str()];
    push_all(&mut params, resource_ids);
    params.push(user_id.into_value());
    push_all(&mut params, &groups);
    params.push(s.now_secs().into_value());
    s.db
        .query_all(
            &format!(
                "SELECT {} FROM acl WHERE resource_type = ? AND resource_id IN ({}) \
                 AND ((user_id = ? AND group_id IS NULL) OR (user_id IS NULL AND group_id IN ({}))) AND {}",
                AclRow::COLUMNS,
                placeholders(resource_ids.len()),
                placeholders(groups.len()),
                LIVE_SQL
            ),
            params,
            AclRow::from_row,
        )
        .await
}

pub async fn list_live_grants_on(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    user_id: &str,
    groups: &[String],
) -> Result<Vec<AclRow>> {
    list_live_grants(s, resource_type, &[resource_id.to_owned()], user_id, groups).await
}

pub fn best_acl_entry(rows: &[AclRow]) -> Option<AclEntry> {
    strongest_grant(rows.iter(), |row| row.permission.as_str()).map(AclRow::to_entry)
}

pub async fn token_issuer_id(s: &SpaceStore, principal_id: &str) -> Result<Option<String>> {
    if !principal_id.starts_with("token_") {
        return Ok(None);
    }
    let created_by = s
        .db
        .query_opt(
            "SELECT created_by FROM acl WHERE user_id = ? AND kind = 'token'",
            crate::params![principal_id],
            |r| r.opt_string(0),
        )
        .await?;
    Ok(created_by.flatten().filter(|s| !s.is_empty()))
}

#[derive(Debug, Clone)]
pub struct DocumentGrantChain {
    pub tree_resource_ids: Vec<String>,
    pub direct: Vec<AclRow>,
    pub tree: Vec<AclRow>,
    pub category: Vec<AclRow>,
    pub space: Vec<AclRow>,
}

pub async fn list_document_grant_chain(
    s: &SpaceStore,
    document_id: &str,
    user_id: &str,
    groups: &[String],
) -> Result<DocumentGrantChain> {
    let mut tree_resource_ids = vec![document_id.to_owned()];
    tree_resource_ids.extend(get_document_ancestor_ids(s, document_id).await?);

    let direct = list_live_grants_on(s, ResourceType::Document, document_id, user_id, groups).await?;
    let tree =
        list_live_grants(s, ResourceType::DocumentTree, &tree_resource_ids, user_id, groups).await?;
    let category_ids = get_category_ids_for_document_ids(s, &tree_resource_ids).await?;
    let category =
        list_live_grants(s, ResourceType::Category, &category_ids, user_id, groups).await?;
    let space =
        list_live_grants_on(s, ResourceType::Space, &s.space_id, user_id, groups).await?;

    Ok(DocumentGrantChain { tree_resource_ids, direct, tree, category, space })
}

pub async fn get_document_ancestor_ids(s: &SpaceStore, document_id: &str) -> Result<Vec<String>> {
    s.db
        .query_all(
            "WITH RECURSIVE ancestor(id, parent_id) AS (\
               SELECT id, parent_id FROM document WHERE id = ? \
               UNION \
               SELECT d.id, d.parent_id FROM document d JOIN ancestor a ON d.id = a.parent_id\
             ) SELECT id FROM ancestor WHERE id <> ?",
            crate::params![document_id, document_id],
            |r| r.string(0),
        )
        .await
}

pub async fn get_document_descendant_ids(
    s: &SpaceStore,
    root_ids: &[String],
) -> Result<HashSet<String>> {
    let mut descendants: HashSet<String> = root_ids.iter().cloned().collect();
    if root_ids.is_empty() {
        return Ok(descendants);
    }
    let mut p: Params = Vec::new();
    push_all(&mut p, root_ids);
    let rows = s
        .db
        .query_all(
            &format!(
                "WITH RECURSIVE descendant(id) AS (\
                   SELECT id FROM document WHERE id IN ({}) \
                   UNION \
                   SELECT d.id FROM document d JOIN descendant ON d.parent_id = descendant.id\
                 ) SELECT id FROM descendant",
                placeholders(root_ids.len())
            ),
            p,
            |r| r.string(0),
        )
        .await?;
    descendants.extend(rows);
    Ok(descendants)
}

pub async fn get_category_ids_for_document_ids(
    s: &SpaceStore,
    document_ids: &[String],
) -> Result<Vec<String>> {
    if document_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut p: Params = Vec::new();
    push_all(&mut p, document_ids);
    s.db
        .query_all(
            &format!(
                "SELECT id FROM category WHERE slug IN (SELECT value FROM property WHERE document_id IN ({}) AND key IN ('category', 'collection'))",
                placeholders(document_ids.len())
            ),
            p,
            |r| r.string(0),
        )
        .await
}

pub async fn get_document_category_resource_ids(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<String>> {
    let mut ids = vec![document_id.to_owned()];
    ids.extend(get_document_ancestor_ids(s, document_id).await?);
    get_category_ids_for_document_ids(s, &ids).await
}

pub async fn get_document_ids_for_category_roots(
    s: &SpaceStore,
    category_ids: &[String],
) -> Result<HashSet<String>> {
    if category_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let mut p: Params = Vec::new();
    push_all(&mut p, category_ids);
    let slugs = s
        .db
        .query_all(
            &format!("SELECT slug FROM category WHERE id IN ({})", placeholders(category_ids.len())),
            p,
            |r| r.string(0),
        )
        .await?;
    if slugs.is_empty() {
        return Ok(HashSet::new());
    }

    let mut p: Params = Vec::new();
    push_all(&mut p, &slugs);
    let root_ids = s
        .db
        .query_all(
            &format!(
                "SELECT document_id FROM property WHERE key IN ('category', 'collection') AND value IN ({})",
                placeholders(slugs.len())
            ),
            p,
            |r| r.string(0),
        )
        .await?;
    get_document_descendant_ids(s, &root_ids).await
}

pub async fn document_parent_map(s: &SpaceStore) -> Result<HashMap<String, Option<String>>> {
    let rows = s
        .db
        .query_all("SELECT id, parent_id FROM document", crate::params![], |r| {
            Ok((r.string(0)?, r.opt_string(1)?))
        })
        .await?;
    Ok(rows.into_iter().collect())
}

pub(crate) async fn list_permissions(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
) -> Result<Vec<AclEntry>> {
    let rows = s
        .db
        .query_all(
            &format!(
                "SELECT {} FROM acl WHERE resource_type = ? AND resource_id = ?",
                AclRow::COLUMNS
            ),
            crate::params![resource_type.as_str(), resource_id],
            AclRow::from_row,
        )
        .await?;
    Ok(rows.iter().map(AclRow::to_entry).collect())
}

pub async fn list_all_role_permissions(s: &SpaceStore) -> Result<Vec<AclEntry>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl", AclRow::COLUMNS),
            crate::params![],
            AclRow::from_row,
        )
        .await?;
    Ok(rows
        .iter()
        .filter(|row| row.resource_type != ResourceType::Feature.as_str())
        .map(AclRow::to_entry)
        .collect())
}

pub async fn list_feature_permissions(s: &SpaceStore) -> Result<Vec<AclEntry>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE resource_type = 'feature'", AclRow::COLUMNS),
            crate::params![],
            AclRow::from_row,
        )
        .await?;
    Ok(rows.iter().map(AclRow::to_entry).collect())
}

pub async fn list_user_permissions(
    s: &SpaceStore,
    user_id: &str,
    groups: &[String],
    resource_type: Option<ResourceType>,
) -> Result<Vec<AclEntry>> {
    let mut cond = String::from("user_id = ?");
    let mut p: Params = crate::params![user_id];
    if let Some(t) = resource_type {
        cond.push_str(" AND resource_type = ?");
        p.push(t.as_str().into_value());
    }
    let mut rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE {cond}", AclRow::COLUMNS),
            p,
            AclRow::from_row,
        )
        .await?;

    if !groups.is_empty() {
        let mut cond = format!("user_id IS NULL AND group_id IN ({})", placeholders(groups.len()));
        let mut p: Params = Vec::new();
        push_all(&mut p, groups);
        if let Some(t) = resource_type {
            cond.push_str(" AND resource_type = ?");
            p.push(t.as_str().into_value());
        }
        let group_rows = s
            .db
            .query_all(
                &format!("SELECT {} FROM acl WHERE {cond}", AclRow::COLUMNS),
                p,
                AclRow::from_row,
            )
            .await?;
        rows.extend(group_rows);
    }

    Ok(rows.iter().map(AclRow::to_entry).collect())
}

pub async fn find_resource_scoped_grant(
    s: &SpaceStore,
    user_id: &str,
    groups: &[String],
) -> Result<Option<(String, String)>> {
    let mut p: Params = crate::params![s.now_secs(), user_id];
    let mut grantee = String::from("user_id = ?");
    if !groups.is_empty() {
        grantee = format!("(user_id = ? OR (user_id IS NULL AND group_id IN ({})))", placeholders(groups.len()));
        push_all(&mut p, groups);
    }
    s.db
        .query_opt(
            &format!(
                "SELECT resource_type, resource_id FROM acl WHERE resource_type IN ('document', 'document_tree', 'category') AND {LIVE_SQL} AND {grantee} LIMIT 1"
            ),
            p,
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await
}

pub async fn list_grant_levels(
    s: &SpaceStore,
    resource_type: ResourceType,
    user_id: &str,
    groups: &[String],
) -> Result<Vec<(String, String)>> {
    let groups = effective_groups(groups);
    let mut p: Params = crate::params![resource_type.as_str(), user_id];
    push_all(&mut p, &groups);
    p.push(s.now_secs().into_value());
    s.db
        .query_all(
            &format!(
                "SELECT resource_id, permission FROM acl WHERE resource_type = ? AND ((user_id = ? AND group_id IS NULL) OR (user_id IS NULL AND group_id IN ({}))) AND {}",
                placeholders(groups.len()),
                LIVE_SQL
            ),
            p,
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await
}

#[derive(Debug, Clone)]
pub struct FeatureGrants {
    pub user: Option<AclRow>,
    pub group: Option<AclRow>,
}

pub async fn list_live_feature_grants(
    s: &SpaceStore,
    feature: Feature,
    user_id: &str,
    groups: &[String],
) -> Result<FeatureGrants> {
    let now = s.now_secs();
    let user = s
        .db
        .query_opt(
            &format!(
                "SELECT {} FROM acl WHERE resource_type = 'feature' AND resource_id = ? AND user_id = ? AND group_id IS NULL AND {}",
                AclRow::COLUMNS,
                LIVE_SQL
            ),
            crate::params![feature.as_str(), user_id, now],
            AclRow::from_row,
        )
        .await?;

    let groups = effective_groups(groups);
    let mut p: Params = crate::params![feature.as_str()];
    push_all(&mut p, &groups);
    p.push(now.into_value());
    let group = s
        .db
        .query_opt(
            &format!(
                "SELECT {} FROM acl WHERE resource_type = 'feature' AND resource_id = ? AND user_id IS NULL AND group_id IN ({}) AND {}",
                AclRow::COLUMNS,
                placeholders(groups.len()),
                LIVE_SQL
            ),
            p,
            AclRow::from_row,
        )
        .await?;

    Ok(FeatureGrants { user, group })
}

pub async fn get_resource_scoped_grantees(
    s: &SpaceStore,
) -> Result<(HashSet<String>, HashSet<String>)> {
    let rows = s
        .db
        .query_all(
            "SELECT DISTINCT user_id, group_id FROM acl WHERE resource_type IN ('document', 'document_tree', 'category')",
            crate::params![],
            |r| Ok((r.opt_string(0)?, r.opt_string(1)?)),
        )
        .await?;
    let mut user_ids = HashSet::new();
    let mut group_ids = HashSet::new();
    for (user_id, group_id) in rows {
        if let Some(g) = group_id.filter(|g| !g.is_empty()) {
            group_ids.insert(g);
        } else if let Some(u) = user_id.filter(|u| !u.is_empty()) {
            user_ids.insert(u);
        }
    }
    Ok((user_ids, group_ids))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentAccessGrant {
    pub resource_type: String,
    pub resource_id: String,
    pub inherited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_label: Option<String>,
    pub permission: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentAccessEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub permission: String,
    pub via: DocumentAccessGrant,
    pub grants: Vec<DocumentAccessGrant>,
}

pub(crate) async fn list_document_access(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<DocumentAccessEntry>> {
    let mut tree_ids = vec![document_id.to_owned()];
    tree_ids.extend(get_document_ancestor_ids(s, document_id).await?);
    let category_ids = get_document_category_resource_ids(s, document_id).await?;

    let mut p: Params = crate::params![document_id];
    let mut scopes = vec![
        "(resource_type = 'document' AND resource_id = ?)".to_owned(),
        format!("(resource_type = 'document_tree' AND resource_id IN ({}))", placeholders(tree_ids.len())),
        "(resource_type = 'space' AND resource_id = ?)".to_owned(),
    ];
    push_all(&mut p, &tree_ids);
    p.push(s.space_id.as_str().into_value());
    if !category_ids.is_empty() {
        scopes.push(format!(
            "(resource_type = 'category' AND resource_id IN ({}))",
            placeholders(category_ids.len())
        ));
        push_all(&mut p, &category_ids);
    }

    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE {}", AclRow::COLUMNS, scopes.join(" OR ")),
            p,
            AclRow::from_row,
        )
        .await?;

    let labels = get_acl_resource_labels(s, &rows).await?;

    let mut order: Vec<String> = Vec::new();
    let mut grantees: HashMap<String, (Option<String>, Option<String>, Vec<DocumentAccessGrant>)> =
        HashMap::new();
    for row in &rows {
        if row.kind.is_some() || Permission::parse(&row.permission).is_none() {
            continue;
        }
        let (key, user_id, group_id) = match (
            row.user_id.as_deref().filter(|s| !s.is_empty()),
            row.group_id.as_deref().filter(|s| !s.is_empty()),
        ) {
            (Some(u), _) => (format!("user:{u}"), Some(u.to_owned()), None),
            (None, Some(g)) => (format!("group:{g}"), None, Some(g.to_owned())),
            (None, None) => continue,
        };
        let entry = grantees.entry(key.clone()).or_insert_with(|| {
            order.push(key.clone());
            (user_id, group_id, Vec::new())
        });
        entry.2.push(DocumentAccessGrant {
            resource_type: row.resource_type.clone(),
            resource_id: row.resource_id.clone(),
            inherited: row.resource_id != document_id,
            resource_label: labels.get(&format!("{}:{}", row.resource_type, row.resource_id)).cloned(),
            permission: row.permission.clone(),
            created_at: row.created_at,
        });
    }

    let mut out = Vec::new();
    for key in order {
        if let Some((user_id, group_id, grants)) = grantees.remove(&key) {
            let via = match strongest_grant(grants.iter().cloned(), |g| g.permission.as_str()) {
                Some(v) => v,
                None => continue,
            };
            out.push(DocumentAccessEntry {
                user_id,
                group_id,
                permission: via.permission.clone(),
                via,
                grants,
            });
        }
    }
    Ok(out)
}

async fn get_acl_resource_labels(
    s: &SpaceStore,
    rows: &[AclRow],
) -> Result<HashMap<String, String>> {
    let mut labels: HashMap<String, String> = HashMap::new();

    let document_ids: Vec<String> = rows
        .iter()
        .filter(|r| r.resource_type == "document" || r.resource_type == "document_tree")
        .map(|r| r.resource_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let category_ids: Vec<String> = rows
        .iter()
        .filter(|r| r.resource_type == "category")
        .map(|r| r.resource_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    if !document_ids.is_empty() {
        let mut p: Params = Vec::new();
        push_all(&mut p, &document_ids);
        let titles = s
            .db
            .query_all(
                &format!(
                    "SELECT document_id, value FROM property WHERE document_id IN ({}) AND key = 'title'",
                    placeholders(document_ids.len())
                ),
                p.clone(),
                |r| Ok((r.string(0)?, r.string(1)?)),
            )
            .await?;
        let slugs = s
            .db
            .query_all(
                &format!(
                    "SELECT id, slug FROM document WHERE id IN ({})",
                    placeholders(document_ids.len())
                ),
                p,
                |r| Ok((r.string(0)?, r.string(1)?)),
            )
            .await?;

        let title_by_id: HashMap<String, String> =
            titles.into_iter().map(|(id, value)| (id, crate::documents::properties::stored_value_to_text(&value))).collect();
        for (id, slug) in slugs {
            let label = match title_by_id.get(&id) {
                Some(t) if !t.is_empty() => t.clone(),
                _ => slug,
            };
            labels.insert(format!("document:{id}"), label.clone());
            labels.insert(format!("document_tree:{id}"), label);
        }
    }

    if !category_ids.is_empty() {
        let mut p: Params = Vec::new();
        push_all(&mut p, &category_ids);
        let categories = s
            .db
            .query_all(
                &format!(
                    "SELECT id, name FROM category WHERE id IN ({})",
                    placeholders(category_ids.len())
                ),
                p,
                |r| Ok((r.string(0)?, r.string(1)?)),
            )
            .await?;
        for (id, name) in categories {
            labels.insert(format!("category:{id}"), name);
        }
    }

    Ok(labels)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(event: AclEvent) -> AclChangeLog {
        AclChangeLog {
            event,
            resource_type: "document".into(),
            resource_id: "doc_1".into(),
            ..Default::default()
        }
    }

    #[test]
    fn grant_message_for_user_with_and_without_name() {
        let mut l = log(AclEvent::Grant);
        l.user_id = Some("u1".into());
        l.permission = Some("editor".into());
        assert_eq!(l.message(), "Granted editor permission on document doc_1 to u1");
        l.target_name = Some("Ann".into());
        assert_eq!(l.message(), "Granted editor permission on document doc_1 to user Ann");
        assert_eq!(l.details().get("targetName").and_then(|v| v.as_str()), Some("Ann"));
    }

    #[test]
    fn credential_and_group_messages() {
        let mut l = log(AclEvent::Revoke);
        l.resource_type = "space".into();
        l.resource_id = "space_1".into();
        l.user_id = Some("token_1".into());
        l.kind = Some("token".into());
        l.target_name = Some("ignored".into());
        assert_eq!(l.message(), "Revoked permission on the space from credential token_1");
        assert!(l.details().get("targetName").is_none());

        let mut g = log(AclEvent::Revoke);
        g.group_id = Some("staff".into());
        assert_eq!(g.message(), "Revoked permission on document doc_1 from group staff");
    }

    #[test]
    fn details_key_order_and_omissions() {
        let mut l = log(AclEvent::Grant);
        l.group_id = Some("g".into());
        l.permission = Some("viewer".into());
        let keys: Vec<String> = l.details().keys().cloned().collect();
        assert_eq!(
            keys,
            vec!["message", "permission", "targetGroupId", "resourceType", "resourceId"]
        );
    }

    #[test]
    fn document_scope_decides_audit_target() {
        assert!(log(AclEvent::Grant).is_document_scoped());
        let mut l = log(AclEvent::Grant);
        l.resource_type = "category".into();
        assert!(!l.is_document_scoped());
    }

    #[test]
    fn best_entry_picks_strongest() {
        let mk = |perm: &str, id: &str| AclRow {
            resource_type: "space".into(),
            resource_id: id.into(),
            user_id: None,
            group_id: Some("public".into()),
            permission: perm.into(),
            created_at: 1,
            updated_at: 1,
            name: None,
            secret: None,
            kind: None,
            expires_at: None,
            last_used_at: None,
            created_by: None,
            revoked_at: None,
        };
        let rows = vec![mk("viewer", "a"), mk("editor", "b"), mk("editor", "c")];
        assert_eq!(best_acl_entry(&rows).unwrap().resource_id, "b");
        assert!(best_acl_entry(&[]).is_none());
    }
}
