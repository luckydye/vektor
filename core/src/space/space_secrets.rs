//! Space secrets: port of `server/src/db/space/spaceSecrets.ts`.
//!
//! Encryption uses the platform's key (`SpaceDeps::secrets_key`; the TS reads
//! a global config). Authorization is not ported: the TS `userCanReadSpaceSecret`
//! / `getSpaceSecretValueForUser` decide with an owner check; here the decision
//! is the caller's. Use [`is_user_managed_secret_name`] for the name rule they
//! apply and [`get_space_secret_value`] to read.

use crate::wire::locale_compare;

use serde::Serialize;

use crate::db::{create_id, IdType, SpaceStore};
use crate::secrets::{decrypt_secret, encrypt_secret, EncryptedSecret};
use crate::{params, Error, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSecretMetadata {
    pub name: String,
    pub description: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

const SPACE_SECRET_NAMESPACE_SEPARATOR: &str = ":";

/// `spaceSecretNamespaces.secrets`.
pub const SPACE_SECRET_NAMESPACE_SECRETS: &str = "secrets";

const METADATA_COLUMNS: &str = "name, description, created_by, created_at, updated_at, last_used_at";

fn metadata_from_row(r: &crate::db::Row) -> Result<SpaceSecretMetadata> {
    Ok(SpaceSecretMetadata {
        name: r.string(0)?,
        description: r.opt_string(1)?,
        created_by: r.string(2)?,
        created_at: r.ts(3)?,
        updated_at: r.ts(4)?,
        last_used_at: r.opt_ts(5)?,
    })
}

/// A key owned by application code rather than the user-facing secret store.
pub fn space_secret_key(namespace: &str, name: &str) -> String {
    format!("{namespace}{SPACE_SECRET_NAMESPACE_SEPARATOR}{name}")
}

/// Namespaced secrets are application-owned and must never be addressable through
/// the generic secrets API. Double-underscore names were the old internal-secret
/// convention and remain reserved.
pub fn is_user_managed_secret_name(name: &str) -> bool {
    !name.contains(SPACE_SECRET_NAMESPACE_SEPARATOR) && !name.starts_with("__")
}

pub fn sanitize_secret_name(value: &str) -> Result<String> {
    let name = value.trim();
    if name.is_empty() {
        return Err(Error::invalid("Secret name is required"));
    }
    if name.encode_utf16().count() > 128 {
        return Err(Error::invalid("Secret name must be <= 128 characters"));
    }
    if !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')) {
        return Err(Error::invalid(
            "Secret name may only contain letters, numbers, '.', '_' and '-'",
        ));
    }
    if !is_user_managed_secret_name(name) {
        return Err(Error::invalid("Secret name is reserved for internal use"));
    }
    Ok(name.to_owned())
}


/// User-managed secrets, sorted by name.
pub(crate) async fn list_space_secrets(s: &SpaceStore) -> Result<Vec<SpaceSecretMetadata>> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {METADATA_COLUMNS} FROM space_secret"),
            params![],
            metadata_from_row,
        )
        .await?;
    let mut rows: Vec<SpaceSecretMetadata> =
        rows.into_iter().filter(|row| is_user_managed_secret_name(&row.name)).collect();
    rows.sort_by(|a, b| locale_compare(&a.name, &b.name));
    Ok(rows)
}

