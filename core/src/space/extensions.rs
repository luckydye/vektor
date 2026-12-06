//! Installed extensions: port of `server/src/db/space/extensions.ts`.
//!
//! Extension packages are zip blobs in the `extension.snapshot` column. Reading
//! a manifest out of the zip (`extractManifest` in `extensions/manifest.ts`) is
//! not part of this crate's data layer yet, so every function that needs a
//! manifest takes a [`ManifestExtractor`]: bytes in, manifest JSON (or the error
//! message) out. The manifest stays a `serde_json::Value` shaped like the TS
//! `ExtensionManifest` (`id`, `jobs[].id`, `routes[].path/placements`, ...).
//!
//! Not ported:
//! * the built-in local extension (`getLocalExtension`): TODO(cross), the
//!   platform layer appends it to listings and answers for its id.
//! * the per-process manifest and package caches (a pure optimisation keyed on
//!   `updated_at`; there is nothing to invalidate without them).
//!
//! Timestamps are Unix seconds.

use serde::Serialize;
use serde_json::Value;

use crate::db::{SpaceChange, SpaceStore};
use crate::{params, Error, Result};

/// Reads the manifest out of an extension package, or says why it cannot.
pub type ManifestExtractor<'a> = &'a dyn Fn(&[u8]) -> std::result::Result<Value, String>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtensionSource {
    Upload,
    Marketplace,
    System,
}

impl ExtensionSource {
    pub fn as_str(self) -> &'static str {
        match self {
            ExtensionSource::Upload => "upload",
            ExtensionSource::Marketplace => "marketplace",
            ExtensionSource::System => "system",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "upload" => Some(ExtensionSource::Upload),
            "marketplace" => Some(ExtensionSource::Marketplace),
            "system" => Some(ExtensionSource::System),
            _ => None,
        }
    }
}

