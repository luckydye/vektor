//! Secrets encryption: port of `server/src/db/secretsCrypto.ts`.
//!
//! AES-256-GCM with a random 12 byte IV; `ciphertext`, `iv` and `auth_tag` are
//! standard base64 strings, byte compatible with Node's `createCipheriv`.
//!
//! The TS reads its key from the global config. Here the caller resolves the
//! configured string and builds a [`SecretsKey`]:
//! `SECRETS_ENCRYPTION_KEY` via [`SecretsKey::from_config_value`], and when that
//! is unset the `AUTH_SECRET` fallback via [`SecretsKey::from_auth_secret`].

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::wire;
use crate::{Error, Result};

const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;

/// A 32 byte AES key.
#[derive(Clone)]
pub struct SecretsKey([u8; 32]);

impl std::fmt::Debug for SecretsKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretsKey(..)")
    }
}

impl SecretsKey {
    /// From the configured `SECRETS_ENCRYPTION_KEY`: trimmed, then read as base64
    /// if that yields exactly 32 bytes, else as UTF-8 if that does.
    pub fn from_config_value(configured: &str) -> Result<Self> {
        let configured = configured.trim();
        if configured.is_empty() {
            return Err(Error::invalid(
                "AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured",
            ));
        }

        if let Some(bytes) = wire::decode_base64(configured).filter(|bytes| bytes.len() == 32) {
            return Self::from_slice(&bytes);
        }
        if configured.as_bytes().len() == 32 {
            return Self::from_slice(configured.as_bytes());
        }
        Err(Error::invalid(
            "VEKTOR_SECRETS_ENCRYPTION_KEY must decode to exactly 32 bytes",
        ))
    }

    /// The fallback used when no dedicated key is configured: SHA-256 of `AUTH_SECRET` (trimmed).
    pub fn from_auth_secret(auth_secret: &str) -> Result<Self> {
        let auth_secret = auth_secret.trim();
        if auth_secret.is_empty() {
            return Err(Error::invalid(
                "AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured",
            ));
        }
        let digest = Sha256::digest(auth_secret.as_bytes());
        Self::from_slice(digest.as_slice())
    }

    fn from_slice(bytes: &[u8]) -> Result<Self> {
        let array: [u8; 32] = bytes
            .try_into()
            .map_err(|_| Error::invalid("secrets key must be 32 bytes"))?;
        Ok(Self(array))
    }
}

/// The three columns an encrypted value is stored as (`ciphertext`, `iv`, `auth_tag`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedSecret {
    pub ciphertext: String,
    pub iv: String,
    pub auth_tag: String,
}

impl EncryptedSecret {
    /// The three columns starting at `first`: ciphertext, iv, auth tag.
    pub fn from_row(r: &crate::db::Row, first: usize) -> Result<Self> {
        Ok(Self { ciphertext: r.string(first)?, iv: r.string(first + 1)?, auth_tag: r.string(first + 2)? })
    }

    /// [`EncryptedSecret::from_row`] for nullable columns: `None` unless all three are set.
    pub fn opt_from_row(r: &crate::db::Row, first: usize) -> Result<Option<Self>> {
        let part = |i: usize| -> Result<Option<String>> {
            Ok(r.opt_string(first + i)?.filter(|v| !v.is_empty()))
        };
        Ok(match (part(0)?, part(1)?, part(2)?) {
            (Some(ciphertext), Some(iv), Some(auth_tag)) => Some(Self { ciphertext, iv, auth_tag }),
            _ => None,
        })
    }
}

pub fn encrypt_secret(key: &SecretsKey, plaintext: &str) -> Result<EncryptedSecret> {
    let mut iv = [0u8; IV_LEN];
    rand::rngs::OsRng.fill_bytes(&mut iv);

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key.0));
    let mut sealed = cipher
        .encrypt(Nonce::from_slice(&iv), Payload { msg: plaintext.as_bytes(), aad: &[] })
        .map_err(|_| Error::other("secret encryption failed"))?;

    // aes-gcm appends the tag to the ciphertext; Node keeps them apart.
    let tag = sealed.split_off(sealed.len() - TAG_LEN);
    Ok(EncryptedSecret {
        ciphertext: STANDARD.encode(&sealed),
        iv: STANDARD.encode(iv),
        auth_tag: STANDARD.encode(&tag),
    })
}

pub fn decrypt_secret(key: &SecretsKey, enc: &EncryptedSecret) -> Result<String> {
    let decode = |field: &str, text: &str| {
        wire::decode_base64(text).ok_or_else(|| Error::invalid(format!("secret {field} is not base64")))
    };
    let iv = decode("iv", &enc.iv)?;
    if iv.len() != IV_LEN {
        return Err(Error::invalid("secret iv must be 12 bytes"));
    }
    let tag = decode("auth tag", &enc.auth_tag)?;
    if tag.len() != TAG_LEN {
        return Err(Error::invalid("secret auth tag must be 16 bytes"));
    }
    let mut sealed = decode("ciphertext", &enc.ciphertext)?;
    sealed.extend_from_slice(&tag);

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key.0));
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), Payload { msg: &sealed, aad: &[] })
        .map_err(|_| Error::invalid("secret could not be decrypted"))?;
    // Node's `toString("utf8")` replaces invalid sequences.
    Ok(String::from_utf8_lossy(&plain).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let key = SecretsKey::from_auth_secret("hunter2").unwrap();
        let enc = encrypt_secret(&key, "hello \u{1F600}").unwrap();
        assert_eq!(decrypt_secret(&key, &enc).unwrap(), "hello \u{1F600}");
        let other = SecretsKey::from_auth_secret("other").unwrap();
        assert!(decrypt_secret(&other, &enc).is_err());
    }

    #[test]
    fn key_forms() {
        let utf8 = "0123456789abcdef0123456789abcdef";
        assert!(SecretsKey::from_config_value(utf8).is_ok());
        let b64 = STANDARD.encode([7u8; 32]);
        assert_eq!(SecretsKey::from_config_value(&b64).unwrap().0, [7u8; 32]);
        assert!(SecretsKey::from_config_value("short").is_err());
        assert!(SecretsKey::from_config_value("  ").is_err());
    }
}
