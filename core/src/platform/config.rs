//! What the data layer needs from the server configuration.
//!
//! No global singleton: construct a [`Config`] (usually [`Config::from_env`]) and
//! pass `&Config` / `Arc<Config>`. Env var names are the TS server's (`VEKTOR_*`)
//! so both can run from one environment.

use std::path::{Component, Path, PathBuf};

use crate::secrets::SecretsKey;
use crate::{Error, Result};

/// S3-compatible object storage settings (`VEKTOR_S3_*`).
#[derive(Debug, Clone, Default)]
pub struct S3Config {
    pub bucket: String,
    pub endpoint: Option<String>,
    pub region: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub session_token: Option<String>,
    /// `bucket.host` addressing; path-style when false.
    pub virtual_hosted_style: bool,
    /// Prefixed before every key, for a bucket shared with something else.
    pub prefix: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Config {
    /// `VEKTOR_DATA_DIR`; `./data` when unset or blank.
    pub data_dir: Option<String>,
    /// `VEKTOR_IN_MEMORY_DB=1`: every database lives in memory (dev and test only).
    pub in_memory_db: bool,
    /// `VEKTOR_S3_BUCKET` and friends; `None` stores uploads under `<data>/uploads`.
    pub s3: Option<S3Config>,
    /// `VEKTOR_MAX_OPEN_SPACE_DBS`, raw; see [`Config::max_open_file_space_dbs`].
    pub max_open_space_dbs: Option<String>,
    /// `VEKTOR_JOB_CACHE_MAX_BYTES`, raw.
    pub job_cache_max_bytes: Option<String>,
    /// `VEKTOR_SECRETS_ENCRYPTION_KEY`.
    pub secrets_encryption_key: Option<String>,
    /// `AUTH_SECRET`-equivalent (`VEKTOR_AUTH_SECRET`), the secrets key fallback.
    pub auth_secret: Option<String>,
}

pub const DEFAULT_MAX_OPEN_FILE_SPACE_DBS: usize = 128;
pub const DEFAULT_JOB_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn trimmed(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

impl Config {
    /// Read the `VEKTOR_*` environment.
    pub fn from_env() -> Self {
        let s3 = env("VEKTOR_S3_BUCKET")
            .map(|b| b.trim().to_owned())
            .filter(|b| !b.is_empty())
            .map(|bucket| {
                let opt = |name: &str| {
                    env(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
                };
                let style = env("VEKTOR_S3_VIRTUAL_HOSTED_STYLE").unwrap_or_default();
                S3Config {
                    bucket,
                    endpoint: opt("VEKTOR_S3_ENDPOINT"),
                    region: opt("VEKTOR_S3_REGION"),
                    access_key_id: opt("VEKTOR_S3_ACCESS_KEY_ID"),
                    secret_access_key: opt("VEKTOR_S3_SECRET_ACCESS_KEY"),
                    session_token: opt("VEKTOR_S3_SESSION_TOKEN"),
                    virtual_hosted_style: style == "1" || style == "true",
                    prefix: opt("VEKTOR_S3_PREFIX"),
                }
            });
        Self {
            data_dir: env("VEKTOR_DATA_DIR"),
            in_memory_db: env("VEKTOR_IN_MEMORY_DB").as_deref() == Some("1"),
            s3,
            max_open_space_dbs: env("VEKTOR_MAX_OPEN_SPACE_DBS"),
            job_cache_max_bytes: env("VEKTOR_JOB_CACHE_MAX_BYTES"),
            secrets_encryption_key: env("VEKTOR_SECRETS_ENCRYPTION_KEY"),
            auth_secret: env("VEKTOR_AUTH_SECRET").or_else(|| env("AUTH_SECRET")),
        }
    }

    /// A configuration for tests: everything in memory.
    pub fn in_memory() -> Self {
        Self { in_memory_db: true, ..Self::default() }
    }

    /// `dataDirectory()`: absolute, `./data` by default.
    pub fn data_directory(&self) -> PathBuf {
        resolve_path(trimmed(&self.data_dir).unwrap_or("data"))
    }

    /// Local space databases: `<data>/spaces`.
    pub fn local_spaces_directory(&self) -> PathBuf {
        self.data_directory().join("spaces")
    }

    /// Local uploads: `<data>/uploads`.
    pub fn uploads_directory(&self) -> PathBuf {
        self.data_directory().join("uploads")
    }

    /// Image transform cache; under the working directory, not `DATA_DIR`, as in TS.
    pub fn transform_cache_directory(&self) -> PathBuf {
        resolve_path("data").join("transforms")
    }

    /// Where the S3 adapter stages bytes: `<data>/s3-staging`.
    pub fn s3_staging_directory(&self) -> PathBuf {
        self.data_directory().join("s3-staging")
    }

    /// `<data>/job-cache`.
    pub fn job_cache_directory(&self) -> PathBuf {
        self.data_directory().join("job-cache")
    }

    /// The job cache disk budget in bytes.
    pub fn job_cache_budget(&self) -> u64 {
        trimmed(&self.job_cache_max_bytes)
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v as u64)
            .unwrap_or(DEFAULT_JOB_CACHE_MAX_BYTES)
    }

    /// Ceiling of open local-file space connections; 0 lifts it.
    pub fn max_open_file_space_dbs(&self) -> usize {
        match trimmed(&self.max_open_space_dbs) {
            Some(v) if v.bytes().all(|b| b.is_ascii_digit()) => {
                v.parse::<usize>().unwrap_or(DEFAULT_MAX_OPEN_FILE_SPACE_DBS)
            }
            _ => DEFAULT_MAX_OPEN_FILE_SPACE_DBS,
        }
    }

    /// The secrets key, mirroring `getEncryptionKey` in `secretsCrypto.ts`: the
    /// configured key, else the one derived from the auth secret.
    pub fn secrets_key(&self) -> Result<SecretsKey> {
        if let Some(key) = trimmed(&self.secrets_encryption_key) {
            return SecretsKey::from_config_value(key);
        }
        match trimmed(&self.auth_secret) {
            Some(secret) => SecretsKey::from_auth_secret(secret),
            None => Err(Error::other(
                "AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured",
            )),
        }
    }
}

/// `path.resolve`: absolute against the working directory, `.`/`..` folded lexically.
pub fn resolve_path(path: &str) -> PathBuf {
    let p = Path::new(path);
    let base = if p.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_default()
    };
    normalize(&base.join(p))
}

/// Fold `.` and `..` components without touching the filesystem.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_open_parses_digits_only() {
        let mut c = Config::default();
        assert_eq!(c.max_open_file_space_dbs(), 128);
        c.max_open_space_dbs = Some(" 5 ".into());
        assert_eq!(c.max_open_file_space_dbs(), 5);
        c.max_open_space_dbs = Some("x".into());
        assert_eq!(c.max_open_file_space_dbs(), 128);
    }
}
