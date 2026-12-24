use argon2::{Algorithm, Argon2, Params, PasswordHash, PasswordVerifier, Version};
use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Serialize;

use crate::acl::permissions::AclKind;
use crate::acl::credentials::{
    find_credential, insert_credential, revoke_credential, touch_credential, NewCredential,
};
use crate::acl::store::AclRow;
use crate::db::{create_id, json_list, IdType, SpaceStore, LISTED};
use crate::{Error, Result};

/// OWASP's minimum for two passes; a Durable Object has 128 MB for everything.
const ARGON2_MEMORY_KIB: u32 = 19456;
const ARGON2_TIME_COST: u32 = 2;
const ARGON2_LANES: u32 = 1;

#[derive(Debug, Clone)]
pub struct CreateShareLinkOptions {
    pub name: String,
    pub resource_type: String,
    pub resource_id: String,
    pub permission: String,
    pub expires_at: i64,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareLinkSummary {
    pub id: String,
    pub name: Option<String>,
    pub resource_type: String,
    pub resource_id: String,
    pub has_password: bool,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
    pub created_by: Option<String>,
    pub revoked_at: Option<i64>,
}

fn to_summary(row: &AclRow) -> ShareLinkSummary {
    ShareLinkSummary {
        id: row.user_id.clone().unwrap_or_default(),
        name: row.name.clone(),
        resource_type: row.resource_type.clone(),
        resource_id: row.resource_id.clone(),
        has_password: row.secret.is_some(),
        expires_at: row.expires_at,
        last_used_at: row.last_used_at,
        created_at: row.created_at,
        created_by: row.created_by.clone(),
        revoked_at: row.revoked_at,
    }
}

fn bun_params() -> Result<Params> {
    Params::new(ARGON2_MEMORY_KIB, ARGON2_TIME_COST, ARGON2_LANES, None)
        .map_err(|e| Error::other(format!("argon2 params: {e}")))
}

fn phc_string(params: Params, password: &[u8], salt: &[u8]) -> Result<String> {
    let (m, t, p) = (params.m_cost(), params.t_cost(), params.p_cost());
    let mut out = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password, salt, &mut out)
        .map_err(|e| Error::other(format!("argon2 hash: {e}")))?;
    Ok(format!(
        "$argon2id$v=19$m={m},t={t},p={p}${}${}",
        STANDARD_NO_PAD.encode(salt),
        STANDARD_NO_PAD.encode(out)
    ))
}

pub fn hash_password(password: &str) -> Result<String> {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    phc_string(bun_params()?, password.as_bytes(), &salt)
}

fn verify_password(password: &str, hash: &str) -> Result<bool> {
    let hash = PasswordHash::new(hash).map_err(|e| Error::other(format!("argon2 hash: {e}")))?;
    match Argon2::default().verify_password(password.as_bytes(), &hash) {
        Ok(()) => Ok(true),
        Err(argon2::password_hash::Error::Password) => Ok(false),
        Err(e) => Err(Error::other(format!("argon2 verify: {e}"))),
    }
}

/// Whether a visitor may open the link; one without a password lets everyone in.
pub(crate) async fn check_share_link_password(
    s: &SpaceStore,
    link_id: &str,
    password: Option<&str>,
) -> Result<bool> {
    let link = validate_share_link(s, link_id).await?;
    let link = link.ok_or_else(|| Error::NotFound(format!("share link {link_id}")))?;
    let Some(hash) = link.secret else { return Ok(true) };
    let Some(password) = password.map(str::to_owned) else { return Ok(false) };
    #[cfg(target_arch = "wasm32")]
    return verify_password(&password, &hash);
    #[cfg(not(target_arch = "wasm32"))]
    tokio::task::spawn_blocking(move || verify_password(&password, &hash))
        .await
        .map_err(|e| Error::other(format!("argon2 verify: {e}")))?
}

/// Creates a link credential and returns its id; the URL it lives under is the caller's.
pub(crate) async fn create_share_link(
    s: &SpaceStore,
    options: &CreateShareLinkOptions,
) -> Result<String> {
    let id = create_id(IdType::ShareLink);
    let now = s.now_secs();

    let secret: Option<String> = match options.password.as_deref() {
        Some(p) if !p.is_empty() => Some(hash_password(p)?),
        _ => None,
    };

    insert_credential(
        s,
        NewCredential {
            kind: AclKind::Link,
            id: &id,
            resource_type: &options.resource_type,
            resource_id: &options.resource_id,
            permission: &options.permission,
            name: &options.name,
            secret: secret.as_deref(),
            expires_at: Some(options.expires_at),
            created_at: now,
        },
    )
    .await?;

    Ok(id)
}

pub(crate) async fn validate_share_link(s: &SpaceStore, link_id: &str) -> Result<Option<AclRow>> {
    let Some(row) = find_credential(s, AclKind::Link, link_id).await? else {
        return Ok(None);
    };
    if row.user_id.as_deref().map(|u| u.is_empty()).unwrap_or(true) || row.revoked_at.is_some() {
        return Ok(None);
    }
    if crate::acl::access_tokens::is_expired(row.expires_at, s.now_ms()) {
        return Ok(None);
    }
    Ok(Some(row))
}

pub(crate) async fn mark_share_link_used(s: &SpaceStore, link_id: &str) -> Result<()> {
    touch_credential(s, AclKind::Link, link_id).await
}

pub(crate) async fn list_share_links(
    s: &SpaceStore,
    resource: Option<(&str, &[String])>,
) -> Result<Vec<ShareLinkSummary>> {
    let rows = match resource {
        Some((resource_id, types)) => {
            if types.is_empty() {
                return Ok(Vec::new());
            }
            s.db
                .query_all(
                    &format!(
                        "SELECT {} FROM acl WHERE kind = 'link' AND resource_id = ? AND resource_type IN ({LISTED}) ORDER BY created_at DESC",
                        AclRow::COLUMNS
                    ),
                    crate::params![resource_id, json_list(types)],
                    AclRow::from_row,
                )
                .await?
        }
        None => {
            s.db
                .query_all(
                    &format!(
                        "SELECT {} FROM acl WHERE kind = 'link' ORDER BY created_at DESC",
                        AclRow::COLUMNS
                    ),
                    crate::params![],
                    AclRow::from_row,
                )
                .await?
        }
    };
    Ok(rows.iter().map(to_summary).collect())
}

pub(crate) async fn get_share_link(s: &SpaceStore, link_id: &str) -> Result<Option<ShareLinkSummary>> {
    Ok(find_credential(s, AclKind::Link, link_id).await?.as_ref().map(to_summary))
}

pub(crate) async fn revoke_share_link(s: &SpaceStore, link_id: &str) -> Result<bool> {
    let Some(row) = find_credential(s, AclKind::Link, link_id).await? else {
        return Ok(false);
    };
    revoke_credential(s, AclKind::Link, &row).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_has_the_bun_format() {
        let hash = phc_string(bun_params().unwrap(), b"hunter2", &[7u8; 16]).unwrap();
        assert!(hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(verify_password("hunter2", &hash).unwrap());
        assert!(!verify_password("hunter3", &hash).unwrap());
    }
}
