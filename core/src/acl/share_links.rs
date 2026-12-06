//! Share links. Port of `server/src/db/space/shareLinks.ts`.
//!
//! A share link is a viewer-level `acl` row with `kind = 'link'`, optionally
//! protected by an Argon2id password verifier stored in `secret`.
//!
//! # Data vs decision
//!
//! * Password verification ([`verify_password`]) and the HMAC proof helpers are
//!   credential storage/crypto, ported. Whether a request that fails them is
//!   refused is the consumer's call (`ShareLinkPasswordRequiredError`).
//! * `createShareLink` takes the space slug for the returned path from the
//!   caller. `findShareLink` (slug -> space -> link) is the
//!   consumer's: it resolves the slug, then calls [`validate_share_link`].
//! * `AUTH_SECRET` (the HMAC key) is passed in, never read from config here.
//!
//! # Password hashing
//!
//! `platform/bun` hashes with `Bun.password.hash(password)`: Argon2id, 64 MiB
//! memory, 2 passes, 1 lane, 32-byte output, 16-byte salt, PHC string
//! (`$argon2id$v=19$m=65536,t=2,p=1$<salt>$<hash>`). [`hash_password`] writes
//! exactly that, and [`verify_password`] reads the parameters out of whatever
//! PHC string it is given, so rows written by either server verify in both.

use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine;
use crate::digest::{constant_time_eq, hmac_sha256};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Serialize;

use crate::acl::permissions::{AclKind, Permission, ResourceType};
use crate::acl::credentials::{
    find_credential, insert_credential, revoke_credential, touch_credential, NewCredential,
};
use crate::acl::store::AclRow;
use crate::db::{create_id, placeholders, IdType, IntoValue, Params as SqlParams, SpaceStore};
use crate::{Error, Result};

/// Bun's default Argon2id cost: 64 MiB.
const ARGON2_MEMORY_KIB: u32 = 65536;
/// Bun's default Argon2id passes.
const ARGON2_TIME_COST: u32 = 2;
/// Bun's Argon2id parallelism.
const ARGON2_LANES: u32 = 1;

#[derive(Debug, Clone)]
pub struct CreateShareLinkOptions {
    pub name: String,
    pub resource_type: ResourceType,
    pub resource_id: String,
    pub expires_at: i64,
    pub password: Option<String>,
    pub created_by: String,
}

/// A link as the API reports it (never the verifier).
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

/// An Argon2id PHC string (`$argon2id$v=19$m=..,t=..,p=..$<salt>$<hash>`, base64
/// without padding, 32-byte output) built by hand from the raw primitive, so the
/// parameters written are exactly the ones given.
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

/// Hash a password into a PHC string, as `Bun.password.hash` does. CPU- and
/// memory-heavy; it runs on the blocking pool.
pub async fn hash_password(password: &str) -> Result<String> {
    let password = password.to_owned();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        phc_string(bun_params()?, password.as_bytes(), &salt)
    })
    .await
    .map_err(|e| Error::other(format!("argon2 task: {e}")))?
}

/// Whether `password` matches a PHC verifier. A malformed or unsupported
/// verifier is simply `false` (like `Bun.password.verify` throwing is treated as
/// a rejection by callers).
pub async fn verify_password(password: &str, verifier: &str) -> bool {
    let password = password.to_owned();
    let verifier = verifier.to_owned();
    tokio::task::spawn_blocking(move || verify_password_blocking(&password, &verifier))
        .await
        .unwrap_or(false)
}

/// Blocking form of [`verify_password`].
pub fn verify_password_blocking(password: &str, verifier: &str) -> bool {
    match PasswordHash::new(verifier) {
        // The parameters and algorithm come from the PHC string itself.
        Ok(parsed) => Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok(),
        Err(_) => false,
    }
}

/// A created link: its id and the path it is reached at.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedShareLink {
    pub id: String,
    pub path: String,
}

/// Create a link scoped to one resource. `space_slug` is the space's slug (the
/// path is `/<slug>/s/<id>`).
pub(crate) async fn create_share_link(
    s: &SpaceStore,
    options: &CreateShareLinkOptions,
    space_slug: &str,
) -> Result<CreatedShareLink> {
    let id = create_id(IdType::ShareLink);
    let now = s.now_secs();

    let secret: Option<String> = match options.password.as_deref() {
        Some(p) if !p.is_empty() => Some(hash_password(p).await?),
        _ => None,
    };

    insert_credential(
        s,
        NewCredential {
            kind: AclKind::Link,
            id: &id,
            resource_type: options.resource_type,
            resource_id: &options.resource_id,
            permission: Permission::Viewer.as_str(),
            name: &options.name,
            secret: secret.as_deref(),
            expires_at: Some(options.expires_at),
            created_by: &options.created_by,
            created_at: now,
        },
    )
    .await?;

    let path = format!("/{space_slug}/s/{id}");
    Ok(CreatedShareLink { id, path })
}