pub const ALL_EXTENSION_SOURCES: [ExtensionSource; 3] =
    [ExtensionSource::Upload, ExtensionSource::Marketplace, ExtensionSource::System];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extension {
    pub id: String,
    pub manifest: Value,
    pub enabled: bool,
    /// As stored (`upload`, `marketplace` or `system`; the TS casts without checking).
    pub source: String,
    pub source_ref: Option<String>,
    pub source_publisher: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtensionManifestLoadError {
    pub id: String,
    pub error: String,
}

/// `safeExtractManifest`'s result: a manifest, or the reason there is none.
#[derive(Debug, Clone, PartialEq)]
pub struct LoadedManifest {
    pub manifest: Option<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CreateExtensionOptions {
    pub source: Option<ExtensionSource>,
    pub source_ref: Option<String>,
    pub source_publisher: Option<String>,
}

struct RowMeta {
    id: String,
    enabled: bool,
    source: String,
    source_ref: Option<String>,
    source_publisher: Option<String>,
    created_at: i64,
    updated_at: i64,
    created_by: String,
}

/// Everything a listing needs from a row; the package blob is read separately.
const META_COLUMNS: &str =
    "id, enabled, source, source_ref, source_publisher, created_at, updated_at, created_by";

fn meta_from_row(r: &crate::db::Row) -> Result<RowMeta> {
    Ok(RowMeta {
        id: r.string(0)?,
        enabled: r.bool(1)?,
        source: r.opt_string(2)?.unwrap_or_else(|| "upload".to_owned()),
        source_ref: r.opt_string(3)?,
        source_publisher: r.opt_string(4)?,
        created_at: r.ts(5)?,
        updated_at: r.ts(6)?,
        created_by: r.string(7)?,
    })
}

fn to_extension(row: RowMeta, manifest: Value) -> Extension {
    Extension {
        id: row.id,
        manifest,
        enabled: row.enabled,
        source: row.source,
        source_ref: row.source_ref,
        source_publisher: row.source_publisher,
        created_at: row.created_at,
        updated_at: row.updated_at,
        created_by: row.created_by,
    }
}

async fn read_package(s: &SpaceStore, id: &str) -> Result<Option<Vec<u8>>> {
    s.db.query_opt(
        "SELECT snapshot FROM extension WHERE id = ?",
        params![id],
        |r| r.opt_blob(0),
    )
    .await
    .map(Option::flatten)
}

async fn load_manifest(
    s: &SpaceStore,
    row: &RowMeta,
    extract: ManifestExtractor<'_>,
) -> Result<LoadedManifest> {
    Ok(match read_package(s, &row.id).await? {
        Some(package) => safe_extract_manifest(&package, extract),
        None => LoadedManifest {
            manifest: None,
            error: Some("Extension package is missing".to_owned()),
        },
    })
}

pub fn safe_extract_manifest(package: &[u8], extract: ManifestExtractor<'_>) -> LoadedManifest {
    match extract(package) {
        Ok(manifest) => LoadedManifest { manifest: Some(manifest), error: None },
        Err(message) => LoadedManifest { manifest: None, error: Some(message) },
    }
}

pub(crate) async fn list_extensions(
    s: &SpaceStore,
    include_disabled: bool,
    extract: ManifestExtractor<'_>,
) -> Result<Vec<Extension>> {
    Ok(list_extensions_with_errors(s, include_disabled, extract).await?.0)
}

/// Installed extensions plus the ones whose package could not be read.
/// TODO(cross): the TS appends the built-in local extension here.
pub async fn list_extensions_with_errors(
    s: &SpaceStore,
    include_disabled: bool,
    extract: ManifestExtractor<'_>,
) -> Result<(Vec<Extension>, Vec<ExtensionManifestLoadError>)> {
    let rows = s
        .db
        .query_all(&format!("SELECT {META_COLUMNS} FROM extension"), params![], meta_from_row)
        .await?;

    let mut extensions = Vec::new();
    let mut errors = Vec::new();
    for row in rows {
        if !include_disabled && !row.enabled {
            continue;
        }
        let loaded = load_manifest(s, &row, extract).await?;
        match loaded.manifest {
            Some(manifest) => extensions.push(to_extension(row, manifest)),
            None => errors.push(ExtensionManifestLoadError {
                id: row.id,
                error: loaded.error.unwrap_or_else(|| "Invalid extension package".to_owned()),
            }),
        }
    }
    Ok((extensions, errors))
}

pub(crate) async fn get_extension(
    s: &SpaceStore,
    extension_id: &str,
    include_disabled: bool,
    extract: ManifestExtractor<'_>,
) -> Result<Option<Extension>> {
    let mut sql = format!("SELECT {META_COLUMNS} FROM extension WHERE id = ?");
    if !include_disabled {
        sql.push_str(" AND enabled = 1");
    }
    let Some(row) = s.db.query_opt(&sql, params![extension_id], meta_from_row).await? else {
        return Ok(None);
    };
    let loaded = load_manifest(s, &row, extract).await?;
    Ok(loaded.manifest.map(|manifest| to_extension(row, manifest)))
}

/// The package zip bytes. TODO(cross): the local extension's package is the platform's.
pub async fn get_extension_package(s: &SpaceStore, extension_id: &str) -> Result<Option<Vec<u8>>> {
    read_package(s, extension_id).await
}

/// Everything that must hold before a package is written: the manifest is valid,
/// names the extension it is stored under, and none of its job ids belongs to
/// another installed extension (jobs are resolved by id alone, so a duplicate
/// would hijack the other's job).
/// TODO(cross): the TS also refuses the built-in local extension's reserved id.
async fn validate_for_install(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
    extract: ManifestExtractor<'_>,
) -> Result<Value> {
    let manifest = extract(package).map_err(Error::Invalid)?;
    let manifest_id = manifest.get("id").and_then(Value::as_str).unwrap_or("");
    if manifest_id != extension_id {
        return Err(Error::invalid(format!(
            "Extension manifest id '{manifest_id}' does not match '{extension_id}'"
        )));
    }

    let (extensions, _) = list_extensions_with_errors(s, true, extract).await?;
    for job in manifest_array(&manifest, "jobs") {
        let Some(job_id) = job.get("id").and_then(Value::as_str) else { continue };
        let owner = extensions.iter().find(|other| {
            other.id != extension_id
                && manifest_array(&other.manifest, "jobs")
                    .iter()
                    .any(|j| j.get("id").and_then(Value::as_str) == Some(job_id))
        });
        if let Some(owner) = owner {
            return Err(Error::invalid(format!(
                "Job id '{job_id}' is already provided by extension '{}'",
                owner.id
            )));
        }
    }
    Ok(manifest)
}

fn manifest_array<'a>(manifest: &'a Value, key: &str) -> Vec<&'a Value> {
    manifest.get(key).and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default()
}

pub(crate) async fn create_extension(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
    user_id: &str,
    options: &CreateExtensionOptions,
    extract: ManifestExtractor<'_>,
) -> Result<Extension> {
    let now = s.now_secs();
    let manifest = validate_for_install(s, extension_id, package, extract).await?;
    let source = options.source.unwrap_or(ExtensionSource::Upload);

    s.db.execute(
        "INSERT INTO extension (id, snapshot, enabled, source, source_ref, source_publisher, created_at, updated_at, created_by) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)",
        params![
            extension_id,
            package,
            source.as_str(),
            options.source_ref.clone(),
            options.source_publisher.clone(),
            now,
            now,
            user_id
        ],
    )
    .await?;

    s.emit([SpaceChange::Extensions]);

    Ok(Extension {
        id: extension_id.to_owned(),
        manifest,
        enabled: true,
        source: source.as_str().to_owned(),
        source_ref: options.source_ref.clone(),
        source_publisher: options.source_publisher.clone(),
        created_at: now,
        updated_at: now,
        created_by: user_id.to_owned(),
    })
}

