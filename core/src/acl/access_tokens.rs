//! Access tokens. Port of `server/src/db/space/accessTokens.ts`.
//!
//! A token is an `acl` row that carries a credential: same table, same
//! resolution, plus the columns needed to authenticate it. So a token is scoped
//! to exactly one resource, and deleting it takes its grant with it. What the row
//! grants is a ceiling; resolution (the consumer's) caps it at what `created_by`
//! can still do (see `acl::store::token_issuer_id`).
//!
//! # Data vs decision
//!
//! `validateAccessToken` in the TS also checks that the token's creator still
//! belongs to the space (via `hasPermission`) and revokes the token if not. That
//! is a decision, so it is split: [`lookup_access_token`] verifies the secret and
//! expiry and returns the row; the consumer then checks the creator and calls
//! [`touch_access_token`] (valid) or [`revoke_access_token`] (creator gone).
//!
//! `listPersonalAccessTokens` iterates every space the user belongs to, which
//! needs the space index and one store per space: the consumer loops over its
//! spaces calling [`personal_access_tokens_in_space`] and then
//! [`sort_personal_access_tokens`]. Which spaces the user belongs to is an access
//! decision (`listUserSpaces`), so it is the consumer's.
//!
//! Timestamps are Unix seconds.

use rand::RngCore;
use serde::Serialize;

use crate::acl::permissions::{AclKind, ResourceType};
use crate::acl::credentials::{
    credential_row, find_credential, insert_credential, revoke_credential, touch_credential,
    NewCredential,
};
use crate::acl::store::{log_acl_change, AclChangeLog, AclEvent, AclRow};
use crate::digest::sha256_hex;
use crate::db::{create_id, IdType, SpaceStore};
use crate::Result;

/// Ten years: long enough for any standing credential, short enough to expire.
pub const MAX_ACCESS_TOKEN_EXPIRY_DAYS: i64 = 3650;

#[derive(Debug, Clone)]
pub struct CreateAccessTokenOptions {
    pub name: String,
    pub resource_type: ResourceType,
    pub resource_id: String,
    pub permission: String,
    pub expires_at: Option<i64>,
    pub created_by: String,
}

/// What a token is scoped to, as the API reports it.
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

/// Token metadata as the API reports it, without the secret.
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

/// A token as its issuer sees it: which space it opens, and what it grants there.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAccessToken {
    #[serde(flatten)]
    pub token: AccessTokenSummary,
    pub space_id: String,
    pub space_name: String,
    pub resources: Vec<TokenResource>,
}

/// A token whose secret matched and that is neither revoked nor expired.
#[derive(Debug, Clone)]
pub struct ValidatedToken {
    pub token: AclRow,
    pub token_id: String,
}

/// A cryptographically random token, `at_<64 hex characters>` (32 random bytes).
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

/// A minted token: its id, and the secret, shown only here.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedAccessToken {
    pub id: String,
    pub token: String,
}

/// Mint a token scoped to one resource. The secret is returned once and only its
/// hash is stored.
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
            resource_type: options.resource_type,
            resource_id: &options.resource_id,
            permission: &options.permission,
            name: &options.name,
            secret: Some(&hash),
            expires_at: options.expires_at,
            created_by: &options.created_by,
            created_at: s.now_secs(),
        },
    )
    .await?;
    Ok(CreatedAccessToken { id, token })
}

/// Re-scope a token, or change what it grants. `false` when there is no such token.
pub async fn grant_token_access(
    s: &SpaceStore,
    token_id: &str,
    resource_type: ResourceType,
    resource_id: &str,
    permission: &str,
    actor_user_id: Option<&str>,
) -> Result<bool> {
    // Read first so the audit entry can say what the grant moved away from.
    let previous = match find_credential(s, AclKind::Token, token_id).await? {
        Some(p) => p,
        None => return Ok(false),
    };

    s.db
        .execute(
            &format!(
                "UPDATE acl SET resource_type = ?, resource_id = ?, permission = ?, updated_at = ? WHERE {}", credential_row(AclKind::Token)
            ),
            crate::params![resource_type.as_str(), resource_id, permission, s.now_secs(), token_id],
        )
        .await?;

    let rescoped =
        previous.resource_type != resource_type.as_str() || previous.resource_id != resource_id;
    let actor = actor_user_id.map(str::to_owned);

    // A re-scope takes access away from the old resource, so log it there too.
    if rescoped {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Revoke,
                resource_type: previous.resource_type.clone(),
                resource_id: previous.resource_id.clone(),
                user_id: Some(token_id.to_owned()),
                previous_permission: Some(previous.permission.clone()),
                actor_user_id: actor.clone(),
                kind: Some(AclKind::Token.as_str().to_owned()),
                ..Default::default()
            },
        )
        .await?;
    }

    if rescoped || previous.permission != permission {
        log_acl_change(
            s,
            &AclChangeLog {
                event: AclEvent::Grant,
                resource_type: resource_type.as_str().to_owned(),
                resource_id: resource_id.to_owned(),
                user_id: Some(token_id.to_owned()),
                permission: Some(permission.to_owned()),
                previous_permission: if rescoped { None } else { Some(previous.permission.clone()) },
                actor_user_id: actor,
                kind: Some(AclKind::Token.as_str().to_owned()),
                ..Default::default()
            },
        )
        .await?;
    }

    Ok(true)
}