/// The link row, if it exists, is not revoked and has not expired.
pub async fn validate_share_link(s: &SpaceStore, link_id: &str) -> Result<Option<AclRow>> {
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

/// HMAC proof bound to the stored verifier, so password changes invalidate it.
/// `None` for a link without a password, or without an `auth_secret` (which
/// fails protected attachment access closed).
pub fn share_link_proof(link: &AclRow, auth_secret: Option<&str>) -> Option<String> {
    let secret = link.secret.as_deref().filter(|s| !s.is_empty())?;
    let user_id = link.user_id.as_deref().filter(|u| !u.is_empty())?;
    let key = auth_secret.map(str::trim).filter(|k| !k.is_empty())?;

    Some(hex::encode(hmac_sha256(key.as_bytes(), format!("share-link:{user_id}:{secret}"))))
}

/// Constant-time proof check; an unprotected link needs no proof.
pub fn verify_share_link_proof(
    link: &AclRow,
    proof: Option<&str>,
    auth_secret: Option<&str>,
) -> bool {
    if link.secret.as_deref().map(|s| s.is_empty()).unwrap_or(true) {
        return true;
    }
    let expected = match share_link_proof(link, auth_secret) {
        Some(e) => e,
        None => return false,
    };
    let proof = match proof {
        Some(p) if !p.is_empty() && p.len() == expected.len() => p,
        _ => return false,
    };
    constant_time_eq(proof.as_bytes(), expected.as_bytes())
}

/// Record that a link was opened (`last_used_at = now`).
pub async fn mark_share_link_used(s: &SpaceStore, link_id: &str) -> Result<()> {
    touch_credential(s, AclKind::Link, link_id).await
}

/// Every link of the space, or those on one resource (`resource_id` of any of
/// `resource_types`), newest first.
pub(crate) async fn list_share_links(
    s: &SpaceStore,
    resource: Option<(&str, &[ResourceType])>,
) -> Result<Vec<ShareLinkSummary>> {
    let rows = match resource {
        Some((resource_id, types)) => {
            if types.is_empty() {
                return Ok(Vec::new());
            }
            let mut p: SqlParams = crate::params![resource_id];
            for t in types {
                p.push(t.as_str().into_value());
            }
            s.db
                .query_all(
                    &format!(
                        "SELECT {} FROM acl WHERE kind = 'link' AND resource_id = ? AND resource_type IN ({}) ORDER BY created_at DESC",
                        AclRow::COLUMNS,
                        placeholders(types.len())
                    ),
                    p,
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

/// One link's metadata by id.
pub async fn get_share_link(s: &SpaceStore, link_id: &str) -> Result<Option<ShareLinkSummary>> {
    Ok(find_credential(s, AclKind::Link, link_id).await?.as_ref().map(to_summary))
}

/// Revoke a link (soft). Re-revoking succeeds without a second audit entry.
/// `false` when there is no such link.
pub(crate) async fn revoke_share_link(s: &SpaceStore, link_id: &str, actor_user_id: &str) -> Result<bool> {
    let Some(row) = find_credential(s, AclKind::Link, link_id).await? else {
        return Ok(false);
    };
    revoke_credential(s, AclKind::Link, &row, Some(actor_user_id)).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(secret: Option<&str>) -> AclRow {
        AclRow {
            resource_type: "document".into(),
            resource_id: "doc_1".into(),
            user_id: Some("share_1".into()),
            group_id: None,
            permission: "viewer".into(),
            created_at: 1,
            updated_at: 1,
            name: None,
            secret: secret.map(str::to_owned),
            kind: Some("link".into()),
            expires_at: None,
            last_used_at: None,
            created_by: Some("u".into()),
            revoked_at: None,
        }
    }

    #[test]
    fn unprotected_link_needs_no_proof() {
        assert!(verify_share_link_proof(&link(None), None, None));
        assert!(share_link_proof(&link(None), Some("k")).is_none());
    }

    #[test]
    fn proof_round_trip_and_binding() {
        let l = link(Some("$argon2id$verifier"));
        let proof = share_link_proof(&l, Some(" key ")).unwrap();
        assert_eq!(proof.len(), 64);
        assert!(verify_share_link_proof(&l, Some(&proof), Some("key")));
        assert!(!verify_share_link_proof(&l, Some(&proof), Some("other")));
        assert!(!verify_share_link_proof(&l, Some("x"), Some("key")));
        assert!(!verify_share_link_proof(&l, None, Some("key")));
        // No server secret: protected links fail closed.
        assert!(!verify_share_link_proof(&l, Some(&proof), None));
        // A new password (new verifier) invalidates the old proof.
        let changed = link(Some("$argon2id$other"));
        assert!(!verify_share_link_proof(&changed, Some(&proof), Some("key")));
    }

    #[test]
    fn password_round_trip_and_bun_format() {
        let hash = phc_string(bun_params().unwrap(), b"hunter2", &[7u8; 16]).unwrap();
        assert!(hash.starts_with("$argon2id$v=19$m=65536,t=2,p=1$"));
        assert!(verify_password_blocking("hunter2", &hash));
        assert!(!verify_password_blocking("hunter3", &hash));
        assert!(!verify_password_blocking("hunter2", "not a phc string"));
    }

    #[test]
    fn verifies_a_foreign_phc_string() {
        // Different parameters than ours: the verifier reads them from the string.
        let params = Params::new(8, 1, 1, None).unwrap();
        let hash = phc_string(params, b"pw", &[9u8; 16]).unwrap();
        assert!(hash.starts_with("$argon2id$v=19$m=8,t=1,p=1$"));
        assert!(verify_password_blocking("pw", &hash));
        assert!(!verify_password_blocking("nope", &hash));
    }
}