/// Replace a package. When `options.source` is omitted the existing provenance
/// is kept (a plain re-upload of the same extension is not a change of origin).
pub(crate) async fn update_extension(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
    options: &CreateExtensionOptions,
    extract: ManifestExtractor<'_>,
) -> Result<Option<Extension>> {
    let now = s.now_secs();

    // Validate before the write: a bad package must not replace a working one.
    let manifest = validate_for_install(s, extension_id, package, extract).await?;

    let existing = s
        .db
        .query_opt(
            &format!("SELECT {META_COLUMNS} FROM extension WHERE id = ?"),
            params![extension_id],
            meta_from_row,
        )
        .await?;
    let Some(existing) = existing else {
        return Ok(None);
    };

    let (source, source_ref, source_publisher): (String, Option<String>, Option<String>) =
        match options.source {
            Some(source) => (
                source.as_str().to_owned(),
                options.source_ref.clone(),
                options.source_publisher.clone(),
            ),
            None => (
                existing.source.clone(),
                existing.source_ref.clone(),
                existing.source_publisher.clone(),
            ),
        };

    s.db.execute(
        "UPDATE extension SET snapshot = ?, source = ?, source_ref = ?, source_publisher = ?, updated_at = ? WHERE id = ?",
        params![package, source.clone(), source_ref.clone(), source_publisher.clone(), now, extension_id],
    )
    .await?;

    s.emit([SpaceChange::Extensions]);

    Ok(Some(Extension {
        id: extension_id.to_owned(),
        manifest,
        enabled: existing.enabled,
        source,
        source_ref,
        source_publisher,
        created_at: existing.created_at,
        updated_at: now,
        created_by: existing.created_by,
    }))
}

/// Enable or disable an extension. `None` when it does not exist, or when its
/// stored package no longer yields a manifest (the write has still happened).
/// TODO(cross): the TS refuses the built-in local extension's id here.
pub(crate) async fn set_extension_enabled(
    s: &SpaceStore,
    extension_id: &str,
    enabled: bool,
    extract: ManifestExtractor<'_>,
) -> Result<Option<Extension>> {
    let now = s.now_secs();
    let existing = s
        .db
        .query_opt(
            "SELECT id, snapshot, source, source_ref, source_publisher, created_at, created_by FROM extension WHERE id = ?",
            params![extension_id],
            |r| {
                Ok((
                    r.opt_blob(1)?,
                    r.opt_string(2)?.unwrap_or_else(|| "upload".to_owned()),
                    r.opt_string(3)?,
                    r.opt_string(4)?,
                    r.ts(5)?,
                    r.string(6)?,
                ))
            },
        )
        .await?;
    let Some((package, source, source_ref, source_publisher, created_at, created_by)) = existing
    else {
        return Ok(None);
    };

    s.db.execute(
        "UPDATE extension SET enabled = ?, updated_at = ? WHERE id = ?",
        params![enabled, now, extension_id],
    )
    .await?;

    s.emit([SpaceChange::Extensions]);

    let loaded = match package {
        Some(package) => safe_extract_manifest(&package, extract),
        None => return Ok(None),
    };
    let Some(manifest) = loaded.manifest else {
        return Ok(None);
    };

    Ok(Some(Extension {
        id: extension_id.to_owned(),
        manifest,
        enabled,
        source,
        source_ref,
        source_publisher,
        created_at,
        updated_at: now,
        created_by,
    }))
}

pub(crate) async fn delete_extension(s: &SpaceStore, extension_id: &str) -> Result<bool> {
    let deleted = s.db.execute("DELETE FROM extension WHERE id = ?", params![extension_id]).await?;
    if deleted > 0 {
        s.emit([SpaceChange::Extensions]);
    }
    Ok(deleted > 0)
}

/// Find an extension that handles a given route path (a standalone / page route).
/// Returns the extension and the matching route object from its manifest.
pub async fn find_extension_for_route(
    s: &SpaceStore,
    route_path: &str,
    extract: ManifestExtractor<'_>,
) -> Result<Option<(Extension, Value)>> {
    let extensions = list_extensions(s, false, extract).await?;
    for ext in extensions {
        let found = manifest_array(&ext.manifest, "routes").into_iter().find(|route| {
            let standalone = match route.get("placements").and_then(Value::as_array) {
                None => true, // default placements: ["standalone"]
                Some(placements) => placements
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|p| p == "standalone" || p == "page"),
            };
            route.get("path").and_then(Value::as_str) == Some(route_path) && standalone
        });
        if let Some(route) = found.cloned() {
            return Ok(Some((ext, route)));
        }
    }
    Ok(None)
}

/// The extension sources the server accepts, from the configured
/// `VEKTOR_EXTENSION_ALLOWED_SOURCES` value (comma separated). Unset, empty or
/// containing no known source means all sources.
pub fn get_extension_source_policy(configured: Option<&str>) -> Vec<ExtensionSource> {
    let Some(raw) = configured.filter(|r| !r.is_empty()) else {
        return ALL_EXTENSION_SOURCES.to_vec();
    };
    let parts: Vec<ExtensionSource> =
        raw.split(',').filter_map(|p| ExtensionSource::parse(p.trim())).collect();
    if parts.is_empty() {
        ALL_EXTENSION_SOURCES.to_vec()
    } else {
        parts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_policy() {
        assert_eq!(get_extension_source_policy(None).len(), 3);
        assert_eq!(
            get_extension_source_policy(Some("upload, system, bogus")),
            vec![ExtensionSource::Upload, ExtensionSource::System]
        );
        assert_eq!(get_extension_source_policy(Some("bogus")).len(), 3);
    }
}
