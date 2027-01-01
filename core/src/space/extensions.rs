use serde::Serialize;
use serde_json::Value;

use crate::db::{SpaceChange, SpaceStore};
use crate::digest::sha256_hex;
use crate::{params, Error, Result};

pub use crate::platform::deps::ManifestExtractor;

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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extension {
    pub id: String,
    pub manifest: Value,
    pub enabled: bool,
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

/// A package an update replaced, kept so it can be restored.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionVersion {
    pub id: i64,
    pub manifest: Value,
    pub source: String,
    pub replaced_at: i64,
}

/// A package waiting for review. An extension has at most one, and nothing runs from it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDraft {
    pub id: String,
    pub manifest: Value,
    pub updated_at: i64,
    pub created_by: String,
}

const MAX_KEPT_VERSIONS: i64 = 10;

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
) -> Result<LoadedManifest> {
    Ok(match read_package(s, &row.id).await? {
        Some(package) => safe_extract_manifest(&package, &s.deps().manifests),
        None => LoadedManifest {
            manifest: None,
            error: Some("Extension package is missing".to_owned()),
        },
    })
}

pub fn safe_extract_manifest(package: &[u8], extract: &ManifestExtractor) -> LoadedManifest {
    match extract(package) {
        Ok(manifest) => LoadedManifest { manifest: Some(manifest), error: None },
        Err(message) => LoadedManifest { manifest: None, error: Some(message) },
    }
}

pub(crate) async fn list_extensions(
    s: &SpaceStore,
    include_disabled: bool,
) -> Result<Vec<Extension>> {
    Ok(list_extensions_with_errors(s, include_disabled).await?.0)
}

pub(crate) async fn list_extensions_with_errors(
    s: &SpaceStore,
    include_disabled: bool,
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
        let loaded = load_manifest(s, &row).await?;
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
) -> Result<Option<Extension>> {
    let mut sql = format!("SELECT {META_COLUMNS} FROM extension WHERE id = ?");
    if !include_disabled {
        sql.push_str(" AND CAST(enabled AS REAL) != 0");
    }
    let Some(row) = s.db.query_opt(&sql, params![extension_id], meta_from_row).await? else {
        return Ok(None);
    };
    let loaded = load_manifest(s, &row).await?;
    Ok(loaded.manifest.map(|manifest| to_extension(row, manifest)))
}

pub(crate) async fn get_extension_package(s: &SpaceStore, extension_id: &str) -> Result<Option<Vec<u8>>> {
    read_package(s, extension_id).await
}

async fn validate_for_install(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
) -> Result<Value> {
    let manifest = (s.deps().manifests)(package).map_err(Error::Invalid)?;
    let manifest_id = manifest.get("id").and_then(Value::as_str).unwrap_or("");
    if manifest_id != extension_id {
        return Err(Error::invalid(format!(
            "Extension manifest id '{manifest_id}' does not match '{extension_id}'"
        )));
    }

    let (extensions, _) = list_extensions_with_errors(s, true).await?;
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
    options: &CreateExtensionOptions,
) -> Result<Extension> {
    let now = s.now_secs();
    let manifest = validate_for_install(s, extension_id, package).await?;
    let source = options.source.unwrap_or(ExtensionSource::Upload);

    s.tx(|tx| async move {
        crate::quota::check_extension_create(&tx).await?;
        tx.db
            .execute(
                "INSERT INTO extension (id, snapshot, enabled, source, source_ref, source_publisher, created_at, updated_at, created_by) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)",
                params![
                    extension_id,
                    package,
                    source.as_str(),
                    options.source_ref.clone(),
                    options.source_publisher.clone(),
                    now,
                    now,
                    tx.actor().creator()?
                ],
            )
            .await?;
        Ok(())
    })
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
        created_by: s.actor().creator()?.to_owned(),
    })
}

/// Replaces the package and keeps the previous one as a version.
pub(crate) async fn update_extension(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
    options: &CreateExtensionOptions,
) -> Result<Option<Extension>> {
    s.tx(|s| async move { replace_package(&s, extension_id, package, options).await }).await
}

async fn replace_package(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
    options: &CreateExtensionOptions,
) -> Result<Option<Extension>> {
    let now = s.now_secs();

    let manifest = validate_for_install(s, extension_id, package).await?;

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
        "INSERT INTO extension_version (extension_id, snapshot, source, source_ref, source_publisher, replaced_at) SELECT id, snapshot, source, source_ref, source_publisher, ? FROM extension WHERE id = ? AND snapshot != ?",
        params![now, extension_id, package],
    )
    .await?;
    s.db.execute(
        "DELETE FROM extension_version WHERE extension_id = ? AND id NOT IN (SELECT id FROM extension_version WHERE extension_id = ? ORDER BY id DESC LIMIT ?)",
        params![extension_id, extension_id, MAX_KEPT_VERSIONS],
    )
    .await?;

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

