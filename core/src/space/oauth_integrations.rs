//! OAuth integrations per user: port of `server/src/db/space/oauthIntegrations.ts`.
//!
//! `user_id` here is the integration owner as data. Tokens are encrypted with the
//! platform's key (`SpaceDeps::secrets_key`). Timestamps are Unix seconds; the
//! state TTL is in seconds (TS default 10 minutes).

use serde::Serialize;

use crate::db::{create_id, IdType, Row, SpaceStore};
use crate::secrets::{decrypt_secret, encrypt_secret, EncryptedSecret, SecretsKey};
use crate::{params, Error, Result};

/// Provider ids come from installed extension manifests, so any slug is valid.
pub type OAuthIntegrationProvider = String;

/// Default lifetime of an OAuth state, in seconds (`ttlMs = 10 * 60 * 1000` in the TS).
pub const DEFAULT_STATE_TTL_SECS: i64 = 10 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthIntegrationConnection {
    pub id: String,
    pub provider: OAuthIntegrationProvider,
    pub user_id: String,
    pub external_account_id: String,
    pub external_username: Option<String>,
    pub instance_url: Option<String>,
    /// Set when the provider registered a client for this user.
    pub client_id: Option<String>,
    pub ai_model: Option<String>,
    pub scope: Option<String>,
    pub access_token_expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthIntegrationTokenSet {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<i64>,
    pub scope: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthIntegrationCredential {
    #[serde(flatten)]
    pub connection: OAuthIntegrationConnection,
    pub access_token: String,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthIntegrationStateData {
    pub code_verifier: String,
    pub redirect_to: Option<String>,
    pub instance_url: Option<String>,
}

const COLUMNS: &str = "id, provider, user_id, external_account_id, external_username, instance_url, client_id, ai_model, scope, access_token_ciphertext, access_token_iv, access_token_auth_tag, refresh_token_ciphertext, refresh_token_iv, refresh_token_auth_tag, access_token_expires_at, created_at, updated_at, last_used_at";

struct IntegrationRow {
    connection: OAuthIntegrationConnection,
    access: EncryptedSecret,
    refresh: Option<EncryptedSecret>,
}

fn from_row(r: &Row) -> Result<IntegrationRow> {
    let refresh = EncryptedSecret::opt_from_row(r, 12)?;
    Ok(IntegrationRow {
        connection: OAuthIntegrationConnection {
            id: r.string(0)?,
            provider: r.string(1)?,
            user_id: r.string(2)?,
            external_account_id: r.string(3)?,
            external_username: r.opt_string(4)?,
            instance_url: r.opt_string(5)?,
            client_id: r.opt_string(6)?,
            ai_model: r.opt_string(7)?,
            scope: r.opt_string(8)?,
            access_token_expires_at: r.opt_ts(15)?,
            created_at: r.ts(16)?,
            updated_at: r.ts(17)?,
            last_used_at: r.opt_ts(18)?,
        },
        access: EncryptedSecret::from_row(r, 9)?,
        refresh,
    })
}

/// The access token and, when there is one, the refresh token, encrypted.
fn encrypt_token_set(
    key: &SecretsKey,
    token_set: &OAuthIntegrationTokenSet,
) -> Result<(EncryptedSecret, Option<EncryptedSecret>)> {
    let access = encrypt_secret(key, &token_set.access_token)?;
    let refresh = match token_set.refresh_token.as_deref().filter(|t| !t.is_empty()) {
        Some(token) => Some(encrypt_secret(key, token)?),
        None => None,
    };
    Ok((access, refresh))
}

async fn row_for_user(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
) -> Result<Option<IntegrationRow>> {
    s.db.query_opt(
        &format!("SELECT {COLUMNS} FROM oauth_integration WHERE user_id = ? AND provider = ? LIMIT 1"),
        params![user_id, provider],
        from_row,
    )
    .await
}

pub async fn list_oauth_integrations_for_user(
    s: &SpaceStore,
    user_id: &str,
) -> Result<Vec<OAuthIntegrationConnection>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {COLUMNS} FROM oauth_integration WHERE user_id = ?"),
            params![user_id],
            from_row,
        )
        .await?;
    Ok(rows.into_iter().map(|r| r.connection).collect())
}

pub async fn get_oauth_integration_for_user(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
) -> Result<Option<OAuthIntegrationConnection>> {
    Ok(row_for_user(s, user_id, provider).await?.map(|r| r.connection))
}

pub async fn get_oauth_integration_by_external_account(
    s: &SpaceStore,
    provider: &str,
    external_account_id: &str,
) -> Result<Option<OAuthIntegrationConnection>> {
    let mut rows = s
        .db
        .query_all(
            &format!(
                "SELECT {COLUMNS} FROM oauth_integration WHERE provider = ? AND external_account_id = ?"
            ),
            params![provider, external_account_id],
            from_row,
        )
        .await?;
    // Nothing stops two users linking one external account; picking either would credit the wrong person.
    if rows.len() > 1 {
        return Err(Error::Conflict(format!(
            "{provider} account {external_account_id} is linked to several users"
        )));
    }
    Ok(rows.pop().map(|r| r.connection))
}

/// The decrypted credential; stamps `last_used_at`.
pub async fn get_oauth_integration_credential_for_user(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
) -> Result<Option<OAuthIntegrationCredential>> {
    let key = s.deps().secrets_key()?;
    let Some(row) = row_for_user(s, user_id, provider).await? else {
        return Ok(None);
    };

    let now = s.now_secs();
    s.db.execute(
        "UPDATE oauth_integration SET last_used_at = ? WHERE id = ?",
        params![now, row.connection.id.clone()],
    )
    .await?;

    let access_token = decrypt_secret(key, &row.access)?;
    let refresh_token = match &row.refresh {
        Some(enc) => Some(decrypt_secret(key, enc)?),
        None => None,
    };
    let mut connection = row.connection;
    connection.last_used_at = Some(now);
    Ok(Some(OAuthIntegrationCredential { connection, access_token, refresh_token }))
}

#[allow(clippy::too_many_arguments)]
pub async fn upsert_oauth_integration_for_user(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
    external_account_id: &str,
    external_username: Option<&str>,
    instance_url: Option<&str>,
    client_id: Option<&str>,
    token_set: &OAuthIntegrationTokenSet,
) -> Result<OAuthIntegrationConnection> {
    let key = s.deps().secrets_key()?;
    let existing = row_for_user(s, user_id, provider).await?;

    let now = s.now_secs();
    let (access, refresh) = encrypt_token_set(key, token_set)?;

    let mut connection = OAuthIntegrationConnection {
        id: String::new(),
        provider: provider.to_owned(),
        user_id: user_id.to_owned(),
        external_account_id: external_account_id.to_owned(),
        external_username: external_username.map(str::to_owned),
        instance_url: instance_url.map(str::to_owned),
        client_id: client_id.map(str::to_owned),
        ai_model: None,
        scope: token_set.scope.clone(),
        access_token_expires_at: token_set.expires_at,
        created_at: now,
        updated_at: now,
        last_used_at: None,
    };

    if let Some(existing) = existing {
        // Some providers issue a refresh token only on the first consent (Google
        // is one), so re-connecting must not clear the one already stored.
        let mut sql = String::from(
            "UPDATE oauth_integration SET external_account_id = ?, external_username = ?, instance_url = ?, client_id = ?, scope = ?, access_token_ciphertext = ?, access_token_iv = ?, access_token_auth_tag = ?",
        );
        let mut values = params![
            external_account_id,
            external_username,
            instance_url,
            client_id,
            token_set.scope.clone(),
            access.ciphertext,
            access.iv,
            access.auth_tag
        ];
        if let Some(refresh) = &refresh {
            sql.push_str(", refresh_token_ciphertext = ?, refresh_token_iv = ?, refresh_token_auth_tag = ?");
            values.push(crate::db::IntoValue::into_value(refresh.ciphertext.clone()));
            values.push(crate::db::IntoValue::into_value(refresh.iv.clone()));
            values.push(crate::db::IntoValue::into_value(refresh.auth_tag.clone()));
        }
        sql.push_str(", access_token_expires_at = ?, updated_at = ? WHERE id = ?");
        values.push(crate::db::IntoValue::into_value(token_set.expires_at));
        values.push(crate::db::IntoValue::into_value(now));
        values.push(crate::db::IntoValue::into_value(existing.connection.id.clone()));
        s.db.execute(&sql, values).await?;

        connection.id = existing.connection.id;
        connection.ai_model = existing.connection.ai_model;
        connection.created_at = existing.connection.created_at;
        connection.last_used_at = existing.connection.last_used_at;
        return Ok(connection);
    }

    let id = create_id(IdType::OauthIntegration);
    s.db.execute(
        "INSERT INTO oauth_integration (id, provider, user_id, external_account_id, external_username, instance_url, client_id, ai_model, scope, access_token_ciphertext, access_token_iv, access_token_auth_tag, refresh_token_ciphertext, refresh_token_iv, refresh_token_auth_tag, access_token_expires_at, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        params![
            id.clone(),
            provider,
            user_id,
            external_account_id,
            external_username,
            instance_url,
            client_id,
            token_set.scope.clone(),
            access.ciphertext,
            access.iv,
            access.auth_tag,
            refresh.as_ref().map(|r| r.ciphertext.clone()),
            refresh.as_ref().map(|r| r.iv.clone()),
            refresh.as_ref().map(|r| r.auth_tag.clone()),
            token_set.expires_at,
            now,
            now
        ],
    )
    .await?;

    connection.id = id;
    Ok(connection)
}