/// The resource a token is scoped to, at the level it was granted (a ceiling).
/// The secret's hash is not selected.
pub async fn list_token_resources(
    s: &SpaceStore,
    token_id: &str,
    resource_type: Option<ResourceType>,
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
        .filter(|row| resource_type.map(|t| row.resource_type == t.as_str()).unwrap_or(true))
        .collect())
}

/// Whether a row's expiry has passed, compared like the TS compares a `Date`
/// (the stored seconds against the current instant).
pub fn is_expired(expires_at: Option<i64>, now_ms: i64) -> bool {
    match expires_at {
        Some(at) => at.saturating_mul(1000) < now_ms,
        None => false,
    }
}

/// Look a presented token up: its hash must match an unrevoked `token` row that
/// carries a secret, an issuer and an id, and that has not expired. `None`
/// otherwise. This does **not** check the issuer still belongs to the space nor
/// record the use; see the module docs.
pub async fn lookup_access_token(s: &SpaceStore, token: &str) -> Result<Option<ValidatedToken>> {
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

/// Record that a token authenticated (`last_used_at = now`).
pub async fn touch_access_token(s: &SpaceStore, token_id: &str) -> Result<()> {
    touch_credential(s, AclKind::Token, token_id).await
}

/// Revoke an access token (soft delete): the row and its grant stay, the secret
/// stops authenticating. Re-revoking succeeds without a second audit entry.
/// `false` when there is no such token.
pub(crate) async fn revoke_access_token(
    s: &SpaceStore,
    token_id: &str,
    actor_user_id: Option<&str>,
) -> Result<bool> {
    let previous = match find_credential(s, AclKind::Token, token_id).await? {
        Some(p) => p,
        None => return Ok(false),
    };

    revoke_credential(s, AclKind::Token, &previous, actor_user_id).await?;
    Ok(true)
}

/// All access tokens of a space, without the token values.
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

/// One token's metadata by id.
pub async fn get_access_token(
    s: &SpaceStore,
    token_id: &str,
) -> Result<Option<AccessTokenSummary>> {
    Ok(find_credential(s, AclKind::Token, token_id).await?.as_ref().map(to_summary))
}

/// Whether a credential holds a grant under this id: any kind, revoked ones
/// included. The question is what the principal *is*, not what it may do.
pub async fn has_credential_grant(s: &SpaceStore, principal_id: &str) -> Result<bool> {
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

/// The tokens this user minted in this space.
pub async fn list_access_tokens_created_by(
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

/// This space's tokens issued by `user_id`, with what they are scoped to
/// (the per-space step of `listPersonalAccessTokens`).
pub async fn personal_access_tokens_in_space(
    s: &SpaceStore,
    space_name: &str,
    user_id: &str,
) -> Result<Vec<PersonalAccessToken>> {
    let mut tokens = Vec::new();
    for token in list_access_tokens_created_by(s, user_id).await? {
        let resources = list_token_resources(s, &token.id, None).await?;
        tokens.push(PersonalAccessToken {
            token,
            space_id: s.space_id.clone(),
            space_name: space_name.to_owned(),
            resources,
        });
    }
    Ok(tokens)
}

/// Newest first, as `listPersonalAccessTokens` returns them.
pub fn sort_personal_access_tokens(tokens: &mut [PersonalAccessToken]) {
    tokens.sort_by(|a, b| b.token.created_at.cmp(&a.token.created_at));
}

/// Whether this space holds a token with this id that `user_id` issued.
/// False for someone else's token too.
pub async fn is_token_issued_by(s: &SpaceStore, user_id: &str, token_id: &str) -> Result<bool> {
    Ok(get_access_token(s, token_id)
        .await?
        .and_then(|t| t.created_by)
        .map(|c| c == user_id)
        .unwrap_or(false))
}

/// Delete an access token permanently; the row is the token, so its grant goes
/// with it. `false` when there is no such token. An already-revoked token logged
/// its revoke when it happened, so deleting one logs nothing.
pub async fn delete_access_token(
    s: &SpaceStore,
    token_id: &str,
    actor_user_id: Option<&str>,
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
                actor_user_id: actor_user_id.map(str::to_owned),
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

    #[test]
    fn personal_tokens_sort_newest_first() {
        let mk = |id: &str, created_at: i64| PersonalAccessToken {
            token: AccessTokenSummary {
                id: id.into(),
                name: None,
                expires_at: None,
                last_used_at: None,
                created_at,
                created_by: None,
                revoked_at: None,
            },
            space_id: "s".into(),
            space_name: "S".into(),
            resources: vec![],
        };
        let mut v = vec![mk("a", 1), mk("b", 3), mk("c", 2)];
        sort_personal_access_tokens(&mut v);
        let ids: Vec<&str> = v.iter().map(|t| t.token.id.as_str()).collect();
        assert_eq!(ids, vec!["b", "c", "a"]);
    }
}