pub(crate) async fn set_extension_enabled(
    s: &SpaceStore,
    extension_id: &str,
    enabled: bool,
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
        Some(package) => safe_extract_manifest(&package, &s.deps().manifests),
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

/// Uninstalls the extension along with its versions and draft.
pub(crate) async fn delete_extension(s: &SpaceStore, extension_id: &str) -> Result<bool> {
    s.tx(|s| async move {
        let deleted =
            s.db.execute("DELETE FROM extension WHERE id = ?", params![extension_id]).await?;
        if deleted == 0 {
            return Ok(false);
        }
        s.db.execute("DELETE FROM extension_version WHERE extension_id = ?", params![extension_id])
            .await?;
        s.db.execute("DELETE FROM extension_draft WHERE extension_id = ?", params![extension_id])
            .await?;
        s.emit([SpaceChange::Extensions]);
        Ok(true)
    })
    .await
}

/// The replaced packages, newest first.
pub(crate) async fn list_versions(
    s: &SpaceStore,
    extension_id: &str,
) -> Result<Vec<ExtensionVersion>> {
    let rows = s
        .db
        .query_all(
            "SELECT id, snapshot, source, replaced_at FROM extension_version WHERE extension_id = ? ORDER BY id DESC",
            params![extension_id],
            |r| Ok((r.i64(0)?, r.opt_blob(1)?.unwrap_or_default(), r.string(2)?, r.ts(3)?)),
        )
        .await?;
    rows.into_iter()
        .map(|(id, package, source, replaced_at)| {
            let manifest = (s.deps().manifests)(&package).map_err(Error::Invalid)?;
            Ok(ExtensionVersion { id, manifest, source, replaced_at })
        })
        .collect()
}

/// Makes a replaced package the installed one again; the one it displaces becomes a version.
pub(crate) async fn restore_version(
    s: &SpaceStore,
    extension_id: &str,
    version_id: i64,
) -> Result<Option<Extension>> {
    s.tx(|s| async move {
        let stored = s
            .db
            .query_opt(
                "SELECT snapshot, source, source_ref, source_publisher FROM extension_version WHERE id = ? AND extension_id = ?",
                params![version_id, extension_id],
                |r| Ok((r.opt_blob(0)?.unwrap_or_default(), r.string(1)?, r.opt_string(2)?, r.opt_string(3)?)),
            )
            .await?;
        let Some((package, source, source_ref, source_publisher)) = stored else {
            return Ok(None);
        };
        let source = ExtensionSource::parse(&source)
            .ok_or_else(|| Error::invalid(format!("Unknown extension source '{source}'")))?;
        let options =
            CreateExtensionOptions { source: Some(source), source_ref, source_publisher };
        let restored = replace_package(&s, extension_id, &package, &options).await?;
        s.db.execute("DELETE FROM extension_version WHERE id = ?", params![version_id]).await?;
        Ok(restored)
    })
    .await
}

/// Stores a package for review, replacing the extension's earlier draft.
pub(crate) async fn save_draft(
    s: &SpaceStore,
    extension_id: &str,
    package: &[u8],
) -> Result<ExtensionDraft> {
    let manifest = validate_for_install(s, extension_id, package).await?;
    let now = s.now_secs();
    let created_by = s.actor().creator()?.to_owned();
    s.db.execute(
        "INSERT INTO extension_draft (extension_id, snapshot, updated_at, created_by) VALUES (?, ?, ?, ?) ON CONFLICT (extension_id) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at, created_by = excluded.created_by",
        params![extension_id, package, now, created_by.clone()],
    )
    .await?;
    s.emit([SpaceChange::Extensions]);
    Ok(ExtensionDraft { id: extension_id.to_owned(), manifest, updated_at: now, created_by })
}

pub(crate) async fn list_drafts(s: &SpaceStore) -> Result<Vec<ExtensionDraft>> {
    let rows = s
        .db
        .query_all(
            "SELECT extension_id, snapshot, updated_at, created_by FROM extension_draft ORDER BY updated_at DESC, extension_id",
            params![],
            |r| Ok((r.string(0)?, r.opt_blob(1)?.unwrap_or_default(), r.ts(2)?, r.string(3)?)),
        )
        .await?;
    rows.into_iter()
        .map(|(id, package, updated_at, created_by)| {
            let manifest = (s.deps().manifests)(&package).map_err(Error::Invalid)?;
            Ok(ExtensionDraft { id, manifest, updated_at, created_by })
        })
        .collect()
}

pub(crate) async fn draft_package(s: &SpaceStore, extension_id: &str) -> Result<Option<Vec<u8>>> {
    s.db.query_opt(
        "SELECT snapshot FROM extension_draft WHERE extension_id = ?",
        params![extension_id],
        |r| r.opt_blob(0),
    )
    .await
    .map(Option::flatten)
}

/// Installs the reviewed draft. `expected` is the package that was reviewed: a draft saved since
/// then is refused, so nobody applies code they have not seen.
pub(crate) async fn apply_draft(
    s: &SpaceStore,
    extension_id: &str,
    expected: &str,
) -> Result<Option<Extension>> {
    s.tx(|s| async move {
        let Some(package) = draft_package(&s, extension_id).await? else {
            return Ok(None);
        };
        if sha256_hex(&package) != expected {
            return Err(Error::Conflict("the draft changed since it was previewed".to_owned()));
        }
        let options = CreateExtensionOptions {
            source: Some(ExtensionSource::Upload),
            ..Default::default()
        };
        let applied = match replace_package(&s, extension_id, &package, &options).await? {
            Some(updated) => updated,
            None => create_extension(&s, extension_id, &package, &options).await?,
        };
        discard_draft(&s, extension_id).await?;
        Ok(Some(applied))
    })
    .await
}

pub(crate) async fn discard_draft(s: &SpaceStore, extension_id: &str) -> Result<bool> {
    let deleted = s
        .db
        .execute("DELETE FROM extension_draft WHERE extension_id = ?", params![extension_id])
        .await?;
    if deleted > 0 {
        s.emit([SpaceChange::Extensions]);
    }
    Ok(deleted > 0)
}

pub(crate) async fn find_extension_for_route(
    s: &SpaceStore,
    route_path: &str,
) -> Result<Option<(Extension, Value)>> {
    let extensions = list_extensions(s, false).await?;
    for ext in extensions {
        let found = manifest_array(&ext.manifest, "routes").into_iter().find(|route| {
            let standalone = match route.get("placements").and_then(Value::as_array) {
                None => true,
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