pub(crate) async fn upsert_space_secret(
    s: &SpaceStore,
    name: &str,
    value: &str,
    created_by: &str,
    description: Option<&str>,
) -> Result<SpaceSecretMetadata> {
    let key = s.deps().secrets_key()?;
    if !is_user_managed_secret_name(name) {
        return Err(Error::invalid("Secret name is reserved for internal use"));
    }

    let existing = s
        .db
        .query_opt(
            "SELECT id, created_by, created_at, last_used_at FROM space_secret WHERE name = ? LIMIT 1",
            params![name],
            |r| Ok((r.string(0)?, r.string(1)?, r.ts(2)?, r.opt_ts(3)?)),
        )
        .await?;

    let now = s.now_secs();
    let EncryptedSecret { ciphertext, iv, auth_tag } = encrypt_secret(key, value)?;

    if let Some((id, existing_created_by, created_at, last_used_at)) = existing {
        s.db.execute(
            "UPDATE space_secret SET description = ?, ciphertext = ?, iv = ?, auth_tag = ?, updated_at = ? WHERE id = ?",
            params![description, ciphertext, iv, auth_tag, now, id],
        )
        .await?;
        return Ok(SpaceSecretMetadata {
            name: name.to_owned(),
            description: description.map(str::to_owned),
            created_by: existing_created_by,
            created_at,
            updated_at: now,
            last_used_at,
        });
    }

    s.db.execute(
        "INSERT INTO space_secret (id, name, description, ciphertext, iv, auth_tag, created_by, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        params![
            create_id(IdType::Secret),
            name,
            description,
            ciphertext,
            iv,
            auth_tag,
            created_by,
            now,
            now
        ],
    )
    .await?;

    Ok(SpaceSecretMetadata {
        name: name.to_owned(),
        description: description.map(str::to_owned),
        created_by: created_by.to_owned(),
        created_at: now,
        updated_at: now,
        last_used_at: None,
    })
}

/// Decrypt a secret by exact name (internal names included) and stamp `last_used_at`.
pub(crate) async fn get_space_secret_value(
    s: &SpaceStore,
    name: &str,
) -> Result<Option<String>> {
    let key = s.deps().secrets_key()?;
    let row = s
        .db
        .query_opt(
            "SELECT id, ciphertext, iv, auth_tag FROM space_secret WHERE name = ? LIMIT 1",
            params![name],
            |r| Ok((r.string(0)?, EncryptedSecret::from_row(r, 1)?)),
        )
        .await?;
    let Some((id, encrypted)) = row else {
        return Ok(None);
    };

    s.db.execute("UPDATE space_secret SET last_used_at = ? WHERE id = ?", params![s.now_secs(), id])
        .await?;

    Ok(Some(decrypt_secret(key, &encrypted)?))
}

pub(crate) async fn delete_space_secret(s: &SpaceStore, name: &str) -> Result<bool> {
    if !is_user_managed_secret_name(name) {
        return Ok(false);
    }
    let deleted = s.db.execute("DELETE FROM space_secret WHERE name = ?", params![name]).await?;
    Ok(deleted > 0)
}

pub async fn has_space_secret(s: &SpaceStore, name: &str) -> Result<bool> {
    if !is_user_managed_secret_name(name) {
        return Ok(false);
    }
    let row = s
        .db
        .query_opt(
            "SELECT name FROM space_secret WHERE name = ? LIMIT 1",
            params![name],
            |r| r.string(0),
        )
        .await?;
    Ok(row.is_some())
}

pub(crate) async fn get_space_secret_metadata(
    s: &SpaceStore,
    name: &str,
) -> Result<Option<SpaceSecretMetadata>> {
    if !is_user_managed_secret_name(name) {
        return Ok(None);
    }
    s.db.query_opt(
        &format!("SELECT {METADATA_COLUMNS} FROM space_secret WHERE name = ? LIMIT 1"),
        params![name],
        metadata_from_row,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(sanitize_secret_name("  API_KEY ").unwrap(), "API_KEY");
        assert!(sanitize_secret_name("").is_err());
        assert!(sanitize_secret_name("a b").is_err());
        assert!(sanitize_secret_name("__x").is_err());
        assert!(sanitize_secret_name("ns:x").is_err());
        assert!(sanitize_secret_name(&"a".repeat(129)).is_err());
        assert_eq!(space_secret_key("secrets", "k"), "secrets:k");
    }

    #[test]
    fn ordering() {
        let mut names = vec!["b", "B", "a1", "A", "a_"];
        names.sort_by(|x, y| locale_compare(x, y));
        assert_eq!(names, vec!["A", "a_", "a1", "b", "B"]);
    }
}
