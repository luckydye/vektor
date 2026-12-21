use rand::RngCore;
use serde::Serialize;

use crate::acl::permissions::AclKind;
use crate::acl::credentials::{
    credential_row, find_credential, insert_credential, revoke_credential, touch_credential,
    NewCredential,
};
use crate::acl::store::{log_acl_change, AclChangeLog, AclEvent, AclRow};
use crate::digest::sha256_hex;
use crate::db::{create_id, IdType, SpaceStore};
use crate::Result;

#[derive(Debug, Clone)]
pub struct CreateAccessTokenOptions {
    pub name: String,
    pub resource_type: String,
    pub resource_id: String,
    pub permission: String,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenResource {
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Option<String>,
    pub permission: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessTokenSummary {
    pub id: String,
    pub name: Option<String>,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
    pub created_by: Option<String>,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ValidatedToken {
    pub token: AclRow,
    pub token_id: String,
}

pub fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("at_{}", hex::encode(bytes))
}

fn to_summary(row: &AclRow) -> AccessTokenSummary {
    AccessTokenSummary {
        id: row.user_id.clone().unwrap_or_default(),
        name: row.name.clone(),
        expires_at: row.expires_at,
        last_used_at: row.last_used_at,
        created_at: row.created_at,
        created_by: row.created_by.clone(),
        revoked_at: row.revoked_at,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedAccessToken {
    pub id: String,
    pub token: String,
}

pub(crate) async fn create_access_token(
    s: &SpaceStore,
    options: &CreateAccessTokenOptions,
) -> Result<CreatedAccessToken> {
    let token = generate_token();
    let id = create_id(IdType::AccessToken);
    let hash = sha256_hex(&token);
    insert_credential(
        s,
        NewCredential {
            kind: AclKind::Token,
            id: &id,
            resource_type: &options.resource_type,
            resource_id: &options.resource_id,
            permission: &options.permission,
            name: &options.name,
            secret: Some(&hash),
            expires_at: options.expires_at,
            created_at: s.now_secs(),
        },
    )
    .await?;
    Ok(CreatedAccessToken { id, token })
}

pub(crate) async fn list_token_resources(
    s: &SpaceStore,
    token_id: &str,
    resource_type: Option<&str>,
) -> Result<Vec<TokenResource>> {
    let rows = s
        .db
        .query_all(
            &format!(
                "SELECT resource_type, resource_id, user_id, permission, created_at, updated_at FROM acl WHERE {}", credential_row(AclKind::Token)
            ),
            crate::params![token_id],
            |r| {
                Ok(TokenResource {
                    resource_type: r.string(0)?,
                    resource_id: r.string(1)?,
                    user_id: r.opt_string(2)?,
                    permission: r.string(3)?,
                    created_at: r.ts(4)?,
                    updated_at: r.ts(5)?,
                })
            },
        )
        .await?;
    Ok(rows
        .into_iter()
        .filter(|row| resource_type.map(|t| row.resource_type == t).unwrap_or(true))
        .collect())
}

pub fn is_expired(expires_at: Option<i64>, now_ms: i64) -> bool {
    match expires_at {
        Some(at) => at.saturating_mul(1000) < now_ms,
        None => false,
    }
}

pub(crate) async fn lookup_access_token(s: &SpaceStore, token: &str) -> Result<Option<ValidatedToken>> {
    let row = s
        .db
        .query_opt(
            &format!(
                "SELECT {} FROM acl WHERE secret = ? AND kind = 'token' AND revoked_at IS NULL LIMIT 1",
                AclRow::COLUMNS
            ),
            crate::params![sha256_hex(token)],
            AclRow::from_row,
        )
        .await?;

    let row = match row {
        Some(r) => r,
        None => return Ok(None),
    };
    let has_parts = row.secret.is_some()
        && row.created_by.as_deref().map(|c| !c.is_empty()).unwrap_or(false)
        && row.user_id.as_deref().map(|u| !u.is_empty()).unwrap_or(false);
    if !has_parts || is_expired(row.expires_at, s.now_ms()) {
        return Ok(None);
    }

    let token_id = row.user_id.clone().unwrap_or_default();
    Ok(Some(ValidatedToken { token: row, token_id }))
}

pub(crate) async fn touch_access_token(s: &SpaceStore, token_id: &str) -> Result<()> {
    touch_credential(s, AclKind::Token, token_id).await
}

pub(crate) async fn revoke_access_token(
    s: &SpaceStore,
    token_id: &str,
) -> Result<bool> {
    let previous = match find_credential(s, AclKind::Token, token_id).await? {
        Some(p) => p,
        None => return Ok(false),
    };

    revoke_credential(s, AclKind::Token, &previous).await?;
    Ok(true)
}

pub(crate) async fn list_access_tokens(s: &SpaceStore) -> Result<Vec<AccessTokenSummary>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE kind = 'token'", AclRow::COLUMNS),
            crate::params![],
            AclRow::from_row,
        )
        .await?;
    Ok(rows.iter().map(to_summary).collect())
}

pub(crate) async fn get_access_token(
    s: &SpaceStore,
    token_id: &str,
) -> Result<Option<AccessTokenSummary>> {
    Ok(find_credential(s, AclKind::Token, token_id).await?.as_ref().map(to_summary))
}

pub(crate) async fn has_credential_grant(s: &SpaceStore, principal_id: &str) -> Result<bool> {
    let row = s
        .db
        .query_opt(
            "SELECT kind FROM acl WHERE user_id = ? AND kind IS NOT NULL LIMIT 1",
            crate::params![principal_id],
            |r| r.opt_string(0),
        )
        .await?;
    Ok(row.is_some())
}

pub(crate) async fn list_access_tokens_created_by(
    s: &SpaceStore,
    user_id: &str,
) -> Result<Vec<AccessTokenSummary>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {} FROM acl WHERE kind = 'token' AND created_by = ?", AclRow::COLUMNS),
            crate::params![user_id],
            AclRow::from_row,
        )
        .await?;
    Ok(rows.iter().map(to_summary).collect())
}

pub(crate) async fn delete_access_token(
    s: &SpaceStore,
    token_id: &str,
) -> Result<bool> {
    let deleted: Vec<AclRow> = s
        .db
        .query_all(
            &format!("DELETE FROM acl WHERE {} RETURNING {}", credential_row(AclKind::Token), AclRow::COLUMNS),
            crate::params![token_id],
            AclRow::from_row,
        )
        .await?;
    let deleted = match deleted.into_iter().next() {
        Some(d) => d,
        None => return Ok(false),
    };

    if deleted.revoked_at.is_none() {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Revoke,
                resource_type: deleted.resource_type.clone(),
                resource_id: deleted.resource_id.clone(),
                user_id: Some(token_id.to_owned()),
                previous_permission: Some(deleted.permission.clone()),
                kind: Some(AclKind::Token.as_str().to_owned()),
                ..Default::default()
            },
        )
        .await?;
    }

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_format() {
        let t = generate_token();
        assert!(t.starts_with("at_"));
        assert_eq!(t.len(), 3 + 64);
        assert!(t[3..].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(t, generate_token());
    }

    #[test]
    fn expiry_compares_like_a_date() {
        assert!(!is_expired(None, 10_000));
        assert!(is_expired(Some(5), 10_000));
        assert!(!is_expired(Some(10), 10_000));
        assert!(!is_expired(Some(11), 10_000));
    }
}
