use std::sync::Arc;

use serde_json::Value;

use crate::jobs::run_store::RunStoreConfig;
use crate::platform::config::Config;
use crate::search::embedding::Embedder;
use crate::secrets::SecretsKey;
use crate::{Error, Result};

pub type ManifestExtractor = Arc<dyn Fn(&[u8]) -> std::result::Result<Value, String> + Send + Sync>;

#[derive(Clone)]
pub struct SpaceDeps {
    pub secrets_key: Option<SecretsKey>,
    pub embedder: Option<Arc<dyn Embedder>>,
    pub run_logs: RunStoreConfig,
    pub manifests: ManifestExtractor,
}

impl Default for SpaceDeps {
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

    pub fn secrets_key(&self) -> Result<&SecretsKey> {
        self.secrets_key
            .as_ref()
            .ok_or_else(|| Error::other("AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured"))
    }
}
