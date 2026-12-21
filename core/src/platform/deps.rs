use std::io::{Cursor, Read};
use std::sync::Arc;

use serde_json::Value;

use crate::ai::config::max_weekly_ai_tokens_from;
use crate::blob::BlobStore;
use crate::files::ingest::PdfText;
use crate::files::transforms::ImageTransformer;
use crate::files::uploads::UploadUrls;
use crate::git::GitRepos;
use crate::platform::config::Config;
use crate::search::embedding::Embedder;
use crate::secrets::SecretsKey;
use crate::series::limits::SeriesLimits;
use crate::{Error, Result};

pub type ManifestExtractor = Arc<dyn Fn(&[u8]) -> std::result::Result<Value, String> + Send + Sync>;

const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

/// Read `manifest.json` from an extension package. The apply/consumer still
/// normalises icons and integration details; this is the common floor the core
/// needs to store and validate a package.
pub fn extract_manifest(package: &[u8]) -> std::result::Result<Value, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(package))
        .map_err(|error| format!("Invalid extension package: {error}"))?;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Invalid extension package: {error}"))?;
        let name = entry.name().trim_start_matches("./").trim();
        if name != "manifest.json" {
            continue;
        }
        if entry.size() > MAX_MANIFEST_BYTES {
            return Err("Extension manifest is too large".to_owned());
        }
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|error| format!("Invalid extension manifest: {error}"))?;
        let manifest: Value = serde_json::from_str(&text)
            .map_err(|error| format!("Invalid extension manifest: {error}"))?;
        let Some(manifest) = manifest.as_object() else {
            return Err("Extension manifest must be a JSON object".to_owned());
        };
        let id = manifest.get("id").and_then(Value::as_str).unwrap_or("");
        if !(1..=64).contains(&id.len())
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            return Err("Extension manifest 'id' must be lowercase alphanumeric with hyphens (max 64 characters)".to_owned());
        }
        if manifest.get("name").and_then(Value::as_str).unwrap_or("").is_empty() {
            return Err("Extension manifest missing required 'name' field".to_owned());
        }
        if manifest.get("version").and_then(Value::as_str).unwrap_or("").is_empty() {
            return Err("Extension manifest missing required 'version' field".to_owned());
        }
        if !manifest.get("entries").is_some_and(Value::is_object) {
            return Err("Extension manifest missing required 'entries' field".to_owned());
        }
        return Ok(Value::Object(manifest.clone()));
    }
    Err("Extension package missing manifest.json".to_owned())
}

#[derive(Debug, Clone, Copy)]
pub struct RunStoreConfig {
    pub log_flush_lines: usize,
    pub log_retention_days: i64,
}

impl Default for RunStoreConfig {
    fn default() -> Self {
        Self { log_flush_lines: 500, log_retention_days: 30 }
    }
}

#[derive(Clone)]
pub struct SpaceDeps {
    pub secrets_key: Option<SecretsKey>,
    pub embedder: Option<Arc<dyn Embedder>>,
    pub run_logs: RunStoreConfig,
    pub manifests: ManifestExtractor,
    pub pdf: Option<Arc<dyn PdfText>>,
    pub images: Option<Arc<dyn ImageTransformer>>,
    pub transform_cache: Option<Arc<dyn BlobStore>>,
    pub git: Option<Arc<GitRepos>>,
    pub upload_urls: UploadUrls,
    pub series: SeriesLimits,
    pub max_weekly_ai_tokens: Option<i64>,
    /// Document types whose content is stored as is; every other type holds HTML and is sanitized.
    pub raw_content_types: Vec<String>,
}

impl Default for SpaceDeps {
    fn default() -> Self {
        Self {
            secrets_key: None,
            embedder: None,
            run_logs: RunStoreConfig::default(),
            manifests: Arc::new(extract_manifest),
            pdf: None,
            images: None,
            transform_cache: None,
            git: None,
            upload_urls: UploadUrls::default(),
            series: SeriesLimits::default(),
            max_weekly_ai_tokens: None,
            raw_content_types: ["canvas", "workflow", "app"].map(str::to_owned).to_vec(),
        }
    }
}

impl SpaceDeps {
    pub fn from_config(config: &Config) -> Result<Self> {
        let configured = [&config.secrets_encryption_key, &config.auth_secret]
            .iter()
            .any(|value| value.as_deref().is_some_and(|v| !v.trim().is_empty()));
        let secrets_key = if configured { Some(config.secrets_key()?) } else { None };
        Ok(Self {
            secrets_key,
            series: SeriesLimits::from_settings(
                config.series.iter().map(|(name, value)| (*name, value.as_str())),
            )?,
            max_weekly_ai_tokens: max_weekly_ai_tokens_from(config.ai_weekly_max_tokens.as_deref())?,
            ..Self::default()
        })
    }

    pub fn with_embedder(mut self, embedder: Arc<dyn Embedder>) -> Self {
        self.embedder = Some(embedder);
        self
    }

    pub fn with_pdf(mut self, pdf: Arc<dyn PdfText>) -> Self {
        self.pdf = Some(pdf);
        self
    }

    pub fn with_images(mut self, images: Arc<dyn ImageTransformer>) -> Self {
        self.images = Some(images);
        self
    }

    pub fn with_manifests(mut self, manifests: ManifestExtractor) -> Self {
        self.manifests = manifests;
        self
    }

    pub fn holds_html(&self, document_type: Option<&str>) -> bool {
        !document_type.is_some_and(|t| self.raw_content_types.iter().any(|raw| raw == t))
    }

    pub fn secrets_key(&self) -> Result<&SecretsKey> {
        self.secrets_key
            .as_ref()
            .ok_or_else(|| Error::other("AUTH_SECRET (or VEKTOR_SECRETS_ENCRYPTION_KEY) must be configured"))
    }
}