pub async fn update_oauth_integration_token_set(
    s: &SpaceStore,
    integration_id: &str,
    token_set: &OAuthIntegrationTokenSet,
) -> Result<()> {
    let key = s.deps().secrets_key()?;
    let (access, refresh) = encrypt_token_set(key, token_set)?;

    s.db.execute(
        "UPDATE oauth_integration SET access_token_ciphertext = ?, access_token_iv = ?, access_token_auth_tag = ?, refresh_token_ciphertext = ?, refresh_token_iv = ?, refresh_token_auth_tag = ?, access_token_expires_at = ?, scope = ?, updated_at = ? WHERE id = ?",
        params![
            access.ciphertext,
            access.iv,
            access.auth_tag,
            refresh.as_ref().map(|r| r.ciphertext.clone()),
            refresh.as_ref().map(|r| r.iv.clone()),
            refresh.as_ref().map(|r| r.auth_tag.clone()),
            token_set.expires_at,
            token_set.scope.clone(),
            s.now_secs(),
            integration_id
        ],
    )
    .await?;
    Ok(())
}

/// Picks the model the user's agent chats run on. One integration provides the
/// agent at a time, so picking a model on one clears it on the others.
pub async fn set_oauth_integration_ai_model(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
    ai_model: Option<&str>,
) -> Result<()> {
    let user_id = user_id.to_owned();
    let provider = provider.to_owned();
    let ai_model: Option<String> = ai_model.map(str::to_owned);
    s.tx(move |tx| async move {
        if ai_model.is_some() {
            tx.db
                .execute(
                    "UPDATE oauth_integration SET ai_model = NULL WHERE user_id = ?",
                    params![user_id.clone()],
                )
                .await?;
        }
        tx.db
            .execute(
                "UPDATE oauth_integration SET ai_model = ? WHERE user_id = ? AND provider = ?",
                params![ai_model, user_id, provider],
            )
            .await?;
        Ok(())
    })
    .await
}

