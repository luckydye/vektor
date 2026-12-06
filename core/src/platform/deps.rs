//! What a platform's spaces need from the consumer besides their data: bound
//! once when the platform opens, so operations take only data.
//!
//! ```ignore
//! let deps = SpaceDeps::from_config(&config)?.with_embedder(Arc::new(MyEmbedder));
//! let platform = Platform::open(deps, config).await?;
//! ```

use std::sync::Arc;

use serde_json::Value;

use crate::jobs::run_store::RunStoreConfig;
use crate::platform::config::Config;
use crate::search::embedding::Embedder;
use crate::secrets::SecretsKey;
use crate::{Error, Result};

/// Reads an extension package's manifest: bytes in, manifest JSON (or the
/// error to show) out.
pub type ManifestExtractor = Arc<dyn Fn(&[u8]) -> std::result::Result<Value, String> + Send + Sync>;

/// The consumer's services, shared by every space of a platform.
#[derive(Clone)]
pub struct SpaceDeps {
    /// Encrypts space secrets, runner tokens, OAuth tokens and run resume
    /// state. `None` makes exactly those operations fail.
    pub secrets_key: Option<SecretsKey>,
    /// The embedding runtime. Without one, or when it fails, search ranks by
    /// keywords and documents are not embedded.
    pub embedder: Option<Arc<dyn Embedder>>,
    /// How workflow run logs are flushed and kept.
    pub run_logs: RunStoreConfig,
    /// Reads extension manifests.
    pub manifests: ManifestExtractor,
}

impl Default for SpaceDeps {
    /// No secrets key, no embedder, no manifest reader.
    fn default() -> Self {
        Self {
            secrets_key: None,
            embedder: None,
            run_logs: RunStoreConfig::default(),
            manifests: Arc::new(|_| Err("No manifest extractor is configured".to_owned())),
        }
    }
}

impl SpaceDeps {
    /// The defaults, with the secrets key the config names. A configured key
    /// that does not parse is an error; no key at all is `None`.
    pub fn from_config(config: &Config) -> Result<Self> {
        let configured = [&config.secrets_encryption_key, &config.auth_secret]
            .iter()
            .any(|value| value.as_deref().is_some_and(|v| !v.trim().is_empty()));
        let secrets_key = if configured { Some(config.secrets_key()?) } else { None };
        Ok(Self { secrets_key, ..Self::default() })
    }

    pub fn with_embedder(mut self, embedder: Arc<dyn Embedder>) -> Self {
        self.embedder = Some(embedder);
        self
    }

    pub fn with_manifests(mut self, manifests: ManifestExtractor) -> Self {
        self.manifests = manifests;
        self
    }

    /// The secrets key, or an error saying none is configured.
    pub fn secrets_key(&self) -> Result<&SecretsKey> {
        self.secrets_key
            .as_ref()
            .ok_or_else(|| Error::other("AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured"))
    }
}