pub async fn delete_oauth_integration_for_user(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
) -> Result<bool> {
    let deleted = s
        .db
        .execute(
            "DELETE FROM oauth_integration WHERE user_id = ? AND provider = ?",
            params![user_id, provider],
        )
        .await?;
    Ok(deleted > 0)
}

#[allow(clippy::too_many_arguments)]
pub async fn create_oauth_integration_state(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
    state: &str,
    code_verifier: &str,
    redirect_to: Option<&str>,
    instance_url: Option<&str>,
    ttl_secs: i64,
) -> Result<()> {
    let now = s.now_secs();
    let expires_at = now + ttl_secs;

    s.db.execute(
        "DELETE FROM oauth_integration_state WHERE user_id = ? AND provider = ?",
        params![user_id, provider],
    )
    .await?;
    s.db.execute("DELETE FROM oauth_integration_state WHERE expires_at < ?", params![now])
        .await?;

    s.db.execute(
        "INSERT INTO oauth_integration_state (id, state, provider, user_id, code_verifier, redirect_to, instance_url, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            create_id(IdType::OauthIntegrationState),
            state,
            provider,
            user_id,
            code_verifier,
            redirect_to,
            instance_url,
            now,
            expires_at
        ],
    )
    .await?;
    Ok(())
}

/// Single-use: the row is deleted whether or not it has expired.
pub async fn consume_oauth_integration_state(
    s: &SpaceStore,
    user_id: &str,
    provider: &str,
    state: &str,
) -> Result<Option<OAuthIntegrationStateData>> {
    let now = s.now_secs();

    let row = s
        .db
        .query_opt(
            "SELECT id, code_verifier, redirect_to, instance_url, expires_at FROM oauth_integration_state WHERE state = ? AND user_id = ? AND provider = ? LIMIT 1",
            params![state, user_id, provider],
            |r| {
                Ok((
                    r.string(0)?,
                    OAuthIntegrationStateData {
                        code_verifier: r.string(1)?,
                        redirect_to: r.opt_string(2)?,
                        instance_url: r.opt_string(3)?,
                    },
                    r.ts(4)?,
                ))
            },
        )
        .await?;
    let Some((id, data, expires_at)) = row else {
        return Ok(None);
    };

    s.db.execute("DELETE FROM oauth_integration_state WHERE id = ?", params![id]).await?;

    if expires_at <= now {
        return Ok(None);
    }
    Ok(Some(data))
}
